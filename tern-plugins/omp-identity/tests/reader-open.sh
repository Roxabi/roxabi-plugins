#!/bin/sh
# Checks reader.sh --open: empty private request beside a live pane record carrying the session token.
set -eu
reader=$(cd "$(dirname "$0")/.." && pwd)/reader.sh
root=$(mktemp -d)
sleep 60 &
pid=$!
trap 'kill "$pid" 2>/dev/null; rm -rf "$root"' EXIT
dir=$root/panes; mkdir -m 700 "$dir"
read -r stat < "/proc/$pid/stat"; stat=${stat##*) }; set -- $stat; shift 19; start=$1
tok=11111111111111111111111111111111
bind=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
stem=2-$pid-$start
printf '{"openToken":"%s"}' "$tok" > "$dir/$stem.json"
fail() { echo "FAIL: $1" >&2; exit 1; }
open() { sh "$reader" --open "$dir" "$@" 2>/dev/null; }
open 2 "$pid" "$start" "$tok" D001 "$bind" || fail 'create decision request'
req=$dir/$stem.open-$tok-D001-$bind
test -f "$req" && test ! -s "$req" || fail 'request is an empty file'
test "$(stat -c %a "$req")" = 600 || fail 'request mode 0600'
open 2 "$pid" "$start" "$tok" R001 "$bind" || fail 'create omp-oversight request'
test -f "$dir/$stem.open-$tok-R001-$bind" || fail 'omp-oversight request name'
open 2 "$pid" "$start" "$tok" history || fail 'create history request'
test -f "$dir/$stem.open-$tok-history" || fail 'history request name'
open 2 "$pid" "$start" "$tok" D001 "$bind" || fail 'repeat is idempotent'
open 2 "$pid" "$start" 22222222222222222222222222222222 history && fail 'wrong session token accepted'
open 2 "$pid" "$start" "$tok" D001 && fail 'decision without binding accepted'
open 2 "$pid" "$start" "$tok" history "$bind" && fail 'history with binding accepted'
open 2 "$pid" "$start" "$tok" D001 AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA && fail 'uppercase binding accepted'
open 2 "$pid" "$start" short history && fail 'short token accepted'
for bad in 'D1' 'D001;x' 'D' 'R' 'RD001' '../x' 'history/x' ''; do
  open 2 "$pid" "$start" "$tok" "$bad" "$bind" && fail "token accepted: $bad"
done
open 2 "$pid" 1 "$tok" history && fail 'stale procStart accepted'
open 3 "$pid" "$start" "$tok" history && fail 'pane without record accepted'
ln -s "$root/victim" "$dir/$stem.open-$tok-D009-$bind"
open 2 "$pid" "$start" "$tok" D009 "$bind" && fail 'symlink accepted'
test ! -e "$root/victim" || fail 'symlink target written'
chmod 755 "$dir"
open 2 "$pid" "$start" "$tok" history && test ! -e "$dir/$stem.open-$tok-history2" || true
rm -f "$dir/$stem.open-$tok-history"
open 2 "$pid" "$start" "$tok" history && fail 'non-private directory accepted'
echo 'reader --open verified'
