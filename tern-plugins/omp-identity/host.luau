-- Host half: serves the window half of another machine for panes that run here,
-- where their processes and records can be verified. It answers two messages,
-- `read` and `open`; neither takes a path, a PID to probe or a command.

local reader = require("./reader")

local function isSessionId(value: any): boolean
	return type(value) == "string" and #value <= 64 and string.find(value, "^[%w_%-]+$") ~= nil
end

local function copy(from: any, to: any, kind: string, keys: { string })
	for _, key in ipairs(keys) do
		if type(from[key]) == kind then
			to[key] = from[key]
		end
	end
end

local function scalarList(value: any): { any }?
	if type(value) ~= "table" then
		return nil
	end
	local list = {}
	for _, item in ipairs(value) do
		if type(item) == "string" or type(item) == "number" then
			table.insert(list, item)
		end
	end
	return list
end

-- A repository label, never the path it may have been published as.
local function repoLabel(value: any): string?
	if type(value) ~= "string" then
		return nil
	end
	local cleaned = string.gsub(value, "/+$", "")
	cleaned = string.gsub(cleaned, "/%.git$", "")
	return string.match(cleaned, "[^/]*$")
end

-- Only what the window half parses leaves this machine.
local function project(raw: any): any
	local record: any = { schema = 1, pane = raw.pane, repo = repoLabel(raw.repo) }
	copy(raw, record, "string", { "procStart", "branch", "role", "budget", "subject", "dispatchState", "openToken", "orchestratorProcStart" })
	copy(raw, record, "number", {
		"pid", "updatedAt", "issue", "pr", "orchestratorPid", "wipActive", "wipDone", "wipLimit",
		"pendingDecisions", "unnumberedDecisions",
	})
	copy(raw, record, "boolean", { "orchestratorAlive", "quietReview" })
	if isSessionId(raw.sessionId) then
		record.sessionId = raw.sessionId
	end
	if isSessionId(raw.orchestratorSessionId) then
		record.orchestratorSessionId = raw.orchestratorSessionId
	end
	if type(raw.orchestratorPane) == "string" or type(raw.orchestratorPane) == "number" then
		record.orchestratorPane = raw.orchestratorPane
	end
	record.wipPanes = scalarList(raw.wipPanes)
	record.wipDonePanes = scalarList(raw.wipDonePanes)
	record.pendingDecisionIds = scalarList(raw.pendingDecisionIds)
	if type(raw.decisions) == "table" then
		local decisions = {}
		for _, item in ipairs(raw.decisions) do
			if type(item) == "table" then
				local card: any = {}
				copy(item, card, "string", { "reference", "binding", "responder", "goal", "project" })
				copy(item, card, "number", { "pr", "at" })
				copy(item, card, "boolean", { "delegated" })
				-- A responder of another type must not turn into a pending card.
				if item.responder == nil or card.responder ~= nil then
					table.insert(decisions, card)
				end
			end
		end
		record.decisions = decisions
	end
	return record
end

-- reader.sh already checked process start times. Keep the records of panes alive
-- on this host whose content agrees with their file name.
local function hostRecords(stdout: string): { { name: string, pane: string, data: any } }
	local live: { [string]: boolean } = {}
	for _, info in ipairs(tern.pane.list()) do
		live[string.format("%.0f", info.pane)] = true
	end
	local records = {}
	for line in string.gmatch(stdout, "[^\n]+") do
		local name, encoded = string.match(line, "^R ([^ ]+) (.*)$")
		if not name then
			continue
		end
		local pane, pid, start = string.match(name, "^([1-9]%d*)%-([1-9]%d*)%-(%d+)%.json$")
		if not pane or not live[pane] then
			continue
		end
		local ok, raw = pcall(tern.json.decode, encoded)
		if ok and type(raw) == "table" and raw.schema == 1 and (raw.pane == pane or raw.pane == tonumber(pane))
			and raw.pid == tonumber(pid) and raw.procStart == start then
			table.insert(records, { name = name, pane = pane, data = project(raw) })
		end
	end
	return records
end

-- The request must name the session that currently owns the pane, chosen as the
-- window half chooses it (newest publication), and a card that session holds.
local function confirms(request: any, records: { { name: string, pane: string, data: any } }): boolean
	local current: any = nil
	for _, record in ipairs(records) do
		local data = record.data
		if record.pane == request.pane and data.sessionId and data.updatedAt
			and (current == nil or data.updatedAt > current.updatedAt) then
			current = data
		end
	end
	if current == nil or current.openToken ~= request.openToken or current.pid ~= request.pid
		or current.procStart ~= request.procStart then
		return false
	end
	if request.token == "history" then
		return request.binding == nil
	end
	for _, card in ipairs(current.decisions or {}) do
		if card.binding == request.binding and card.reference == request.token then
			return true
		end
	end
	return false
end

local function refuse(ev: any)
	ev:reply({ ok = false })
end

local function serveRead(ev: any)
	reader.read(false, function(stdout)
		if not stdout then
			refuse(ev)
			return
		end
		local lines = {}
		for _, record in ipairs(hostRecords(stdout)) do
			table.insert(lines, "R " .. record.name .. " " .. tern.json.encode(record.data) .. "\n")
		end
		ev:reply({ stdout = table.concat(lines) })
	end)
end

local function serveOpen(ev: any, request: any)
	reader.read(false, function(stdout)
		if not stdout or not confirms(request, hostRecords(stdout)) then
			refuse(ev)
			return
		end
		local ok, started = pcall(reader.open, request, function(success)
			ev:reply({ ok = success })
		end)
		if not ok or not started then
			refuse(ev)
		end
	end)
end

tern.on("message", function(ev)
	local request = ev.data
	local op = if type(request) == "table" then request.op else nil
	local ok = false
	if op == "read" then
		ok = pcall(serveRead, ev)
	elseif op == "open" then
		ok = pcall(serveOpen, ev, request)
	end
	if not ok then
		refuse(ev)
	end
end)
