-- Run like tests/window.luau. Supply the reader and host sources and Tern's
-- actual JSON codec; inject only the host I/O and pane list.
return function(readerSource, hostSource, json)
	local requests, replies, registryReads = {}, {}, 0
	local panes = { { pane = 1 }, { pane = 2 } }
	local handler
	local host = {
		plugin = { dir = '/package' },
		getenv = function(key) return if key == 'OMP_IDENTITY_DIR' then '/state/panes' else nil end,
		json = json,
		fs = {
			exists = function() return true end,
			read = function()
				registryReads += 1
				return '[{"tern_pane":2,"pid":22,"slug":"registry-only"}]'
			end,
		},
		process = { run = function(argv, _, reply) table.insert(requests, { argv = argv, reply = reply }) end },
		pane = { list = function() return panes end },
		on = function(name, callback)
			assert(name == 'message', 'host half only subscribes to window messages')
			handler = callback
		end,
	}
	local function load(source)
		return assert(loadstring('return function(tern, require)\n' .. source .. '\nend'))()
	end
	local reader = load(readerSource)(host)
	load(hostSource)(host, function(path)
		if path == './board-host' then return nil end -- covered by tests/board.luau
		assert(path == './reader', 'host half only requires the shared reader and the board')
		return reader
	end)
	assert(handler, 'registers the message handler')

	local function send(data)
		handler({ data = data, reply = function(_, value) table.insert(replies, value) end })
	end
	local function finish(stdout, status)
		local request = table.remove(requests, 1)
		assert(request, 'expected a reader process')
		request.reply({ stdout = stdout, status = status or 0, timed_out = false }, nil)
		return request.argv
	end
	local function answer()
		assert(#replies == 1, 'answers exactly once')
		return table.remove(replies)
	end

	local openToken, binding = string.rep('a', 32), string.rep('b', 32)
	local sessionId = '00000000-0000-7000-8000-000000000001'
	local function data(overrides)
		local value = {
			schema = 1, pane = '1', pid = 11, procStart = '111', sessionId = sessionId, updatedAt = 10,
			role = 'solo', repo = '/home/example/code/demo/.git', openToken = openToken,
			decisions = { { reference = 'D001', binding = binding, pr = 7, goal = 'Choose a colour' } },
		}
		for key, item in pairs(overrides or {}) do value[key] = item end
		return value
	end
	local function line(name, value)
		return 'R ' .. name .. '.json ' .. json.encode(value) .. '\n'
	end
	local current = line('1-11-111', data())

	-- Read: verified records of this host's panes, reduced to the parsed fields.
	send({ op = 'read' })
	local argv = finish(current
		.. line('9-99-999', data({ pane = '9', pid = 99, procStart = '999' }))
		.. line('2-22-222', data({ pane = '2', pid = 23, procStart = '222' }))
		.. line('2-24-244', data({ pane = '1', pid = 24, procStart = '244' }))
		.. 'P 22 222\n'
		.. line('2-25-255', data({
			pane = '2', pid = 25, procStart = '255', repoKey = '/home/example/code/other/.git',
			sessionFile = '/home/example/sessions/entry.jsonl', sessionId = '/home/example/sessions/entry.jsonl',
		})))
	assert(#argv == 3 and argv[1] == 'sh' and argv[2] == '/package/reader.sh' and argv[3] == '/state/panes',
		'a remote read probes no PID')
	local stdout = answer().stdout
	assert(registryReads == 0, 'a remote read never opens the registry')
	assert(not string.find(stdout, 'example', 1, true) and not string.find(stdout, 'sessionFile', 1, true),
		'no path, session file or unknown field leaves the host')
	local seen = {}
	for name, encoded in string.gmatch(stdout, 'R ([^ ]+) ([^\n]*)\n') do
		seen[name] = json.decode(encoded)
	end
	local first, second = seen['1-11-111.json'], seen['2-25-255.json']
	assert(first and first.repo == 'demo' and first.sessionId == sessionId and first.openToken == openToken
		and first.decisions[1].binding == binding, 'keeps the identity and cards the window half needs')
	assert(second and second.sessionId == nil, 'drops a session id that is not one')
	assert(not seen['9-99-999.json'] and not seen['2-22-222.json'] and not seen['2-24-244.json'],
		'drops foreign panes and records that disagree with their name')

	send({ op = 'read' })
	finish('', 1)
	assert(answer().ok == false, 'reports a failed read')

	for _, unknown in ipairs({ 'read', 5, {}, { op = 'exec', argv = { 'true' } } }) do
		send(unknown)
		assert(answer().ok == false and #requests == 0, 'refuses an unknown message without running anything')
	end

	-- Open: a fresh read confirms the session and card, then the fixed argv runs.
	local function request(overrides, without)
		local value = {
			op = 'open', pane = '1', pid = 11, procStart = '111', openToken = openToken,
			token = 'D001', binding = binding,
		}
		for key, item in pairs(overrides or {}) do value[key] = item end
		if without then value[without] = nil end
		return value
	end
	local function open(value, records, status)
		send(value)
		finish(records or current)
		assert(#replies == 0 and #requests == 1, 'queues a confirmed request')
		local queued = finish('', status)
		return queued, answer().ok
	end
	local queued, ok = open(request({ argv = 'ignored', dir = '/elsewhere' }))
	assert(ok == true, 'reports a queued request')
	assert(table.concat(queued, ' ') == 'sh /package/reader.sh --open /state/panes 1 11 111 ' .. openToken .. ' D001 ' .. binding,
		'builds the argv from validated fields and local paths only')
	queued, ok = open(request({ token = 'history' }, 'binding'))
	assert(ok == true and #queued == 9 and queued[9] == 'history', 'opens history without a binding')
	queued, ok = open(request({ token = 'R001' }), line('1-11-111', data({
		decisions = { { reference = 'R001', binding = binding, pr = 7, goal = 'Choose a colour' } },
	})))
	assert(ok == true and queued[9] == 'R001', 'opens a decision of omp-oversight')
	local _, failed = open(request(), current, 1)
	assert(failed == false, 'reports a refused request file')

	local function refused(value, records, why)
		send(value)
		if #requests > 0 then finish(records or current) end
		assert(#requests == 0 and answer().ok == false, why)
	end
	refused(request({ openToken = string.rep('c', 32) }), nil, 'refuses another session token')
	refused(request({ pid = 12 }), nil, 'refuses another PID')
	refused(request({ procStart = '112' }), nil, 'refuses another process start')
	refused(request({ pane = '2' }), nil, 'refuses another pane')
	refused(request({ binding = string.rep('c', 32) }), nil, 'refuses a card the session does not hold')
	refused(request({ token = 'R002' }), nil, 'refuses a mismatched card reference')
	refused(request({ token = 'history' }), nil, 'refuses history with a binding')
	refused(request(nil, 'binding'), nil, 'refuses a card without a binding')
	refused(request(), current .. line('1-12-122', data({ pid = 12, procStart = '122', updatedAt = 20 })),
		'refuses a session that no longer owns the pane')
	refused(request(), '', 'refuses a vanished record')
	panes = { { pane = 2 } }
	refused(request(), nil, 'refuses a pane that is not alive on this host')

	-- The shared opener rejects malformed requests before starting a process.
	for _, value in ipairs({
		request({ pane = '1/..' }), request({ pid = 1.5 }), request({ pid = '11' }), request({ procStart = '-1' }),
		request({ openToken = string.rep('A', 32) }), request({ token = 'D001;true' }),
		request({ token = 'D00000000001' }), request({ binding = 'short' }), request({ op = 'read' }),
	}) do
		assert(reader.open(value, function() end) == false and #requests == 0, 'rejects a malformed open request')
	end
	return 'identity host behavior verified'
end
