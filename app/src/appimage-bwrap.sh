#!/bin/sh
bwrap=$1
mount=$2
shift 2

# Rotate the original argv once, preserving empty arguments and quoting.
# Bind last so a writable workspace containing the extracted app cannot
# mask its read-only mount. Stop inspecting options at the first --.
options=yes
previous=
private_tmp=no
for arg do
  shift
  if [ "$options" = yes ]; then
    if [ "$arg" = -- ]; then
      options=no
      if [ "$private_tmp" = yes ]; then
        set -- "$@" --ro-bind "$mount" "$mount"
      fi
    elif [ "$previous" = --tmpfs ] && [ "$arg" = /tmp ]; then
      private_tmp=yes
    fi
    previous=$arg
  fi
  set -- "$@" "$arg"
done
exec "$bwrap" "$@"
