const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const packageRoot = path.resolve(__dirname, '..')

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'setup runtime ')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'scripts/setup'), { recursive: true })
  fs.mkdirSync(path.join(root, 'home'))
  fs.writeFileSync(
    path.join(root, 'scripts/setup/repo.sh'),
    'export AGENT_SETUP_PROFILE=sdk AGENT_SETUP_BROWSER=0 AGENT_SETUP_ASTRALE_CLI=0\n',
  )
  fs.writeFileSync(path.join(root, '.nvmrc'), '26.7.0\n')
  fs.writeFileSync(path.join(root, 'package.json'), '{"packageManager":"pnpm@12.1.0"}')
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0)
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'),
    AGENT_REPO_ROOT: root,
    AGENT_SETUP_HOME: path.join(root, 'storage'),
    AGENT_SETUP_TOOLS: 'check',
    PACKAGE_ROOT: packageRoot,
  }
  return {
    root,
    env,
    shell: (body) =>
      spawnSync(
        'bash',
        [
          '-c',
          'set -euo pipefail; source "$PACKAGE_ROOT/lib/common.sh"; agent_load_config; ' + body,
        ],
        { env, encoding: 'utf8', cwd: '/' },
      ),
  }
}

test('package paths and repository paths stay separate outside the checkout', (t) => {
  const f = fixture(t)
  const result = f.shell(
    'agent_check_repo; printf "%s\\n%s\\n" "$AGENT_REPO_ROOT" "$AGENT_SETUP_DIR"',
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, `${f.root}\n${fs.realpathSync(packageRoot)}\n`)
})

test('fingerprint changes for manifests and pins but not ordinary source edits', (t) => {
  const f = fixture(t)
  const fingerprint = () => {
    const result = f.shell('agent_setup_fingerprint')
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  const original = fingerprint()
  fs.writeFileSync(path.join(f.root, 'source.ts'), 'export const value = 1')
  assert.equal(fingerprint(), original)
  fs.writeFileSync(path.join(f.root, '.bun-version'), '1.4.4\n')
  assert.notEqual(fingerprint(), original)
})

test('check policy cannot install tools or write profiles', (t) => {
  const f = fixture(t)
  const result = f.shell('agent_persist_environment; agent_npm_install /tmp/unused bun')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Tool installation disabled/)
  assert.deepEqual(fs.readdirSync(f.env.HOME), [])
})

test('pinned Bun fails locally instead of downloading another version', (t) => {
  const f = fixture(t)
  fs.writeFileSync(path.join(f.root, '.bun-version'), '0.0.1\n')
  const result = f.shell('agent_ensure_bun')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Activate Bun 0.0.1/)
})

test('runtime activation works before Playwright discovery with a caller browser path', (t) => {
  const f = fixture(t)
  f.env.AGENT_SETUP_TOOLS = 'install'
  f.env.AGENT_BROWSER_EXECUTABLE_PATH = '/usr/bin/chromium'
  const result = f.shell(
    'unset AGENT_PLAYWRIGHT_MODULE; agent_persist_environment; cat "$AGENT_ENV_FILE"',
  )
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /export PATH=/)
  assert.doesNotMatch(result.stdout, /export AGENT_PLAYWRIGHT_MODULE=/)
})

test('Codex profile activates a parent directory without shadowing an explicit pnpm override', (t) => {
  const f = fixture(t)
  f.env.AGENT_SETUP_TOOLS = 'install'
  f.env.AGENT_SETUP_CODEX_SCOPE = f.env.HOME
  f.env.XDG_CACHE_HOME = path.join(f.root, 'cache')
  const result = f.shell(`
    agent_persist_environment
    cd "$AGENT_SETUP_CODEX_SCOPE"
    unset XDG_CACHE_HOME
    . "$HOME/.profile"
    [[ "$XDG_CACHE_HOME" == "$AGENT_REPO_ROOT/cache" ]]
    export PATH="$AGENT_REPO_ROOT/explicit:$PATH"
    expected_path="$PATH"
    . "$HOME/.profile"
    [[ "$PATH" == "$expected_path" ]]
  `)
  assert.equal(result.status, 0, result.stderr)
})

test('Codex BASH_ENV activates a fresh non-interactive Bash within its workspace', (t) => {
  const f = fixture(t)
  f.env.AGENT_SETUP_TOOLS = 'install'
  f.env.AGENT_SETUP_CODEX_SCOPE = f.root
  f.env.AGENT_PLAYWRIGHT_MODULE = path.join(f.root, 'playwright')
  f.env.AGENT_BROWSER_EXECUTABLE_PATH = path.join(f.root, 'chrome')
  const prepared = f.shell('agent_persist_environment')
  assert.equal(prepared.status, 0, prepared.stderr)

  const env = {
    HOME: f.env.HOME,
    PATH: '/usr/bin:/bin',
    BASH_ENV: path.join(f.env.AGENT_SETUP_HOME, 'bash-env.sh'),
  }
  const probe = (cwd) =>
    spawnSync(
      'bash',
      [
        '--noprofile',
        '--norc',
        '-c',
        `printf '%s\\n' "\${AGENT_PLAYWRIGHT_MODULE:-unset}"
        if [[ -n "\${AGENT_SETUP_ACTIVE_ENV:-}" ]]; then
          export AGENT_PLAYWRIGHT_MODULE=override
          bash -c 'printf "%s\\n" "$AGENT_PLAYWRIGHT_MODULE"'
        fi`,
      ],
      { env, cwd, encoding: 'utf8' },
    )
  const inside = probe(f.root)
  assert.equal(inside.status, 0, inside.stderr)
  assert.equal(inside.stdout, `${f.env.AGENT_PLAYWRIGHT_MODULE}\noverride\n`)
  const outside = probe(os.tmpdir())
  assert.equal(outside.status, 0, outside.stderr)
  assert.equal(outside.stdout, 'unset\n')
})

test('Codex installs the optional Bun and PostgreSQL pins once and keeps the default Bun', (t) => {
  const f = fixture(t)
  f.env.AGENT_SETUP_TOOLS = 'install'
  f.env.AGENT_CODEX_BUN_VERSION = '1.4.5'
  f.env.AGENT_CODEX_POSTGRES_IMAGE = `postgres@sha256:${'a'.repeat(64)}`
  const result = f.shell(`
    source "$PACKAGE_ROOT/lib/codex.sh"
    export PATH="$AGENT_BIN:/usr/bin:/bin"
    bun() { echo 1.4.4; }
    agent_npm_install() {
      printf '%s\\n' "$2"
      mkdir -p "$1/bin"
      printf '#!/bin/sh\\necho 1.4.5\\n' > "$1/bin/bun"
      chmod +x "$1/bin/bun"
    }
    agent_codex_docker() {
      case "$1" in
        image) test -f "$AGENT_REPO_ROOT/image" ;;
        pull) printf '%s\\n' "$2"; touch "$AGENT_REPO_ROOT/image" ;;
        run) [[ "$*" == *'--pull=never'* && "$*" == *'--network none'* ]] ;;
      esac
    }
    agent_validate_codex_extras
    agent_prepare_codex_extras
    agent_prepare_codex_extras
    bun --version
    bun-latest --version
  `)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, `bun@1.4.5\n${f.env.AGENT_CODEX_POSTGRES_IMAGE}\n1.4.4\n1.4.5\n`)
})

test('Codex rejects a floating PostgreSQL tag and a floating Bun version', (t) => {
  const f = fixture(t)
  const check = 'source "$PACKAGE_ROOT/lib/codex.sh"; agent_validate_codex_extras'
  assert.match(f.shell('AGENT_CODEX_BUN_VERSION=latest; ' + check).stderr, /exact Bun version/)
  assert.match(
    f.shell('AGENT_CODEX_POSTGRES_IMAGE=postgres:19; ' + check).stderr,
    /immutable postgres digest/,
  )
})

test('Claude prepares once, refreshes changed inputs and never caches a failure', (t) => {
  if (spawnSync('sh', ['-c', 'command -v flock']).status !== 0)
    return t.skip('Requires Linux flock')
  const f = fixture(t)
  f.env.CLAUDE_CODE_REMOTE = 'true'
  f.env.AGENT_SETUP_TOOLS = 'install'
  const body = `
    source "$PACKAGE_ROOT/lib/claude.sh"
    agent_prepare() {
      printf 'prepare\\n' >> "$AGENT_REPO_ROOT/calls"
      [[ ! -f "$AGENT_REPO_ROOT/fail" ]] || return 1
      mkdir -p "$(dirname "$AGENT_ENV_FILE")"
      printf '# prepared\\n' > "$AGENT_ENV_FILE"
    }
    agent_claude
  `
  assert.equal(f.shell(body).status, 0)
  assert.equal(f.shell(body).status, 0)
  assert.equal(fs.readFileSync(path.join(f.root, 'calls'), 'utf8'), 'prepare\n')
  fs.writeFileSync(path.join(f.root, '.bun-version'), '1.4.4\n')
  fs.writeFileSync(path.join(f.root, 'fail'), '')
  assert.notEqual(f.shell(body).status, 0)
  const state = path.join(f.env.AGENT_SETUP_HOME, 'state/claude')
  assert.equal(
    fs.readdirSync(state).some((name) => name.endsWith('.ready')),
    false,
  )
  fs.unlinkSync(path.join(f.root, 'fail'))
  assert.equal(f.shell(body).status, 0)
  assert.equal(fs.readFileSync(path.join(f.root, 'calls'), 'utf8'), 'prepare\nprepare\nprepare\n')
})

test('Config profile accepts its own tree and rejects missing ox or extra tools', (t) => {
  const f = fixture(t)
  fs.writeFileSync(
    path.join(f.root, 'scripts/setup/repo.sh'),
    'export AGENT_SETUP_PROFILE=config AGENT_SETUP_BROWSER=0 AGENT_SETUP_ASTRALE_CLI=0\n',
  )
  fs.writeFileSync(path.join(f.root, 'pnpm-workspace.yaml'), "packages: ['packages/*']\n")
  fs.mkdirSync(path.join(f.root, 'packages/ox'), { recursive: true })
  fs.writeFileSync(path.join(f.root, 'packages/ox/package.json'), '{}')
  const check = 'source "$PACKAGE_ROOT/profiles/config.sh"; repo_preflight'
  assert.equal(f.shell(check).status, 0)
  assert.match(f.shell('AGENT_SETUP_BROWSER=1; ' + check).stderr, /neither global browsers/)
  fs.unlinkSync(path.join(f.root, 'packages/ox/package.json'))
  assert.match(f.shell(check).stderr, /Missing local ox/)
})

test('GUI preflight accepts a checkout without the retired desktop/ and rejects an incomplete one', (t) => {
  const f = fixture(t)
  fs.writeFileSync(
    path.join(f.root, 'scripts/setup/repo.sh'),
    'export AGENT_SETUP_PROFILE=gui AGENT_SETUP_BROWSER=1 AGENT_SETUP_ASTRALE_CLI=0\n',
  )
  const check = 'source "$PACKAGE_ROOT/profiles/gui.sh"; repo_preflight'
  assert.match(f.shell(check).stderr, /Incomplete GUI checkout/)
  fs.writeFileSync(path.join(f.root, 'pnpm-workspace.yaml'), "packages: ['.']\n")
  assert.equal(f.shell(check).status, 0)
  // a checkout that still carries the Electron shell passes as before
  fs.mkdirSync(path.join(f.root, 'desktop'))
  fs.writeFileSync(path.join(f.root, 'desktop/package.json'), '{}')
  assert.equal(f.shell(check).status, 0)
  assert.match(f.shell('AGENT_SETUP_ASTRALE_CLI=1; ' + check).stderr, /does not install/)
})

test('GUI preparation and readiness touch desktop/ and Electron only where the checkout carries it', (t) => {
  const f = fixture(t)
  const run = (operation, policy = 'check') =>
    f.shell(`
    cd "$AGENT_REPO_ROOT"; source "$PACKAGE_ROOT/profiles/gui.sh"
    AGENT_SETUP_BROWSER=1; AGENT_SETUP_TOOLS=${policy}
    agent_select_browser() { :; }
    pnpm() { echo "pnpm $*"; }
    node() { local args=("$(basename "$1")" "\${@:2}"); echo "node \${args[*]}"; }
    repo_${operation}
  `)
  const root = ['pnpm exec vitest --version', 'pnpm exec vite --version']
  const lines = (...calls) => calls.map((call) => `${call}\n`).join('')
  // without desktop/: no Electron, no Desktop browsers, the root's tools alone
  for (const policy of ['check', 'install']) {
    const prepared = run('prepare', policy)
    assert.equal(prepared.status, 0, prepared.stderr)
    assert.equal(prepared.stdout, '')
  }
  const verified = run('verify')
  assert.equal(verified.status, 0, verified.stderr)
  assert.equal(verified.stdout, lines(...root))

  // a checkout that still carries desktop/ is prepared and checked as before
  fs.mkdirSync(path.join(f.root, 'desktop'))
  fs.writeFileSync(path.join(f.root, 'desktop/package.json'), '{}')
  assert.equal(run('prepare', 'check').stdout, lines('node electron.cjs'))
  assert.equal(
    run('prepare', 'install').stdout,
    lines('pnpm --dir desktop exec playwright install chromium', 'node electron.cjs --prepare'),
  )
  assert.match(run('verify').stderr, /Missing Desktop dependencies/)
  fs.mkdirSync(path.join(f.root, 'desktop/node_modules'))
  assert.equal(
    run('verify').stdout,
    lines(
      ...root,
      'node electron.cjs',
      'pnpm --dir desktop exec vitest --version',
      'pnpm --dir desktop exec electron-vite --version',
    ),
  )
})

test('CLI preflight rejects an invalid Bun pin or an incomplete checkout before preparation', (t) => {
  const f = fixture(t)
  fs.writeFileSync(
    path.join(f.root, 'scripts/setup/repo.sh'),
    'export AGENT_SETUP_PROFILE=cli AGENT_SETUP_BROWSER=1 AGENT_SETUP_ASTRALE_CLI=0\n',
  )
  for (const name of [
    'pnpm-workspace.yaml',
    'studio/package.json',
    'studio/e2e/fixture/package.json',
    'studio/e2e/fixture/peer/package.json',
    'scripts/build-embedded-assets.ts',
  ]) {
    fs.mkdirSync(path.dirname(path.join(f.root, name)), { recursive: true })
    fs.writeFileSync(path.join(f.root, name), '{}')
  }
  fs.writeFileSync(path.join(f.root, '.bun-version'), '1.4.4\n')
  const check = 'source "$PACKAGE_ROOT/profiles/cli.sh"; repo_preflight'
  assert.equal(f.shell(check).status, 0)
  fs.writeFileSync(path.join(f.root, '.bun-version'), 'latest\n')
  assert.match(f.shell(check).stderr, /exact Bun version/)
  fs.writeFileSync(path.join(f.root, '.bun-version'), '1.4.4\n')
  fs.unlinkSync(path.join(f.root, 'studio/package.json'))
  assert.match(f.shell(check).stderr, /Incomplete CLI checkout: missing studio\/package.json/)
  // a checkout that installs Studio as a package carries no studio/ to check
  fs.rmSync(path.join(f.root, 'studio'), { recursive: true })
  assert.equal(f.shell(check).status, 0)
  fs.unlinkSync(path.join(f.root, 'scripts/build-embedded-assets.ts'))
  assert.match(f.shell(check).stderr, /Incomplete CLI checkout/)
})

test('CLI verification never regenerates missing or stale assets', (t) => {
  const f = fixture(t)
  fs.mkdirSync(path.join(f.root, 'studio/node_modules'), { recursive: true })
  const check = `cd "$AGENT_REPO_ROOT"; source "$PACKAGE_ROOT/profiles/cli.sh";
    pnpm() { :; }
    bun() { printf '%s\\n' "$*" >> "$AGENT_REPO_ROOT/bun-calls"; return 42; }
    repo_verify`
  assert.match(f.shell(check).stderr, /Embedded assets are missing/)
  assert.equal(fs.existsSync(path.join(f.root, 'bun-calls')), false)
  for (const name of [
    'src/generated/embedded-assets.ts',
    'viewer/dist/index.html',
    'studio/client/dist/index.html',
  ]) {
    fs.mkdirSync(path.dirname(path.join(f.root, name)), { recursive: true })
    fs.writeFileSync(path.join(f.root, name), 'fixture')
  }
  // the Studio client is read where the CLI installs it: the workspace package linked in
  assert.match(f.shell(check).stderr, /Embedded assets are missing/)
  fs.mkdirSync(path.join(f.root, 'node_modules/@astrale-os'), { recursive: true })
  fs.symlinkSync('../../studio', path.join(f.root, 'node_modules/@astrale-os/studio'))
  assert.equal(f.shell(check).status, 42)
  const calls = fs.readFileSync(path.join(f.root, 'bun-calls'), 'utf8')
  assert.match(calls, /embeddedAssetCacheIsCurrent/)
  assert.doesNotMatch(calls, /bin\/astrale.ts|bin\/run.ts|assets:ensure/)
})

test('CLI verification reads a published Studio package where no studio/ is carried', (t) => {
  const f = fixture(t)
  const check = `cd "$AGENT_REPO_ROOT"; source "$PACKAGE_ROOT/profiles/cli.sh";
    pnpm() { [[ "$*" != *studio* ]] || return 99; }
    bun() { :; }
    repo_verify`
  for (const name of ['src/generated/embedded-assets.ts', 'viewer/dist/index.html']) {
    fs.mkdirSync(path.dirname(path.join(f.root, name)), { recursive: true })
    fs.writeFileSync(path.join(f.root, name), 'fixture')
  }
  assert.match(f.shell(check).stderr, /Embedded assets are missing/)
  const client = path.join(f.root, 'node_modules/@astrale-os/studio/client/dist/index.html')
  fs.mkdirSync(path.dirname(client), { recursive: true })
  fs.writeFileSync(client, 'fixture')
  const result = f.shell(check)
  assert.equal(result.status, 0, result.stderr)
})

test('Astrale local policy rejects a missing CLI without installing it', (t) => {
  const f = fixture(t)
  const result = f.shell(
    'source "$PACKAGE_ROOT/lib/astrale.sh"; AGENT_SETUP_ASTRALE_CLI=1; astrale() { return 1; }; node() { echo unexpected-install; }; agent_prepare_astrale',
  )
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Install the published Astrale CLI locally/)
  assert.doesNotMatch(result.stdout, /unexpected-install/)
})

test('Astrale installation reuses a working executable without downloading', (t) => {
  const f = fixture(t)
  const bin = path.join(f.root, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'astrale'), '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 })
  const result = f.shell(
    'source "$PACKAGE_ROOT/lib/astrale.sh"; export PATH="$AGENT_REPO_ROOT/bin:$PATH"; AGENT_SETUP_ASTRALE_CLI=1; AGENT_SETUP_TOOLS=install; node() { echo unexpected-install; return 99; }; agent_prepare_astrale',
  )
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /unexpected-install/)
})

function adminFixture(t, workspace, packages) {
  const f = fixture(t)
  fs.writeFileSync(path.join(f.root, 'pnpm-workspace.yaml'), workspace)
  for (const name of packages) {
    fs.mkdirSync(path.join(f.root, name), { recursive: true })
    fs.writeFileSync(path.join(f.root, name, 'package.json'), '{}')
  }
  return f
}
const adminProfile = 'source "$PACKAGE_ROOT/profiles/admin.sh"; '
const adminPackages = adminProfile + 'admin_load_packages; printf "%s\\n" "${ADMIN_PACKAGES[@]}"'

test('Admin preflight checks the manifests its workspace declares without executing package tools', (t) => {
  const declared = ['auth', 'console', 'console/web', 'view', 'domain', 'worker', 'monitoring']
  const f = adminFixture(
    t,
    "packages:\n  - 'packages/*' # none yet\n" +
      declared.map((name) => `  - '${name}'\n`).join('') +
      'linkWorkspacePackages: true\n',
    declared,
  )
  const listed = f.shell(adminPackages)
  assert.equal(listed.status, 0, listed.stderr)
  assert.equal(listed.stdout, declared.join('\n') + '\n')
  const check = adminProfile + 'repo_preflight'
  assert.equal(f.shell(check).status, 0, f.shell(check).stderr)
  fs.unlinkSync(path.join(f.root, 'console/web/package.json'))
  assert.match(f.shell(check).stderr, /missing console\/web\/package.json/)
})

test('Admin preflight accepts a workspace without the retired test packages', (t) => {
  const f = adminFixture(t, "packages:\n  - 'auth'\n  - 'domain'\n", ['auth', 'domain'])
  assert.equal(f.shell(adminProfile + 'repo_preflight').status, 0)
  assert.equal(f.shell(adminPackages).stdout, 'auth\ndomain\n')
})

test('Admin workspace globs expand to manifests and honour exclusions', (t) => {
  const f = adminFixture(
    t,
    "packages: ['packages/*', \"tools/**\", '!packages/legacy', '!tools/**/fixture', domain]\n",
    ['packages/a', 'packages/legacy', 'tools/x', 'tools/x/fixture', 'tools/y/z', 'domain'],
  )
  fs.mkdirSync(path.join(f.root, 'packages/empty'))
  fs.mkdirSync(path.join(f.root, 'tools/x/node_modules/dep'), { recursive: true })
  fs.writeFileSync(path.join(f.root, 'tools/x/node_modules/dep/package.json'), '{}')
  const listed = f.shell(adminPackages)
  assert.equal(listed.status, 0, listed.stderr)
  assert.equal(listed.stdout, 'packages/a\ntools/x\ntools/y/z\ndomain\n')
})

test('Admin preflight fails clearly without a readable workspace package list', (t) => {
  const f = adminFixture(t, 'packages: []\n', [])
  const check = adminProfile + 'repo_preflight'
  assert.match(f.shell(check).stderr, /declares no package/)
  fs.writeFileSync(path.join(f.root, 'pnpm-workspace.yaml'), 'packages:\n  - ../outside\n')
  assert.match(f.shell(check).stderr, /cannot read the packages list/)
  fs.writeFileSync(path.join(f.root, 'pnpm-workspace.yaml'), 'catalog: {}\n')
  assert.match(f.shell(check).stderr, /cannot read the packages list/)
  fs.unlinkSync(path.join(f.root, 'pnpm-workspace.yaml'))
  assert.match(f.shell(check).stderr, /missing pnpm-workspace.yaml/)
})

test('Kernel Docker selection invalidates the shared Claude fingerprint', (t) => {
  const f = fixture(t)
  const run = (flag) =>
    f.shell(
      'source "$PACKAGE_ROOT/profiles/kernel.sh"; KERNEL_SETUP_DOCKER=' +
        flag +
        '; agent_setup_fingerprint',
    )
  const first = run('0')
  assert.equal(first.status, 0, first.stderr)
  assert.notEqual(run('1').stdout, first.stdout)
})
test('Docker local policy cannot start an engine or pull an image', (t) => {
  const f = fixture(t)
  const base =
    'source "$PACKAGE_ROOT/lib/kernel-docker.sh"; docker() { case "$*" in "compose version") return 0;; info) return STATUS;; *) echo unexpected >&2; return 1;; esac; }; kernel_prepare_docker'
  const result = f.shell(base.replace('STATUS', '1'))
  assert.match(result.stderr, /Start Docker/)
  assert.doesNotMatch(result.stderr, /unexpected/)
})

test('Claude resumes services without reinstalling and retries a failed resume', (t) => {
  if (spawnSync('sh', ['-c', 'command -v flock']).status !== 0)
    return t.skip('Requires Linux flock')
  const f = fixture(t)
  f.env.CLAUDE_CODE_REMOTE = 'true'
  f.env.AGENT_SETUP_TOOLS = 'install'
  const body = `
    source "$PACKAGE_ROOT/lib/claude.sh"
    agent_prepare() {
      printf 'prepare\\n' >> "$AGENT_REPO_ROOT/calls"
      mkdir -p "$(dirname "$AGENT_ENV_FILE")"
      printf 'export PREPARED_SERVICE=yes\\n' > "$AGENT_ENV_FILE"
    }
    repo_resume() {
      [[ "$PREPARED_SERVICE" == yes ]]
      printf 'resume\\n' >> "$AGENT_REPO_ROOT/calls"
      [[ ! -f "$AGENT_REPO_ROOT/stopped" ]]
    }
    agent_claude
  `
  assert.equal(f.shell(body).status, 0)
  fs.writeFileSync(path.join(f.root, 'stopped'), '')
  assert.notEqual(f.shell(body).status, 0)
  fs.unlinkSync(path.join(f.root, 'stopped'))
  assert.equal(f.shell(body).status, 0)
  assert.equal(fs.readFileSync(path.join(f.root, 'calls'), 'utf8'), 'prepare\nresume\nresume\n')
})

test('Docker resume restarts only its installed engine and never downloads', (t) => {
  const f = fixture(t)
  const bin = path.join(f.root, 'bin')
  fs.mkdirSync(bin)
  const script = (name, content) =>
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n' + content, { mode: 0o755 })
  script(
    'docker',
    'echo "$*" >> "$AGENT_REPO_ROOT/docker-calls"\ncase "$1" in info) test -f "$AGENT_REPO_ROOT/running";; compose) exit 0;; *) exit 99;; esac\n',
  )
  script('dockerd', 'touch "$AGENT_REPO_ROOT/running"\n')
  script('id', 'echo 0\n')
  f.env.PATH = bin + path.delimiter + process.env.PATH
  f.env.AGENT_SETUP_TOOLS = 'install'
  const body = 'source "$PACKAGE_ROOT/lib/kernel-docker.sh"; kernel_resume_docker'
  const result = f.shell(body)
  assert.equal(result.status, 0, result.stderr)
  assert.ok(fs.existsSync(path.join(f.root, 'running')))
  assert.doesNotMatch(fs.readFileSync(path.join(f.root, 'docker-calls'), 'utf8'), /pull/)
  assert.equal(f.shell(body).status, 0)
})

test('Docker discards recycled PID files but preserves a live daemon PID', (t) => {
  const f = fixture(t)
  const bin = path.join(f.root, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\ncat "$AGENT_REPO_ROOT/process-name"\n', {
    mode: 0o755,
  })
  f.env.PATH = bin + path.delimiter + process.env.PATH
  const pidfile = path.join(f.root, 'docker.pid')
  const body =
    'source "$PACKAGE_ROOT/lib/kernel-docker.sh"; kernel_clear_stale_pid "$AGENT_REPO_ROOT/docker.pid"'
  for (const name of ['kworker/0:2', '', 'dockerd', '/usr/bin/dockerd']) {
    fs.writeFileSync(pidfile, '1600\n')
    fs.writeFileSync(path.join(f.root, 'process-name'), name + '\n')
    assert.equal(f.shell(body).status, 0)
    assert.equal(fs.existsSync(pidfile), name.endsWith('dockerd'))
  }
})

test('CLI browser preparation respects install, check, and disabled policies', (t) => {
  const f = fixture(t)
  const run = (browser, policy) =>
    f.shell(`
    source "$PACKAGE_ROOT/profiles/cli.sh"
    AGENT_SETUP_BROWSER=${browser}; AGENT_SETUP_TOOLS=${policy}
    agent_select_browser() { export PLAYWRIGHT_BROWSERS_PATH="$AGENT_REPO_ROOT/browsers"; }
    pnpm() { [[ "$*" != *install* || "\${PLAYWRIGHT_BROWSERS_PATH:-}" == "$AGENT_REPO_ROOT/browsers" ]] || return 99; printf '%s\\n' "$*"; }
    repo_prepare
  `)
  // a checkout that installs Studio as a package has the root's browsers to install alone
  const packaged = run(1, 'install')
  assert.equal(packaged.status, 0, packaged.stderr)
  assert.equal(packaged.stdout, 'run assets:ensure\nexec playwright install chromium\n')
  fs.mkdirSync(path.join(f.root, 'studio'))
  const installed = run(1, 'install')
  assert.equal(installed.status, 0, installed.stderr)
  assert.equal(
    installed.stdout,
    'run assets:ensure\nexec playwright install chromium\n--dir studio exec playwright install chromium\n',
  )
  for (const [browser, policy] of [
    [1, 'check'],
    [0, 'install'],
  ]) {
    const result = run(browser, policy)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'run assets:ensure\n')
  }
})

test('CLI readiness probes both project browsers and propagates launch failures without installation', (t) => {
  const f = fixture(t)
  for (const name of [
    'src/generated/embedded-assets.ts',
    'viewer/dist/index.html',
    'node_modules/@astrale-os/studio/client/dist/index.html',
  ]) {
    fs.mkdirSync(path.dirname(path.join(f.root, name)), { recursive: true })
    fs.writeFileSync(path.join(f.root, name), 'fixture')
  }
  const run = (failedPackage) =>
    f.shell(`
    cd "$AGENT_REPO_ROOT"; source "$PACKAGE_ROOT/profiles/cli.sh"
    AGENT_SETUP_BROWSER=1
    bun() { :; }
    pnpm() {
      [[ \"$*\" != *install* ]] || return 99
      if [[ "$*" == *'exec node'* ]]; then
        printf '%s\\n' "$2"
        [[ "$2" != '${failedPackage}' ]] || return 42
      fi
    }
    repo_verify
  `)
  // a checkout that installs Studio as a package probes the root's browser alone
  const packaged = run('none')
  assert.equal(packaged.status, 0, packaged.stderr)
  assert.equal(packaged.stdout, '.\n')
  fs.mkdirSync(path.join(f.root, 'studio/node_modules'), { recursive: true })
  const healthy = run('none')
  assert.equal(healthy.status, 0, healthy.stderr)
  assert.equal(healthy.stdout, '.\nstudio\n')
  for (const name of ['.', 'studio']) {
    const result = run(name)
    assert.equal(result.status, 42, result.stderr)
  }
})
