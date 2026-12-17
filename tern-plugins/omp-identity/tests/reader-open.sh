#!/bin/sh
# Checks reader.sh --open: empty private request beside a live pane record, nothing else.
set -eu
reader=$(cd "$(dirname "$0")/.." && pwd)/reader.sh
root=$(mktemp -d); trap 'kill "$pid" 2>/dev/null; rm -rf "$root"' EXIT
dir=$root/panes; mkdir -m 700 "$dir"
sleep 60 &
pid=$!
read -r stat < "/proc/$pid/stat"; stat=${stat##*) }; set -- $stat; shift 19; start=$1
stem=2-$pid-$start
printf '{}' > "$dir/$stem.json"
fail() { echo "FAIL: $1" >&2; exit 1; }
sh "$reader" --open "$dir" 2 "$pid" "$start" D001 || fail 'create decision request'
test -f "$dir/$stem.open-D001" && test ! -s "$dir/$stem.open-D001" || fail 'request is an empty file'
test "$(stat -c %a "$dir/$stem.open-D001")" = 600 || fail 'request mode 0600'
sh "$reader" --open "$dir" 2 "$pid" "$start" history || fail 'create history request'
sh "$reader" --open "$dir" 2 "$pid" "$start" D001 || fail 'repeat is idempotent'
for bad in 'D1' 'D001;x' 'D' '../x' 'history/x' ''; do
  sh "$reader" --open "$dir" 2 "$pid" "$start" "$bad" 2>/dev/null && fail "token accepted: $bad"
done
sh "$reader" --open "$dir" 2 "$pid" 1 D002 2>/dev/null && fail 'stale procStart accepted'
sh "$reader" --open "$dir" 3 "$pid" "$start" D002 2>/dev/null && fail 'pane without record accepted'
ln -s "$root/victim" "$dir/$stem.open-D009"
sh "$reader" --open "$dir" 2 "$pid" "$start" D009 2>/dev/null && fail 'symlink accepted'
test ! -e "$root/victim" || fail 'symlink target written'
chmod 755 "$dir"
sh "$reader" --open "$dir" 2 "$pid" "$start" D003 2>/dev/null && fail 'non-private directory accepted'
echo 'reader --open verified'
