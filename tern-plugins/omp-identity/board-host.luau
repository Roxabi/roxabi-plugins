-- Host half of the "Dépôts" block: reads live sessions and GitHub, applies board-rules.luau and
-- answers clicks. All open blocks share one collector, which only runs while there is one.
-- It never writes to GitHub or to a session.

local reader = require("./reader")
local rules = require("./board-rules")

local SESSION_MS = 5000
local SESSION_RETRY_MS = 30000 -- after a failed read of the sessions
local STALE_S = 600 -- GitHub is read again after this long
local OPENED_STALE_S = 60 -- sooner for a repository the user opens
local PARALLEL = 3
local GH_OPTIONS = { timeout_ms = 30000 }
local BATCH = 40
local MAX_ROUNDS = 12

local ISSUE = [[number title state issueType{name} labels(first:20){nodes{name}}
parent{number title state repository{nameWithOwner}} subIssuesSummary{total completed}
subIssues(first:100){nodes{number state repository{nameWithOwner}}}
blockedBy(first:50){nodes{number state repository{nameWithOwner}}}]]
local ISSUES = "query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){nameWithOwner "
	.. "issues(states:OPEN,first:100,after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{" .. ISSUE .. "}}}}"
local PULLS = "query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){nameWithOwner "
	.. "pullRequests(states:OPEN,first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{number title isDraft headRefName "
	.. "closingIssuesReferences(first:10){nodes{number state repository{nameWithOwner}}}}}}}"

type Board = { cx: any, repo: string?, sent: string, model: any }

local boards: { [number]: Board } = {}
local polling = false -- a read is running or scheduled
local remotes: { [string]: string | false }, remoteAt: { [string]: number } = {}, {} -- git directory -> repository slug
local sessions: { any }, orchestrators: { [string]: any } = {}, {}
local places: { string }, listed: { [string]: boolean } = {}, {} -- repositories with a live session
local sessionsRead, sessionsFailed, lastSessions = false, false, ""
local snapshots: { [string]: any }, failures: { [string]: string } = {}, {}
local readAt: { [string]: number }, attemptedAt: { [string]: number } = {}, {}
-- Issues read one by one: the last facts, when they were asked for, and why the last read failed.
local extra: { [string]: any }, extraAt: { [string]: number }, extraFailures: { [string]: string } = {}, {}, {}
local queue: { string }, queued: { [string]: boolean }, running = {}, {}, 0
local resolving = false
local built: any = { repos = {}, details = {}, needed = {}, sessions = {} }

local function view(): string
	return if tern.kv.get("board.view") == "columns" then "columns" else "epics"
end

---------------------------------------------------------------- what the blocks show

local function firstFailure(): string?
	if sessionsFailed then return "Sessions OMP illisibles pour l'instant" end
	for _, repo in ipairs(built.repos) do
		if failures[repo.id] then return "GitHub incomplet · " .. repo.name .. " : " .. failures[repo.id] end
	end
	local first: string? = nil
	for key in pairs(built.needed) do
		if extraFailures[key] and (first == nil or key < first) then first = key end
	end
	return if first then "GitHub incomplet · " .. first .. " : " .. extraFailures[first] else nil
end

local function modelOf(board: Board): any
	local oldest: number?, repos = nil, {}
	for _, repo in ipairs(built.repos) do
		-- An opened repository stays in its own block after its last session closes, not in the others.
		if not listed[repo.id] and repo.id ~= board.repo then continue end
		table.insert(repos, repo)
		local at = readAt[repo.id]
		if at and (oldest == nil or at < oldest) then oldest = at end
	end
	return {
		ready = sessionsRead, view = view(), repos = repos, selected = board.repo,
		groups = if board.repo then built.details[board.repo] else nil,
		reading = running > 0 or #queue > 0 or resolving, failure = firstFailure(),
		at = if oldest then os.date("%H:%M", oldest) else nil,
	}
end

local function publish()
	-- Only the snapshots kept fresh count: a repository nobody shows is no longer read.
	local slugs, seen, selected, fresh = {}, {}, {}, {}
	local function show(slug: string)
		if not seen[slug] then
			seen[slug] = true
			table.insert(slugs, slug)
			fresh[slug] = snapshots[slug]
		end
	end
	for _, slug in ipairs(places) do show(slug) end
	for _, board in pairs(boards) do
		if board.repo then
			show(board.repo)
			table.insert(selected, board.repo)
		end
	end
	built = rules.build({
		sessions = sessions, orchestrators = orchestrators, slugs = slugs, snapshots = fresh, extra = extra,
	}, selected)
	for _, board in pairs(boards) do
		local model = modelOf(board)
		local encoded = tern.json.encode(model)
		if encoded ~= board.sent then
			board.sent, board.model = encoded, model
			board.cx:render()
		end
	end
end

---------------------------------------------------------------- GitHub

local function firstLine(text: string): string
	return string.sub(string.match(text, "[^\r\n]+") or "", 1, 160)
end

-- `done` gets the `data` of the answer and why some of it is missing. gh exits 1 on a partial answer, so
-- its output counts before its status. Nothing starts without an open block.
local function graphql(query: string, variables: { [string]: string }, done: (any, string?) -> ())
	if next(boards) == nil then
		done(nil, "lecture interrompue")
		return
	end
	local argv = { "gh", "api", "graphql", "-f", "query=" .. query }
	for name, value in pairs(variables) do
		table.insert(argv, "-f")
		table.insert(argv, name .. "=" .. value)
	end
	local started = pcall(tern.process.run, argv, GH_OPTIONS, function(result)
		local ok, answer = pcall(tern.json.decode, result.stdout)
		if ok and type(answer) == "table" and type(answer.data) == "table" then
			local problem = if type(answer.errors) == "table" then answer.errors[1] else nil
			done(answer.data, if problem then firstLine(tostring(problem.message)) else nil)
		elseif result.timed_out then
			done(nil, "GitHub ne répond pas")
		else
			local reason = firstLine(result.stderr)
			done(nil, if reason ~= "" then reason else "lecture de GitHub impossible")
		end
	end)
	if not started then done(nil, "la commande gh est introuvable") end
end

-- Every page of one connection; `each` takes the nodes, `done` the last page or a reason.
local function pages(query: string, connection: string, slug: string, each: (any, string) -> (), done: (any, string?) -> ())
	local owner, name = string.match(slug, "^([^/]+)/(.+)$")
	local missing: string? = nil
	local function page(after: string?)
		local variables: { [string]: string } = { owner = owner :: string, name = name :: string }
		if after then variables.after = after end
		graphql(query, variables, function(data, reason)
			local repository = if data then data.repository else nil
			if type(repository) ~= "table" then
				done(nil, reason or "dépôt introuvable sur GitHub")
				return
			end
			missing = missing or reason
			local list = repository[connection]
			for _, node in ipairs(list.nodes) do each(node, repository.nameWithOwner) end
			if list.pageInfo.hasNextPage then page(list.pageInfo.endCursor) else done({ repository = repository, list = list }, missing) end
		end)
	end
	page(nil)
end

local function readRepository(slug: string, done: (any, string?) -> ())
	local issues, pulls = {}, {}
	pages(ISSUES, "issues", slug, function(node, repo)
		issues[node.number] = rules.issueFacts(repo, node)
	end, function(last, reason)
		if not last then
			done(nil, reason)
			return
		end
		pages(PULLS, "pullRequests", slug, function(node)
			local pull = rules.pullFacts(node)
			if pull then table.insert(pulls, pull) end
		end, function(lastPulls, pullReason)
			if not lastPulls then
				done(nil, pullReason)
				return
			end
			done({ name = last.repository.nameWithOwner, open = last.list.totalCount, issues = issues, pulls = pulls },
				reason or pullReason)
		end)
	end)
end

-- Reads the issues no snapshot has but the board depends on, until none is missing.
local function resolve(round: number)
	local byRepo, count, now = {}, 0, os.time()
	for key in pairs(built.needed) do
		if count < BATCH and (extraAt[key] == nil or now - extraAt[key] >= STALE_S) then
			local repo, n = rules.splitKey(key)
			if repo then
				byRepo[repo] = byRepo[repo] or {}
				table.insert(byRepo[repo], n)
				count += 1
			end
		end
	end
	if count == 0 or round > MAX_ROUNDS or next(boards) == nil then
		if resolving then
			resolving = false
			publish()
		end
		return
	end
	resolving = true
	local parts, aliases = {}, {}
	for repo, numbers in pairs(byRepo) do
		local owner, name = string.match(repo, "^([^/]+)/(.+)$")
		local fields = {}
		for _, n in ipairs(numbers) do table.insert(fields, "i" .. n .. ":issue(number:" .. n .. "){" .. ISSUE .. "}") end
		table.insert(aliases, { repo = repo, numbers = numbers })
		table.insert(parts, string.format('r%d:repository(owner:"%s",name:"%s"){%s}', #aliases, owner, name, table.concat(fields, " ")))
	end
	graphql("query{" .. table.concat(parts, " ") .. "}", {}, function(data, reason)
		for i, alias in ipairs(aliases) do
			local repository = if data then data["r" .. i] else nil
			for _, n in ipairs(alias.numbers) do
				local key = rules.keyOf(alias.repo, n)
				-- A failed read is not retried at every poll either, and keeps what was known.
				extraAt[key] = now
				local node = if type(repository) == "table" then repository["i" .. n] else nil
				if type(node) == "table" then
					extra[key], extraFailures[key] = rules.issueFacts(alias.repo, node), nil
				else
					extra[key], extraFailures[key] = extra[key] or false, reason or "issue introuvable"
				end
			end
		end
		publish()
		resolve(round + 1)
	end)
end

local function pump()
	if next(boards) == nil then
		-- The next block to open starts these over.
		for _, slug in ipairs(queue) do queued[slug], attemptedAt[slug] = nil, nil end
		queue = {}
	end
	while running < PARALLEL and #queue > 0 do
		local slug = table.remove(queue, 1) :: string
		running += 1
		readRepository(slug, function(snapshot, reason)
			running -= 1
			queued[slug] = nil
			-- A failed read keeps the previous answer and its time, and says so.
			readAt[slug] = if snapshot then os.time() else readAt[slug]
			snapshots[slug] = snapshot or snapshots[slug]
			if snapshot or next(boards) then
				failures[slug] = reason
			else
				attemptedAt[slug] = nil -- interrupted, not failed
			end
			publish()
			pump()
		end)
	end
	if running == 0 and #queue == 0 and not resolving then resolve(1) end
end

local function refresh(slugs: { string }, age: number)
	local now, added = os.time(), false
	for _, slug in ipairs(slugs) do
		-- Attempts count too: a repository that fails is not retried at every poll.
		local last = attemptedAt[slug]
		if string.find(slug, "/", 1, true) and not queued[slug] and (last == nil or now - last >= age) then
			attemptedAt[slug], queued[slug], added = now, true, true
			table.insert(queue, slug)
		end
	end
	if added then
		pump()
		publish()
	elseif running == 0 and #queue == 0 and not resolving then
		resolve(1) -- opening a repository can need issues no other one does
	end
end

local function shown(): { string }
	local slugs = table.clone(places)
	for _, board in pairs(boards) do
		if board.repo then table.insert(slugs, board.repo) end
	end
	return slugs
end

---------------------------------------------------------------- live sessions

-- Without a GitHub remote the directory name stands for the repository; it has no "/", so it is never read.
local function slugFor(gitDir: string): string
	return remotes[gitDir] or string.match((string.gsub(gitDir, "/%.git/?$", "")), "[^/]+$") or gitDir
end

local function applySessions(stdout: string, registry: any)
	local starts, byProcess = {}, {}
	for pid, start in string.gmatch(stdout, "P (%d+) (%d+)\n") do starts[tonumber(pid)] = start end
	local list, order, seen = {}, {}, {}
	local function place(slug: string)
		if not seen[slug] then
			seen[slug] = true
			table.insert(order, slug)
		end
	end
	local unknown, now = {}, os.time()
	local function known(gitDir: any): boolean
		if type(gitDir) ~= "string" or gitDir == "" then return false end
		-- A missing remote is looked up again: the read may have failed, or the remote come since.
		if not remotes[gitDir] and now - (remoteAt[gitDir] or 0) >= STALE_S then unknown[gitDir] = true end
		return true
	end
	local records = reader.records(stdout)
	table.sort(records, function(a, b) return (a.raw.updatedAt or 0) > (b.raw.updatedAt or 0) end)
	local panes = {}
	for _, record in ipairs(records) do
		local raw = record.raw
		if type(raw.sessionId) ~= "string" then continue end
		byProcess[raw.pid .. ":" .. raw.procStart] = raw.sessionId
		-- A pane shows one session: its newest record.
		if panes[record.pane] then continue end
		panes[record.pane] = true
		if known(raw.repoKey) then
			local slug = slugFor(raw.repoKey)
			place(slug)
			table.insert(list, {
				id = raw.sessionId, slug = slug, role = raw.role,
				branch = if type(raw.branch) == "string" then raw.branch else nil,
				subject = if type(raw.subject) == "string" then raw.subject else nil,
				issue = if type(raw.issue) == "number" then raw.issue else nil,
				pr = if type(raw.pr) == "number" then raw.pr else nil,
			})
		end
	end
	local owners = {}
	for _, entry in ipairs(if type(registry) == "table" then registry else {}) do
		local start = if type(entry) == "table" then starts[entry.pid] else nil
		if start and (entry.proc_start == nil or tostring(entry.proc_start) == start) and known(entry.repo) then
			local slug = slugFor(entry.repo)
			place(slug)
			owners[slug] = byProcess[entry.pid .. ":" .. start] or entry.session_id or ""
		end
	end
	if next(unknown) ~= nil then return unknown end
	sessions, orchestrators, places, listed = list, owners, order, seen
	return nil
end

-- Resolves the remotes of repositories seen for the first time, then `done`.
local function readRemotes(gitDirs: { [string]: boolean }, done: () -> ())
	local waiting = 0
	for _ in pairs(gitDirs) do waiting += 1 end
	local function finish(gitDir: string, slug: string?)
		remotes[gitDir], remoteAt[gitDir] = slug or false, os.time()
		waiting -= 1
		if waiting == 0 then done() end
	end
	for gitDir in pairs(gitDirs) do
		local argv = { "git", "--git-dir", gitDir, "config", "--get", "remote.origin.url" }
		local started = pcall(tern.process.run, argv, { timeout_ms = 5000 }, function(result)
			finish(gitDir, if result.status == 0 then rules.slugOf(result.stdout) else nil)
		end)
		if not started then finish(gitDir, nil) end
	end
end

-- Reads the sessions, then again as long as a block is open. Only the end of a read schedules the next one:
-- its outcome sets the delay, and two reads never overlap.
local function poll()
	polling = next(boards) ~= nil
	if not polling then return end
	local function settle(failed: boolean)
		tern.timer(if failed then SESSION_RETRY_MS else SESSION_MS, poll)
		if failed == sessionsFailed then return end
		sessionsFailed = failed
		publish()
	end
	local started = pcall(reader.read, true, function(stdout, registry)
		settle(stdout == nil)
		if not stdout then return end -- keep the last sessions: the read failed, they did not all close
		local function apply()
			if next(boards) == nil then return end
			local unknown = applySessions(stdout, registry)
			if unknown then
				readRemotes(unknown, apply)
				return
			end
			local encoded = tern.json.encode({ sessions, orchestrators, places })
			if not sessionsRead or encoded ~= lastSessions then
				sessionsRead, lastSessions = true, encoded
				publish()
			end
			refresh(shown(), STALE_S)
		end
		apply()
	end)
	if not started then settle(true) end
end

---------------------------------------------------------------- the block

local function openSession(cx: any, id: string?)
	if id and string.find(id, "^[%w_%-]+$") then
		-- The window half knows this window's panes: it finds the session, checks it and goes there.
		cx:open("tern-omp-identity://session/" .. id)
	else
		cx:toast("warning", "Bloc introuvable", "Sa session n'est plus publiée.")
	end
end

local function openGitHub(cx: any, key: string, kind: string)
	local repo, n = rules.splitKey(key)
	if repo then cx:open("https://github.com/" .. repo .. "/" .. kind .. "/" .. n) end
end

tern.block.define("board", {
	init = function(cx, _args, saved)
		local repo = if type(saved) == "table" and type(saved.repo) == "string" then saved.repo else nil
		local board: Board = { cx = cx, repo = repo, sent = "", model = nil }
		boards[cx.pane] = board
		board.model = modelOf(board)
		if polling then tern.timer(1, publish) else poll() end
		return board
	end,
	title = function(board)
		return if board.repo then "Dépôts · " .. string.match(board.repo, "[^/]+$") else "Dépôts"
	end,
	model = function(board, _cx)
		return board.model
	end,
	save = function(board)
		return { repo = board.repo }
	end,
	event = function(board, ev, cx)
		local value = ev.value
		if type(value) ~= "string" then return end
		if ev.ev == "repo" then
			local found = nil
			for _, repo in ipairs(built.repos) do
				if repo.id == value then found = value end
			end
			board.repo = found
			publish()
			if found then refresh({ found }, OPENED_STALE_S) end
		elseif ev.ev == "view" then
			tern.kv.set("board.view", if value == "columns" then "columns" else "epics")
			publish()
		elseif ev.ev == "refresh" then
			extraAt, remoteAt = {}, {}
			refresh(shown(), 0)
		elseif ev.ev == "orchestrator" then
			openSession(cx, orchestrators[value])
		elseif ev.ev == "session" then
			openSession(cx, string.match(value, "^session:(.+)$") or built.sessions[value])
		elseif ev.ev == "issue" then
			openGitHub(cx, value, "issues")
		elseif ev.ev == "pull" then
			openGitHub(cx, value, "pull")
		end
	end,
	unmount = function(_board, cx)
		boards[cx.pane] = nil
	end,
})

tern.on("pane_exited", function(ev)
	boards[ev.pane] = nil
end)
