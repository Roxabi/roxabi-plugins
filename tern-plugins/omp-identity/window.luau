-- OMP Identity — Tern chrome integration
-- Reads local per-pane JSON records written by the omp-identity OMP extension
-- and optionally merges live entries from omp-orchestrators.json.
-- Displays only repository, branch, issue/PR, and orchestrator binding (never worktree paths).

local MAX_REGISTRY_BYTES = 65536
local MAX_CARD_ROWS = 32
local MAX_WIP_PANES = 64
local POLL_INTERVAL_MS = 2500
local MAX_DECISIONS_PER_RECORD = 64
local MAX_DECISION_ROWS = 12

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
	if limit <= 1 then
		return string.sub(text, 1, limit)
	end
	return string.sub(text, 1, limit - 1) .. "…"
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
			for _, info in ipairs(panes) do
				local k = paneKey(info.pane)
				if k then
					handles[k] = info.pane
					if info.parked ~= true then
						local tk = paneKey(info.tab)
						if tk then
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
			for _, agent in ipairs(agents) do
				local k = paneKey(agent.pane)
				local st = trimStr(agent.state)
				if k and st then
					states[k] = st
				end
			end
			agentStateByPane = states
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
	offTabPanes: { string },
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
		offTabPanes = {},
		decisions = 0,
	}
	if orch.role ~= "orchestrator" then
		return empty
	end
	local map = records or stateByPane
	local openSet: { [string]: boolean } = {}
	local doneSet: { [string]: boolean } = {}
	local offTabPanes: { string } = {}
	local groupRecords: { PaneRecord } = { orch }
	local orchTab = paneToTab[orch.pane]
	for _, child in pairs(map) do
		if child.role == "bound" and child.orchestratorPane == orch.pane
			and isOrchestratorReachable(child, map) and isOmpPaneAlive(child.pane) then
			openSet[child.pane] = true
			table.insert(groupRecords, child)
			if child.dispatchState == "done" then
				doneSet[child.pane] = true
			end
			local childTab = paneToTab[child.pane]
			if orchTab and childTab and childTab ~= orchTab then
				table.insert(offTabPanes, child.pane)
			end
		end
	end
	table.sort(offTabPanes)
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
		offTabPanes = offTabPanes,
		decisions = decisions,
	}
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
	offTab: number,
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
	if offTab > 0 then
		table.insert(tokens, "⇄" .. tostring(offTab))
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
				"%s/%s:%d:%d:%d:%d:%d",
				tostring(details.active or ""),
				tostring(details.limit or ""),
				details.working,
				details.waiting,
				details.done,
				#details.offTabPanes,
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
	return table.concat(parts, "\n") .. "\n@" .. (focusedPaneKey or "")
end

local function refreshIfChanged(records: { [string]: PaneRecord })
	local sig = computeSignature(records)
	if sig ~= lastSignature then
		lastSignature = sig
		pcall(tern.chrome.refresh)
	end
end

-- The helper validates and reads from a held physical cwd; the path is argv[1].

-- Parses reader output into verified live pane records and process start times.
-- Pure with respect to cached state, so fresh reads never mutate it.
local function parseRecords(stdout: string): ({ [string]: PaneRecord }, { [string]: string })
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
	return records, processes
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
			local records: { [string]: PaneRecord } = {}
			local processes: { [string]: string } = {}
			if result.status == 0 and not result.timed_out then
				records, processes = parseRecords(result.stdout)
				if type(registry) == "table" then
					for _, entry in ipairs(registry) do
						if type(entry) == "table" then
							local key = paneKey(entry.tern_pane)
							local pid = positiveInt(entry.pid)
							local start = if pid then processes[tostring(pid)] else nil
							if key and pid and start and isOmpPaneAlive(key)
								and not retiredIdentities[key .. ":" .. tostring(pid) .. ":" .. start]
								and (entry.proc_start == nil or entry.proc_start == start) then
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
									if existing.baseRepo then
										existing.repo = existing.baseRepo .. " +" .. tostring(count - 1)
									end
									if limit then
										existing.wipLimit = (existing.wipLimit or 0) + limit
									end
								end
							end
						end
					end
				end
			end
			stateByPane = records
			refreshIfChanged(records)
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
		lastSignature = ""
		pcall(tern.chrome.refresh)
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
			#info.offTabPanes,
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
		local subBadge = formatLiveCounts(#tabBounds, working, waiting, done, 0, decisions)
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
		if #info.offTabPanes > 0 then
			table.insert(segments, {
				text = string.format("⇄%d off-tab", #info.offTabPanes),
				tone = "warn",
				command = "plugin.omp-identity.gather-blocks",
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

local function focusVerified(key: string, boundKey: string?)
	local target = stateByPane[key]
	if not target or not target.pid or not target.procStart then return end
	local pid, start, session = target.pid, target.procStart, target.sessionId
	pcall(function()
		tern.process.run({ "sh", tern.plugin.dir .. "/reader.sh", "", tostring(pid) }, { timeout_ms = 2000 }, function(result, freshCx)
			if unloaded or result.status ~= 0 or result.timed_out or freshCx == nil then return end
			if result.stdout ~= "P " .. tostring(pid) .. " " .. start .. "\n" then return end
			captureWindowState(freshCx)
			local current = stateByPane[key]
			if not current or current.pane ~= key or current.pid ~= pid
				or current.procStart ~= start or current.sessionId ~= session or not isOmpPaneAlive(key) then return end
			if boundKey then
				local bound = stateByPane[boundKey]
				if not bound or bound.orchestratorPane ~= key or not isOrchestratorReachable(bound) then return end
			end
			local handle = livePaneHandles[key]
			if handle then freshCx.layout:focus(handle) end
		end)
	end)
end

local function gatherVerified(orchKey: string)
	local orch = stateByPane[orchKey]
	if not orch or orch.role ~= "orchestrator" or not orch.pid or not orch.procStart then
		return
	end
	local details = liveWipDetails(orch)
	if #details.offTabPanes == 0 then
		return
	end
	local expectedOrch = { pid = orch.pid, procStart = orch.procStart, sessionId = orch.sessionId }
	local candidates: { { pane: string, pid: number, procStart: string, sessionId: string? } } = {}
	local argv = { "sh", tern.plugin.dir .. "/reader.sh", "", tostring(orch.pid) }
	local seenPids: { [string]: boolean } = { [tostring(orch.pid)] = true }
	for _, childKey in ipairs(details.offTabPanes) do
		local child = stateByPane[childKey]
		if child and child.pid and child.procStart then
			table.insert(candidates, {
				pane = childKey,
				pid = child.pid,
				procStart = child.procStart,
				sessionId = child.sessionId,
			})
			local pidStr = tostring(child.pid)
			if not seenPids[pidStr] then
				seenPids[pidStr] = true
				table.insert(argv, pidStr)
			end
		end
	end
	if #candidates == 0 then
		return
	end
	pcall(function()
		tern.process.run(argv, { timeout_ms = 2000 }, function(result, freshCx)
			if unloaded or result.status ~= 0 or result.timed_out or freshCx == nil then
				return
			end
			local liveProcs: { [string]: string } = {}
			for line in string.gmatch(result.stdout, "[^\n]+") do
				local pid, start = string.match(line, "^P (%d+) (%d+)$")
				if pid and start then
					liveProcs[pid] = start
				end
			end
			if liveProcs[tostring(expectedOrch.pid)] ~= expectedOrch.procStart then
				return
			end
			captureWindowState(freshCx)
			local currentOrch = stateByPane[orchKey]
			if not currentOrch
				or currentOrch.role ~= "orchestrator"
				or currentOrch.pid ~= expectedOrch.pid
				or currentOrch.procStart ~= expectedOrch.procStart
				or currentOrch.sessionId ~= expectedOrch.sessionId
				or not isOmpPaneAlive(orchKey) then
				return
			end
			local orchTabKey = paneToTab[orchKey]
			local orchTabHandle = if orchTabKey then liveTabHandles[orchTabKey] else nil
			if not orchTabKey or orchTabHandle == nil then
				return
			end
			local moved = 0
			for _, cand in ipairs(candidates) do
				if liveProcs[tostring(cand.pid)] == cand.procStart then
					local child = stateByPane[cand.pane]
					local childTab = paneToTab[cand.pane]
					local childHandle = livePaneHandles[cand.pane]
					if child
						and child.role == "bound"
						and child.orchestratorPane == orchKey
						and child.pid == cand.pid
						and child.procStart == cand.procStart
						and child.sessionId == cand.sessionId
						and isOrchestratorReachable(child)
						and isOmpPaneAlive(cand.pane)
						and childTab ~= nil
						and childTab ~= orchTabKey
						and childHandle ~= nil then
						local okCall, didMove = pcall(function()
							return freshCx.layout:move_to_tab(childHandle, orchTabHandle, { focus = false })
						end)
						if okCall and didMove ~= false then
							moved += 1
						end
					end
				end
			end
			if moved > 0 then
				pcall(function()
					freshCx.layout:even(orchTabHandle)
				end)
				local orchHandle = livePaneHandles[orchKey]
				if orchHandle then
					pcall(function()
						freshCx.layout:focus(orchHandle)
					end)
				end
				captureWindowState(freshCx)
				refreshIfChanged(stateByPane)
			end
		end)
	end)
end

local function orchestratorForPane(focused: string?): string?
	if not focused then
		return nil
	end
	local rec = stateByPane[focused]
	if not rec then
		return nil
	end
	if rec.role == "orchestrator" and isOmpPaneAlive(rec.pane) then
		return rec.pane
	end
	if rec.role == "bound" and rec.orchestratorPane and isOrchestratorReachable(rec) then
		return rec.orchestratorPane
	end
	return nil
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
	id = "gather-blocks",
	title = "Gather bound blocks into orchestrator tab",
	icon = "layers",
	available = function(cx)
		local orchKey = orchestratorForPane(paneKey(cx.session:focused()))
		if not orchKey then
			return false
		end
		local orch = stateByPane[orchKey]
		local orchTab = paneToTab[orchKey]
		if not orch or not orchTab or liveTabHandles[orchTab] == nil then
			return false
		end
		return #liveWipDetails(orch).offTabPanes > 0
	end,
	run = function(cx)
		captureWindowState(cx)
		local orchKey = orchestratorForPane(paneKey(cx.session:focused()))
		if not orchKey then
			return
		end
		gatherVerified(orchKey)
	end,
})

if tern.route ~= nil and tern.route.link ~= nil then
	tern.route.link(function(link, cx)
		if type(link) ~= "table" or type(link.url) ~= "string" then
			return nil
		end
		local targetKey = string.match(link.url, "^tern%-omp%-identity://focus/([1-9]%d*)$")
		if not targetKey then
			return nil
		end
		captureWindowState(cx)
		if livePaneHandles[targetKey] == nil or not isOmpPaneAlive(targetKey) or not stateByPane[targetKey] then
			return { handled = true }
		end
		focusVerified(targetKey, nil)
		return { handled = true }
	end)
end

local function sortedRecords(list: { PaneRecord })
	table.sort(list, function(a, b)
		local ra = (a.repo or "") .. "|" .. (a.branch or "") .. "|" .. a.pane
		local rb = (b.repo or "") .. "|" .. (b.branch or "") .. "|" .. b.pane
		return ra < rb
	end)
end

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
local function resolveDecision(binding: string, records: { [string]: PaneRecord }): DecisionRoute?
	local entry: DecisionEntry? = nil
	for _, candidate in ipairs(collectDecisions(records)) do
		if candidate.binding == binding then
			entry = candidate
			break
		end
	end
	if entry == nil then
		return nil
	end
	table.sort(entry.holders, function(a, b)
		return a.pane < b.pane
	end)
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

local function buildDecisionRows(): { any }
	local rows: { any } = {}
	local decisions = collectDecisions(stateByPane)
	-- A proposal exists but has no number yet: informational only, never summed across projections.
	local unnumbered = false
	for _, rec in pairs(stateByPane) do
		if (rec.unnumberedDecisions or 0) > 0 and isOmpPaneAlive(rec.pane) then
			unnumbered = true
			break
		end
	end
	local counts = { 0, 0, 0 }
	for _, entry in ipairs(decisions) do
		local group = decisionGroup(entry)
		counts[group] += 1
	end
	-- The same operator count as the badges; whatever has no numbered card yet is shown as such.
	local liveRecords: { PaneRecord } = {}
	for key, rec in pairs(stateByPane) do
		if isOmpPaneAlive(key) then
			table.insert(liveRecords, rec)
		end
	end
	local todo = math.max(reviewDecisionCount(liveRecords), counts[1])
	local gap = todo - counts[1]
	-- `unnumberedDecisions` is the explicit signal; any other gap is a numbered card beyond the card cap.
	local maxUnnumbered = 0
	for _, rec in ipairs(liveRecords) do
		maxUnnumbered = math.max(maxUnnumbered, rec.unnumberedDecisions or 0)
	end
	local unknown = math.min(gap, maxUnnumbered)
	local unlisted = gap - unknown
	local pieces: { string } = {}
	if todo > 0 then
		local piece = string.format("%d à trancher", todo)
		local details: { string } = {}
		if unknown > 0 then
			table.insert(details, string.format("%d sans numéro", unknown))
		end
		if unlisted > 0 then
			table.insert(details, string.format("%d non listée%s", unlisted, if unlisted == 1 then "" else "s"))
		end
		if #details > 0 then
			piece = piece .. " (dont " .. table.concat(details, ", ") .. ")"
		end
		table.insert(pieces, piece)
	elseif counts[2] + counts[3] > 0 then
		table.insert(pieces, "Aucune à trancher")
	end
	if counts[2] > 0 then
		table.insert(pieces, string.format(if counts[2] == 1 then "%d déléguée en cours" else "%d déléguées en cours", counts[2]))
	end
	if counts[3] > 0 then
		table.insert(pieces, string.format(if counts[3] == 1 then "%d automatique" else "%d automatiques", counts[3]))
	end
	local summary: string
	if #decisions == 0 and todo == 0 then
		summary = if unnumbered then "Numérotation en attente · /review-loop inbox" else "Aucune décision à trancher"
	else
		summary = table.concat(pieces, " · ")
		if unnumbered and unknown == 0 then
			summary = summary .. " · numérotation en attente"
		end
	end
	local historyRec = historyRequester()
	local historyActions = if historyRec ~= nil
		then { { id = "history:" .. historyToken(historyRec), label = "Historique" } }
		else nil
	table.insert(rows, {
		id = "history",
		label = "Décisions",
		text = summary,
		tone = if todo > 0 then "warn" elseif counts[2] > 0 then "accent" else "muted",
		actions = historyActions,
	})
	for index, entry in ipairs(decisions) do
		if index > MAX_DECISION_ROWS then
			table.insert(rows, {
				id = "history-more",
				label = "…",
				text = string.format("+%d autres décisions", #decisions - MAX_DECISION_ROWS),
				tone = if todo > 0 then "warn" else "muted",
				actions = historyActions,
			})
			break
		end
		local route = resolveDecision(entry.binding, stateByPane)
		if route ~= nil then
			local parts: { string } = {}
			if entry.project then
				table.insert(parts, entry.project)
			end
			table.insert(parts, "PR #" .. tostring(entry.pr))
			if entry.responder ~= nil then
				table.insert(parts, "Auto · " .. (RESPONDER_LABELS[entry.responder] or entry.responder))
			elseif entry.delegated then
				table.insert(parts, "Déléguée")
			end
			if entry.goal then
				table.insert(parts, entry.goal)
			end
			local age = formatAge(entry.at)
			if age then
				table.insert(parts, age)
			end
			local actions: { any } = {}
			if route.receiver then
				table.insert(actions, { id = "view:" .. (routeToken(route, "view") :: string), label = "Voir la décision" })
			end
			if route.orch then
				table.insert(actions, { id = "orch:" .. (routeToken(route, "orch") :: string), label = "Orchestrateur" })
			end
			if route.block then
				table.insert(actions, { id = "block:" .. (routeToken(route, "block") :: string), label = "Ouvrir le bloc" })
			end
			table.insert(rows, {
				id = "decision:" .. entry.binding,
				label = entry.reference,
				text = clampText(table.concat(parts, " · "), 200),
				tone = if entry.responder ~= nil then "muted" elseif entry.delegated then "accent" else "warn",
				actions = if #actions > 0 then actions else nil,
			})
		end
	end
	return rows
end

type PaneIdentity = { pane: string, pid: number?, procStart: string?, sessionId: string?, openToken: string? }

local function identityOf(rec: PaneRecord): PaneIdentity
	return { pane = rec.pane, pid = rec.pid, procStart = rec.procStart, sessionId = rec.sessionId, openToken = rec.openToken }
end

local function sameIdentity(cur: PaneRecord?, want: PaneIdentity): boolean
	return cur ~= nil and cur.pane == want.pane and cur.pid == want.pid and cur.procStart == want.procStart
		and cur.sessionId == want.sessionId and cur.openToken == want.openToken
end

-- Focuses `want.pane` only if a fresh read of the pane JSON still shows the same
-- process, session and token and `check` holds on those fresh records. The cached
-- state (up to one poll old) is neither trusted nor changed.
local function freshRead(use: ({ [string]: PaneRecord }, any) -> ()): boolean
	local dir = panesDirectory()
	if dir == nil then
		return false
	end
	local ok = pcall(function()
		tern.process.run({ "sh", tern.plugin.dir .. "/reader.sh", dir }, { timeout_ms = 2000 }, function(result, freshCx)
			if unloaded or result.status ~= 0 or result.timed_out or freshCx == nil then return end
			captureWindowState(freshCx)
			use(parseRecords(result.stdout), freshCx)
		end)
	end)
	return ok
end

local function focusFresh(want: PaneIdentity, check: ({ [string]: PaneRecord }) -> boolean)
	freshRead(function(records, freshCx)
		if not sameIdentity(records[want.pane], want) or not check(records) then return end
		if focusedPaneKey == want.pane then return end
		local handle = livePaneHandles[want.pane]
		if handle then freshCx.layout:focus(handle) end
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

local function buildWidgetRows(activeKey: string?): ({ any }, number, number, number, number, number)
	local orchestrators: { PaneRecord } = {}
	local orchByPane: { [string]: PaneRecord } = {}
	local orchByPid: { [number]: string } = {}
	local boundByParent: { [string]: { PaneRecord } } = {}
	local orphanBound: { PaneRecord } = {}
	local solos: { PaneRecord } = {}

	for _, rec in pairs(stateByPane) do
		if rec.role == "orchestrator" and isOmpPaneAlive(rec.pane) then
			table.insert(orchestrators, rec)
			orchByPane[rec.pane] = rec
			if rec.pid then
				orchByPid[rec.pid] = rec.pane
			end
		end
	end

	local boundCount = 0
	for _, rec in pairs(stateByPane) do
		if isOmpPaneAlive(rec.pane) then
			if rec.role == "bound" then
				boundCount += 1
				local parentKey = rec.orchestratorPane
				if (not parentKey or orchByPane[parentKey] == nil) and rec.orchestratorPid then
					parentKey = orchByPid[rec.orchestratorPid]
				end
				if parentKey and orchByPane[parentKey] ~= nil and isOrchestratorReachable(rec) then
					if boundByParent[parentKey] == nil then
						boundByParent[parentKey] = {}
					end
					table.insert(boundByParent[parentKey], rec)
				else
					table.insert(orphanBound, rec)
				end
			elseif rec.role == "solo" then
				table.insert(solos, rec)
			end
		end
	end

	sortedRecords(orchestrators)
	sortedRecords(orphanBound)
	sortedRecords(solos)

	local rows: { any } = {}
	local allLiveRecords: { PaneRecord } = {}
	local waitingOrchPanes: { string } = {}
	local totalOffTab = 0
	local function pushRow(row: any)
		if #rows < MAX_CARD_ROWS then
			table.insert(rows, row)
		end
	end

	for _, orch in ipairs(orchestrators) do
		local info = liveWipDetails(orch)
		table.insert(allLiveRecords, orch)
		table.insert(waitingOrchPanes, orch.pane)
		totalOffTab += #info.offTabPanes
		local orchTab = paneToTab[orch.pane]
		local label = clampText("★ " .. (orch.repo or "orchestrator"), 200)
		local textParts: { string } = {}
		if orch.branch then
			table.insert(textParts, orch.branch)
		end
		table.insert(textParts, "ORCH" .. wipSuffix(orch))
		local dLabel = decisionLabel(info.decisions)
		if dLabel then
			table.insert(textParts, dLabel)
		end
		if #info.offTabPanes > 0 then
			table.insert(textParts, string.format("⇄%d off-tab", #info.offTabPanes))
		end
		local orchActions: { any } = { { id = "focus", label = "Focus" } }
		if #info.offTabPanes > 0 and orchTab and liveTabHandles[orchTab] ~= nil then
			table.insert(orchActions, { id = "gather", label = string.format("Gather (%d)", #info.offTabPanes) })
		end
		pushRow({
			id = "pane:" .. orch.pane,
			label = label,
			text = clampText(table.concat(textParts, " · "), 200),
			href = "tern-omp-identity://focus/" .. orch.pane,
			tone = if info.decisions > 0 then "warn" else "accent",
			actions = orchActions,
		})

		local children = boundByParent[orch.pane]
		if children then
			sortedRecords(children)
			for _, child in ipairs(children) do
				table.insert(allLiveRecords, child)
				local num = activeIssueOrPr(child)
				local head = if num
					then ("#" .. tostring(num))
					elseif child.subject then child.subject
					else (child.repo or "bound")
				local childParts: { string } = {}
				if child.branch then
					table.insert(childParts, child.branch)
				end
				if child.budget then
					table.insert(childParts, child.budget)
				end
				local badge = paneStateBadge(child)
				if badge then
					table.insert(childParts, badge)
				end
				local childDecision = decisionLabel(reviewDecisionCount({ child }))
				if childDecision then
					table.insert(childParts, childDecision)
				end
				local childTab = paneToTab[child.pane]
				if orchTab and childTab and childTab ~= orchTab then
					table.insert(childParts, "other tab")
				end
				if child.pane == activeKey then
					table.insert(childParts, "active")
				end
				local childTone = "ok"
				if child.pane == activeKey or childDecision ~= nil then
					childTone = "warn"
				elseif badge == "waiting" or badge == "blocked" or badge == "needs-decision" then
					childTone = "warn"
				elseif badge == "done" then
					childTone = "muted"
				elseif badge == "working" then
					childTone = "accent"
				end
				pushRow({
					id = "pane:" .. child.pane,
					label = clampText("↳ " .. head, 200),
					text = clampText(if #childParts > 0 then table.concat(childParts, " · ") else "bound", 200),
					href = "tern-omp-identity://focus/" .. child.pane,
					tone = childTone,
					actions = { { id = "focus", label = "Focus" } },
				})
			end
		end
	end

	for _, child in ipairs(orphanBound) do
		table.insert(allLiveRecords, child)
		local num = activeIssueOrPr(child)
		local label = "↳ " .. (child.repo or "bound")
		if num then
			label = label .. " #" .. tostring(num)
		end
		local reachable = isOrchestratorReachable(child)
		local textParts: { string } = {}
		if child.branch then
			table.insert(textParts, child.branch)
		end
		local childDecision = decisionLabel(reviewDecisionCount({ child }))
		if childDecision then
			table.insert(textParts, childDecision)
		end
		table.insert(textParts, if reachable then "bound" else "parent offline")
		pushRow({
			id = "pane:" .. child.pane,
			label = clampText(label, 200),
			text = clampText(table.concat(textParts, " · "), 200),
			href = "tern-omp-identity://focus/" .. child.pane,
			tone = if reachable then "warn" else "error",
			actions = { { id = "focus", label = "Focus" } },
		})
	end

	for _, solo in ipairs(solos) do
		table.insert(allLiveRecords, solo)
		local num = activeIssueOrPr(solo)
		local label = "○ " .. (solo.repo or "omp")
		if num then
			label = label .. " #" .. tostring(num)
		end
		local textParts: { string } = {}
		if solo.branch then
			table.insert(textParts, solo.branch)
		end
		local soloBadge = paneStateBadge(solo)
		local soloDecision = decisionLabel(reviewDecisionCount({ solo }))
		if soloDecision then
			table.insert(textParts, soloDecision)
		elseif soloBadge == "working" or soloBadge == "waiting" then
			table.insert(textParts, soloBadge)
		else
			table.insert(textParts, "solo")
		end
		pushRow({
			id = "pane:" .. solo.pane,
			label = clampText(label, 200),
			text = clampText(table.concat(textParts, " · "), 200),
			href = "tern-omp-identity://focus/" .. solo.pane,
			tone = if soloDecision or soloBadge == "waiting"
				then "warn"
				elseif soloBadge == "working" then "accent"
				else "muted",
			actions = { { id = "focus", label = "Focus" } },
		})
	end

	local totalDecisions = countDistinctDecisions(allLiveRecords, waitingOrchPanes)
	return rows, #orchestrators, boundCount, #solos, totalDecisions, totalOffTab
end

tern.chrome.widget("orchestrators", {
	name = "OMP Orchestrators",
	description = "Active OMP orchestrators, bound panes, and standalone sessions",
	icon = "layers",
	render = function(pane)
		local activeKey = if pane then paneKey(pane.pane) else focusedPaneKey
		local paneRows, orchCount, boundCount, soloCount, totalDecisions, totalOffTab = buildWidgetRows(activeKey)
		local total = orchCount + boundCount + soloCount
		if total == 0 then
			return nil
		end
		-- The decision center comes first so the card's 32-row cap never hides it.
		local rows = buildDecisionRows()
		for _, row in ipairs(paneRows) do
			if #rows >= MAX_CARD_ROWS then
				break
			end
			table.insert(rows, row)
		end
		local summary: string
		local tone: string
		if orchCount > 0 then
			summary = string.format("★ %d ORCH · %d bound", orchCount, boundCount)
			if totalDecisions > 0 then
				summary = summary .. string.format(" · ⚠ %d", totalDecisions)
			end
			if totalOffTab > 0 then
				summary = summary .. string.format(" · ⇄%d", totalOffTab)
			end
			tone = if totalDecisions > 0 then "warn" else "accent"
		elseif boundCount > 0 then
			summary = string.format("↳ %d bound", boundCount)
			if totalDecisions > 0 then
				summary = summary .. string.format(" · ⚠ %d", totalDecisions)
			end
			tone = "warn"
		else
			summary = string.format("omp · %d", soloCount)
			if totalDecisions > 0 then
				summary = summary .. string.format(" · ⚠ %d", totalDecisions)
				tone = "warn"
			else
				tone = "muted"
			end
		end
		return {
			text = summary,
			icon = "layers",
			tone = tone,
			card = rows,
		}
	end,
})

tern.on("widget_action", function(ev, cx)
	if type(ev) ~= "table" or ev.widget ~= "orchestrators" then
		return false
	end
	local historyToken_ = if type(ev.act) == "string" then string.match(ev.act, "^history:(%x+)$") else nil
	if historyToken_ and (ev.row == "history" or ev.row == "history-more") then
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
	if ev.act ~= "focus" and ev.act ~= "gather" then
		return false
	end
	if type(ev.row) ~= "string" then
		return false
	end
	local targetKey = string.match(ev.row, "^pane:([1-9]%d*)$")
	if not targetKey then
		return false
	end
	captureWindowState(cx)
	if livePaneHandles[targetKey] == nil or not isOmpPaneAlive(targetKey) or not stateByPane[targetKey] then
		return false
	end
	if ev.act == "gather" then
		local rec = stateByPane[targetKey]
		if not rec or rec.role ~= "orchestrator" or #liveWipDetails(rec).offTabPanes == 0 then
			return false
		end
		gatherVerified(targetKey)
		return true
	end
	focusVerified(targetKey, nil)
	return true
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
