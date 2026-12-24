-- OMP Identity — Tern chrome integration
-- Reads local per-pane JSON records written by the omp-identity OMP extension
-- and optionally merges live entries from omp-orchestrators.json.
-- Displays only repository, branch, issue/PR, and orchestrator binding (never worktree paths).

local MAX_REGISTRY_BYTES = 65536
local MAX_PREVIEW_ROWS = 6
local MAX_WIP_PANES = 64
local POLL_INTERVAL_MS = 2500
local MAX_DECISIONS_PER_RECORD = 64

local function isHex32(value: any): boolean
	return type(value) == "string" and #value == 32 and not string.find(value, "[^0-9a-f]")
end

type DecisionRecord = {
	binding: string,
	project: string?,
	delegated: boolean,
	responder: string?, -- "coordinator" | "independent": closed autonomously, read-only card
	reference: string,
	pr: number,
	goal: string?,
	at: number?,
}

type PaneRecord = {
	pane: string,
	pid: number?,
	procStart: string?,
	sessionId: string?,
	updatedAt: number?,
	repo: string?,
	branch: string?,
	issue: number?,
	pr: number?,
	role: string, -- "orchestrator" | "bound" | "solo"
	orchestratorPid: number?,
	orchestratorPane: string?,
	orchestratorProcStart: string?,
	orchestratorSessionId: string?,
	orchestratorAlive: boolean?,
	budget: string?,
	subject: string?,
	dispatchState: string?,
	wipActive: number?,
	wipDone: number?,
	wipPanes: { string }?,
	wipDonePanes: { string }?,
	wipLimit: number?,
	pendingDecisions: number?,
	pendingDecisionIds: { string }?,
	quietReview: boolean?,
	decisions: { DecisionRecord }?,
	openToken: string?,
	unnumberedDecisions: number?,
	synthetic: boolean?,
	baseRepo: string?,
	claimCount: number?,
}

local stateByPane: { [string]: PaneRecord } = {}
local livePaneHandles: { [string]: number } = {}
local paneToTab: { [string]: string } = {}
local tabToPanes: { [string]: { string } } = {}
local liveTabHandles: { [string]: number } = {}
local agentStateByPane: { [string]: string } = {}
local retiredIdentities: { [string]: boolean } = {}
local hasLivePaneSnapshot = false
local hasAgentSnapshot = false
local tabToPane: { [string]: string } = {}
local focusedPaneKey: string? = nil
local lastSignature = ""
local pollHandle: any = nil
local unloaded = false
local updatePanel: (() -> ())? = nil
local SELECTOR_BLOCK = "omp-identity.workers"
local SELECTOR_SHARE = 0.3 -- of the column it shares with the shown worker
local paneTitles: { [string]: string } = {}
local stateSince: { [string]: number } = {} -- seconds; only for state changes this window saw
local selectorByTab: { [string]: string } = {}
local underSelector: { [string]: string } = {} -- by tab: the pane right under its selector
local parkedPanes: { [string]: boolean } = {}
local syncSelectors: ((cx: any) -> ())? = nil

local function paneKey(value: any): string?
	if type(value) == "number" then
		if value <= 0 or value ~= value then
			return nil
		end
		return string.format("%.0f", value)
	end
	if type(value) == "string" and string.match(value, "^[1-9]%d*$") then
		return value
	end
	return nil
end

local function trimStr(value: any): string?
	if type(value) ~= "string" then
		return nil
	end
	local trimmed = string.match(value, "^%s*(.-)%s*$")
	if trimmed == nil or trimmed == "" then
		return nil
	end
	return trimmed
end

local function positiveInt(value: any): number?
	if type(value) == "number" and value > 0 and value == math.floor(value) then
		return value
	end
	if type(value) == "string" and string.match(value, "^[1-9]%d*$") then
		local n = tonumber(value)
		if n and n > 0 and n == math.floor(n) then
			return n
		end
	end
	return nil
end

local function clampText(text: string, limit: number): string
	if #text <= limit then
		return text
	end
	-- Bounds are characters, not bytes. Never cut a multi-byte subject in half.
	if (utf8.len(text) or 0) <= limit then return text end
	return string.sub(text, 1, (utf8.offset(text, limit) :: number) - 1) .. "…"
end

local function panesDirectory(): string?
	local explicit = trimStr(tern.getenv("OMP_IDENTITY_DIR"))
	if explicit then
		return explicit
	end
	local xdg = trimStr(tern.getenv("XDG_RUNTIME_DIR"))
	if xdg then
		return xdg .. "/omp-panes"
	end
	local state = trimStr(tern.getenv("XDG_STATE_HOME"))
	if state then
		return state .. "/omp-identity/panes"
	end
	local home = trimStr(tern.getenv("HOME"))
	return if home then home .. "/.local/state/omp-identity/panes" else nil
end

local function registryFilePath(): string
	local explicit = trimStr(tern.getenv("OMP_ORCHESTRATORS_REGISTRY"))
	if explicit then
		return explicit
	end
	local base = trimStr(tern.getenv("XDG_RUNTIME_DIR")) or "/tmp"
	return base .. "/omp-orchestrators.json"
end

local function repoNameFromKey(repoKey: string?): string?
	if not repoKey then
		return nil
	end
	local cleaned = string.gsub(repoKey, "/+$", "")
	local base = string.match(cleaned, "([^/]+)$")
	if base == ".git" then
		local parent = string.match(cleaned, "([^/]+)/%.git$")
		return parent
	end
	if base then
		local stripped = string.gsub(base, "%.git$", "")
		if stripped ~= "" then
			return stripped
		end
	end
	return nil
end

local function readJsonFile(path: string, maxBytes: number): any
	if not tern.fs.exists(path) then
		return nil
	end
	local okRead, content = pcall(tern.fs.read, path, maxBytes)
	if not okRead or type(content) ~= "string" or content == "" then
		return nil
	end
	local okDec, decoded = pcall(tern.json.decode, content)
	if not okDec or type(decoded) ~= "table" then
		return nil
	end
	return decoded
end

local function parsePaneRecord(raw: any, expectedKey: string): PaneRecord?
	if type(raw) ~= "table" then
		return nil
	end
	if raw.schema ~= 1 then
		return nil
	end
	local pKey = paneKey(raw.pane)
	if pKey ~= expectedKey then
		return nil
	end
	local role = trimStr(raw.role)
	if role ~= "orchestrator" and role ~= "bound" and role ~= "solo" then
		return nil
	end
	local budget = trimStr(raw.budget)
	if budget ~= "strict" and budget ~= "bounded" then
		budget = nil
	end
	local wipActive = if type(raw.wipActive) == "number" and raw.wipActive >= 0
		then math.floor(raw.wipActive)
		else nil
	local wipDone = if type(raw.wipDone) == "number" and raw.wipDone >= 0
		then math.floor(raw.wipDone)
		else nil
	local wipLimit = positiveInt(raw.wipLimit)
	local dispatchState = trimStr(raw.dispatchState)
	if dispatchState and (#dispatchState > 32 or not string.match(dispatchState, "^[a-z0-9_-]+$")) then
		dispatchState = nil
	end
	local function parsePaneIdList(value: any): { string }?
		if type(value) ~= "table" then
			return nil
		end
		local list: { string } = {}
		local seen: { [string]: boolean } = {}
		for _, item in ipairs(value) do
			if #list >= MAX_WIP_PANES then
				break
			end
			local id = paneKey(item)
			if id and not seen[id] then
				seen[id] = true
				table.insert(list, id)
			end
		end
		return list
	end
	local function parseDecisionIdList(value: any): { string }?
		if type(value) ~= "table" then
			return nil
		end
		local list: { string } = {}
		local seen: { [string]: boolean } = {}
		for _, item in ipairs(value) do
			if #list >= MAX_WIP_PANES then
				break
			end
			local id = trimStr(item)
			if id and #id <= 64 and string.match(id, "^[a-f0-9]+:[1-9]%d*:[1-9]%d*$") and not seen[id] then
				seen[id] = true
				table.insert(list, id)
			end
		end
		return list
	end
	local function parseDecisions(value: any): { DecisionRecord }?
		if type(value) ~= "table" then
			return nil
		end
		local list: { DecisionRecord } = {}
		local seen: { [string]: boolean } = {}
		for _, item in ipairs(value) do
			if #list >= MAX_DECISIONS_PER_RECORD then
				break
			end
			if type(item) == "table" then
				local reference = trimStr(item.reference)
				local pr = positiveInt(item.pr)
				local binding = item.binding
				-- An unknown responder is dropped, never shown as a pending card.
				local responderValid = item.responder == nil or item.responder == "coordinator" or item.responder == "independent"
				if responderValid and reference and pr and isHex32(binding) and #reference <= 10 and string.match(reference, "^D%d%d%d+$")
					and (tonumber(string.sub(reference, 2)) or 0) > 0 and not seen[binding] then
					seen[binding] = true
					local goal = trimStr(item.goal)
					local project = trimStr(item.project)
					table.insert(list, {
						binding = binding,
						project = if project then clampText(project, 48) else nil,
						delegated = item.delegated == true or item.responder ~= nil,
						responder = item.responder,
						reference = reference,
						pr = pr,
						goal = if goal then clampText(goal, 160) else nil,
						at = if type(item.at) == "number" and item.at > 0 then item.at else nil,
					})
				end
			end
		end
		return if #list > 0 then list else nil
	end
	local decisionIds = parseDecisionIdList(raw.pendingDecisionIds)
	local decisionCount = positiveInt(raw.pendingDecisions)
	if decisionIds ~= nil and #decisionIds > 0 then
		decisionCount = math.max(decisionCount or 0, #decisionIds)
	end
	return {
		pane = pKey,
		pid = positiveInt(raw.pid),
		procStart = trimStr(raw.procStart),
		sessionId = trimStr(raw.sessionId),
		updatedAt = if type(raw.updatedAt) == "number" then raw.updatedAt else nil,
		repo = repoNameFromKey(trimStr(raw.repo)),
		branch = trimStr(raw.branch),
		issue = positiveInt(raw.issue),
		pr = positiveInt(raw.pr),
		role = role,
		orchestratorPid = positiveInt(raw.orchestratorPid),
		orchestratorPane = paneKey(raw.orchestratorPane),
		orchestratorProcStart = trimStr(raw.orchestratorProcStart),
		orchestratorSessionId = trimStr(raw.orchestratorSessionId),
		orchestratorAlive = if type(raw.orchestratorAlive) == "boolean" then raw.orchestratorAlive else nil,
		budget = budget,
		subject = trimStr(raw.subject),
		dispatchState = dispatchState,
		wipActive = wipActive,
		wipDone = wipDone,
		wipPanes = parsePaneIdList(raw.wipPanes),
		wipDonePanes = parsePaneIdList(raw.wipDonePanes),
		wipLimit = wipLimit,
		pendingDecisions = decisionCount,
		quietReview = raw.quietReview == true,
		pendingDecisionIds = if decisionIds and #decisionIds > 0 then decisionIds else nil,
		decisions = parseDecisions(raw.decisions),
		openToken = if isHex32(raw.openToken) then raw.openToken else nil,
		unnumberedDecisions = positiveInt(raw.unnumberedDecisions),
	}
end

-- The split that holds the selector on top; its second side holds the shown worker.
local function selectorSplit(node: any, selector: number): any
	if type(node) ~= "table" or node.split == nil then return nil end
	if node.split == "down" and type(node[1]) == "table" and node[1].pane == selector then return node end
	return selectorSplit(node[1], selector) or selectorSplit(node[2], selector)
end

local function captureWindowState(cx: any)
	if cx == nil then
		return
	end
	if cx.session ~= nil then
		local nextPaneToTab: { [string]: string } = {}
		local nextTabToPanes: { [string]: { string } } = {}
		local nextTabHandles: { [string]: number } = {}
		local panesUpdated = false

		local okPanes, panes = pcall(function()
			return cx.session:panes()
		end)
		if okPanes and type(panes) == "table" then
			local handles: { [string]: number } = {}
			local titles: { [string]: string } = {}
			local selectors: { [string]: string } = {}
			parkedPanes = {}
			for _, info in ipairs(panes) do
				local k = paneKey(info.pane)
				if k then
					handles[k] = info.pane
					titles[k] = info.title
					if info.parked == true then
						parkedPanes[k] = true
					else
						local tk = paneKey(info.tab)
						if tk then
							if info.block == SELECTOR_BLOCK and selectors[tk] == nil then
								selectors[tk] = k
							end
							nextPaneToTab[k] = tk
							nextTabHandles[tk] = info.tab
							if nextTabToPanes[tk] == nil then
								nextTabToPanes[tk] = {}
							end
							table.insert(nextTabToPanes[tk], k)
						end
					end
				end
			end
			for _, list in pairs(nextTabToPanes) do
				table.sort(list)
			end
			livePaneHandles = handles
			paneTitles = titles
			selectorByTab = selectors
			underSelector = {}
			for tab, selector in pairs(selectors) do
				local layout = cx.session:layout(nextTabHandles[tab])
				local split = if layout then selectorSplit(layout.root, handles[selector]) else nil
				local below = if split then split[2] else nil
				while type(below) == "table" and below.split ~= nil do below = below[1] end
				underSelector[tab] = if type(below) == "table" then paneKey(below.pane) :: string else nil :: any
			end
			hasLivePaneSnapshot = true
			panesUpdated = true
		end

		local okTabs, tabs = pcall(function()
			return cx.session:tabs()
		end)
		if okTabs and type(tabs) == "table" then
			local map: { [string]: string } = {}
			for _, tab in ipairs(tabs) do
				local tid = paneKey(tab.id)
				local pid = paneKey(tab.pane)
				if tid then
					nextTabHandles[tid] = tab.id
					if pid then
						map[tid] = pid
						if nextTabToPanes[tid] == nil then
							nextTabToPanes[tid] = { pid }
						end
						if nextPaneToTab[pid] == nil then
							nextPaneToTab[pid] = tid
						end
					end
				end
			end
			tabToPane = map
			liveTabHandles = nextTabHandles
			if panesUpdated then
				paneToTab = nextPaneToTab
				tabToPanes = nextTabToPanes
			end
		elseif panesUpdated then
			paneToTab = nextPaneToTab
			tabToPanes = nextTabToPanes
			if next(nextTabHandles) ~= nil then
				liveTabHandles = nextTabHandles
			end
		end

		local okFocus, focused = pcall(function()
			return cx.session:focused()
		end)
		if okFocus then
			focusedPaneKey = paneKey(focused)
		end
	end

	if cx.agents ~= nil then
		local okAgents, agents = pcall(function()
			return cx.agents:list()
		end)
		if okAgents and type(agents) == "table" then
			local states: { [string]: string } = {}
			local since: { [string]: number } = {}
			for _, agent in ipairs(agents) do
				local k = paneKey(agent.pane)
				local st = trimStr(agent.state)
				if k and st then
					states[k] = st
					local previous = agentStateByPane[k]
					since[k] = if previous ~= nil and previous ~= st then os.time() else stateSince[k]
				end
			end
			agentStateByPane = states
			stateSince = since
			hasAgentSnapshot = true
		end
	end
end

local function isAgentAlive(key: string?): boolean
	if not key then
		return false
	end
	if hasAgentSnapshot then
		local st = agentStateByPane[key]
		return st ~= nil and st ~= "exited"
	end
	return false
end

local function isOmpPaneAlive(key: string?): boolean
	if not key then
		return false
	end
	if hasLivePaneSnapshot and livePaneHandles[key] == nil then
		return false
	end
	return isAgentAlive(key)
end

local function activeIssueOrPr(rec: PaneRecord): number?
	return rec.pr or rec.issue
end

local function isOrchestratorReachable(rec: PaneRecord, records: { [string]: PaneRecord }?): boolean
	local map = records or stateByPane
	local parent = if rec.orchestratorPane then map[rec.orchestratorPane] else nil
	return rec.orchestratorAlive == true and parent ~= nil
		and parent.role == "orchestrator"
		and parent.pid ~= nil and parent.pid == rec.orchestratorPid
		and parent.procStart ~= nil and parent.procStart == rec.orchestratorProcStart
		and parent.sessionId ~= nil and parent.sessionId == rec.orchestratorSessionId
		and isOmpPaneAlive(parent.pane)
end

local function effectiveDispatchState(rec: PaneRecord): string?
	local st = agentStateByPane[rec.pane]
	if st == "working" or st == "waiting_input" then
		return nil
	end
	if rec.dispatchState and rec.dispatchState ~= "working" then
		return rec.dispatchState
	end
	return nil
end

local function paneStateBadge(rec: PaneRecord): string?
	local st = agentStateByPane[rec.pane]
	if st == "working" then
		return "working"
	end
	if st == "waiting_input" then
		return "waiting"
	end
	local mark = effectiveDispatchState(rec)
	if mark then
		return mark
	end
	if st == "idle" then
		return "idle"
	end
	return nil
end

type WipDetails = {
	active: number?,
	limit: number?,
	done: number,
	working: number,
	waiting: number,
	decisions: number,
}

local function addRecordDecisions(
	rec: PaneRecord,
	seenIds: { [string]: boolean },
	fallbackMax: number
): number
	if rec.pendingDecisionIds ~= nil and #rec.pendingDecisionIds > 0 then
		for _, id in ipairs(rec.pendingDecisionIds) do
			seenIds[id] = true
		end
		if #rec.pendingDecisionIds >= MAX_WIP_PANES and rec.pendingDecisions ~= nil then
			return math.max(fallbackMax, rec.pendingDecisions)
		end
		return fallbackMax
	end
	if rec.pendingDecisions and rec.pendingDecisions > 0 then
		return math.max(fallbackMax, rec.pendingDecisions)
	end
	return fallbackMax
end

-- Operator-held proposals still to settle: distinct ids across `recs`, minus every binding some
-- live record reports confirmed (a stale pending copy on another pane keeps its id until it refreshes).
-- `pendingDecisions` without ids stays a fallback for records that predate the id list.
local function reviewDecisionCount(recs: { PaneRecord }): number
	local seenIds: { [string]: boolean } = {}
	local fallbackMax = 0
	for _, r in ipairs(recs) do
		fallbackMax = addRecordDecisions(r, seenIds, fallbackMax)
	end
	local idCount = 0
	for _ in pairs(seenIds) do
		idCount += 1
	end
	local confirmed: { [string]: boolean } = {}
	for key, rec in pairs(stateByPane) do
		if rec.decisions ~= nil and isOmpPaneAlive(key) then
			for _, d in ipairs(rec.decisions) do
				if d.responder ~= nil then
					confirmed[d.binding] = true
				end
			end
		end
	end
	local overridden: { [string]: boolean } = {}
	local stale = 0
	for _, r in ipairs(recs) do
		if r.decisions ~= nil and r.pendingDecisionIds ~= nil then
			for _, d in ipairs(r.decisions) do
				if d.responder == nil and not d.delegated and confirmed[d.binding] and not overridden[d.binding] then
					overridden[d.binding] = true
					stale += 1
				end
			end
		end
	end
	return math.max(idCount - stale, fallbackMax, 0)
end

local function countDistinctDecisions(recs: { PaneRecord }, waitingPanes: { string }?): number
	local reviewCount = reviewDecisionCount(recs)
	local waitingCount = 0
	if waitingPanes then
		local seenWait: { [string]: boolean } = {}
		for _, pKey in ipairs(waitingPanes) do
			if not seenWait[pKey] and agentStateByPane[pKey] == "waiting_input" then
				seenWait[pKey] = true
				waitingCount += 1
			end
		end
	end
	return reviewCount + waitingCount
end

local function liveWipDetails(orch: PaneRecord, records: { [string]: PaneRecord }?): WipDetails
	local empty: WipDetails = {
		active = nil,
		limit = nil,
		done = 0,
		working = 0,
		waiting = 0,
		decisions = 0,
	}
	if orch.role ~= "orchestrator" then
		return empty
	end
	local map = records or stateByPane
	local openSet: { [string]: boolean } = {}
	local doneSet: { [string]: boolean } = {}
	local groupRecords: { PaneRecord } = { orch }
	for _, child in pairs(map) do
		if child.role == "bound" and child.orchestratorPane == orch.pane
			and isOrchestratorReachable(child, map) and isOmpPaneAlive(child.pane) then
			openSet[child.pane] = true
			table.insert(groupRecords, child)
			if child.dispatchState == "done" then
				doneSet[child.pane] = true
			end
		end
	end
	if orch.wipPanes ~= nil then
		for _, pKey in ipairs(orch.wipPanes) do
			local openInTern = (not hasLivePaneSnapshot) or (livePaneHandles[pKey] ~= nil)
			local notExited = (not hasAgentSnapshot) or (agentStateByPane[pKey] ~= "exited")
			if openInTern and notExited then
				openSet[pKey] = true
			end
		end
		if orch.wipDonePanes ~= nil then
			for _, pKey in ipairs(orch.wipDonePanes) do
				if openSet[pKey] then
					doneSet[pKey] = true
				end
			end
		end
	end

	local unionCount = 0
	local workingCount = 0
	local waitingCount = 0
	local doneCount = 0
	for pKey in pairs(openSet) do
		unionCount += 1
		local st = agentStateByPane[pKey]
		local child = map[pKey]
		local mark = if child then effectiveDispatchState(child) else nil
		if st == "working" then
			workingCount += 1
		elseif st == "waiting_input"
			or mark == "blocked"
			or mark == "needs-decision"
			or (child ~= nil and reviewDecisionCount({ child }) > 0) then
			waitingCount += 1
		elseif doneSet[pKey] then
			doneCount += 1
		end
	end

	local decisions = countDistinctDecisions(groupRecords, { orch.pane })

	local active: number? = nil
	if orch.wipPanes ~= nil then
		if #orch.wipPanes >= MAX_WIP_PANES and orch.wipActive ~= nil then
			unionCount = math.max(unionCount, orch.wipActive)
		end
		if orch.wipDonePanes ~= nil and #orch.wipDonePanes >= MAX_WIP_PANES and orch.wipDone ~= nil then
			doneCount = math.min(unionCount, math.max(doneCount, orch.wipDone))
		end
		active = unionCount
	elseif orch.wipActive ~= nil then
		active = math.max(orch.wipActive, unionCount)
		doneCount = math.min(active :: number, math.max(orch.wipDone or 0, doneCount))
	elseif unionCount > 0 then
		active = unionCount
	end

	return {
		active = active,
		limit = orch.wipLimit,
		done = doneCount,
		working = workingCount,
		waiting = waitingCount,
		decisions = decisions,
	}
end

local function byPane(a: PaneRecord, b: PaneRecord): boolean
	return (livePaneHandles[a.pane] or 0) < (livePaneHandles[b.pane] or 0)
end

-- In launch order: rows must not move under the pointer when a state changes.
local function workersOf(orch: PaneRecord): { PaneRecord }
	local list: { PaneRecord } = {}
	for key, rec in pairs(stateByPane) do
		if rec.role == "bound" and rec.orchestratorPane == orch.pane
			and isOmpPaneAlive(key) and isOrchestratorReachable(rec) then
			table.insert(list, rec)
		end
	end
	table.sort(list, byPane)
	return list
end

-- A selector follows the orchestrator of its tab; with two of them, it could not tell which one.
local function tabOrchestrator(tab: string?): PaneRecord?
	local found: PaneRecord? = nil
	for _, key in ipairs(if tab then tabToPanes[tab] or {} else {}) do
		local rec = stateByPane[key]
		if rec and rec.role == "orchestrator" and isOmpPaneAlive(key) then
			if found then return nil end
			found = rec
		end
	end
	return found
end

local function decisionLabel(count: number): string?
	if count <= 0 then
		return nil
	end
	if count == 1 then
		return "⚠ decision"
	end
	return string.format("⚠ %d decisions", count)
end

local function wipSuffix(rec: PaneRecord, records: { [string]: PaneRecord }?): string
	local info = liveWipDetails(rec, records)
	local donePart = if info.done > 0 then string.format(" (%d done)", info.done) else ""
	if info.active ~= nil and info.limit ~= nil then
		return string.format(" · %d/%d WIP%s", info.active, info.limit, donePart)
	end
	if info.active ~= nil then
		return string.format(" · %d WIP%s", info.active, donePart)
	end
	return ""
end

local function formatLiveCounts(
	active: number?,
	working: number,
	waiting: number,
	done: number,
	decisions: number
): string?
	local base: string? = if active ~= nil then tostring(active) else nil
	local tokens: { string } = {}
	if decisions > 0 then
		table.insert(tokens, if decisions == 1 then "⚠" else ("⚠" .. tostring(decisions)))
	end
	if working > 0 then
		table.insert(tokens, tostring(working) .. "⚡")
	end
	if waiting > 0 then
		table.insert(tokens, tostring(waiting) .. "?")
	end
	if done > 0 then
		table.insert(tokens, tostring(done) .. "✓")
	end
	if base and #tokens > 0 then
		return base .. " (" .. table.concat(tokens, " ") .. ")"
	end
	if base then
		return base
	end
	if #tokens > 0 then
		return table.concat(tokens, " ")
	end
	return nil
end

local function nowMs(): number?
	local ok, seconds = pcall(function()
		return os.time()
	end)
	if ok and type(seconds) == "number" then
		return seconds * 1000
	end
	return nil
end

-- Decision details are part of the visible card; the age bucket refreshes it each minute.
local function decisionSignature(rec: PaneRecord): string
	if rec.decisions == nil then
		return (rec.openToken or "") .. ":" .. tostring(rec.unnumberedDecisions or "")
	end
	local parts: { string } = {}
	for _, d in ipairs(rec.decisions) do
		table.insert(parts, string.format("%s:%s:%s:%d:%s:%s:%s", d.binding, d.reference, d.project or "",
			d.pr, d.goal or "", tostring(d.at or ""), tostring(d.delegated) .. ":" .. (d.responder or "")))
	end
	table.insert(parts, (rec.openToken or "") .. ":" .. tostring(rec.unnumberedDecisions or ""))
	local now = nowMs()
	return table.concat(parts, ",") .. "@" .. tostring(if now then math.floor(now / 60000) else "")
end

local function computeSignature(records: { [string]: PaneRecord }): string
	local keys: { string } = {}
	for k in pairs(records) do
		table.insert(keys, k)
	end
	table.sort(keys)
	local parts: { string } = {}
	for _, k in ipairs(keys) do
		local r = records[k]
		local details = if r.role == "orchestrator" then liveWipDetails(r, records) else nil
		local detailSig = if details
			then string.format(
				"%s/%s:%d:%d:%d:%d",
				tostring(details.active or ""),
				tostring(details.limit or ""),
				details.working,
				details.waiting,
				details.done,
				details.decisions
			)
			else ""
		table.insert(
			parts,
			table.concat({
				k,
				r.role,
				paneToTab[k] or "",
				tostring(r.pid or ""),
				r.procStart or "",
				r.sessionId or "",
				r.repo or "",
				r.branch or "",
				tostring(r.issue or ""),
				tostring(r.pr or ""),
				tostring(r.orchestratorPid or ""),
				r.orchestratorPane or "",
				r.orchestratorProcStart or "",
				r.orchestratorSessionId or "",
				tostring(r.orchestratorAlive),
				r.budget or "",
				r.subject or "",
				r.dispatchState or "",
				tostring(r.pendingDecisions or 0),
				if r.pendingDecisionIds then table.concat(r.pendingDecisionIds, ",") else "",
				decisionSignature(r),
				detailSig,
				agentStateByPane[k] or "",
				tostring(isOmpPaneAlive(k)),
				tostring(isOrchestratorReachable(r, records)),
			}, "|")
		)
	end
	local focusedTab = paneToTab[focusedPaneKey or ""]
	local selector = if focusedTab then selectorByTab[focusedTab] else nil
	return table.concat(parts, "\n") .. "\n@" .. (focusedPaneKey or "") .. "|" .. (selector or "")
end

local function refreshIfChanged(records: { [string]: PaneRecord })
	local sig = computeSignature(records)
	if sig ~= lastSignature then
		lastSignature = sig
		pcall(tern.chrome.refresh)
		if updatePanel then updatePanel() end
	end
end

-- The helper validates and reads from a held physical cwd; the path is argv[1].

-- R records already passed reader.sh's process-start check. Only registry-only
-- panes need a separate P probe; never let one override a published session.
local function parseRecords(stdout: string, registry: any?): { [string]: PaneRecord }
	local records: { [string]: PaneRecord } = {}
	local processes: { [string]: string } = {}
	for line in string.gmatch(stdout, "[^\n]+") do
		local pid, start = string.match(line, "^P (%d+) (%d+)$")
		if pid and start then processes[pid] = start end
		local name, json = string.match(line, "^R ([^ ]+) (.*)$")
		if name and json then
			local key, filePid, fileStart = string.match(name, "^([1-9]%d*)%-([1-9]%d*)%-(%d+)%.json$")
			if key and filePid and fileStart and isOmpPaneAlive(key) then
				local decoded, raw = pcall(tern.json.decode, json)
				local rec = if decoded then parsePaneRecord(raw, key) else nil
				if rec and tostring(rec.pid) == filePid and rec.procStart == fileStart
					and rec.sessionId and rec.updatedAt and not retiredIdentities[key .. ":" .. filePid .. ":" .. fileStart] then
					local previous = records[key]
					if not previous or (rec.updatedAt :: number) > (previous.updatedAt or 0) then
						records[key] = rec
					end
				end
			end
		end
	end
	if type(registry) == "table" then
		for _, entry in ipairs(registry) do
			if type(entry) ~= "table" then continue end
			local key = paneKey(entry.tern_pane)
			local pid = positiveInt(entry.pid)
			local start = if pid then processes[tostring(pid)] else nil
			if not key or not pid or not start or not isOmpPaneAlive(key)
				or retiredIdentities[key .. ":" .. tostring(pid) .. ":" .. start]
				or (entry.proc_start ~= nil and entry.proc_start ~= start) then continue end
			local existing = records[key]
			local limit = positiveInt(entry.wip_limit)
			if existing == nil then
				local base = repoNameFromKey(trimStr(entry.slug) or trimStr(entry.repo))
				records[key] = {
					pane = key, pid = pid, procStart = start,
					repo = base, baseRepo = base, claimCount = 1,
					role = "orchestrator", wipLimit = limit, synthetic = true,
				}
			elseif existing.synthetic and existing.pid == pid and existing.procStart == start then
				local count = (existing.claimCount or 1) + 1
				existing.claimCount = count
				if existing.baseRepo then existing.repo = existing.baseRepo .. " +" .. tostring(count - 1) end
				if limit then existing.wipLimit = (existing.wipLimit or 0) + limit end
			end
		end
	end
	return records
end

local readerInFlight = false
local resyncPending = false

local function syncState(cx: any)
	if unloaded then return end
	if cx ~= nil then
		captureWindowState(cx)
		refreshIfChanged(stateByPane)
	end
	if readerInFlight then
		resyncPending = true
		return
	end
	readerInFlight = true
	resyncPending = false
	local registry = readJsonFile(registryFilePath(), MAX_REGISTRY_BYTES)
	local argv = { "sh", tern.plugin.dir .. "/reader.sh", panesDirectory() or "" }
	if type(registry) == "table" then
		for _, entry in ipairs(registry) do
			local pid = if type(entry) == "table" then positiveInt(entry.pid) else nil
			if pid then table.insert(argv, tostring(pid)) end
		end
	end
	local ok = pcall(function()
		tern.process.run(argv, { timeout_ms = 2000 }, function(result, freshCx)
			readerInFlight = false
			if unloaded then return end
			if freshCx ~= nil then captureWindowState(freshCx) end
			stateByPane = if result.status == 0 and not result.timed_out then parseRecords(result.stdout, registry) else {}
			refreshIfChanged(stateByPane)
			if syncSelectors and freshCx ~= nil then syncSelectors(freshCx) end
			if resyncPending then
				resyncPending = false
				syncState(freshCx)
			end
		end)
	end)
	if not ok then
		readerInFlight = false
		resyncPending = false
		stateByPane = {}
		refreshIfChanged(stateByPane)
	end
end

local function schedulePoll()
	if unloaded then
		return
	end
	if pollHandle ~= nil then
		pcall(function()
			pollHandle:cancel()
		end)
		pollHandle = nil
	end
	pollHandle = tern.timer(POLL_INTERVAL_MS, function(cx)
		pollHandle = nil
		if unloaded then
			return
		end
		syncState(cx)
		schedulePoll()
	end)
end

local function formatTabLabel(rec: PaneRecord, paneCount: number): string?
	local parts: { string } = {}
	local num = activeIssueOrPr(rec)
	if rec.role == "orchestrator" then
		local head = if rec.repo then ("★ " .. rec.repo) else "★ ORCH"
		table.insert(parts, head)
		if rec.branch then
			table.insert(parts, rec.branch)
		end
		if rec.repo then
			table.insert(parts, "ORCH")
		end
	elseif rec.role == "bound" then
		local head = if rec.repo then ("↳ " .. rec.repo) else "↳"
		table.insert(parts, head)
		if num then
			table.insert(parts, "#" .. tostring(num))
		end
		if rec.branch then
			table.insert(parts, rec.branch)
		end
	else
		if not rec.repo then
			return nil
		end
		table.insert(parts, rec.repo)
		if num then
			table.insert(parts, "#" .. tostring(num))
		end
		if rec.branch then
			table.insert(parts, rec.branch)
		end
	end
	local label = table.concat(parts, " · ")
	if paneCount > 1 then
		label = label .. string.format(" (%d)", paneCount)
	end
	return label
end

local function panesInTab(tab: any): { string }
	local tid = paneKey(tab.id)
	if tid and tabToPanes[tid] and #tabToPanes[tid] > 0 then
		return tabToPanes[tid]
	end
	local pKey = paneKey(tab.pane) or (if tid then tabToPane[tid] else nil)
	if pKey then
		return { pKey }
	end
	return {}
end

tern.chrome.tab_title(function(tab)
	local focusedInTab = paneKey(tab.pane) or tabToPane[paneKey(tab.id) or ""]
	local tabPanes = panesInTab(tab)
	local tabOrchs: { PaneRecord } = {}
	local tabBounds: { PaneRecord } = {}
	for _, pKey in ipairs(tabPanes) do
		local r = stateByPane[pKey]
		if r and isOmpPaneAlive(pKey) then
			if r.role == "orchestrator" then
				table.insert(tabOrchs, r)
			elseif r.role == "bound" and isOrchestratorReachable(r) then
				table.insert(tabBounds, r)
			end
		end
	end

	local hasUserName = tab.name ~= nil and tab.name ~= ""

	-- Case 1: Tab holds an orchestrator -> anchor title on the orchestrator and append live counters (even on named tabs).
	if #tabOrchs > 0 then
		local orch = tabOrchs[1]
		if focusedInTab then
			for _, candidate in ipairs(tabOrchs) do
				if candidate.pane == focusedInTab then
					orch = candidate
					break
				end
			end
		end
		local info = liveWipDetails(orch)
		local badge = formatLiveCounts(
			info.active,
			info.working,
			info.waiting,
			info.done,
			info.decisions
		)
		if hasUserName then
			if badge then
				return tab.name .. " · " .. badge
			end
			return nil
		end
		if badge then
			local head = if orch.repo then ("★ " .. orch.repo) else "★ ORCH"
			return head .. " · " .. badge
		end
		return formatTabLabel(orch, tab.panes or 1)
	end

	-- Case 2: Overflow or stray tab holding supervised bound children of an orchestrator in another tab.
	if #tabBounds > 0 then
		local working, waiting, done = 0, 0, 0
		for _, child in ipairs(tabBounds) do
			local st = agentStateByPane[child.pane]
			local mark = effectiveDispatchState(child)
			if st == "working" then
				working += 1
			elseif st == "waiting_input" or mark == "blocked" or mark == "needs-decision" or reviewDecisionCount({ child }) > 0 then
				waiting += 1
			elseif mark == "done" then
				done += 1
			end
		end
		local decisions = countDistinctDecisions(tabBounds, nil)
		local subBadge = formatLiveCounts(#tabBounds, working, waiting, done, decisions)
		if hasUserName then
			if subBadge then
				return tab.name .. " · " .. subBadge
			end
			return nil
		end
		if #tabBounds > 1 and subBadge then
			local parentKey = tabBounds[1].orchestratorPane
			local parent = if parentKey then stateByPane[parentKey] else nil
			local parentName = if parent and parent.repo then parent.repo else "ORCH"
			return "↳ " .. parentName .. " · " .. subBadge
		end
		local baseLabel = formatTabLabel(tabBounds[1], 1)
		if baseLabel and subBadge then
			return baseLabel .. " · " .. subBadge
		end
		return baseLabel
	end

	-- Case 3: Solo / non-orchestrator tab -> preserve user-renamed tabs verbatim.
	if hasUserName then
		return nil
	end
	if not focusedInTab then
		return nil
	end
	local rec = stateByPane[focusedInTab]
	if not rec then
		return nil
	end
	return formatTabLabel(rec, tab.panes or 1)
end)

tern.chrome.status(function(pane)
	local pKey = paneKey(pane.pane)
	if not pKey then
		return nil
	end
	local rec = stateByPane[pKey]
	if not rec then
		return nil
	end

	local segments: { any } = {}
	if rec.repo then
		table.insert(segments, { text = rec.repo, icon = "folder" })
	end
	local num = activeIssueOrPr(rec)
	if num then
		table.insert(segments, { text = "#" .. tostring(num), tone = "accent" })
	end

	if rec.role == "orchestrator" then
		local info = liveWipDetails(rec)
		table.insert(segments, {
			text = "★ ORCH" .. wipSuffix(rec),
			tone = "accent",
		})
		local dLabel = decisionLabel(info.decisions)
		if dLabel then
			table.insert(segments, {
				text = dLabel,
				tone = "warn",
			})
		end
		local tab = paneToTab[rec.pane]
		local workers = if tab and selectorByTab[tab] == nil and tabOrchestrator(tab) == rec then #workersOf(rec) else 0
		if workers > 0 then
			table.insert(segments, {
				text = if workers == 1 then "Voir le worker" else string.format("Voir les %d workers", workers),
				icon = "layers",
				command = "plugin.omp-identity.workers",
			})
		end
	elseif rec.role == "bound" then
		local reachable = isOrchestratorReachable(rec)
		local canFocus = reachable and rec.orchestratorPane ~= nil and isOmpPaneAlive(rec.orchestratorPane)
		if not reachable then
			table.insert(segments, {
				text = "↳ ORCH offline",
				tone = "error",
			})
			local dLabel = decisionLabel(reviewDecisionCount({ rec }))
			if dLabel then
				table.insert(segments, {
					text = dLabel,
					tone = "warn",
				})
			end
		else
			local mark = effectiveDispatchState(rec)
			local dLabel = decisionLabel(reviewDecisionCount({ rec }))
			local statePart = if dLabel then (" · " .. dLabel) elseif mark then (" · " .. mark) else ""
			local budgetPart = if rec.budget then (" · " .. rec.budget) else ""
			local arrow = if canFocus then " ↗" else ""
			table.insert(segments, {
				text = "↳ ORCH" .. statePart .. budgetPart .. arrow,
				tone = if dLabel then "warn" elseif mark == "done" then "muted" else "warn",
				command = if canFocus then "plugin.omp-identity.focus-orchestrator" else nil,
			})
		end
	else
		local dLabel = decisionLabel(reviewDecisionCount({ rec }))
		if dLabel then
			table.insert(segments, {
				text = dLabel,
				tone = "warn",
			})
		end
	end

	if #segments == 0 then
		return nil
	end
	return segments
end)

type PaneIdentity = { pane: string, pid: number?, procStart: string?, sessionId: string?, openToken: string? }

local function identityOf(rec: PaneRecord): PaneIdentity
	return { pane = rec.pane, pid = rec.pid, procStart = rec.procStart, sessionId = rec.sessionId, openToken = rec.openToken }
end

local function sameIdentity(cur: PaneRecord?, want: PaneIdentity): boolean
	return cur ~= nil and cur.pane == want.pane and cur.pid == want.pid and cur.procStart == want.procStart
		and cur.sessionId == want.sessionId and cur.openToken == want.openToken
end

-- Actions read independently of polling. A session switch can keep the same PID and start time.
local function freshRead(use: ({ [string]: PaneRecord }, any) -> (), registryPid: number?): boolean
	local dir = panesDirectory()
	if dir == nil and not registryPid then return false end
	local argv = { "sh", tern.plugin.dir .. "/reader.sh", dir or "" }
	if registryPid then table.insert(argv, tostring(registryPid)) end
	local ok = pcall(function()
		tern.process.run(argv, { timeout_ms = 2000 }, function(result, freshCx)
			if unloaded or result.status ~= 0 or result.timed_out or freshCx == nil then return end
			captureWindowState(freshCx)
			local registry = if registryPid then readJsonFile(registryFilePath(), MAX_REGISTRY_BYTES) else nil
			use(parseRecords(result.stdout, registry), freshCx)
		end)
	end)
	return ok
end

-- A worker can leave or change groups without changing its own session.
local function paneBinding(rec: PaneRecord): string
	if rec.role ~= "bound" then return rec.role end
	return table.concat({ rec.role, rec.orchestratorPane or "", tostring(rec.orchestratorPid or ""),
		rec.orchestratorProcStart or "", rec.orchestratorSessionId or "" }, ":")
end

-- A concurrent poll can also invalidate a click while the action's own read is in flight.
local function stillBound(child: PaneRecord, parent: string, records: { [string]: PaneRecord }): boolean
	local current = records[child.pane]
	return current ~= nil and sameIdentity(current, child) and current.role == "bound"
		and current.orchestratorPane == parent and isOrchestratorReachable(current, records)
end

-- The shown worker is the one under the selector, else the first one in the orchestrator's tab.
-- Nothing else records the choice.
local function shownWorker(orch: PaneRecord): PaneRecord?
	local tab = paneToTab[orch.pane]
	local first: PaneRecord? = nil
	for _, rec in ipairs(workersOf(orch)) do
		if tab and rec.pane == underSelector[tab] then return rec end
		if first == nil and paneToTab[rec.pane] == tab then first = rec end
	end
	return first
end

local function openSelector(cx: any, orchKey: string)
	local handle, tab = livePaneHandles[orchKey], paneToTab[orchKey]
	local orch = tabOrchestrator(tab)
	if handle == nil or tab == nil or orch == nil or orch.pane ~= orchKey or selectorByTab[tab] ~= nil then return end
	local shown = shownWorker(orch)
	cx:new_block(SELECTOR_BLOCK, {}, "split", if shown
		then { target = livePaneHandles[shown.pane], dir = "up", ratio = SELECTOR_SHARE, focus = false }
		else { target = handle, dir = "right", focus = false })
	captureWindowState(cx)
	refreshIfChanged(stateByPane)
	if syncSelectors then syncSelectors(cx) end
end

-- Shows one worker under the selector: it trades places with the shown one, which keeps running,
-- parked or in the background tab. Same block, same process. `records` come from the read that
-- allowed the action: a second read could outlive what the first one checked. False: nothing moved.
local function place(cx: any, records: { [string]: PaneRecord }, selector: string, key: string): boolean
	local tab, child = paneToTab[selector], stateByPane[key]
	local orch = tabOrchestrator(tab)
	local handle, under = livePaneHandles[key], livePaneHandles[selector]
	if tab == nil or selectorByTab[tab] ~= selector or not orch or not child
		or handle == nil or under == nil then return false end
	local function verified(rec: PaneRecord): boolean
		return stillBound(rec, orch.pane, records) and stillBound(rec, orch.pane, stateByPane)
	end
	if not sameIdentity(records[orch.pane], orch) or not verified(child) then return false end
	local shown = shownWorker(orch)
	if shown and shown.pane == key then
		cx.layout:focus(handle)
		return true
	end
	-- The block that leaves must still be that worker too.
	if shown and not verified(shown) then return false end
	if shown then
		if not cx.layout:move(handle, livePaneHandles[shown.pane], "swap", { focus = false }) then return false end
	else
		if not cx.layout:move(handle, under, "down", { focus = false }) then return false end
		local tabHandle = liveTabHandles[tab]
		local layout = cx.session:layout(tabHandle)
		local split = if layout then selectorSplit(layout.root, under) else nil
		if split then cx.layout:set_ratio(tabHandle, split.id, SELECTOR_SHARE) end
	end
	captureWindowState(cx)
	refreshIfChanged(stateByPane)
	if syncSelectors then syncSelectors(cx) end
	return true
end

local function showVerified(selector: string, key: string)
	local orch, child = tabOrchestrator(paneToTab[selector]), stateByPane[key]
	if not orch or not child then return end
	freshRead(function(records, freshCx)
		if sameIdentity(tabOrchestrator(paneToTab[selector]), orch) and sameIdentity(stateByPane[key], child) then
			place(freshCx, records, selector, key)
		end
	end)
end

-- Goes to a pane its caller has just verified. Focusing a parked one would insert it into the tab on
-- screen: a worker shows under its selector when it can, and any other block opens in its own tab.
local function reveal(cx: any, records: { [string]: PaneRecord }, key: string)
	local handle, rec = livePaneHandles[key], stateByPane[key]
	if not handle then return end
	if not parkedPanes[key] then
		cx.layout:focus(handle)
		return
	end
	local tab = if rec and rec.role == "bound" then paneToTab[rec.orchestratorPane or ""] else nil
	local selector = if tab then selectorByTab[tab] else nil
	if selector and place(cx, records, selector, key) then
		cx.layout:focus(handle)
	else
		cx.layout:move_to_new_tab(handle, nil, { focus = true })
	end
end

local function focusVerified(key: string, boundKey: string?)
	local target = stateByPane[key]
	if not target then return end
	local bound = if boundKey then stateByPane[boundKey] else nil
	local binding = paneBinding(target)
	local function matches(current: PaneRecord?): boolean
		return current ~= nil and sameIdentity(current, target) and paneBinding(current) == binding
	end
	freshRead(function(records, freshCx)
		if not matches(records[key]) or not matches(stateByPane[key]) then return end
		if bound and not (stillBound(bound, key, records) and stillBound(bound, key, stateByPane)) then return end
		reveal(freshCx, records, key)
	end, if target.synthetic then target.pid else nil)
end

tern.command({
	id = "focus-orchestrator",
	title = "Focus parent orchestrator pane",
	icon = "corner-down-right",
	available = function(cx)
		local focused = paneKey(cx.session:focused())
		if not focused then
			return false
		end
		local rec = stateByPane[focused]
		return rec ~= nil
			and rec.role == "bound"
			and rec.orchestratorPane ~= nil
			and isOrchestratorReachable(rec)
			and isOmpPaneAlive(rec.orchestratorPane)
			and livePaneHandles[rec.orchestratorPane] ~= nil
	end,
	run = function(cx)
		captureWindowState(cx)
		local focused = paneKey(cx.session:focused())
		if not focused then
			return
		end
		local rec = stateByPane[focused]
		if not rec or rec.role ~= "bound" or not rec.orchestratorPane then
			return
		end
		if not isOrchestratorReachable(rec) or not isOmpPaneAlive(rec.orchestratorPane) then
			return
		end
		focusVerified(rec.orchestratorPane, focused)
	end,
})

tern.command({
	id = "workers",
	title = "Show workers beside their orchestrator",
	icon = "layers",
	available = function(cx)
		local tab = paneToTab[paneKey(cx.session:focused()) or ""]
		return tab ~= nil and selectorByTab[tab] == nil and tabOrchestrator(tab) ~= nil
	end,
	run = function(cx)
		captureWindowState(cx)
		local orch = tabOrchestrator(paneToTab[paneKey(cx.session:focused()) or ""])
		if orch then openSelector(cx, orch.pane) end
	end,
})

type DecisionEntry = {
	binding: string,
	reference: string,
	project: string?,
	delegated: boolean,
	responder: string?,
	pr: number,
	goal: string?,
	at: number?,
	holders: { PaneRecord },
}

local function decisionNumber(reference: string): number
	return tonumber(string.sub(reference, 2)) or 0
end

-- 1 = À trancher, 2 = déléguée en cours, 3 = décision automatique (closed, read-only).
local function decisionGroup(entry: DecisionEntry): number
	if entry.responder ~= nil then
		return 3
	end
	return if entry.delegated then 2 else 1
end

local RESPONDER_LABELS: { [string]: string } = { coordinator = "coordinateur", independent = "indépendant" }

-- One entry per binding (registry + exact proposal) across every live record:
-- two registries may both own a "D001", and they stay separate cards.
local function collectDecisions(records: { [string]: PaneRecord }): { DecisionEntry }
	local byBinding: { [string]: DecisionEntry } = {}
	local keys: { string } = {}
	for key in pairs(records) do
		table.insert(keys, key)
	end
	table.sort(keys)
	for _, key in ipairs(keys) do
		local rec = records[key]
		if rec.decisions ~= nil and isOmpPaneAlive(rec.pane) then
			for _, d in ipairs(rec.decisions) do
				local entry = byBinding[d.binding]
				if entry == nil then
					entry = {
						binding = d.binding, reference = d.reference, project = d.project, delegated = d.delegated,
						responder = d.responder, pr = d.pr, goal = d.goal, at = d.at, holders = {},
					}
					byBinding[d.binding] = entry
				elseif (d.at or 0) > (entry.at or 0) then
					entry.reference, entry.project, entry.delegated = d.reference, d.project, d.delegated
					entry.pr, entry.goal, entry.at = d.pr, d.goal, d.at
				end
				-- A closed card never reopens: any live holder reporting a responder settles it.
				if d.responder ~= nil and entry.responder == nil then
					entry.responder, entry.delegated = d.responder, true
				end
				table.insert(entry.holders, rec)
			end
		end
	end
	local list: { DecisionEntry } = {}
	for _, entry in pairs(byBinding) do
		table.insert(list, entry)
	end
	table.sort(list, function(a, b)
		local ga, gb = decisionGroup(a), decisionGroup(b)
		if ga ~= gb then
			return ga < gb
		end
		local na, nb = decisionNumber(a.reference), decisionNumber(b.reference)
		if na ~= nb then
			-- Automatic decisions list the most recent first.
			if ga == 3 then
				return na > nb
			end
			return na < nb
		end
		if a.reference ~= b.reference then
			return a.reference < b.reference
		end
		return a.binding < b.binding
	end)
	return list
end

type DecisionRoute = {
	entry: DecisionEntry,
	orch: PaneRecord?, -- orchestrator Focus target
	orchVia: string?, -- bound pane that must still be bound to orch
	block: PaneRecord?, -- owning block Focus target
	receiver: PaneRecord?, -- exact live holder able to open the card
	viaRec: PaneRecord?, -- bound holder through which orch was reached
}

-- Only exact live holders of the card are considered; never the PR number or the repo.
local function routeFor(entry: DecisionEntry, records: { [string]: PaneRecord }): DecisionRoute
	local orchHolders: { PaneRecord } = {}
	local blockHolders: { PaneRecord } = {}
	local verifiedParents: { [string]: boolean } = {}
	for _, rec in ipairs(entry.holders) do
		if rec.pid ~= nil and rec.procStart ~= nil and livePaneHandles[rec.pane] ~= nil then
			if rec.role == "orchestrator" then
				table.insert(orchHolders, rec)
			else
				table.insert(blockHolders, rec)
				if rec.role == "bound" and rec.orchestratorPane and isOrchestratorReachable(rec, records) then
					verifiedParents[rec.orchestratorPane] = true
				end
			end
		end
	end
	-- One candidate, else the single one that is the verified parent of a holder; never an arbitrary pick.
	local function choose(candidates: { PaneRecord }): PaneRecord?
		if #candidates <= 1 then
			return candidates[1]
		end
		local preferred: PaneRecord? = nil
		for _, rec in ipairs(candidates) do
			if verifiedParents[rec.pane] then
				if preferred ~= nil then
					return nil
				end
				preferred = rec
			end
		end
		return preferred
	end
	local function capable(list: { PaneRecord }): { PaneRecord }
		local out: { PaneRecord } = {}
		for _, rec in ipairs(list) do
			if rec.openToken ~= nil then
				table.insert(out, rec)
			end
		end
		return out
	end
	local orch = choose(orchHolders)
	local orchVia: string? = nil
	local viaRec: PaneRecord? = nil
	local function chooseBlock(candidates: { PaneRecord }): PaneRecord?
		if #candidates <= 1 then
			return candidates[1]
		end
		local under: PaneRecord? = nil
		for _, rec in ipairs(candidates) do
			if orch ~= nil and rec.role == "bound" and rec.orchestratorPane == orch.pane and isOrchestratorReachable(rec, records) then
				if under ~= nil then
					return nil
				end
				under = rec
			end
		end
		return under
	end
	local block = chooseBlock(blockHolders)
	if #orchHolders == 0 and block ~= nil and block.role == "bound" and block.orchestratorPane
		and isOrchestratorReachable(block, records) then
		local parent = records[block.orchestratorPane]
		if parent ~= nil and isOmpPaneAlive(parent.pane) and livePaneHandles[parent.pane] ~= nil then
			orch, orchVia, viaRec = parent, block.pane, block
		end
	end
	local receiver = choose(capable(orchHolders))
	if receiver == nil then
		receiver = chooseBlock(capable(blockHolders))
	end
	return { entry = entry, orch = orch, orchVia = orchVia, block = block, receiver = receiver, viaRec = viaRec }
end

local function resolveDecision(binding: string, records: { [string]: PaneRecord }): DecisionRoute?
	for _, entry in ipairs(collectDecisions(records)) do
		if entry.binding == binding then return routeFor(entry, records) end
	end
	return nil
end

local function holderIdentity(rec: PaneRecord?): string
	if rec == nil then
		return "-"
	end
	return table.concat({ rec.pane, tostring(rec.pid or ""), rec.procStart or "", rec.sessionId or "", rec.openToken or "" }, ":")
end

-- Stale-render detection (not security): two 32-bit rolling hashes of the identity text.
local function digest(text: string): string
	local a, b = 5381, 7
	for i = 1, #text do
		local c = string.byte(text, i)
		a = (a * 33 + c) % 4294967296
		b = (b * 65599 + c) % 4294967296
	end
	return string.format("%08x%08x", a, b)
end

local function paneToken(rec: PaneRecord): string
	return digest(holderIdentity(rec) .. ":" .. paneBinding(rec))
end

-- Names the target chosen at render time: its session identity, the bound parent route,
-- and every live holder of the card. Any change of holders or sessions changes the token.
local function routeToken(route: DecisionRoute, kind: string): string?
	local target = if kind == "view" then route.receiver
		elseif kind == "orch" then route.orch
		elseif kind == "block" then route.block
		else nil
	if target == nil then
		return nil
	end
	local holders: { string } = {}
	for _, holder in ipairs(route.entry.holders) do
		table.insert(holders, holderIdentity(holder))
	end
	table.sort(holders)
	return digest(table.concat({
		kind, route.entry.binding, route.entry.reference, holderIdentity(target),
		if kind == "orch" then holderIdentity(route.viaRec) else "-", table.concat(holders, ","),
	}, "|"))
end

local function formatAge(at: number?): string?
	local now = nowMs()
	if at == nil or now == nil or at > now then
		return nil
	end
	local minutes = math.floor((now - at) / 60000)
	if minutes < 1 then
		return "à l'instant"
	elseif minutes < 60 then
		return string.format("il y a %d min", minutes)
	elseif minutes < 1440 then
		return string.format("il y a %d h", math.floor(minutes / 60))
	end
	return string.format("il y a %d j", math.floor(minutes / 1440))
end

-- History goes only to a session able to open it: the focused one, else an orchestrator.
local function historyRequester(): PaneRecord?
	local focused = if focusedPaneKey then stateByPane[focusedPaneKey] else nil
	if focused ~= nil and focused.openToken ~= nil and isOmpPaneAlive(focused.pane) then
		return focused
	end
	local best: PaneRecord? = nil
	for _, rec in pairs(stateByPane) do
		if rec.openToken ~= nil and isOmpPaneAlive(rec.pane) and rec.pid ~= nil and rec.procStart ~= nil then
			local rank = if rec.role == "orchestrator" then 0 else 1
			local bestRank = if best == nil then 2 elseif best.role == "orchestrator" then 0 else 1
			if best == nil or rank < bestRank or (rank == bestRank and rec.pane < best.pane) then
				best = rec
			end
		end
	end
	return best
end

local function historyToken(rec: PaneRecord): string
	return digest("history|" .. holderIdentity(rec))
end

local function decisionRow(entry: DecisionEntry, preview: boolean)
	local route = routeFor(entry, stateByPane)
	local actions = {}
	local function add(kind: string, label: string)
		local token = routeToken(route, kind)
		if token then table.insert(actions, { id = kind .. ":" .. token, label = label }) end
	end
	add("view", "Voir")
	if not preview then
		add("orch", "Orchestrateur")
		add("block", "Bloc")
	end
	return {
		id = "decision:" .. entry.binding, label = entry.reference, project = entry.project,
		pr = entry.pr, goal = entry.goal, age = formatAge(entry.at), group = decisionGroup(entry),
		responder = if entry.responder then RESPONDER_LABELS[entry.responder] else nil,
		actions = actions,
	}
end

local function focusFresh(want: PaneIdentity, check: ({ [string]: PaneRecord }) -> boolean)
	freshRead(function(records, freshCx)
		if not sameIdentity(records[want.pane], want) or not check(records) then return end
		if focusedPaneKey == want.pane then return end
		reveal(freshCx, records, want.pane)
	end)
end

local function holdsCard(rec: PaneRecord?, binding: string): boolean
	if rec ~= nil and rec.decisions ~= nil then
		for _, d in ipairs(rec.decisions) do
			if d.binding == binding then
				return true
			end
		end
	end
	return false
end

-- Asks the TS plugin, through an empty request file named for the exact pane
-- identity and its session token, to open a decision or the history. Never types into a pane.
-- `verify` (decision cards) re-checks the rendered target on a fresh read BEFORE the request is
-- queued and again before the focus that follows it; history passes none.
local function requestOpen(rec: PaneRecord?, token: string, binding: string?, verify: (({ [string]: PaneRecord }) -> boolean)?): boolean
	local dir = panesDirectory()
	if rec == nil or dir == nil or not rec.pid or not rec.procStart or not isHex32(rec.openToken)
		or livePaneHandles[rec.pane] == nil or not isOmpPaneAlive(rec.pane) or not string.match(rec.procStart, "^%d+$")
		or not (token == "history" and binding == nil
			or string.match(token, "^D%d%d%d+$") ~= nil and isHex32(binding)) then
		return false
	end
	local argv = {
		"sh", tern.plugin.dir .. "/reader.sh", "--open", dir,
		rec.pane, string.format("%.0f", rec.pid), rec.procStart, rec.openToken :: string, token,
	}
	if binding then
		table.insert(argv, binding)
	end
	local want = identityOf(rec)
	local function submit(): boolean
		local ok = pcall(function()
			tern.process.run(argv, { timeout_ms = 2000 }, function(result, freshCx)
				if unloaded or result.status ~= 0 or result.timed_out or freshCx == nil then return end
				focusFresh(want, function(records)
					return (binding == nil or holdsCard(records[want.pane], binding)) and (verify == nil or verify(records))
				end)
			end)
		end)
		return ok
	end
	if verify == nil then
		return submit()
	end
	return freshRead(function(records)
		if sameIdentity(records[want.pane], want) and verify(records) then
			submit()
		end
	end)
end

-- Live agent state wins over a persisted dispatch mark, even for a resumed, formerly done block.
local function activity(rec: PaneRecord, orphan: boolean, decision: boolean): (number, string, string)
	local badge = paneStateBadge(rec)
	if badge == "waiting" then return 0, "En attente", "warn" end
	if orphan then return 1, "Parent hors ligne", "error" end
	if badge == "blocked" then return 1, "Bloqué", "error" end
	if badge == "failed" or badge == "error" or agentStateByPane[rec.pane] == "failed" then
		return 1, "Échec", "error"
	end
	if decision or badge == "needs-decision" then return 2, "À trancher", "warn" end
	if badge == "working" then return 3, "En cours", "accent" end
	if badge == "done" then return 5, "Terminé", "ok" end
	return 4, badge and badge ~= "idle" and badge or "Inactif", "muted"
end

local function paneSubject(rec: PaneRecord): string
	if rec.subject then return rec.subject end
	if not rec.branch then return rec.repo or "Bloc" end
	local slug = string.match(rec.branch, "([^/]+)$") or rec.branch
	slug = string.gsub(slug, "^%d+[-_]", "")
	return (string.gsub(slug, "[-_]+", " "))
end

local function byPriority(a, b)
	if a.rank ~= b.rank then return a.rank < b.rank end
	if a.repo ~= b.repo then return a.repo < b.repo end
	if a.subject ~= b.subject then return a.subject < b.subject end
	return a.id < b.id
end

-- The hover card is only a preview. Build the full hierarchy and secondary routes
-- outside the 4 ms chrome formatter, only while the native panel is mounted.
local function overview(preview: boolean)
	local live, orch, blocks, solos = {}, 0, 0, 0
	local waits, working, unnumbered = 0, 0, false
	for key, rec in pairs(stateByPane) do
		if not isOmpPaneAlive(key) then continue end
		table.insert(live, rec)
		if (rec.unnumberedDecisions or 0) > 0 then unnumbered = true end
		if agentStateByPane[key] == "waiting_input" then waits += 1 end
		if rec.role == "orchestrator" then
			orch += 1
		elseif rec.role == "bound" then
			blocks += 1
			if agentStateByPane[key] == "working" then working += 1 end
		else
			solos += 1
		end
	end
	local decisions, numbered = {}, 0
	local holders = {}
	for _, entry in ipairs(collectDecisions(stateByPane)) do
		if decisionGroup(entry) == 1 then
			numbered += 1
			if not preview then
				for _, holder in ipairs(entry.holders) do holders[holder.pane] = true end
			end
		elseif preview then
			break
		end
		if not preview or #decisions < MAX_PREVIEW_ROWS then
			table.insert(decisions, decisionRow(entry, preview))
		end
	end
	local pending = math.max(reviewDecisionCount(live), numbered)
	local requester = historyRequester()
	local summary = if orch > 0 then string.format("%d ORCH · %d bloc%s", orch, blocks, if blocks == 1 then "" else "s")
		elseif blocks > 0 then string.format("%d bloc%s", blocks, if blocks == 1 then "" else "s")
		else string.format("%d solo%s", solos, if solos == 1 then "" else "s")
	if blocks > 0 then summary ..= string.format(" · %d actif%s", working, if working > 1 then "s" else "") end
	local panes, roots, children, orphans, standalone = {}, {}, {}, {}, {}
	for _, rec in ipairs(live) do
		local key = rec.pane
		local bound = rec.role == "bound"
		local parent = if bound and isOrchestratorReachable(rec) then rec.orchestratorPane else nil
		local orphan = bound and not parent
		local rank, status, tone = activity(rec, orphan, not preview and
			(holders[key] or ((rec.pendingDecisions or 0) > 0 and reviewDecisionCount({ rec }) > 0)))
		if preview and rank > 2 then continue end
		local num = activeIssueOrPr(rec)
		local row = {
			id = "pane:" .. key, role = rec.role, repo = rec.repo or "OMP", branch = rec.branch,
			parent = if parent then "pane:" .. parent else nil, subject = paneSubject(rec),
			ticket = if num then "#" .. tostring(num) else nil,
			status = status, tone = tone, rank = rank, attention = rank <= 2,
			active = key == focusedPaneKey, budget = rec.budget,
			waiting = agentStateByPane[key] == "waiting_input",
		}
		if preview then
			table.insert(panes, row)
			continue
		end
		local token = paneToken(rec)
		row.focusId = "focus:" .. token
		if rec.role == "orchestrator" then
			local wip = liveWipDetails(rec)
			if wip.active ~= nil then
				row.capacity = tostring(wip.active) .. (if wip.limit then "/" .. tostring(wip.limit) else "")
			end
			row.done = wip.done
			table.insert(roots, row)
		elseif parent then
			local parentId = row.parent
			if not children[parentId] then children[parentId] = {} end
			table.insert(children[parentId], row)
		elseif orphan then
			table.insert(orphans, row)
		else
			table.insert(standalone, row)
		end
	end
	if preview then
		table.sort(panes, byPriority)
	else
		for _, root in ipairs(roots) do
			local group = children[root.id]
			if group then
				table.sort(group, byPriority)
				root.rank = math.min(root.rank, group[1].rank)
			end
		end
		table.sort(roots, byPriority)
		for _, root in ipairs(roots) do
			table.insert(panes, root)
			local group = children[root.id]
			if group then table.move(group, 1, #group, #panes + 1, panes) end
		end
		for _, group in ipairs({ orphans, standalone }) do
			table.sort(group, byPriority)
			table.move(group, 1, #group, #panes + 1, panes)
		end
	end
	return {
		summary = summary, total = #live, alerts = pending + waits,
		pending = pending, unlisted = pending - numbered, unnumbered = unnumbered,
		history = if requester then "history:" .. historyToken(requester) else nil,
		decisions = decisions, panes = panes,
	}
end

local function previewCard(model)
	local history = if model.history then { { id = model.history, label = "Historique" } } else nil
	local rows = { {
		id = "history", text = if model.pending > 0 then string.format("%d à trancher", model.pending) else "Aucune à trancher",
		tone = if model.pending > 0 then "warn" else "muted", actions = history,
	} }
	for _, card in ipairs(model.decisions) do
		local subject = card.goal or card.project or ""
		table.insert(rows, {
			id = card.id, label = card.label, text = clampText("#" .. tostring(card.pr) .. " · " .. subject, 200),
			tone = "warn", actions = if #card.actions > 0 then card.actions else nil,
		})
	end
	for _, pane in ipairs(model.panes) do
		if #rows > MAX_PREVIEW_ROWS then break end
		local key = string.sub(pane.id, 6)
		table.insert(rows, {
			id = pane.id, label = pane.ticket or clampText(pane.repo, 200), text = pane.status,
			href = "tern-omp-identity://focus/" .. key .. "/" .. paneToken(stateByPane[key]), tone = pane.tone,
		})
	end
	local more = model.pending + #model.panes - (#rows - 1)
	local hint = if more > 0 then string.format("+%d à consulter", more)
		elseif model.unnumbered then "Numérotation en attente" else "Toutes les sessions"
	table.insert(rows, { id = "panel", text = hint, actions = { { id = "open", label = "Ouvrir" } } })
	return rows
end

tern.chrome.widget("orchestrators", {
	name = "OMP Orchestrators",
	description = "Décisions, orchestrateurs et blocs OMP",
	icon = "layers",
	render = function()
		local model = overview(true)
		if model.total == 0 then return nil end
		local summary = model.summary
		if model.alerts > 0 then summary ..= string.format(" · ⚠ %d", model.alerts) end
		return {
			text = summary, icon = "layers", command = "plugin.omp-identity.orchestrators",
			tone = if model.alerts > 0 or #model.panes > 0 then "warn" else "muted",
			card = previewCard(model),
		}
	end,
})

local function handleAction(ev, cx)
	local historyToken_ = if type(ev.act) == "string" then string.match(ev.act, "^history:(%x+)$") else nil
	if historyToken_ and ev.row == "history" then
		captureWindowState(cx)
		local requester = historyRequester()
		if requester == nil or historyToken(requester) ~= historyToken_ then
			return false
		end
		return requestOpen(requester, "history", nil)
	end
	local kind, renderedToken
	if type(ev.act) == "string" then
		kind, renderedToken = string.match(ev.act, "^(%a+):(%x+)$")
	end
	if (kind == "view" or kind == "orch" or kind == "block") and type(ev.row) == "string" then
		local binding = string.match(ev.row, "^decision:(%x+)$")
		if not binding or not isHex32(binding) then
			return false
		end
		captureWindowState(cx)
		local route = resolveDecision(binding, stateByPane)
		if route == nil then
			return false
		end
		if routeToken(route, kind) ~= renderedToken then
			return false
		end
		if kind == "view" then
			return requestOpen(route.receiver, route.entry.reference, binding, function(records)
				local fresh = resolveDecision(binding, records)
				return fresh ~= nil and routeToken(fresh, "view") == renderedToken
			end)
		elseif kind == "orch" and route.orch then
			if livePaneHandles[route.orch.pane] == nil then
				return false
			end
			local via = route.orchVia
			local viaWant = if via and stateByPane[via] then identityOf(stateByPane[via]) else nil
			focusFresh(identityOf(route.orch), function(records)
				local fresh = resolveDecision(binding, records)
				return fresh ~= nil and fresh.orch ~= nil and fresh.orch.pane == route.orch.pane
					and fresh.orchVia == via and (viaWant == nil or sameIdentity(records[via :: string], viaWant))
					and routeToken(fresh, "orch") == renderedToken
			end)
			return true
		elseif kind == "block" and route.block then
			if livePaneHandles[route.block.pane] == nil then
				return false
			end
			focusFresh(identityOf(route.block), function(records)
				local fresh = resolveDecision(binding, records)
				return fresh ~= nil and fresh.block ~= nil and fresh.block.pane == route.block.pane
					and routeToken(fresh, "block") == renderedToken
			end)
			return true
		end
		return false
	end
	if kind ~= "focus" or type(ev.row) ~= "string" then return false end
	local key = string.match(ev.row, "^pane:([1-9]%d*)$")
	if not key then return false end
	captureWindowState(cx)
	local rec = stateByPane[key]
	if not rec or not isOmpPaneAlive(key) or paneToken(rec) ~= renderedToken then return false end
	focusVerified(key, nil)
	return true
end

local function selectorRow(rec: PaneRecord, orphan: boolean)
	local _, status, tone = activity(rec, orphan, reviewDecisionCount({ rec }) > 0)
	local since = stateSince[rec.pane]
	local minutes = if since then math.floor((os.time() - since) / 60) else 0
	if minutes >= 60 then
		status ..= string.format(" · %d h", math.floor(minutes / 60))
	elseif minutes > 0 then
		status ..= string.format(" · %d min", minutes)
	end
	local num = activeIssueOrPr(rec)
	-- OMP titles start with a private-use icon, which reads as a bullet here.
	local title = string.gsub(paneTitles[rec.pane] or "", "^[\238\239\243\244][\128-\191]+%s*", "")
	local detail = if title ~= "" then title else rec.branch or ""
	return {
		id = rec.pane, token = paneToken(rec), label = rec.subject or rec.repo or "OMP",
		detail = clampText(if num then "#" .. tostring(num) .. "  " .. detail else detail, 200),
		status = status, tone = tone,
	}
end

local function selectorRows(recs: { PaneRecord })
	local rows, working = {}, 0
	for _, rec in ipairs(recs) do
		if agentStateByPane[rec.pane] == "working" then working += 1 end
		table.insert(rows, selectorRow(rec, rec.role == "bound" and not isOrchestratorReachable(rec)))
	end
	return rows, working
end

local opening: { [string]: string } = {} -- per orchestrator session: "asked", "granted" or "done"

syncSelectors = function(cx: any)
	if next(selectorByTab) ~= nil then
		local alone: { PaneRecord } = {}
		for key, rec in pairs(stateByPane) do
			if rec.role ~= "orchestrator" and isOmpPaneAlive(key) and not isOrchestratorReachable(rec) then
				table.insert(alone, rec)
			end
		end
		table.sort(alone, byPane)
		local isolated, isolatedWorking = selectorRows(alone)
		for tab, selector in pairs(selectorByTab) do
			local orch = tabOrchestrator(tab)
			local workers, working = selectorRows(if orch then workersOf(orch) else {})
			local shown = if orch then shownWorker(orch) else nil
			local model = {
				repo = if orch then orch.repo or "ORCH" else nil, shown = if shown then shown.pane else nil,
				workers = tern.json.array(workers), working = working,
				isolated = tern.json.array(isolated), isolatedWorking = isolatedWorking,
			}
			cx.hosts:send("local", { op = "rows", pane = selector, model = model, signature = tern.json.encode(model) })
		end
	end
	-- The first look at an orchestrator with a worker brings the selector up, once per session: the
	-- host half remembers it, so closing the block or restarting the window keeps it closed.
	-- Only in the shown tab: in a hidden one, a new block would take that tab's focus. A grant that
	-- arrives after the operator left waits for the next look.
	local orch = tabOrchestrator(paneToTab[paneKey(cx.session:focused()) or ""])
	if not orch or not orch.sessionId or #workersOf(orch) == 0 then return end
	local claim = orch.pane .. ":" .. orch.sessionId
	if opening[claim] == nil then
		opening[claim] = "asked"
		cx.hosts:send("local", { op = "claim", key = claim }):next(function(granted, err, freshCx)
			if unloaded then return end
			opening[claim] = if err == nil and granted == true then "granted" else "done"
			captureWindowState(freshCx)
			if syncSelectors then syncSelectors(freshCx) end
		end)
	elseif opening[claim] == "granted" then
		opening[claim] = "done"
		openSelector(cx, orch.pane)
	end
end

if tern.route ~= nil and tern.route.link ~= nil then
	tern.route.link(function(link, cx)
		if type(link) ~= "table" or type(link.url) ~= "string" then return nil end
		local key, token = string.match(link.url, "^tern%-omp%-identity://focus/([1-9]%d*)/(%x+)$")
		if key then
			handleAction({ row = "pane:" .. key, act = "focus:" .. token }, cx)
			return { handled = true }
		end
		local ticket = string.match(link.url, "^tern%-omp%-identity://pick/(%x+)$")
		if not ticket then return nil end
		-- The link names no pane, so a forged or replayed one does nothing: the host half hands over
		-- the pick its own block received under that ticket, once.
		cx.hosts:send("local", { op = "pick", ticket = ticket }):next(function(pick, err, freshCx)
			if unloaded or err ~= nil or type(pick) ~= "table" then return end
			captureWindowState(freshCx)
			local rec = stateByPane[pick.id]
			if not rec or paneToken(rec) ~= pick.token then return end
			if pick.selector then showVerified(pick.selector, pick.id) else focusVerified(pick.id, nil) end
		end)
		return { handled = true }
	end)
end

local function closePanel()
	updatePanel = nil
	tern.ui.unmount("orchestrators")
end

local function openPanel(cx)
	if updatePanel then return end
	-- A palette command may precede the next focus notification. Bind history
	-- and the active highlight to the current session, not the last poll.
	captureWindowState(cx)
	updatePanel = function()
		tern.ui.update("orchestrators", overview(false))
	end
	tern.ui.mount("orchestrators", {
		slot = "statusbar.popover",
		model = overview(false),
		closed = function() updatePanel = nil end,
		event = function(ev, cx)
			if ev.ev == "close" then
				closePanel()
			elseif ev.ev == "action" and handleAction({ row = ev.key, act = ev.value }, cx) then
				closePanel()
			end
		end,
	})
end

tern.command({
	id = "orchestrators", title = "OMP Orchestrators", icon = "layers",
	run = function(cx)
		if updatePanel then closePanel() else openPanel(cx) end
	end,
})

tern.on("widget_action", function(ev, cx)
	if type(ev) ~= "table" or ev.widget ~= "orchestrators" then return false end
	if ev.row == "panel" and ev.act == "open" then
		openPanel(cx)
		return true
	end
	return handleAction(ev, cx)
end)

tern.on("window_start", function(cx)
	syncState(cx)
	schedulePoll()
end)

-- A quiet review completion clears its alert once BOTH hold: a fresh pane read confirmed the
-- orchestrator's `quietReview` marker for the same process/session, and the pane went idle. The
-- two arrive in either order; any other state change, a newer completion or a closed pane drops it,
-- so an old read never clears a newer turn's alert.
type PendingCompletion = { verified: boolean, idle: boolean, pane: any }
local pendingCompletion: { [string]: PendingCompletion } = {}

local function settleCompletion(key: string, turn: PendingCompletion, session: any)
	if pendingCompletion[key] ~= turn or not turn.verified or not turn.idle then return end
	pendingCompletion[key] = nil
	if session ~= nil and session.clear_alert ~= nil then
		pcall(function() session:clear_alert(turn.pane) end)
	end
end

for _, eventName in ipairs({
	"focus",
	"pane_created",
	"pane_closed",
	"tab_created",
	"tab_closed",
	"cwd",
	"agent_state",
	"agent_finished",
}) do
	tern.on(eventName, function(ev, cx)
		local key = if type(ev) == "table" then paneKey(ev.pane) else nil
		if key and (eventName == "agent_finished" or eventName == "agent_state" or eventName == "pane_closed") then
			local turn = pendingCompletion[key]
			if turn ~= nil and eventName == "agent_state" and type(ev) == "table" and ev.new == "idle" then
				turn.idle = true
				settleCompletion(key, turn, if cx ~= nil then cx.session else nil)
			else
				pendingCompletion[key] = nil
			end
		end
		if eventName == "agent_finished" and key and ev.result == "done" then
			local rec = stateByPane[key]
			if rec and rec.role == "orchestrator" and rec.sessionId then
				local turn: PendingCompletion = { verified = false, idle = false, pane = ev.pane }
				pendingCompletion[key] = turn
				local want = identityOf(rec)
				freshRead(function(records, live)
					if pendingCompletion[key] ~= turn then return end
					local cur = records[key]
					local state = agentStateByPane[key]
					-- Pending decisions on another PR do not make a technical wake loud; only the
					-- marker, the exact identity and a working/idle pane qualify.
					if cur and sameIdentity(cur, want) and cur.role == "orchestrator" and cur.quietReview
						and (state == "idle" or state == "working") then
						turn.verified = true
						turn.idle = state == "idle"
						settleCompletion(key, turn, live.session)
					else
						pendingCompletion[key] = nil
					end
				end)
			end
			if key and rec and rec.role == "bound" and isOrchestratorReachable(rec)
				and cx ~= nil and cx.session ~= nil and cx.session.clear_alert ~= nil then
				pcall(function()
					cx.session:clear_alert(ev.pane)
				end)
			end
		end
		if eventName == "focus" and key and selectorByTab[paneToTab[key]] == key then
			cx.hosts:send("local", { op = "focus", pane = key })
		end
		local ended = eventName == "pane_closed"
			or (eventName == "agent_state" and (ev.new == "exited" or ev.new == "closed"))
			or (eventName == "agent_finished" and (ev.result == "exited" or ev.result == "closed"))
		if ended then
			local key = paneKey(ev.pane)
			local rec = if key then stateByPane[key] else nil
			if key and rec and rec.pid and rec.procStart then
				retiredIdentities[key .. ":" .. tostring(rec.pid) .. ":" .. rec.procStart] = true
				stateByPane[key] = nil
				pcall(tern.chrome.refresh)
			end
		end
		syncState(cx)
	end)
end

tern.on("unload", function(_cx)
	unloaded = true
	if pollHandle ~= nil then
		pcall(function()
			pollHandle:cancel()
		end)
		pollHandle = nil
	end
end)

syncState(nil)
schedulePoll()
