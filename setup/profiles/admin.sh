#!/usr/bin/env bash
# Admin workspace requirements. The package list follows the checkout's
# pnpm-workspace.yaml, so Admin can add or remove packages without a setup release.
admin_workspace_packages() {
  local packages
  packages="$(agent_workspace_packages Admin)" || agent_die 'Cannot determine Admin workspace packages'
  # The Domain package supplies the SDK build CLI checked by repo_verify.
  case $'\n'"$packages"$'\n' in
    *$'\n'domain$'\n'*) ;;
    *) agent_die 'Incomplete Admin workspace: missing package declaration domain' ;;
  esac
  printf '%s\n' "$packages"
}

repo_preflight() {
  agent_check_repo
  local package packages
  packages="$(admin_workspace_packages)" || exit 1
  while IFS= read -r package; do
    [[ -f "$AGENT_REPO_ROOT/$package/package.json" ]] || agent_die "Incomplete Admin checkout: missing $package/package.json"
  done <<< "$packages"
}

repo_prepare() {
  # The Domain's local SSH authority tests generate disposable Ed25519 keys.
  if ! command -v ssh-keygen >/dev/null 2>&1; then agent_system_install openssh-client; fi
}
repo_verify() {
command -v ssh-keygen >/dev/null || agent_die "Missing ssh-keygen (OpenSSH client)"
pnpm exec tsc --version
local package packages package_tools tool
packages="$(admin_workspace_packages)" || exit 1
# Admin has no package-local Bun dependency. Check the tools each package actually declares;
# frontends use Vite, only some packages use Vitest, and Workers use Wrangler.
while IFS= read -r package; do
  [[ -d "$package/node_modules" ]] || agent_die "Admin workspace dependencies are missing: $package"
  package_tools="$(node - "$package/package.json" <<'NODE'
const fs = require('node:fs')
const manifest = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const dependencies = { ...manifest.dependencies, ...manifest.devDependencies }
for (const [name, binary] of Object.entries({ typescript: 'tsc', vitest: 'vitest', vite: 'vite', wrangler: 'wrangler' })) {
  if (dependencies[name]) console.log(binary)
}
NODE
)"
  for tool in $package_tools; do
    pnpm --dir "$package" exec "$tool" --version
  done
done <<< "$packages"
# The SDK's local build CLI exposes --help, not --version; it is needed even with global CLI off.
pnpm --dir domain exec astrale-domain --help >/dev/null
}
