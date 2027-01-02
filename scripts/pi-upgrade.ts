import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as Arr from 'effect/Array'
import * as Config from 'effect/Config'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import { errorText } from '../src/core/error-text.ts'
import { PI_INTERNAL_CONTRACTS } from '../src/core/pi-internals.ts'
import { resolvePiPackage } from '../src/core/pi-runtime.ts'
import { lstatIfExists } from '../src/workspace/platform.ts'
import { buildPiBundle, piRepoRoot } from './build-pi.ts'
import { checkout, npmInstallFlags, run, streamed, upgradeHome } from './checkout.ts'
import { type AuditDelta, type AuditSummary, auditAt, diffAudit } from './npm-audit.ts'
import { PiVersion } from './pi-pin.ts'
import { lastLines, listed } from './report.ts'

export class PiUpgradeError extends Schema.TaggedError<
  PiUpgradeError,
  { readonly brand: unique symbol }
>()('PiUpgradeError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const latestVersionUrl = 'https://pi.dev/api/latest-version'
const upstreamPiRepo = 'https://github.com/earendil-works/pi.git'
export const PI_CHANGELOG_URL =
  'https://github.com/earendil-works/pi/blob/main/packages/coding-agent/CHANGELOG.md'
export const candidateRelease = join(upgradeHome, 'pi')
const failureTailLines = 80

const LatestRelease = Schema.Struct({ version: Schema.String })

const SurfaceProbe = Schema.fromJsonString(
  Schema.Struct({
    exports: Schema.Array(Schema.String),
    tools: Schema.Record(Schema.String, Schema.String),
    internals: Schema.Array(Schema.String),
  })
)

const surfaceProbe = `
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const [entry, packageRoot, cwd, contractsJson] = process.argv.slice(1)
const core = await import(entry)
const tui = await import(pathToFileURL(join(packageRoot, 'dist', 'dev-bundle', 'tui.js')).href)
const api = { ...core, ...tui }
const tools = {}
for (const name of Object.keys(api).filter(name => /^create\\w+ToolDefinition$/.test(name))) {
  const definition = api[name](cwd)
  tools[definition.name] = JSON.stringify(definition, (key, value) => typeof value === 'function' ? undefined : value)
}
const internals = []
for (const contract of JSON.parse(contractsJson)) {
  try {
    const loaded = await import(pathToFileURL(join(packageRoot, contract.relativePath)).href)
    for (const name of contract.requiredExports) {
      if (loaded[name] !== undefined) internals.push(\`\${contract.id}:\${name}\`)
    }
  } catch {}
}
process.stdout.write(JSON.stringify({ exports: Object.keys(api).sort(), tools, internals: internals.sort() }))
`

type PiInstallation = Effect.Success<typeof resolvePiPackage>

export interface PiPins {
  readonly pin: PiVersion
  readonly candidate: PiVersion
}

export type PiChangelog =
  | { readonly kind: 'same-release'; readonly markdown: '' }
  | { readonly kind: 'not-compared'; readonly markdown: '' }
  | { readonly kind: 'range'; readonly markdown: string }

export interface Delta {
  readonly added: readonly string[]
  readonly removed: readonly string[]
  readonly changed: readonly string[]
}

export interface Surfaces {
  readonly exports: Delta
  readonly declarations: Delta
  readonly tools: Delta
  readonly internals: Delta
}

export interface DocChange {
  readonly page: string
  readonly diff: string
}

export interface PiComparison {
  readonly pins: PiPins
  readonly baselineVersion: string
  readonly candidateReleasePath: string
  readonly cached: boolean
  readonly drifted: boolean
  readonly changelog: PiChangelog
  readonly surfaces: Surfaces
  readonly pages: readonly string[]
  readonly docs: readonly DocChange[]
  readonly audit: AuditSummary
  readonly auditDelta: AuditDelta
}

export const PI_CONTRACT_PAGES = [
  'README.md',
  'docs/packages.md',
  'docs/skills.md',
  'docs/settings.md',
  'docs/extensions.md',
  'docs/sdk.md',
  'docs/rpc.md',
  'docs/session-format.md',
  'docs/compaction.md',
  'docs/codemode.md',
  'docs/security.md',
] as const

const differenceCount = (delta: Delta): number =>
  delta.added.length + delta.removed.length + delta.changed.length

const deltaParts = (delta: Delta) =>
  (
    [
      ['added', delta.added],
      ['removed', delta.removed],
      ['changed', delta.changed],
    ] as const
  ).filter(([, names]) => names.length > 0)

const describeDelta = (delta: Delta): string =>
  deltaParts(delta)
    .map(([kind, names]) => `${names.length} ${kind} (${listed(names)})`)
    .join(', ')

export const describePiSurfaces = (surfaces: Surfaces): string => {
  const apis = [
    ['SDK exports', surfaces.exports],
    ['native tools', surfaces.tools],
    ['internal contracts', surfaces.internals],
  ] as const
  if (apis.every(([, delta]) => differenceCount(delta) === 0))
    return 'unchanged (SDK exports, native tools, internal contracts)'
  return apis
    .map(([label, delta]) =>
      differenceCount(delta) === 0 ? `${label} unchanged` : `${label}: ${describeDelta(delta)}`
    )
    .join('; ')
}

export const candidatePathForVersion = (version: PiVersion): string =>
  join(candidateRelease, version)

const failure = (what: string) => (cause: unknown) =>
  new PiUpgradeError({ message: `${what}: ${errorText(cause)}`, cause })

const decodeVersion = (version: string) =>
  Schema.decodeEffect(PiVersion)(version).pipe(
    Effect.mapError(
      cause =>
        new PiUpgradeError({
          message: `Pi version "${version}" is not an exact major.minor.patch version`,
          cause,
        })
    )
  )

export const latestVersion = HttpClient.get(latestVersionUrl).pipe(
  Effect.flatMap(HttpClientResponse.filterStatusOk),
  Effect.mapError(failure(`Cannot download ${latestVersionUrl}`)),
  Effect.flatMap(HttpClientResponse.schemaBodyJson(LatestRelease)),
  Effect.mapError(failure(`Cannot read the latest Pi release from ${latestVersionUrl}`)),
  Effect.flatMap(({ version }) => decodeVersion(version))
)

const diffNoIndex = Effect.fnUntraced(function* (
  from: string,
  to: string,
  flags: readonly string[]
) {
  const { stdout, stderr, exitCode } = yield* run(
    'git',
    ['diff', '--no-index', ...flags, from, to],
    { exitCodes: [0, 1] }
  )
  if (exitCode === 1 && stdout === '')
    return yield* new PiUpgradeError({
      message: `git diff --no-index ${from} ${to} failed: ${stderr.trim()}`,
    })
  return stdout
})

const changedPaths = Effect.fnUntraced(function* (from: string, to: string) {
  const stdout = yield* diffNoIndex(from, to, ['--name-status', '--no-renames', '-z'])
  const fields = stdout.split('\0').filter(field => field !== '')
  return Array.from({ length: fields.length / 2 }, (_, index) => {
    const status = fields[index * 2]
    const path = fields[index * 2 + 1]
    return { status, path: path.slice((status === 'A' ? to : from).length + 1) }
  })
})

const nameDelta = (baseline: readonly string[], candidate: readonly string[]): Delta => ({
  added: candidate.filter(name => !baseline.includes(name)),
  removed: baseline.filter(name => !candidate.includes(name)),
  changed: [],
})

const probeSurfaces = Effect.fnUntraced(function* (entry: string, packageRoot: string) {
  const { stdout } = yield* run(process.execPath, [
    '--input-type=module',
    '--eval',
    surfaceProbe,
    pathToFileURL(entry).href,
    packageRoot,
    checkout,
    JSON.stringify(PI_INTERNAL_CONTRACTS),
  ])
  return yield* Schema.decodeEffect(SurfaceProbe)(stdout).pipe(
    Effect.mapError(failure(`Cannot read the Pi surfaces of ${entry}`))
  )
})

const compareSurfaces = Effect.fnUntraced(function* (
  baseline: PiInstallation,
  candidate: PiInstallation
) {
  const [before, after, dist] = yield* Effect.all(
    [
      probeSurfaces(baseline.entry, baseline.root),
      probeSurfaces(candidate.entry, candidate.root),
      changedPaths(join(baseline.root, 'dist'), join(candidate.root, 'dist')),
    ],
    { concurrency: 'unbounded' }
  )
  const declarations = (keep: (status: string) => boolean) =>
    dist
      .filter(change => change.path.endsWith('.d.ts') && keep(change.status))
      .map(change => `dist/${change.path}`)
  return {
    exports: nameDelta(before.exports, after.exports),
    declarations: {
      added: declarations(status => status === 'A'),
      removed: declarations(status => status === 'D'),
      changed: declarations(status => status !== 'A' && status !== 'D'),
    },
    tools: {
      ...nameDelta(Object.keys(before.tools), Object.keys(after.tools)),
      changed: Object.keys(after.tools).filter(
        name => name in before.tools && before.tools[name] !== after.tools[name]
      ),
    },
    internals: nameDelta(before.internals, after.internals),
  } satisfies Surfaces
})

const compareDocs = Effect.fnUntraced(function* (
  pages: readonly string[],
  baseline: PiInstallation,
  candidate: PiInstallation
) {
  const fs = yield* FileSystem.FileSystem
  const changes = yield* Effect.forEach(
    pages,
    page =>
      Effect.gen(function* () {
        const before = join(baseline.root, page)
        const after = join(candidate.root, page)
        const inBaseline = yield* fs.exists(before)
        const inCandidate = yield* fs.exists(after)
        if (!inBaseline && !inCandidate) return Option.some({ page, diff: 'Missing from both.' })
        if (!inCandidate) return Option.some({ page, diff: 'Removed from the candidate.' })
        if (!inBaseline) return Option.some({ page, diff: 'Added in the candidate.' })
        const stdout = yield* diffNoIndex(before, after, ['--no-color'])
        if (stdout === '') return Option.none<DocChange>()
        const hunks = stdout.indexOf('\n@@')
        return Option.some({
          page,
          diff: hunks === -1 ? 'Changed outside its text.' : stdout.slice(hunks + 1).trimEnd(),
        })
      }),
    { concurrency: 8 }
  )
  return Arr.getSomes(changes)
})

const extractChangelog = Effect.fnUntraced(function* (
  pins: PiPins,
  newRelease: boolean,
  candidate: PiInstallation
) {
  if (!newRelease) return { kind: 'same-release', markdown: '' } satisfies PiChangelog
  const fs = yield* FileSystem.FileSystem
  const sections = (yield* fs.readFileString(join(candidate.root, 'CHANGELOG.md'))).split(
    /^(?=## )/m
  )
  const start = sections.findIndex(section => section.startsWith(`## [${pins.candidate}]`))
  const end = sections.findIndex(section => section.startsWith(`## [${pins.pin}]`))
  return start === -1 || end === -1 || start >= end
    ? ({ kind: 'not-compared', markdown: '' } satisfies PiChangelog)
    : ({
        kind: 'range',
        markdown: sections.slice(start, end).join('').trim(),
      } satisfies PiChangelog)
})

const resolveCandidateAt = (releasePath: string) =>
  resolvePiPackage.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ env: { DEV_PI_RELEASE: releasePath } })
    )
  )

const assertRealDirectory = Effect.fnUntraced(function* (path: string, label: string) {
  const info = yield* Effect.sync(() => lstatIfExists(path))
  if (info !== undefined && (info.isSymbolicLink() || !info.isDirectory()))
    return yield* new PiUpgradeError({
      message: `Refusing upgrade: ${label} is not a real directory (${path}).`,
    })
})

const pruneCandidateCache = Effect.fnUntraced(function* (keepEntry: string) {
  const fs = yield* FileSystem.FileSystem
  yield* assertRealDirectory(candidateRelease, 'Pi candidate cache')
  if (!(yield* fs.exists(candidateRelease))) return
  const entries = yield* fs.readDirectory(candidateRelease)
  yield* Effect.forEach(
    entries.filter(entry => entry !== keepEntry),
    entry => fs.remove(join(candidateRelease, entry), { recursive: true, force: true }),
    { concurrency: 4 }
  )
})

export const ensureCandidate = Effect.fnUntraced(function* (
  version: PiVersion,
  baselineVersion?: PiVersion
) {
  const fs = yield* FileSystem.FileSystem
  const targetDir = candidatePathForVersion(version)
  yield* assertRealDirectory(upgradeHome, 'Upgrade staging directory')
  yield* assertRealDirectory(candidateRelease, 'Pi candidate cache')
  yield* assertRealDirectory(targetDir, `Pi ${version} cache entry`)
  yield* fs.makeDirectory(upgradeHome, { recursive: true, mode: 0o700 })
  yield* fs.makeDirectory(candidateRelease, { recursive: true, mode: 0o700 })
  yield* assertRealDirectory(candidateRelease, 'Pi candidate cache')

  const cached = yield* resolveCandidateAt(targetDir).pipe(
    Effect.tap(installed =>
      fs.exists(installed.entry).pipe(
        Effect.filterOrFail(
          hasEntry => installed.version === version && hasEntry,
          () =>
            new PiUpgradeError({
              message: 'Cached Pi candidate missing dev-bundle or version mismatch',
            })
        )
      )
    ),
    Effect.option
  )
  if (Option.isSome(cached)) {
    yield* pruneCandidateCache(version)
    return { candidate: cached.value, cached: true }
  }

  const stagingDir = join(candidateRelease, `.${version}.staging`)
  yield* assertRealDirectory(stagingDir, `Pi ${version} staging directory`)
  yield* fs.remove(stagingDir, { recursive: true, force: true })
  const sourcePi = piRepoRoot(checkout)
  const sourceHead = (yield* run('git', ['-C', sourcePi, 'rev-parse', 'HEAD'])).stdout.trim()
  const cloned = yield* streamed(
    'git',
    ['clone', '--quiet', '--no-checkout', sourcePi, stagingDir],
    {},
    checkout
  )
  if (!cloned.passed) {
    yield* fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)
    return yield* new PiUpgradeError({
      message: `Cannot clone vendor/dev-foundation into ${stagingDir}:\n${lastLines(cloned.output, failureTailLines)}`,
    })
  }
  const checkedOut = yield* streamed(
    'git',
    ['checkout', '--quiet', '-B', 'dev', sourceHead],
    {},
    stagingDir
  )
  if (!checkedOut.passed) {
    yield* fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)
    return yield* new PiUpgradeError({
      message: `Cannot check out vendor/dev-foundation HEAD ${sourceHead} in ${stagingDir}:\n${lastLines(checkedOut.output, failureTailLines)}`,
    })
  }
  const targetTag = `v${version}`
  const fetchSpecs = [`refs/tags/${targetTag}:refs/tags/${targetTag}`]
  const needsRebase = baselineVersion !== undefined && baselineVersion !== version
  if (needsRebase) {
    const baseTag = `v${baselineVersion}`
    const hasBaseTag = yield* run(
      'git',
      ['rev-parse', '--verify', '--quiet', `refs/tags/${baseTag}`],
      {
        cwd: stagingDir,
        exitCodes: [0, 1],
      }
    )
    if (hasBaseTag.exitCode !== 0) fetchSpecs.push(`refs/tags/${baseTag}:refs/tags/${baseTag}`)
  }
  const fetched = yield* streamed(
    'git',
    ['fetch', '--quiet', upstreamPiRepo, ...fetchSpecs],
    {},
    stagingDir
  )
  if (!fetched.passed) {
    yield* fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)
    return yield* new PiUpgradeError({
      message: `Cannot fetch upstream Pi tags (${fetchSpecs.join(', ')}):\n${lastLines(fetched.output, failureTailLines)}`,
    })
  }
  if (needsRebase) {
    const baseTag = `v${baselineVersion}`
    const rebased = yield* streamed('git', ['rebase', '--onto', targetTag, baseTag], {}, stagingDir)
    if (!rebased.passed) {
      yield* run('git', ['rebase', '--abort'], { cwd: stagingDir, exitCodes: [0, 1] }).pipe(
        Effect.ignore
      )
      yield* fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)
      return yield* new PiUpgradeError({
        message: `Cannot rebase fork seam commits from ${baseTag} onto ${targetTag}:\n${lastLines(rebased.output, failureTailLines)}`,
      })
    }
  }
  const install = yield* streamed('npm', ['ci', ...npmInstallFlags], {}, stagingDir)
  if (!install.passed) {
    yield* fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)
    return yield* new PiUpgradeError({
      message: `Cannot install dependencies for Pi ${version} in ${stagingDir}:\n${lastLines(install.output, failureTailLines)}`,
    })
  }
  const hydrate = yield* streamed('npm', ['run', 'hydrate:model-data'], {}, stagingDir)
  if (!hydrate.passed) {
    yield* fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)
    return yield* new PiUpgradeError({
      message: `Cannot hydrate model data for Pi ${version} in ${stagingDir}:\n${lastLines(hydrate.output, failureTailLines)}`,
    })
  }
  yield* Effect.tryPromise({
    try: () => buildPiBundle(checkout, { piRoot: stagingDir }),
    catch: failure(`Cannot build runtime bundle for ${version} in ${stagingDir}`),
  }).pipe(
    Effect.tapError(() =>
      fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)
    )
  )
  const staged = yield* resolveCandidateAt(stagingDir)
  if (staged.version !== version) {
    yield* fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)
    return yield* new PiUpgradeError({
      message: `The rebased Pi ${version} release in ${stagingDir} contains Pi ${staged.version}.`,
    })
  }
  yield* fs.remove(targetDir, { recursive: true, force: true })
  yield* fs.rename(stagingDir, targetDir)
  yield* pruneCandidateCache(version)
  const candidate = yield* resolveCandidateAt(targetDir)
  return { candidate, cached: false }
})

export const comparePi = Effect.fnUntraced(function* (pin: PiVersion, version: PiVersion) {
  const pins: PiPins = { pin, candidate: version }
  const baseline = yield* resolvePiPackage
  const newRelease = pins.pin !== pins.candidate
  const drifted = baseline.version !== pins.pin
  const { candidate, cached } = yield* ensureCandidate(pins.candidate, pins.pin)
  const pages = PI_CONTRACT_PAGES
  const [changelog, surfaces, docs, baselineAudit, candidateAudit] = yield* Effect.all(
    [
      extractChangelog(pins, newRelease, candidate),
      compareSurfaces(baseline, candidate),
      compareDocs(pages, baseline, candidate),
      auditAt(baseline.release, 'production'),
      auditAt(candidate.release, 'production'),
    ],
    { concurrency: 'unbounded' }
  )
  return {
    pins,
    baselineVersion: baseline.version,
    candidateReleasePath: candidate.release,
    cached,
    drifted,
    changelog,
    surfaces,
    pages,
    docs,
    audit: candidateAudit,
    auditDelta: diffAudit(baselineAudit, candidateAudit),
  } satisfies PiComparison
})

export const refuseSelectedRelease = Effect.fnUntraced(function* (command: string) {
  if (Option.isSome(yield* Config.option(Config.String('DEV_PI_RELEASE'))))
    return yield* new PiUpgradeError({
      message: `Refusing ${command}: DEV_PI_RELEASE selects another Pi release. Unset it first.`,
    })
})
