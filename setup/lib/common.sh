#!/usr/bin/env bash
# Private runtime implementation of the versioned setup package.
set -euo pipefail

AGENT_SETUP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
: "${AGENT_REPO_ROOT:?Pass the repository root to run.sh}"
AGENT_REPO_ROOT="$(cd "$AGENT_REPO_ROOT" && pwd -P)"
export AGENT_REPO_ROOT
AGENT_SETUP_HOME="${AGENT_SETUP_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/astrale-agent-setup}"
AGENT_BIN="$AGENT_SETUP_HOME/bin"
AGENT_TOOLS="$AGENT_SETUP_HOME/tools"
# Tool downloads are shared; activation belongs to this checkout, not the last
# repository that happened to prepare a different pinned runtime.
agent_sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi; }
AGENT_CHECKOUT_KEY="$(printf '%s' "$AGENT_REPO_ROOT" | agent_sha256 | cut -d ' ' -f 1)"
AGENT_BIN="$AGENT_SETUP_HOME/checkouts/$AGENT_CHECKOUT_KEY/bin"
AGENT_ENV_FILE="$AGENT_SETUP_HOME/checkouts/$AGENT_CHECKOUT_KEY/env.sh"
export AGENT_SETUP_HOME AGENT_BIN AGENT_TOOLS
# Local checks inspect the caller's tools; never shadow them with a managed install.
export AGENT_SETUP_TOOLS="${AGENT_SETUP_TOOLS:-install}"
case "$AGENT_SETUP_TOOLS" in
  install) export PATH="$AGENT_BIN:$AGENT_TOOLS/bin:${BUN_INSTALL:-$HOME/.bun}/bin:$PATH" ;;
  check) export COREPACK_ENABLE_NETWORK=0 npm_config_manage_package_manager_versions=false ;;
  *) printf 'AGENT_SETUP_TOOLS must be check or install\n' >&2; exit 1 ;;
esac
export CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1

agent_log() { printf '[agent-setup] %s\n' "$*"; }
agent_die() { printf '[agent-setup] ERROR: %s\n' "$*" >&2; exit 1; }

# Hash preparation inputs, not HEAD: ordinary source edits must not reinstall.
# Git supplies tracked and non-ignored new files, including dirty manifest edits.
# No Node/pnpm is needed here: this runs before the first runtime installation.
agent_setup_fingerprint() {
  (
    cd "$AGENT_REPO_ROOT"
    cat "$AGENT_SETUP_DIR/package.json"
    if declare -F repo_fingerprint >/dev/null; then repo_fingerprint; fi
    printf '\0%s\0%s\0%s\0%s\0' "$AGENT_SETUP_BROWSER" "$AGENT_SETUP_ASTRALE_CLI" "${AGENT_SETUP_ELECTRON:-1}" "${AGENT_SETUP_CHECKOUT:-pinned}"
    git ls-files --cached --others --exclude-standard -z -- \
      'scripts/setup/**' 'package.json' '**/package.json' \
      'pnpm-lock.yaml' '**/pnpm-lock.yaml' 'pnpm-workspace.yaml' '**/pnpm-workspace.yaml' \
      '.npmrc' '**/.npmrc' '.pnpmfile.cjs' '**/.pnpmfile.cjs' \
      '.nvmrc' '.node-version' '.bun-version' '**/.bun-version' \
      'bun.lock' '**/bun.lock' 'bun.lockb' '**/bun.lockb' \
      'patches/**' '**/patches/**' '.gitmodules' '.claude/settings.json' |
      while IFS= read -r -d '' file; do
        printf '%s\0' "$file"
        if [[ -f "$file" ]]; then cat "$file"; else printf 'missing'; fi
        printf '\0'
      done
  ) | if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi |
    cut -d ' ' -f 1
}

agent_load_config() {
  local configuration="$AGENT_REPO_ROOT/scripts/setup/repo.sh" name
  [[ -f "$configuration" ]] || agent_die "Missing repository configuration: $configuration"
  # shellcheck source=/dev/null
  source "$configuration"
  export AGENT_SETUP_CHECKOUT="${AGENT_SETUP_CHECKOUT:-pinned}"
  case "$AGENT_SETUP_CHECKOUT" in
    pinned|live) ;;
    *) agent_die "AGENT_SETUP_CHECKOUT must be pinned or live (got: $AGENT_SETUP_CHECKOUT)" ;;
  esac
  export AGENT_SETUP_ELECTRON="${AGENT_SETUP_ELECTRON:-1}"
  for name in AGENT_SETUP_BROWSER AGENT_SETUP_ASTRALE_CLI AGENT_SETUP_ELECTRON; do
    case "${!name:-}" in
      0|1) export "${name?}" ;;
      *) agent_die "$name must be 0 or 1 (got: ${!name:-unset})" ;;
    esac
  done
}

agent_resolve_harnesses() {
  # Local skills remain user-managed, independently of the selected agent.
  if [[ "$AGENT_SETUP_TOOLS" == check ]]; then export AGENT_HARNESSES=; return; fi
  local requested="${AGENT_HARNESSES:-}" harness codex=0 claude=0
  local -a targets
  if [[ -z "$requested" ]]; then
    if command -v codex >/dev/null 2>&1; then codex=1; fi
    if command -v claude >/dev/null 2>&1; then claude=1; fi
  else
    [[ "$requested" != *$'\n'* ]] || agent_die 'AGENT_HARNESSES must be a single-line list'
    read -r -a targets <<< "${requested//,/ }"
    for harness in "${targets[@]-}"; do
      case "$harness" in
        codex) codex=1 ;;
        claude) claude=1 ;;
        *) agent_die "Unknown AGENT_HARNESSES target: $harness (expected codex or claude)" ;;
      esac
    done
    [[ "$codex$claude" != 00 ]] || agent_die 'AGENT_HARNESSES contains no valid target'
  fi
  AGENT_HARNESSES=''
  [[ "$codex" == 0 ]] || AGENT_HARNESSES=codex
  [[ "$claude" == 0 ]] || AGENT_HARNESSES="${AGENT_HARNESSES:+$AGENT_HARNESSES,}claude"
  export AGENT_HARNESSES
}

agent_check_repo() {
  command -v git >/dev/null 2>&1 || agent_die 'Git is required to validate the checkout before setup'
  [[ "$(git -C "$AGENT_REPO_ROOT" rev-parse --show-toplevel)" == "$AGENT_REPO_ROOT" ]] ||
    agent_die "Not a standalone Git checkout root: $AGENT_REPO_ROOT"
  [[ -f "$AGENT_REPO_ROOT/package.json" ]] || agent_die 'Missing package.json'
  agent_node_version >/dev/null
}

# Print the explicit package paths declared by the checkout's pnpm-workspace.yaml.
# Preflight runs before Node/Bun installation, so this parses with awk only and
# rejects syntax it cannot classify (globs, exclusions, flow lists, duplicates).
agent_workspace_packages() {
  local label="$1"
  [[ -f "$AGENT_REPO_ROOT/pnpm-workspace.yaml" ]] || agent_die "Incomplete $label checkout: missing pnpm-workspace.yaml"
  awk '
    function invalid() { failed = 1; exit 1 }
    /^[[:space:]]*(#|$)/ { next }
    /^packages:[[:space:]]*(#.*)?$/ {
      if (seen) invalid()
      seen = 1; packages = 1; next
    }
    /^packages:/ { invalid() }
    /^[^[:space:]]/ { packages = 0 }
    !packages { next }
    {
      line = $0
      if (line !~ /^[[:space:]]+-[[:space:]]+/) invalid()
      sub(/^[[:space:]]+-[[:space:]]+/, "", line)
      sub(/[[:space:]]+#.*$/, "", line)
      sub(/[[:space:]]+$/, "", line)
      if (line ~ /^\047.*\047$/ || line ~ /^".*"$/) line = substr(line, 2, length(line) - 2)
      if (line !~ /^[[:alnum:]_.-]+(\/[[:alnum:]_.-]+)*$/) invalid()
      if (paths[line]++) invalid()
      if (line ~ /(^|\/)\.\.?($|\/)/) invalid()
      print line
    }
    END { if (failed || !seen) exit 1 }
  ' "$AGENT_REPO_ROOT/pnpm-workspace.yaml" || agent_die "$label setup requires explicit workspace package paths"
}

agent_system_install() {
  [[ "$AGENT_SETUP_TOOLS" != check ]] || agent_die "Install these system dependencies on your machine: $*"
  if [[ "$(uname -s)" != Linux ]] || ! command -v apt-get >/dev/null 2>&1; then
    agent_die "Install these system dependencies, then retry: $*"
  fi
  local elevate=()
  if [[ "$(id -u)" != 0 ]]; then
    if ! command -v sudo >/dev/null 2>&1 || ! sudo -n true; then
      agent_die "Installing system dependencies requires root or passwordless sudo: $*"
    fi
    elevate=(sudo -n)
  fi
  "${elevate[@]}" apt-get update -qq
  "${elevate[@]}" env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"
}

agent_bootstrap_system() {
  if [[ "$AGENT_SETUP_TOOLS" == check ]]; then
    command -v git >/dev/null || agent_die "Install Git on your machine"
    return
  fi
  local command_name missing=0
  for command_name in curl git tar gzip unzip; do
    command -v "$command_name" >/dev/null 2>&1 || missing=1
  done
  if [[ "$missing" == 1 ]]; then
    agent_system_install ca-certificates curl git tar gzip unzip
  fi
  if [[ "$(uname -s)" == Linux ]] &&
    { ! command -v make >/dev/null 2>&1 || ! command -v c++ >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; }; then
    agent_system_install build-essential python3
  fi
  mkdir -p "$AGENT_BIN" "$AGENT_TOOLS"
}

agent_link() {
  [[ "$AGENT_SETUP_TOOLS" != check ]] || return 0
  local target="$1" name="$2"
  [[ "$target" == "$AGENT_BIN/$name" ]] && return 0
  [[ -x "$target" ]] || agent_die "Not executable: $target"
  mkdir -p "$AGENT_BIN"
  ln -sfn "$target" "$AGENT_BIN/$name"
  hash -r
}

agent_node_version() {
  local version
  [[ -f "$AGENT_REPO_ROOT/.nvmrc" ]] || agent_die "Missing .nvmrc in $AGENT_REPO_ROOT"
  version="$(tr -d '[:space:]' < "$AGENT_REPO_ROOT/.nvmrc")"
  version="${version#v}"
  [[ "$version" =~ ^26\.[0-9]+\.[0-9]+$ ]] ||
    agent_die ".nvmrc must declare an exact Node 26 version (got: $version)"
  if [[ -f "$AGENT_REPO_ROOT/.node-version" ]]; then
    local other
    other="$(tr -d '[:space:]' < "$AGENT_REPO_ROOT/.node-version")"
    [[ "${other#v}" == "$version" ]] || agent_die ".node-version disagrees with .nvmrc"
  fi
  printf '%s\n' "$version"
}

agent_ensure_node() {
  local version actual os arch destination archive temporary checksum
  version="$(agent_node_version)"
  if [[ "$AGENT_SETUP_TOOLS" == check ]]; then
    [[ "$(node --version 2>/dev/null || true)" == "v$version" ]] || agent_die "Activate Node $version on your machine, then rerun setup"
    return
  fi
  actual="$(node --version 2>/dev/null || true)"
  if [[ "$actual" == "v$version" ]] && npm --version >/dev/null 2>&1; then
    agent_link "$(command -v node)" node
    agent_link "$(command -v npm)" npm
    agent_log "Reusing Node $actual"
    return
  fi
  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) agent_die "Unsupported operating system for Node" ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) arch=x64 ;;
    arm64|aarch64) arch=arm64 ;;
    *) agent_die "Unsupported architecture for Node" ;;
  esac
  destination="$AGENT_SETUP_HOME/node/node-v$version-$os-$arch"
  if [[ "$("$destination/bin/node" --version 2>/dev/null || true)" != "v$version" ]] ||
    ! PATH="$destination/bin:$PATH" "$destination/bin/npm" --version >/dev/null 2>&1; then
    agent_log "Installing Node $version"
    archive="node-v$version-$os-$arch.tar.gz"
    temporary="$(mktemp -d)"
    # A failed download never replaces a working runtime.
    (
      trap 'rm -rf "$temporary"' EXIT
      cd "$temporary"
      curl --fail --location --silent --show-error --retry 2 "https://nodejs.org/dist/v$version/$archive" -o "$archive"
      curl --fail --location --silent --show-error --retry 2 "https://nodejs.org/dist/v$version/SHASUMS256.txt" -o SHASUMS256.txt
      checksum="$(awk -v file="$archive" '$2 == file { print $1 }' SHASUMS256.txt)"
      [[ "$checksum" =~ ^[a-f0-9]{64}$ ]] || agent_die "Missing Node archive checksum"
      if command -v sha256sum >/dev/null 2>&1; then
        printf '%s  %s\n' "$checksum" "$archive" | sha256sum -c -
      else
        printf '%s  %s\n' "$checksum" "$archive" | shasum -a 256 -c -
      fi
      tar -xzf "$archive"
      [[ "$("node-v$version-$os-$arch/bin/node" --version)" == "v$version" ]] || agent_die "Downloaded Node is unusable"
      mkdir -p "$(dirname "$destination")"
      rm -rf "$destination"
      mv "node-v$version-$os-$arch" "$destination"
    )
  fi
  agent_link "$destination/bin/node" node
  agent_link "$destination/bin/npm" npm
  [[ "$(node --version)" == "v$version" ]] || agent_die "Node version remains incorrect"
  npm --version >/dev/null
}

agent_npm_install() {
  [[ "$AGENT_SETUP_TOOLS" != check ]] || agent_die "Tool installation disabled; prepare the required tools on your machine"
  local prefix="$1"
  shift
  # Browser downloads belong to setup_browser_tools.sh, including transitive postinstalls.
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 PUPPETEER_SKIP_DOWNLOAD=true \
    npm install --global --prefix "$prefix" --no-audit --no-fund "$@"
}

agent_ensure_bun_version() {
  local version="$1" name="$2" prefix
  if [[ "$("$name" --version 2>/dev/null || true)" != "$version" ]]; then
    [[ "$AGENT_SETUP_TOOLS" != check ]] || agent_die "Activate Bun $version locally as $name"
    prefix="$AGENT_SETUP_HOME/bun/$version"
    if [[ "$("$prefix/bin/bun" --version 2>/dev/null || true)" != "$version" ]]; then
      agent_npm_install "$prefix" "bun@$version"
    fi
    agent_link "$prefix/bin/bun" "$name"
  elif [[ "$AGENT_SETUP_TOOLS" != check ]]; then
    agent_link "$(command -v "$name")" "$name"
  fi
  [[ "$("$name" --version)" == "$version" ]] || agent_die "Incorrect Bun version for $name"
}

agent_ensure_bun() {
  if [[ -f "$AGENT_REPO_ROOT/.bun-version" ]]; then
    local version
    version="$(tr -d '[:space:]' < "$AGENT_REPO_ROOT/.bun-version")"
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || agent_die 'Invalid .bun-version'
    agent_ensure_bun_version "$version" bun
    return
  fi
  if [[ "$AGENT_SETUP_TOOLS" == check ]]; then
    [[ "$(bun --version 2>/dev/null || true)" == 1.4.4 ]] || agent_die "Activate Bun 1.4.4 locally"
    return
  fi
  if [[ "$(bun --version 2>/dev/null || true)" == 1.4.4 ]]; then
    agent_link "$(command -v bun)" bun
    agent_log "Reusing Bun $(bun --version)"
    return
  fi
  agent_log "Installing Bun 1.4.4"
  agent_npm_install "$AGENT_SETUP_HOME/bun" bun@1.4.4
  agent_link "$AGENT_SETUP_HOME/bun/bin/bun" bun
  [[ "$(bun --version)" == 1.4.4 ]] || agent_die 'Incorrect Bun after preparation'
}

agent_ensure_cli() {
  local name="$1" package="$2"
  if [[ "$AGENT_SETUP_TOOLS" == check ]]; then
    "$name" --version >/dev/null 2>&1 || agent_die "Install $package on your machine, then rerun setup"
    return
  fi
  if "$name" --version >/dev/null 2>&1; then
    agent_link "$(command -v "$name")" "$name"
    agent_log "Reusing $name"
  else
    agent_log "Installing $package@latest"
    agent_npm_install "$AGENT_TOOLS" "$package@latest"
    agent_link "$AGENT_TOOLS/bin/$name" "$name"
  fi
  "$name" --version >/dev/null || agent_die "$name is unusable after installation"
}

agent_pnpm_version() {
  node - "$AGENT_REPO_ROOT/package.json" <<'NODE'
const fs = require('node:fs');
const value = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).packageManager;
const match = /^pnpm@(\d+\.\d+\.\d+)(?:\+sha\d+\.[a-f0-9]+)?$/.exec(value ?? '');
if (!match) throw new Error('package.json#packageManager must declare an exact pnpm version');
console.log(match[1]);
NODE
}

agent_ensure_pnpm() {
  local version prefix
  version="$(agent_pnpm_version)"
  # Disable pnpm's implicit version download: this function owns activation and verification.
  export npm_config_manage_package_manager_versions=false
  if [[ "$AGENT_SETUP_TOOLS" == check ]]; then
    [[ "$(pnpm --version 2>/dev/null || true)" == "$version" ]] || agent_die "Activate pnpm $version on your machine, then rerun setup"
    return
  fi
  if [[ "$(pnpm --version 2>/dev/null || true)" != "$version" ]]; then
    prefix="$AGENT_SETUP_HOME/pnpm/$version"
    if [[ "$("$prefix/bin/pnpm" --version 2>/dev/null || true)" != "$version" ]]; then
      agent_log "Installing pnpm $version"
      agent_npm_install "$prefix" "pnpm@$version"
    fi
    agent_link "$prefix/bin/pnpm" pnpm
  else
    agent_link "$(command -v pnpm)" pnpm
  fi
  [[ "$(pnpm --version)" == "$version" ]] || agent_die "pnpm version remains incorrect (expected $version)"
  agent_log "Verified pnpm $version in $AGENT_REPO_ROOT"
}

agent_playwright_module() {
  node "$AGENT_SETUP_DIR/lib/browser-check.cjs" module "$(command -v playwright)"
}

agent_select_browser() {
  export AGENT_BROWSER_SOCKET_DIR="${AGENT_BROWSER_SOCKET_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/astrale-browser-sockets}"
  export AGENT_PLAYWRIGHT_MODULE
  AGENT_PLAYWRIGHT_MODULE="$(agent_playwright_module)"
  export AGENT_BROWSER_EXECUTABLE_PATH
  # Claude Cloud: preserve an explicit cache such as /opt/pw-browsers. Common: also reuse
  # Playwright's default cache when it already contains the matching executable.
  AGENT_BROWSER_EXECUTABLE_PATH="$(node "$AGENT_SETUP_DIR/lib/browser-check.cjs" executable)"
  if [[ -z "${PLAYWRIGHT_BROWSERS_PATH+x}" && ! -x "$AGENT_BROWSER_EXECUTABLE_PATH" ]]; then
    export PLAYWRIGHT_BROWSERS_PATH="$AGENT_SETUP_HOME/browsers"
    AGENT_BROWSER_EXECUTABLE_PATH="$(node "$AGENT_SETUP_DIR/lib/browser-check.cjs" executable)"
  fi
  export CHROME_DEVTOOLS_EXECUTABLE_PATH="$AGENT_BROWSER_EXECUTABLE_PATH"
}

agent_check_browser() {
  node "$AGENT_SETUP_DIR/lib/browser-check.cjs" "$1"
}

agent_skill_directory() {
  case "$1" in
    codex) printf '%s/.agents/skills\n' "$HOME" ;;
    claude) printf '%s/skills\n' "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" ;;
    *) agent_die "Unsupported skills target: $1" ;;
  esac
}

agent_check_skill() {
  local harness="$1" name="$2" project_skills
  case "$harness" in
    codex) project_skills="$AGENT_REPO_ROOT/.agents/skills" ;;
    claude) project_skills="$AGENT_REPO_ROOT/.claude/skills" ;;
    *) agent_die "Unsupported skills target: $harness" ;;
  esac
  node "$AGENT_SETUP_DIR/lib/skill-check.cjs" "$project_skills/$name" "$name" ||
    node "$AGENT_SETUP_DIR/lib/skill-check.cjs" "$(agent_skill_directory "$harness")/$name" "$name"
}

agent_ensure_skill() {
  [[ "$AGENT_SETUP_TOOLS" != check ]] || return 0
  local agent="$1" source="$2" name="$3" destination skills_target
  destination="$(agent_skill_directory "$agent")/$name"
  if agent_check_skill "$agent" "$name"; then
    agent_log "Reusing $name skill for $agent"
    return
  fi
  agent_ensure_cli skills skills
  skills_target="$agent"
  [[ "$agent" != claude ]] || skills_target='claude-code'
  skills add "$source" --skill "$name" --agent "$skills_target" --global --copy --yes
  node "$AGENT_SETUP_DIR/lib/skill-check.cjs" "$destination" "$name" ||
    agent_die "Skill $name for $agent is missing or incomplete after installation"
}

# Single definition of the line that loads env.sh, so every writer can detect its own past work.
agent_environment_reference() {
  printf 'case "$PWD/" in %q/*) [ ! -f %q ] || . %q ;; esac # Astrale agent setup\n' "${AGENT_SETUP_CODEX_SCOPE:-$AGENT_REPO_ROOT}" "$AGENT_ENV_FILE" "$AGENT_ENV_FILE"
}

agent_persist_environment() {
  # A local worktree must not rewrite machine-wide paths, profiles or agent skills.
  [[ "$AGENT_SETUP_TOOLS" != check ]] || return 0
  mkdir -p "$(dirname "$AGENT_ENV_FILE")"
  local file line temporary name
  temporary="$(mktemp "$AGENT_SETUP_HOME/env.XXXXXX")"
  {
    printf '# Generated by Astrale setup: activation paths and non-secret tool selections.\n'
    if declare -F repo_environment >/dev/null; then repo_environment; fi
    printf 'export AGENT_SETUP_HOME=%q\n' "$AGENT_SETUP_HOME"
    if [[ -n "${AGENT_SETUP_CODEX_SCOPE:-}" ]]; then
      for name in XDG_CACHE_HOME XDG_DATA_HOME npm_config_cache ASTRALE_HOME; do
        if [[ -v "$name" ]]; then printf 'export %s=%q\n' "$name" "${!name}"; fi
      done
    fi
    # shellcheck disable=SC2016 # Expand PATH in the future shell, never capture the setup shell.
    printf 'case ":${PATH:-}:" in *:%q:*) ;; *) export PATH=%q:%q:"$PATH" ;; esac\n' "$AGENT_BIN" "$AGENT_BIN" "$AGENT_TOOLS/bin"
    if [[ -n "${AGENT_PLAYWRIGHT_MODULE:-}" && -n "${AGENT_BROWSER_EXECUTABLE_PATH:-}" ]]; then
      if [[ -n "${PLAYWRIGHT_BROWSERS_PATH+x}" ]]; then
        printf 'export PLAYWRIGHT_BROWSERS_PATH=%q\n' "$PLAYWRIGHT_BROWSERS_PATH"
      else
        # A reused browser in Playwright's default cache must keep using that default.
        printf 'unset PLAYWRIGHT_BROWSERS_PATH\n'
      fi
      printf 'export AGENT_BROWSER_EXECUTABLE_PATH=%q\n' "$AGENT_BROWSER_EXECUTABLE_PATH"
      if [[ -n "${AGENT_BROWSER_SOCKET_DIR:-}" ]]; then
        printf 'export AGENT_BROWSER_SOCKET_DIR=%q\n' "$AGENT_BROWSER_SOCKET_DIR"
      fi
      printf 'export CHROME_DEVTOOLS_EXECUTABLE_PATH=%q\n' "${CHROME_DEVTOOLS_EXECUTABLE_PATH:-$AGENT_BROWSER_EXECUTABLE_PATH}"
      printf 'export AGENT_PLAYWRIGHT_MODULE=%q\n' "$AGENT_PLAYWRIGHT_MODULE"
    fi
    if [[ -n "${AGENT_SETUP_CODEX_SCOPE:-}" ]]; then
      printf 'export AGENT_SETUP_ACTIVE_ENV=%q\n' "$AGENT_ENV_FILE"
    fi
  } > "$temporary"
  mv "$temporary" "$AGENT_ENV_FILE"
  line="$(agent_environment_reference)"
  if [[ -n "${AGENT_SETUP_CODEX_SCOPE:-}" ]]; then
    temporary="$(mktemp "$AGENT_SETUP_HOME/bash-env.XXXXXX")"
    {
      # Child shells inherit activation and can keep explicit tool overrides.
      # shellcheck disable=SC2016
      printf 'if [[ "${AGENT_SETUP_ACTIVE_ENV:-}" != %q ]]; then\n  %s\nfi\n' "$AGENT_ENV_FILE" "$line"
    } > "$temporary"
    mv "$temporary" "$AGENT_SETUP_HOME/bash-env.sh"
  fi
  for file in "$HOME/.profile" "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.bashrc" "$HOME/.zprofile" "$HOME/.zshrc"; do
    # Keep the existing Bash login chain; a new .bash_profile would shadow .profile.
    if [[ "$file" == "$HOME/.bash_profile" || "$file" == "$HOME/.bash_login" ]]; then
      [[ -f "$file" ]] || continue
    fi
    if ! grep -Fqx "$line" "$file" 2>/dev/null; then
      # Restricted shells can still load the generated activation file explicitly.
      if [[ -e "$file" && ! -w "$file" ]] || [[ ! -e "$file" && ! -w "$HOME" ]]; then
        continue
      fi
      if [[ "$file" == "$HOME/.bashrc" ]]; then
        # Stock Linux bashrc returns early in non-interactive shells.
        temporary="$(mktemp)"
        printf '%s\n' "$line" > "$temporary"
        if [[ -f "$file" ]]; then cat "$file" >> "$temporary"; fi
        cat "$temporary" > "$file"
        rm -f "$temporary"
      else
        printf '\n%s\n' "$line" >> "$file"
      fi
    fi
  done
  # Several stages persist paths within one session; Claude applies this file to every Bash command.
  if [[ -n "${CLAUDE_ENV_FILE:-}" ]] && ! grep -Fqx "$line" "$CLAUDE_ENV_FILE" 2>/dev/null; then
    printf '\n%s\n' "$line" >> "$CLAUDE_ENV_FILE"
  fi
  agent_log "Shell environment: $AGENT_ENV_FILE"
}

agent_lockfile_option() {
  case "${AGENT_SETUP_CHECKOUT:-pinned}" in
    pinned) printf '%s\n' --frozen-lockfile ;;
    live) printf '%s\n' --no-frozen-lockfile ;;
  esac
}

agent_install_repo() {
  cd "$AGENT_REPO_ROOT"
  local before_head before_branch before_lock=missing after_lock=missing result=0
  before_head="$(git rev-parse HEAD)"
  before_branch="$(git symbolic-ref -q HEAD || true)"
  if [[ -f pnpm-lock.yaml ]]; then before_lock="$(git hash-object pnpm-lock.yaml)"; fi
  agent_ensure_pnpm
  # One install at this standalone workspace root. pnpm owns allowed native builds and prepare hooks.
  STANDALONE=true pnpm install "$(agent_lockfile_option)" --prefer-offline || result=$?
  [[ "$(git rev-parse HEAD)" == "$before_head" ]] || agent_die "HEAD changed during dependency installation"
  [[ "$(git symbolic-ref -q HEAD || true)" == "$before_branch" ]] || agent_die "Branch changed during dependency installation"
  if [[ -f pnpm-lock.yaml ]]; then after_lock="$(git hash-object pnpm-lock.yaml)"; fi
  if [[ "$before_lock" != "$after_lock" ]]; then
    [[ "$AGENT_SETUP_CHECKOUT" == live ]] || agent_die "pnpm-lock.yaml changed during pinned setup"
    agent_log 'pnpm-lock.yaml changed during setup; review it before committing (setup does not commit)'
  fi
  [[ "$result" == 0 ]] || agent_die "Dependency installation failed in $AGENT_REPO_ROOT (exit $result)"
}
