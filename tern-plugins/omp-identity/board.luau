-- "Dépôts" block: every repository in a table, then one repository beside the list of the others.
-- Draws the model of board-host.luau and sends it every click. Only folding and the epic filter live here.
local model
local screen: string? = nil -- "table" or the repository on screen
local folded: { [string]: boolean } = {}
local epic: string? = nil -- column filter: a group id
local actions, parents = {}, {}
local render

local STEPS = { "Étape 1 · maintenant", "Étape 2", "Étape 3", "Étape 4 et suivantes" }

local function el(ui, key, parent, class, text)
	ui.el(key, parent, "div")
	parents[key] = parent
	if class then ui.classes(key, class) end
	if text then ui.text(key, text) end
	return key
end

-- `action` is an event for the host half ({name, value}) or a local function.
local function on(ui, key, action, label)
	actions[key] = action
	ui.attr(key, "role", "button")
	if label then ui.attr(key, "aria-label", label) end
	ui.bind(key, "click")
end

local function plural(n, one, many)
	return n .. " " .. (if n > 1 then many else one)
end

local function counts(repo)
	if not repo.owner then return "Pas de dépôt GitHub" end
	if not repo.loaded then return "Lecture…" end
	return plural(repo.ready, "lançable", "lançables") .. " · " .. plural(repo.open, "ouverte", "ouvertes")
end

local function orchestrator(ui, key, parent, repo, class)
	el(ui, key, parent, "orch on" .. (class or ""))
	el(ui, key .. "/d", key, "dot ok")
	el(ui, key .. "/t", key, nil, "Orchestrateur")
	on(ui, key, { "orchestrator", repo.id }, "Aller à l'orchestrateur de " .. repo.name)
end

local function pull(item)
	return "PR #" .. item.pr .. (if item.draft then " · brouillon" else "")
end

local LABELS = {
	pr = function(i) return pull(i), "pr" end,
	wip = function() return "En cours · sans PR", "wip" end,
	orphan = function(i) return pull(i) .. " · aucun bloc", "orphan" end,
	ready = function() return "Lançable", "ready" end,
	split = function() return "À découper", "wait" end,
	loop = function() return "Dépendances en boucle", "orphan" end,
	epic = function(i) return "Epic · " .. i.done .. "/" .. i.total, "wait" end,
	wait = function(i)
		return "Attend " .. i.waits[1] .. (if #i.waits > 1 then " +" .. (#i.waits - 1) else ""), "wait"
	end,
}

local function looping(ui, key, parent, item)
	if item.loop and item.kind ~= "loop" then el(ui, key, parent, "pill orphan", LABELS.loop()) end
end

local function pill(ui, key, parent, item)
	looping(ui, key .. "/loop", parent, item)
	local text, tone = LABELS[item.kind](item)
	el(ui, key, parent, "pill " .. tone .. (if item.pull then " link" else ""), text)
	if #item.waits > 1 then ui.attr(key, "title", "Attend " .. table.concat(item.waits, ", ")) end
	if item.pull then on(ui, key, { "pull", item.pull }, "Voir la PR " .. item.pr .. " sur GitHub") end
end

-- A click on work under way goes to its block; anything else opens on GitHub.
local function open(ui, key, item)
	local under = item.kind == "wip" or item.kind == "pr"
	if under then
		on(ui, key, { "session", item.id }, "Aller au bloc : " .. item.title)
	elseif item.step == 0 then
		on(ui, key, { "pull", item.id }, "Voir la PR sur GitHub : " .. item.title)
	else
		on(ui, key, { "issue", item.id }, "Voir l'issue sur GitHub : " .. item.title)
	end
end

local function reference(ui, key, parent, item, class)
	local linked = string.find(item.ref, "#", 1, true) ~= nil
	el(ui, key, parent, class .. (if linked then " link" else ""), item.ref)
	if linked then on(ui, key, { "issue", item.id }, "Voir l'issue " .. item.ref .. " sur GitHub") end
end

---------------------------------------------------------------- shared header parts

local function refreshed(ui, parent)
	local text = if model.reading then "Lecture de GitHub…" elseif model.at then "GitHub lu à " .. model.at else ""
	el(ui, "at", parent, "sub", text)
	el(ui, "refresh", parent, "chip", "Actualiser")
	on(ui, "refresh", { "refresh", "" })
end

local function failure(ui, parent)
	if model.failure then el(ui, "failure", parent, "failure", model.failure) end
end

---------------------------------------------------------------- screen 1: the table

local function tableRow(ui, repo)
	local k = "row:" .. repo.id
	el(ui, k, "rows", "row grid")
	on(ui, k, { "repo", repo.id }, "Ouvrir " .. repo.name)
	el(ui, k .. "/n", k, "cell")
	el(ui, k .. "/n/a", k .. "/n", "name", repo.name)
	el(ui, k .. "/n/b", k .. "/n", "sub cut", repo.owner or "local")
	el(ui, k .. "/o", k, "cell")
	if repo.orchestrated then
		orchestrator(ui, k .. "/o/b", k .. "/o", repo)
	else
		el(ui, k .. "/o/b", k .. "/o", "sub", if repo.free > 0 then plural(repo.free, "session libre", "sessions libres") else "–")
	end
	el(ui, k .. "/w", k, "cell stack")
	for i, item in ipairs(repo.work) do
		local w = el(ui, k .. "/w" .. i, k .. "/w", "work")
		on(ui, w, { "session", item.id }, "Aller au bloc : " .. item.title)
		el(ui, w .. "/r", w, "ref", item.ref)
		el(ui, w .. "/p", w, if item.pr then "pill pr" else "pill wip", if item.pr then "PR #" .. item.pr else "sans PR")
		el(ui, w .. "/t", w, "title", item.title)
	end
	if #repo.work == 0 then el(ui, k .. "/w0", k .. "/w", "none", "–") end
	local function number(id, value, tone)
		local text = if not repo.owner then "–" elseif not repo.loaded then "…" elseif value > 0 then tostring(value) else "–"
		el(ui, k .. id, k, "cell num " .. (if repo.loaded and value > 0 then tone else "none"), text)
	end
	number("/p", repo.orphans, "orphan")
	number("/l", repo.ready, "ready")
	number("/q", repo.open, "")
	el(ui, k .. "/c", k, "chev", "›")
end

local function tableScreen(ui)
	el(ui, "head", "screen", "head")
	el(ui, "cols", "screen", "cols grid")
	for i, name in ipairs({ "Dépôt", "Orchestrateur", "En cours", "PR sans bloc", "Lançables", "Ouvertes", "" }) do
		el(ui, "cols/" .. i, "cols", if i >= 4 then "num" else nil, name)
	end
	el(ui, "list", "screen", "scroll")
end

local function drawTable(ui)
	ui.remove("headline")
	el(ui, "headline", "head", "headline")
	local withPull, without, orchestrated = 0, 0, 0
	for _, repo in ipairs(model.repos) do
		if repo.orchestrated then orchestrated += 1 end
		for _, item in ipairs(repo.work) do
			if item.pr then withPull += 1 else without += 1 end
		end
	end
	el(ui, "name", "headline", "h1", "Dépôts")
	el(ui, "sum", "headline", "sum", plural(orchestrated, "orchestré", "orchestrés") .. " · " .. withPull .. " en cours avec PR · " .. without .. " sans PR")
	el(ui, "gap", "headline", "grow")
	refreshed(ui, "headline")

	ui.remove("rows")
	el(ui, "rows", "list")
	failure(ui, "rows")
	local captions = { "Issues en cours", "Orchestrés, rien en cours", "Sans orchestrateur" }
	local section = 0
	for _, repo in ipairs(model.repos) do
		if repo.section ~= section then
			section = repo.section
			el(ui, "caption" .. section, "rows", "caption", captions[section])
		end
		tableRow(ui, repo)
	end
	if #model.repos == 0 then
		el(ui, "empty", "rows", "empty", if model.ready then "Aucune session OMP en cours." else "Lecture des sessions…")
	end
end

---------------------------------------------------------------- screen 2: list on the left, one repository

local function navigation(ui)
	ui.remove("items")
	el(ui, "items", "nav")
	el(ui, "back", "items", "crumb", "‹ Tous les dépôts")
	on(ui, "back", { "repo", "" })
	for _, repo in ipairs(model.repos) do
		local k = "nav:" .. repo.id
		el(ui, k, "items", "item" .. (if repo.id == model.selected then " selected" else ""))
		on(ui, k, { "repo", repo.id }, "Ouvrir " .. repo.name)
		if repo.id == model.selected then ui.attr(k, "aria-current", "true") end
		el(ui, k .. "/a", k, "line")
		el(ui, k .. "/a/d", k .. "/a", "dot " .. (if repo.orchestrated then "ok" else "off"))
		el(ui, k .. "/a/n", k .. "/a", "name", repo.name)
		local withPull, without = 0, 0
		for _, item in ipairs(repo.work) do
			if item.pr then withPull += 1 else without += 1 end
		end
		if without > 0 then el(ui, k .. "/a/s", k .. "/a", "badge wip", without .. " sans PR") end
		if withPull > 0 then el(ui, k .. "/a/p", k .. "/a", "badge pr", withPull .. " PR") end
		el(ui, k .. "/b", k, "line")
		el(ui, k .. "/b/c", k .. "/b", "sub cut grow", counts(repo))
		if repo.orchestrated then
			el(ui, k .. "/b/o", k .. "/b", "jump", "Orchestrateur")
			on(ui, k .. "/b/o", { "orchestrator", repo.id }, "Aller à l'orchestrateur de " .. repo.name)
		end
	end
end

local function epicRows(ui, repo)
	for _, group in ipairs(model.groups) do
		local k = "g:" .. group.id
		local active, orphans, ready, first = 0, 0, 0, 99
		for _, item in ipairs(group.issues) do
			if item.kind == "ready" then ready += 1 end
			if item.kind == "wip" or item.kind == "pr" then active += 1 end
			if item.kind == "orphan" then orphans += 1 end
			if item.kind ~= "epic" then first = math.min(first, item.step) end
		end
		local fold = repo.id .. group.id
		local closed = folded[fold]
		-- Long backlogs open on the epics under way.
		if closed == nil then closed = repo.open > 40 and active + orphans == 0 end
		el(ui, k, "content", "epic")
		on(ui, k, function() folded[fold] = not closed end, (if closed then "Déplier " else "Replier ") .. group.title)
		ui.attr(k, "aria-expanded", tostring(not closed))
		el(ui, k .. "/c", k, "chev", if closed then "›" else "⌄")
		if group.ref then
			el(ui, k .. "/r", k, "ref link", group.ref)
			on(ui, k .. "/r", { "issue", group.id }, "Voir l'epic " .. group.ref .. " sur GitHub")
		end
		el(ui, k .. "/t", k, "name", group.title)
		-- The header folds, so its label leads to the session of the epic, or to its orphan pull request.
		looping(ui, k .. "/loop", k, group)
		if group.kind then
			local text, tone = LABELS[group.kind](group)
			el(ui, k .. "/s", k, "pill link " .. tone, text)
			if group.kind == "orphan" then
				on(ui, k .. "/s", { "pull", group.pull }, "Voir la PR " .. group.pr .. " sur GitHub")
			else
				on(ui, k .. "/s", { "session", group.id }, "Aller au bloc : " .. group.title)
			end
		end
		local note, tone = "", ""
		if active > 0 then
			note, tone = active .. " en cours", " wip"
		elseif orphans > 0 then
			note, tone = orphans .. " PR sans bloc", " orphan"
		elseif ready > 0 then
			note, tone = plural(ready, "lançable", "lançables"), " ready"
		elseif group.closed then
			note = "epic fermée"
		elseif group.total > 0 and group.done == group.total then
			note = "tout est fermé"
		elseif group.ref and first > 1 and first < 99 then
			note = "débute à l'étape " .. first
		end
		el(ui, k .. "/n", k, "note" .. tone, note)
		if group.total > 0 then
			el(ui, k .. "/b", k, "bar")
			el(ui, k .. "/b/f", k .. "/b", "fill f" .. math.floor(10 * group.done / group.total))
			el(ui, k .. "/d", k, "sub count", group.done .. "/" .. group.total)
		else
			el(ui, k .. "/d", k, "sub count", tostring(#group.issues))
		end
		if closed then continue end
		local step = nil
		for i, item in ipairs(group.issues) do
			local r = k .. "/" .. i
			local later = item.kind == "wait" or item.kind == "split" or item.kind == "loop" or item.kind == "epic"
			el(ui, r, "content", "issue" .. (if later then " dim" else ""))
			open(ui, r, item)
			local numbered = item.kind ~= "epic" and item.step > 0 and item.step < 99
			el(ui, r .. "/w", r, "step" .. (if item.step == 1 then " now" else ""),
				if numbered and item.step ~= step then "Étape " .. item.step else "")
			if numbered then step = item.step end
			reference(ui, r .. "/r", r, item, "ref short")
			el(ui, r .. "/t", r, "title", item.title)
			pill(ui, r .. "/s", r, item)
			el(ui, r .. "/m", r, "meta", (item.priority or "") .. (if item.priority and item.size then " · " else "") .. (item.size or ""))
		end
	end
end

local function columns(ui)
	local cards, seen = { {}, {}, {}, {} }, {}
	for _, group in ipairs(model.groups) do
		if epic and epic ~= group.id then continue end
		for _, item in ipairs(group.issues) do
			if item.kind ~= "epic" and not seen[item.id] then
				seen[item.id] = true
				table.insert(cards[math.clamp(item.step, 1, 4)], { item = item, group = group })
			end
		end
	end
	el(ui, "board", "content", "board")
	for c, title in ipairs(STEPS) do
		local k = "col" .. c
		-- Groups are already ordered by step; merging them only interleaves equal steps.
		table.sort(cards[c], function(a, b)
			local x, y = a.item, b.item
			if x.step ~= y.step then return x.step < y.step end
			local xs, ys = if x.kind == "ready" then 1 elseif x.kind == "wait" then 2 else 0, if y.kind == "ready" then 1 elseif y.kind == "wait" then 2 else 0
			if xs ~= ys then return xs < ys end
			if x.repo ~= y.repo then return x.repo < y.repo end
			return x.n < y.n
		end)
		el(ui, k, "board", "column")
		el(ui, k .. "/h", k, "colhead")
		el(ui, k .. "/h/t", k .. "/h", if c == 1 then "name now" else "name", title)
		el(ui, k .. "/h/c", k .. "/h", "sub", tostring(#cards[c]))
		for i, card in ipairs(cards[c]) do
			local item = card.item
			local r = k .. "/" .. i
			el(ui, r, k, "card" .. (if item.kind == "wait" or item.kind == "split" or item.kind == "loop" then " dim" else ""))
			open(ui, r, item)
			el(ui, r .. "/a", r, "line")
			reference(ui, r .. "/a/r", r .. "/a", item, "ref cut")
			el(ui, r .. "/a/g", r .. "/a", "grow")
			pill(ui, r .. "/a/s", r .. "/a", item)
			el(ui, r .. "/t", r, "title2", item.title)
			el(ui, r .. "/e", r, "sub cut", card.group.title)
		end
		if #cards[c] == 0 then el(ui, k .. "/0", k, "sub", "Rien ici") end
	end
end

local function repositoryScreen(ui)
	el(ui, "split", "screen", "split")
	el(ui, "nav", "split", "nav")
	el(ui, "main", "split", "main")
	el(ui, "head", "main", "head")
	el(ui, "list", "main", "scroll")
end

local function drawRepository(ui)
	navigation(ui)
	local repo = nil
	for _, candidate in ipairs(model.repos) do
		if candidate.id == model.selected then repo = candidate end
	end
	ui.remove("headline")
	el(ui, "headline", "head", "headline")
	ui.remove("tools")
	ui.remove("content")
	el(ui, "content", "list")
	if not repo then return end
	el(ui, "name", "headline", "h1", repo.name)
	if repo.orchestrated then
		orchestrator(ui, "orch", "headline", repo)
	elseif repo.free > 0 then
		el(ui, "orch", "headline", "sub", plural(repo.free, "session libre", "sessions libres"))
	end
	el(ui, "gap", "headline", "grow")
	refreshed(ui, "headline")
	failure(ui, "content")
	if not model.groups then
		el(ui, "empty", "content", "empty", if repo.owner then "Lecture des issues sur GitHub…" else "Ce dossier n'a pas de dépôt GitHub.")
		return
	end

	el(ui, "tools", "head", "tools")
	el(ui, "views", "tools", "segments")
	for _, choice in ipairs({ { "epics", "Par epic" }, { "columns", "Colonnes" } }) do
		local key, current = "view/" .. choice[1], model.view == choice[1]
		el(ui, key, "views", if current then "segment selected" else "segment", choice[2])
		on(ui, key, { "view", choice[1] })
		ui.attr(key, "aria-pressed", tostring(current))
	end
	if model.view == "columns" then
		local name = nil
		for _, group in ipairs(model.groups) do
			if group.id == epic then name = (if group.ref then group.ref .. " " else "") .. group.title end
		end
		if not name then epic = nil end
		el(ui, "filter", "tools", if name then "chip selected" else "chip", (name or "Toutes les epics") .. "  ⌄")
		on(ui, "filter", function()
			local rows = { { id = "all", label = "Toutes les epics" } }
			for _, group in ipairs(model.groups) do
				-- A host menu holds 64 rows.
				if #rows < 64 and #group.issues > 0 then
					table.insert(rows, { id = group.id, label = (if group.ref then group.ref .. " " else "") .. group.title })
				end
			end
			ui.menu("filter", rows, { select = epic or "all" })
		end, "Filtrer par epic")
	end
	el(ui, "gap2", "tools", "grow")
	el(ui, "sum", "tools", "sum", #repo.work .. " en cours · " .. counts(repo)
		.. (if repo.orphans > 0 then " · " .. repo.orphans .. " PR sans bloc" else ""))

	if model.view == "columns" then columns(ui) else epicRows(ui, repo) end
	if repo.open == 0 and #model.groups == 0 then el(ui, "empty", "content", "empty", "Aucune issue ouverte.") end
end

---------------------------------------------------------------- program

-- Scrollers outlive a redraw, so reading a long list survives the live updates.
render = function(ui)
	actions, parents = {}, {}
	local wanted = model.selected or "table"
	if screen ~= wanted then
		if screen == nil or screen == "table" or wanted == "table" then
			ui.remove("screen")
			el(ui, "screen", "root", "screen")
			if wanted == "table" then tableScreen(ui) else repositoryScreen(ui) end
		else
			ui.scroll("list", 0, 0)
		end
		screen, epic = wanted, nil
	end
	if wanted == "table" then drawTable(ui) else drawRepository(ui) end
end

return {
	mount = function(ui, data)
		model = data
		el(ui, "root", "", "omp-board")
		ui.attr("root", "tabindex", "0")
		ui.shortcut("root", "escape", "back")
		render(ui)
		ui.focus("root")
	end,
	update = function(ui, data)
		model = data
		render(ui)
	end,
	event = function(ui, ev)
		if ev.ev == "shortcut" then
			if model.selected then ui.send("root", "repo", "") end
		elseif ev.ev == "menu" then
			if ev.value ~= "" then
				epic = if ev.value == "all" then nil else ev.value
				ui.scroll("list", 0, 0)
				render(ui)
			end
		elseif ev.ev == "click" then
			-- A click reaches every bound ancestor: only the innermost one answers.
			local innermost = ev.target
			while innermost and not actions[innermost] do innermost = parents[innermost] end
			local action = if innermost == ev.key then actions[ev.key] else nil
			if type(action) == "table" then
				ui.send("root", action[1], action[2])
			elseif action then
				action()
				render(ui)
			end
		end
	end,
}
