-- The one way into reader.sh, shared by the window half (this machine's panes)
-- and the host half (panes of the machine that runs their OMP). Every path comes
-- from the environment of the machine executing this module, never from a caller.

local MAX_REGISTRY_BYTES = 65536
local RUN_OPTIONS = { timeout_ms = 2000 }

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
		return tonumber(value)
	end
	return nil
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

local function readRegistry(): any
	local path = trimStr(tern.getenv("OMP_ORCHESTRATORS_REGISTRY"))
		or (trimStr(tern.getenv("XDG_RUNTIME_DIR")) or "/tmp") .. "/omp-orchestrators.json"
	if not tern.fs.exists(path) then
		return nil
	end
	local okRead, content = pcall(tern.fs.read, path, MAX_REGISTRY_BYTES)
	if not okRead or type(content) ~= "string" or content == "" then
		return nil
	end
	local okDecode, decoded = pcall(tern.json.decode, content)
	if not okDecode or type(decoded) ~= "table" then
		return nil
	end
	return decoded
end

local function succeeded(result: any): boolean
	return result.status == 0 and not result.timed_out
end

-- `registry`: true polls with a P probe for every registry PID, a number probes
-- that single PID (a registry-only pane), false reads published records only.
-- Raises when there is nothing to read or the process cannot be started.
local function read(registry: boolean | number, callback: (string?, any, any) -> ())
	local dir = panesDirectory()
	if dir == nil and registry == false then
		error("omp-identity: no panes directory")
	end
	local argv = { "sh", tern.plugin.dir .. "/reader.sh", dir or "" }
	local polled: any = nil
	if registry == true then
		polled = readRegistry()
		if polled then
			for _, entry in ipairs(polled) do
				local pid = if type(entry) == "table" then positiveInt(entry.pid) else nil
				if pid then
					table.insert(argv, tostring(pid))
				end
			end
		end
	elseif type(registry) == "number" then
		table.insert(argv, tostring(registry))
	end
	tern.process.run(argv, RUN_OPTIONS, function(result, freshCx)
		if not succeeded(result) then
			callback(nil, nil, freshCx)
			return
		end
		-- A single-PID read sees the registry as it is after the process check.
		callback(result.stdout, if type(registry) == "number" then readRegistry() else polled, freshCx)
	end)
end

-- The records of a read whose content agrees with their file name. reader.sh
-- already checked that each process is the one that wrote its record.
local function records(stdout: string): { { name: string, pane: string, raw: any } }
	local list = {}
	for line in string.gmatch(stdout, "[^\n]+") do
		local name, encoded = string.match(line, "^R ([^ ]+) (.*)$")
		if not name then
			continue
		end
		local pane, pid, start = string.match(name, "^([1-9]%d*)%-([1-9]%d*)%-(%d+)%.json$")
		if not pane then
			continue
		end
		local ok, raw = pcall(tern.json.decode, encoded)
		if ok and type(raw) == "table" and raw.schema == 1 and (raw.pane == pane or raw.pane == tonumber(pane))
			and raw.pid == tonumber(pid) and raw.procStart == start then
			table.insert(list, { name = name, pane = pane, raw = raw })
		end
	end
	return list
end

local function isDigits(value: any, pattern: string, limit: number): boolean
	return type(value) == "string" and #value <= limit and string.find(value, pattern) ~= nil
end

local function isHex32(value: any): boolean
	return type(value) == "string" and #value == 32 and string.find(value, "[^0-9a-f]") == nil
end

-- Queues one open request for an exact session. Returns false without running
-- anything when the request is malformed or there is no panes directory.
local function open(request: any, callback: (boolean, any) -> ()): boolean
	if type(request) ~= "table" or request.op ~= "open" then
		return false
	end
	local pane, pid, procStart = request.pane, request.pid, request.procStart
	local openToken, token, binding = request.openToken, request.token, request.binding
	if not isDigits(pane, "^[1-9]%d*$", 20)
		or type(pid) ~= "number" or not (pid >= 1 and pid <= 2147483647 and pid == math.floor(pid))
		or not isDigits(procStart, "^%d+$", 20)
		or not isHex32(openToken) then
		return false
	end
	if token == "history" then
		if binding ~= nil then
			return false
		end
	elseif not isDigits(token, "^[DR]%d%d%d+$", 10) or not isHex32(binding) then
		return false
	end
	local dir = panesDirectory()
	if dir == nil then
		return false
	end
	local argv = {
		"sh", tern.plugin.dir .. "/reader.sh", "--open", dir,
		pane, string.format("%.0f", pid), procStart, openToken, token,
	}
	if binding then
		table.insert(argv, binding)
	end
	tern.process.run(argv, RUN_OPTIONS, function(result, freshCx)
		callback(succeeded(result), freshCx)
	end)
	return true
end

return { read = read, records = records, open = open }
