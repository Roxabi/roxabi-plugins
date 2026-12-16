-- OMP Identity — Tern chrome integration
-- Reads local per-pane JSON records written by the omp-identity OMP extension
-- and optionally merges live entries from omp-orchestrators.json.
-- Displays only repository, branch, issue/PR, and orchestrator binding (never worktree paths).

local MAX_REGISTRY_BYTES = 65536
local MAX_CARD_ROWS = 32
local MAX_WIP_PANES = 64
local POLL_INTERVAL_MS = 2500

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
	synthetic: boolean?,
	baseRepo: string?,
	claimCount: number?,
}

local stateByPane: { [string]: PaneRecord } = {}
local livePaneHandles: { [string]: number } = {}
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
	}
end

local function captureWindowState(cx: any)
	if cx == nil then
		return
	end
	if cx.session ~= nil then
		local okPanes, panes = pcall(function()
			return cx.session:panes()
		end)
		if okPanes and type(panes) == "table" then
			local handles: { [string]: number } = {}
			for _, info in ipairs(panes) do
				local k = paneKey(info.pane)
				if k then
					handles[k] = info.pane
				end
			end
			livePaneHandles = handles
			hasLivePaneSnapshot = true
		end

		local okTabs, tabs = pcall(function()
			return cx.session:tabs()
		end)
		if okTabs and type(tabs) == "table" then
			local map: { [string]: string } = {}
			for _, tab in ipairs(tabs) do
				local tid = paneKey(tab.id)
				local pid = paneKey(tab.pane)
				if tid and pid then
					map[tid] = pid
				end
			end
			tabToPane = map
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

local function liveWip(orch: PaneRecord, records: { [string]: PaneRecord }?): (number?, number?, number)
	if orch.role ~= "orchestrator" then
		return nil, nil, 0
	end
	local map = records or stateByPane
	local openSet: { [string]: boolean } = {}
	local doneSet: { [string]: boolean } = {}
	for _, child in pairs(map) do
		if child.role == "bound" and child.orchestratorPane == orch.pane
			and isOrchestratorReachable(child, map) and isOmpPaneAlive(child.pane) then
			openSet[child.pane] = true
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
	for _ in pairs(openSet) do
		unionCount += 1
	end
	local doneCount = 0
	for _ in pairs(doneSet) do
		doneCount += 1
	end
	if orch.wipPanes ~= nil then
		if #orch.wipPanes >= MAX_WIP_PANES and orch.wipActive ~= nil then
			unionCount = math.max(unionCount, orch.wipActive)
		end
		if orch.wipDonePanes ~= nil and #orch.wipDonePanes >= MAX_WIP_PANES and orch.wipDone ~= nil then
			doneCount = math.min(unionCount, math.max(doneCount, orch.wipDone))
		end
		return unionCount, orch.wipLimit, doneCount
	end
	if orch.wipActive ~= nil then
		local active = math.max(orch.wipActive, unionCount)
		local done = math.min(active, math.max(orch.wipDone or 0, doneCount))
		return active, orch.wipLimit, done
	end
	if unionCount > 0 then
		return unionCount, orch.wipLimit, doneCount
	end
	return nil, orch.wipLimit, 0
end

local function wipSuffix(rec: PaneRecord, records: { [string]: PaneRecord }?): string
	local active, limit, done = liveWip(rec, records)
	local donePart = if done > 0 then string.format(" (%d done)", done) else ""
	if active ~= nil and limit ~= nil then
		return string.format(" · %d/%d WIP%s", active, limit, donePart)
	end
	if active ~= nil then
		return string.format(" · %d WIP%s", active, donePart)
	end
	return ""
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

local function computeSignature(records: { [string]: PaneRecord }): string
	local keys: { string } = {}
	for k in pairs(records) do
		table.insert(keys, k)
	end
	table.sort(keys)
	local parts: { string } = {}
	for _, k in ipairs(keys) do
		local r = records[k]
		table.insert(
			parts,
			table.concat({
				k,
				r.role,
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
				wipSuffix(r, records),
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
				for line in string.gmatch(result.stdout, "[^\n]+") do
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

tern.chrome.tab_title(function(tab)
	if tab.name ~= nil and tab.name ~= "" then
		return nil
	end
	local pKey = paneKey(tab.pane) or tabToPane[paneKey(tab.id) or ""]
	if not pKey then
		return nil
	end
	local rec = stateByPane[pKey]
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
		table.insert(segments, {
			text = "★ ORCH" .. wipSuffix(rec),
			tone = "accent",
		})
	elseif rec.role == "bound" then
		local reachable = isOrchestratorReachable(rec)
		local canFocus = reachable and rec.orchestratorPane ~= nil and isOmpPaneAlive(rec.orchestratorPane)
		if not reachable then
			table.insert(segments, {
				text = "↳ ORCH offline",
				tone = "error",
			})
		else
			local mark = effectiveDispatchState(rec)
			local statePart = if mark then (" · " .. mark) else ""
			local budgetPart = if rec.budget then (" · " .. rec.budget) else ""
			local arrow = if canFocus then " ↗" else ""
			table.insert(segments, {
				text = "↳ ORCH" .. statePart .. budgetPart .. arrow,
				tone = if mark == "done" then "muted" else "warn",
				command = if canFocus then "plugin.omp-identity.focus-orchestrator" else nil,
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

local function sortedRecords(list: { PaneRecord })
	table.sort(list, function(a, b)
		local ra = (a.repo or "") .. "|" .. (a.branch or "") .. "|" .. a.pane
		local rb = (b.repo or "") .. "|" .. (b.branch or "") .. "|" .. b.pane
		return ra < rb
	end)
end

local function buildWidgetRows(activeKey: string?): ({ any }, number, number, number)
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
	local function pushRow(row: any)
		if #rows < MAX_CARD_ROWS then
			table.insert(rows, row)
		end
	end

	for _, orch in ipairs(orchestrators) do
		local label = clampText("★ " .. (orch.repo or "orchestrator"), 200)
		local textParts: { string } = {}
		if orch.branch then
			table.insert(textParts, orch.branch)
		end
		table.insert(textParts, "ORCH" .. wipSuffix(orch))
		pushRow({
			id = "pane:" .. orch.pane,
			label = label,
			text = clampText(table.concat(textParts, " · "), 200),
			tone = "accent",
			actions = { { id = "focus", label = "Focus" } },
		})

		local children = boundByParent[orch.pane]
		if children then
			sortedRecords(children)
			for _, child in ipairs(children) do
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
				if child.pane == activeKey then
					table.insert(childParts, "active")
				end
				local childTone = "ok"
				if child.pane == activeKey then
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
					tone = childTone,
					actions = { { id = "focus", label = "Focus" } },
				})
			end
		end
	end

	for _, child in ipairs(orphanBound) do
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
		table.insert(textParts, if reachable then "bound" else "parent offline")
		pushRow({
			id = "pane:" .. child.pane,
			label = clampText(label, 200),
			text = clampText(table.concat(textParts, " · "), 200),
			tone = if reachable then "warn" else "error",
			actions = { { id = "focus", label = "Focus" } },
		})
	end

	for _, solo in ipairs(solos) do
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
		if soloBadge == "working" or soloBadge == "waiting" then
			table.insert(textParts, soloBadge)
		else
			table.insert(textParts, "solo")
		end
		pushRow({
			id = "pane:" .. solo.pane,
			label = clampText(label, 200),
			text = clampText(table.concat(textParts, " · "), 200),
			tone = if soloBadge == "working" or soloBadge == "waiting" then "accent" else "muted",
			actions = { { id = "focus", label = "Focus" } },
		})
	end

	return rows, #orchestrators, boundCount, #solos
end

tern.chrome.widget("orchestrators", {
	name = "OMP Orchestrators",
	description = "Active OMP orchestrators, bound panes, and standalone sessions",
	icon = "layers",
	render = function(pane)
		local activeKey = if pane then paneKey(pane.pane) else focusedPaneKey
		local rows, orchCount, boundCount, soloCount = buildWidgetRows(activeKey)
		local total = orchCount + boundCount + soloCount
		if total == 0 then
			return nil
		end
		local summary: string
		local tone: string
		if orchCount > 0 then
			summary = string.format("★ %d ORCH · %d bound", orchCount, boundCount)
			tone = "accent"
		elseif boundCount > 0 then
			summary = string.format("↳ %d bound", boundCount)
			tone = "warn"
		else
			summary = string.format("omp · %d", soloCount)
			tone = "muted"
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
	if type(ev) ~= "table" or ev.widget ~= "orchestrators" or ev.act ~= "focus" then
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
	focusVerified(targetKey, nil)
	return true
end)

tern.on("window_start", function(cx)
	syncState(cx)
	schedulePoll()
end)

for _, eventName in ipairs({ "focus", "pane_created", "pane_closed", "cwd", "agent_state", "agent_finished" }) do
	tern.on(eventName, function(ev, cx)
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
