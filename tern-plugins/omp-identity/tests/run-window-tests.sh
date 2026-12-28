#!/bin/sh
# Runs tests/host.luau, tests/board.luau and tests/window.luau in a throwaway headless Tern (Carly's Luau tool).
# Needs an installed `tern`; installs nothing and touches no user window or data.
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
sock=$work/tern.sock
out=$work/out
mkdir -m 700 "$out"
tern serve --control "$sock" --out "$out" >/dev/null 2>&1 &
pid=$!
trap 'tern ctl --control "$sock" quit >/dev/null 2>&1 || kill "$pid" 2>/dev/null; rm -rf "$work"' EXIT
i=0
until tern ctl --control "$sock" ready >/dev/null 2>&1; do
  i=$((i + 1)); test "$i" -lt 50 || { echo 'tern serve did not start' >&2; exit 1; }
  sleep 0.2
done
code="local read = function(p) return tern.fs.read(p, 4194304) end
local reader = read('$here/reader.luau')
local host = loadstring(read('$here/tests/host.luau'))()
local board = loadstring(read('$here/tests/board.luau'))()
local run = loadstring(read('$here/tests/window.luau'))()
return host(reader, read('$here/host.luau'), tern.json) .. '; ' .. board(reader, read('$here/board-rules.luau'), read('$here/board-host.luau'), read('$here/board.luau'), tern.json) .. '; ' .. run(read('$here/window.luau'), tern.json, read('$here/orchestrators.luau'), reader)"
request=$(printf '%s' "$code" | python3 -c 'import json,sys;print(json.dumps({"code": sys.stdin.read()}, separators=(",", ":")))')
tern ctl --control "$sock" carly tool lua "$request" >/dev/null
tern ctl --control "$sock" state | python3 -c '
import json, sys
raw = sys.stdin.read().split("\n[took")[0]
last = json.loads(raw)["carly"]["last_tool"]
print(last["text"])
sys.exit(1 if last["error"] or "identity behavior verified" not in last["text"] else 0)'
