#!/usr/bin/env bash
# Better Claude Code Review: install or update.
#
#   curl -fsSL https://github.com/BE-Code/Better-Claude-Code-Review/releases/latest/download/install.sh | bash
#   curl -fsSL https://github.com/BE-Code/Better-Claude-Code-Review/releases/download/v1.2.0/install.sh | bash -s -- v1.2.0
#
# Usage: install.sh [vX.Y.Z] [--insiders] [--dry-run] [--yes]
#
# With no version it installs the latest release. It downloads that release's
# bundle (claude-review-X.Y.Z.tar.gz: the .vsix, install.js, uninstall.js,
# hook.js, README.md, LICENSE) to a temporary folder and runs install.js from it, which
# does the actual work and is safe to run over an earlier install. The options
# are passed on to install.js.
#
# Needs curl, tar and Node.js 18 or later (Claude Code runs the hook with Node,
# and install.js edits the JSON-with-comments config files with it).
#
# For tests: CLAUDE_REVIEW_API_URL and CLAUDE_REVIEW_DOWNLOAD_URL replace the
# GitHub URLs (file:// works). CLAUDE_REVIEW_UPDATE_RESULT names a file that
# gets the outcome as JSON; the extension's "Update now" sets it.

set -euo pipefail

REPO="BE-Code/Better-Claude-Code-Review"
NAME="Better Claude Code Review"

# Everything is inside main, called on the last line: when this script is piped
# into bash, bash has read all of it before anything runs.
main() {
  local api_url="${CLAUDE_REVIEW_API_URL:-https://api.github.com/repos/${REPO}/releases/latest}"
  local download_url="${CLAUDE_REVIEW_DOWNLOAD_URL:-https://github.com/${REPO}/releases/download}"
  local result_file="${CLAUDE_REVIEW_UPDATE_RESULT:-}"
  local tag=""
  local pass=()

  while [ $# -gt 0 ]; do
    case "$1" in
      -h | --help)
        if [ -f "${BASH_SOURCE[0]:-}" ]; then
          sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
        else
          echo "Usage: install.sh [vX.Y.Z] [--insiders] [--dry-run] [--yes]"
          echo "Installs or updates ${NAME} from https://github.com/${REPO}/releases (the latest release if no version is given)."
        fi
        return 0
        ;;
      --insiders | --dry-run | --yes | -y) pass+=("$1") ;;
      v[0-9]* | [0-9]*)
        if [ -n "$tag" ]; then fail "More than one version given: $tag and $1."; fi
        tag="v${1#v}"
        ;;
      *) fail "Unknown argument: $1 (expected a version like v1.2.0, or --insiders, --dry-run, --yes)." ;;
    esac
    shift
  done

  local tool
  for tool in curl tar node; do
    command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed or not on PATH. Install it and run again."
  done
  local node_major
  node_major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "$node_major" -lt 18 ] 2>/dev/null; then
    fail "Node.js 18 or later is needed (found $(node --version 2>/dev/null || echo 'none'))."
  fi

  if [ -z "$tag" ]; then
    echo "Looking up the latest release of ${NAME}..."
    local latest
    latest="$(curl -fsSL -H 'Accept: application/vnd.github+json' -H 'User-Agent: claude-review-installer' "$api_url")" \
      || fail "Could not reach ${api_url}. Check your connection, or pass a version (install.sh v1.2.0)."
    tag="$(printf '%s' "$latest" | node -e '
      let s = "";
      process.stdin.on("data", (d) => (s += d)).on("end", () => {
        try {
          const t = JSON.parse(s).tag_name;
          if (typeof t === "string") process.stdout.write(t);
        } catch {}
      });')" || true
    [ -n "$tag" ] || fail "The GitHub API answer had no tag_name (rate limited?). Pass a version instead: install.sh v1.2.0"
  fi
  # The tag ends up in URLs and file names: accept only vMAJOR.MINOR.PATCH with an optional pre-release.
  local tag_re='^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
  if ! [[ "$tag" =~ $tag_re ]]; then
    fail "Not a release version: $tag (expected vMAJOR.MINOR.PATCH, like v1.2.0)."
  fi
  local version="${tag#v}"
  local bundle="claude-review-${version}"

  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/claude-review-install.XXXXXX")"
  echo "Downloading ${NAME} ${tag}..."
  curl -fsSL -o "${WORK_DIR}/${bundle}.tar.gz" "${download_url}/${tag}/${bundle}.tar.gz" \
    || fail "Could not download ${download_url}/${tag}/${bundle}.tar.gz. Is ${tag} a published release?"
  tar -xzf "${WORK_DIR}/${bundle}.tar.gz" -C "$WORK_DIR" || fail "Could not unpack ${bundle}.tar.gz."
  [ -f "${WORK_DIR}/${bundle}/install.js" ] || fail "${bundle}.tar.gz does not contain ${bundle}/install.js."

  if [ -n "$result_file" ]; then pass+=(--result-file "$result_file"); fi
  # install.js may ask questions. When this script is piped into bash, its
  # standard input is the script itself, so read answers from the terminal.
  local input=/dev/null
  if [ -t 0 ]; then
    input=/dev/stdin
  elif (: </dev/tty) 2>/dev/null; then
    input=/dev/tty
  fi
  echo "Installing ${NAME} ${tag}..."
  echo ""
  node "${WORK_DIR}/${bundle}/install.js" ${pass[@]+"${pass[@]}"} <"$input" || exit $?
}

fail() {
  echo "install.sh: $*" >&2
  exit 1
}

WORK_DIR=""
on_exit() {
  local status=$?
  if [ -n "$WORK_DIR" ]; then rm -rf "$WORK_DIR"; fi
  # install.js writes the result itself; this covers failures before it ran.
  if [ "$status" -ne 0 ] && [ -n "${CLAUDE_REVIEW_UPDATE_RESULT:-}" ] && [ ! -e "${CLAUDE_REVIEW_UPDATE_RESULT}" ]; then
    printf '{"ok":false,"error":"install.sh exited with status %s"}\n' "$status" >"${CLAUDE_REVIEW_UPDATE_RESULT}" 2>/dev/null || true
  fi
  if [ "$status" -ne 0 ]; then echo "install.sh: failed (exit status ${status})." >&2; fi
}
trap on_exit EXIT

main "$@"
