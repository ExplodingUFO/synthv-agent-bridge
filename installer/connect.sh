#!/bin/sh
# Install, then register the server in a separate process.
(
  set -eu
  umask 077
  action=${1:-connect}
  case "$(uname -s)" in
    Darwin) data="$HOME/Library/Application Support" ;;
    Linux) data=${XDG_DATA_HOME:-"$HOME/.local/share"} ;;
    *) echo 'Use connect.ps1 on Windows.' >&2; exit 1 ;;
  esac
  root=${SYNTHV_AGENT_HOME:-"$data/synthv-agent-bridge"}
  node="$root/current/runtime/node"
  manager="$root/current/installer/manage.mjs"
  case "$action" in
    connect|upgrade)
      if [ "$action" = upgrade ] || [ ! -f "$manager" ] || [ ! -x "$node" ]; then
        tmp=$(mktemp -d "${TMPDIR:-/tmp}/synthv-setup.XXXXXXXX")
        trap 'rm -rf "$tmp"' EXIT
        curl -qfsSL --proto '=https' --proto-redir '=https' --retry 3 --max-time 60 \
          https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/install.sh -o "$tmp/setup.sh"
        SYNTHV_AGENT_HOME="$root" SYNTHV_AGENT_SKIP_PROJECT=1 sh "$tmp/setup.sh"
      fi
      action=connect ;;
    status|disconnect|uninstall)
      if [ ! -f "$manager" ]; then echo 'No managed installation.'; exit 0; fi ;;
    *) echo 'Choose connect, upgrade, status, disconnect or uninstall.' >&2; exit 1 ;;
  esac
  "$node" "$manager" "$action"
)
