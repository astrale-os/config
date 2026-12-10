# The GUI's Electron development shell in desktop/ is retired: the desktop client is the Tauri app
# in astrale-os/desktop, which loads the GUI as a web page. Its preparation and checks hold only while
# the checkout still carries desktop/, as a Workspace pinned to an earlier GUI does.
gui_carries_desktop() { [[ -f "$AGENT_REPO_ROOT/desktop/package.json" ]]; }

repo_preflight() {
  agent_check_repo
  [[ -f "$AGENT_REPO_ROOT/pnpm-workspace.yaml" ]] || agent_die 'Incomplete GUI checkout'
  [[ "$AGENT_SETUP_ASTRALE_CLI" == 0 ]] || agent_die 'GUI does not install the Astrale CLI'
}
repo_prepare() {
  gui_carries_desktop || return 0
  if [[ "$AGENT_SETUP_BROWSER" == 1 && "$AGENT_SETUP_TOOLS" != check ]]; then
    agent_select_browser
    pnpm --dir desktop exec playwright install chromium
  fi
  [[ "${AGENT_SETUP_ELECTRON:-1}" == 1 ]] || return 0
  if [[ "$AGENT_SETUP_TOOLS" == check ]]; then
    node "$AGENT_SETUP_DIR/lib/electron.cjs"
    return
  fi
  local log
  log="$(mktemp)"
  if node "$AGENT_SETUP_DIR/lib/electron.cjs" --prepare > "$log" 2>&1; then
    cat "$log"; rm -f "$log"; return
  fi
  cat "$log" >&2
  # Chromium's current dependency list omits GTK 3, still required by Electron.
  # Repair only this diagnosed library; other launch failures remain visible.
  if [[ "$AGENT_SETUP_TOOLS" != install || "$(uname -s)" != Linux ]] ||
      ! grep -q 'libgtk-3.so.0: cannot open shared object file' "$log"; then
    rm -f "$log"; return 1
  fi
  rm -f "$log"
  source "$AGENT_SETUP_DIR/lib/browser.sh"
  mkdir -p "$AGENT_SETUP_HOME/logs/electron"
  agent_install_browser_dependencies "$(mktemp -d "$AGENT_SETUP_HOME/logs/electron/run.XXXXXX")" libgtk-3-0
  node "$AGENT_SETUP_DIR/lib/electron.cjs"
}
repo_verify() {
  pnpm exec vitest --version
  pnpm exec vite --version
  gui_carries_desktop || return 0
  [[ -d desktop/node_modules ]] || agent_die 'Missing Desktop dependencies'
  if [[ "${AGENT_SETUP_ELECTRON:-1}" == 1 ]]; then
    node "$AGENT_SETUP_DIR/lib/electron.cjs"
  fi
  pnpm --dir desktop exec vitest --version
  pnpm --dir desktop exec electron-vite --version
}
