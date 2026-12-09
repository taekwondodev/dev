import { realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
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
import { ensureDistBundle, pruneDistBundles } from '../src/core/dist-bundle.ts'
import { errorText } from '../src/core/error-text.ts'
import { ensureNative } from '../src/core/native.ts'
import { defaultDataHome, sessionDir } from '../src/launcher/preferences.ts'
import { acquireMaintenance } from '../src/core/runtime-coordination.ts'
import { readMainHead, recordUpToDateUpdateCheck } from '../src/launcher/update-check.ts'
import { defaultAuthorityRoot } from '../src/workspace/authority-root.ts'
import { cleanupUpgradeWorkspace } from '../src/workspace/upgrade.ts'
import { linkPiDeclarations, resolvePiPackage } from '../src/core/pi-runtime.ts'
import { checkout, checkoutIsClean, git, npmInstallFlags, run, streamed } from './checkout.ts'
import { candidateRelease, refuseSelectedRelease } from './pi-upgrade.ts'
import { lastLines } from './report.ts'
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

const buildNativeScript = `
delete process.env.DEV_NATIVE_ADDON
const { ensureNative } = await import(process.argv[1])
process.stdout.write(ensureNative())
`

const buildDistScript = `
import { basename, dirname } from 'node:path'
const { ensureDistBundle, pruneDistBundles } = await import(process.argv[1])
const entry = await ensureDistBundle()
pruneDistBundles(basename(dirname(entry)))
process.stdout.write(entry)
`

const buildCheckoutArtifact = Effect.fnUntraced(function* (options: {
  readonly relativeModule: string
  readonly script: string
  readonly failureLabel: string
  readonly readyLabel: string
}) {
  const fs = yield* FileSystem.FileSystem
  const modulePath = join(checkout, options.relativeModule)
  if (!(yield* fs.exists(modulePath))) return
  const { stdout } = yield* run(process.execPath, [
    '--input-type=module',
    '--eval',
    options.script,
    pathToFileURL(modulePath).href,
  ]).pipe(Effect.mapError(cause => failed(options.failureLabel, cause)))
  yield* say(`${options.readyLabel} at ${stdout}\n`)
})

const buildNative = buildCheckoutArtifact({
  relativeModule: join('src', 'core', 'native.ts'),
  script: buildNativeScript,
  failureLabel: 'Cannot build the native addon',
  readyLabel: 'native addon ready',
})

const buildDist = buildCheckoutArtifact({
  relativeModule: join('src', 'core', 'dist-bundle.ts'),
  script: buildDistScript,
  failureLabel: 'Cannot build the bundled entrypoints',
  readyLabel: 'bundled entrypoints ready',
})

const buildNativeInProcess = Effect.try({
  try: () => ensureNative(),
  catch: cause => failed('Cannot build the native addon', cause),
})

const buildDistInProcess = Effect.tryPromise({
  try: async () => {
    const entry = await ensureDistBundle()
    pruneDistBundles(basename(dirname(entry)))
    return entry
  },
  catch: cause => failed('Cannot build the bundled entrypoints', cause),
})

const buildArtifactsInProcess = Effect.gen(function* () {
  const [distEntry, nativePath] = yield* Effect.all([buildDistInProcess, buildNativeInProcess], {
    concurrency: 'unbounded',
  })
  yield* say(`native addon ready at ${nativePath}\n`)
  yield* say(`bundled entrypoints ready at ${distEntry}\n`)
})

const recordUpdateCheckIfMain = Effect.gen(function* () {
  const head = readMainHead(checkout)
  if (head === undefined) return
  const dataHome = yield* defaultDataHome
  yield* Effect.sync(() => {
    recordUpToDateUpdateCheck(dataHome, head)
  })
}).pipe(Effect.ignore)

const setup = Effect.fnUntraced(
  function* (requestedDataHome: Option.Option<string>) {
    const fs = yield* FileSystem.FileSystem
    const dataHome = Option.isSome(requestedDataHome)
      ? requestedDataHome.value
      : yield* defaultDataHome
    yield* acquireMaintenance()
    const pi = yield* resolvePiPackage
    yield* linkPiDeclarations
    yield* buildArtifactsInProcess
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
        env: { DEV_NATIVE_ADDON: undefined, [UPDATE_HANDOFF_ENV]: '1' },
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

const completeUpdate = Effect.fnUntraced(function* (options: {
  readonly reinstalled: boolean
  readonly maintenanceHeld: boolean
}) {
  if (!options.maintenanceHeld) yield* acquireMaintenance()
  if (options.reinstalled) {
    yield* linkPiDeclarations
    yield* say('reinstalled dependencies from the updated package-lock.json\n')
  }
  yield* buildArtifactsInProcess
  const cleanup = yield* Effect.scoped(
    Effect.gen(function* () {
      const { authority, claim } = yield* Effect.mapError(
        claimUpgrade(defaultAuthorityRoot()),
        cause => failed('Dev updated, but upgrade cleanup failed', cause)
      )
      return yield* Effect.try({
        try: () => cleanupUpgradeWorkspace(authority, claim, candidateRelease),
        catch: cause => failed('Dev updated, but upgrade cleanup failed', cause),
      })
    })
  )
  yield* say(cleanup)
  yield* recordUpdateCheckIfMain
  const piBefore = yield* Effect.option(resolvePiPackage)
  const pi = yield* streamed('pi', ['update', '--all'])
  if (!pi.passed)
    return yield* new MaintenanceError({
      message: `Updated dev, but pi update --all failed; Pi was not updated. Rerun pi update --all:\n${lastLines(pi.output, 40)}`,
    })
  const piAfter = yield* Effect.option(resolvePiPackage)
  if (
    Option.isSome(piAfter) &&
    (!Option.isSome(piBefore) || piBefore.value.root !== piAfter.value.root)
  )
    yield* linkPiDeclarations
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
        if (lockfile.exitCode !== 0) {
          const install = yield* streamed('npm', ['ci', ...npmInstallFlags])
          if (!install.passed)
            return yield* new MaintenanceError({
              message: `Updated the checkout, but npm ci failed; rerun npm ci --ignore-scripts && npm run types:pi, then npm run update:\n${lastLines(install.output, 40)}`,
            })
          return { moved: true, reinstalled: true }
        }
        return { moved: true, reinstalled: false }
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

const rollback = Effect.fnUntraced(
  function* (ref: Option.Option<string>) {
    yield* acquireMaintenance()
    if (Option.isNone(ref))
      return yield* new MaintenanceError({
        message: 'Rollback requires an explicit --ref and changes only the dev checkout.',
      })
    const revision = yield* git([
      'rev-parse',
      '--verify',
      '--end-of-options',
      `${ref.value}^{commit}`,
    ])
    yield* assertPrivateDataProtected(revision)
    if (!(yield* checkoutIsClean))
      return yield* new MaintenanceError({
        message:
          'Refusing rollback: dev checkout has local changes. Preserve them explicitly before rolling back.',
      })
    const previous = yield* git(['rev-parse', 'HEAD'])
    yield* git(['checkout', '--detach', revision])
    const lockfile = yield* run(
      'git',
      ['diff', '--quiet', previous, 'HEAD', '--', 'package-lock.json'],
      {
        exitCodes: [0, 1],
      }
    )
    if (lockfile.exitCode !== 0) {
      const install = yield* streamed('npm', ['ci', ...npmInstallFlags])
      if (!install.passed)
        return yield* new MaintenanceError({
          message: `Rolled back the checkout, but npm ci failed; rerun npm ci --ignore-scripts && npm run types:pi:\n${lastLines(install.output, 40)}`,
        })
      yield* say('reinstalled dependencies from the rolled-back package-lock.json\n')
    }
    yield* linkPiDeclarations
    yield* buildNative
    yield* buildDist
    yield* say(
      `rolled dev checkout back to ${ref.value}; external Pi, workflow, credentials and sessions were not changed\n`
    )
  },
  Effect.scoped,
  Effect.mapError(error =>
    error._tag === 'MaintenanceError' ? error : failed('Rollback failed', error)
  )
)

interface CommandOptions {
  readonly flags: readonly string[]
  readonly switches: readonly string[]
  readonly usage: string
}

const commandOptions = {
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
  rollback: { flags: ['--ref'], switches: [], usage: '--ref REF' },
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
    case 'rollback': {
      const options = yield* parseOptions('rollback', args)
      return yield* rollback(yield* single('--ref', options('--ref')))
    }
    case 'profile':
      return yield* profile(args)
    case 'pi-update': {
      yield* withoutArguments('pi:update', args)
      const FetchHttpClient = yield* Effect.promise(() => import('effect/http/FetchHttpClient'))
      return yield* Effect.mapError(runUpgrade, reported).pipe(
        Effect.provide(FetchHttpClient.layer)
      )
    }
    default:
      return yield* new MaintenanceError({
        message: `Unknown maintenance command "${command}". Use setup, update, rollback, profile, or pi-update.`,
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
