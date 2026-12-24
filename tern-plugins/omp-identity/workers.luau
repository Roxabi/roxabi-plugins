-- "Workers" block. Draws the rows it is given; the host half answers picks and moves.
local function element(ui, key, parent, tag, class, text)
	ui.el(key, parent, tag)
	if class then ui.classes(key, class) end
	if text then ui.text(key, text) end
	return key
end

local function heading(ui, key, name, noun, total, working)
	local line = element(ui, key, "list", "div", "heading")
	element(ui, key .. "/name", line, "span", "title", name)
	element(ui, key .. "/count", line, "span", "subtle",
		string.format("%d%s · %d %s", total, noun, working, if working > 1 then "actifs" else "actif"))
end

local function options(ui, group, rows, shown)
	local list = element(ui, group, "list", "div", "options")
	ui.attr(list, "role", "listbox")
	for _, row in ipairs(rows) do
		local key = group .. ":" .. row.id
		-- Not a button: focus stays on the panel, which owns the arrow keys, when rows are redrawn.
		element(ui, key, list, "div", if row.id == shown then "option selected" else "option")
		ui.attr(key, "role", "option")
		ui.attr(key, "aria-selected", tostring(row.id == shown))
		ui.attr(key, "aria-label", row.label .. " · " .. row.detail .. " · " .. row.status)
		ui.bind(key, "click")
		element(ui, key .. "/label", key, "span", "label", row.label)
		element(ui, key .. "/detail", key, "span", "detail subtle", row.detail)
		element(ui, key .. "/status", key, "span", "status " .. row.tone, row.status)
	end
end

local function render(ui, data)
	if data.focus then ui.focus("panel") end
	ui.remove("list")
	element(ui, "list", "panel", "div", "list")
	if data.loading then
		element(ui, "note", "list", "div", "subtle", "Lecture des sessions…")
		return
	end
	if data.repo then
		heading(ui, "repo", data.repo, if #data.workers > 1 then " workers" else " worker", #data.workers, data.working)
		options(ui, "workers", data.workers, data.shown)
	else
		element(ui, "note", "list", "div", "subtle", "Ce bloc suit l'orchestrateur de son onglet : il en faut un seul.")
	end
	if #data.isolated > 0 then
		heading(ui, "alone", "Blocs isolés", "", #data.isolated, data.isolatedWorking)
		options(ui, "isolated", data.isolated, nil)
	end
end

return {
	mount = function(ui, data)
		element(ui, "panel", "", "div", "omp-workers")
		ui.attr("panel", "tabindex", "0")
		ui.shortcut("panel", "down", "1")
		ui.shortcut("panel", "up", "-1")
		ui.shortcut("panel", "enter", "0") -- the worker already shown: go to it
		element(ui, "list", "panel", "div")
		render(ui, data)
	end,
	update = render,
	event = function(ui, ev)
		if ev.ev == "shortcut" then
			ui.send("panel", "move", ev.value)
		elseif string.match(ev.key, "^%a+:%d+$") then
			ui.focus("panel")
			ui.send(ev.key, "pick", "")
		end
	end,
}
