#!/bin/sh
# Bring the current branch up to date with origin/dev.
#
#   scripts/merge-dev.sh
#
# Any merge conflict stops the script with the merge still open, to be resolved
# and committed as usual. Generated ds-bot bundles are gitignored and built on demand.
set -eu

root="$(git rev-parse --show-toplevel)"
cd "$root"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "merge-dev: commit or stash your changes first" >&2
  exit 1
fi

git fetch origin dev
if ! git merge --no-edit origin/dev; then
  left="$(git diff --name-only --diff-filter=U)"
  if [ -n "$left" ]; then
    echo "merge-dev: resolve these conflicts and commit:" >&2
    echo "$left" >&2
  fi
  exit 1
fi

echo "merge-dev: up to date with origin/dev"
