-- OMP Identity — "Workers" block, one per orchestrator tab.
-- The window half knows sessions, tabs and identities: it sends the rows and moves the blocks.
-- This half keeps the latest rows. On a pick it opens a one-time link, which only wakes the window
-- half of the window that was clicked; that half then asks for that pick and verifies it.
type Row = { id: string, token: string, label: string, detail: string, status: string, tone: string }
type Model = {
	repo: string?, -- nil: no orchestrator in this tab
	shown: string?,
	working: number,
	workers: { Row },
	isolatedWorking: number,
	isolated: { Row },
}
type Pick = { ticket: string, selector: string?, id: string, token: string }
type State = { pane: string, cx: any, model: Model?, sent: string, focus: boolean, pick: Pick? }

local blocks: { [string]: State } = {}
local claims: { [string]: boolean } = {}

local function paneId(pane: number): string
	return string.format("%.0f", pane)
end

local function find(rows: { Row }, id: string?): Row?
	for _, row in ipairs(rows) do
		if row.id == id then return row end
	end
	return nil
end

local function handOver(s: State, cx: any, row: Row, selector: string?)
	local ticket = string.format("%07x%07x", math.random(0, 0xfffffff), math.random(0, 0xfffffff))
	s.pick = { ticket = ticket, selector = selector, id = row.id, token = row.token }
	cx:open("tern-omp-identity://pick/" .. ticket)
end

tern.block.define("workers", {
	init = function(cx, _args, _saved)
		local s: State = { pane = paneId(cx.pane), cx = cx, model = nil, sent = "", focus = false }
		blocks[s.pane] = s
		return s
	end,
	title = function(s)
		return if s.model and s.model.repo then "Workers · " .. #s.model.workers else "Workers"
	end,
	model = function(s, _cx)
		local model: any = if s.model then table.clone(s.model) else { loading = true }
		model.focus, s.focus = s.focus, false -- once: later redraws leave the focus alone
		return model
	end,
	event = function(s, ev, cx)
		local model = s.model
		if type(ev.key) ~= "string" or not model then return end
		local group, id
		if ev.ev == "pick" then
			group, id = string.match(ev.key, "^(%a+):(%d+)$")
		elseif ev.ev == "move" then
			local at = 0
			for i, row in ipairs(model.workers) do
				if row.id == model.shown then at = i end
			end
			local target = model.workers[at + (tonumber(ev.value) or 0)]
			group, id = "workers", if target then target.id else nil
		end
		if group == "workers" then
			local row = find(model.workers, id)
			if not row then return end
			handOver(s, cx, row, s.pane)
			-- The next rows from the window half correct this when it refused the move.
			model.shown = row.id
		elseif group == "isolated" then
			-- An isolated block belongs to no orchestrator: go to its own tab, never move it.
			local row = find(model.isolated, id)
			if row then handOver(s, cx, row, nil) end
		end
	end,
})

tern.on("message", function(ev, _cx)
	local data = ev.data
	if type(data) ~= "table" then return nil end
	if data.op == "claim" and type(data.key) == "string" then
		-- Once per orchestrator session, across windows and window restarts.
		local first = not claims[data.key]
		claims[data.key] = true
		return first
	end
	if data.op == "pick" then
		for _, s in pairs(blocks) do
			local pick = s.pick
			if pick and pick.ticket == data.ticket then
				s.pick = nil
				return pick
			end
		end
		return false
	end
	if data.op == "focus" then
		local s = blocks[data.pane]
		if not s then return false end
		s.focus = true
		s.cx:render()
		return true
	end
	if data.op == "rows" and type(data.model) == "table" then
		local s = blocks[data.pane]
		if not s then return false end
		if s.sent ~= data.signature or (s.model and s.model.shown ~= data.model.shown) then
			s.sent, s.model = data.signature, data.model
			s.cx:render()
		end
		return true
	end
	return nil
end)

tern.on("pane_exited", function(ev, _cx)
	blocks[paneId(ev.pane)] = nil
end)
