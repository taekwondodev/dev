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
  gitRoot,
  initRepository,
  inspectGitRoot,
  type GitRootIdentity,
} from '../../core/git-discovery.ts'
import { CANNOT_RESOLVE_DATA_HOME, defaultDataHome, saveSelection } from '../preferences.ts'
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
  readonly noSandbox: boolean
  readonly help: boolean
  readonly workspaceArgs?: readonly string[]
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
        noSandbox: boolean
        help: boolean
        workspaceArgs?: readonly string[]
      } = {
        continueSession: false,
        diagnostics: false,
        probeRuntime: process.env.DEV_PROBE_RUNTIME === '1',
        noSandbox: process.env.DEV_NO_SANDBOX === '1',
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
        else if (arg === '--no-sandbox') values.noSandbox = true
        else if (arg === '--help') values.help = true
        else if (arg === 'workspace') {
          values.workspaceArgs = argv.slice(index + 1)
          break
        } else if (arg === 'update' || arg === 'upgrade') {
          throw new Error(
            `${arg} acts on the dev installation and takes no launcher options. Run: dev ${arg} [--remote NAME] [--branch NAME]`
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

const canonicalOrResolved = (path: string): string => {
  const resolved = resolve(path)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

const normalizeGuardPath = (path: string): string => {
  let normalized = process.platform === 'darwin' ? path.toLowerCase() : path
  const firmlink = process.platform === 'darwin' ? '/system/volumes/data' : '/System/Volumes/Data'
  if (normalized === firmlink) normalized = '/'
  else if (normalized.startsWith(`${firmlink}/`)) normalized = normalized.slice(firmlink.length)
  if (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1)
  return normalized
}

const isSameOrUnder = (target: string, root: string): boolean =>
  target === root || (root !== '/' && target.startsWith(`${root}/`))

export const isBroadNonGitRoot = (cwd: string): boolean => {
  const target = normalizeGuardPath(canonicalOrResolved(cwd))
  const rawResolved = normalizeGuardPath(resolve(cwd))
  const home = normalizeGuardPath(canonicalHomePath())
  const exactBlocked = new Set<string>(
    [
      '/',
      home,
      '/Users',
      '/System',
      '/System/Volumes',
      '/System/Volumes/Data',
      '/Applications',
      '/Library',
      '/Volumes',
      '/var',
      '/private',
      '/private/var',
      '/etc',
      '/private/etc',
      '/opt',
      '/usr',
      '/bin',
      '/sbin',
    ].map(normalizeGuardPath)
  )
  if (exactBlocked.has(target) || exactBlocked.has(rawResolved)) return true
  const subtreeBlocked = [
    '/System',
    '/Library',
    '/etc',
    '/private/etc',
    '/usr',
    '/bin',
    '/sbin',
    join(home, 'Library'),
    join(home, '.ssh'),
    join(home, '.aws'),
    join(home, '.gnupg'),
    join(home, '.pi'),
    join(home, '.teca'),
    join(home, '.config'),
  ].map(normalizeGuardPath)
  for (const blocked of subtreeBlocked) {
    if (isSameOrUnder(target, blocked) || isSameOrUnder(rawResolved, blocked)) return true
  }
  const tecaHomeEnv = process.env.TECA_HOME?.trim()
  if (tecaHomeEnv !== undefined && tecaHomeEnv !== '') {
    const tecaHome = normalizeGuardPath(canonicalOrResolved(tecaHomeEnv))
    const rawTecaHome = normalizeGuardPath(resolve(tecaHomeEnv))
    if (
      isSameOrUnder(target, tecaHome) ||
      isSameOrUnder(tecaHome, target) ||
      isSameOrUnder(rawResolved, rawTecaHome) ||
      isSameOrUnder(rawTecaHome, rawResolved)
    )
      return true
  }
  return false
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
  if (!interactive) return options.cwd
  const dataHome = yield* (
    options.dataHome === undefined ? defaultDataHome : Effect.succeed(options.dataHome)
  ).pipe(Effect.mapError(error => toLauncherError(error, CANNOT_RESOLVE_DATA_HOME)))
  const isHome = options.cwd === canonicalHomePath()
  const isRoot = options.cwd === parse(options.cwd).root
  const allowInitialize = !isHome && !isRoot
  const sessionsPath = join(dataHome, 'sessions')
  const [picker, preloadedRoot] = yield* Effect.all(
    [
      fromPromise('Cannot load repository picker module', () => import('../repository-picker.ts')),
      resolvePiPackage.pipe(
        Effect.map(info => info.root),
        Effect.mapError(error => toLauncherError(error, CANNOT_RESOLVE_PI_RELEASE))
      ),
    ],
    { concurrency: 'unbounded' }
  )
  const discover = isHome
    ? picker.findRecentRepositories(options.cwd, sessionsPath, authorityRoot)
    : picker.findRepositories(options.cwd, sessionsPath)
  const [repositories, prepared] = yield* Effect.all(
    [
      discover,
      picker
        .preparePicker(preloadedRoot)
        .pipe(
          Effect.mapError(error => toLauncherError(error, 'Cannot open the repository picker'))
        ),
    ],
    { concurrency: 'unbounded' }
  )
  const choice = yield* picker
    .chooseOutsideGit(preloadedRoot, options.cwd, {
      repositories,
      allowNonGit: true,
      nonGitFirst: isHome || repositories.length === 0,
      allowInitialize: repositories.length === 0 && allowInitialize,
      showPaths: isHome,
      prepared,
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
    options.diagnostics
  ) {
    yield* Effect.sync(() => {
      process.stderr.write(
        `workspace commands cannot be combined with --save-profile, --resume, --continue, or --diagnostics.\n`
      )
      process.exitCode = 2
    })
    return
  }
  const commandLifecycle = dependencies.workspaceCommandLifecycle ?? dependencies.workspaceLifecycle
  if (command.kind === 'list') {
    const result = yield* workspaceCommand.runWorkspaceList(commandLifecycle, {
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
  const { terminalRelease } = yield* fromPromise(
    'Cannot load release command module',
    () => import('../subcommands.ts')
  )
  process.exitCode = yield* terminalRelease(workspaceCommand, commandLifecycle, command.taskId)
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

const diagnosticTecaSection = async (noSandbox: boolean): Promise<string> => {
  const mode = noSandbox ? 'disabled (--no-sandbox)' : 'enabled'
  try {
    const { parseTecaDoctorJson, resolveTecaBin } = await import('../../core/teca-client.ts')
    const bin = resolveTecaBin()
    const childProcess = process.getBuiltinModule('node:child_process')
    const execText = (args: readonly string[]): Promise<{ ok: boolean; stdout: string }> =>
      new Promise(resolveExec => {
        childProcess.execFile(
          bin,
          [...args],
          { encoding: 'utf8', timeout: 5000 },
          (error, stdout) => {
            resolveExec({ ok: error === null, stdout })
          }
        )
      })
    const doctor = await execText(['doctor', '--json'])
    const report = parseTecaDoctorJson(doctor.stdout)
    if (report !== undefined) {
      const issues = report.checks.filter(check => check.status !== 'ok')
      const hasFail = !report.passed || report.checks.some(check => check.status === 'fail')
      let statusLabel = 'ok'
      if (hasFail) statusLabel = 'fail'
      else if (issues.length > 0) statusLabel = 'warn'
      const imagesSummary =
        report.checks.find(check => check.name === 'images')?.summary ?? 'no image info'
      const issueSuffix =
        issues.length === 0
          ? ''
          : ` | issues: ${issues
              .map(check =>
                check.name === 'images' && check.hint !== undefined
                  ? `images: ${check.hint}`
                  : `${check.name}: ${check.summary}${check.hint ? ` (${check.hint})` : ''}`
              )
              .join('; ')}`
      return `teca: ${mode} | binary: ${bin} | doctor: ${statusLabel} (${imagesSummary})${issueSuffix}`
    }
    const profilesResult = await execText(['profiles'])
    if (!profilesResult.ok) return `teca: ${mode} | binary: ${bin} | profiles: unavailable`
    const names = profilesResult.stdout
      .split(/\r?\n/)
      .map(line => line.trim().split(/\s+/)[0] ?? '')
      .filter(name => name !== '')
    const profiles = names.length === 0 ? '(none)' : names.join(', ')
    return `teca: ${mode} | binary: ${bin} | profiles: ${profiles}`
  } catch (error) {
    return `teca: ${mode} | binary: missing (${errorText(error)})`
  }
}

export const printDiagnostics = Effect.fnUntraced(function* (input: {
  readonly catalog: ProfileCatalog
  readonly selection: { readonly profile: string; readonly source: string }
  readonly launchCwd: string
  readonly dataHome: string
  readonly packageInfo: { readonly version: string; readonly root: string }
  readonly rootOf: (cwd: string) => Effect.Effect<string | undefined>
  readonly recordedProfile: string | undefined
  readonly noSandbox?: boolean
}) {
  const {
    catalog,
    selection,
    launchCwd,
    dataHome,
    packageInfo,
    rootOf,
    recordedProfile,
    noSandbox = false,
  } = input
  const diagnosticProfile = yield* catalog
    .load(recordedProfile ?? selection.profile)
    .pipe(Effect.mapError(error => toLauncherError(error, CANNOT_LOAD_SELECTED_PROFILE)))
  const { diagnosticResources, dispatch, tecaLine } = yield* Effect.all(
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
      tecaLine: Effect.promise(() => diagnosticTecaSection(noSandbox)),
    },
    { concurrency: 'unbounded' }
  )
  yield* Effect.sync(() => {
    process.stdout.write(
      `cwd: ${launchCwd}\n${diagnosticNodeLine()}\n${tecaLine}\npi: ${packageInfo.version} (${packageInfo.root})\ndata home: ${dataHome}\ndispatch: ${dispatch.path}\nselection: ${recordedProfile ?? selection.profile} (${recordedProfile === undefined ? selection.source : 'conversation metadata'})\n`
    )
    process.stdout.write(
      `SOUL.md: ${diagnosticResources.soulPath}\nresource paths:\n${resourceSummary(diagnosticResources)}\n`
    )
  })
})
