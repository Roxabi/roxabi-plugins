-- Window-local view state only. The window half owns all identities and navigation.
local model
local query, attentionOnly = "", false
local folded, expanded = {}, {}
local commands, switches = {}, {}
local foldAll = false

local function element(ui, key, parent, tag, class, text)
	ui.el(key, parent, tag)
	if class then ui.classes(key, class) end
	if text then ui.text(key, text) end
	return key
end

local function button(ui, key, parent, class, text, title)
	element(ui, key, parent, "button", class, text)
	if title then
		ui.attr(key, "title", title)
		ui.attr(key, "aria-label", title)
	end
	ui.bind(key, "click")
	return key
end

local function action(ui, parent, row, id, class, text, title)
	local key = parent .. "/" .. id
	commands[key] = { row = row, id = id }
	return button(ui, key, parent, class, text, title)
end

local function matches(...)
	if query == "" then return true end
	for i = 1, select("#", ...) do
		local value = select(i, ...)
		if value and string.find(string.lower(value), query, 1, true) then return true end
	end
	return false
end

local function decision(ui, parent, card)
	local id = card.id
	local detail = expanded[id]
	local meta = card.label .. "   ·   #" .. card.pr
	if card.project then meta ..= "   ·   " .. card.project end
	if card.responder then meta ..= "   ·   " .. card.responder end
	local row = element(ui, id, parent, "div", "decision")
	local top = element(ui, id .. "/top", row, "div", "line")
	local toggle = button(ui, "more/" .. id, top, "description", nil, if detail then "Masquer le détail" else "Détail et navigation")
	ui.attr(toggle, "aria-expanded", tostring(detail == true))
	element(ui, id .. "/meta", toggle, "span", "meta", (if detail then "▾  " else "▸  ") .. meta)
	if card.goal then element(ui, id .. "/goal", toggle, "span", "goal", card.goal) end
	if card.age then element(ui, id .. "/age", top, "span", "subtle age", card.age) end
	for _, a in ipairs(card.actions) do
		if string.sub(a.id, 1, 5) == "view:" then action(ui, top, id, a.id, "view", a.label, "Voir " .. card.label) end
	end
	if detail then
		local links = element(ui, id .. "/links", row, "div", "line links")
		if #card.actions == 0 then element(ui, id .. "/none", links, "span", "subtle", "Aucune cible vérifiée") end
		for _, a in ipairs(card.actions) do
			if string.sub(a.id, 1, 5) ~= "view:" then action(ui, links, id, a.id, "link", a.label) end
		end
	end
end

local function foldButton(ui, parent, id, label, defaultClosed)
	local closed = if folded[id] == nil then defaultClosed else folded[id]
	switches[id] = closed
	local key = button(ui, "fold/" .. id, parent, "disclosure", (if closed then "▸  " else "▾  ") .. label)
	ui.attr(key, "aria-expanded", tostring(not closed))
	return closed
end

local function decisions(ui, groups, waiting)
	local extra = if query == "" then model.unlisted else 0
	local count = #groups[1] + #waiting + extra
	if count > 0 then
		local urgent = element(ui, "urgent", "list", "div", "urgent")
		element(ui, "attention", urgent, "div", "caption warn", "À TON ATTENTION  ·  " .. count)
		for _, card in ipairs(groups[1]) do decision(ui, urgent, card) end
		if extra > 0 then
			element(ui, "unlisted", urgent, "div", "note", extra .. (if extra == 1 then " décision non listée" else " décisions non listées") .. " · dans OMP : /oversight ou /review-loop inbox")
		end
		for _, pane in ipairs(waiting) do
			local line = action(ui, urgent, pane.id, pane.focusId, "line waiting", nil, "Ouvrir " .. pane.repo)
			element(ui, line .. "/name", line, "span", "name", pane.repo .. (if pane.ticket then "  " .. pane.ticket else ""))
			element(ui, line .. "/hint", line, "span", "warn", "Attend ta réponse  →")
		end
	end
	if model.unnumbered and query == "" then
		element(ui, "numbering", "list", "div", "note subtle", "Numérotation en attente · /review-loop inbox")
	end
	for i = 2, 3 do
		local cards = groups[i]
		if #cards == 0 then continue end
		local id = "group" .. i
		local label = if i == 2 then "Déléguées" else "Automatiques"
		local closed = foldButton(ui, "list", id, label .. "  ·  " .. #cards, query == "")
		if not closed then
			for _, card in ipairs(cards) do decision(ui, "list", card) end
		end
	end
	return count + #groups[2] + #groups[3]
end

local function paneRow(ui, pane, group)
	local id = pane.id
	local orch = pane.role == "orchestrator"
	local class = if orch then "root" elseif pane.parent then "child" else "independent"
	local row = element(ui, id, "list", "div", "line session " .. class .. (if pane.active then " current" else ""))
	if group then
		local closed = folded[id] == true
		switches[id] = closed
		local fold = button(ui, "fold/" .. id, row, "chevron", if closed then "▸" else "▾", (if closed then "Déplier " else "Replier ") .. pane.repo)
		ui.attr(fold, "aria-expanded", tostring(not closed))
	elseif orch then
		element(ui, id .. "/pad", row, "span", "pad")
	end
	local detail = pane.repo
	if pane.role == "bound" and pane.subject ~= pane.repo then detail ..= " · " .. pane.subject end
	if pane.branch then detail ..= " · " .. pane.branch end
	if pane.budget then detail ..= " · " .. pane.budget end
	if pane.done and pane.done > 0 then detail ..= " · Terminés : " .. pane.done end
	local line = action(ui, row, id, pane.focusId, "line jump", nil, detail)
	ui.attr(line, "aria-label", detail .. " · " .. (pane.ticket or "") .. " " .. pane.status)
	if pane.ticket then element(ui, id .. "/ticket", line, "span", "ticket", pane.ticket) end
	local name = if pane.role == "bound" then pane.subject else pane.repo
	element(ui, id .. "/name", line, "span", "name", name)
	if not pane.parent and pane.branch and pane.branch ~= name then
		element(ui, id .. "/branch", line, "span", "branch subtle", pane.branch)
	end
	if pane.offTab then element(ui, id .. "/other", line, "span", "subtle", "⇄") end
	if not orch or pane.attention then
		element(ui, id .. "/state", line, "span", "state " .. pane.tone, "●  " .. pane.status)
	end
	if pane.capacity then element(ui, id .. "/wip", line, "span", "capacity", pane.capacity) end
	if pane.gatherId then action(ui, row, id, pane.gatherId, "link gather", "⇄ " .. pane.gather, "Regrouper les blocs dans cet onglet") end
end

local function render(ui)
	commands, switches = {}, {}
	ui.text("summary", model.summary)
	ui.classes("history", if model.history then "link history" else "hidden")
	ui.classes("filter", if attentionOnly then "filter selected" else "filter")
	ui.attr("filter", "aria-pressed", tostring(attentionOnly))
	ui.remove("list")
	element(ui, "list", "scroll", "div", "list")
	local groups = { {}, {}, {} }
	for _, card in ipairs(model.decisions) do
		if attentionOnly and card.group ~= 1 then continue end
		if matches(card.label, "#" .. card.pr, card.project, card.goal, card.responder) then
			table.insert(groups[card.group], card)
		end
	end
	local waiting, visible, children, solos = {}, {}, {}, {}
	local roots, orphans = 0, 0
	foldAll = false
	local parentMatch = false
	for _, pane in ipairs(model.panes) do
		local hit = matches(pane.ticket, pane.repo, pane.subject, pane.branch, pane.status)
		if pane.role == "orchestrator" then parentMatch = hit end
		if not hit and not (pane.parent and parentMatch) then continue end
		if attentionOnly and not pane.attention then continue end
		if pane.waiting then table.insert(waiting, pane) end
		if pane.role == "solo" then
			table.insert(solos, pane)
		else
			visible[pane.id] = true
			if pane.parent then
				visible[pane.parent], children[pane.parent] = true, true
				if not folded[pane.parent] then foldAll = true end
			elseif pane.role == "bound" then
				orphans += 1
			end
		end
	end
	local count = decisions(ui, groups, waiting)
	for _, pane in ipairs(model.panes) do
		if not visible[pane.id] or (pane.parent and folded[pane.parent]) then continue end
		if pane.role == "orchestrator" then
			if roots == 0 then
				local header = element(ui, "roots", "list", "div", "line section")
				element(ui, "orchTitle", header, "span", "caption name", "ORCHESTRATEURS")
				if next(children) then button(ui, "all", header, "link", if foldAll then "Tout replier" else "Tout déplier") end
			end
			roots += 1
		elseif not pane.parent and orphans > 0 then
			element(ui, "orphans", "list", "div", "caption section error", "BLOCS SANS PARENT  ·  " .. orphans)
			orphans = 0
		end
		paneRow(ui, pane, children[pane.id])
		count += 1
	end
	if #solos > 0 then
		local closed = foldButton(ui, "list", "solo", "Sessions indépendantes  ·  " .. #solos,
			roots > 0 and query == "" and not attentionOnly)
		if not closed then for _, pane in ipairs(solos) do paneRow(ui, pane) end end
		count += #solos
	end
	if count == 0 then
		local msg = if query ~= "" then "Aucun résultat" elseif attentionOnly then "Aucune intervention requise" else "Aucune session OMP"
		element(ui, "empty", "list", "div", "empty subtle", msg)
	end
end

return {
	mount = function(ui, data)
		model = data
		-- Keep the search field and filter stationary when narrowing a long list.
		element(ui, "panel", "", "div", if data.total >= 12 then "omp-hub tall" else "omp-hub")
		local header = element(ui, "header", "panel", "div", "line header")
		element(ui, "heading", header, "span", "name", "OMP Orchestrators")
		element(ui, "summary", header, "span", "subtle summary")
		button(ui, "board", header, "link", "Dépôts", "Aller à la vue Dépôts, ou l'ouvrir en premier onglet")
		button(ui, "history", header, "link history", "Historique", "Historique des décisions")
		button(ui, "close", header, "close", "×", "Fermer")
		local tools = element(ui, "tools", "panel", "div", "line tools")
		element(ui, "search", tools, "input", "search")
		ui.attr("search", "placeholder", "Projet, ticket, décision…")
		ui.attr("search", "aria-label", "Rechercher")
		ui.bind("search", "input")
		button(ui, "filter", tools, "filter", "Attention requise")
		element(ui, "scroll", "panel", "div", "scroll")
		element(ui, "list", "scroll", "div")
		render(ui)
		ui.focus("search")
	end,
	update = function(ui, data)
		model = data
		render(ui)
	end,
	event = function(ui, ev)
		local key = ev.key
		if key == "close" or key == "board" then
			ui.send(key, key, "")
			return
		elseif key == "history" and model.history then
			ui.send(key, "action", model.history)
			return
		elseif commands[key] then
			local cmd = commands[key]
			ui.send(cmd.row, "action", cmd.id)
			return
		elseif key == "search" then
			query = string.lower(string.match(ev.value, "^%s*(.-)%s*$"))
			folded = {}
			ui.scroll("scroll", 0, 0)
		elseif key == "filter" then
			attentionOnly = not attentionOnly
			folded = {}
			ui.scroll("scroll", 0, 0)
		elseif key == "all" then
			for id in pairs(switches) do
				if string.sub(id, 1, 5) == "pane:" then folded[id] = foldAll end
			end
		elseif string.sub(key, 1, 5) == "fold/" then
			local id = string.sub(key, 6)
			folded[id] = not switches[id]
		elseif string.sub(key, 1, 5) == "more/" then
			local id = string.sub(key, 6)
			expanded[id] = not expanded[id]
		else
			return
		end
		render(ui)
	end,
}
