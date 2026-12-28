-- Run in an isolated Tern window using Carly's Luau tool. Supply the plugin source
-- and Tern's actual JSON codec; inject only the host I/O and window snapshots.
return function(source, json, viewSource, readerSource)
	local env = { XDG_STATE_HOME = '/state', HOME = '/home/example', TMPDIR = '/scratch' }
	local callbacks, chrome, reads, requests, commands = {}, {}, {}, {}, {}
	local panel, panelModel, panelEvent, mounts, updates, unmounts = nil, nil, nil, 0, 0, 0
	local linkRoute, focused, target, toasted
	local movedOps, evenedTabs, clearedAlerts = {}, {}, {}
	local allowMove = true
	local agents = { { pane = 1, state = 'idle' }, { pane = 2, state = 'idle' }, { pane = 3, state = 'idle' } }
	local panes = { { pane = 1 }, { pane = 2 }, { pane = 3 } }
	local tabs = {}
	local refreshes = 0
	local registryJson = '[{"tern_pane":3,"pid":33,"proc_start":"33","slug":"registry-only","wip_limit":5}]'
	focused = 2
	local context = {
		toast = function(_, level) toasted = level end,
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
		ui = {
			mount = function(id, spec)
				assert(id == 'orchestrators' and spec.slot == 'statusbar.popover', 'mounts native statusbar panel')
				panel, panelModel, panelEvent = spec, spec.model, spec.event
				mounts = mounts + 1
			end,
			update = function(id, model)
				assert(id == 'orchestrators', 'updates orchestrator panel')
				panelModel = model
				updates = updates + 1
			end,
			unmount = function(id)
				assert(id == 'orchestrators', 'unmounts orchestrator panel')
				unmounts = unmounts + 1
				panel = nil
				return true
			end,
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
	local reader = assert(loadstring('return function(tern)\n' .. readerSource .. '\nend'))()(host)
	assert(loadstring('return function(tern, require)\n' .. source .. '\nend'))()(host, function(name)
		assert(name == './reader')
		return reader
	end)
	local command = commands['focus-orchestrator']
	local gatherCmd = commands['gather-blocks']
	local panelCmd = commands['orchestrators']
	assert(command and gatherCmd and panelCmd and linkRoute, 'registers focus, gather, panel, and link route handlers')
	local function openPanel()
		if not panel then panelCmd.run(context) end
		assert(panel and panelModel and panelEvent, 'command mounts the live panel')
		return panelModel
	end
	local function panelRow(model, id)
		for _, row in ipairs(model.panes or {}) do
			if row.id == id then return row end
		end
		for _, row in ipairs(model.decisions or {}) do
			if row.id == id then return row end
		end
		return nil
	end
	local function panelAction(id, value, event)
		(event or panelEvent)({ key = id, ev = 'action', value = value }, context)
	end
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
	local focusArgv = reply(snapshot)
	assert(focusArgv[3] == '/state/omp-identity/panes', 'Focus verifies fresh pane records')
	assert(target == 1, 'Focus survives a refresh with the same parent identity')

	target = nil
	command.run(context)
	callbacks.focus({ pane = 2 }, context)
	refresh = table.remove(requests, 2)
	local changedSession = record(1, 10, 10, { role = 'orchestrator', repo = 'original', updatedAt = 10, sessionId = 'other' })
	refresh.reply({ stdout = changedSession .. child, status = 0, timed_out = false }, context)
	reply(snapshot)
	assert(target == nil, 'Focus rejects a changed parent session during refresh')
	callbacks.focus({ pane = 2 }, context)
	while #requests > 0 do reply(snapshot) end

	command.run(context)
	callbacks.focus({ pane = 2 }, context)
	refresh = table.remove(requests, 2)
	local changedChild = record(2, 20, 20, { role = 'solo', repo = 'example-app', updatedAt = 20, sessionId = 'child' })
	refresh.reply({ stdout = oldParent .. changedChild, status = 0, timed_out = false }, context)
	reply(snapshot)
	assert(target == nil, 'Focus rejects a lost caller relationship during refresh')
	callbacks.focus({ pane = 2 }, context)
	while #requests > 0 do reply(snapshot) end

	-- Without any cache refresh, fresh JSON must reject same-process replacement and rebinding.
	command.run(context)
	reply(changedSession .. child)
	assert(target == nil, 'Focus refuses a replaced parent session without a prior refresh')
	command.run(context)
	reply(oldParent .. changedChild)
	assert(target == nil, 'Focus refuses a caller that lost its bound role without a prior refresh')
	local rebound = record(2, 20, 20, {
		role = 'bound', repo = 'example-app', updatedAt = 20, sessionId = 'child',
		orchestratorPane = '99', orchestratorPid = 990, orchestratorSessionId = 'other',
		orchestratorProcStart = '990', orchestratorAlive = true,
	})
	command.run(context)
	reply(oldParent .. rebound)
	assert(target == nil, 'Focus refuses a rebound caller without a prior refresh')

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
		return panelRow(cardView, id)
	end
	local card = openPanel()
	local r4, r5, r6, r8 = rowById(card, 'pane:4'), rowById(card, 'pane:5'), rowById(card, 'pane:6'), rowById(card, 'pane:8')
	assert(r4 and r4.capacity == '3/8' and r4.done == 1, 'orchestrator model shows live WIP and done count')
	assert(r5 and r5.status == 'Terminé' and r5.tone == 'ok' and r5.parent == 'pane:4', 'done child belongs to orchestrator')
	assert(r6 and r6.status == 'En cours' and r6.tone == 'accent', 'working child shows accent')
	assert(r8 and string.find(r8.repo, 'alpha +1', 1, true), 'multi-claim registry fallback aggregates label')

	-- Persisted 'working' dispatch mark must NOT hide live waiting_input or idle transitions.
	agents[3] = { pane = 6, state = 'waiting_input' }
	callbacks.agent_state({ pane = 6, old = 'working', new = 'waiting_input' }, context)
	r6 = rowById(panelModel, 'pane:6')
	assert(r6 and r6.status == 'En attente' and r6.tone == 'warn' and r6.attention, 'live waiting_input overrides working mark immediately')
	while #requests > 0 do reply(liveSnapshot) end

	agents[3] = { pane = 6, state = 'idle' }
	callbacks.agent_state({ pane = 6, old = 'waiting_input', new = 'idle' }, context)
	r6 = rowById(panelModel, 'pane:6')
	assert(r6 and r6.status == 'Inactif' and r6.tone == 'muted', 'live idle overrides working mark')
	while #requests > 0 do reply(liveSnapshot) end

	-- Done block still shows done when idle, and shows live working if a follow-up turn starts.
	agents[2] = { pane = 5, state = 'working' }
	callbacks.agent_state({ pane = 5, old = 'idle', new = 'working' }, context)
	r5 = rowById(panelModel, 'pane:5')
	assert(r5 and r5.status == 'En cours' and r5.tone == 'accent', 'live working overrides done mark during active follow-up')
	while #requests > 0 do reply(liveSnapshot) end
	agents[2] = { pane = 5, state = 'idle' }
	callbacks.agent_state({ pane = 5, old = 'working', new = 'idle' }, context)
	r5 = rowById(panelModel, 'pane:5')
	assert(r5 and r5.status == 'Terminé' and r5.tone == 'ok', 'done mark returns once follow-up turn goes idle')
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
	local wr4, wr6 = rowById(panelModel, 'pane:4'), rowById(panelModel, 'pane:6')
	assert(wr4 and wr4.tone == 'warn' and wr4.gather == 2 and wr4.gatherId, 'orchestrator exposes actionable Gather')
	assert(wr6 and wr6.offTab and wr6.focusId, 'off-tab child is actionable')
	assert(updates > 0, 'open panel receives live model updates')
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

	-- The actual waiting-pane hover link carries the rendered identity.
	target = nil
	local hoverPane = rowById(chrome.widget({ pane = 5 }), 'pane:4')
	assert(hoverPane and hoverPane.href and string.match(hoverPane.href, '^tern%-omp%-identity://focus/4/%x+$'), 'waiting hover link contains an identity digest')
	local routeRes = linkRoute({ url = hoverPane.href, pane = 5, mods = {} }, context)
	assert(routeRes and routeRes.handled == true, 'link route claims the rendered link')
	local routeArgv = reply(singleTabSnap)
	assert(routeArgv[3] == '/state/omp-identity/panes' and target == 4, 'hover link focuses the freshly verified session')
	target = nil
	linkRoute({ url = hoverPane.href, pane = 5, mods = {} }, context)
	local switchedOrch = record(4, 40, 40, { role = 'orchestrator', repo = 'etherOs', updatedAt = 60, sessionId = 'replacement' })
	reply(switchedOrch .. doneChild .. decisionChild .. soloRec)
	assert(target == nil, 'hover link refuses a same-process replacement not yet reflected in cache')

	-- The "Dépôts" block names a session; this window finds its pane and rechecks it before focusing.
	local sessionLink = 'tern-omp-identity://session/'
	assert(linkRoute({ url = sessionLink .. 'live-orch', mods = {} }, context).handled, 'claims a session link')
	reply(singleTabSnap)
	assert(target == 4, 'session link focuses the block of that session')
	target, toasted = nil, nil
	assert(linkRoute({ url = sessionLink .. 'gone', mods = {} }, context).handled and #requests == 0 and target == nil and toasted == 'warning',
		'an unknown session says so and focuses nothing')
	toasted = nil
	linkRoute({ url = sessionLink .. 'live-orch', mods = {} }, context)
	reply(singleTabSnap .. record(5, 51, 51, { role = 'solo', repo = 'etherOs', updatedAt = 90, sessionId = 'live-orch' }))
	assert(target == nil and toasted == 'warning', 'a session resumed in a second block since the last poll is ambiguous')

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
	panelAction('pane:4', panelRow(openPanel(), 'pane:4').gatherId)
	local wrongStart = record(6, 60, 999, {
		role = 'bound', repo = 'etherOs', updatedAt = 62, sessionId = 'extra-child',
		orchestratorPane = '4', orchestratorPid = 40, orchestratorSessionId = 'live-orch',
		orchestratorProcStart = '40', orchestratorAlive = true,
	})
	local gatherArgv = reply(decisionOrch .. doneChild .. wrongStart .. soloRec)
	assert(gatherArgv[3] == '/state/omp-identity/panes', 'Gather verifies fresh pane records')
	assert(#movedOps == 0 and #evenedTabs == 0 and target == nil, 'Gather rejects a mismatched child procStart')

	local replacedChild = record(6, 60, 60, {
		role = 'bound', repo = 'etherOs', updatedAt = 62, sessionId = 'replacement',
		orchestratorPane = '4', orchestratorPid = 40, orchestratorSessionId = 'live-orch',
		orchestratorProcStart = '40', orchestratorAlive = true,
	})
	local lostChild = record(6, 60, 60, { role = 'solo', repo = 'etherOs', updatedAt = 62, sessionId = 'extra-child' })
	local reboundChild = record(6, 60, 60, {
		role = 'bound', repo = 'etherOs', updatedAt = 62, sessionId = 'extra-child',
		orchestratorPane = '99', orchestratorPid = 990, orchestratorSessionId = 'other',
		orchestratorProcStart = '990', orchestratorAlive = true,
	})
	for _, fresh in ipairs({
		switchedOrch .. doneChild .. decisionChild .. soloRec,
		decisionOrch .. doneChild .. replacedChild .. soloRec,
		decisionOrch .. doneChild .. lostChild .. soloRec,
		decisionOrch .. doneChild .. reboundChild .. soloRec,
	}) do
		local id = if string.sub(fresh, 1, #switchedOrch) == switchedOrch then 'pane:4' else 'pane:6'
		panelAction(id, panelRow(openPanel(), id).focusId)
		reply(fresh)
		assert(target == nil, 'panel focus rejects replaced or rebound session before cache refresh')
	end
	for _, fresh in ipairs({
		switchedOrch .. doneChild .. decisionChild .. soloRec,
		decisionOrch .. doneChild .. replacedChild .. soloRec,
		decisionOrch .. doneChild .. lostChild .. soloRec,
		decisionOrch .. doneChild .. reboundChild .. soloRec,
	}) do
		panelAction('pane:4', panelRow(openPanel(), 'pane:4').gatherId)
		reply(fresh)
		assert(#movedOps == 0 and #evenedTabs == 0 and target == nil, 'panel Gather refuses replacement or lost binding without a cache refresh')
	end
	gatherCmd.run(context)
	reply(decisionOrch .. doneChild .. replacedChild .. soloRec)
	assert(#movedOps == 0 and #evenedTabs == 0 and target == nil, 'Gather command also refuses a replaced child')

	-- Gather handles refused move_to_tab without equalizing or stealing focus.
	allowMove = false
	panelAction('pane:4', panelRow(openPanel(), 'pane:4').gatherId)
	reply(singleTabSnap)
	assert(#movedOps == 0 and #evenedTabs == 0 and target == nil, 'Gather skips even/focus when move_to_tab is refused')
	allowMove = true

	-- Gather moves verified off-tab child back into orchestrator tab, equalizes splits, and focuses orchestrator.
	panelAction('pane:4', panelRow(openPanel(), 'pane:4').gatherId)
	reply(singleTabSnap)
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

	-- Exercise the native model and its event callback, including fresh identity checks.
	local nowAt = os.time() * 1000
	local function hex(c) return string.rep(c, 32) end
	local B1, B2, B3 = hex('a'), hex('b'), hex('c')
	local T20, T21, T23, T24 = hex('1'), hex('2'), hex('3'), hex('4')
	local DIR = '/state/omp-identity/panes'
	local function card(binding, reference, project, pr, extra)
		local c = { binding = binding, reference = reference, project = project, pr = pr,
			goal = 'Choose a schema', at = nowAt - 120000, delegated = false }
		for k, v in pairs(extra or {}) do c[k] = v end
		return c
	end
	local c1 = card(B1, 'D001', 'hub', 7)
	local c1b = card(B2, 'D001', 'other', 7)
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
		return openPanel()
	end
	local function action(row, name)
		for _, a in ipairs(row and row.actions or {}) do
			if string.sub(a.id, 1, #name + 1) == name .. ':' then return a.id end
		end
		return nil
	end
	local function fire(id, name)
		local row = panelRow(openPanel(), id)
		local value = id == 'history' and panelModel.history or action(row, name)
		assert(value, 'expected action ' .. name .. ' for ' .. id)
		panelAction(id, value)
	end
	local function opened(text)
		local argv = reply(text)
		if argv[3] ~= '--open' then argv = reply('') end
		return table.concat(argv, ' ', 3)
	end
	local text = node(20, 'orchestrator', { decisions = { c1, c2 }, openToken = T20, repo = 'équipe-123' })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7 }, 20)
		.. node(23, 'solo', { decisions = { c1b }, openToken = T23 })
	local model = world(text, { 20, 21, 23 }, 21)
	local a, b, c = panelRow(model, 'decision:' .. B1), panelRow(model, 'decision:' .. B2), panelRow(model, 'decision:' .. B3)
	assert(a and b and c and a.label == 'D001' and b.label == 'D001', 'bindings distinguish identical references')
	assert(a.project == 'hub' and a.pr == 7 and a.goal == 'Choose a schema' and a.age, 'decision search and detail fields retain source data')
	assert(a.group == 1 and c.group == 2 and action(a, 'view') and action(a, 'orch') and action(a, 'block'), 'operator and delegated groups expose exact holder actions')
	assert(panelRow(model, 'pane:20').repo == 'équipe-123' and panelRow(model, 'pane:21').ticket == '#7', 'Unicode project and numeric ticket remain searchable')
	assert(panelRow(model, 'pane:21').active and panelRow(model, 'pane:21').attention, 'focused holder retains decision attention')
	assert(model.history and model.pending >= 2, 'history and pending count are present')

	-- Hover has only direct operator decisions, never delegated actions or pane listings.
	local hover = chrome.widget({ pane = 21 })
	local hoverA = rowById(hover, 'decision:' .. B1)
	assert(hoverA and hoverA.label == 'D001' and string.find(hoverA.text, '#7', 1, true)
		and string.find(hoverA.text, 'Choose a schema', 1, true), 'hover contains actionable operator summary')
	assert(action(hoverA, 'view') and #hoverA.actions == 1 and not rowById(hover, 'decision:' .. B3), 'hover omits secondary and delegated actions')
	assert(callbacks.widget_action({ widget = 'orchestrators', row = hoverA.id, act = action(hoverA, 'view') }, context) == true, 'hover action accepted')
	local argv = opened(text)
	assert(argv == '--open ' .. DIR .. ' 20 200 200 ' .. T20 .. ' D001 ' .. B1, 'hover opens exact holder')
	local switched = node(20, 'orchestrator', { decisions = { c1, c2 }, openToken = T20, sessionId = 'other' })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7 }, 20)
	reply(switched)
	assert(target == nil, 'changed receiving session is not focused')

	-- The pre-read and post-open read both reject new ambiguous holders.
	table.insert(panes, { pane = 24, tab = 600 })
	table.insert(agents, { pane = 24, state = 'idle' })
	local second = node(24, 'solo', { decisions = { c1 }, openToken = T24 })
	fire('decision:' .. B1, 'view')
	reply(text .. second)
	assert(#requests == 0 and target == nil, 'new holder before opening refuses request')
	fire('decision:' .. B1, 'view')
	opened(text)
	reply(text .. second)
	assert(target == nil and #requests == 0, 'new holder after opening refuses focus')
	table.remove(panes)
	table.remove(agents)
	fire('decision:' .. B1, 'view')
	reply(text)
	reply('', 1)
	assert(#requests == 0 and target == nil, 'failed open never focuses')

	fire('decision:' .. B1, 'view')
	reply(switched)
	assert(#requests == 0 and target == nil, 'changed session before open refuses the request')
	fire('decision:' .. B1, 'view')
	opened(text)
	reply(node(20, 'orchestrator', { decisions = { c2 }, openToken = T20 }))
	assert(#requests == 0 and target == nil, 'expired card after open cannot focus')
	fire('decision:' .. B1, 'view')
	opened(text)
	reply(text)
	assert(target == 20, 'successful open focuses its verified receiving orchestrator')
	target = nil
	fire('decision:' .. B2, 'view')
	argv = opened(text)
	assert(argv == '--open ' .. DIR .. ' 23 230 230 ' .. T23 .. ' D001 ' .. B2, 'second registry opens its own holder')
	while #requests > 0 do reply(text) end
	assert(target == 23, 'second registry focuses its own receiving pane')
	target = nil

	fire('decision:' .. B1, 'orch')
	reply(switched)
	assert(target == nil, 'orchestrator action refuses a changed session')
	fire('decision:' .. B1, 'block')
	reply(node(20, 'orchestrator', { decisions = { c1, c2 }, openToken = T20 })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7, sessionId = 'other' }, 20))
	assert(target == nil, 'block action refuses changed session on the same process')
	fire('decision:' .. B1, 'orch')
	reply(node(20, 'orchestrator', { decisions = { c2 }, openToken = T20 })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7 }, 20))
	assert(target == nil, 'orchestrator action refuses a holder that relinquished the card')
	fire('decision:' .. B1, 'orch')
	reply('')
	assert(target == nil and #requests == 0, 'unreadable fresh read refuses focus')
	fire('decision:' .. B1, 'block')
	reply(node(20, 'orchestrator', { decisions = { c1 }, openToken = T20 })
		.. node(21, 'bound', { decisions = { c2 }, openToken = T21, pr = 7 }, 20))
	assert(target == nil, 'block action refuses expired decision')
	focused = 23
	fire('decision:' .. B1, 'block')
	reply(text)
	assert(target == 21, 'block action focuses exact holder')
	assert(unmounts > 0, 'successful navigation closes panel')
	target = nil
	focused = 21
	model = openPanel()
	fire('history', 'history')
	argv = opened(text)
	assert(argv == '--open ' .. DIR .. ' 21 210 210 ' .. T21 .. ' history', 'history targets focused capable session')
	while #requests > 0 do reply(text) end
	assert(target == nil, 'already focused history target is not refocused')

	-- Old callbacks remain harmless while the panel updates in place.
	model = openPanel()
	local oldEvent, oldView, oldHistory = panelEvent, action(panelRow(model, 'decision:' .. B1), 'view'), model.history
	local oldOrch, oldBlock = action(panelRow(model, 'decision:' .. B1), 'orch'), action(panelRow(model, 'decision:' .. B1), 'block')
	assert(oldView and oldOrch and oldBlock and oldHistory, 'old render contains all intended routes')
	local changed = node(20, 'orchestrator', { decisions = { c2 }, openToken = T20 })
		.. node(24, 'orchestrator', { decisions = { c1 }, openToken = T24 })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7, sessionId = 'other' }, 24)
	table.insert(panes, { pane = 24, tab = 600 })
	table.insert(agents, { pane = 24, state = 'idle' })
	local before = updates
	callbacks.focus({ pane = 21 }, context)
	while #requests > 0 do reply(changed) end
	assert(updates > before, 'reader refresh updates mounted model')
	panelAction('decision:' .. B1, oldView, oldEvent)
	panelAction('decision:' .. B1, oldOrch, oldEvent)
	panelAction('decision:' .. B1, oldBlock, oldEvent)
	panelAction('history', oldHistory, oldEvent)
	assert(#requests == 0 and target == nil, 'old decision and history events cannot target replacement holders')
	fire('decision:' .. B1, 'view')
	assert(string.find(opened(changed), ' 24 240 240 ', 1, true), 'fresh model selects new holder')
	while #requests > 0 do reply(changed) end

	-- A unique verified parent breaks an orchestrator tie; two verified parents do not.
	text = node(20, 'orchestrator', { decisions = { c1 }, openToken = T20 })
		.. node(24, 'orchestrator', { decisions = { c1 }, openToken = T24 })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7 }, 20)
	model = world(text, { 20, 24, 21 }, 21)
	a = panelRow(model, 'decision:' .. B1)
	assert(action(a, 'view') and action(a, 'orch') and action(a, 'block'), 'verified parent resolves overlapping holders')
	fire('decision:' .. B1, 'view')
	argv = opened(text)
	assert(argv == '--open ' .. DIR .. ' 20 200 200 ' .. T20 .. ' D001 ' .. B1, 'verified parent receives the request')
	while #requests > 0 do reply(text) end
	text = text .. node(26, 'bound', { decisions = { c1 }, openToken = hex('6'), pr = 7 }, 24)
	model = world(text, { 20, 24, 21, 26 }, 21)
	a = panelRow(model, 'decision:' .. B1)
	assert(a and not action(a, 'view') and not action(a, 'orch') and not action(a, 'block'), 'two verified parent claims have no routes')
	panelAction(a.id, oldView)
	panelAction(a.id, oldOrch)
	panelAction(a.id, oldBlock)
	assert(#requests == 0 and target == nil, 'ambiguous claims reject previously rendered routes')

	-- Overlapping claims are visible but have no ambiguous actions.
	text = node(20, 'orchestrator', { decisions = { c1 }, openToken = T20 })
		.. node(24, 'orchestrator', { decisions = { c1 }, openToken = T24 })
	model = world(text, { 20, 24 }, 20)
	a = panelRow(model, 'decision:' .. B1)
	assert(a and not action(a, 'view') and not action(a, 'orch') and not action(a, 'block'), 'ambiguous holders have no actions')
	assert(callbacks.widget_action({ widget = 'orchestrators', row = 'decision:' .. B1, act = 'view' }, context) == false, 'invalid hover route is refused')
	assert(callbacks.widget_action({ widget = 'other', row = 'history', act = 'history' }, context) == false, 'other widget is not handled')

	-- Hierarchy is ordered by urgency, followed by orphans and standalone sessions.
	text = node(20, 'orchestrator', { repo = 'alpha', branch = 'feat/123-équipe', subject = 'Searchable subject' })
		.. node(21, 'bound', { dispatchState = 'done' }, 20)
		.. node(22, 'bound', { dispatchState = 'blocked' }, 20)
		.. node(23, 'solo', { repo = 'solo-123', branch = 'feat/123-équipe-client' })
		.. record(24, 240, 240, { role = 'bound', repo = 'orphan', sessionId = 's24', updatedAt = 100,
			orchestratorPane = '99', orchestratorPid = 990, orchestratorProcStart = '990',
			orchestratorSessionId = 's99', orchestratorAlive = false })
	model = world(text, { 20, 21, 22, 23, 24 }, 23)
	assert(model.panes[1].id == 'pane:20' and model.panes[2].id == 'pane:22'
		and model.panes[3].id == 'pane:21' and model.panes[4].id == 'pane:24'
		and model.panes[5].id == 'pane:23', 'children are urgency sorted before orphan and solo')
	assert(model.panes[2].status == 'Bloqué' and model.panes[2].tone == 'error'
		and model.panes[4].status == 'Parent hors ligne' and model.panes[4].attention, 'blocked and offline statuses are urgent')
	assert(model.panes[5].active and model.panes[5].tone == 'muted', 'active idle solo remains neutral')
	assert(model.panes[5].subject == 'équipe client', 'numeric branch prefix is stripped without damaging Unicode')
	assert(model.panes[1].branch == 'feat/123-équipe' and model.panes[1].subject == 'Searchable subject', 'branch and subject are searchable in model')
	target = nil
	local paneFocus = model.panes[1].focusId
	panelAction('pane:20', paneFocus)
	local paneArgv = reply(text)
	assert(paneArgv[3] == '/state/omp-identity/panes' and target == 20, 'single pane action focuses the freshly verified identity')
	target = nil
	model = openPanel()
	local paneEvent = panelEvent
	local replaced = record(20, 200, 200, { role = 'orchestrator', repo = 'alpha', sessionId = 'replacement', updatedAt = 200 })
	panelAction('pane:20', paneFocus, paneEvent)
	reply(replaced)
	assert(target == nil, 'panel focus rejects same-process replacement without a prior cache refresh')
	model = openPanel()
	paneEvent = panelEvent
	callbacks.focus({ pane = 23 }, context)
	while #requests > 0 do reply(replaced .. text) end
	panelAction('pane:20', paneFocus, paneEvent)
	assert(#requests == 0 and target == nil, 'stale pane action cannot focus a replacement session')

	-- An unrelated block on the same PR cannot inherit a decision.
	text = node(20, 'orchestrator', { decisions = { c1 }, openToken = T20 })
		.. node(22, 'bound', { pr = 7, openToken = hex('5') }, 20)
	model = world(text, { 20, 22 }, 22)
	a = panelRow(model, 'decision:' .. B1)
	assert(action(a, 'orch') and not action(a, 'block'), 'PR alone never establishes a holder')

	local auto = card(hex('e'), 'D010', 'hub', 9, { delegated = true, responder = 'independent' })
	local coordinator = card(hex('f'), 'D011', 'hub', 9, { responder = 'coordinator' })
	text = node(20, 'orchestrator', { decisions = { c1, c2, auto, coordinator }, openToken = T20 })
	model = world(text, { 20 }, 20)
	assert(panelRow(model, 'decision:' .. hex('e')).group == 3 and panelRow(model, 'decision:' .. hex('e')).responder == 'indépendant', 'automatic independent decision retained in history')
	assert(panelRow(model, 'decision:' .. hex('f')).responder == 'coordinateur', 'coordinator responder translated')
	local groups = {}
	for _, d in ipairs(model.decisions) do table.insert(groups, d.group) end
	assert(table.concat(groups, ',') == '1,2,3,3', 'decision groups ordered')
	hover = chrome.widget({ pane = 20 })
	assert(not rowById(hover, 'decision:' .. hex('e')) and not rowById(hover, 'decision:' .. B3), 'hover excludes automatic and delegated history')

	-- A confirmed automatic report settles stale copies everywhere, but stays openable.
	local stale = card(hex('e'), 'D010', 'hub', 9)
	local staleIds = { '111122223333:4:9' }
	local bogus = card(hex('d'), 'D012', 'hub', 9, { responder = 'human' })
	text = node(20, 'orchestrator', { decisions = { auto, bogus }, openToken = T20 })
		.. node(21, 'bound', { decisions = { stale }, pendingDecisions = 1,
			pendingDecisionIds = staleIds, openToken = T21, pr = 9 }, 20)
	model = world(text, { 20, 21 }, 21)
	local settledAuto = panelRow(model, 'decision:' .. hex('e'))
	assert(settledAuto and settledAuto.group == 3 and #model.decisions == 1
		and not panelRow(model, 'decision:' .. hex('d')), 'automatic confirmation settles the stale copy and rejects unknown responder')
	assert(model.pending == 0 and model.unlisted == 0 and not panelRow(model, 'pane:20').attention
		and not panelRow(model, 'pane:21').attention, 'settled projection has no operator attention')
	local settled = chrome.widget({ pane = 21 })
	assert(settled.tone ~= 'warn' and not string.find(settled.text or '', '⚠', 1, true)
		and not statusHasFor(20, '⚠') and not statusHasFor(21, '⚠'), 'footer and status ignore settled duplicate')
	assert(action(settledAuto, 'view') and action(settledAuto, 'orch') and action(settledAuto, 'block'), 'automatic report remains inspectable')
	fire('decision:' .. hex('e'), 'view')
	argv = opened(text)
	assert(argv == '--open ' .. DIR .. ' 20 200 200 ' .. T20 .. ' D010 ' .. hex('e'), 'automatic report opens by exact binding')
	while #requests > 0 do reply(text) end
	assert(target == 20, 'automatic report focuses verified receiver')

	-- Receiver token controls open independently of the holder focus actions.
	text = node(20, 'orchestrator', { decisions = { c1 } })
		.. node(21, 'bound', { decisions = { c1 }, openToken = T21, pr = 7 }, 20)
	model = world(text, { 20, 21 }, 21)
	a = panelRow(model, 'decision:' .. B1)
	assert(action(a, 'view') and action(a, 'orch') and action(a, 'block'), 'capable block supplies open while both holders remain focusable')
	fire(a.id, 'view')
	argv = opened(text)
	assert(argv == '--open ' .. DIR .. ' 21 210 210 ' .. T21 .. ' D001 ' .. B1, 'open falls back to the capable block')
	while #requests > 0 do reply(text) end
	assert(target == nil, 'already focused block is not refocused')
	text = node(20, 'orchestrator', { decisions = { c1 }, openToken = 'ABC' })
		.. node(21, 'bound', { decisions = { c1 }, pr = 7 }, 20)
	model = world(text, { 20, 21 }, 21)
	a = panelRow(model, 'decision:' .. B1)
	assert(not action(a, 'view') and action(a, 'orch') and action(a, 'block') and not model.history, 'missing or malformed tokens block open and history, not focus')
	panelAction(a.id, 'view:' .. T21)
	panelAction('history', 'history:' .. T21)
	assert(#requests == 0 and target == nil, 'forged unavailable open and history actions have no effect')

	text = node(20, 'orchestrator', { unnumberedDecisions = 1, pendingDecisions = 1,
		pendingDecisionIds = { '111122223333:4:9' }, openToken = T20 })
	model = world(text, { 20 }, 20)
	assert(model.unnumbered and model.pending == 1 and model.unlisted == 1, 'unnumbered and unlisted counts are explicit')
	assert(string.find(chrome.widget({ pane = 20 }).text or '', '⚠ 1', 1, true), 'unnumbered operator proposal is counted in footer')
	text = node(20, 'orchestrator', { decisions = { c1 }, pendingDecisions = 2,
		pendingDecisionIds = { staleIds[1], '111122223333:5:9' }, openToken = T20 })
	model = world(text, { 20 }, 20)
	assert(model.pending == 2 and model.unlisted == 1 and not model.unnumbered, 'unlisted numbered proposal is not unnumbered')
	text = node(20, 'orchestrator', { decisions = { c1 }, pendingDecisions = 3,
		pendingDecisionIds = { staleIds[1], '111122223333:5:9', '111122223333:6:9' },
		unnumberedDecisions = 1, openToken = T20 })
	model = world(text, { 20 }, 20)
	assert(model.pending == 3 and model.unlisted == 2 and model.unnumbered
		and panelRow(model, 'decision:' .. B1).group == 1, 'delegated unnumbered proposal does not relabel or subtract unlisted operator decisions')

	-- A waiting operator cannot be crowded out by six blocked children.
	local crowded = node(30, 'orchestrator', { repo = 'z-waiting' })
	local crowdLive = { 30 }
	for p = 31, 36 do
		crowded ..= node(p, 'bound', { repo = 'a-blocked', dispatchState = 'blocked' }, 30)
		table.insert(crowdLive, p)
	end
	model = world(crowded, crowdLive, 30)
	agents[1].state = 'waiting_input'
	callbacks.agent_state({ pane = 30, old = 'idle', new = 'waiting_input' }, context)
	while #requests > 0 do reply(crowded) end
	hover = chrome.widget({ pane = 30 })
	local firstPane, visiblePanes = nil, 0
	for _, row in ipairs(hover.card) do
		if string.sub(row.id, 1, 5) == 'pane:' then
			firstPane = firstPane or row.id
			visiblePanes += 1
		end
	end
	assert(firstPane == 'pane:30' and visiblePanes == 6, 'waiting session precedes five visible blocked children')
	assert(rowById(hover, 'panel') and string.find(rowById(hover, 'panel').text, '+1', 1, true), 'preview reports one omitted blocked child')

	-- Render the actual view with same-repository offline workers; both names and
	-- accessible navigation details must distinguish their subjects.
	if viewSource then
		local offlineA = record(40, 400, 400, { role = 'bound', repo = 'shared-project',
			subject = 'Import orders', sessionId = 'offline-a', updatedAt = 100,
			orchestratorPane = '99', orchestratorPid = 990, orchestratorProcStart = '990',
			orchestratorSessionId = 'gone', orchestratorAlive = false })
		local offlineB = record(41, 410, 410, { role = 'bound', repo = 'shared-project',
			subject = 'Export invoices', sessionId = 'offline-b', updatedAt = 100,
			orchestratorPane = '99', orchestratorPid = 990, orchestratorProcStart = '990',
			orchestratorSessionId = 'gone', orchestratorAlive = false })
		model = world(offlineA .. offlineB, { 40, 41 }, 40)
		local texts, attributes = {}, {}
		local ui = {
			el = function() end,
			classes = function() end,
			text = function(key, value) texts[key] = value end,
			attr = function(key, name, value)
				attributes[key] = attributes[key] or {}
				attributes[key][name] = value
			end,
			bind = function() end,
			remove = function() end,
			focus = function() end,
		}
		local view = assert(loadstring(viewSource))()
		view.mount(ui, model)
		assert(texts['pane:40/name'] == 'Import orders' and texts['pane:41/name'] == 'Export invoices', 'offline worker labels show their distinct subjects')
		for _, pane in ipairs(model.panes) do
			local details = attributes[pane.id .. '/' .. pane.focusId]
			assert(details and details['aria-label']
				and string.find(details['aria-label'], pane.subject, 1, true)
				and string.find(details['aria-label'], 'shared-project', 1, true), 'offline worker navigation names subject and repository')
		end
	end

	-- The panel is not limited by the compact hover preview.
	local many = {}
	for i = 1, 40 do
		table.insert(many, card(hex(string.format('%x', i % 16)):sub(1, 30) .. string.format('%02x', i), string.format('D%03d', i), 'project-123', i))
	end
	text = node(23, 'solo', { decisions = many, openToken = T23, repo = '数字-123' })
	model = world(text, { 23 }, 23)
	hover = chrome.widget({ pane = 23 })
	assert(#model.decisions == 40 and #hover.card <= 32, 'panel retains decisions beyond hover limit')
	assert(panelRow(model, 'pane:23').repo == '数字-123' and model.history, 'Unicode numeric project and history survive overflow')
	local historyRow = rowById(hover, 'history')
	assert(historyRow and action(historyRow, 'history'), 'history remains reachable from hover')
	assert(callbacks.widget_action({ widget = 'orchestrators', row = 'history', act = action(historyRow, 'history') }, context) == true, 'hover history accepted')
	argv = opened(text)
	assert(argv == '--open ' .. DIR .. ' 23 230 230 ' .. T23 .. ' history', 'hover history opens exact capable session')
	while #requests > 0 do reply(text) end

	model = openPanel()
	local lastMounts = mounts
	panel.closed('dismissed', nil, context)
	assert(panelCmd, 'panel command remains registered')
	panel = nil
	openPanel()
	assert(mounts == lastMounts + 1, 'dismissed panel can be reopened')
	-- Same numeric pane on the local host, unrelated opaque handles on the remote.
	-- The session file (not array position) associates a handle with its record.
	local remote = { id = 4, address = 'build-box', kind = 'remote', state = 'connected', panes = { 701, 907 } }
	local current, messages = remote, {}
	context.hosts = {
		current = function() return current end,
		send = function(_, id, data)
			return { next = function(_, callback)
				table.insert(messages, { id = id, data = data, reply = callback })
			end }
		end,
	}
	local function receive(op, answer, err)
		local msg = table.remove(messages, 1)
		assert(msg and msg.id == 4 and msg.data.op == op, 'routes ' .. op .. ' to the attached host')
		msg.reply(answer, err, context)
		return msg.data
	end
	local owner, worker = '00000000-0000-7000-8000-000000000001', '00000000-0000-7000-8000-000000000002'
	local remoteText = node(20, 'orchestrator', {
		sessionId = owner, openToken = T20, decisions = { c1 }, wipPanes = { '21' }, repo = 'remote-owner',
	}) .. record(21, 210, 210, {
		role = 'bound', updatedAt = 101, sessionId = worker, openToken = T21, repo = 'remote-child',
		orchestratorPane = '20', orchestratorPid = 200, orchestratorProcStart = '200',
		orchestratorSessionId = owner, orchestratorAlive = true,
	})
	local remoteAnswer = { stdout = remoteText }
	panes = { { pane = 20, tab = 9 }, { pane = 907, tab = 10 }, { pane = 701, tab = 10 } }
	agents = {
		{ pane = 20, state = 'idle', omp_session_file = '/local/other_' .. owner .. '.jsonl' },
		{ pane = 701, state = 'idle', omp_session_file = '/sessions/d1_' .. worker .. '.jsonl' },
		{ pane = 907, state = 'idle', omp_session_file = '/sessions/d2_' .. owner .. '.jsonl' },
	}
	tabs = { { id = 10, pane = 701 } }
	focused, target = 701, nil
	local function pollRemote()
		callbacks.focus({ pane = focused }, context)
		receive('read', remoteAnswer)
	end
	pollRemote()
	model = openPanel()
	assert(#requests == 0 and model.total == 2 and not panelRow(model, 'pane:20'), 'never uses the local namesake')
	assert(panelRow(model, 'pane:701').parent == 'pane:907' and panelRow(model, 'pane:907').capacity == '1',
		'remote parent and WIP use the window handles')
	assert(statusHasFor(701, 'ORCH') and not statusHasFor(701, 'offline'), 'remote parent is reachable')
	fire('decision:' .. B1, 'view')
	receive('read', remoteAnswer)
	local openMessage = receive('open', { ok = true })
	assert(openMessage.pane == '20' and openMessage.token == 'D001' and openMessage.binding == B1
		and openMessage.openToken == T20, 'only the exact host holder receives the request')
	receive('read', remoteAnswer)
	assert(target == 907, 'focus uses the window handle after open')
	target = nil
	-- A second pane resumes the focused session after render, before the next poll.
	local history = openPanel().history
	table.insert(remote.panes, 908)
	table.insert(panes, { pane = 908, tab = 10 })
	table.insert(agents, { pane = 908, state = 'idle', omp_session_file = agents[2].omp_session_file })
	panelAction('history', history)
	assert(not messages[1] or messages[1].data.op ~= 'open', 'history must not open the cached ambiguous holder')
	if #messages > 0 then receive('read', remoteAnswer) end
	assert(#messages == 0 and #requests == 0 and target == nil, 'ambiguous history neither opens nor focuses')
	table.remove(agents)
	table.remove(panes)
	table.remove(remote.panes)
	fire('history', 'history')
	receive('read', remoteAnswer)
	openMessage = receive('open', { ok = true })
	assert(openMessage.token == 'history' and openMessage.pane == '21', 'history uses the focused remote session')
	receive('read', remoteAnswer)
	assert(target == nil, 'already focused')
	fire('decision:' .. B1, 'view')
	receive('read', { stdout = remoteText:gsub(T20, T23) })
	assert(#messages == 0, 'a stale remote open token cancels the action')
	fire('decision:' .. B1, 'view')
	current = { kind = 'local' }
	callbacks.focus({ pane = 20 }, context)
	receive('read', remoteAnswer)
	reply(node(20, 'solo', { repo = 'local-session' }))
	assert(#messages == 0 and statusHasFor(20, 'local-session') and not statusHasFor(907, 'remote-owner'),
		'a late remote callback cannot open a dossier or replace local state')
	current = remote
	table.insert(remote.panes, 908)
	table.insert(panes, { pane = 908, tab = 10 })
	table.insert(agents, { pane = 908, state = 'idle', omp_session_file = agents[3].omp_session_file })
	pollRemote()
	assert(not panelRow(openPanel(), 'decision:' .. B1) and statusHasFor(701, 'offline'),
		'an ambiguous session never claims a decision or a parent')
	table.remove(agents)
	pollRemote()
	assert(panelRow(openPanel(), 'decision:' .. B1), 'unambiguous remote holder returns')
	callbacks.focus({ pane = 701 }, context)
	receive('read', nil, 'not connected')
	assert(chrome.widget() == nil and #requests == 0, 'lost host clears cards instead of consulting local storage')

	-- "Dépôts" goes to the open block, else opens one as the first tab.
	local opens, ordered, refused = {}, {}, false
	context.layout.tab = function(_, spec)
		table.insert(opens, spec.launch.block)
		if refused then return nil, 'could not start block' end
		return 12
	end
	context.layout.order_tab = function(_, tab, position) table.insert(ordered, tab .. '@' .. position) end
	local function board()
		target, toasted = nil, nil
		openPanel()
		panelEvent({ ev = 'board', key = 'board', value = '' }, context)
		assert(panel == nil, 'the panel closes behind the board')
	end
	panes = { { pane = 1, tab = 3, kind = 'terminal' }, { pane = 2, tab = 4, kind = 'plugin', block = 'other.board' } }
	board()
	assert(opens[1] == 'omp-identity.board' and ordered[1] == '12@1' and target == nil and toasted == nil, 'opens the board as the first tab')
	table.insert(panes, { pane = 5, kind = 'plugin', block = 'omp-identity.board', parked = true })
	board()
	assert(target == 5 and #opens == 1 and #ordered == 1, 'goes to the open board, even a parked one, without opening another')
	table.remove(panes)
	refused = true
	board()
	assert(toasted == 'warning' and #ordered == 1 and target == nil, 'says when the host cannot open it')
	return 'identity behavior verified'
end
