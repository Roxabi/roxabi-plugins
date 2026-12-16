-- Run in an isolated Tern window using Carly's Luau tool. Supply the plugin source
-- and Tern's actual JSON codec; inject only the host I/O and window snapshots.
return function(source, json)
	local env = { XDG_STATE_HOME = '/state', HOME = '/home/example', TMPDIR = '/scratch' }
	local callbacks, chrome, reads, requests = {}, {}, {}, {}
	local command, focused, target
	local agents = { { pane = 1, state = 'idle' }, { pane = 2, state = 'idle' }, { pane = 3, state = 'idle' } }
	local panes = { { pane = 1 }, { pane = 2 }, { pane = 3 } }
	local refreshes = 0
	local registryJson = '[{"tern_pane":3,"pid":33,"proc_start":"33","slug":"registry-only","wip_limit":5}]'
	focused = 2
	local context = {
		agents = { list = function() return agents end },
		session = {
			panes = function() return panes end,
			tabs = function() return {} end,
			focused = function() return focused end,
		},
		layout = { focus = function(_, pane) target = pane end },
	}
	local host = {
		plugin = { dir = '/package' },
		getenv = function(key) return env[key] end,
		json = json,
		fs = {
			exists = function(path) return path == '/tmp/omp-orchestrators.json' end,
			read = function(path)
				table.insert(reads, path)
				return registryJson
			end,
		},
		process = { run = function(argv, _, reply) table.insert(requests, { argv = argv, reply = reply }) end },
		timer = function() return { cancel = function() end } end,
		on = function(name, callback) callbacks[name] = callback end,
		command = function(spec) command = spec end,
		chrome = {
			refresh = function() refreshes = refreshes + 1 end,
			tab_title = function(render) chrome.title = render end,
			status = function(render) chrome.status = render end,
			widget = function(_, spec) chrome.widget = spec.render end,
		},
	}
	local function reply(stdout, status)
		local request = table.remove(requests, 1)
		assert(request, 'expected a reader request')
		request.reply({ stdout = stdout, status = status or 0, timed_out = false }, context)
		return request.argv
	end
	local function record(pane, pid, start, data)
		data.schema, data.pane, data.pid, data.procStart = 1, tostring(pane), pid, tostring(start)
		return 'R ' .. pane .. '-' .. pid .. '-' .. start .. '.json ' .. json.encode(data) .. '\n'
	end
	local function statusHasFor(paneId, text)
		for _, segment in ipairs(chrome.status({ pane = paneId }) or {}) do
			if string.find(segment.text, text, 1, true) then return true end
		end
		return false
	end
	local function statusHas(text)
		return statusHasFor(2, text)
	end
	assert(loadstring('return function(tern)\n' .. source .. '\nend'))()(host)
	callbacks.window_start(context)
	local oldParent = record(1, 10, 10, { role = 'orchestrator', repo = 'original', updatedAt = 10, sessionId = 'orch' })
	local child = record(2, 20, 20, {
		role = 'bound', repo = 'example-app', updatedAt = 20, sessionId = 'child', orchestratorPane = '1',
		orchestratorPid = 10, orchestratorSessionId = 'orch', orchestratorProcStart = '10', orchestratorAlive = true,
	})
	local staleChild = record(2, 21, 21, { role = 'solo', repo = 'old-child', updatedAt = 1, sessionId = 'older' })
	local snapshot = oldParent .. child .. staleChild .. 'P 33 33\n'
	-- The first call can already be in progress at load; drain it and the
	-- window-start refresh before observing the render callbacks.
	local argv = reply(snapshot)
	while #requests > 0 do reply(snapshot) end
	assert(argv[3] == '/state/omp-identity/panes', 'cache falls back to XDG state, not TMPDIR')
	assert(reads[1] == '/tmp/omp-orchestrators.json', 'registry ignores TMPDIR')
	assert(string.find(chrome.title({ pane = 3 }), 'registry-only', 1, true), 'real registry fallback renders')
	assert(string.find(chrome.title({ pane = 2 }), 'example-app', 1, true), 'newer owner wins for a pane')
	assert(command.available(context) and not statusHas('offline'), 'matching parent is reachable')
	callbacks.agent_state({ pane = 1, old = nil, new = 'idle' }, context)
	while #requests > 0 do reply(snapshot) end
	assert(command.available(context), 'first agent observation does not retire the agent')

	command.run(context)
	callbacks.focus({ pane = 2 }, context)
	local refresh = table.remove(requests, 2)
	assert(refresh, 'expected refresh while Focus is pending')
	refresh.reply({ stdout = snapshot, status = 0, timed_out = false }, context)
	reply('P 10 10\n')
	assert(target == 1, 'Focus survives a refresh with the same parent identity')

	target = nil
	command.run(context)
	callbacks.focus({ pane = 2 }, context)
	refresh = table.remove(requests, 2)
	local changedSession = record(1, 10, 10, { role = 'orchestrator', repo = 'original', updatedAt = 10, sessionId = 'other' })
	refresh.reply({ stdout = changedSession .. child, status = 0, timed_out = false }, context)
	reply('P 10 10\n')
	assert(target == nil, 'Focus rejects a changed parent session')
	callbacks.focus({ pane = 2 }, context)
	while #requests > 0 do reply(snapshot) end

	command.run(context)
	callbacks.focus({ pane = 2 }, context)
	refresh = table.remove(requests, 2)
	local changedChild = record(2, 20, 20, { role = 'solo', repo = 'example-app', updatedAt = 20, sessionId = 'child' })
	refresh.reply({ stdout = oldParent .. changedChild, status = 0, timed_out = false }, context)
	reply('P 10 10\n')
	assert(target == nil, 'Focus rejects a lost caller relationship')
	callbacks.focus({ pane = 2 }, context)
	while #requests > 0 do reply(snapshot) end

	callbacks.agent_finished({ pane = 1, result = 'done' }, context)
	while #requests > 0 do reply(snapshot) end
	assert(command.available(context), 'a finished turn does not retire the agent')
	callbacks.agent_finished({ pane = 1, result = 'exited' }, context)
	local replacement = record(1, 11, 11, { role = 'orchestrator', repo = 'replacement', updatedAt = 100, sessionId = 'new' })
	while #requests > 0 do reply(replacement .. snapshot) end
	assert(statusHas('offline') and not command.available(context), 'reusing a pane does not transfer parent Focus')
	callbacks.agent_state({ pane = 1, old = 'idle', new = 'closed' }, context)
	while #requests > 0 do reply(replacement .. snapshot) end
	assert(not string.find(chrome.title({ pane = 1 }) or '', 'replacement', 1, true), 'closed retires the current agent')

	-- Live WIP union, instant pane_closed drop, done/working badges, multi-claim registry, and single-flight coalescing.
	panes = { { pane = 4 }, { pane = 5 }, { pane = 6 }, { pane = 7 }, { pane = 8 } }
	agents = {
		{ pane = 4, state = 'working' },
		{ pane = 5, state = 'idle' },
		{ pane = 6, state = 'working' },
		{ pane = 7, state = 'idle' },
		{ pane = 8, state = 'idle' },
	}
	registryJson = '[{"tern_pane":8,"pid":88,"proc_start":"88","slug":"alpha","wip_limit":5},{"tern_pane":8,"pid":88,"proc_start":"88","slug":"beta","wip_limit":3}]'
	local liveOrch = record(4, 40, 40, {
		role = 'orchestrator', repo = 'alpha +1', updatedAt = 50, sessionId = 'live-orch',
		wipActive = 2, wipDone = 1, wipPanes = { '5', '7' }, wipDonePanes = { '5' }, wipLimit = 8,
	})
	local doneChild = record(5, 50, 50, {
		role = 'bound', repo = 'alpha', updatedAt = 51, sessionId = 'done-child', dispatchState = 'done',
		orchestratorPane = '4', orchestratorPid = 40, orchestratorSessionId = 'live-orch',
		orchestratorProcStart = '40', orchestratorAlive = true,
	})
	-- Pane 6 is a live bound child launched outside tracked run_dirs (absent from wipPanes)
	-- and carries a persisted 'working' dispatch mark that must yield to live agent states.
	local extraChild = record(6, 60, 60, {
		role = 'bound', repo = 'gamma', updatedAt = 52, sessionId = 'extra-child', dispatchState = 'working',
		orchestratorPane = '4', orchestratorPid = 40, orchestratorSessionId = 'live-orch',
		orchestratorProcStart = '40', orchestratorAlive = true,
	})
	local liveSnapshot = liveOrch .. doneChild .. extraChild .. 'P 88 88\n'
	-- Burst of events while one reader is in flight must coalesce to at most 1 trailing read without discarding results.
	callbacks.agent_state({ pane = 6, old = 'idle', new = 'working' }, context)
	callbacks.agent_state({ pane = 5, old = 'working', new = 'idle' }, context)
	callbacks.cwd({ pane = 4, path = '/repo' }, context)
	assert(#requests == 1, 'rapid events coalesce behind single in-flight reader')
	reply(liveSnapshot)
	-- First reply is applied immediately (not discarded), while scheduling one trailing refresh.
	assert(statusHasFor(4, '3/8 WIP (1 done)'), 'first in-flight reply updates rendered state immediately')
	assert(#requests == 1, 'coalesced events schedule exactly one trailing refresh')
	reply(liveSnapshot)
	assert(#requests == 0, 'trailing refresh completes cleanly')
	-- Union of wipPanes {5,7} and extra bound child {6} = 3/8 WIP (1 done).
	assert(statusHasFor(5, 'done'), 'bound status shows done dispatchState while idle')
	assert(not statusHasFor(6, 'working'), 'bound status hides stale working dispatch mark')
	local function rowById(cardView, id)
		for _, row in ipairs(cardView.card or {}) do
			if row.id == id then return row end
		end
		return nil
	end
	local card = chrome.widget({ pane = 4 })
	local r4, r5, r6, r8 = rowById(card, 'pane:4'), rowById(card, 'pane:5'), rowById(card, 'pane:6'), rowById(card, 'pane:8')
	assert(r4 and string.find(r4.text, '3/8 WIP (1 done)', 1, true), 'orchestrator card row shows live WIP and done count')
	assert(r5 and string.find(r5.text, 'done', 1, true) and r5.tone == 'muted', 'done idle child shows muted done badge')
	assert(r6 and string.find(r6.text, 'working', 1, true) and r6.tone == 'accent', 'working child shows accent working badge')
	assert(r8 and string.find(r8.label, 'alpha +1', 1, true), 'multi-claim registry fallback aggregates label')

	-- Persisted 'working' dispatch mark must NOT hide live waiting_input or idle transitions.
	agents[3] = { pane = 6, state = 'waiting_input' }
	callbacks.agent_state({ pane = 6, old = 'working', new = 'waiting_input' }, context)
	r6 = rowById(chrome.widget({ pane = 4 }), 'pane:6')
	assert(r6 and string.find(r6.text, 'waiting', 1, true) and r6.tone == 'warn', 'live waiting_input overrides working mark immediately')
	while #requests > 0 do reply(liveSnapshot) end

	agents[3] = { pane = 6, state = 'idle' }
	callbacks.agent_state({ pane = 6, old = 'waiting_input', new = 'idle' }, context)
	r6 = rowById(chrome.widget({ pane = 4 }), 'pane:6')
	assert(r6 and string.find(r6.text, 'idle', 1, true) and not string.find(r6.text, 'working', 1, true) and r6.tone == 'ok', 'live idle overrides working mark')
	while #requests > 0 do reply(liveSnapshot) end

	-- Done block still shows done when idle, and shows live working if a follow-up turn starts.
	agents[2] = { pane = 5, state = 'working' }
	callbacks.agent_state({ pane = 5, old = 'idle', new = 'working' }, context)
	r5 = rowById(chrome.widget({ pane = 4 }), 'pane:5')
	assert(r5 and string.find(r5.text, 'working', 1, true) and r5.tone == 'accent', 'live working overrides done mark during active follow-up')
	while #requests > 0 do reply(liveSnapshot) end
	agents[2] = { pane = 5, state = 'idle' }
	callbacks.agent_state({ pane = 5, old = 'working', new = 'idle' }, context)
	r5 = rowById(chrome.widget({ pane = 4 }), 'pane:5')
	assert(r5 and string.find(r5.text, 'done', 1, true) and r5.tone == 'muted', 'done mark returns once follow-up turn goes idle')
	while #requests > 0 do reply(liveSnapshot) end

	-- Closing pane 7 drops live WIP immediately BEFORE reader.sh responds.
	panes = { { pane = 4 }, { pane = 5 }, { pane = 6 }, { pane = 8 } }
	local beforeRefresh = refreshes
	callbacks.pane_closed({ pane = 7 }, context)
	assert(refreshes > beforeRefresh, 'closing a tracked pane triggers an immediate synchronous refresh')
	assert(statusHasFor(4, '2/8 WIP (1 done)'), 'closing a tracked pane drops live WIP before reader completes')
	while #requests > 0 do reply(liveSnapshot) end
	return 'identity behavior verified'
end
