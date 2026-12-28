-- Run like tests/window.luau. Loads the rules, the reader and the board's host half with Tern's actual
-- JSON codec, answering its processes by hand. Fictional repositories only.
return function(readerSource, rulesSource, hostSource, uiSource, json)
	local function load(source)
		return assert(loadstring('return function(tern, require)\n' .. source .. '\nend'))()
	end
	local rules = load(rulesSource)(nil, nil)

	---------------------------------------------------------------- rules
	for url, slug in pairs({
		['git@github.com:acme/app.git\n'] = 'acme/app',
		['git@github.com-work:acme/app.js'] = 'acme/app.js',
		['https://github.com/acme/app/'] = 'acme/app',
		['ssh://git@github.com/acme/app.git'] = 'acme/app',
	}) do
		assert(rules.slugOf(url) == slug, 'reads the repository of ' .. url)
	end
	assert(rules.slugOf('git@git.example.org:acme/app.git') == nil, 'ignores other forges')

	local function links(keys)
		local nodes = {}
		for _, key in ipairs(keys or {}) do
			local closed = string.sub(key, 1, 1) == '-'
			local repo, n = rules.splitKey(if closed then string.sub(key, 2) else key)
			table.insert(nodes, { number = n, state = if closed then 'CLOSED' else 'OPEN', repository = { nameWithOwner = repo } })
		end
		return { nodes = nodes }
	end
	local function node(n, o)
		o = o or {}
		local labels = {}
		for _, name in ipairs(o.labels or {}) do table.insert(labels, { name = name }) end
		local children = links(o.children)
		local parent = nil
		if o.parent then
			local repo, number = rules.splitKey(o.parent)
			parent = { number = number, title = 'Parent', state = o.parentState or 'OPEN', repository = { nameWithOwner = repo } }
		end
		return {
			number = n, title = o.title or 'Issue ' .. n, state = o.state or 'OPEN', issueType = json.null,
			labels = { nodes = labels }, parent = parent or json.null,
			subIssuesSummary = { total = #children.nodes, completed = o.done or 0 },
			subIssues = children, blockedBy = links(o.blocked),
		}
	end
	local function pullNode(n, head, closes, draft)
		return { number = n, title = 'Pull ' .. n, isDraft = draft == true, headRefName = head, closingIssuesReferences = links(closes) }
	end
	local function snapshot(name, nodes, pulls)
		local issues, list = {}, {}
		for _, value in ipairs(nodes) do issues[value.number] = rules.issueFacts(name, value) end
		for _, value in ipairs(pulls or {}) do table.insert(list, rules.pullFacts(value)) end
		return { name = name, open = #nodes, issues = issues, pulls = list }
	end
	local function world(o)
		return { sessions = o.sessions or {}, orchestrators = o.orchestrators or {}, slugs = o.slugs or { 'acme/app' },
			snapshots = o.snapshots, extra = o.extra or {} }
	end
	local function rows(result, slug)
		local found = {}
		for _, group in ipairs(result.details[slug or 'acme/app']) do
			for _, item in ipairs(group.issues) do found[item.id] = item end
		end
		return found
	end
	local function groupsOf(result, slug)
		local found = {}
		for i, group in ipairs(result.details[slug or 'acme/app']) do found[group.id] = group; group.at = i end
		return found
	end
	local function session(o)
		return { id = o.id or 's1', slug = o.slug or 'acme/app', role = o.role or 'bound', branch = o.branch, subject = o.subject, issue = o.issue, pr = o.pr }
	end

	-- Order: an epic ends with its last open sub-issue; closed blockers do not count; loops are named.
	local app = snapshot('acme/app', {
		node(1, { labels = { 'epic' }, children = { 'acme/app#2', 'acme/app#3', '-acme/app#90' }, done = 1 }),
		node(2, { parent = 'acme/app#1', labels = { 'size:M', 'P1-high' } }),
		node(3, { parent = 'acme/app#1', blocked = { 'acme/app#2', '-acme/app#91' } }),
		node(4, { blocked = { 'acme/app#1' } }),
		node(5, { labels = { 'size:XL' } }),
		node(6, { blocked = { 'acme/app#7' } }), node(7, { blocked = { 'acme/app#6' } }), node(8, { blocked = { 'acme/app#7' } }),
		node(9, { parent = 'acme/lib#50' }),
		node(10, { parent = 'acme/app#92', parentState = 'CLOSED' }),
		node(11, { blocked = { 'acme/lib#60' } }),
	})
	local spaced = rules.issueFacts('acme/app', node(1, { labels = { 'type: epic', 'size: L', 'priority: high' } }))
	assert(spaced.epic and spaced.size == 'L' and spaced.priority == 'P1', 'reads both ways repositories write labels')
	local result = rules.build(world({ snapshots = { ['acme/app'] = app } }), { 'acme/app' })
	local row = rows(result)
	assert(row['acme/app#2'].step == 1 and row['acme/app#2'].kind == 'ready' and row['acme/app#2'].priority == 'P1'
		and row['acme/app#2'].size == 'M', 'an unblocked issue can start')
	assert(row['acme/app#3'].step == 2 and row['acme/app#3'].kind == 'wait' and #row['acme/app#3'].waits == 1
		and row['acme/app#3'].waits[1] == '#2', 'names only the open blocker')
	assert(row['acme/app#4'].step == 3, 'waiting for an epic is waiting for its last sub-issue')
	assert(row['acme/app#5'].kind == 'split', 'an XL issue is never ready')
	for _, n in ipairs({ 6, 7, 8 }) do assert(row['acme/app#' .. n].kind == 'loop', 'a dependency loop is named, not ordered') end
	assert(row['acme/app#11'].step == 2 and row['acme/app#11'].waits[1] == 'lib#60', 'an unread foreign blocker still blocks')
	assert(result.needed['acme/lib#60'] and not result.needed['acme/app#2'], 'asks only for issues of other repositories')
	local group = groupsOf(result)
	assert(group['acme/app#1'].done == 1 and group['acme/app#1'].total == 3, 'shows the progress of an epic')
	assert(group['acme/lib#50'].ref == 'lib#50' and group['acme/app#92'].closed, 'keeps sub-issues of a foreign or closed epic under it')
	assert(#group.unsplit.issues == 1 and #group.alone.issues == 5, 'separates epics to split from single issues')
	local listed = 0
	for _ in pairs(row) do listed += 1 end
	assert(listed == 10 and result.repos[1].ready == 3, 'every open issue is listed once and counted')

	-- A foreign chain resolves through `extra`; its closed end frees the issue.
	local function lib(n, o) return rules.issueFacts('acme/lib', node(n, o)) end
	result = rules.build(world({ snapshots = { ['acme/app'] = app },
		extra = { ['acme/lib#60'] = lib(60, { blocked = { 'acme/lib#61' } }) } }), { 'acme/app' })
	assert(rows(result)['acme/app#11'].step == 3 and result.needed['acme/lib#61'], 'follows foreign blockers')
	result = rules.build(world({ snapshots = { ['acme/app'] = app },
		extra = { ['acme/lib#60'] = lib(60, { state = 'CLOSED' }) } }), { 'acme/app' })
	assert(rows(result)['acme/app#11'].kind == 'ready', 'a foreign blocker closed since then no longer blocks')
	result = rules.build(world({ snapshots = { ['acme/app'] = app }, extra = { ['acme/lib#60'] = false } }), { 'acme/app' })
	assert(rows(result)['acme/app#11'].kind == 'wait', 'an unreadable blocker is not assumed done')

	-- A blocker opened after its repository was read is missing from that snapshot, not closed.
	local older = { ['acme/app'] = app, ['acme/lib'] = snapshot('acme/lib', { node(50) }) }
	result = rules.build(world({ slugs = { 'acme/app', 'acme/lib' }, snapshots = older }), { 'acme/app' })
	assert(rows(result)['acme/app#11'].kind == 'wait' and result.needed['acme/lib#60'], 'reads a blocker the other snapshot lacks')
	result = rules.build(world({ slugs = { 'acme/app', 'acme/lib' }, snapshots = older,
		extra = { ['acme/lib#60'] = lib(60, { state = 'CLOSED' }) } }), { 'acme/app' })
	assert(rows(result)['acme/app#11'].kind == 'ready', 'and frees the issue once it is read as closed')

	-- An epic of epics lists them, and an epic with nothing open left stays visible.
	result = rules.build(world({ snapshots = { ['acme/app'] = snapshot('acme/app', {
		node(1, { children = { 'acme/app#2' } }), node(2, { parent = 'acme/app#1', children = { '-acme/app#3' }, done = 1 }),
	}) } }), { 'acme/app' })
	assert(rows(result)['acme/app#2'].kind == 'epic' and groupsOf(result)['acme/app#2'].done == 1
		and result.repos[1].ready == 0, 'open epics never vanish and are never ready')

	-- Sessions, issues and pull requests.
	local work = snapshot('acme/app', { node(10), node(11), node(12), node(13), node(14), node(22) }, {
		pullNode(100, 'feat/10-login', {}), pullNode(101, 'fix/typo', { 'acme/app#11' }, true),
		pullNode(102, 'feat/12-left-behind', {}), pullNode(103, 'spike/idea', {}),
		pullNode(104, 'dependabot/npm/x', {}), pullNode(105, 'release/1.2', {}),
	})
	result = rules.build(world({
		snapshots = { ['acme/app'] = work }, slugs = { 'acme/app', 'acme/idle', 'acme/bare', 'scratch' },
		extra = { ['acme/app#71'] = rules.issueFacts('acme/app', node(71, { state = 'CLOSED' })) },
		orchestrators = { ['acme/app'] = 'o1', ['acme/idle'] = 'o1' },
		sessions = {
			session({ id = 'o1', role = 'orchestrator', branch = 'main' }),
			session({ id = 'a', branch = 'feat/10-login', issue = 10, pr = 100 }),
			session({ id = 'a2', branch = 'feat/10-login', issue = 10 }),
			session({ id = 'b', branch = 'main', subject = 'APP-11' }),
			session({ id = 'c', branch = 'feat/prose-13-20261228', subject = 'PROSE' }),
			session({ id = 'd', branch = 'feat/71-merged', issue = 71, subject = 'DONE' }),
			session({ id = 'e', branch = 'feat/reading-20261228', subject = 'READ' }),
			session({ id = 'f', branch = 'main', role = 'solo' }),
			session({ id = 'g', branch = 'fix/14-solo', role = 'solo', issue = 14 }),
			session({ id = 'h', slug = 'scratch', branch = 'main', role = 'solo' }),
		},
	}), { 'acme/app' })
	row = rows(result)
	assert(row['acme/app#10'].kind == 'pr' and row['acme/app#10'].pr == 100, 'matches a pull request by branch')
	assert(row['acme/app#11'].kind == 'pr' and row['acme/app#11'].draft, 'matches a pull request through the issue it closes')
	assert(row['acme/app#12'].kind == 'orphan', 'an open pull request without a session is work left behind')
	assert(row['acme/app#13'].kind == 'wip', 'finds the open issue before the launch date of a branch')
	assert(row['acme/app#14'].kind == 'wip', 'a standalone session on an issue counts')
	assert(row['acme/app#22'].kind == 'ready', 'a session on a date is not a session on an issue')
	assert(row['session:e'].kind == 'wip' and row['acme/app#103'].kind == 'orphan' and not row['acme/app#104'] and not row['acme/app#105'],
		'shows work no issue describes, without the robots')
	assert(groupsOf(result).loose.at == 1, 'puts live work without an issue first')
	assert(not row['session:d'], 'a session whose issue is closed is no longer in progress')
	assert(result.sessions['acme/app#10'] == 'a', 'one line per issue, held by the newest session')
	local first = result.repos[1]
	assert(first.id == 'acme/app' and first.orchestrated and #first.work == 5 and first.orphans == 2 and first.free == 1,
		'counts what is under way, left behind and idle')
	assert(result.repos[2].id == 'acme/idle' and result.repos[2].section == 2 and not result.repos[2].loaded, 'then idle orchestrated repositories')
	assert(result.repos[4].id == 'scratch' and result.repos[4].owner == nil and result.repos[4].free == 1, 'keeps a directory without GitHub')

	-- What a session really holds, when names mislead.
	local tangled = snapshot('acme/app', { node(2), node(22), node(30), node(31), node(40),
		node(41, { blocked = { 'acme/app#42' } }), node(42, { blocked = { 'acme/app#41' } }) }, {
		pullNode(200, 'fix/typo', { 'acme/app#30', 'acme/app#31', '-acme/app#29' }),
		pullNode(201, 'patch', {}), pullNode(202, 'patch', {}), pullNode(203, 'release/1.2', { 'acme/app#40' }),
		pullNode(204, 'staging', {}),
	})
	result = rules.build(world({
		snapshots = { ['acme/app'] = tangled },
		extra = { ['acme/app#72'] = rules.issueFacts('acme/app', node(72, { title = 'Just opened' })) },
		sessions = {
			session({ id = 'typo', branch = 'fix/typo' }),
			session({ id = 'patch', branch = 'patch', pr = 202 }),
			session({ id = 'node', branch = 'chore/node-22' }), session({ id = 'wave', branch = 'feat/vague-2-sources' }),
			session({ id = 'base', branch = 'staging', role = 'solo' }),
			session({ id = 'new', branch = 'feat/72-new', issue = 72 }),
			session({ id = 'loop', branch = 'feat/41-loop', issue = 41 }),
		},
	}), { 'acme/app' })
	row = rows(result)
	assert(row['acme/app#30'].kind == 'pr' and row['acme/app#31'].kind == 'pr' and result.sessions['acme/app#30'] == 'typo'
		and result.sessions['acme/app#31'] == 'typo', 'a session holds every issue its pull request closes')
	assert(row['session:patch'].pr == 202 and row['acme/app#201'].kind == 'orphan', 'the recorded pull request wins over a shared branch name')
	assert(row['acme/app#22'].kind == 'ready' and row['acme/app#2'].kind == 'ready', 'a version or a wave in a branch is not an issue')
	assert(row['acme/app#40'].kind == 'orphan', 'an issue a release pull request closes cannot start')
	assert(row['acme/app#204'].kind == 'orphan' and result.repos[1].free == 1, 'a session on a shared branch does not hold its pull request')
	assert(row['acme/app#41'].kind == 'wip' and row['acme/app#41'].loop, 'a loop stays named once work has started')
	local titles = {}
	for _, item in ipairs(result.repos[1].work) do titles[item.ref] = item.title end
	assert(titles['#72'] == 'Just opened', 'an issue opened since the last read is in progress')

	---------------------------------------------------------------- host half
	local processes, timers, store, definition, exited, clock, delay = {}, {}, {}, nil, nil, 1000, nil
	local tern = {
		plugin = { dir = '/package' }, json = json,
		getenv = function(key) return if key == 'OMP_IDENTITY_DIR' then '/state/panes' else nil end,
		fs = { exists = function() return true end, read = function()
			return json.encode({ { pid = 7, proc_start = '70', session_id = 'old', repo = '/src/app/.git' }, { pid = 8, proc_start = '80', repo = '/src/dead/.git' } })
		end },
		kv = { get = function(key) return store[key] end, set = function(key, value) store[key] = value end },
		process = { run = function(argv, _, reply) table.insert(processes, { argv = argv, reply = reply }) end },
		timer = function(ms, fn) delay = ms; table.insert(timers, fn); return fn end,
		block = { define = function(id, value) assert(id == 'board'); definition = value end },
		on = function(name, fn) assert(name == 'pane_exited'); exited = fn end,
	}
	local reader = load(readerSource)(tern)
	local modules = { ['./reader'] = reader, ['./board-rules'] = rules }
	local env = setmetatable({ os = { time = function() return clock end, date = function(_, at) return 'at ' .. at end } }, { __index = getfenv() })
	local function start()
		processes, timers, store = {}, {}, {}
		local host = load(hostSource)
		setfenv(host, env)
		host(tern, function(path) return assert(modules[path], path) end)
	end
	start()

	local opened, toasts, renders = {}, {}, 0
	local cx = { pane = 1, render = function() renders += 1 end, open = function(_, url) table.insert(opened, url) end,
		toast = function(_, level) table.insert(toasts, level) end }
	local function answer(kind, stdout, status)
		for i, process in ipairs(processes) do
			if process.argv[1] == kind then
				table.remove(processes, i)
				process.reply({ status = status or 0, stdout = stdout, stderr = if status then 'gh: boom\nmore' else '', timed_out = status == 124 })
				return process.argv
			end
		end
		error('expected a ' .. kind .. ' process', 2)
	end
	local function record(pane, pid, o)
		local value = { schema = 1, pane = tostring(pane), pid = pid, procStart = pid .. '0', sessionId = 'session-' .. pid, updatedAt = 1,
			role = 'bound', repo = 'app', repoKey = '/src/app/.git', branch = 'main' }
		for key, item in pairs(o) do value[key] = item end
		return 'R ' .. pane .. '-' .. pid .. '-' .. pid .. '0.json ' .. json.encode(value) .. '\n'
	end
	local live = 'P 7 70\n' .. record(1, 7, { role = 'orchestrator' }) .. record(2, 9, { branch = 'feat/2-x', issue = 2 })
	local function connection(nodes, more)
		return { totalCount = 3, pageInfo = { hasNextPage = more ~= nil, endCursor = more or json.null }, nodes = nodes }
	end
	local function page(name, value)
		return json.encode({ data = { repository = { nameWithOwner = 'acme/app', [name] = value } } })
	end

	local board = definition.init(cx, {}, nil)
	assert(not definition.model(board).ready and #processes == 1, 'starts by reading sessions')
	answer('sh', live)
	assert(answer('git', 'git@github.com:acme/app.git\n')[3] == '/src/app/.git', 'resolves the remote of a new repository')
	local shown = definition.model(board)
	assert(shown.ready and #shown.repos == 1 and shown.repos[1].id == 'acme/app' and shown.repos[1].orchestrated and not shown.repos[1].loaded,
		'shows live sessions before GitHub answers, without a dead claim')
	answer('gh', page('issues', connection({ node(1, { blocked = { 'acme/lib#5' } }), node(2) }, 'next')))
	local argv = answer('gh', page('issues', connection({ node(3) })))
	assert(string.find(table.concat(argv, ' '), 'after=next', 1, true), 'reads every page')
	answer('gh', page('pullRequests', connection({ pullNode(20, 'feat/2-x', {}) })))
	assert(definition.model(board).repos[1].work[1].pr == 20, 'crosses the session with its pull request')
	local query = answer('gh', json.encode({ data = { r1 = { i5 = node(5, { state = 'CLOSED' }) } } }), 1)
	assert(string.find(query[5], 'issue(number:5)', 1, true), 'reads the foreign blocker in one query')
	shown = definition.model(board)
	assert(shown.repos[1].ready == 2 and not shown.reading and shown.at == 'at 1000' and shown.failure == nil, 'a partial answer still counts')
	assert(#processes == 0, 'settles')

	local before = renders
	table.remove(timers)()
	answer('sh', live)
	assert(renders == before and #processes == 0, 'an unchanged poll neither redraws nor calls GitHub')

	definition.event(board, { ev = 'repo', value = 'acme/app' }, cx)
	assert(#definition.model(board).groups > 0 and definition.title(board) == 'Dépôts · app' and definition.save(board).repo == 'acme/app', 'opens a repository')
	definition.event(board, { ev = 'repo', value = 'acme/none' }, cx)
	assert(definition.model(board).selected == nil, 'an unknown repository goes back to the table')
	definition.event(board, { ev = 'view', value = 'columns' }, cx)
	assert(store['board.view'] == 'columns' and definition.model(board).view == 'columns', 'remembers the chosen view')

	definition.event(board, { ev = 'orchestrator', value = 'acme/app' }, cx)
	definition.event(board, { ev = 'session', value = 'acme/app#2' }, cx)
	definition.event(board, { ev = 'issue', value = 'acme/app#3' }, cx)
	definition.event(board, { ev = 'pull', value = 'acme/app#20' }, cx)
	definition.event(board, { ev = 'issue', value = 'x/../y#1;' }, cx)
	assert(table.concat(opened, ' ') == 'tern-omp-identity://session/session-7 tern-omp-identity://session/session-9 '
		.. 'https://github.com/acme/app/issues/3 https://github.com/acme/app/pull/20', 'goes to the live session or to GitHub')
	definition.event(board, { ev = 'session', value = 'acme/app#3' }, cx)
	assert(#toasts == 1, 'says when a block is gone')

	-- The drawn block: a click reaches every bound ancestor, and only the innermost one may answer.
	local sent, texts, menu = {}, {}, nil
	local ui = setmetatable({
		text = function(key, value) texts[key] = value end,
		send = function(_, event, value) table.insert(sent, event .. ':' .. value) end,
		menu = function(_, rows) menu = rows end,
	}, { __index = function() return function() end end })
	local program = assert(loadstring(uiSource))()
	local function click(target, ...)
		sent = {}
		for _, key in ipairs({ target, ... }) do program.event(ui, { ev = 'click', key = key, target = target }) end
		return table.concat(sent, ' ')
	end
	program.mount(ui, definition.model(board))
	local line = 'row:acme/app'
	assert(texts[line .. '/w1/p'] == 'PR #20' and texts[line .. '/l'] == '2', 'draws work under way and what can start')
	assert(click(line .. '/w1/t', line .. '/w1', line) == 'session:acme/app#2', 'work goes to its block without opening the repository')
	assert(click(line .. '/n/a', line) == 'repo:acme/app', 'the row opens the repository')
	program.event(ui, { ev = 'shortcut' })
	assert(sent[2] == nil, 'Escape does nothing on the table')
	definition.event(board, { ev = 'repo', value = 'acme/app' }, cx)
	program.update(ui, definition.model(board))
	program.event(ui, { ev = 'shortcut' })
	assert(sent[#sent] == 'repo:', 'Escape goes back to the table')
	program.event(ui, { ev = 'click', key = 'filter', target = 'filter' })
	assert(menu[1].id == 'all' and menu[2].id == 'alone', 'filters columns by epic')
	local held = { id = 'acme/app#7', ref = '#7', title = 'Epic', kind = 'wip', done = 0, total = 2, loop = true, issues = {} }
	local drawn = table.clone(definition.model(board))
	drawn.view, drawn.groups = 'epics', { held }
	program.update(ui, drawn)
	assert(click('g:acme/app#7/s', 'g:acme/app#7') == 'session:acme/app#7' and texts['g:acme/app#7/loop'] == 'Dépendances en boucle',
		'an epic under way leads to its block and names its loop')
	definition.event(board, { ev = 'repo', value = '' }, cx)

	-- A failure keeps the last answer, says so, and is not retried at every poll.
	clock += 700
	table.remove(timers)()
	answer('sh', live)
	answer('gh', '', 1)
	shown = definition.model(board)
	assert(shown.repos[1].loaded and shown.repos[1].open == 3 and shown.at == 'at 1000' and shown.failure == 'GitHub incomplet · app : gh: boom', 'keeps and dates the last answer')
	while #processes > 0 do answer('gh', '', 1) end
	clock += 5
	table.remove(timers)()
	answer('sh', live)
	assert(#processes == 0, 'waits before trying again')
	definition.event(board, { ev = 'refresh', value = '' }, cx)
	assert(#processes == 1, 'a manual refresh tries now')

	-- A failed session read is not an empty one; a closed block stops the polling.
	assert(delay == 5000 and #timers == 1, 'reads sessions again soon after a success')
	table.remove(timers)()
	assert(#timers == 0, 'schedules nothing before the read ends')
	answer('sh', '', 124)
	shown = definition.model(board)
	assert(#shown.repos == 1 and string.find(shown.failure, 'Sessions OMP', 1, true), 'keeps sessions when the read fails, and says so')
	assert(delay == 30000 and #timers == 1, 'and the very next read waits longer')
	table.remove(timers)()
	answer('sh', live)
	assert(not string.find(definition.model(board).failure or '', 'Sessions', 1, true) and delay == 5000 and #timers == 1, 'until it works again')
	exited({ pane = 1 })
	local pending = #processes
	table.remove(timers)()
	assert(#processes == pending and #timers == 0, 'stops with the last block')

	-- One unreadable issue among others: its last facts stay, and the failure is named.
	start()
	board = definition.init(cx, {}, nil)
	answer('sh', live)
	answer('git', '', 1)
	assert(definition.model(board).repos[1].owner == nil and definition.model(board).repos[1].work[1].ref == 'sans issue' and #processes == 0,
		'a repository without a remote stays local')
	clock += 700
	table.remove(timers)()
	answer('sh', live)
	answer('git', 'git@github.com:acme/app.git\n')
	assert(definition.model(board).repos[1].id == 'acme/app', 'a failed remote read is not final')
	local function readApp(blocked)
		answer('gh', page('issues', connection({ node(1, { blocked = blocked }), node(2), node(3) })))
		answer('gh', page('pullRequests', connection({})))
	end
	readApp({ 'acme/lib#5', 'acme/lib#6' })
	local function foreign(five, six, errors)
		local text = processes[1].argv[5]
		local at5, at6 = string.find(text, 'i5:', 1, true), string.find(text, 'i6:', 1, true)
		assert(at5 and at6, 'reads both blockers at once')
		answer('gh', json.encode({ data = { r1 = { i5 = five, i6 = six } }, errors = errors }), if errors then 1 else nil)
	end
	foreign(node(5, { state = 'CLOSED' }), node(6))
	assert(definition.model(board).repos[1].ready == 1 and definition.model(board).failure == nil, 'waits for the open blocker')
	clock += 700
	table.remove(timers)()
	answer('sh', live)
	readApp({ 'acme/lib#5', 'acme/lib#6' })
	foreign(json.null, node(6, { state = 'CLOSED' }), { { message = 'Could not resolve #5' } })
	shown = definition.model(board)
	assert(shown.failure == 'GitHub incomplet · acme/lib#5 : Could not resolve #5' and shown.repos[1].ready == 2,
		'a partial failure keeps the last facts and is shown')

	-- A repository pinned by one block does not enter the table of another; the newest record owns a pane.
	local other = { pane = 2, render = function() end }
	local second = definition.init(other, {}, nil)
	table.remove(timers)()
	definition.event(second, { ev = 'repo', value = 'acme/app' }, other)
	while #processes > 0 do answer('gh', '', 1) end
	table.remove(timers)()
	answer('sh', record(4, 11, { repoKey = '/src/lib/.git', branch = 'feat/8-old', issue = 8 })
		.. record(4, 12, { repoKey = '/src/lib/.git', branch = 'feat/9-new', issue = 9, updatedAt = 2 }))
	answer('git', 'git@github.com:acme/lib.git\n')
	shown = definition.model(board)
	assert(#shown.repos == 1 and shown.repos[1].id == 'acme/lib' and #definition.model(second).repos == 2, 'each block pins only its own repository')
	assert(#shown.repos[1].work == 1 and shown.repos[1].work[1].ref == '#9', 'a pane counts for one session')

	-- Closing the last block lets the running read end and starts nothing; the next block starts over.
	assert(#processes == 1, 'reads the new repository')
	exited({ pane = 1 })
	exited({ pane = 2 })
	answer('gh', page('issues', connection({ node(9) }, 'next')))
	assert(#processes == 0, 'no page is read for nobody')
	table.remove(timers)()
	board = definition.init(cx, {}, nil)
	definition.init(other, {}, nil)
	assert(#processes == 1, 'a block opened during a read does not start another')
	answer('sh', record(4, 12, { repoKey = '/src/lib/.git', branch = 'feat/9-new', issue = 9 }))
	assert(#processes == 1 and definition.model(board).failure == nil, 'an interrupted read is neither a failure nor a rest')
	return 'board behavior verified'
end
