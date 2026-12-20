import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { displayPath } from '../../core/display-text.ts'
import { errorText } from '../../core/error-text.ts'
import { CANNOT_RESOLVE_PI_RELEASE, resolvePiPackage } from '../../core/pi-runtime.ts'
import type { WorkspaceLifecycle } from '../../workspace/index.ts'
import type { CoordinationOptions } from '../../workspace/runtime-coordination.ts'
import { helpText, type PersonalPaths } from '../cli.ts'
import {
  CANNOT_RESOLVE_DATA_HOME,
  defaultDataHome,
  gitRoot,
  initRepository,
  inspectGitRoot,
  saveSelection,
  type GitRootIdentity,
} from '../preferences.ts'
import {
  CANNOT_COMPOSE_PROFILE_RESOURCES,
  composeResources,
  resourceSummary,
  type ProfileCatalog,
} from '../profiles.ts'

export class LauncherError extends Schema.TaggedError<
  LauncherError,
  { readonly brand: unique symbol }
>()('LauncherError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface LaunchOptions {
  readonly cwd: string
  readonly dataHome?: string
  readonly profile?: string
  readonly saveProfile?: string
  readonly resume?: string
  readonly continueSession: boolean
  readonly diagnostics: boolean
  readonly probeRuntime: boolean
  readonly help: boolean
  readonly workspaceArgs?: readonly string[]
  readonly browserArgs?: readonly string[]
  readonly task?: { readonly id?: string }
}

export interface LauncherDependencies {
  readonly workspaceLifecycle: Effect.Effect<WorkspaceLifecycle, LauncherError, Scope.Scope>
  readonly workspaceCommandLifecycle?: Effect.Effect<WorkspaceLifecycle, LauncherError, Scope.Scope>
  readonly coordination?: CoordinationOptions
}

export interface GitInspectionCache {
  readonly inspect: (cwd: string) => Effect.Effect<GitRootIdentity>
  readonly rootOf: (cwd: string) => Effect.Effect<string | undefined>
  readonly invalidate: (cwd: string) => void
}

export const CANNOT_LOAD_SELECTED_PROFILE = 'Cannot load selected profile'

export const toLauncherError = (error: unknown, operation: string): LauncherError =>
  error instanceof LauncherError
    ? error
    : new LauncherError({ message: `${operation}: ${errorText(error)}`, cause: error })

export const fromSubcommandError = (error: {
  readonly message: string
  readonly cause?: unknown
}): LauncherError => new LauncherError({ message: error.message, cause: error.cause ?? error })

export const fromPromise = <A>(
  operation: string,
  run: () => PromiseLike<A>
): Effect.Effect<A, LauncherError> =>
  Effect.tryPromise({
    try: run,
    catch: error => toLauncherError(error, operation),
  })

export const fromSync = <A>(operation: string, run: () => A): Effect.Effect<A, LauncherError> =>
  Effect.try({
    try: run,
    catch: error => toLauncherError(error, operation),
  })

const nextArgument = (argv: readonly string[], index: number, option: string): string => {
  const value = argv[index]
  if (value === undefined) throw new Error(`${option} requires a value`)
  return value
}

const SUBCOMMANDS: ReadonlySet<string> = new Set(['workspace', 'browser', 'update'])

export const parseArgs = (argv: readonly string[]): Effect.Effect<LaunchOptions, LauncherError> =>
  Effect.try({
    try: () => {
      const values: {
        cwd?: string
        dataHome?: string
        profile?: string
        saveProfile?: string
        resume?: string
        continueSession: boolean
        diagnostics: boolean
        probeRuntime: boolean
        help: boolean
        workspaceArgs?: readonly string[]
        browserArgs?: readonly string[]
        task?: { readonly id?: string }
      } = {
        continueSession: false,
        diagnostics: false,
        probeRuntime: false,
        help: false,
      }
      for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]
        if (arg === '--cwd')
          values.cwd = realpathSync.native(resolve(nextArgument(argv, ++index, arg)))
        else if (arg === '--data-home') values.dataHome = resolve(nextArgument(argv, ++index, arg))
        else if (arg === '--profile') values.profile = nextArgument(argv, ++index, arg)
        else if (arg === '--save-profile') values.saveProfile = nextArgument(argv, ++index, arg)
        else if (arg === '--resume') values.resume = resolve(nextArgument(argv, ++index, arg))
        else if (arg === '--continue') values.continueSession = true
        else if (arg === '--diagnostics') values.diagnostics = true
        else if (arg === '--probe-runtime') values.probeRuntime = true
        else if (arg === '--help') values.help = true
        else if (arg === '--task') {
          const id = argv[index + 1]
          const named = id !== undefined && !id.startsWith('--') && !SUBCOMMANDS.has(id)
          values.task = named ? { id } : {}
          if (named) index += 1
        } else if (arg === 'workspace') {
          values.workspaceArgs = argv.slice(index + 1)
          break
        } else if (arg === 'browser') {
          values.browserArgs = argv.slice(index + 1)
          break
        } else if (arg === 'update') {
          throw new Error(
            'update acts on the dev installation and takes no launcher options. Run: dev update [--remote NAME] [--branch NAME]'
          )
        } else throw new Error(`Unknown option ${arg}. Use --help.`)
      }
      return {
        ...values,
        cwd: values.cwd ?? realpathSync.native(process.cwd()),
        dataHome: values.dataHome,
        resume: values.resume,
      }
    },
    catch: error => toLauncherError(error, 'Cannot parse launcher arguments'),
  })

export const printHelp = (manifests: PersonalPaths, dispatch: PersonalPaths): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stdout.write(helpText(manifests, dispatch))
  })

export const usageError = (message: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stderr.write(`${message}\n`)
    process.exitCode = 2
  })

export const taskUsageRefusal = (options: LaunchOptions): string | undefined => {
  if (
    options.resume !== undefined ||
    options.continueSession ||
    options.diagnostics ||
    options.probeRuntime ||
    options.saveProfile !== undefined ||
    options.workspaceArgs !== undefined ||
    options.browserArgs !== undefined
  )
    return '--task opens a new conversation in paused work; it cannot be combined with --resume, --continue, --diagnostics, --probe-runtime, --save-profile, a workspace command or a browser command.'
  if (
    options.task?.id === undefined &&
    (process.stdin.isTTY !== true || process.stdout.isTTY !== true)
  )
    return '--task without a task ID lists paused work and needs an interactive terminal; name the task instead: dev --task <task-id> (dev workspace list shows them).'
  return undefined
}

export const createGitInspectionCache = (): GitInspectionCache => {
  const knownGit = new Map<string, GitRootIdentity>()
  const inspect = (cwd: string): Effect.Effect<GitRootIdentity> => {
    const known = knownGit.get(cwd)
    return known === undefined
      ? Effect.tap(inspectGitRoot(cwd), info =>
          Effect.sync(() => {
            knownGit.set(cwd, info)
          })
        )
      : Effect.succeed(known)
  }
  return {
    inspect,
    rootOf: cwd => inspect(cwd).pipe(Effect.map(info => info.root)),
    invalidate(cwd) {
      knownGit.delete(cwd)
    },
  }
}

const canonicalHomePath = (): string => {
  const home = homedir()
  try {
    return realpathSync.native(home)
  } catch {
    return resolve(home)
  }
}

export const launchDirectory = Effect.fnUntraced(function* (
  options: LaunchOptions,
  gitCache: GitInspectionCache,
  authorityRoot?: string
) {
  if (
    options.resume !== undefined ||
    options.continueSession ||
    options.diagnostics ||
    options.probeRuntime ||
    options.saveProfile !== undefined ||
    (yield* gitCache.rootOf(options.cwd)) !== undefined
  )
    return options.cwd
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true
  if (!interactive && options.task === undefined) return options.cwd
  const dataHome = yield* (
    options.dataHome === undefined ? defaultDataHome : Effect.succeed(options.dataHome)
  ).pipe(Effect.mapError(error => toLauncherError(error, CANNOT_RESOLVE_DATA_HOME)))
  const isHome = options.cwd === canonicalHomePath()
  const isRoot = options.cwd === parse(options.cwd).root
  const allowNonGit = options.task === undefined
  const allowInitialize = interactive && !isHome && !isRoot
  const sessionsPath = join(dataHome, 'sessions')
  const willOpenPicker = interactive && (allowNonGit || allowInitialize)
  const [picker, preloadedRoot] = yield* Effect.all(
    [
      fromPromise('Cannot load repository picker module', () => import('../repository-picker.ts')),
      willOpenPicker
        ? resolvePiPackage.pipe(
            Effect.map(info => info.root),
            Effect.mapError(error => toLauncherError(error, CANNOT_RESOLVE_PI_RELEASE))
          )
        : Effect.undefined,
    ],
    { concurrency: 'unbounded' }
  )
  const discover = isHome
    ? picker.findRecentRepositories(options.cwd, sessionsPath, authorityRoot)
    : picker.findRepositories(options.cwd, sessionsPath)
  const [repositories, prepared] =
    preloadedRoot === undefined
      ? [yield* discover, undefined]
      : yield* Effect.all(
          [
            discover,
            picker
              .preparePicker(preloadedRoot)
              .pipe(
                Effect.mapError(error =>
                  toLauncherError(error, 'Cannot open the repository picker')
                )
              ),
          ],
          { concurrency: 'unbounded' }
        )
  if (!interactive)
    return yield* new LauncherError({
      message:
        repositories.length === 0
          ? `${displayPath(options.cwd)} is not a Git repository and contains none. Run dev inside a repository or pass --cwd PATH.`
          : `${displayPath(options.cwd)} is not a Git repository. Run dev inside a repository or pass --cwd PATH.`,
    })
  if (repositories.length === 0 && !allowNonGit && !allowInitialize)
    return yield* new LauncherError({
      message: `${displayPath(options.cwd)} is not a Git repository and contains none. Run dev inside a repository or pass --cwd PATH.`,
    })
  const root =
    preloadedRoot ??
    (yield* resolvePiPackage.pipe(
      Effect.map(info => info.root),
      Effect.mapError(error => toLauncherError(error, CANNOT_RESOLVE_PI_RELEASE))
    ))
  const choice = yield* picker
    .chooseOutsideGit(root, options.cwd, {
      repositories,
      allowNonGit,
      nonGitFirst: isHome || repositories.length === 0,
      allowInitialize: repositories.length === 0 && allowInitialize,
      showPaths: isHome,
      ...(prepared === undefined ? {} : { prepared }),
    })
    .pipe(Effect.mapError(error => toLauncherError(error, 'Cannot open the repository picker')))
  switch (choice.kind) {
    case 'cancelled':
      return undefined
    case 'non-git':
      return options.cwd
    case 'repository':
      return choice.path
    case 'initialize':
      yield* initRepository(options.cwd).pipe(
        Effect.mapError(error =>
          toLauncherError(error, `Cannot open dev in ${displayPath(options.cwd)}`)
        )
      )
      gitCache.invalidate(options.cwd)
      return options.cwd
  }
})

export const runWorkspaceSubcommand = Effect.fnUntraced(function* (
  options: LaunchOptions & { readonly workspaceArgs: readonly string[] },
  dependencies: LauncherDependencies
) {
  const workspaceCommand = yield* fromPromise(
    'Cannot load checkout command module',
    () => import('../../workspace/command.ts')
  )
  const command = yield* workspaceCommand.parseWorkspaceCommand(options.workspaceArgs)
  if (
    options.saveProfile !== undefined ||
    options.resume !== undefined ||
    options.continueSession ||
    options.diagnostics ||
    options.probeRuntime
  ) {
    yield* Effect.sync(() => {
      process.stderr.write(
        `workspace commands cannot be combined with --save-profile, --resume, --continue, --diagnostics, or --probe-runtime.\n`
      )
      process.exitCode = 2
    })
    return
  }
  const commandLifecycle = dependencies.workspaceCommandLifecycle ?? dependencies.workspaceLifecycle
  if (!workspaceCommand.isReleaseCommand(command)) {
    const result = yield* workspaceCommand.runReadOnlyWorkspaceCommand(commandLifecycle, command, {
      repositoryRoot: gitRoot(options.cwd),
    })
    yield* Effect.sync(() => {
      ;(result.exitCode === 0 ? process.stdout : process.stderr).write(`${result.text}\n`)
      process.exitCode = result.exitCode
    })
    return
  }
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    yield* Effect.sync(() => {
      process.stderr.write(
        'dev workspace release requires an interactive TTY for its confirmation; nothing was released and no unattended mode exists.\n'
      )
      process.exitCode = 2
    })
    return
  }
  const { terminalPreExistingRelease, terminalRelease } = yield* fromPromise(
    'Cannot load release command module',
    () => import('../subcommands.ts')
  )
  process.exitCode =
    command.kind === 'release'
      ? yield* terminalRelease(workspaceCommand, commandLifecycle, command.taskId)
      : yield* terminalPreExistingRelease(
          workspaceCommand,
          commandLifecycle,
          yield* gitRoot(options.cwd)
        )
})

export const runBrowserSubcommand = Effect.fnUntraced(function* (
  options: LaunchOptions & { readonly browserArgs: readonly string[] }
) {
  if (
    options.profile !== undefined ||
    options.saveProfile !== undefined ||
    options.resume !== undefined ||
    options.continueSession ||
    options.diagnostics ||
    options.probeRuntime ||
    options.task !== undefined
  ) {
    yield* Effect.sync(() => {
      process.stderr.write(
        'browser commands cannot be combined with --profile, --save-profile, --resume, --continue, --task, --diagnostics, or --probe-runtime.\n'
      )
      process.exitCode = 2
    })
    return
  }
  const { browserCommand } = yield* fromPromise(
    'Cannot load browser command module',
    () => import('../subcommands.ts')
  )
  process.exitCode = yield* browserCommand(
    options.browserArgs,
    options.dataHome ?? (yield* defaultDataHome)
  ).pipe(Effect.mapError(fromSubcommandError))
})

export const saveProfilePreference = Effect.fnUntraced(function* (input: {
  readonly catalog: ProfileCatalog
  readonly launchCwd: string
  readonly dataHome: string
  readonly profileName: string
}) {
  const { catalog, launchCwd, dataHome, profileName } = input
  yield* catalog
    .load(profileName)
    .pipe(Effect.mapError(error => toLauncherError(error, 'Cannot validate profile preference')))
  const path = yield* saveSelection({
    cwd: launchCwd,
    dataHome,
    profile: profileName,
  }).pipe(Effect.mapError(error => toLauncherError(error, 'Cannot save profile preference')))
  yield* Effect.sync(() => {
    process.stdout.write(`saved profile ${profileName} at ${path}\n`)
  })
})

const diagnosticNodeLine = (): string => {
  let executable: string
  try {
    executable = realpathSync.native(process.execPath)
  } catch {
    executable = process.execPath
  }
  const homebrewWarning =
    process.platform === 'darwin' &&
    (executable.startsWith('/opt/homebrew/') || executable.startsWith('/usr/local/Cellar/'))
      ? ' [Homebrew dynamic build; official nodejs.org binary starts faster]'
      : ''
  return `node: ${process.versions.node} (${executable})${homebrewWarning}`
}

export const printDiagnostics = Effect.fnUntraced(function* (input: {
  readonly catalog: ProfileCatalog
  readonly selection: { readonly profile: string; readonly source: string }
  readonly launchCwd: string
  readonly dataHome: string
  readonly packageInfo: { readonly version: string; readonly root: string }
  readonly rootOf: (cwd: string) => Effect.Effect<string | undefined>
  readonly recordedProfile: string | undefined
}) {
  const { catalog, selection, launchCwd, dataHome, packageInfo, rootOf, recordedProfile } = input
  const diagnosticProfile = yield* catalog
    .load(recordedProfile ?? selection.profile)
    .pipe(Effect.mapError(error => toLauncherError(error, CANNOT_LOAD_SELECTED_PROFILE)))
  const { diagnosticResources, dispatch } = yield* Effect.all(
    {
      diagnosticResources: rootOf(launchCwd).pipe(
        Effect.flatMap(root =>
          composeResources({
            cwd: launchCwd,
            gitRoot: root,
            profile: diagnosticProfile,
          })
        ),
        Effect.mapError(error => toLauncherError(error, CANNOT_COMPOSE_PROFILE_RESOURCES))
      ),
      dispatch: fromPromise(
        'Cannot load dispatch configuration module',
        () => import('../../work/dispatch.ts')
      ).pipe(
        Effect.flatMap(({ readDispatch }) =>
          readDispatch.pipe(
            Effect.mapError(error => toLauncherError(error, 'Cannot read dispatch configuration'))
          )
        )
      ),
    },
    { concurrency: 'unbounded' }
  )
  yield* Effect.sync(() => {
    process.stdout.write(
      `cwd: ${launchCwd}\n${diagnosticNodeLine()}\npi: ${packageInfo.version} (${packageInfo.root})\ndata home: ${dataHome}\ndispatch: ${dispatch.path}\nselection: ${recordedProfile ?? selection.profile} (${recordedProfile === undefined ? selection.source : 'conversation metadata'})\n`
    )
    process.stdout.write(
      `SOUL.md: ${diagnosticResources.soulPath}\nresource paths:\n${resourceSummary(diagnosticResources)}\n`
    )
  })
})
