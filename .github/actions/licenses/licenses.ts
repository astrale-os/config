#!/usr/bin/env bun
/**
 * License inventory of every third-party dependency our lockfiles pin.
 *
 *   bun licenses.ts                      # every lockfile under the current directory
 *   bun licenses.ts ../space ../desktop  # or under the directories given
 *   bun licenses.ts --out licenses.csv   # also write the full inventory
 *   bun licenses.ts --texts              # also read the license files each package ships
 *   bun licenses.ts --allow @scope/tool  # accept packages a person cleared for this repository
 *
 * Reads pnpm-lock.yaml, package-lock.json and Cargo.lock; nothing has to be installed. Licenses come
 * from the npm registry and from the crates themselves, and are cached in ~/.cache/astrale-licenses.
 * Exits with 1 when a dependency is `forbidden` or its license is `unknown`.
 *
 * `prod` means reachable from a `dependencies` entry. A front end may bundle a `dev` package too, so
 * both scopes are held to the same policy. Docker images, vendored code, fonts and hosted services are
 * in no lockfile: this script does not see them.
 */
/* eslint-disable no-console -- a command line tool: printing is what it does */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

export type Verdict = 'ok' | 'review' | 'forbidden' | 'unknown'
type Ecosystem = 'npm' | 'cargo'
type Dependency = {
  ecosystem: Ecosystem
  name: string
  version: string
  prod: boolean
  lockfiles: Set<string>
  /** How one lockfile reaches it, from the workspace package that asks for it. */
  via: string
  license?: string
}
type Facts = { license: string; texts?: string[]; size?: number }
type Found = Pick<Dependency, 'ecosystem' | 'name' | 'version' | 'prod' | 'via' | 'license'>

/** Usable in proprietary, distributed and hosted products, provided the notices are kept. */
const PERMISSIVE =
  /^(MIT(-0|-CMU)?|ISC|0BSD|BSD(-[123]-Clause)?|Apache-2\.0|Zlib|zlib-acknowledgement|Unlicense|CC0-1\.0|CC-BY-[34]\.0|BlueOak-1\.0\.0|Python-2\.0(\.1)?|PSF-2\.0|OFL-1\.1|Unicode-(3\.0|DFS-2016)|WTFPL|BSL-1\.0|CDLA-Permissive-2\.0|NCSA|bzip2-1\.0\.6|Artistic-2\.0)$/
/** File or library level copyleft: fine unmodified, with conditions when it is distributed. */
const WEAK_COPYLEFT = /^(MPL-|LGPL-|EPL-|CDDL-|EUPL-)/
/** Known to bind our own code, to limit commercial or hosted use, or to grant nothing. */
const RESTRICTIVE =
  /^(A?GPL-|SSPL-|BUSL-|Elastic-|CC-BY-(NC|ND|SA)|PolyForm-|FSL-|UNLICENSED$|Commons-Clause)/

/** Our own packages. */
const INTERNAL = /^@(astrale|astrale-os|astrale-domains|astrale-ai|jsr\/astrale__[\w-]+)(\/|$)/

/** Packages whose metadata declares nothing, with the license a person read in their files. */
const READ_BY_HAND: Record<string, string> = { 'npm:khroma@2.1.0': 'MIT' }

const RANK: Verdict[] = ['ok', 'review', 'unknown', 'forbidden']

/** The verdict on an SPDX expression: the best side of an OR, the worst side of an AND. */
export function classify(expression: string): Verdict {
  const tokens = expression.replaceAll('/', ' OR ').match(/\(|\)|[^\s()]+/g) ?? []
  let at = 0
  const pick = (left: Verdict, right: Verdict, worst: boolean): Verdict =>
    RANK.indexOf(left) > RANK.indexOf(right) === worst ? left : right
  const any = (): Verdict => {
    let verdict = all()
    while (tokens[at]?.toUpperCase() === 'OR') {
      at++
      verdict = pick(verdict, all(), false)
    }
    return verdict
  }
  const all = (): Verdict => {
    let verdict = one()
    while (tokens[at]?.toUpperCase() === 'AND') {
      at++
      verdict = pick(verdict, one(), true)
    }
    return verdict
  }
  const one = (): Verdict => {
    const token = tokens[at++]
    if (token === undefined) return 'unknown'
    if (token === '(') {
      const verdict = any()
      if (tokens[at++] !== ')') return 'unknown'
      return verdict
    }
    let exception = false
    if (tokens[at]?.toUpperCase() === 'WITH') {
      exception = true
      at += 2
    }
    if (PERMISSIVE.test(token)) return 'ok'
    if (WEAK_COPYLEFT.test(token)) return 'review'
    // An exception (Classpath, GCC runtime...) can lift the GPL: a person reads it.
    if (RESTRICTIVE.test(token)) return exception ? 'review' : 'forbidden'
    return 'unknown'
  }
  const verdict = any()
  return at === tokens.length ? verdict : 'unknown'
}

/** Restrictive terms a license file can hold while the manifest declares something else. */
const RESTRICTIVE_TEXT: [string, RegExp][] = [
  ['AGPL', /GNU AFFERO GENERAL PUBLIC LICENSE/i],
  ['LGPL', /GNU (LESSER|LIBRARY) GENERAL PUBLIC LICENSE/i],
  ['GPL', /GNU GENERAL PUBLIC LICENSE/i],
  ['MPL', /Mozilla Public License/i],
  ['BUSL', /Business Source License/i],
  ['Elastic', /Elastic License/i],
  ['SSPL', /Server Side Public License/i],
  ['Commons Clause', /Commons Clause/i],
  ['PolyForm', /PolyForm/i],
  ['FSL', /Functional Source License/i],
  ['Sustainable Use', /Sustainable Use License/i],
  ['non-commercial', /non-?commercial/i],
]

type PnpmLock = {
  importers?: Record<string, Record<string, Record<string, { version: string }>>>
  snapshots?: Record<
    string,
    { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }
  >
}

function* pnpm(path: string): Generator<Found> {
  const parsed = Bun.YAML.parse(readFileSync(path, 'utf8')) as PnpmLock | PnpmLock[]
  // The first document of a two-document lockfile pins pnpm itself.
  for (const lock of Array.isArray(parsed) ? parsed : [parsed]) {
    const snapshots = lock.snapshots ?? {}
    const seen = new Map<string, { prod: boolean; via: string }>()
    const key = (name: string, version: string): string | undefined =>
      [`${name}@${version}`, version].find((candidate) => candidate in snapshots)
    const walk = (roots: [string, string][], prod: boolean): void => {
      const queue = [...roots]
      for (const [id, via] of queue) {
        if (seen.has(id)) continue
        seen.set(id, { prod, via })
        const { dependencies, optionalDependencies } = snapshots[id]!
        for (const [name, version] of Object.entries({
          ...dependencies,
          ...optionalDependencies,
        })) {
          const next = key(name, version)
          if (next) queue.push([next, `${via} > ${name}`])
        }
      }
    }
    const roots = (groups: string[]): [string, string][] =>
      Object.entries(lock.importers ?? {}).flatMap(([importer, manifest]) =>
        groups.flatMap((group) =>
          Object.entries(manifest[group] ?? {}).flatMap(([name, { version }]) => {
            const id = version && key(name, version)
            return id ? [[id, `${importer} > ${name}`] as [string, string]] : []
          }),
        ),
      )
    walk(roots(['dependencies', 'optionalDependencies']), true)
    walk(roots(['devDependencies', 'configDependencies', 'packageManagerDependencies']), false)
    // Whatever no importer reaches is still pinned: list it rather than lose it.
    walk(
      Object.keys(snapshots).map((id) => [id, '(unreached)']),
      false,
    )
    for (const [id, { prod, via }] of seen) {
      const bare = id.split('(')[0]!
      const split = bare.indexOf('@', 1)
      yield {
        ecosystem: 'npm',
        name: bare.slice(0, split),
        version: bare.slice(split + 1),
        prod,
        via,
      }
    }
  }
}

type PackageLock = {
  packages?: Record<
    string,
    { name?: string; version?: string; dev?: boolean; link?: boolean; license?: string }
  >
}

function* packageLock(path: string): Generator<Found> {
  const { packages } = JSON.parse(readFileSync(path, 'utf8')) as PackageLock
  if (!packages) throw new Error(`${path}: lockfileVersion 1 is not supported`)
  for (const [at, entry] of Object.entries(packages)) {
    if (!at.includes('node_modules/') || entry.link || !entry.version) continue
    const name = entry.name ?? at.slice(at.lastIndexOf('node_modules/') + 'node_modules/'.length)
    yield { ecosystem: 'npm', name, version: entry.version, prod: !entry.dev, via: at }
  }
}

function* cargo(path: string): Generator<Found> {
  const { package: crates } = Bun.TOML.parse(readFileSync(path, 'utf8')) as {
    package: { name: string; version: string; source?: string }[]
  }
  for (const { name, version, source } of crates) {
    if (!source) continue // a crate of ours
    yield {
      ecosystem: 'cargo',
      name,
      version,
      prod: true,
      via: source.startsWith('registry+') ? 'Cargo.lock' : source,
    }
  }
}

const READERS: Record<string, (path: string) => Generator<Found>> = {
  'pnpm-lock.yaml': pnpm,
  'package-lock.json': packageLock,
  'Cargo.lock': cargo,
}

/** The files of a gzipped tarball `wanted` keeps, by path. */
function untar(archive: Uint8Array<ArrayBuffer>, wanted: RegExp): Map<string, string> {
  const tar = Buffer.from(Bun.gunzipSync(archive))
  const files = new Map<string, string>()
  const field = (from: number, length: number): string =>
    tar
      .toString('latin1', from, from + length)
      .split('\0')[0]!
      .trim()
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
    const size = parseInt(field(at + 124, 12), 8) || 0
    const prefix = field(at + 257, 5) === 'ustar' ? field(at + 345, 155) : ''
    const path = prefix ? `${prefix}/${field(at, 100)}` : field(at, 100)
    if (wanted.test(path)) files.set(path, tar.toString('utf8', at + 512, at + 512 + size))
    at += 512 + Math.ceil(size / 512) * 512
  }
  return files
}

async function get(url: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
      if (response.ok || response.status === 404) return response
      throw new Error(`${response.status} ${url}`)
    } catch (error) {
      if (attempt === 4) throw error
      await Bun.sleep(500 * 2 ** attempt)
    }
  }
}

const LICENSE_FILE = /^[^/]+\/(licen[sc]e|copying|unlicense|notice)[^/]*$/i
/** Past this size a tarball holds native binaries; its texts are left to a person. */
const TOO_LARGE = 80_000_000

function spdx(manifest: {
  license?: string | { type?: string }
  licenses?: { type?: string }[]
}): string {
  const { license, licenses } = manifest
  if (typeof license === 'string') return license
  if (license?.type) return license.type
  return Array.isArray(licenses) ? licenses.map((entry) => entry.type).join(' OR ') : ''
}

async function npmFacts(name: string, version: string, texts: boolean): Promise<Facts> {
  const response = await get(`https://registry.npmjs.org/${name.replaceAll('/', '%2f')}/${version}`)
  if (response.status === 404) return { license: '' }
  const manifest = (await response.json()) as Parameters<typeof spdx>[0] & {
    dist: { tarball: string; unpackedSize?: number }
  }
  const license = spdx(manifest)
  const size = manifest.dist.unpackedSize
  if (!texts || (size ?? 0) > TOO_LARGE) return { license, size }
  const files = untar(await (await get(manifest.dist.tarball)).bytes(), LICENSE_FILE)
  return { license, size, texts: [...files.values()] }
}

async function cargoFacts(name: string, version: string): Promise<Facts> {
  const response = await get(`https://static.crates.io/crates/${name}/${name}-${version}.crate`)
  if (response.status === 404) return { license: '' }
  const files = untar(
    await response.bytes(),
    /^[^/]+\/(Cargo\.toml$|(licen[sc]e|copying|notice)[^/]*$)/i,
  )
  const texts: string[] = []
  let license = ''
  for (const [path, content] of files) {
    if (!path.endsWith('/Cargo.toml')) texts.push(content)
    else
      license = (Bun.TOML.parse(content) as { package: { license?: string } }).package.license ?? ''
  }
  return { license, texts }
}

/** What a package's own license files say that its declared license does not. */
export function contradictions(license: string, texts: string[]): string[] {
  return RESTRICTIVE_TEXT.filter(
    ([label, pattern]) =>
      !license.toUpperCase().includes(label.toUpperCase()) &&
      texts.some((text) => pattern.test(text)),
  ).map(([label]) => label)
}

/** Whether a person cleared this package, or the package it is one platform's build of. */
export function isAllowed(name: string, allow: string[]): boolean {
  const main = name.replace(/-(darwin|linux|win32|freebsd|android)-[\w-]+$/, '')
  return allow.includes(name) || allow.includes(main)
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: 'string' },
      texts: { type: 'boolean', default: false },
      allow: { type: 'string', multiple: true, default: [] },
    },
  })

  const dependencies = new Map<string, Dependency>()
  const lockfiles = [
    ...new Set((positionals.length ? positionals : ['.']).map((dir) => resolve(dir))),
  ]
    .flatMap((dir) =>
      [...new Bun.Glob('**/{pnpm-lock.yaml,package-lock.json,Cargo.lock}').scanSync({ cwd: dir })]
        .filter((path) => !path.includes('node_modules/'))
        .map((path) => join(dir, path)),
    )
    .sort()
  if (!lockfiles.length) throw new Error('no lockfile found')
  for (const path of lockfiles) {
    const label = relative(process.cwd(), path)
    for (const found of READERS[basename(path)]!(path)) {
      if (INTERNAL.test(found.name)) continue
      const id = `${found.ecosystem}:${found.name}@${found.version}`
      const known = dependencies.get(id)
      if (!known) {
        dependencies.set(id, {
          ...found,
          via: `${label}: ${found.via}`,
          lockfiles: new Set([label]),
        })
        continue
      }
      known.lockfiles.add(label)
      if (found.prod && !known.prod)
        Object.assign(known, { prod: true, via: `${label}: ${found.via}` })
    }
  }

  const cachePath = join(homedir(), '.cache/astrale-licenses/facts.json')
  const cache: Record<string, Facts> = existsSync(cachePath)
    ? JSON.parse(readFileSync(cachePath, 'utf8'))
    : {}
  const pending = [...dependencies].filter(
    ([id]) =>
      !cache[id] || (values.texts && !cache[id].texts && (cache[id].size ?? 0) <= TOO_LARGE),
  )
  const failures: string[] = []
  await Promise.all(
    Array.from({ length: 32 }, async () => {
      for (let next = pending.pop(); next; next = pending.pop()) {
        const [id, { ecosystem, name, version }] = next
        try {
          cache[id] =
            ecosystem === 'npm'
              ? await npmFacts(name, version, values.texts)
              : await cargoFacts(name, version)
        } catch (error) {
          failures.push(`${id}: ${error instanceof Error ? error.message : error}`)
        }
      }
    }),
  )
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify(cache))

  const rows = [...dependencies]
    .map(([id, dependency]) => {
      const { license: declared = '', texts, size } = cache[id] ?? {}
      const license = declared || READ_BY_HAND[id] || ''
      const notes = texts ? contradictions(license, texts) : []
      const unread = values.texts && !texts && (size ?? 0) > TOO_LARGE
      return {
        ...dependency,
        license: license || '(none declared)',
        verdict: isAllowed(dependency.name, values.allow) ? 'review' : classify(license),
        notes: [
          ...notes.map((label) => `text mentions ${label}`),
          ...(unread ? ['texts not read'] : []),
        ],
        hasText: texts ? texts.length > 0 : undefined,
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))

  const count = <T>(items: T[], by: (item: T) => string): [string, number][] =>
    Object.entries(Object.groupBy(items, by))
      .map(([label, group]): [string, number] => [label, group!.length])
      .sort((a, b) => b[1] - a[1])
  console.log(`${lockfiles.length} lockfiles, ${rows.length} third-party packages`)
  console.log(
    `\nVerdicts\n${count(rows, (row) => row.verdict)
      .map(([k, n]) => `  ${n}\t${k}`)
      .join('\n')}`,
  )
  console.log(
    `\nLicenses\n${count(rows, (row) => row.license)
      .map(([k, n]) => `  ${n}\t${k}`)
      .join('\n')}`,
  )
  for (const verdict of ['forbidden', 'unknown', 'review'] as const) {
    const group = rows.filter((row) => row.verdict === verdict)
    if (group.length) console.log(`\n${verdict.toUpperCase()}`)
    for (const row of group)
      console.log(
        `  ${row.name}@${row.version}  ${row.license}  [${row.prod ? 'prod' : 'dev'}]  ${row.via}`,
      )
  }
  const contradicted = rows.filter((row) => row.verdict === 'ok' && row.notes.length)
  if (contradicted.length)
    console.log('\nTO READ (permissive by declaration, other terms in the files)')
  for (const row of contradicted)
    console.log(`  ${row.name}@${row.version}  ${row.license}  ${row.notes.join(', ')}`)
  if (failures.length) console.error(`\nFAILED LOOKUPS\n  ${failures.join('\n  ')}`)

  if (values.out) {
    const cell = (value: string): string => `"${value.replaceAll('"', '""')}"`
    const lines = rows.map((row) =>
      [
        row.ecosystem,
        row.name,
        row.version,
        row.license,
        row.verdict,
        row.prod ? 'prod' : 'dev',
        row.notes.join('; '),
        row.hasText === undefined ? '' : row.hasText ? 'yes' : 'no',
        [...row.lockfiles].join(' '),
        row.via,
      ]
        .map(cell)
        .join(','),
    )
    writeFileSync(
      values.out,
      [
        'ecosystem,name,version,license,verdict,scope,notes,license_file,lockfiles,via',
        ...lines,
        '',
      ].join('\n'),
    )
    console.log(`\nInventory written to ${values.out}`)
  }
  if (
    failures.length ||
    rows.some((row) => row.verdict === 'forbidden' || row.verdict === 'unknown')
  )
    process.exitCode = 1
}

if (import.meta.main) await main()
