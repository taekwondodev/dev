import { basename, dirname, join, relative } from 'node:path'
import * as Arr from 'effect/Array'
import * as Context from 'effect/Context'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { errorText } from '../src/core/error-text.ts'
import { resolvePiPackage } from '../src/core/pi-runtime.ts'
import { holdExistingInstallationForRemoval } from '../src/core/lock-file.ts'
import { WorkspaceAuthority } from '../src/workspace/authority.ts'
import { defaultAuthorityRoot } from '../src/workspace/authority-root.ts'
import { claimUpgradeWorktree, type UpgradeWorktreeClaim } from '../src/workspace/upgrade.ts'
import { checkout, git, npmInstallFlags, run, streamed, upgradeHome } from './checkout.ts'
import {
  type AuditDelta,
  type AuditSummary,
  auditAt,
  auditDeltaRow,
  auditRow,
  diffAudit,
} from './npm-audit.ts'
import { PiVersion } from './pi-pin.ts'
import {
  PI_CHANGELOG_URL,
  comparePi,
  describePiSurfaces,
  latestVersion,
  refuseSelectedRelease,
  type PiComparison,
} from './pi-upgrade.ts'
import { cell, counted, fence, lastLines, listed } from './report.ts'
import {
  checkRunner,
  type CheckOutcome,
  type CheckRun,
  runUpgradeChecks,
} from './upgrade-checks.ts'

export class UpgradeError extends Schema.TaggedError<
  UpgradeError,
  { readonly brand: unique symbol }
>()('UpgradeError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const worktree = join(upgradeHome, 'worktree')
const summaryPath = join(upgradeHome, 'summary.md')
const dossierPath = join(upgradeHome, 'dossier.json')
const piChangelogPath = join(upgradeHome, 'pi-changelog.md')
const piDocsDiffPath = join(upgradeHome, 'pi-docs.diff')
const npmChangelogsDir = join(upgradeHome, 'npm-changelogs')
const checkReportPath = join(upgradeHome, 'checks.json')
const branchPrefix = 'chore/upgrade-'
const manifestFiles = ['package.json', 'package-lock.json']
const nodeMajor = Number(process.versions.node.split('.')[0])
const NPM_LOOKUPS = 8
const NPM_CHANGELOG_MAX_LINES = 160

const Versions = Schema.Record(Schema.String, Schema.String)
type Versions = typeof Versions.Type

const Manifest = Schema.Struct({
  dependencies: Schema.optional(Versions),
  devDependencies: Schema.optional(Versions),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  config: Schema.Struct({ pi: PiVersion }),
})
type Manifest = typeof Manifest.Type

const ManifestDocument = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

const PublishedVersions = Schema.fromJsonString(
  Schema.Union([
    Schema.String,
    Schema.NonEmptyArray(Schema.String),
    Schema.Struct({ error: Schema.Struct({ code: Schema.String, summary: Schema.String }) }),
  ])
)

const Lockfile = Schema.fromJsonString(
  Schema.Struct({
    packages: Schema.Record(
      Schema.String,
      Schema.Struct({ hasInstallScript: Schema.optional(Schema.Boolean) })
    ),
  })
)

const PackageMetadata = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.optional(Schema.String),
    homepage: Schema.optional(Schema.String),
    repository: Schema.optional(
      Schema.Union([Schema.String, Schema.Struct({ url: Schema.optional(Schema.String) })])
    ),
  })
)

interface ManifestFile {
  readonly document: Record<string, unknown>
  readonly manifest: Manifest
}

export type DependencySection = 'dependencies' | 'devDependencies' | 'overrides'

export interface Change {
  readonly name: string
  readonly section: DependencySection
  readonly from: string | undefined
  readonly to: string | undefined
}

export interface DependencyEvidence extends Change {
  readonly breaking: boolean
  readonly installedVersion: string | undefined
  readonly repository: string | undefined
  readonly homepage: string | undefined
  readonly changelogPath: string | undefined
}

export interface InstallScriptsDelta {
  readonly added: readonly string[]
  readonly removed: readonly string[]
  readonly unchanged: readonly string[]
}

export interface StepResult {
  readonly step: string
  readonly command: string
  readonly passed: boolean
  readonly ms: number
  readonly output: string
}

export interface Verification {
  readonly install: StepResult
  readonly checks: Option.Option<CheckRun>
  readonly pi: Option.Option<PiComparison>
  readonly audit: Option.Option<AuditSummary>
  readonly auditDelta: Option.Option<AuditDelta>
  readonly installScripts: Option.Option<InstallScriptsDelta>
  readonly dependencies: readonly DependencyEvidence[]
}

export interface Upgrade {
  readonly branch: string | undefined
  readonly baseCommit: string
  readonly headCommit: string | undefined
  readonly pins: { readonly from: PiVersion; readonly to: PiVersion }
  readonly changes: readonly Change[]
  readonly verification: Verification
}

const failure = (what: string) => (cause: unknown) =>
  new UpgradeError({ message: `${what}: ${errorText(cause)}`, cause })

const say = (text: string) =>
  Effect.sync(() => {
    process.stdout.write(text)
  })

const today = Effect.gen(function* () {
  return DateTime.formatIsoDate(DateTime.setZone(yield* DateTime.now, DateTime.zoneMakeLocal()))
})

export const claimUpgrade = (authorityRoot: string) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const authority = new WorkspaceAuthority(authorityRoot)
        try {
          return { authority, claim: claimUpgradeWorktree(authority, checkout) }
        } catch (cause) {
          authority.close()
          throw cause
        }
      },
      catch: cause => new UpgradeError({ message: errorText(cause), cause }),
    }),
    ({ authority, claim }) =>
      Effect.sync(() => {
        try {
          claim.release()
        } finally {
          authority.close()
        }
      })
  )

export class UpgradeWorktree extends Context.Service<UpgradeWorktree, UpgradeWorktreeClaim>()(
  'dev/scripts/upgrade/UpgradeWorktree'
) {}

export const upgradeWorktreeLayer = (authorityRoot: string) =>
  Layer.effect(
    UpgradeWorktree,
    Effect.map(claimUpgrade(authorityRoot), ({ claim }) => claim)
  )

const structural = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const claim = yield* UpgradeWorktree
  return yield* Effect.acquireUseRelease(
    Effect.try({ try: claim.structure, catch: failure('Cannot change the upgrade worktree') }),
    () => effect,
    release => Effect.sync(release)
  )
})

const inWorktree = (args: readonly string[]) => git(['-C', worktree, ...args])

const lines = (text: string): readonly string[] => text.split('\n').filter(line => line !== '')

const parseManifest = Effect.fnUntraced(function* (text: string, source: string) {
  const unreadable = failure(`Cannot read package.json at ${source}`)
  const document = yield* Schema.decodeEffect(ManifestDocument)(text).pipe(
    Effect.mapError(unreadable)
  )
  const manifest = yield* Schema.decodeUnknownEffect(Manifest)(document).pipe(
    Effect.mapError(unreadable)
  )
  return { document, manifest } satisfies ManifestFile
})

const manifestAt = Effect.fnUntraced(function* (revision: string) {
  return yield* parseManifest(yield* git(['show', `${revision}:package.json`]), revision)
})

const versionSpec = /^([~^]?)((\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?)$/

const prereleaseOrder = (left: string | undefined, right: string | undefined): number => {
  if (left === right) return 0
  if (left === undefined) return 1
  if (right === undefined) return -1
  const a = left.split('.')
  const b = right.split('.')
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const [x, y] = [a[index], b[index]]
    if (x === y) continue
    const [xn, yn] = [/^\d+$/.test(x), /^\d+$/.test(y)]
    if (xn && yn) return Number(x) - Number(y)
    if (xn !== yn) return xn ? -1 : 1
    return x < y ? -1 : 1
  }
  return a.length - b.length
}

const newer = (candidate: string, current: string): boolean => {
  const a = versionSpec.exec(candidate)
  const b = versionSpec.exec(current)
  if (a === null || b === null) return false
  for (const index of [3, 4, 5]) {
    const order = Number(a[index]) - Number(b[index])
    if (order !== 0) return order > 0
  }
  return prereleaseOrder(a[6], b[6]) > 0
}

export const isBreaking = ({ from, to }: Pick<Change, 'from' | 'to'>): boolean => {
  if (from === undefined || to === undefined) return true
  const before = versionSpec.exec(from)
  const after = versionSpec.exec(to)
  if (before === null || after === null || before[6] !== undefined) return true
  return before[3] !== after[3] || (before[3] === '0' && before[4] !== after[4])
}

const publishedVersion = Effect.fnUntraced(function* (name: string, range: string) {
  const { stdout } = yield* run('npm', ['view', `${name}@${range}`, 'version', '--json'], {
    exitCodes: [0, 1],
  })
  const published = yield* Schema.decodeEffect(PublishedVersions)(stdout).pipe(
    Effect.mapError(failure(`Cannot read the ${name} releases matching ${range}`))
  )
  if (typeof published === 'string') return Option.some(published)
  if (!('error' in published)) return Option.some(Arr.lastNonEmpty(published))
  if (published.error.code === 'E404') return Option.none<string>()
  return yield* new UpgradeError({
    message: `Cannot read the ${name} releases matching ${range}: ${published.error.summary}`,
  })
})

const target = Effect.fnUntraced(function* (name: string, spec: string) {
  const parsed = versionSpec.exec(spec)
  if (parsed === null) return spec
  const range = name === '@types/node' ? String(nodeMajor) : 'latest'
  const published = yield* publishedVersion(name, range)
  return Option.isSome(published) && newer(published.value, parsed[2])
    ? `${parsed[1]}${published.value}`
    : spec
})

const upgradedVersions = Effect.fnUntraced(function* (versions: Versions | undefined) {
  if (versions === undefined) return undefined
  const entries = yield* Effect.forEach(
    Object.entries(versions),
    ([name, spec]) => target(name, spec).pipe(Effect.map(to => [name, to] as const)),
    { concurrency: NPM_LOOKUPS }
  )
  return Object.fromEntries(entries)
})

const overrideTarget = Effect.fnUntraced(function* (
  name: string,
  value: unknown,
  pinned: Versions
) {
  if (!Predicate.isString(value)) return value
  const parsed = versionSpec.exec(value)
  if (parsed === null) return value
  const dependency = pinned[name]
  return dependency === undefined
    ? yield* target(name, value)
    : `${parsed[1]}${dependency.replace(/^[~^]/, '')}`
})

const pinnedManifest = (document: Record<string, unknown>, pi: PiVersion): string =>
  `${JSON.stringify(
    {
      ...document,
      config: { ...(Predicate.isObject(document.config) ? document.config : {}), pi },
    },
    null,
    2
  )}\n`

const upgradedManifest = Effect.fnUntraced(function* (
  { document, manifest }: ManifestFile,
  pi: PiVersion
) {
  const [dependencies, devDependencies] = yield* Effect.all(
    [upgradedVersions(manifest.dependencies), upgradedVersions(manifest.devDependencies)],
    { concurrency: 'unbounded' }
  )
  const pinned: Versions = { ...dependencies, ...devDependencies }
  const overrides =
    manifest.overrides === undefined
      ? undefined
      : Object.fromEntries(
          yield* Effect.forEach(
            Object.entries(manifest.overrides),
            ([name, value]) =>
              overrideTarget(name, value, pinned).pipe(Effect.map(to => [name, to] as const)),
            { concurrency: NPM_LOOKUPS }
          )
        )
  const upgraded: Record<string, unknown> = { ...document }
  if (dependencies !== undefined) upgraded.dependencies = dependencies
  if (devDependencies !== undefined) upgraded.devDependencies = devDependencies
  if (overrides !== undefined) upgraded.overrides = overrides
  return pinnedManifest(upgraded, pi)
})

const stringOverrides = (overrides: Record<string, unknown> | undefined): Versions => {
  if (overrides === undefined) return {}
  const entries: [string, string][] = []
  for (const [name, value] of Object.entries(overrides))
    if (Predicate.isString(value)) entries.push([name, value])
  return Object.fromEntries(entries)
}

const changedVersions = (
  section: DependencySection,
  base: Versions = {},
  head: Versions = {}
): readonly Change[] =>
  [...new Set([...Object.keys(base), ...Object.keys(head)])]
    .toSorted()
    .flatMap(name =>
      base[name] === head[name] ? [] : [{ name, section, from: base[name], to: head[name] }]
    )

export const dependencyChanges = (base: Manifest, head: Manifest): readonly Change[] => [
  ...changedVersions('dependencies', base.dependencies, head.dependencies),
  ...changedVersions('devDependencies', base.devDependencies, head.devDependencies),
  ...changedVersions('overrides', stringOverrides(base.overrides), stringOverrides(head.overrides)),
]

const worktreePaths = Effect.fnUntraced(function* (flags: readonly string[]) {
  const { stdout } = yield* run('git', [
    '-C',
    worktree,
    'status',
    '--porcelain',
    '-z',
    '--untracked-files=all',
    ...flags,
  ])
  const entries = stdout.split('\0')
  const paths: string[] = []
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    if (entry === undefined || entry === '') continue
    const status = entry.slice(0, 2)
    paths.push(entry.slice(3))
    if (status.includes('R') || status.includes('C')) index++
  }
  return paths
})

const isCoordinationArtifact = (path: string): boolean =>
  path === '.dev/coordination/installation.lock' ||
  path.startsWith('.dev/coordination/conversations/') ||
  /^\.dev\/coordination\/conversations\.[0-9a-f-]{36}\.retired\//.test(path)

const reclaimWorktree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(worktree))) {
    yield* structural(git(['worktree', 'prune']))
    return false
  }
  const refuse = (reason: string) =>
    new UpgradeError({ message: `Refusing to reuse ${worktree}: ${reason}.` })
  if ((yield* inWorktree(['rev-parse', '--show-toplevel'])) !== (yield* fs.realPath(worktree)))
    return yield* refuse('it is not a Git worktree; remove the directory first')
  return yield* Effect.acquireUseRelease(
    Effect.try({
      try: () => holdExistingInstallationForRemoval(worktree),
      catch: cause => {
        const detail = errorText(cause).trim().replace(/\.+$/, '')
        return refuse(
          detail.startsWith('Target installation is still in use:')
            ? 'a dev session or maintenance process is running from it; stop that process and retry'
            : `${detail}; inspect or remove ${join(worktree, '.dev', 'coordination')} and retry`
        )
      },
    }),
    () =>
      Effect.gen(function* () {
        const leftovers = (yield* worktreePaths(['--ignored'])).filter(
          path =>
            !path.startsWith('node_modules/') &&
            !path.startsWith('.dev/native/') &&
            !path.startsWith('.dev/dist/') &&
            path !== '.dev/pi-release' &&
            !isCoordinationArtifact(path) &&
            basename(path) !== '.DS_Store'
        )
        const unreferenced = yield* inWorktree([
          'rev-list',
          'HEAD',
          '--not',
          '--branches',
          '--remotes',
        ])
        const ownAttempt =
          unreferenced === '' && leftovers.every(path => manifestFiles.includes(path))
        if (!ownAttempt && leftovers.length > 0)
          return yield* refuse(
            `it has uncommitted or ignored files (${listed(leftovers)}); commit or remove them`
          )
        if (unreferenced !== '')
          return yield* refuse(
            `it has detached commits not on any branch; inspect ${worktree} or save them to a branch first`
          )
        if (leftovers.length > 0) yield* inWorktree(['reset', '--quiet', '--hard'])
        yield* fs.remove(join(worktree, 'node_modules'), { recursive: true, force: true })
        yield* fs.remove(join(worktree, '.dev', 'dist'), { recursive: true, force: true })
        yield* fs.remove(join(worktree, '.dev', 'pi-release'), { recursive: true, force: true })
        yield* fs.remove(join(worktree, '.dev', 'coordination'), { recursive: true, force: true })
        return true
      }),
    release => Effect.sync(release)
  )
})

export const placeWorktree = Effect.fnUntraced(function* (start: string) {
  const reused = yield* reclaimWorktree
  yield* structural(
    reused
      ? inWorktree(['switch', '--quiet', '--detach', start])
      : git(['worktree', 'add', '--quiet', '--detach', worktree, start])
  )
})

const freeBranch = Effect.fnUntraced(function* (date: string) {
  for (let attempt = 1; attempt <= 100; attempt += 1) {
    const branch = `${branchPrefix}${date}${attempt === 1 ? '' : `-${attempt}`}`
    const local = yield* git(['branch', '--list', branch])
    const remote = yield* git(['ls-remote', '--heads', 'origin', branch])
    if (local === '' && remote === '') return branch
  }
  return yield* new UpgradeError({ message: `No free ${branchPrefix}${date} branch name` })
})

const install = Effect.gen(function* () {
  const result = yield* streamed('npm', ['update', ...npmInstallFlags], {}, worktree)
  return {
    step: 'install',
    command: 'npm update --ignore-scripts',
    passed: result.passed,
    ms: result.ms,
    output: result.output,
  } satisfies StepResult
})

const parseInstallScripts = (raw: string, source: string) =>
  Schema.decodeEffect(Lockfile)(raw).pipe(
    Effect.map(lockfile =>
      Arr.dedupe(
        Object.entries(lockfile.packages)
          .filter(([, entry]) => entry.hasInstallScript === true)
          .map(([path]) => path.replace(/^.*node_modules\//, ''))
      ).toSorted()
    ),
    Effect.mapError(failure(`Cannot read ${source}`))
  )

const readInstallScriptsDelta = Effect.fnUntraced(function* (baseCommit: string) {
  const fs = yield* FileSystem.FileSystem
  const [baseText, headText] = yield* Effect.all(
    [
      run('git', ['show', `${baseCommit}:package-lock.json`], { exitCodes: [0, 128] }).pipe(
        Effect.map(result => (result.exitCode === 0 ? Option.some(result.stdout) : Option.none()))
      ),
      fs.readFileString(join(worktree, 'package-lock.json')),
    ],
    { concurrency: 2 }
  )
  const head = yield* parseInstallScripts(headText, 'the upgraded package-lock.json')
  const base = Option.isSome(baseText)
    ? yield* parseInstallScripts(baseText.value, `package-lock.json at ${baseCommit}`)
    : []
  return {
    added: head.filter(name => !base.includes(name)),
    removed: base.filter(name => !head.includes(name)),
    unchanged: head.filter(name => base.includes(name)),
  } satisfies InstallScriptsDelta
})

const normalizeRepoUrl = (raw: string | undefined): string | undefined => {
  if (raw === undefined || raw.trim() === '') return undefined
  const trimmed = raw.trim()
  if (trimmed.startsWith('github:')) return `https://github.com/${trimmed.slice('github:'.length)}`
  return trimmed.replace(/^git\+/, '').replace(/\.git$/, '')
}

const sanitizePackageFile = (name: string): string =>
  `${name.replace(/^@/, '').replaceAll('/', '__')}.md`

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)

const matchesVersionHeading = (section: string, version: string): boolean => {
  const firstLine = section.split('\n', 1)[0] ?? ''
  return new RegExp(`^##\\s+\\[?v?${escapeRegExp(version)}(?:\\]|\\s|$)`).test(firstLine)
}

const stripRangePrefix = (spec: string | undefined): string | undefined =>
  spec?.replace(/^[~^]/, '')

export const extractNpmChangelogExcerpt = (
  content: string,
  from: string | undefined,
  to: string | undefined
): string => {
  const fromVersion = stripRangePrefix(from)
  const toVersion = stripRangePrefix(to)
  const sections = content.split(/^(?=## )/m)
  if (toVersion !== undefined && fromVersion !== undefined) {
    const start = sections.findIndex(section => matchesVersionHeading(section, toVersion))
    const end = sections.findIndex(section => matchesVersionHeading(section, fromVersion))
    if (start !== -1 && end !== -1 && start < end) return sections.slice(start, end).join('').trim()
  }
  return content.split('\n').slice(0, NPM_CHANGELOG_MAX_LINES).join('\n').trim()
}

export const collectDependencyEvidence = Effect.fnUntraced(function* (
  changes: readonly Change[],
  root: string = worktree,
  changelogsDir: string = npmChangelogsDir
) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.remove(changelogsDir, { recursive: true, force: true })
  if (changes.length === 0) return [] as readonly DependencyEvidence[]
  yield* fs.makeDirectory(changelogsDir, { recursive: true, mode: 0o700 })
  const byPackage = new Map<string, Change>()
  for (const change of changes) if (!byPackage.has(change.name)) byPackage.set(change.name, change)
  const fetched = yield* Effect.forEach(
    [...byPackage.values()],
    change =>
      Effect.gen(function* () {
        const pkgDir = join(root, 'node_modules', ...change.name.split('/'))
        const pkgJsonPath = join(pkgDir, 'package.json')
        const metadata = (yield* fs.exists(pkgJsonPath))
          ? yield* fs
              .readFileString(pkgJsonPath)
              .pipe(Effect.flatMap(Schema.decodeEffect(PackageMetadata)), Effect.option)
          : Option.none()
        const rawRepo = Option.flatMap(metadata, info =>
          info.repository === undefined
            ? Option.none()
            : Option.some(
                typeof info.repository === 'string' ? info.repository : info.repository.url
              )
        )
        const repository = normalizeRepoUrl(Option.getOrUndefined(rawRepo))
        const homepage = Option.getOrUndefined(metadata)?.homepage
        const installedVersion = Option.getOrUndefined(metadata)?.version
        let changelogPath: string | undefined
        for (const candidate of ['CHANGELOG.md', 'changelog.md', 'HISTORY.md', 'CHANGES.md']) {
          const full = join(pkgDir, candidate)
          if (!(yield* fs.exists(full))) continue
          const raw = yield* fs.readFileString(full).pipe(Effect.option)
          if (Option.isNone(raw)) continue
          const excerpt = extractNpmChangelogExcerpt(raw.value, change.from, change.to)
          if (excerpt.length === 0) continue
          const destination = join(changelogsDir, sanitizePackageFile(change.name))
          yield* fs.writeFileString(destination, `${excerpt}\n`)
          changelogPath = relative(checkout, destination)
          break
        }
        return [change.name, { installedVersion, repository, homepage, changelogPath }] as const
      }),
    { concurrency: 8 }
  )
  const evidenceByPackage = new Map(fetched)
  return changes.map(change => {
    const info = evidenceByPackage.get(change.name)
    return {
      ...change,
      breaking: isBreaking(change),
      installedVersion: info?.installedVersion,
      repository: info?.repository,
      homepage: info?.homepage,
      changelogPath: info?.changelogPath,
    } satisfies DependencyEvidence
  })
})

const verify = Effect.fnUntraced(function* (
  baseCommit: string,
  base: Manifest,
  head: Manifest,
  changes: readonly Change[]
) {
  const active = yield* resolvePiPackage
  const skipPiComparison = head.config.pi === base.config.pi && head.config.pi === active.version
  const [pi, installed] = yield* Effect.all(
    [
      skipPiComparison
        ? Effect.succeed(Option.none<PiComparison>())
        : comparePi(base.config.pi, head.config.pi).pipe(Effect.asSome),
      install,
    ],
    { concurrency: 2 }
  )
  const env: Record<string, string> = {
    DEV_PI_RELEASE: Option.isSome(pi) ? pi.value.candidateReleasePath : active.release,
  }
  if (!installed.passed)
    return {
      install: installed,
      checks: Option.none(),
      pi,
      audit: Option.none(),
      auditDelta: Option.none(),
      installScripts: Option.none(),
      dependencies: changes.map(change => ({
        ...change,
        breaking: isBreaking(change),
        installedVersion: undefined,
        repository: undefined,
        homepage: undefined,
        changelogPath: undefined,
      })),
    } satisfies Verification
  const [checks, baseAudit, headAudit, scripts, dependencies] = yield* Effect.all(
    [
      runUpgradeChecks(worktree, env, checkReportPath),
      auditAt(checkout, 'all'),
      auditAt(worktree, 'all'),
      readInstallScriptsDelta(baseCommit),
      collectDependencyEvidence(changes),
    ],
    { concurrency: 'unbounded' }
  )
  return {
    install: installed,
    checks: Option.some(checks),
    pi,
    audit: Option.some(headAudit),
    auditDelta: Option.some(diffAudit(baseAudit, headAudit)),
    installScripts: Option.some(scripts),
    dependencies,
  } satisfies Verification
})

const ranChecks = ({ checks }: Verification): readonly CheckOutcome[] =>
  checks.pipe(
    Option.flatMap(({ outcomes }) => outcomes),
    Option.getOrElse(() => [])
  )

const failures = (verification: Verification): readonly StepResult[] => {
  const { install: installed, checks } = verification
  if (!installed.passed) return [installed]
  if (Option.isSome(checks) && Option.isNone(checks.value.outcomes))
    return [
      {
        step: 'checks',
        command: checkRunner,
        passed: false,
        ms: checks.value.ms,
        output: checks.value.output,
      },
    ]
  return ranChecks(verification)
    .filter(outcome => !outcome.passed)
    .map(({ suite, ...outcome }) => Object.assign(outcome, { step: suite }))
}

const isGreen = (upgrade: Upgrade): boolean => failures(upgrade.verification).length === 0

const dependencyCount = (count: number): string =>
  `${count} ${count === 1 ? 'dependency' : 'dependencies'}`

const commitSubject = (upgrade: Pick<Upgrade, 'pins' | 'changes'>): string => {
  const uniqueDeps = Arr.dedupe(upgrade.changes.map(change => change.name)).length
  const subjects = [
    ...(upgrade.pins.from === upgrade.pins.to ? [] : [`Pi ${upgrade.pins.to}`]),
    ...(uniqueDeps === 0 ? [] : [dependencyCount(uniqueDeps)]),
  ]
  return `chore: upgrade ${subjects.join(' and ')}`
}

const checksSummaryLine = (verification: Verification): string => {
  if (!verification.install.passed)
    return `install failed (${Math.round(verification.install.ms / 1000)} s); checks not run`
  const failed = failures(verification)
  const outcomes = ranChecks(verification)
  const checkMs = Option.match(verification.checks, {
    onNone: () => 0,
    onSome: runResult => runResult.ms,
  })
  if (failed.length === 0)
    return `${counted(outcomes.length, 'check')} passed (install ${Math.round(verification.install.ms / 1000)} s, checks ${Math.round(checkMs / 1000)} s)`
  return `${counted(failed.length, 'check')} failed: ${listed(Arr.dedupe(failed.map(result => result.step)))}`
}

const installScriptsLine = (scripts: Option.Option<InstallScriptsDelta>): string =>
  Option.match(scripts, {
    onNone: () => 'not checked (install failed)',
    onSome: delta => {
      const parts: string[] = []
      if (delta.added.length > 0) parts.push(`new: ${listed(delta.added)}`)
      if (delta.removed.length > 0) parts.push(`removed: ${listed(delta.removed)}`)
      if (parts.length === 0)
        return delta.unchanged.length === 0
          ? 'none'
          : `no new install scripts (${delta.unchanged.length} unchanged)`
      if (delta.unchanged.length > 0) parts.push(`${delta.unchanged.length} unchanged`)
      return parts.join('; ')
    },
  })

const formatAuditSummary = (audit: AuditSummary, delta: AuditDelta | undefined): string => {
  const current = auditRow(audit)
  if (delta === undefined) return current
  if (
    delta.kind === 'delta' &&
    delta.added.length === 0 &&
    delta.worsened.length === 0 &&
    delta.resolved.length === 0 &&
    delta.unchangedCount === 0
  )
    return current
  return `${current}; ${auditDeltaRow(delta)}`
}

const formatPiAuditSummary = (audit: AuditSummary, delta: AuditDelta): string =>
  delta.kind === 'unavailable'
    ? `${auditRow(audit)}; delta ${auditDeltaRow(delta)}`
    : auditDeltaRow(delta)

const shellWord = (argument: string): string =>
  /^[\w./:@=-]+$/.test(argument) ? argument : `'${argument.replaceAll("'", String.raw`'\''`)}'`

const piCandidateLabel = (pi: PiComparison | undefined): string => {
  if (pi === undefined) return ''
  return pi.cached ? ' (cached candidate)' : ' (fresh candidate)'
}

const dossierStatus = (
  installPassed: boolean,
  failedCount: number
): 'green' | 'red' | 'install-failed' => {
  if (!installPassed) return 'install-failed'
  return failedCount === 0 ? 'green' : 'red'
}

export const renderSummary = (upgrade: Upgrade, date: string): string => {
  const { verification } = upgrade
  const failed = failures(verification)
  const pi = Option.getOrUndefined(verification.pi)
  const sections: string[] = [
    `## Upgrade ${failed.length === 0 ? 'green' : `red (${counted(failed.length, 'failure')})`}`,
    [
      upgrade.branch === undefined
        ? `Branch: not created${verification.install.passed ? '' : ' (install failed)'}; base \`${upgrade.baseCommit.slice(0, 12)}\`.`
        : `Branch: \`${upgrade.branch}\` at \`${(upgrade.headCommit ?? '').slice(0, 12)}\` (base \`${upgrade.baseCommit.slice(0, 12)}\`, worktree detached).`,
      upgrade.pins.from === upgrade.pins.to
        ? `Pi: ${upgrade.pins.to} (unchanged).`
        : `Pi: ${upgrade.pins.from} -> ${upgrade.pins.to}${piCandidateLabel(pi)}.`,
    ].join('\n'),
    [
      '| Check | Result |',
      '| --- | --- |',
      `| Checks | ${cell(checksSummaryLine(verification))} |`,
      `| Dependencies | ${cell(
        upgrade.changes.length === 0
          ? 'unchanged'
          : `${upgrade.changes.length} changed${upgrade.changes.some(isBreaking) ? `, ${upgrade.changes.filter(isBreaking).length} breaking` : ''}`
      )} |`,
      `| Install scripts | ${cell(installScriptsLine(verification.installScripts))} |`,
      `| Dev audit | ${cell(
        Option.match(verification.audit, {
          onNone: () => 'not checked (install failed)',
          onSome: audit =>
            formatAuditSummary(audit, Option.getOrUndefined(verification.auditDelta)),
        })
      )} |`,
      ...(pi === undefined
        ? []
        : [
            `| Pi surfaces | ${cell(describePiSurfaces(pi.surfaces))} |`,
            `| Pi docs changed | ${cell(
              pi.docs.length === 0 ? 'none' : listed(pi.docs.map(doc => doc.page))
            )} |`,
            `| Pi audit delta | ${cell(formatPiAuditSummary(pi.audit, pi.auditDelta))} |`,
          ]),
    ].join('\n'),
  ]

  if (upgrade.changes.length > 0) {
    sections.push(
      [
        '### Dependencies',
        [
          '| Package | Section | From | To | Breaking |',
          '| --- | --- | --- | --- | --- |',
          ...upgrade.changes.map(
            change =>
              `| \`${change.name}\` | ${change.section} | ${change.from ?? 'added'} | ${change.to ?? 'removed'} | ${isBreaking(change) ? 'yes' : ''} |`
          ),
        ].join('\n'),
      ].join('\n\n')
    )
  }

  if (failed.length > 0) {
    const piPrefix = pi === undefined ? '' : `DEV_PI_RELEASE=${shellWord(pi.candidateReleasePath)} `
    sections.push(
      [
        '### Failures',
        ...failed.map(result =>
          [
            `#### \`${result.step}\``,
            `Command: \`${result.step === 'install' ? result.command : `${piPrefix}${result.command}`}\``,
            fence('text', lastLines(result.output, 40)),
          ].join('\n\n')
        ),
      ].join('\n\n')
    )
  }

  const dossierFiles = [
    relative(checkout, dossierPath),
    ...(pi !== undefined && pi.changelog.kind === 'range'
      ? [relative(checkout, piChangelogPath)]
      : []),
    ...(pi !== undefined && pi.docs.length > 0 ? [relative(checkout, piDocsDiffPath)] : []),
    ...(verification.dependencies.some(dep => dep.changelogPath !== undefined)
      ? [relative(checkout, npmChangelogsDir)]
      : []),
    ...(Option.isSome(verification.checks) ? [relative(checkout, checkReportPath)] : []),
  ]
  sections.push(
    `Dossier: ${listed(dossierFiles)}`,
    `Verified on ${date} with Node ${process.version}.`
  )
  return `${sections.join('\n\n')}\n`
}

export const writeDossier = Effect.fnUntraced(function* (upgrade: Upgrade, date: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(upgradeHome, { recursive: true, mode: 0o700 })
  const pi = Option.getOrUndefined(upgrade.verification.pi)

  yield* fs.remove(piChangelogPath, { force: true })
  yield* fs.remove(piDocsDiffPath, { force: true })
  if (!upgrade.verification.install.passed) {
    yield* fs.remove(npmChangelogsDir, { recursive: true, force: true })
    yield* fs.remove(checkReportPath, { force: true })
  }

  let writtenChangelogPath: string | undefined
  if (pi !== undefined && pi.changelog.kind === 'range') {
    yield* fs.writeFileString(piChangelogPath, `${pi.changelog.markdown}\n`)
    writtenChangelogPath = relative(checkout, piChangelogPath)
  }

  let writtenDocsDiffPath: string | undefined
  if (pi !== undefined && pi.docs.length > 0) {
    const docsContent = pi.docs
      .map(doc => `## ${doc.page}\n\n${fence('diff', doc.diff)}`)
      .join('\n\n')
    yield* fs.writeFileString(piDocsDiffPath, `${docsContent}\n`)
    writtenDocsDiffPath = relative(checkout, piDocsDiffPath)
  }

  const outcomes = ranChecks(upgrade.verification)
  const failed = failures(upgrade.verification)
  const dossier = {
    status: dossierStatus(upgrade.verification.install.passed, failed.length),
    date,
    nodeVersion: process.version,
    baseCommit: upgrade.baseCommit,
    headCommit: upgrade.headCommit ?? null,
    branch: upgrade.branch ?? null,
    worktree: relative(checkout, worktree),
    pi:
      pi === undefined
        ? {
            from: upgrade.pins.from,
            to: upgrade.pins.to,
            changed: upgrade.pins.from !== upgrade.pins.to,
            changelogUrl: PI_CHANGELOG_URL,
          }
        : {
            from: upgrade.pins.from,
            to: upgrade.pins.to,
            changed: upgrade.pins.from !== upgrade.pins.to,
            baselineVersion: pi.baselineVersion,
            drifted: pi.drifted,
            cached: pi.cached,
            candidateReleasePath: pi.candidateReleasePath,
            changelogUrl: PI_CHANGELOG_URL,
            changelogStatus: pi.changelog.kind,
            changelogPath: writtenChangelogPath ?? null,
            docsDiffPath: writtenDocsDiffPath ?? null,
            changedDocPages: pi.docs.map(doc => doc.page),
            surfaces: pi.surfaces,
            audit: pi.audit,
            auditDelta: pi.auditDelta,
          },
    dependencies: upgrade.verification.dependencies,
    installScripts: Option.getOrNull(upgrade.verification.installScripts),
    audit: {
      current: Option.getOrNull(upgrade.verification.audit),
      delta: Option.getOrNull(upgrade.verification.auditDelta),
    },
    checks: {
      installPassed: upgrade.verification.install.passed,
      installMs: upgrade.verification.install.ms,
      totalMs: Option.match(upgrade.verification.checks, {
        onNone: () => 0,
        onSome: runResult => runResult.ms,
      }),
      passedCount: outcomes.filter(outcome => outcome.passed).length,
      failedCount: failed.length,
      reportPath: Option.isSome(upgrade.verification.checks)
        ? relative(checkout, checkReportPath)
        : null,
      failures: failed.map(item => ({
        suite: item.step,
        command: item.command,
        ms: item.ms,
        outputTail: lastLines(item.output, 60),
      })),
    },
  }

  const summary = renderSummary(upgrade, date)
  yield* fs.writeFileString(dossierPath, `${JSON.stringify(dossier, null, 2)}\n`)
  yield* fs.writeFileString(summaryPath, summary)
  yield* say(summary)
})

export const commitLocalBranch = Effect.fnUntraced(function* (
  baseCommit: string,
  pins: { readonly from: PiVersion; readonly to: PiVersion },
  changes: readonly Change[],
  date: string
) {
  const others = (yield* worktreePaths([])).filter(path => !manifestFiles.includes(path))
  if (others.length > 0)
    return yield* new UpgradeError({
      message: `Not committing upgrade branch: the checks changed ${listed(others)} in ${worktree}.`,
    })
  const branch = yield* freeBranch(date)
  const subject = commitSubject({ pins, changes })
  yield* inWorktree(['commit', '--message', subject, '--', ...manifestFiles])
  const headCommit = yield* inWorktree(['rev-parse', 'HEAD'])
  yield* git(['branch', branch, headCommit]).pipe(
    Effect.tapError(() =>
      inWorktree(['reset', '--quiet', '--hard', baseCommit]).pipe(Effect.ignore)
    )
  )
  yield* inWorktree(['reset', '--quiet', '--hard', baseCommit])
  return { branch, headCommit }
})

const runLocalUpgrade = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const date = yield* today
  yield* git(['fetch', '--quiet', 'origin', 'main'])
  const baseCommit = yield* git(['rev-parse', 'origin/main'])
  const base = yield* manifestAt(baseCommit)
  const pi = yield* latestVersion
  const upgradedText = yield* upgradedManifest(base, pi)
  const head = yield* parseManifest(upgradedText, 'the upgraded manifest')
  const changes = dependencyChanges(base.manifest, head.manifest)
  const changed = changes.length > 0 || base.manifest.config.pi !== pi
  if (!changed)
    return yield* say(
      `Nothing to upgrade: main pins the latest Pi ${pi} and every dependency is at its target.\n`
    )
  yield* placeWorktree(baseCommit)
  yield* fs.writeFileString(join(worktree, 'package.json'), upgradedText)
  const verification = yield* verify(baseCommit, base.manifest, head.manifest, changes)
  const pins = { from: base.manifest.config.pi, to: pi }

  if (!verification.install.passed) {
    yield* writeDossier(
      {
        branch: undefined,
        baseCommit,
        headCommit: undefined,
        pins,
        changes,
        verification,
      },
      date
    )
    return yield* new UpgradeError({
      message: `Upgrade install failed in ${worktree}. See ${relative(checkout, summaryPath)} for details.`,
    })
  }

  const committed = yield* commitLocalBranch(baseCommit, pins, changes, date).pipe(
    Effect.tapError(() =>
      writeDossier(
        {
          branch: undefined,
          baseCommit,
          headCommit: undefined,
          pins,
          changes,
          verification,
        },
        date
      ).pipe(Effect.ignore)
    )
  )
  const upgrade: Upgrade = {
    branch: committed.branch,
    baseCommit,
    headCommit: committed.headCommit,
    pins,
    changes,
    verification,
  }
  yield* writeDossier(upgrade, date)
  yield* say(
    isGreen(upgrade)
      ? `Prepared local branch ${committed.branch} (green). Run the dev-upgrade skill to review impact/opportunities and open the PR.\n`
      : `Prepared local branch ${committed.branch} (red). Inspect ${relative(checkout, dossierPath)}, fix on ${committed.branch} in another worktree, then open the PR once green.\n`
  )
})

const refuseLinkedWorktree = Effect.gen(function* () {
  const [gitDir, commonDir = ''] = lines(
    yield* git(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])
  )
  if (gitDir !== commonDir)
    return yield* new UpgradeError({
      message: `Refusing upgrade: ${checkout} is a linked worktree. Run npm run pi:update from the repository's main checkout, ${dirname(commonDir)}.`,
    })
})

export const runUpgrade = Effect.gen(function* () {
  yield* refuseSelectedRelease('upgrade')
  yield* refuseLinkedWorktree
  return yield* runLocalUpgrade.pipe(Effect.provide(upgradeWorktreeLayer(defaultAuthorityRoot())))
}).pipe(
  Effect.mapError(error => {
    switch (error._tag) {
      case 'UpgradeError':
        return error
      case 'PiUpgradeError':
        return new UpgradeError({ message: error.message, cause: error })
      default:
        return failure('Upgrade failed')(error)
    }
  }),
  Effect.withSpan('runUpgrade')
)
