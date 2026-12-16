-- OMP Identity — Tern chrome integration
-- Reads local per-pane JSON records written by the omp-identity OMP extension
-- and optionally merges live entries from omp-orchestrators.json.
-- Displays only repository, branch, issue/PR, and orchestrator binding (never worktree paths).

local MAX_STATE_BYTES = 16384
local MAX_REGISTRY_BYTES = 65536
local MAX_CARD_ROWS = 32
local POLL_INTERVAL_MS = 2500

type PaneRecord = {
	pane: string,
	pid: number?,
	repo: string?,
	branch: string?,
	issue: number?,
	pr: number?,
	role: string, -- "orchestrator" | "bound" | "solo"
	orchestratorPid: number?,
	orchestratorPane: string?,
	orchestratorAlive: boolean?,
	budget: string?,
	subject: string?,
	wipActive: number?,
	wipLimit: number?,
	synthetic: boolean?,
}

local stateByPane: { [string]: PaneRecord } = {}
local livePaneHandles: { [string]: number } = {}
local agentStateByPane: { [string]: string } = {}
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

local function userFallbackToken(): string
	local raw = trimStr(tern.getenv("USER")) or trimStr(tern.getenv("LOGNAME"))
	if raw and string.match(raw, "^[A-Za-z0-9._-]+$") then
		return raw
	end
	return "user"
end

local function panesDirectory(): string
	local explicit = trimStr(tern.getenv("OMP_IDENTITY_DIR"))
	if explicit then
		return explicit
	end
	local xdg = trimStr(tern.getenv("XDG_RUNTIME_DIR"))
	if xdg then
		return xdg .. "/omp-panes"
	end
	local tmp = trimStr(tern.getenv("TMPDIR")) or "/tmp"
	return tmp .. "/omp-panes-" .. userFallbackToken()
end

local function registryFilePath(): string
	local explicit = trimStr(tern.getenv("OMP_ORCHESTRATORS_REGISTRY"))
	if explicit then
		return explicit
	end
	local base = trimStr(tern.getenv("XDG_RUNTIME_DIR")) or trimStr(tern.getenv("TMPDIR")) or "/tmp"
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
	local pKey = paneKey(raw.pane) or expectedKey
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
	local wipLimit = positiveInt(raw.wipLimit)
	return {
		pane = pKey,
		pid = positiveInt(raw.pid),
		repo = trimStr(raw.repo),
		branch = trimStr(raw.branch),
		issue = positiveInt(raw.issue),
		pr = positiveInt(raw.pr),
		role = role,
		orchestratorPid = positiveInt(raw.orchestratorPid),
		orchestratorPane = paneKey(raw.orchestratorPane),
		orchestratorAlive = if type(raw.orchestratorAlive) == "boolean" then raw.orchestratorAlive else nil,
		budget = budget,
		subject = trimStr(raw.subject),
		wipActive = wipActive,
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
	if hasLivePaneSnapshot then
		return livePaneHandles[key] ~= nil
	end
	return true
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

local function wipSuffix(rec: PaneRecord): string
	if rec.wipActive ~= nil and rec.wipLimit ~= nil then
		return string.format(" · %d/%d WIP", rec.wipActive, rec.wipLimit)
	end
	if rec.wipActive ~= nil then
		return string.format(" · %d WIP", rec.wipActive)
	end
	return ""
end

local function isOrchestratorReachable(rec: PaneRecord): boolean
	if rec.orchestratorAlive == false then
		return false
	end
	if rec.orchestratorPane then
		if not isAgentAlive(rec.orchestratorPane) then
			return false
		end
	end
	return true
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
				r.repo or "",
				r.branch or "",
				tostring(r.issue or ""),
				tostring(r.pr or ""),
				tostring(r.orchestratorPid or ""),
				r.orchestratorPane or "",
				tostring(r.orchestratorAlive),
				r.budget or "",
				r.subject or "",
				tostring(r.wipActive or ""),
				tostring(r.wipLimit or ""),
				tostring(isOrchestratorReachable(r)),
			}, "|")
		)
	end
	return table.concat(parts, "\n") .. "\n@" .. (focusedPaneKey or "")
end

local function loadRecords(): { [string]: PaneRecord }
	local records: { [string]: PaneRecord } = {}
	local dir = panesDirectory()
	if tern.fs.exists(dir) then
		local okList, entries = pcall(tern.fs.list, dir)
		if okList and type(entries) == "table" then
			for _, name in ipairs(entries) do
				local key = string.match(name, "^([1-9]%d*)%.json$")
				if key and isOmpPaneAlive(key) then
					local raw = readJsonFile(dir .. "/" .. name, MAX_STATE_BYTES)
					local rec = parsePaneRecord(raw, key)
					if rec then
						records[key] = rec
					end
				end
			end
		end
	end

	-- Fallback: surface live orchestrators from omp-orchestrators.json (JSON array written by
	-- tern-dispatch.sh with tern_pane, slug, repo, pid, wip_limit) even before an existing
	-- OMP session loads omp-identity.
	local registry = readJsonFile(registryFilePath(), MAX_REGISTRY_BYTES)
	if type(registry) == "table" then
		for _, entry in ipairs(registry) do
			if type(entry) == "table" then
				local pKey = paneKey(entry.tern_pane)
				if pKey and isOmpPaneAlive(pKey) then
					local existing = records[pKey]
					local repo = trimStr(entry.slug) or repoNameFromKey(trimStr(entry.repo))
					local limit = positiveInt(entry.wip_limit)
					if existing == nil then
						records[pKey] = {
							pane = pKey,
							pid = positiveInt(entry.pid),
							repo = repo,
							branch = nil,
							issue = nil,
							pr = nil,
							role = "orchestrator",
							wipLimit = limit,
							synthetic = true,
						}
					elseif existing.role == "solo" then
						existing.role = "orchestrator"
						existing.wipLimit = existing.wipLimit or limit
						existing.repo = existing.repo or repo
					end
				end
			end
		end
	end

	return records
end

local function syncState(cx: any)
	if unloaded then
		return
	end
	if cx ~= nil then
		captureWindowState(cx)
	end
	local records = loadRecords()
	local sig = computeSignature(records)
	if sig ~= lastSignature then
		stateByPane = records
		lastSignature = sig
		pcall(tern.chrome.refresh)
	else
		stateByPane = records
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
			local budgetPart = if rec.budget then (" · " .. rec.budget) else ""
			local arrow = if canFocus then " ↗" else ""
			table.insert(segments, {
				text = "↳ ORCH" .. budgetPart .. arrow,
				tone = "warn",
				command = if canFocus then "plugin.omp-identity.focus-orchestrator" else nil,
			})
		end
	end

	if #segments == 0 then
		return nil
	end
	return segments
end)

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
		local handle = livePaneHandles[rec.orchestratorPane]
		if handle ~= nil then
			cx.layout:focus(handle)
		end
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
		if rec.role == "orchestrator" then
			table.insert(orchestrators, rec)
			orchByPane[rec.pane] = rec
			if rec.pid then
				orchByPid[rec.pid] = rec.pane
			end
		end
	end

	local boundCount = 0
	for _, rec in pairs(stateByPane) do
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
				if child.pane == activeKey then
					table.insert(childParts, "active")
				end
				pushRow({
					id = "pane:" .. child.pane,
					label = clampText("↳ " .. head, 200),
					text = clampText(if #childParts > 0 then table.concat(childParts, " · ") else "bound", 200),
					tone = if child.pane == activeKey then "warn" else "ok",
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
		table.insert(textParts, "solo")
		pushRow({
			id = "pane:" .. solo.pane,
			label = clampText(label, 200),
			text = clampText(table.concat(textParts, " · "), 200),
			tone = "muted",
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
	local handle = livePaneHandles[targetKey]
	if handle == nil or not isOmpPaneAlive(targetKey) then
		return false
	end
	cx.layout:focus(handle)
	return true
end)

tern.on("window_start", function(cx)
	syncState(cx)
	schedulePoll()
end)

for _, eventName in ipairs({ "focus", "pane_created", "pane_closed", "cwd", "agent_state", "agent_finished" }) do
	tern.on(eventName, function(_ev, cx)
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
