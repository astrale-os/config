agent_verify() {
  repo_preflight
  cd "$AGENT_REPO_ROOT"
  [[ "$(node --version)" == "v$(agent_node_version)" ]] || agent_die 'Incorrect Node version'
  export npm_config_manage_package_manager_versions=false
  [[ "$(pnpm --version)" == "$(agent_pnpm_version)" ]] || agent_die 'Incorrect pnpm version'
  bun --version
  if [[ -f .bun-version ]]; then
    [[ "$(bun --version)" == "$(tr -d '[:space:]' < .bun-version)" ]] || agent_die 'Incorrect Bun version'
  fi
  # A partial repository (see repo_partial) prepares tools only, never dependencies.
  local partial=false
  if declare -F repo_partial >/dev/null && repo_partial; then partial=true; fi
  if [[ "$partial" == false ]]; then
    [[ -f node_modules/.modules.yaml ]] || agent_die 'Repository dependencies are missing'
    # Bun carries the linter and the formatter: check the oxc tools only where a repository declares them.
    local linter
    for linter in oxlint oxfmt; do
      if grep -Eq "\"$linter\"[[:space:]]*:" package.json; then pnpm exec "$linter" --version; fi
    done
  fi
  if [[ "$AGENT_SETUP_BROWSER" == 1 ]]; then agent_select_browser; fi
  repo_verify
  # Some products own their Ox configuration instead of depending on Config's exports.
  [[ "$partial" == true ]] || node --input-type=module -e "import fs from 'node:fs'; const p=JSON.parse(fs.readFileSync('package.json','utf8')); if(p.dependencies?.['@astrale-os/ox'] || p.devDependencies?.['@astrale-os/ox']) { await import('@astrale-os/ox/fmt'); await import('@astrale-os/ox/lint'); }"
  if [[ "$AGENT_SETUP_BROWSER" == 1 ]]; then
    local tool harness skill
    for tool in playwright agent-browser chrome-devtools; do agent_check_browser "$tool"; done
    for harness in ${AGENT_HARNESSES//,/ }; do
      for skill in agent-browser chrome-devtools-cli; do
        agent_check_skill "$harness" "$skill"
      done
    done
  fi
  if [[ "$AGENT_SETUP_ASTRALE_CLI" == 1 ]]; then
    astrale --version
    local harness skill
    for harness in ${AGENT_HARNESSES//,/ }; do
      for skill in astrale-cli astrale-domain; do
        agent_check_skill "$harness" "$skill"
      done
    done
  fi
  if [[ "$partial" == true ]]; then agent_log "Ready (partial): $AGENT_SETUP_PROFILE"; else agent_log "Ready: $AGENT_SETUP_PROFILE"; fi
}
