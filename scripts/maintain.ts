import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as Arr from 'effect/Array'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as ChildProcess from 'effect/process/ChildProcess'
import * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner'
import { buildDistBundle } from '../src/core/dist-bundle.ts'
import { errorText } from '../src/core/error-text.ts'
import { legacyVisualPackageRepo } from '../src/core/legacy-visual-packages.ts'
import { buildNativeAddon } from './build-addon.ts'
import { buildPiBundle, piRepoRoot } from './build-pi.ts'
import { defaultDataHome, sessionDir } from '../src/launcher/preferences.ts'
import { acquireMaintenance } from '../src/workspace/runtime-coordination.ts'
import { readMainHead, recordUpToDateUpdateCheck } from '../src/launcher/update-check.ts'
import { defaultAuthorityRoot } from '../src/workspace/authority-root.ts'
import { cleanupUpgradeWorkspace } from '../src/workspace/upgrade.ts'
import { linkPiDeclarations, resolvePiPackage } from '../src/core/pi-runtime.ts'
import { checkout, checkoutIsClean, git, npmInstallFlags, run, streamed } from './checkout.ts'
import { removePiPackage, resolvePiAgentDir, updatePiPackages } from './pi-packages.ts'
import { candidateRelease, refuseSelectedRelease } from './pi-upgrade.ts'
import { lastLines } from './report.ts'
import { syncManagedTeca } from './teca-release.ts'
import { claimUpgrade, runUpgrade } from './upgrade.ts'

export class MaintenanceError extends Schema.TaggedError<
  MaintenanceError,
  { readonly brand: unique symbol }
>()('MaintenanceError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const failed = (operation: string, cause: unknown): MaintenanceError =>
  new MaintenanceError({ message: `${operation}: ${errorText(cause)}`, cause })

const reported = (error: { readonly message: string }): MaintenanceError =>
  new MaintenanceError({ message: error.message, cause: error })

const say = (text: string) =>
  Effect.sync(() => {
    process.stdout.write(text)
  })

const assertPrivateDataProtected = Effect.fnUntraced(
  function* (ref: string) {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* fs.exists(join(checkout, '.dev')))) return
    const ignore = (yield* git(['show', `${ref}:.gitignore`])).split(/\r?\n/)
    const tracked = yield* git(['ls-tree', '-r', '--name-only', ref, '--', '.dev'])
    if (
      !ignore.includes('/.dev/') ||
      ignore.some(line => /^!\/?\.dev(?:\/|$)/.test(line)) ||
      tracked
    )
      return yield* new MaintenanceError({
        message:
          'Refusing checkout: private .dev data requires an explicit /.dev/ ignore rule, no .dev negation rules, and no tracked contents. Relocate that data explicitly before using this revision.',
      })
  },
  Effect.mapError(error =>
    error._tag === 'MaintenanceError'
      ? error
      : failed('Cannot verify private data protection', error)
  )
)

const buildNativeInProcess = Effect.tryPromise({
  try: () => buildNativeAddon(checkout),
  catch: cause => failed('Cannot build the native addon', cause),
})

const buildDistInProcess = Effect.tryPromise({
  try: () => buildDistBundle(checkout, { exclusiveInstallationLockHeld: true }),
  catch: cause => failed('Cannot build the bundled entrypoints', cause),
})

const hasPiSubmoduleManifest = (): boolean => existsSync(join(checkout, '.gitmodules'))

const hasPiSubmoduleSource = (): boolean =>
  existsSync(join(piRepoRoot(checkout), 'node_modules', 'typescript', 'bin', 'tsc'))

const buildPiInProcess = Effect.gen(function* () {
  if (!hasPiSubmoduleManifest() && !hasPiSubmoduleSource()) return undefined
  return yield* Effect.tryPromise({
    try: () => buildPiBundle(checkout),
    catch: cause => failed('Cannot build the runtime bundle', cause),
  })
})

const ensureNativeReadyForLock = Effect.gen(function* () {
  if (!existsSync(join(checkout, '.dev', 'native', 'dev-native.node'))) yield* buildNativeInProcess
})

const buildArtifactsInProcess = Effect.gen(function* () {
  const [distEntry, nativePath, piBuilt] = yield* Effect.all(
    [buildDistInProcess, buildNativeInProcess, buildPiInProcess],
    { concurrency: 'unbounded' }
  )
  yield* say(`native addon ready at ${nativePath}\n`)
  yield* say(`bundled entrypoints ready at ${distEntry}\n`)
  if (piBuilt !== undefined) yield* say(`runtime bundle ready at ${piBuilt.bundleDir}\n`)
})

const recordUpdateCheckIfMain = Effect.gen(function* () {
  const head = readMainHead(checkout)
  if (head === undefined) return
  const dataHome = yield* defaultDataHome
  yield* Effect.sync(() => {
    recordUpToDateUpdateCheck(dataHome, head)
  })
}).pipe(Effect.ignore)

const checkTecaHealth = Effect.gen(function* () {
  const tecaModule = yield* Effect.promise(() => import('../src/core/teca-client.ts'))
  const resolved = yield* Effect.try(() => tecaModule.resolveTecaBin()).pipe(Effect.option)
  if (Option.isNone(resolved)) {
    yield* say(
      'teca binary not found in .dev/bin or on PATH. Run dev update (with gh authenticated), install teca on PATH (or set TECA_BIN), or pass --yolo.\n'
    )
    return
  }
  const bin = resolved.value
  const doctor = yield* run(bin, ['doctor', '--json'], { exitCodes: [0, 1, 64] })
  const report = tecaModule.parseTecaDoctorJson(doctor.stdout)
  if (report !== undefined) {
    const nonOk = report.checks.filter(check => check.status !== 'ok')
    const imagesSummary = report.checks.find(check => check.name === 'images')?.summary
    if (nonOk.length === 0) {
      yield* say(
        `teca ready at ${bin}${imagesSummary === undefined ? '' : ` (${imagesSummary})`}\n`
      )
      return
    }
    const lines = nonOk.map(
      check =>
        `  [${check.status}] ${check.name}: ${check.summary}${check.hint === undefined ? '' : ` (${check.hint})`}`
    )
    yield* say(
      `teca doctor (${report.passed ? 'warnings' : 'issues'}) at ${bin}:\n${lines.join('\n')}\n`
    )
    return
  }
  const profiles = yield* run(bin, ['profiles'], { exitCodes: [0, 1] })
  const names = profiles.stdout
    .split(/\r?\n/)
    .map(line => line.trim().split(/\s+/)[0] ?? '')
    .filter(name => name !== '')
  if (profiles.exitCode !== 0) {
    yield* say(
      `teca found at ${bin}, but \`teca profiles\` failed. Run \`teca doctor\` to verify VM prerequisites.\n`
    )
    return
  }
  const hasBase = names.includes('base') || names.includes('default')
  if (!hasBase) {
    yield* say(
      `teca found at ${bin}, but no base/default profile was listed (found: ${names.join(', ') || 'none'}). Run \`teca doctor\` or build a golden image before running sandboxed commands.\n`
    )
    return
  }
  yield* say(`teca ready at ${bin} (profiles: ${names.join(', ')})\n`)
}).pipe(Effect.ignore)

const setup = Effect.fnUntraced(
  function* (requestedDataHome: Option.Option<string>) {
    const fs = yield* FileSystem.FileSystem
    const dataHome = Option.isSome(requestedDataHome)
      ? requestedDataHome.value
      : yield* defaultDataHome
    const hadNative = existsSync(join(checkout, '.dev', 'native', 'dev-native.node'))
    const bootstrapNative = hadNative ? undefined : yield* buildNativeInProcess
    yield* acquireMaintenance()
    if (bootstrapNative === undefined) {
      yield* buildArtifactsInProcess
    } else {
      const [distEntry, piBuilt] = yield* Effect.all([buildDistInProcess, buildPiInProcess], {
        concurrency: 'unbounded',
      })
      yield* say(`native addon ready at ${bootstrapNative}\n`)
      yield* say(`bundled entrypoints ready at ${distEntry}\n`)
      if (piBuilt !== undefined) yield* say(`runtime bundle ready at ${piBuilt.bundleDir}\n`)
    }
    const pi = yield* resolvePiPackage
    yield* linkPiDeclarations
    yield* fs.makeDirectory(dataHome, { recursive: true, mode: 0o700 })
    yield* sessionDir(dataHome)
    const observation = {
      node: process.version,
      pi: { version: pi.version, root: pi.root },
    }
    yield* fs.writeFileString(
      join(dataHome, 'dependency-observation.json'),
      `${JSON.stringify(observation, null, 2)}\n`,
      { mode: 0o600 }
    )
    yield* say(`setup recorded dependencies in ${dataHome}\n`)
    yield* checkTecaHealth
  },
  Effect.scoped,
  Effect.mapError(error =>
    error._tag === 'MaintenanceError' ? error : failed('Setup failed', error)
  )
)

const UPDATE_HANDOFF_ENV = 'DEV_UPDATE_POST_MERGE'

const runPostMergeUpdate = Effect.fnUntraced(
  function* (reinstalled: boolean) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const args = [
      join(checkout, 'scripts', 'maintain.ts'),
      'finish-update',
      ...(reinstalled ? ['--reinstalled'] : []),
    ]
    const handle = yield* spawner.spawn(
      ChildProcess.make(process.execPath, args, {
        cwd: checkout,
        env: { [UPDATE_HANDOFF_ENV]: '1' },
        extendEnv: true,
        stdin: 'ignore',
        stdout: 'inherit',
        stderr: 'inherit',
      })
    )
    return yield* handle.exitCode
  },
  Effect.scoped,
  Effect.mapError(cause => failed('Dev updated, but post-merge steps failed', cause))
)

const packageSource = (entry: unknown): string | undefined => {
  if (typeof entry === 'string') return entry
  if (typeof entry === 'object' && entry !== null && 'source' in entry) {
    const { source } = entry as { readonly source?: unknown }
    return typeof source === 'string' ? source : undefined
  }
  return undefined
}

const installedLegacyVisualPackages = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem
  const settingsPath = join(resolvePiAgentDir(), 'settings.json')
  if (!(yield* fs.exists(settingsPath))) return [] as readonly string[]
  const raw = yield* fs.readFileString(settingsPath).pipe(Effect.option)
  if (Option.isNone(raw)) return [] as readonly string[]
  const parsed = yield* Effect.try(() => JSON.parse(raw.value) as unknown).pipe(Effect.option)
  if (Option.isNone(parsed)) return [] as readonly string[]
  const { value } = parsed
  if (typeof value !== 'object' || value === null || !('packages' in value))
    return [] as readonly string[]
  const { packages } = value as { readonly packages?: unknown }
  if (!Array.isArray(packages)) return [] as readonly string[]
  const found: string[] = []
  const seenRepos = new Set<string>()
  for (const entry of packages) {
    const source = packageSource(entry)
    if (source === undefined) continue
    const repo = legacyVisualPackageRepo(source)
    if (repo !== undefined && !seenRepos.has(repo)) {
      seenRepos.add(repo)
      found.push(source)
    }
  }
  return found
})

const removeLegacyVisualPackages = Effect.gen(function* () {
  const legacy = yield* installedLegacyVisualPackages()
  for (const pkg of legacy) {
    const removed = yield* Effect.tryPromise({
      try: () => removePiPackage(pkg, checkout),
      catch: cause =>
        new MaintenanceError({
          message: `Updated dev, but removing legacy Pi package ${pkg} failed; Pi packages were not updated. Run node scripts/pi-packages.ts remove ${pkg}, then node scripts/pi-packages.ts update:\n${errorText(cause)}`,
          cause,
        }),
    })
    if (removed) yield* say(`removed legacy Pi package ${pkg} (now built into dev)\n`)
  }
})

const hasHydratedPiModels = Effect.fnUntraced(function* (piDir: string) {
  const fs = yield* FileSystem.FileSystem
  const modelDataDir = join(piDir, 'packages', 'ai', 'src', 'providers', 'data')
  if (!(yield* fs.exists(modelDataDir))) return false
  const entries = yield* fs.readDirectory(modelDataDir)
  return entries.some(name => name.endsWith('.json') && !name.startsWith('.'))
})

const ensurePiSubmoduleReady = Effect.fnUntraced(function* (forceRefresh: boolean) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(join(checkout, '.gitmodules')))) return
  const piDir = piRepoRoot(checkout)
  const submoduleMissing = !(yield* fs.exists(join(piDir, 'package.json')))
  if (forceRefresh || submoduleMissing) {
    yield* git(['submodule', 'update', '--init', '--recursive', '--', 'vendor/dev-foundation'])
    yield* say('updated vendor/dev-foundation submodule\n')
  }
  const hasPiLockfile = yield* fs.exists(join(piDir, 'package-lock.json'))
  const hasPiNodeModules = yield* fs.exists(join(piDir, 'node_modules', 'typescript', 'bin', 'tsc'))
  if (hasPiLockfile && (forceRefresh || !hasPiNodeModules)) {
    const piInstall = yield* streamed('npm', ['ci', ...npmInstallFlags], {}, piDir)
    if (!piInstall.passed)
      return yield* new MaintenanceError({
        message: `Updated dev, but installing vendor/dev-foundation dependencies failed; rerun npm --prefix vendor/dev-foundation ci --ignore-scripts && npm --prefix vendor/dev-foundation run hydrate:model-data && npm run build-pi:\n${lastLines(piInstall.output, 40)}`,
      })
    yield* say('reinstalled vendor/dev-foundation dependencies\n')
  }
  const hasModels = yield* hasHydratedPiModels(piDir)
  if (hasPiLockfile && (forceRefresh || !hasModels)) {
    const hydrate = yield* streamed('npm', ['run', 'hydrate:model-data'], {}, piDir)
    if (!hydrate.passed)
      return yield* new MaintenanceError({
        message: `Updated dev, but hydrating model data failed; rerun npm --prefix vendor/dev-foundation run hydrate:model-data && npm run build-pi:\n${lastLines(hydrate.output, 40)}`,
      })
    yield* say('hydrated model data\n')
  }
})

const syncPiSubmodule = Effect.fnUntraced(function* (previous: string, current: string) {
  const fs = yield* FileSystem.FileSystem
  if (!(yield* fs.exists(join(checkout, '.gitmodules')))) return
  const submoduleDiff = yield* run(
    'git',
    ['diff', '--quiet', previous, current, '--', 'vendor/dev-foundation'],
    { exitCodes: [0, 1] }
  )
  yield* ensurePiSubmoduleReady(submoduleDiff.exitCode !== 0)
})

const completeUpdate = Effect.fnUntraced(function* (options: {
  readonly reinstalled: boolean
  readonly maintenanceHeld: boolean
}) {
  if (!options.maintenanceHeld) {
    yield* ensureNativeReadyForLock
    yield* acquireMaintenance()
  }
  yield* ensurePiSubmoduleReady(false)
  yield* buildArtifactsInProcess
  yield* linkPiDeclarations
  if (options.reinstalled) {
    yield* say('reinstalled dependencies from the updated package-lock.json\n')
  }
  const cleanup = yield* Effect.scoped(
    Effect.gen(function* () {
      const { claim } = yield* Effect.mapError(claimUpgrade(defaultAuthorityRoot()), cause =>
        failed('Dev updated, but upgrade cleanup failed', cause)
      )
      return yield* Effect.try({
        try: () => cleanupUpgradeWorkspace(claim, candidateRelease),
        catch: cause => failed('Dev updated, but upgrade cleanup failed', cause),
      })
    })
  )
  yield* say(cleanup)
  yield* recordUpdateCheckIfMain
  yield* removeLegacyVisualPackages
  yield* Effect.tryPromise({
    try: () => updatePiPackages(checkout),
    catch: cause =>
      new MaintenanceError({
        message: `Updated dev, but updating Pi packages failed. Rerun node scripts/pi-packages.ts update:\n${errorText(cause)}`,
        cause,
      }),
  })
  const tecaSync = yield* syncManagedTeca({ checkoutDir: checkout }).pipe(
    Effect.mapError(
      cause =>
        new MaintenanceError({
          message: `Updated dev, but updating teca failed: ${cause.message}`,
          cause,
        })
    )
  )
  switch (tecaSync.status) {
    case 'updated':
      yield* say(
        `updated teca ${tecaSync.previousVersion ?? '(new)'} -> ${tecaSync.version} at ${tecaSync.binPath}\n`
      )
      break
    case 'up-to-date':
      yield* say(`teca already up to date (${tecaSync.version})\n`)
      break
    case 'skipped':
      yield* say(`skipped managed teca update (${tecaSync.reason})\n`)
      break
    case 'unavailable':
      yield* say(
        `teca release check skipped (${tecaSync.reason})${tecaSync.installedVersion === undefined ? '' : `; kept ${tecaSync.installedVersion}`}\n`
      )
      break
  }
  yield* checkTecaHealth
})

const finishUpdate = Effect.fnUntraced(
  function* (options: { readonly reinstalled: boolean }) {
    const handedOff = yield* Effect.sync(() => {
      const value = process.env[UPDATE_HANDOFF_ENV] === '1'
      delete process.env[UPDATE_HANDOFF_ENV]
      return value
    })
    yield* completeUpdate({ reinstalled: options.reinstalled, maintenanceHeld: handedOff })
  },
  Effect.scoped,
  Effect.mapError(error =>
    error._tag === 'MaintenanceError' ? error : failed('Update failed', error)
  )
)

const update = Effect.fnUntraced(
  function* (options: { readonly remote: string; readonly branch: Option.Option<string> }) {
    const { remote } = options
    yield* ensureNativeReadyForLock
    yield* acquireMaintenance()
    yield* Effect.mapError(refuseSelectedRelease('update'), reported)
    const { moved, reinstalled } = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.mapError(claimUpgrade(defaultAuthorityRoot()), error =>
          failed('Refusing update', error)
        )
        if (!(yield* checkoutIsClean))
          return yield* new MaintenanceError({
            message:
              'Refusing update: dev checkout has local changes. Preserve them explicitly before updating.',
          })
        const branch = Option.isSome(options.branch)
          ? options.branch.value
          : yield* git(['branch', '--show-current'])
        if (branch === '')
          return yield* new MaintenanceError({
            message:
              'Refusing update: dev checkout is on a detached HEAD. Pass --branch NAME or switch to a branch first.',
          })
        yield* git(['fetch', remote, branch])
        yield* assertPrivateDataProtected(`${remote}/${branch}`)
        const previous = yield* git(['rev-parse', 'HEAD'])
        yield* git(['merge', '--ff-only', `${remote}/${branch}`])
        const current = yield* git(['rev-parse', 'HEAD'])
        if (current === previous) {
          yield* say(
            `dev checkout already up to date with ${remote}/${branch} (${current.slice(0, 7)})\n`
          )
          return { moved: false, reinstalled: false }
        }
        yield* say(`updated dev checkout from ${remote}/${branch}\n`)
        const lockfile = yield* run(
          'git',
          ['diff', '--quiet', previous, 'HEAD', '--', 'package-lock.json'],
          {
            exitCodes: [0, 1],
          }
        )
        let depsReinstalled = false
        if (lockfile.exitCode !== 0) {
          const install = yield* streamed('npm', ['ci', ...npmInstallFlags])
          if (!install.passed)
            return yield* new MaintenanceError({
              message: `Updated the checkout, but npm ci failed; rerun npm ci --ignore-scripts && npm run types:pi, then dev update:\n${lastLines(install.output, 40)}`,
            })
          depsReinstalled = true
        }
        yield* syncPiSubmodule(previous, current)
        return { moved: true, reinstalled: depsReinstalled }
      })
    )
    if (!moved) {
      yield* completeUpdate({ reinstalled: false, maintenanceHeld: true })
      return
    }
    const exitCode = yield* runPostMergeUpdate(reinstalled)
    if (exitCode !== 0)
      yield* Effect.sync(() => {
        process.exitCode = exitCode
      })
  },
  Effect.scoped,
  Effect.mapError(error =>
    error._tag === 'MaintenanceError' ? error : failed('Update failed', error)
  )
)

interface CommandOptions {
  readonly flags: readonly string[]
  readonly switches: readonly string[]
  readonly usage: string
}

export const commandOptions = {
  setup: { flags: ['--data-home'], switches: [], usage: '--data-home PATH' },
  update: {
    flags: ['--remote', '--branch'],
    switches: [],
    usage: '--remote NAME or --branch NAME',
  },
  'finish-update': {
    flags: [],
    switches: ['--reinstalled'],
    usage: '--reinstalled',
  },
  profile: {
    flags: ['--data-home', '--period', '--export', '--timeline'],
    switches: ['--conversations'],
    usage:
      '--data-home PATH, --period START..END (repeatable), --export DIR, --conversations or --timeline REF',
  },
} as const satisfies Record<string, CommandOptions>

type OptionCommand = keyof typeof commandOptions

const parseOptions = Effect.fnUntraced(function* (command: OptionCommand, args: readonly string[]) {
  const { flags, switches, usage }: CommandOptions = commandOptions[command]
  const values = new Map<string, string[]>()
  for (let index = 0; index < args.length;) {
    const flag = args[index] ?? ''
    const isSwitch = switches.includes(flag)
    if (!isSwitch && !flags.includes(flag))
      return yield* new MaintenanceError({
        message: `Unknown ${command} option "${flag}". Use ${usage}.`,
      })
    const value = isSwitch ? '' : args[index + 1]
    if (value === undefined)
      return yield* new MaintenanceError({ message: `${flag} requires a value` })
    values.set(flag, [...(values.get(flag) ?? []), value])
    index += isSwitch ? 1 : 2
  }
  return (flag: string): readonly string[] => values.get(flag) ?? []
})

const single = Effect.fnUntraced(function* (flag: string, values: readonly string[]) {
  if (values.length > 1)
    return yield* new MaintenanceError({ message: `${flag} may be given only once` })
  return Arr.head(values)
})

const profile = Effect.fnUntraced(
  function* (args: readonly string[]) {
    const options = yield* parseOptions('profile', args)
    const requestedDataHome = yield* single('--data-home', options('--data-home'))
    const exportTo = yield* single('--export', options('--export'))
    const listing = Option.isSome(yield* single('--conversations', options('--conversations')))
    const timeline = yield* single('--timeline', options('--timeline'))
    if (
      (listing || Option.isSome(timeline)) &&
      ((listing && Option.isSome(timeline)) ||
        options('--period').length > 0 ||
        Option.isSome(exportTo))
    )
      return yield* new MaintenanceError({
        message:
          '--conversations and --timeline take only --data-home and cannot be combined with each other, --period or --export; nothing was printed',
      })
    const dataHome = Option.isSome(requestedDataHome)
      ? resolve(requestedDataHome.value)
      : yield* defaultDataHome
    if (listing) {
      const { listConversations } = yield* Effect.promise(() => import('./usage-conversations.ts'))
      return yield* say(yield* listConversations(dataHome))
    }
    if (Option.isSome(timeline)) {
      const { conversationTimeline } = yield* Effect.promise(
        () => import('./usage-conversations.ts')
      )
      return yield* say(yield* conversationTimeline(dataHome, timeline.value))
    }
    const { ALL_TIME, parsePeriod, profileUsage } = yield* Effect.promise(
      () => import('./usage-profile.ts')
    )
    const parsed = yield* Effect.forEach(options('--period'), parsePeriod, { concurrency: 1 })
    const periods = Arr.isReadonlyArrayNonEmpty(parsed) ? parsed : Arr.of(ALL_TIME)
    const [period, ...more] = periods
    if (Option.isSome(exportTo) && more.length > 0)
      return yield* new MaintenanceError({
        message: 'An export takes exactly one period; nothing was written',
      })
    const report = yield* profileUsage({
      dataHome,
      selection: Option.isSome(exportTo)
        ? { kind: 'export', period, directory: resolve(exportTo.value) }
        : { kind: 'report', periods },
    })
    yield* say(report)
  },
  Effect.mapError(error =>
    error._tag === 'MaintenanceError' ? error : failed('Profile failed', error)
  )
)

const withoutArguments = Effect.fnUntraced(function* (name: string, args: readonly string[]) {
  if (args.length > 0)
    return yield* new MaintenanceError({
      message: `${name} takes no arguments, got: ${args.join(' ')}`,
    })
})

const dispatch = Effect.fnUntraced(function* (command: string, args: readonly string[]) {
  switch (command) {
    case 'setup': {
      const options = yield* parseOptions('setup', args)
      return yield* setup(yield* single('--data-home', options('--data-home')))
    }
    case 'update': {
      const options = yield* parseOptions('update', args)
      const remote = yield* single('--remote', options('--remote'))
      return yield* update({
        remote: Option.getOrElse(remote, () => 'origin'),
        branch: yield* single('--branch', options('--branch')),
      })
    }
    case 'finish-update': {
      const options = yield* parseOptions('finish-update', args)
      return yield* finishUpdate({
        reinstalled: Option.isSome(yield* single('--reinstalled', options('--reinstalled'))),
      })
    }
    case 'profile':
      return yield* profile(args)
    case 'pi-update': {
      yield* withoutArguments('pi:update', args)
      yield* ensureNativeReadyForLock
      const FetchHttpClient = yield* Effect.promise(() => import('effect/http/FetchHttpClient'))
      return yield* Effect.mapError(runUpgrade, reported).pipe(
        Effect.provide(FetchHttpClient.layer)
      )
    }
    default:
      return yield* new MaintenanceError({
        message: `Unknown maintenance command "${command}". Use setup, update, profile, or pi-update.`,
      })
  }
})

const fail = (message: string) =>
  Effect.sync(() => {
    process.stderr.write(`${message}\n`)
    process.exitCode = 1
  })

export const runMaintenance = (argv: readonly string[]): Effect.Effect<void> => {
  const [command = 'setup', ...commandArguments] = argv
  return dispatch(command, commandArguments).pipe(
    Effect.catch(error => fail(error.message)),
    Effect.catchDefect(defect => fail(Cause.pretty(Cause.die(defect)))),
    Effect.provide(NodeServices.layer)
  )
}

const isMain = (): boolean => {
  const [, entry] = process.argv
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) NodeRuntime.runMain(runMaintenance(process.argv.slice(2)))
