# Product commands own asset generation; setup only composes preparation and readiness.
# Studio is the installed `@astrale-os/studio`: the workspace package of a checkout that still carries
# `studio/`, linked into node_modules, or the published package, which ships its client built. The
# checks of `studio/` itself hold only while the checkout carries it.
cli_carries_studio() { [[ -d "$AGENT_REPO_ROOT/studio" ]]; }

repo_preflight() {
  agent_check_repo
  local file version
  local files=(.bun-version pnpm-workspace.yaml scripts/build-embedded-assets.ts)
  if cli_carries_studio; then
    files+=(studio/package.json studio/e2e/fixture/package.json studio/e2e/fixture/peer/package.json)
  fi
  for file in "${files[@]}"; do
    [[ -f "$AGENT_REPO_ROOT/$file" ]] || agent_die "Incomplete CLI checkout: missing $file"
  done
  version="$(tr -d '[:space:]' < "$AGENT_REPO_ROOT/.bun-version")"
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || agent_die '.bun-version must declare an exact Bun version'
  [[ "$AGENT_SETUP_ASTRALE_CLI" == 0 ]] || agent_die 'CLI does not install the released Astrale CLI'
}
repo_prepare() {
  pnpm run assets:ensure
  # Root (Viewer) and Studio may resolve different Playwright browser revisions.
  if [[ "$AGENT_SETUP_BROWSER" == 1 && "$AGENT_SETUP_TOOLS" != check ]]; then
    agent_select_browser
    pnpm exec playwright install chromium
    if cli_carries_studio; then
      pnpm --dir studio exec playwright install chromium
    fi
  fi
}
repo_verify() {
  pnpm exec tsc --version
  pnpm exec tsgo --version
  if cli_carries_studio; then
    [[ -d studio/node_modules ]] || agent_die 'Studio dependencies are missing'
    pnpm --dir studio exec tsgo --version
    pnpm --dir studio exec vite --version
  fi
  [[ -s src/generated/embedded-assets.ts && -s viewer/dist/index.html && -s node_modules/@astrale-os/studio/client/dist/index.html ]] ||
    agent_die 'Embedded assets are missing; setup must prepare them'
  # Do not use bin/astrale.ts here: that launcher can regenerate stale assets.
  bun --eval 'import { embeddedAssetInputDigest, embeddedAssetCacheIsCurrent } from "./scripts/embedded-assets-cache.ts"; if (!(await embeddedAssetCacheIsCurrent(process.cwd(), await embeddedAssetInputDigest(process.cwd())))) throw new Error("Embedded assets are stale; run setup explicitly");'
  ASTRALE_TELEMETRY=0 bun bin/run.ts --version
  if [[ "$AGENT_SETUP_BROWSER" == 1 ]]; then
    local package packages=(.)
    if cli_carries_studio; then
      packages+=(studio)
    fi
    for package in "${packages[@]}"; do
      pnpm --dir "$package" exec node --input-type=module -e 'import { chromium } from "@playwright/test"; const browser = await chromium.launch({headless:true}); try { const page = await browser.newPage(); await page.setContent("<title>CLI setup</title>"); if (await page.title() !== "CLI setup") throw new Error("Browser page probe failed"); } finally { await browser.close(); }'
    done
  fi
}
