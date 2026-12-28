-- Pure rules of the "Dépôts" block: cross live OMP sessions with GitHub issues and pull requests.
-- No I/O. board-host.luau supplies the facts, board.luau draws the result.
-- An issue key is "owner/name#number", as GitHub spells the repository.

type Facts = {
	key: string, repo: string, n: number, title: string, open: boolean,
	epic: boolean, -- typed or labelled epic, or XL: never started as is
	total: number, done: number,
	children: { string }, blockers: { string }, -- open ones only
	parent: { key: string, title: string, open: boolean }?,
	size: string?, priority: string?,
}
type Pull = { n: number, title: string, draft: boolean, head: string, closes: { string } }
type Snapshot = { name: string, open: number, issues: { [number]: Facts }, pulls: { Pull } }
type Session = { id: string, slug: string, role: string, branch: string?, subject: string?, issue: number?, pr: number? }
type World = {
	sessions: { Session },
	orchestrators: { [string]: string }, -- repository slug -> session id
	slugs: { string }, -- repositories to show
	snapshots: { [string]: Snapshot }, -- by slug
	extra: { [string]: Facts | false }, -- issues read one by one because no snapshot has them; false: unreadable
}

local ORDER = { wip = 1, pr = 2, orphan = 3, ready = 4, split = 5, wait = 6, loop = 7, epic = 8 }

local function keyOf(repo: string, n: number): string
	return repo .. "#" .. string.format("%.0f", n)
end

local function splitKey(key: string): (string?, number?)
	local repo, n = string.match(key, "^([%w_.-]+/[%w_.-]+)#(%d+)$")
	return repo, tonumber(n)
end

-- "owner/name" of a GitHub remote, SSH host aliases included.
local function slugOf(url: string): string?
	local trimmed = string.gsub(string.gsub(url, "%s+$", ""), "/$", "")
	local host, owner, name = string.match(trimmed, "([%w_.-]+)[:/]([%w_.-]+)/([%w_.-]+)$")
	if not host or not string.find(string.lower(host), "github", 1, true) then return nil end
	return owner .. "/" .. string.gsub(name, "%.git$", "")
end

local function openKeys(connection: any): { string }
	local keys = {}
	for _, node in ipairs(connection.nodes) do
		if node.state == "OPEN" then table.insert(keys, keyOf(node.repository.nameWithOwner, node.number)) end
	end
	return keys
end

local function present(value: any): any
	return if type(value) == "table" then value else nil
end

-- "priority: high" names the same level as "P1-high".
local PRIORITY = { critical = "P0", high = "P1", medium = "P2", low = "P3", p0 = "P0", p1 = "P1", p2 = "P2", p3 = "P3" }

local function issueFacts(repo: string, node: any): Facts
	local epic = present(node.issueType) ~= nil and string.lower(node.issueType.name) == "epic"
	local size, priority
	for _, label in ipairs(node.labels.nodes) do
		-- Repositories write "epic" or "type: epic", "size:M" or "size: M".
		local name = string.gsub(string.lower(label.name), "%s", "")
		local letter = string.match(name, "^size:(%a+)$")
		size = size or (if letter then string.upper(letter) else nil)
		priority = priority or PRIORITY[string.match(name, "^priority:(%w+)$") or string.match(name, "^(p%d)%-") or ""]
		epic = epic or name == "epic" or name == "type:epic"
	end
	local parent = present(node.parent)
	return {
		key = keyOf(repo, node.number), repo = repo, n = node.number, title = node.title,
		open = node.state == nil or node.state == "OPEN",
		epic = epic or size == "XL",
		total = node.subIssuesSummary.total, done = node.subIssuesSummary.completed,
		children = openKeys(node.subIssues), blockers = openKeys(node.blockedBy),
		parent = if parent then {
			key = keyOf(parent.repository.nameWithOwner, parent.number), title = parent.title, open = parent.state == "OPEN",
		} else nil,
		size = size, priority = priority,
	}
end

-- nil for the branches of dependency and release robots: nobody left that work behind.
-- One that closes an open issue counts whoever opened it.
local function pullFacts(node: any): Pull?
	local head = node.headRefName
	local closes = openKeys(node.closingIssuesReferences)
	local robot = string.find(head, "^dependabot/") or string.find(head, "^renovate/") or string.find(head, "^release[/-]")
	if robot and #closes == 0 then return nil end
	return { n = node.number, title = node.title, draft = node.isDraft, head = head, closes = closes }
end

-- The open issue a branch is named after: "feat/71-login", or "feat/prose-135-20261228" with its launch
-- date. Anywhere else a number means something else: "node-22", "vague-2-sources".
local function branchIssue(branch: string?, snapshot: Snapshot): number?
	local name = string.match(branch or "", "[^/]+$") or ""
	local n = tonumber(string.match(name .. "-", "^(%d+)%-") or string.match(name, "%-(%d+)%-20%d%d%d%d%d%d$"))
	return if n and snapshot.issues[n] then n else nil
end

-- Branches many sessions share: a pull request from one of them belongs to none in particular.
local SHARED = { main = true, master = true, staging = true, develop = true }

local function shortRef(key: string, home: string): string
	local repo, n = splitKey(key)
	if repo == home then return "#" .. n end
	return string.match(repo or key, "[^/]+$") .. "#" .. n
end

local function byKind(a: any, b: any): boolean
	if a.step ~= b.step then return a.step < b.step end
	if a.kind ~= b.kind then return ORDER[a.kind] < ORDER[b.kind] end
	if a.repo ~= b.repo then return a.repo < b.repo end
	return a.n < b.n
end

-- Everything known about the open work, indexed once per build.
local function index(world: World)
	local byName: { [string]: Snapshot } = {}
	for _, snapshot in pairs(world.snapshots) do byName[snapshot.name] = snapshot end
	local needed: { [string]: boolean } = {}

	-- An issue missing from its repository's snapshot was closed before it or opened since: only reading
	-- that issue tells which, so it is listed in `needed`. nil: not read yet. false: unreadable.
	local function known(key: string): Facts | false | nil
		local repo, n = splitKey(key)
		local snapshot = if repo then byName[repo] else nil
		local facts = if snapshot and n then snapshot.issues[n] else nil
		if facts then return facts end
		needed[key] = true
		return world.extra[key]
	end
	local function find(key: string): Facts?
		local facts = known(key)
		return if facts and facts.open then facts else nil
	end
	-- What someone names as open stays open until it is read as closed.
	local function isOpen(key: string): boolean
		local facts = known(key)
		return not facts or facts.open
	end

	-- Step 1 can start now, step n once step n-1 is done. Waiting for an epic is waiting for its last
	-- open sub-issue. false: the dependencies loop.
	local steps: { [string]: number | false }, ends: { [string]: number | false } = {}, {}
	local visiting: { [string]: boolean } = {}
	local finish: (string) -> number | false
	local function step(key: string): number | false
		if steps[key] ~= nil then return steps[key] end
		if visiting[key] then return false end
		visiting[key] = true
		local last: number | false = 0
		local facts = find(key)
		for _, blocker in ipairs(if facts then facts.blockers else {}) do
			if not isOpen(blocker) then continue end
			local at = finish(blocker)
			if not at then last = false break end
			last = math.max(last :: number, at)
		end
		visiting[key] = nil
		steps[key] = if last then last + 1 else false
		return steps[key]
	end
	function finish(key: string): number | false
		if ends[key] ~= nil then return ends[key] end
		local mark = "end " .. key
		if visiting[mark] then return false end
		visiting[mark] = true
		local last = step(key)
		local facts = find(key)
		for _, child in ipairs(if facts then facts.children else {}) do
			if not last then break end
			if not isOpen(child) then continue end
			local at = finish(child)
			last = if at then math.max(last, at) else false
		end
		visiting[mark] = nil
		ends[key] = last
		return last
	end

	-- Pull requests, then the sessions that carry them.
	local pullOf: { [string]: any } = {} -- by issue key
	local pulls: { [string]: { any } } = {} -- by slug
	for slug, snapshot in pairs(world.snapshots) do
		pulls[slug] = {}
		for _, pull in ipairs(snapshot.pulls) do
			local closes = pull.closes
			if #closes == 0 then
				local n = branchIssue(pull.head, snapshot)
				closes = if n then { keyOf(snapshot.name, n) } else {}
			end
			local entry = { key = keyOf(snapshot.name, pull.n), repo = snapshot.name, n = pull.n, title = pull.title,
				draft = pull.draft, head = pull.head, closes = closes, session = nil :: Session? }
			table.insert(pulls[slug], entry)
			for _, key in ipairs(closes) do pullOf[key] = pullOf[key] or entry end
		end
	end
	local sessionOf: { [string]: Session } = {} -- by issue key
	local work: { [string]: { any } }, free: { [string]: number } = {}, {}
	for _, session in ipairs(world.sessions) do
		if session.role == "orchestrator" then continue end
		local slug = session.slug
		local snapshot = world.snapshots[slug]
		local repo = if snapshot then snapshot.name else slug
		-- From the most to the least explicit: the recorded issue, the one its pull request closes, its names.
		-- A directory without a GitHub repository has no issue to point at.
		local named = session.issue ~= nil and string.find(repo, "/", 1, true) ~= nil
		local key: string? = if named then keyOf(repo, session.issue :: number) else nil
		local finished = snapshot ~= nil and key ~= nil and not isOpen(key)
		if finished then key = nil end
		local pull = nil
		for _, candidate in ipairs(pulls[slug] or {}) do
			if candidate.n == session.pr then pull = candidate break end
			if not pull and candidate.head == session.branch and not SHARED[candidate.head] then pull = candidate end
		end
		if not key and pull then key = pull.closes[1] end
		if not key and snapshot then
			local last = tonumber(string.match(session.subject or "", "%-(%d+)$"))
			local n = branchIssue(session.branch, snapshot) or (if last and snapshot.issues[last] then last else nil)
			if n then key = keyOf(repo, n) end
		end
		if not pull and key then pull = pullOf[key] end
		if pull then pull.session = pull.session or session end
		if not key and not pull and (finished or session.role ~= "bound") then
			-- Its issue is closed, or a standalone session on no known issue: nothing is in progress.
			if session.role ~= "bound" then free[slug] = (free[slug] or 0) + 1 end
			continue
		end
		if key and sessionOf[key] then continue end
		if key then
			sessionOf[key] = session
			if pull then pullOf[key] = pull end
		end
		local facts = if key then find(key) else nil
		local _, n = splitKey(key or "")
		work[slug] = work[slug] or {}
		table.insert(work[slug], {
			id = key or "session:" .. session.id, repo = repo, n = n or 0,
			ref = if key then shortRef(key, repo) else "sans issue",
			title = if facts then facts.title elseif pull then pull.title else session.subject or session.branch or "",
			pr = if pull then pull.n else nil, draft = pull ~= nil and pull.draft, issue = key ~= nil,
			pull = if pull then pull.key else nil,
		})
	end
	-- A pull request that closes several issues puts them all in progress.
	for _, list in pairs(pulls) do
		for _, pull in ipairs(list) do
			if not pull.session then continue end
			for _, key in ipairs(pull.closes) do sessionOf[key] = sessionOf[key] or pull.session end
		end
	end
	for _, list in pairs(work) do
		table.sort(list, function(a, b)
			if a.n ~= b.n then return a.n > b.n end
			return a.id < b.id
		end)
	end
	return { byName = byName, needed = needed, find = find, isOpen = isOpen, step = step,
		pullOf = pullOf, pulls = pulls, sessionOf = sessionOf, work = work, free = free }
end

local function issueRow(ix: any, facts: Facts, home: string): any
	local pull, session = ix.pullOf[facts.key], ix.sessionOf[facts.key]
	local step = ix.step(facts.key)
	local waits = {}
	for _, blocker in ipairs(facts.blockers) do
		if ix.isOpen(blocker) then table.insert(waits, shortRef(blocker, home)) end
	end
	local kind = if facts.total > 0 then "epic"
		elseif session then (if pull then "pr" else "wip")
		elseif pull then "orphan"
		elseif not step then "loop"
		elseif #waits > 0 then "wait"
		elseif facts.epic then "split"
		else "ready"
	return {
		id = facts.key, repo = facts.repo, n = facts.n, ref = shortRef(facts.key, home), title = facts.title,
		kind = kind, step = step or 99, loop = not step, waits = waits, size = facts.size, priority = facts.priority,
		pr = if pull then pull.n else nil, draft = pull ~= nil and pull.draft, pull = if pull then pull.key else nil,
		done = facts.done, total = facts.total,
	}
end

-- The open issues of one repository, grouped by epic and ordered by step.
local function detail(ix: any, slug: string, snapshot: Snapshot): { any }
	local home = snapshot.name
	local numbers = {}
	for n in pairs(snapshot.issues) do table.insert(numbers, n) end
	table.sort(numbers)

	local groups, placed = {}, {}
	local function add(group: any): any
		group.issues = group.issues or {}
		table.insert(groups, group)
		return group
	end
	for _, n in ipairs(numbers) do
		local epic = snapshot.issues[n]
		if epic.total == 0 then continue end
		local row = issueRow(ix, epic, home)
		local live = ix.sessionOf[epic.key] ~= nil
		local group = add({
			id = epic.key, ref = row.ref, title = epic.title, done = epic.done, total = epic.total,
			kind = if live then (if row.pr then "pr" else "wip") elseif row.pr then "orphan" else nil,
			pr = row.pr, draft = row.draft, pull = row.pull, loop = row.loop,
		})
		for _, key in ipairs(epic.children) do
			local child = ix.find(key)
			if child then
				placed[key] = true
				table.insert(group.issues, issueRow(ix, child, home))
			end
		end
	end
	-- Sub-issues of an epic that is closed or lives in another repository.
	local outside: { [string]: any } = {}
	local alone, unsplit = {}, {}
	for _, n in ipairs(numbers) do
		local facts = snapshot.issues[n]
		if facts.total > 0 or placed[facts.key] then continue end
		local row = issueRow(ix, facts, home)
		if facts.parent then
			local key = facts.parent.key
			outside[key] = outside[key] or add({ id = key, ref = shortRef(key, home), title = facts.parent.title,
				done = 0, total = 0, closed = not facts.parent.open })
			table.insert(outside[key].issues, row)
		elseif facts.epic and (row.kind == "split" or row.kind == "wait" or row.kind == "loop") then
			table.insert(unsplit, row)
		else
			table.insert(alone, row)
		end
	end
	if #alone > 0 then add({ id = "alone", title = "Sans epic", done = 0, total = 0, issues = alone }) end
	if #unsplit > 0 then add({ id = "unsplit", title = "Epics à découper", done = 0, total = 0, issues = unsplit }) end

	-- Work no open issue describes. Step 0: under way, outside the order.
	local loose, live = {}, false
	for _, item in ipairs(ix.work[slug] or {}) do
		if item.issue then continue end
		live = true
		table.insert(loose, { id = item.id, repo = home, n = item.pr or 0, ref = "–", title = item.title, step = 0, waits = {},
			kind = if item.pr then "pr" else "wip", pr = item.pr, draft = item.draft, pull = item.pull, done = 0, total = 0 })
	end
	for _, pull in ipairs(ix.pulls[slug]) do
		local known = false
		for _, key in ipairs(pull.closes) do known = known or ix.isOpen(key) end
		if pull.session or known then continue end
		table.insert(loose, { id = pull.key, repo = home, n = pull.n, ref = "–", title = pull.title, step = 0, waits = {},
			kind = "orphan", pr = pull.n, draft = pull.draft, pull = pull.key, done = 0, total = 0 })
	end
	if #loose > 0 then
		table.insert(groups, if live then 1 else #groups + 1,
			{ id = "loose", title = "Sans issue ouverte", done = 0, total = 0, issues = loose })
	end
	for _, group in ipairs(groups) do table.sort(group.issues, byKind) end
	return groups
end

-- What the block shows: every repository, plus the groups of `selected`.
-- `needed` lists the issues of other repositories the order depends on.
local function build(world: World, selected: { string }): any
	local ix = index(world)
	local repos, details = {}, {}
	for _, slug in ipairs(selected) do
		local snapshot = world.snapshots[slug]
		if snapshot then details[slug] = detail(ix, slug, snapshot) end
	end
	for _, slug in ipairs(world.slugs) do
		local snapshot = world.snapshots[slug]
		local ready, orphans = 0, 0
		if snapshot then
			for _, facts in pairs(snapshot.issues) do
				if facts.total == 0 and issueRow(ix, facts, snapshot.name).kind == "ready" then ready += 1 end
			end
			for _, pull in ipairs(ix.pulls[slug]) do
				if not pull.session then orphans += 1 end
			end
		end
		local work = ix.work[slug] or {}
		local orchestrated = world.orchestrators[slug] ~= nil
		local owner, name = string.match(slug, "^(.*)/([^/]+)$")
		table.insert(repos, {
			id = slug, name = name or slug, owner = owner, loaded = snapshot ~= nil,
			orchestrated = orchestrated, free = ix.free[slug] or 0, work = work,
			section = if #work > 0 then 1 elseif orchestrated then 2 else 3,
			ready = ready, orphans = orphans, open = if snapshot then snapshot.open else 0,
		})
	end
	table.sort(repos, function(a, b)
		if a.section ~= b.section then return a.section < b.section end
		local left, right = string.lower(a.name), string.lower(b.name)
		if left ~= right then return left < right end
		return a.id < b.id
	end)
	local sessions = {}
	for key, session in pairs(ix.sessionOf) do sessions[key] = session.id end
	return { repos = repos, details = details, needed = ix.needed, sessions = sessions }
end

return { build = build, issueFacts = issueFacts, pullFacts = pullFacts, slugOf = slugOf, keyOf = keyOf, splitKey = splitKey }
