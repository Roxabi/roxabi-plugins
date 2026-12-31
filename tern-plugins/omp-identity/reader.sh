#!/bin/sh
# Hold the physical directory as cwd while validating and reading it.
# `--open DIR PANE PID PROCSTART OPENTOKEN REFERENCE BINDING` or `... OPENTOKEN history`
# instead creates one empty request file
# `<pane>-<pid>-<procstart>.open-<OPENTOKEN>-<REFERENCE>-<BINDING>` (or `.open-<OPENTOKEN>-history`)
# beside that live pane's record, which must carry the same OPENTOKEN.
open=
code=0
if test "$1" = "--open"; then
  open=1
  code=1
  shift
fi
dir=$1
shift
if test -n "$open"; then
  test "$#" -ge 5 && test "$#" -le 6 && test -n "$dir" || exit 1
  reqpane=$1 reqpid=$2 reqstart=$3 reqopen=$4 reqtoken=$5 reqbinding=${6-}
  for hex in "$reqopen" "$reqbinding"; do
    case $hex in
      '') ;;
      *[!0-9a-f]*) exit 1 ;;
      ????????????????????????????????) ;;
      *) exit 1 ;;
    esac
  done
  test "${#reqopen}" -eq 32 || exit 1
  for value in "$reqpane" "$reqpid"; do
    case $value in [1-9]*) ;; *) exit 1;; esac
  done
  case "$reqpane$reqpid$reqstart" in *[!0-9]*|'') exit 1;; esac
  case $reqstart in ''|*[!0-9]*) exit 1;; esac
  test "${#reqtoken}" -le 10 || exit 1
  case $reqtoken in
    history) test -z "$reqbinding" || exit 1 ;;
    [DR]*[!0-9]*) exit 1 ;;
    [DR][0-9][0-9][0-9]*) test "${#reqbinding}" -eq 32 || exit 1 ;;
    *) exit 1 ;;
  esac
fi
start() {
  test -r "/proc/$1/stat" || return 1
  IFS= read -r stat < "/proc/$1/stat" || return 1
  stat=${stat##*) }
  set -- $stat
  test "$#" -ge 20 || return 1
  shift 19
  case $1 in *[!0-9]*|'') return 1;; esac
  printf '%s' "$1"
}
for pid do
  test -z "$open" || break
  value=$(start "$pid") || continue
  printf 'P %s %s\n' "$pid" "$value"
done
test -n "$dir" || exit 0
unset CDPATH
case "$dir" in
  /*) cd -P / || exit $code; dir=${dir#/} ;;
  *) cd -P . || exit $code ;;
esac
while test -n "$dir"; do
  component=${dir%%/*}
  if test "$component" = "$dir"; then
    dir=
  else
    dir=${dir#*/}
  fi
  case "$component" in
    '') continue ;;
    .|..) exit $code ;;
  esac
  test ! -L "./$component" || exit $code
  cd -P -- "./$component" 2>/dev/null || exit $code
done
owner=$(stat -c '%u' . 2>/dev/null) || exit $code
mode=$(stat -c '%a' . 2>/dev/null) || exit $code
test "$owner" = "$(id -u)" || exit $code
case "$mode" in 700) ;; *) exit $code;; esac
if test -n "$open"; then
  actual=$(start "$reqpid") || exit 1
  test "$actual" = "$reqstart" || exit 1
  record="$reqpane-$reqpid-$reqstart.json"
  test -f "$record" && test ! -L "$record" || exit 1
  test "$(stat -c '%u' "$record" 2>/dev/null)" = "$(id -u)" || exit 1
  contents=$(head -c 16385 -- "$record" | tr '\n\r' '  ') || exit 1
  case $contents in *"$reqopen"*) ;; *) exit 1 ;; esac
  request="$reqpane-$reqpid-$reqstart.open-$reqopen-$reqtoken"
  test -z "$reqbinding" || request="$request-$reqbinding"
  test ! -L "$request" || exit 1
  test ! -e "$request" || exit 0
  umask 077
  set -C
  : > "$request" || exit 1
  exit 0
fi
count=0
for file in *.json; do
  test -f "$file" && test ! -L "$file" || continue
  size=$(stat -c '%s' "$file" 2>/dev/null) || continue
  test "$size" -le 16384 2>/dev/null || continue
  stem=${file%.json}
  pane=${stem%%-*}
  rest=${stem#*-}
  pid=${rest%%-*}
  expected=${rest#*-}
  case "$pane:$pid:$expected" in *[!0-9:]*|:*|*::*|*:) continue;; esac
  actual=$(start "$pid") || continue
  test "$actual" = "$expected" || continue
  printf 'R %s ' "$file"
  head -c 16385 -- "$file" | tr '\n\r' '  '
  printf '\n'
  count=$((count + 1))
  test "$count" -lt 64 || break
done
