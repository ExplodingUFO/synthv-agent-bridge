#!/bin/sh
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
export PATH

if command -v node >/dev/null 2>&1; then
  node "$(dirname "$0")/scripts/setup.mjs" "$@"
  result=$?
else
  echo "Install Node.js 20.10 or later with npm and run Setup again." >&2
  result=1
fi
if [ "$#" -eq 0 ] && [ -t 0 ]; then
  printf 'Press Return to close. '
  read -r answer
fi
exit "$result"
