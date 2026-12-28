-- Host half of the "Dépôts" block: reads live sessions and GitHub, applies board-rules.luau and
-- answers clicks. All open blocks share one collector, which only runs while there is one.
-- It never writes to GitHub or to a session.

local reader = require("./reader")
local rules = require("./board-rules")

local SESSION_MS = 5000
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
	.. "closingIssuesReferences(first:10){nodes{number repository{nameWithOwner}}}}}}}"

type Board = { cx: any, repo: string?, sent: string, model: any }

local boards: { [number]: Board } = {}
local polling: any = nil
local remotes: { [string]: string | false } = {} -- git directory -> repository slug
local sessions: { any }, orchestrators: { [string]: any }, places: { string } = {}, {}, {}
local sessionsRead, lastSessions = false, ""
local snapshots: { [string]: any }, readAt: { [string]: number }, failures: { [string]: string } = {}, {}, {}
local extra: { [string]: any }, extraAt: { [string]: number }, extraFailure = {}, {}, nil :: string?
local queue: { string }, queued: { [string]: boolean }, running = {}, {}, 0
local resolving = false
local built: any = { repos = {}, details = {}, needed = {}, sessions = {} }

local function view(): string
	return if tern.kv.get("board.view") == "columns" then "columns" else "epics"
end

---------------------------------------------------------------- what the blocks show

local function firstFailure(): string?
	for _, repo in ipairs(built.repos) do
		if failures[repo.id] then return repo.name .. " : " .. failures[repo.id] end
	end
	return extraFailure
end

local function modelOf(board: Board): any
	local oldest: number? = nil
	for _, repo in ipairs(built.repos) do
		local at = readAt[repo.id]
		if at and (oldest == nil or at < oldest) then oldest = at end
	end
	return {
		ready = sessionsRead, view = view(), repos = built.repos, selected = board.repo,
		groups = if board.repo then built.details[board.repo] else nil,
		reading = running > 0 or #queue > 0 or resolving, failure = firstFailure(),
		at = if oldest then os.date("%H:%M", oldest) else nil,
	}
end

local function publish()
	local slugs, seen, selected = {}, {}, {}
	local function show(slug: string)
		if not seen[slug] then
			seen[slug] = true
			table.insert(slugs, slug)
		end
	end
	for _, slug in ipairs(places) do show(slug) end
	for _, board in pairs(boards) do
		-- An opened repository stays listed after its last session closes.
		if board.repo then
			show(board.repo)
			table.insert(selected, board.repo)
		end
	end
	built = rules.build({
		sessions = sessions, orchestrators = orchestrators, slugs = slugs, snapshots = snapshots, extra = extra,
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

-- `done` gets the `data` of the answer, or nil and the reason. gh exits 1 on a partial answer, so its
-- output counts before its status.
local function graphql(query: string, variables: { [string]: string }, done: (any, string?) -> ())
	local argv = { "gh", "api", "graphql", "-f", "query=" .. query }
	for name, value in pairs(variables) do
		table.insert(argv, "-f")
		table.insert(argv, name .. "=" .. value)
	end
	local started = pcall(tern.process.run, argv, GH_OPTIONS, function(result)
		local ok, answer = pcall(tern.json.decode, result.stdout)
		if ok and type(answer) == "table" and type(answer.data) == "table" then
			done(answer.data, nil)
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
	local function page(after: string?)
		local variables: { [string]: string } = { owner = owner :: string, name = name :: string }
		if after then variables.after = after end
		graphql(query, variables, function(data, reason)
			local repository = if data then data.repository else nil
			if type(repository) ~= "table" then
				done(nil, reason or "dépôt introuvable sur GitHub")
				return
			end
			local list = repository[connection]
			for _, node in ipairs(list.nodes) do each(node, repository.nameWithOwner) end
			if list.pageInfo.hasNextPage then page(list.pageInfo.endCursor) else done({ repository = repository, list = list }, nil) end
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
			done({ name = last.repository.nameWithOwner, open = last.list.totalCount, issues = issues, pulls = pulls }, nil)
		end)
	end)
end

-- Reads the issues of other repositories the order depends on, until none is missing.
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
		extraFailure = reason
		for i, alias in ipairs(aliases) do
			local repository = if data then data["r" .. i] else nil
			for _, n in ipairs(alias.numbers) do
				local key = rules.keyOf(alias.repo, n)
				-- A failed read is not retried at every poll either, and keeps what was known.
				extraAt[key] = now
				if data then
					local node = if type(repository) == "table" then repository["i" .. n] else nil
					extra[key] = if type(node) == "table" then rules.issueFacts(alias.repo, node) else false
				end
			end
		end
		publish()
		resolve(round + 1)
	end)
end

local function pump()
	while running < PARALLEL and #queue > 0 do
		local slug = table.remove(queue, 1) :: string
		running += 1
		readRepository(slug, function(snapshot, reason)
			running -= 1
			queued[slug] = nil
			-- A failed read keeps the previous answer and its time, and says so.
			readAt[slug] = if snapshot then os.time() else readAt[slug]
			snapshots[slug] = snapshot or snapshots[slug]
			failures[slug] = reason
			publish()
			pump()
		end)
	end
	if running == 0 and #queue == 0 and not resolving then resolve(1) end
end

local attemptedAt: { [string]: number } = {}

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
	local unknown = {}
	local function known(gitDir: any): boolean
		if type(gitDir) ~= "string" or gitDir == "" then return false end
		if remotes[gitDir] == nil then unknown[gitDir] = true end
		return true
	end
	local records = reader.records(stdout)
	table.sort(records, function(a, b) return (a.raw.updatedAt or 0) > (b.raw.updatedAt or 0) end)
	for _, record in ipairs(records) do
		local raw = record.raw
		if type(raw.sessionId) ~= "string" then continue end
		byProcess[raw.pid .. ":" .. raw.procStart] = raw.sessionId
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
	sessions, orchestrators, places = list, owners, order
	return nil
end

-- Resolves the remotes of repositories seen for the first time, then `done`.
local function readRemotes(gitDirs: { [string]: boolean }, done: () -> ())
	local waiting = 0
	for _ in pairs(gitDirs) do waiting += 1 end
	local function finish(gitDir: string, slug: string?)
		remotes[gitDir] = slug or false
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

local function readSessions()
	pcall(reader.read, true, function(stdout, registry)
		if not stdout then return end -- keep the last sessions: the read failed, they did not all close
		local function apply()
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
end

local function poll()
	polling = nil
	if next(boards) == nil then return end
	readSessions()
	polling = tern.timer(SESSION_MS, poll)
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
		if polling == nil then poll() else tern.timer(1, publish) end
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
			extraAt = {}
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
