#!/bin/bash
# DSH appends bwrap options, then -- and the command. Never interpret
# command arguments as mount options, even when they contain --tmpfs.
mount=$1
shift
for ((i = 1; i <= $#; i++)); do
  [[ ${!i} == -- ]] && break
  next=$((i + 1))
  if [[ ${!i} == --tmpfs && ${!next} == /tmp ]]; then
    exec /usr/bin/bwrap "${@:1:next}" --ro-bind "$mount" "$mount" "${@:next+1}"
  fi
done
exec /usr/bin/bwrap "$@"
