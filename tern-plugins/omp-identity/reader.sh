#!/bin/sh
# Hold the physical directory as cwd while validating and reading it.
dir=$1
shift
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
  value=$(start "$pid") || continue
  printf 'P %s %s\n' "$pid" "$value"
done
test -n "$dir" || exit 0
unset CDPATH
case "$dir" in
  /*) cd -P / || exit 0; dir=${dir#/} ;;
  *) cd -P . || exit 0 ;;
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
    .|..) exit 0 ;;
  esac
  test ! -L "./$component" || exit 0
  cd -P -- "./$component" 2>/dev/null || exit 0
done
owner=$(stat -c '%u' . 2>/dev/null) || exit 0
mode=$(stat -c '%a' . 2>/dev/null) || exit 0
test "$owner" = "$(id -u)" || exit 0
case "$mode" in 700) ;; *) exit 0;; esac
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
