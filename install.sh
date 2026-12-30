#!/bin/sh
# Read the entire installer before doing any work, including when piped into sh.
(
  set -eu
  umask 077
  fail() { printf '%s\n' "$*" >&2; exit 1; }
  fetch() {
    curl -qfsSL --proto '=https' --proto-redir '=https' --retry 3 \
      --connect-timeout 15 --max-time 300 --output "$2" "$1"
  }
  digest() {
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum < "$1"
    else
      shasum -a 256 < "$1"
    fi
  }

  case "$(uname -s)" in
    Darwin) platform=macos; extension=zip ;;
    Linux) platform=linux; extension=tar.gz ;;
    *) fail 'Use install.ps1 in Windows PowerShell or install.sh on macOS or Linux.' ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    amd64|x86_64) arch=x64 ;;
    *) fail "Unsupported CPU: $(uname -m)" ;;
  esac
  if [ "$platform" = macos ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || :)" = 1 ]; then
    arch=arm64
  fi

  repo=ExplodingUFO/synthv-agent-bridge
  releases="https://github.com/$repo/releases"
  temp=$(mktemp -d "${TMPDIR:-/tmp}/synthv-install.XXXXXXXX")
  trap 'rm -rf "$temp"' EXIT
  trap 'exit 1' HUP INT TERM
  fetch "$releases/latest/download/SHA256SUMS.txt" "$temp/sums"
  suffix="-$platform-$arch.$extension"
  # Resolve the version once, then download that exact release even if latest changes.
  item=$(awk -v suffix="$suffix" '
    NF == 2 && length($1) == 64 && $1 ~ /^[a-f0-9]+$/ &&
    $2 ~ /^synthv-agent-bridge-[0-9]+[.][0-9]+[.][0-9]+-/ &&
    substr($2, length($2)-length(suffix)+1) == suffix {
      version = substr($2, length("synthv-agent-bridge-")+1)
      sub(/-.*/, "", version)
      if ($2 == "synthv-agent-bridge-" version suffix) { print $1, version; n++ }
    } END { if (n != 1) exit 1 }' "$temp/sums") || fail "Expected one $platform $arch package."
  checksum=${item% *}
  version=${item#* }
  file="synthv-agent-bridge-$version$suffix"
  printf 'Installing SynthV Agent Bridge %s (%s %s)\n' "$version" "$platform" "$arch"
  fetch "$releases/download/v$version/$file" "$temp/$file"
  actual=$(digest "$temp/$file")
  [ "${actual%% *}" = "$checksum" ] || fail "SHA-256 mismatch for $file"
  mkdir "$temp/package" "$temp/source"
  tar -xf "$temp/$file" -C "$temp/package"

  # Use the repository's project profiles and shared installer on every OS.
  fetch "https://codeload.github.com/$repo/tar.gz/refs/heads/main" "$temp/source.tar.gz"
  tar -xzf "$temp/source.tar.gz" -C "$temp/source"
  source="$temp/source/synthv-agent-bridge-main"
  app="$temp/package/synthv-agent-bridge"
  "$app/runtime/node" "$source/scripts/install-online.mjs" "$app" "$version" "$checksum"
)
