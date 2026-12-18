-- Run in an isolated Tern window using Carly's Luau tool. Supply the plugin source
-- and Tern's actual JSON codec; inject only the host I/O and window snapshots.
return function(source, json)
	local env = { XDG_STATE_HOME = '/state', HOME = '/home/example', TMPDIR = '/scratch' }
	local callbacks, chrome, reads, requests, commands = {}, {}, {}, {}, {}
	local linkRoute, focused, target
	local movedOps, evenedTabs, clearedAlerts = {}, {}, {}
	local allowMove = true
	local agents = { { pane = 1, state = 'idle' }, { pane = 2, state = 'idle' }, { pane = 3, state = 'idle' } }
	local panes = { { pane = 1 }, { pane = 2 }, { pane = 3 } }
	local tabs = {}
	local refreshes = 0
	local registryJson = '[{"tern_pane":3,"pid":33,"proc_start":"33","slug":"registry-only","wip_limit":5}]'
	focused = 2
	local context = {
		agents = { list = function() return agents end },
		session = {
			panes = function() return panes end,
			tabs = function() return tabs end,
			focused = function() return focused end,
			clear_alert = function(_, pane)
				table.insert(clearedAlerts, pane)
				return true
			end,
		},
		layout = {
			focus = function(_, pane) target = pane end,
			move_to_tab = function(_, pane, tab, reveal)
				if not allowMove then return false, 'refused' end
				table.insert(movedOps, { pane = pane, tab = tab, focus = reveal and reveal.focus })
				for _, info in ipairs(panes) do
					if info.pane == pane then info.tab = tab end
				end
				return true
			end,
			even = function(_, tab) table.insert(evenedTabs, tab) end,
		},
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
		command = function(spec) commands[spec.id] = spec end,
		route = {
			link = function(fn) linkRoute = fn end,
		},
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
	local command = commands['focus-orchestrator']
	local gatherCmd = commands['gather-blocks']
	assert(command and gatherCmd and linkRoute, 'registers focus, gather, and link route handlers')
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

	-- Orchestrator-anchored tab_title (named & unnamed), deduplicated pendingDecisionIds,
	-- clickable href rows, cross-tab Gather (including failure paths), and quiet supervised turns.
	panes = {
		{ pane = 4, tab = 100 },
		{ pane = 5, tab = 100 },
		{ pane = 6, tab = 200 },
		{ pane = 9, tab = 300 },
		{ pane = 10, tab = 200 }, -- forked sibling in same checkout sharing proposal ID with pane 6 & pane 4
		{ pane = 11, tab = 400 }, -- second orchestrator reading the same journal
	}
	tabs = {
		{ id = 100, pane = 5, name = 'Ether · Demandes' },
		{ id = 200, pane = 6, name = '↳ Ether · Demandes' },
		{ id = 300, pane = 9, name = 'Solo Custom' },
		{ id = 400, pane = 11, name = 'Second Orch' },
	}
	agents = {
		{ pane = 4, state = 'waiting_input' },
		{ pane = 5, state = 'idle' },
		{ pane = 6, state = 'working' },
		{ pane = 9, state = 'idle' },
		{ pane = 10, state = 'idle' },
		{ pane = 11, state = 'idle' },
	}
	local sharedProposal = 'abcdef012345:9:12'
	local decisionOrch = record(4, 40, 40, {
		role = 'orchestrator', repo = 'etherOs', updatedAt = 60, sessionId = 'live-orch',
		wipActive = 3, wipDone = 1, wipPanes = { '5', '6', '10' }, wipDonePanes = { '5' }, wipLimit = 5,
		pendingDecisions = 1, pendingDecisionIds = { sharedProposal },
	})
	local decisionChild = record(6, 60, 60, {
		role = 'bound', repo = 'etherOs', updatedAt = 62, sessionId = 'extra-child',
		pendingDecisions = 1, pendingDecisionIds = { sharedProposal },
		orchestratorPane = '4', orchestratorPid = 40, orchestratorSessionId = 'live-orch',
		orchestratorProcStart = '40', orchestratorAlive = true,
	})
	local forkedChild = record(10, 100, 100, {
		role = 'bound', repo = 'etherOs', updatedAt = 62, sessionId = 'fork-child',
		pendingDecisions = 1, pendingDecisionIds = { sharedProposal },
		orchestratorPane = '4', orchestratorPid = 40, orchestratorSessionId = 'live-orch',
		orchestratorProcStart = '40', orchestratorAlive = true,
	})
	local peerOrch = record(11, 110, 110, {
		role = 'orchestrator', repo = 'etherOs', updatedAt = 64, sessionId = 'peer-orch',
		wipActive = 0, wipLimit = 5,
		pendingDecisions = 1, pendingDecisionIds = { sharedProposal },
	})
	local soloRec = record(9, 90, 90, { role = 'solo', repo = 'misc', updatedAt = 63, sessionId = 'solo-s' })
	local tabSnap = decisionOrch .. doneChild .. decisionChild .. forkedChild .. peerOrch .. soloRec
	focused = 5
	callbacks.focus({ pane = 5 }, context)
	while #requests > 0 do reply(tabSnap) end

	-- Forked children & second orchestrator sharing `sharedProposal` MUST NOT double-count (decisions=2: waiting_input + 1 distinct proposal) and omits WIP limit from tab title.
	local namedTitle = chrome.title({ id = 100, pane = 5, name = 'Ether · Demandes', panes = 2 })
	assert(namedTitle == 'Ether · Demandes · 3 (⚠2 1⚡ 1? 1✓ ⇄2)', 'named orchestrator tab shows block count + badges without limit: ' .. tostring(namedTitle))
	-- Unnamed orchestrator tab stays anchored on orchestrator even while bound child pane 5 is focused, without WIP limit.
	local unnamedTitle = chrome.title({ id = 100, pane = 5, name = nil, panes = 2 })
	assert(unnamedTitle == '★ etherOs · 3 (⚠2 1⚡ 1? 1✓ ⇄2)', 'unnamed orchestrator tab stays anchored on orchestrator without limit: ' .. tostring(unnamedTitle))
	-- Overflow bound tab deduplicates sharedProposal across panes 6 & 10 (1 distinct proposal, not 2).
	local overflowTitle = chrome.title({ id = 200, pane = 6, name = '↳ Ether · Demandes', panes = 2 })
	assert(overflowTitle == '↳ Ether · Demandes · 2 (⚠ 1⚡ 1?)', 'overflow bound tab deduplicates shared proposal: ' .. tostring(overflowTitle))
	-- Named solo tab stays completely untouched.
	assert(chrome.title({ id = 300, pane = 9, name = 'Solo Custom', panes = 1 }) == nil, 'named solo tab keeps user title verbatim')

	-- Footer widget deduplicates sharedProposal across both orchestrators and all children (total=2, NOT 3 or 5).
	local w = chrome.widget({ pane = 4 })
	assert(w and w.tone == 'warn' and string.find(w.text, '⚠ 2', 1, true) and string.find(w.text, '⇄2', 1, true), 'widget footer deduplicates across orchestrators: ' .. tostring(w and w.text))
	local wr4, wr6 = rowById(w, 'pane:4'), rowById(w, 'pane:6')
	assert(wr4 and wr4.tone == 'warn' and wr4.href == 'tern-omp-identity://focus/4' and string.find(wr4.text, '⚠ 2 decisions', 1, true), 'orchestrator row highlights deduplicated decisions and href')
	assert(wr4.actions and #wr4.actions == 2 and wr4.actions[2].id == 'gather', 'orchestrator row exposes Gather button when children are off-tab')
	assert(wr6 and wr6.href == 'tern-omp-identity://focus/6' and string.find(wr6.text, 'other tab', 1, true), 'off-tab child row flags other tab and has clickable href')
	assert(statusHasFor(4, '⚠ 2 decisions') and statusHasFor(4, '⇄2 off-tab'), 'orchestrator status segments expose decisions and off-tab count')

	-- Unnamed single-block overflow tab keeps its decision/activity badges.
	panes = {
		{ pane = 4, tab = 100 },
		{ pane = 5, tab = 100 },
		{ pane = 6, tab = 200 },
		{ pane = 9, tab = 300 },
	}
	tabs = {
		{ id = 100, pane = 5, name = 'Ether · Demandes' },
		{ id = 200, pane = 6, name = nil },
		{ id = 300, pane = 9, name = 'Solo Custom' },
	}
	agents = {
		{ pane = 4, state = 'waiting_input' },
		{ pane = 5, state = 'idle' },
		{ pane = 6, state = 'working' },
		{ pane = 9, state = 'idle' },
	}
	local singleTabSnap = decisionOrch .. doneChild .. decisionChild .. soloRec
	callbacks.focus({ pane = 5 }, context)
	while #requests > 0 do reply(singleTabSnap) end
	local singleUnnamedOverflow = chrome.title({ id = 200, pane = 6, name = nil, panes = 1 })
	assert(singleUnnamedOverflow == '↳ etherOs · 1 (⚠ 1⚡)', 'unnamed single-block overflow tab shows count + badges: ' .. tostring(singleUnnamedOverflow))

	-- Clicking a row link via tern.route.link jumps to the pane after verifying live identity.
	target = nil
	local routeRes = linkRoute({ url = 'tern-omp-identity://focus/6', pane = 4, mods = {} }, context)
	assert(routeRes and routeRes.handled == true, 'link route claims tern-omp-identity://focus/<pane>')
	reply('P 60 60\n')
	assert(target == 6, 'row link click focuses verified target pane')

	-- Supervised bound turn completion clears alerts; failed turns, solo, and orchestrator alerts stay untouched.
	clearedAlerts = {}
	callbacks.agent_finished({ pane = 6, result = 'done' }, context)
	assert(#clearedAlerts == 1 and clearedAlerts[1] == 6, 'supervised bound turn-end clears Tern alert')
	while #requests > 0 do reply(singleTabSnap) end
	clearedAlerts = {}
	callbacks.agent_finished({ pane = 6, result = 'failed' }, context)
	assert(#clearedAlerts == 0, 'failed supervised turn keeps its alert')
	while #requests > 0 do reply(singleTabSnap) end
	callbacks.agent_finished({ pane = 4, result = 'done' }, context)
	callbacks.agent_finished({ pane = 9, result = 'done' }, context)
	assert(#clearedAlerts == 0, 'orchestrator and solo turn-end keep their alerts')
	while #requests > 0 do reply(singleTabSnap) end

	-- Always check the completed turn against a fresh snapshot, not the cached marker.
	do
		local quiet = record(4, 40, 40, {
			role = 'orchestrator', sessionId = 'live-orch', quietReview = true, updatedAt = 72,
		})
		agents[1].state = 'idle'
		callbacks.agent_finished({ pane = 4, result = 'done' }, context)
		reply(quiet)
		assert(#clearedAlerts == 1 and clearedAlerts[1] == 4, 'quiet review completion clears its own alert')
		while #requests > 0 do reply(singleTabSnap) end
		callbacks.agent_finished({ pane = 4, result = 'done' }, context)
		callbacks.agent_finished({ pane = 4, result = 'failed' }, context)
		reply(quiet)
		assert(#clearedAlerts == 1, 'late completion cannot clear a new failure')
		while #requests > 0 do reply(singleTabSnap) end
		-- The idle transition may land after the verifying read, before it, or never.
		local unrelated = record(4, 40, 40, {
			role = 'orchestrator', sessionId = 'live-orch', quietReview = true, updatedAt = 73,
			pendingDecisions = 1, pendingDecisionIds = { '111122223333:4:9' },
		})
		clearedAlerts = {}
		agents[1].state = 'working'
		callbacks.agent_finished({ pane = 4, result = 'done' }, context)
		reply(unrelated)
		assert(#clearedAlerts == 0, 'still working: nothing to clear yet')
		callbacks.agent_state({ pane = 4, old = 'working', new = 'idle' }, context)
		assert(#clearedAlerts == 1 and clearedAlerts[1] == 4, 'idle after the read clears; unrelated pending PR keeps it quiet')
		while #requests > 0 do reply(singleTabSnap) end
		clearedAlerts = {}
		agents[1].state = 'working'
		callbacks.agent_finished({ pane = 4, result = 'done' }, context)
		callbacks.agent_state({ pane = 4, old = 'working', new = 'idle' }, context)
		assert(#clearedAlerts == 0, 'idle before the read waits for verification')
		agents[1].state = 'idle'
		reply(unrelated)
		assert(#clearedAlerts == 1 and clearedAlerts[1] == 4, 'read after idle clears')
		while #requests > 0 do reply(singleTabSnap) end
		for _, other in ipairs({ 'working', 'waiting_input', 'failed' }) do
			clearedAlerts = {}
			agents[1].state = 'working'
			callbacks.agent_finished({ pane = 4, result = 'done' }, context)
			callbacks.agent_state({ pane = 4, old = 'working', new = other }, context)
			reply(quiet)
			callbacks.agent_state({ pane = 4, old = other, new = 'idle' }, context)
			assert(#clearedAlerts == 0, other .. ' invalidates the pending quiet completion')
			while #requests > 0 do reply(singleTabSnap) end
		end
		clearedAlerts = {}
		agents[1].state = 'idle'
		callbacks.agent_finished({ pane = 4, result = 'done' }, context)
		reply(record(4, 40, 40, { role = 'orchestrator', sessionId = 'live-orch', updatedAt = 74 }))
		callbacks.agent_state({ pane = 4, old = 'working', new = 'idle' }, context)
		assert(#clearedAlerts == 0, 'no quiet marker keeps the alert')
		while #requests > 0 do reply(singleTabSnap) end
		agents[1].state = 'waiting_input'
	end

	-- Gather rejects a changed child process identity (no move, no even, no focus).
	assert(gatherCmd.available(context), 'gather-blocks command is available from a bound child when off-tab siblings exist')
	target = nil
	movedOps, evenedTabs = {}, {}
	assert(callbacks.widget_action({ widget = 'orchestrators', row = 'pane:4', act = 'gather' }, context) == true, 'widget Gather action accepted')
	reply('P 40 40\nP 60 999\n')
	assert(#movedOps == 0 and #evenedTabs == 0 and target == nil, 'Gather rejects a mismatched child procStart')

	-- Gather handles refused move_to_tab without equalizing or stealing focus.
	allowMove = false
	assert(callbacks.widget_action({ widget = 'orchestrators', row = 'pane:4', act = 'gather' }, context) == true)
	reply('P 40 40\nP 60 60\n')
	assert(#movedOps == 0 and #evenedTabs == 0 and target == nil, 'Gather skips even/focus when move_to_tab is refused')
	allowMove = true

	-- Gather moves verified off-tab child back into orchestrator tab, equalizes splits, and focuses orchestrator.
	assert(callbacks.widget_action({ widget = 'orchestrators', row = 'pane:4', act = 'gather' }, context) == true)
	reply('P 40 40\nP 60 60\n')
	assert(#movedOps == 1 and movedOps[1].pane == 6 and movedOps[1].tab == 100 and movedOps[1].focus == false, 'Gather moves stray child into orchestrator tab without stealing focus mid-move')
	assert(#evenedTabs == 1 and evenedTabs[1] == 100, 'Gather equalizes splits in orchestrator tab')
	assert(target == 4, 'Gather focuses orchestrator pane after moving children')
	assert(not gatherCmd.available(context), 'gather-blocks becomes unavailable once all bound children are in orchestrator tab')

	-- Solo-only and orphan-only pending decisions surface in footer warning AND beside ORCH offline status;
	-- orphan turn-end does NOT clear its alert.
	panes = { { pane = 9, tab = 300 } }
	tabs = { { id = 300, pane = 9, name = 'Solo Custom' } }
	agents = { { pane = 9, state = 'idle' } }
	local soloDecisionSnap = record(9, 90, 90, {
		role = 'solo', repo = 'misc', updatedAt = 70, sessionId = 'solo-s',
		pendingDecisions = 1, pendingDecisionIds = { '111122223333:4:9' },
	})
	callbacks.focus({ pane = 9 }, context)
	while #requests > 0 do reply(soloDecisionSnap) end
	local wSolo = chrome.widget({ pane = 9 })
	assert(wSolo and wSolo.tone == 'warn' and string.find(wSolo.text, '⚠ 1', 1, true), 'solo-only footer surfaces pending decision warning: ' .. tostring(wSolo and wSolo.text))

	panes = { { pane = 12, tab = 500 } }
	tabs = { { id = 500, pane = 12, name = 'Orphan' } }
	agents = { { pane = 12, state = 'idle' } }
	local orphanDecisionSnap = record(12, 120, 120, {
		role = 'bound', repo = 'etherOs', updatedAt = 71, sessionId = 'orphan-s',
		pendingDecisions = 1, pendingDecisionIds = { '444455556666:7:15' },
		orchestratorPane = '99', orchestratorPid = 999, orchestratorSessionId = 'gone',
		orchestratorProcStart = '99', orchestratorAlive = false,
	})
	callbacks.focus({ pane = 12 }, context)
	while #requests > 0 do reply(orphanDecisionSnap) end
	local wOrphan = chrome.widget({ pane = 12 })
	assert(wOrphan and wOrphan.tone == 'warn' and string.find(wOrphan.text, '⚠ 1', 1, true), 'orphan-only footer surfaces pending decision warning: ' .. tostring(wOrphan and wOrphan.text))
	assert(statusHasFor(12, 'ORCH offline') and statusHasFor(12, '⚠ decision'), 'orphan status displays decision alongside ORCH offline')
	clearedAlerts = {}
	callbacks.agent_finished({ pane = 12, result = 'done' }, context)
	assert(#clearedAlerts == 0, 'orphan bound turn-end does not clear alert when orchestrator is offline')
	while #requests > 0 do reply(orphanDecisionSnap) end

	-- Decision center: cards are keyed by binding, routed only to exact live holders.
	local nowAt = os.time() * 1000
	local function hex(c) return string.rep(c, 32) end
	local B1, B2, B3 = hex('a'), hex('b'), hex('c')
	local T20, T21, T23, T24, T26 = hex('1'), hex('2'), hex('3'), hex('4'), hex('6')
	local DIR = '/state/omp-identity/panes'
	local function card(binding, reference, project, pr, extra)
		local c = { binding = binding, reference = reference, project = project, pr = pr,
			goal = 'Choisir le schema', at = nowAt - 120000, delegated = false }
		for k, v in pairs(extra or {}) do c[k] = v end
		return c
	end
	local c1, c1b = card(B1, 'D001', 'hub', 7), card(B2, 'D001', 'autre', 7)
	local c2 = card(B3, 'D002', 'hub', 8, { at = nowAt - 7200000, delegated = true })
	local function node(pane, role, data, parent)
		data.role, data.sessionId, data.updatedAt = role, data.sessionId or ('s' .. pane), 100
		data.repo = data.repo or 'holder-' .. pane
		if parent then
			data.orchestratorPane, data.orchestratorPid = tostring(parent), parent * 10
			data.orchestratorProcStart, data.orchestratorSessionId = tostring(parent * 10), 's' .. parent
			data.orchestratorAlive = true
		end
		return record(pane, pane * 10, pane * 10, data)
	end
	local function world(text, live, focus)
		panes, agents = {}, {}
		for _, p in ipairs(live) do
			table.insert(panes, { pane = p, tab = 600 })
			table.insert(agents, { pane = p, state = 'idle' })
		end
		tabs = { { id = 600, pane = live[1] } }
		focused = focus
		callbacks.focus({ pane = focus }, context)
		while #requests > 0 do reply(text) end
		target = nil
		return chrome.widget({ pane = focus })
	end
	local function actionIds(row)
		local ids = {}
		for _, action in ipairs(row.actions or {}) do table.insert(ids, (string.gsub(action.id, ':%x+$', ''))) end
		return table.concat(ids, ',')
	end
	-- Buttons carry the target chosen at render time in their ids (`view:<token>`).
	local function renderedAct(row, act)
		local view = rowById(chrome.widget({ pane = focused }), row)
		for _, action in ipairs(view and view.actions or {}) do
			if string.sub(action.id, 1, #act + 1) == act .. ':' then return action.id end
		end
		return act
	end
	local function clickId(row, actId)
		return callbacks.widget_action({ widget = 'orchestrators', row = row, act = actId }, context)
	end
	local function click(row, act)
		return clickId(row, renderedAct(row, act))
	end
	local text
	-- Decision opens first re-read the panes (answered with `fresh`, default the current `text`),
	-- then queue the --open request.
	local function opened(fresh)
		local argv = reply(fresh or text)
		if argv[3] ~= '--open' then argv = reply('') end
		return table.concat(argv, ' ', 3)
	end

	-- Two registries both own D001; a holder's own repo never replaces the card's project.
	text = node(20, 'orchestrator', { decisions = { c1, c2 }, openToken = T20 })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7 }, 20)
		.. node(23, 'solo', { decisions = { c1b, { binding = 'zz', reference = 'D12', pr = 1 } }, openToken = T23 })
	local center = world(text, { 20, 21, 23 }, 21)
	assert(center.card[1].id == 'history' and actionIds(center.card[1]) == 'history', 'history row is first with a capable session')
	local labels = {}
	for _, row in ipairs(center.card) do
		if string.sub(row.id, 1, 9) == 'decision:' then table.insert(labels, row.label) end
	end
	assert(table.concat(labels, ',') == 'D001,D001,D002', 'same D number from two registries stays two cards: ' .. table.concat(labels, ','))
	local rowA, rowB, rowC = rowById(center, 'decision:' .. B1), rowById(center, 'decision:' .. B2), rowById(center, 'decision:' .. B3)
	assert(actionIds(rowA) == 'view,orch,block' and actionIds(rowB) == 'view,block' and actionIds(rowC) == 'view,orch', 'actions per exact holders')
	assert(string.find(rowB.text, 'autre', 1, true) and not string.find(rowB.text, 'holder-23', 1, true), 'project comes from the card')
	assert(string.find(rowA.text, 'il y a 2 min', 1, true) and string.find(rowC.text, 'il y a 2 h', 1, true), 'ages')
	assert(string.find(rowC.text, 'Déléguée', 1, true) and not string.find(rowA.text, 'Déléguée', 1, true) and rowC.tone == 'accent', 'delegated cards are differentiated')
	assert(click('decision:' .. B1, 'view') == true)
	local argv = opened()
	assert(argv == '--open ' .. DIR .. ' 20 200 200 ' .. T20 .. ' D001 ' .. B1, 'view goes to the capable orchestrator holder: ' .. argv)
	assert(#requests == 1, 'receiving pane is re-read before focus')
	local second = node(24, 'solo', { decisions = { c1 }, openToken = T24 })
	local switched = node(20, 'orchestrator', { decisions = { c1, c2 }, openToken = T20, sessionId = 'other' })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7 }, 20)
	reply(switched)
	assert(target == nil, 'request path: another session on the same pid/start is not focused')
	-- Before queueing: a second holder visible only in the fresh read refuses the click, no --open request.
	table.insert(panes, { pane = 24, tab = 600 })
	table.insert(agents, { pane = 24, state = 'idle' })
	assert(click('decision:' .. B1, 'view') == true)
	reply(text .. second)
	assert(#requests == 0 and target == nil, 'second holder before queueing: no request, no focus')
	-- Between request and focus: the second holder appears after --open was queued.
	assert(click('decision:' .. B1, 'view') == true)
	argv = opened()
	assert(string.find(argv, ' 20 200 200 ', 1, true), 'request queued while the fresh read still agrees')
	reply(text .. second)
	assert(target == nil and #requests == 0, 'second holder between request and focus: no focus')
	table.remove(panes)
	table.remove(agents)
	assert(click('decision:' .. B1, 'view') == true)
	reply(text)
	reply('')
	reply(node(20, 'orchestrator', { decisions = { c2 }, openToken = T20 }))
	assert(target == nil, 'request path: an expired card is not focused')
	assert(click('decision:' .. B1, 'view') == true)
	reply(text)
	reply('')
	reply(text)
	assert(target == 20, 'receiving orchestrator focused after success')
	target = nil
	assert(click('decision:' .. B1, 'view') == true)
	reply(text)
	reply('', 1)
	assert(#requests == 0 and target == nil, 'failed request focuses nothing')
	-- A pre-read that changes the session also refuses before queueing.
	assert(click('decision:' .. B1, 'view') == true)
	reply(switched)
	assert(#requests == 0 and target == nil, 'switched session before queueing: nothing')
	assert(click('decision:' .. B2, 'view') == true)
	argv = opened()
	assert(argv == '--open ' .. DIR .. ' 23 230 230 ' .. T23 .. ' D001 ' .. B2, 'second registry routes to its own holder: ' .. argv)
	while #requests > 0 do reply(text) end
	target = nil
	assert(click('history', 'history') == true)
	argv = opened()
	assert(argv == '--open ' .. DIR .. ' 21 210 210 ' .. T21 .. ' history', 'history goes to the focused capable session')
	while #requests > 0 do reply(text) end
	assert(target == nil, 'focused pane is not refocused')
	target = nil
	focused = 23
	assert(click('decision:' .. B1, 'block') == true)
	reply(text)
	assert(target == 21, 'block action focuses the exact holder')
	target = nil
	assert(click('decision:' .. B1, 'orch') == true)
	reply(text)
	assert(target == 20, 'orchestrator action focuses the holder')
	-- Fresh JSON decides: a session switch, an expired card or a new overlapping claim within the
	-- 2.5 s cache window refuses focus, and the cache is left untouched.
	target = nil
	assert(click('decision:' .. B1, 'orch') == true)
	reply(switched)
	assert(target == nil, 'orchestrator: another session on the same pid/start is refused')
	assert(click('decision:' .. B1, 'block') == true)
	reply(node(20, 'orchestrator', { decisions = { c1, c2 }, openToken = T20 })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7, sessionId = 'other' }, 20))
	assert(target == nil, 'block: another session on the same pid/start is refused')
	assert(click('decision:' .. B1, 'block') == true)
	reply(node(20, 'orchestrator', { decisions = { c1, c2 }, openToken = T20 })
		.. node(21, 'bound', { decisions = { c2 }, openToken = T21, pr = 7 }, 20))
	assert(target == nil, 'block: an expired card is refused')
	assert(click('decision:' .. B1, 'orch') == true)
	reply(node(20, 'orchestrator', { decisions = { c2 }, openToken = T20 })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7 }, 20))
	assert(target == nil, 'orchestrator: no longer holding the card (re-resolved) is refused')
	for _, p in ipairs({ 24, 26 }) do
		table.insert(panes, { pane = p, tab = 600 })
		table.insert(agents, { pane = p, state = 'idle' })
	end
	assert(click('decision:' .. B1, 'orch') == true)
	reply(text .. node(24, 'orchestrator', { decisions = { c1 }, openToken = T24 })
		.. node(26, 'bound', { decisions = { c1 }, openToken = T26, pr = 7 }, 24))
	assert(target == nil, 'a new overlapping claim with no unique parent refuses the tie')
	assert(click('decision:' .. B1, 'orch') == true)
	reply(node(20, 'orchestrator', { decisions = { c1 }, openToken = T20 })
		.. node(24, 'orchestrator', { decisions = { c1 }, openToken = T24 })
		.. node(21, 'bound', { openToken = T21, pr = 7 }, 20))
	assert(target == nil, 'two holders and no holding child voting refuse the tie')
	panes[#panes], panes[#panes - 1], agents[#agents], agents[#agents - 1] = nil, nil, nil, nil
	assert(click('decision:' .. B1, 'orch') == true)
	reply('')
	assert(target == nil and #requests == 0, 'an unreadable fresh read refuses focus')
	assert(rowById(chrome.widget({ pane = 21 }), 'decision:' .. B1) ~= nil and actionIds(rowById(chrome.widget({ pane = 21 }), 'decision:' .. B1)) == 'view,orch,block', 'cached state is not mutated by fresh reads')
	assert(click('decision:' .. B3, 'block') == false and #requests == 0, 'no block holder for D002')
	assert(click('decision:' .. hex('d'), 'view') == false and click('decision:D001', 'view') == false
		and click('decision:' .. B1, 'bogus') == false and click('decision:' .. string.upper(B1), 'view') == false and #requests == 0,
		'unknown, legacy, uppercase and bogus routes are refused')

	-- A closed holder A and an unrelated block B on the same PR: no PR inference.
	text = node(20, 'orchestrator', { decisions = { c1 }, openToken = T20 })
		.. node(22, 'bound', { pr = 7, openToken = hex('5') }, 20)
	center = world(text, { 20, 22 }, 22)
	rowA = rowById(center, 'decision:' .. B1)
	assert(actionIds(rowA) == 'view,orch', 'unrelated same-PR block gets no action: ' .. actionIds(rowA))
	assert(click('decision:' .. B1, 'block') == false, 'no block routing through the PR number')
	assert(click('decision:' .. B1, 'view') == true)
	assert(string.find(opened(), ' 20 200 200 ', 1, true), 'only the holder receives')
	while #requests > 0 do reply(text) end

	-- Overlapping orchestrators: prefer the unique verified parent; otherwise hide.
	text = node(20, 'orchestrator', { decisions = { c1 }, openToken = T20 })
		.. node(24, 'orchestrator', { decisions = { c1 }, openToken = T24 })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7 }, 20)
	center = world(text, { 20, 24, 21 }, 21)
	assert(actionIds(rowById(center, 'decision:' .. B1)) == 'view,orch,block', 'verified parent breaks the tie')
	assert(click('decision:' .. B1, 'view') == true)
	assert(string.find(opened(), ' 20 200 200 ', 1, true), 'verified parent receives')
	while #requests > 0 do reply(text) end
	text = text .. node(26, 'bound', { decisions = { c1 }, openToken = T26, pr = 7 }, 24)
	center = world(text, { 20, 24, 21, 26 }, 21)
	assert(rowById(center, 'decision:' .. B1).actions == nil, 'overlapping claims show no ambiguous actions')
	assert(click('decision:' .. B1, 'view') == false and click('decision:' .. B1, 'orch') == false
		and click('decision:' .. B1, 'block') == false and #requests == 0, 'ambiguous claims never route')
	text = node(20, 'orchestrator', { decisions = { c1 }, openToken = T20 })
		.. node(24, 'orchestrator', { decisions = { c1 }, openToken = T24 })
	center = world(text, { 20, 24 }, 20)
	assert(rowById(center, 'decision:' .. B1).actions == nil and click('decision:' .. B1, 'view') == false, 'two orchestrators without a parent tie stay hidden')

	-- Stale render: the cache changes (preferred parent relinquishes, another verified live holder
	-- of the same card appears) between render and click; every old button is refused.
	text = node(20, 'orchestrator', { decisions = { c1 }, openToken = T20 })
		.. node(24, 'orchestrator', { decisions = { c1 }, openToken = T24 })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7 }, 20)
	center = world(text, { 20, 24, 21 }, 21)
	local old = {}
	for _, act in ipairs({ 'view', 'orch', 'block' }) do old[act] = renderedAct('decision:' .. B1, act) end
	old.history = renderedAct('history', 'history')
	assert(old.view ~= 'view' and old.orch ~= 'orch' and old.block ~= 'block' and old.history ~= 'history', 'rendered ids carry the target')
	local relinquished = node(20, 'orchestrator', { decisions = { c2 }, openToken = T20 })
		.. node(24, 'orchestrator', { decisions = { c1 }, openToken = T24 })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7 }, 24)
	callbacks.focus({ pane = 21 }, context)
	while #requests > 0 do reply(relinquished) end
	for _, act in ipairs({ 'view', 'orch', 'block' }) do
		assert(clickId('decision:' .. B1, old[act]) == false, 'stale ' .. act .. ' is refused after the holder changed')
	end
	assert(#requests == 0 and target == nil, 'refused stale actions start nothing')
	local fresh = renderedAct('decision:' .. B1, 'view')
	assert(fresh ~= old.view and clickId('decision:' .. B1, fresh) == true, 'a re-rendered button targets the new holder')
	assert(string.find(opened(relinquished), ' 24 240 240 ', 1, true), 'new render routes to the new orchestrator')
	while #requests > 0 do reply(relinquished) end
	-- Same card, same holders, but the requester session behind Historique changed.
	local sessionSwitch = node(20, 'orchestrator', { decisions = { c2 }, openToken = T20 })
		.. node(24, 'orchestrator', { decisions = { c1 }, openToken = T24 })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7, sessionId = 'other' }, 24)
	callbacks.focus({ pane = 21 }, context)
	while #requests > 0 do reply(sessionSwitch) end
	assert(clickId('history', old.history) == false and #requests == 0, 'stale Historique is refused')
	local histNow = renderedAct('history', 'history')
	assert(clickId('history', histNow) == true and string.find(opened(), ' 21 210 210 ', 1, true), 'fresh Historique accepted')
	while #requests > 0 do reply(sessionSwitch) end

	-- Unnumbered proposals: informational, not counted, never "none pending".
	text = node(20, 'orchestrator', { unnumberedDecisions = 2, openToken = T20 })
		.. node(21, 'bound', { unnumberedDecisions = 1 }, 20)
	center = world(text, { 20, 21 }, 20)
	assert(center.card[1].text == 'Numérotation en attente · /review-loop inbox', 'unnumbered info: ' .. center.card[1].text)
	text = node(20, 'orchestrator', { unnumberedDecisions = 1, decisions = { c1 }, openToken = T20 })
	center = world(text, { 20 }, 20)
	assert(string.find(center.card[1].text, '1 à trancher · numérotation en attente', 1, true), 'unnumbered next to numbered: ' .. center.card[1].text)
	text = node(20, 'orchestrator', { openToken = T20 })
	center = world(text, { 20 }, 20)
	assert(center.card[1].text == 'Aucune décision à trancher', 'nothing pending')

	-- Autonomous cards: closed, read-only, never attention; history stays reachable.
	local auto1 = card(hex('e'), 'D010', 'hub', 9, { delegated = true, responder = 'independent' })
	local auto2 = card(hex('f'), 'D011', 'hub', 9, { responder = 'coordinator' })
	text = node(20, 'orchestrator', { decisions = { auto1, auto2 }, openToken = T20 })
		.. node(21, 'bound', { decisions = { auto1 }, openToken = T21, pr = 9 }, 20)
	center = world(text, { 20, 21 }, 21)
	assert(center.card[1].text == 'Aucune à trancher · 2 automatiques' and center.card[1].tone == 'muted', 'autos only: ' .. center.card[1].text)
	assert(actionIds(center.card[1]) == 'history', 'history stays with nothing pending')
	assert(center.card[2].label == 'D011' and string.find(center.card[2].text, 'Auto · coordinateur', 1, true), 'most recent first, coordinator named')
	assert(string.find(rowById(center, 'decision:' .. hex('e')).text, 'Auto · indépendant', 1, true) and rowById(center, 'decision:' .. hex('e')).tone == 'muted')
	assert(actionIds(rowById(center, 'decision:' .. hex('e'))) == 'view,orch,block', 'closed card opens like any other')
	assert(click('decision:' .. hex('e'), 'view') == true)
	argv = opened()
	assert(argv == '--open ' .. DIR .. ' 20 200 200 ' .. T20 .. ' D010 ' .. hex('e'), 'closed card opens on its orchestrator by D### and binding: ' .. argv)
	while #requests > 0 do reply(text) end
	assert(string.find(chrome.widget({ pane = 21 }).text or '', '⚠', 1, true) == nil, 'autos alone raise no attention')
	-- Mixed: groups ordered, a closed report settles a stale pending copy, unknown responders are ignored.
	local stale = card(hex('e'), 'D010', 'hub', 9)
	local bogus = card(hex('d'), 'D012', 'hub', 9, { responder = 'human' })
	text = node(20, 'orchestrator', { decisions = { c1, c2, auto1, bogus }, openToken = T20 })
		.. node(21, 'bound', { decisions = { stale }, openToken = T21, pr = 9 }, 20)
	center = world(text, { 20, 21 }, 21)
	assert(center.card[1].text == '1 à trancher · 1 déléguée en cours · 1 automatique' and center.card[1].tone == 'warn', 'mixed summary: ' .. center.card[1].text)
	local order = {}
	for _, row in ipairs(center.card) do
		if string.sub(row.id, 1, 9) == 'decision:' then table.insert(order, row.label) end
	end
	assert(table.concat(order, ',') == 'D001,D002,D010', 'groups ordered, bogus responder dropped: ' .. table.concat(order, ','))

	-- A confirmed card removes its stale pending id from every count, not only from the center.
	local staleIds = { '111122223333:4:9' }
	text = node(20, 'orchestrator', { decisions = { auto1 }, openToken = T20 })
		.. node(21, 'bound', { decisions = { stale }, pendingDecisions = 1, pendingDecisionIds = staleIds, openToken = T21, pr = 9 }, 20)
	center = world(text, { 20, 21 }, 21)
	assert(center.card[1].text == 'Aucune à trancher · 1 automatique' and center.card[1].tone == 'muted', 'stale copy settled: ' .. center.card[1].text)
	local settled = chrome.widget({ pane = 21 })
	assert(settled.tone ~= 'warn' and not string.find(settled.text or '', '⚠', 1, true), 'footer ignores the settled stale id: ' .. tostring(settled.text))
	assert(not statusHasFor(21, '⚠') and not statusHasFor(20, '⚠'), 'status segments ignore the settled stale id')
	-- Before numbering the proposal is counted like the badge, never "Aucune à trancher".
	text = node(20, 'orchestrator', { pendingDecisions = 1, pendingDecisionIds = staleIds, unnumberedDecisions = 1, openToken = T20 })
	center = world(text, { 20 }, 20)
	assert(center.card[1].text == '1 à trancher (dont 1 non listée) · numérotation en attente' and center.card[1].tone == 'warn', 'unnumbered counted: ' .. center.card[1].text)
	assert(string.find(chrome.widget({ pane = 20 }).text or '', '⚠ 1', 1, true), 'badge agrees with the summary')
	text = node(20, 'orchestrator', { decisions = { c1 }, pendingDecisions = 2, pendingDecisionIds = { staleIds[1], '111122223333:5:9' }, openToken = T20 })
	center = world(text, { 20 }, 20)
	assert(center.card[1].text == '2 à trancher (dont 1 non listée)', 'numbered beyond the list is not unnumbered: ' .. center.card[1].text)

	-- A delegated unnumbered proposal (unnumberedDecisions) never relabels operator cards beyond the list.
	text = node(20, 'orchestrator', { decisions = { c1 }, pendingDecisions = 3,
		pendingDecisionIds = { staleIds[1], '111122223333:5:9', '111122223333:6:9' }, unnumberedDecisions = 1, openToken = T20 })
	center = world(text, { 20 }, 20)
	assert(center.card[1].text == '3 à trancher (dont 2 non listées) · numérotation en attente', 'a delegated unnumbered proposal never relabels operator cards: ' .. center.card[1].text)

	-- Receiver without a usable token falls back to a capable block; no token means no opening.
	text = node(20, 'orchestrator', { decisions = { c1 } })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7 }, 20)
	center = world(text, { 20, 21 }, 21)
	assert(actionIds(rowById(center, 'decision:' .. B1)) == 'view,orch,block', 'disabled orchestrator keeps focus actions')
	assert(click('decision:' .. B1, 'view') == true)
	argv = opened()
	assert(argv == '--open ' .. DIR .. ' 21 210 210 ' .. T21 .. ' D001 ' .. B1, 'capable block receives: ' .. argv)
	while #requests > 0 do reply(text) end
	assert(target == nil, 'focused block needs no focus')
	text = node(20, 'orchestrator', { decisions = { c1 }, openToken = 'ABC' })
		.. node(21, 'bound', { decisions = { c1 }, pr = 7 }, 20)
	center = world(text, { 20, 21 }, 21)
	assert(actionIds(rowById(center, 'decision:' .. B1)) == 'orch,block', 'malformed or missing tokens disable opening')
	assert(actionIds(center.card[1]) == '' and click('history', 'history') == false and #requests == 0, 'history needs a capable session')

	-- Many decisions keep the card within limits and the history reachable.
	local many = {}
	for i = 1, 20 do table.insert(many, card(hex(string.format('%x', i % 16)):sub(1, 30) .. string.format('%02x', i), string.format('D%03d', i), 'hub', i)) end
	text = node(23, 'solo', { decisions = many, openToken = T23 })
	center = world(text, { 23 }, 23)
	assert(#center.card <= 32 and center.card[1].id == 'history' and rowById(center, 'history-more') ~= nil, 'overflow row replaces hidden decisions')
	assert(click('history-more', 'history') == true)
	argv = opened()
	assert(argv == '--open ' .. DIR .. ' 23 230 230 ' .. T23 .. ' history', 'overflow history request')

	return 'identity behavior verified'
end
