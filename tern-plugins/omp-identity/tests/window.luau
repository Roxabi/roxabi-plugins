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

	-- Decision center: duplicates collapse, actions route to freshly resolved panes.
	local nowAt = os.time() * 1000
	panes = { { pane = 20, tab = 600 }, { pane = 21, tab = 600 }, { pane = 23, tab = 601 } }
	tabs = { { id = 600, pane = 20 }, { id = 601, pane = 23 } }
	agents = { { pane = 20, state = 'idle' }, { pane = 21, state = 'idle' }, { pane = 23, state = 'idle' } }
	local d1 = { reference = 'D001', pr = 7, goal = 'Choisir le schema', at = nowAt - 120000 }
	local d2 = { reference = 'D002', pr = 8, goal = 'Valider la release', at = nowAt - 7200000 }
	local function decisionSnap(list2, list1)
		return record(20, 200, 200, {
			role = 'orchestrator', repo = 'hub', updatedAt = 100, sessionId = 'o20', decisions = list2,
		}) .. record(21, 210, 210, {
			role = 'bound', repo = 'hub', pr = 7, updatedAt = 100, sessionId = 's21', orchestratorPane = '20',
			orchestratorPid = 200, orchestratorProcStart = '200', orchestratorSessionId = 'o20',
			orchestratorAlive = true, decisions = list1,
		}) .. record(23, 230, 230, {
			role = 'solo', repo = 'hub-clone', updatedAt = 100, sessionId = 's23', decisions = { d1, { reference = 'D12', pr = 1, goal = 'bad' } },
		})
	end
	local decisionSnapshot = decisionSnap({ d1, d2 }, { d1 })
	focused = 21
	callbacks.focus({ pane = 21 }, context)
	while #requests > 0 do reply(decisionSnapshot) end
	local function actionIds(row)
		local ids = {}
		for _, action in ipairs(row.actions or {}) do table.insert(ids, action.id) end
		return table.concat(ids, ',')
	end
	local center = chrome.widget({ pane = 21 })
	assert(center.card[1].id == 'history' and actionIds(center.card[1]) == 'history', 'history row is first')
	local seen = 0
	for _, row in ipairs(center.card) do
		if row.id == 'decision:D001' then seen += 1 end
	end
	assert(seen == 1 and rowById(center, 'decision:D012') == nil, 'duplicate references collapse, malformed refs ignored')
	local row1, row2 = rowById(center, 'decision:D001'), rowById(center, 'decision:D002')
	assert(actionIds(row1) == 'view,orch,block' and actionIds(row2) == 'view,orch', 'actions only where a target exists')
	assert(string.find(row1.text, 'hub', 1, true) and string.find(row1.text, 'PR #7', 1, true)
		and string.find(row1.text, 'Choisir', 1, true) and string.find(row1.text, 'il y a 2 min', 1, true), 'row shows project, PR, subject, age: ' .. row1.text)
	assert(string.find(row2.text, 'il y a 2 h', 1, true), 'age in hours')
	local function click(row, act)
		return callbacks.widget_action({ widget = 'orchestrators', row = row, act = act }, context)
	end
	assert(click('decision:D001', 'view') == true and #requests == 1)
	local openArgv = reply('')
	assert(table.concat(openArgv, ' ', 3) == '--open /state/omp-identity/panes 20 200 200 D001', 'view targets the orchestrator: ' .. table.concat(openArgv, ' '))
	target = nil
	assert(#requests == 1, 'a successful view verifies the receiving pane before focusing it')
	reply('P 200 999\n')
	assert(target == nil, 'receiving pane with a changed identity is not focused')
	assert(click('decision:D001', 'view') == true)
	reply('')
	reply('P 200 200\n')
	assert(target == 20, 'receiving orchestrator is focused after a successful request')
	assert(click('history', 'history') == true)
	openArgv = reply('')
	assert(table.concat(openArgv, ' ', 3) == '--open /state/omp-identity/panes 21 210 210 history', 'history targets the focused pane')
	assert(#requests == 0, 'an already focused receiving pane is not refocused')
	target = nil
	assert(click('decision:D001', 'block') == true)
	reply('P 210 210\n')
	assert(target == 21, 'block action focuses the verified owning block')
	target = nil
	assert(click('decision:D001', 'orch') == true)
	reply('P 200 999\n')
	assert(target == nil, 'orchestrator focus is dropped when its identity changed')
	assert(click('decision:D001', 'orch') == true)
	reply('P 200 200\n')
	assert(target == 20, 'orchestrator action focuses the verified orchestrator')
	assert(click('decision:D002', 'block') == false and #requests == 0, 'no block for D002')
	assert(click('decision:D9999', 'view') == false and click('decision:D001', 'bogus') == false and #requests == 0, 'unknown routes are refused')
	assert(click('decision:D001;rm', 'view') == false and #requests == 0, 'malformed rows never reach the shell')

	-- A block-only holder falls back to the block; vanished decisions are stale.
	local blockOnly = decisionSnap(nil, { d1 })
	callbacks.focus({ pane = 21 }, context)
	while #requests > 0 do reply(blockOnly) end
	assert(click('decision:D001', 'view') == true)
	openArgv = reply('')
	assert(table.concat(openArgv, ' ', 3) == '--open /state/omp-identity/panes 20 200 200 D001', 'a reachable parent is preferred')
	while #requests > 0 do reply('') end
	target = nil
	assert(click('decision:D001', 'view') == true)
	reply('', 1)
	assert(#requests == 0 and target == nil, 'a failed request focuses nothing')
	assert(click('decision:D001', 'view') == true)
	reply('')
	reply('P 200 200\n')
	panes = { { pane = 21, tab = 600 }, { pane = 23, tab = 601 } }
	agents = { { pane = 21, state = 'idle' }, { pane = 23, state = 'idle' } }
	callbacks.pane_closed({ pane = 20 }, context)
	while #requests > 0 do reply(blockOnly) end
	assert(rowById(chrome.widget({ pane = 21 }), 'decision:D001') ~= nil and actionIds(rowById(chrome.widget({ pane = 21 }), 'decision:D001')) == 'view,block', 'orphan block keeps only block actions')
	assert(click('decision:D001', 'view') == true)
	openArgv = reply('')
	assert(table.concat(openArgv, ' ', 3) == '--open /state/omp-identity/panes 21 210 210 D001', 'view falls back to the owning block')
	assert(#requests == 0, 'focused owning block needs no focus')
	local noDecisions = decisionSnap(nil, nil):gsub('"decisions":%b[]', '"x":1')
	callbacks.focus({ pane = 21 }, context)
	while #requests > 0 do reply(noDecisions) end
	assert(click('decision:D001', 'view') == false and #requests == 0, 'stale decision routes nowhere')
	center = chrome.widget({ pane = 21 })
	assert(center.card[1].id == 'history' and rowById(center, 'decision:D001') == nil, 'history stays with nothing pending')
	assert(click('history', 'history') == true)
	reply('')

	-- Many decisions keep the card within limits and the history reachable.
	local many = {}
	for i = 1, 20 do table.insert(many, { reference = string.format('D%03d', i), pr = i, goal = 'g', at = nowAt }) end
	local manySnap = record(23, 230, 230, { role = 'solo', repo = 'hub-clone', updatedAt = 101, sessionId = 's23', decisions = many })
	callbacks.focus({ pane = 21 }, context)
	while #requests > 0 do reply(manySnap) end
	center = chrome.widget({ pane = 21 })
	assert(#center.card <= 32 and center.card[1].id == 'history' and rowById(center, 'history-more') ~= nil, 'overflow row replaces hidden decisions')
	assert(click('history-more', 'history') == true)
	reply('')

	return 'identity behavior verified'
end
