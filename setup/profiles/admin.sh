#!/usr/bin/env bash
# Admin workspace requirements. The package set comes from the checkout's own
# pnpm-workspace.yaml, so adding or retiring an Admin package needs no setup release.

# Print the `packages:` entries of pnpm-workspace.yaml, one per line, unquoted.
# Accepts a block list or a one-line flow list; rejects syntax it cannot classify.
admin_workspace_patterns() {
  [[ -f "$AGENT_REPO_ROOT/pnpm-workspace.yaml" ]] || agent_die 'Incomplete Admin checkout: missing pnpm-workspace.yaml'
  awk '
    function invalid() { failed = 1; exit 1 }
    function emit(entry) {
      sub(/^[[:space:]]+/, "", entry)
      sub(/[[:space:]]+$/, "", entry)
      if (entry ~ /^\047.*\047$/ || entry ~ /^".*"$/) entry = substr(entry, 2, length(entry) - 2)
      if (entry !~ /^!?[[:alnum:]_.*?-]+(\/[[:alnum:]_.*?-]+)*$/) invalid()
      if (entry ~ /(^|\/|!)\.\.?($|\/)/) invalid()
      print entry
    }
    /^[[:space:]]*(#|$)/ { next }
    /^packages:/ {
      if (seen) invalid()
      seen = 1
      rest = $0
      sub(/^packages:[[:space:]]*/, "", rest)
      sub(/[[:space:]]*#.*$/, "", rest)
      if (rest == "") { packages = 1; next }
      if (rest !~ /^\[.*\]$/) invalid()
      rest = substr(rest, 2, length(rest) - 2)
      if (rest ~ /^[[:space:]]*$/) next
      count = split(rest, entries, ",")
      for (i = 1; i <= count; i++) emit(entries[i])
      next
    }
    /^[^[:space:]]/ { packages = 0 }
    !packages { next }
    {
      line = $0
      if (line !~ /^[[:space:]]+-[[:space:]]+/) invalid()
      sub(/^[[:space:]]+-[[:space:]]+/, "", line)
      sub(/[[:space:]]+#.*$/, "", line)
      emit(line)
    }
    END { if (failed || !seen) exit 1 }
  ' "$AGENT_REPO_ROOT/pnpm-workspace.yaml" || agent_die 'Admin setup cannot read the packages list of pnpm-workspace.yaml'
}

# Print the Admin package directories declared by pnpm-workspace.yaml, in declaration
# order. A literal entry is printed as declared, so preflight reports a missing manifest;
# a glob expands to the directories that hold a package.json; `!` entries exclude.
admin_workspace_packages() (
  patterns="$(admin_workspace_patterns)" || exit 1
  cd "$AGENT_REPO_ROOT" || exit 1
  shopt -s nullglob
  candidates=''
  found=''
  while IFS= read -r pattern; do
    case "$pattern" in
      '!'*) continue ;;
      *'**'*)
        while IFS= read -r dir; do
          dir="${dir#./}"
          dir="${dir%/package.json}"
          [[ "$dir" != package.json ]] || continue
          # shellcheck disable=SC2254 # the pattern is a glob on purpose
          case "$dir" in $pattern) candidates="$candidates$dir"$'\n' ;; esac
        done < <(find . -name node_modules -prune -o -type f -name package.json -print | LC_ALL=C sort)
        ;;
      *[*?]*)
        # shellcheck disable=SC2086 # the pattern is a glob on purpose
        for dir in $pattern; do
          if [[ -f "$dir/package.json" ]]; then candidates="$candidates$dir"$'\n'; fi
        done
        ;;
      *) candidates="$candidates$pattern"$'\n' ;;
    esac
  done <<< "$patterns"
  while IFS= read -r dir; do
    [[ -n "$dir" ]] || continue
    excluded=0
    while IFS= read -r exclusion; do
      case "$exclusion" in '!'*) ;; *) continue ;; esac
      exclusion="${exclusion#!}"
      # shellcheck disable=SC2254 # the exclusion is a glob on purpose
      case "$dir" in $exclusion) excluded=1 ;; esac
    done <<< "$patterns"
    [[ "$excluded" == 0 ]] || continue
    case $'\n'"$found" in *$'\n'"$dir"$'\n'*) continue ;; esac
    found="$found$dir"$'\n'
  done <<< "$candidates"
  [[ -n "$found" ]] || agent_die 'Admin pnpm-workspace.yaml declares no package'
  printf '%s' "$found"
)

# Fill ADMIN_PACKAGES from the workspace declaration (bash 3.2 has no mapfile).
admin_load_packages() {
  local packages package
  packages="$(admin_workspace_packages)" || agent_die 'Cannot determine the Admin workspace packages'
  ADMIN_PACKAGES=()
  while IFS= read -r package; do ADMIN_PACKAGES+=("$package"); done <<< "$packages"
}

repo_preflight() {
  agent_check_repo
  local package
  admin_load_packages
  for package in "${ADMIN_PACKAGES[@]}"; do
    [[ -f "$AGENT_REPO_ROOT/$package/package.json" ]] || agent_die "Incomplete Admin checkout: missing $package/package.json"
  done
}

repo_prepare() {
  # The Domain's local SSH authority tests generate disposable Ed25519 keys.
  if ! command -v ssh-keygen >/dev/null 2>&1; then agent_system_install openssh-client; fi
}
repo_verify() {
command -v ssh-keygen >/dev/null || agent_die "Missing ssh-keygen (OpenSSH client)"
admin_load_packages
pnpm exec tsc --version
# Admin has no package-local Bun dependency. Check the tools each package actually declares;
# frontends use Vite, only some packages use Vitest, and Workers use Wrangler.
for package in "${ADMIN_PACKAGES[@]}"; do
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
done
# The SDK's local build CLI exposes --help, not --version; it is needed even with global CLI off.
pnpm --dir domain exec astrale-domain --help >/dev/null
}
