import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import { resolve } from 'node:path'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Scope from 'effect/Scope'
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent'
import { errorText } from '../core/error-text.ts'
import type { TecaSession } from '../core/teca-client.ts'
import {
  CANNOT_RESOLVE_PI_RELEASE,
  findRecentSession,
  loadPi,
  resolvePiPackage,
} from '../core/pi-runtime.ts'
import { RepositoryRoot, type WorkspaceAttachment } from '../workspace/domain.ts'
import type { UnboundHost, WorkspaceHost, WorkspaceLifecycle } from '../workspace/index.ts'
import { acquireRuntime } from '../workspace/runtime-coordination.ts'
import {
  CANNOT_LOAD_SELECTED_PROFILE,
  createGitInspectionCache,
  fromPromise,
  fromSync,
  isBroadNonGitRoot,
  launchDirectory,
  LauncherError,
  parseArgs,
  printDiagnostics,
  printHelp,
  runWorkspaceSubcommand,
  saveProfilePreference,
  toLauncherError,
  type LauncherDependencies,
} from './runtime/cli.ts'
import { gitRoot } from '../core/git-discovery.ts'
import {
  CANNOT_PREPARE_SESSION_DIRECTORY,
  CANNOT_RESOLVE_PROFILE_SELECTION,
  defaultDataHome,
  globalPiAuthPath,
  resolveSelection,
  sessionDir,
} from './preferences.ts'
import {
  CANNOT_COMPOSE_PROFILE_RESOURCES,
  composeResources,
  loadCatalog,
  manifestPaths,
  type ComposedResources,
  type Profile,
} from './profiles.ts'
import type { SignalCode } from './session-end.ts'
import {
  checkNonGitResumeTarget,
  makeLazyWebReader,
  makeRuntimeFactory,
  modeFromSession,
  profileFromSession,
} from './runtime/session-factory.ts'
import { createSessionGuard } from './session-guard.ts'
import { runSessionLifecycle } from './runtime/session-lifecycle.ts'

export { LauncherError } from './runtime/cli.ts'
export {
  createProviderExtensionForwarder,
  type ProviderExtensionForwarder,
} from './runtime/provider-forwarder.ts'
export {
  checkNonGitResumeTarget,
  interactiveStartup,
  makeRuntimeFactory,
  type LaunchResources,
  type RuntimeParts,
} from './runtime/session-factory.ts'

const run = Effect.fnUntraced(function* (
  argv: readonly string[],
  dependencies: LauncherDependencies,
  exitSignal?: { code: SignalCode | undefined }
) {
  const options = yield* parseArgs(argv)
  if (options.help) {
    const { dispatchPaths } = yield* fromPromise(
      'Cannot load dispatch configuration module',
      () => import('../work/dispatch.ts')
    )
    return yield* printHelp(yield* manifestPaths, yield* dispatchPaths)
  }
  if (options.workspaceArgs !== undefined)
    return yield* runWorkspaceSubcommand(
      { ...options, workspaceArgs: options.workspaceArgs },
      dependencies
    )

  const gitCache = createGitInspectionCache()
  const authorityRoot = dependencies.coordination?.namespacePath
  const launchCwd = yield* launchDirectory(options, gitCache, authorityRoot)
  if (launchCwd === undefined) return
  const dataHome = options.dataHome ?? (yield* defaultDataHome)
  const { catalog, lease } = yield* Effect.all(
    {
      catalog: loadCatalog.pipe(
        Effect.mapError(error => toLauncherError(error, 'Cannot load profiles'))
      ),
      lease: acquireRuntime(dataHome, dependencies.coordination),
    },
    { concurrency: 'unbounded' }
  )
  if (options.saveProfile !== undefined) {
    yield* saveProfilePreference({
      catalog,
      launchCwd,
      dataHome,
      profileName: options.saveProfile,
    })
    if (
      options.profile === undefined &&
      options.resume === undefined &&
      !options.continueSession &&
      !options.diagnostics &&
      !options.probeRuntime
    )
      return
  }

  const prepareLifecycle = yield* Effect.cached(dependencies.workspaceLifecycle)
  const launchGit = yield* gitCache.inspect(launchCwd)
  const shouldPrefetchLifecycle =
    !options.diagnostics && options.resume === undefined && launchGit.root !== undefined
  const canPrefetchFreshLaunch =
    !options.diagnostics && options.resume === undefined && !options.continueSession
  const diagnosticsWithoutPiApi =
    options.diagnostics && options.resume === undefined && !options.continueSession
  const {
    profileState: { selection, prefetchedLaunch },
    pi,
    sessionsPath,
    prefetchedSessionModules,
  } = yield* Effect.all(
    {
      lifecycle: shouldPrefetchLifecycle ? Effect.asVoid(prepareLifecycle) : Effect.void,
      leasePrepare: options.diagnostics ? Effect.void : Effect.ignore(lease.prepare),
      prefetchedSessionModules: options.diagnostics
        ? Effect.undefined
        : fromPromise('Cannot load session runtime modules', () => import('./session-modules.ts')),
      profileState: Effect.gen(function* () {
        const resolvedSelection = yield* resolveSelection({
          cwd: launchCwd,
          dataHome,
          defaultProfile: catalog.defaultProfile,
          explicit: options.profile,
          identity: launchGit.identity,
        }).pipe(Effect.mapError(error => toLauncherError(error, CANNOT_RESOLVE_PROFILE_SELECTION)))
        const prefetched = canPrefetchFreshLaunch
          ? yield* Effect.exit(
              Effect.gen(function* () {
                const prefetchedProfile = yield* catalog
                  .load(resolvedSelection.profile)
                  .pipe(
                    Effect.mapError(error => toLauncherError(error, CANNOT_LOAD_SELECTED_PROFILE))
                  )
                const prefetchedResources = yield* composeResources({
                  cwd: launchCwd,
                  gitRoot: launchGit.root,
                  profile: prefetchedProfile,
                }).pipe(
                  Effect.mapError(error => toLauncherError(error, CANNOT_COMPOSE_PROFILE_RESOURCES))
                )
                return { profile: prefetchedProfile, resources: prefetchedResources }
              })
            )
          : undefined
        return { selection: resolvedSelection, prefetchedLaunch: prefetched }
      }),
      pi: diagnosticsWithoutPiApi
        ? resolvePiPackage.pipe(
            Effect.map(packageInfo => ({ api: undefined, tui: undefined, packageInfo }))
          )
        : loadPi,
      sessionsPath: sessionDir(dataHome).pipe(
        Effect.mapError(error => toLauncherError(error, CANNOT_PREPARE_SESSION_DIRECTORY))
      ),
    },
    { concurrency: 'unbounded' }
  )
  const { packageInfo } = pi
  if (diagnosticsWithoutPiApi) {
    yield* printDiagnostics({
      catalog,
      selection,
      launchCwd,
      dataHome,
      packageInfo,
      rootOf: gitCache.rootOf,
      recordedProfile: undefined,
      noSandbox: options.noSandbox,
    })
    return
  }

  const { api } = pi
  if (api === undefined) return yield* new LauncherError({ message: CANNOT_RESOLVE_PI_RELEASE })
  const guard = createSessionGuard(lease)
  const resumedPath =
    options.resume ??
    (options.continueSession ? yield* findRecentSession(launchCwd, sessionsPath) : undefined)
  const openSessions = Effect.gen(function* () {
    if (resumedPath !== undefined && !options.diagnostics)
      yield* lease.protect({ path: resumedPath })
    const opened = yield* fromSync('Cannot create Pi session manager', () =>
      resumedPath === undefined
        ? api.SessionManager.create(launchCwd, sessionsPath)
        : api.SessionManager.open(resumedPath, sessionsPath, launchCwd)
    )
    if (!options.diagnostics) yield* guard.protect(opened)
    return opened
  })
  let sessions = yield* options.diagnostics ? openSessions : lease.creating(openSessions)
  const recorded = resumedPath === undefined ? undefined : profileFromSession(sessions)

  if (resumedPath !== undefined && recorded === undefined && options.profile === undefined)
    return yield* new LauncherError({
      message:
        'This conversation has no dev profile metadata. Resume it with an explicit --profile choice.',
    })
  if (options.diagnostics) {
    yield* printDiagnostics({
      catalog,
      selection,
      launchCwd,
      dataHome,
      packageInfo,
      rootOf: gitCache.rootOf,
      recordedProfile: recorded,
      noSandbox: options.noSandbox,
    })
    return
  }

  const sessionFile = sessions.getSessionFile()
  const sessionCwd =
    (resumedPath === undefined ? undefined : sessions.getHeader()?.cwd) ?? sessions.getCwd()
  const sessionGitRoot = yield* gitCache.rootOf(sessionCwd)
  const recordedMode = resumedPath === undefined ? undefined : modeFromSession(sessions)
  const fs = yield* FileSystem.FileSystem
  const sessionCwdIsDirectory =
    resumedPath !== undefined && recorded === undefined && sessionGitRoot === undefined
      ? yield* fs.stat(sessionCwd).pipe(
          Effect.map(info => info.type === 'Directory'),
          Effect.orElseSucceed(() => false)
        )
      : false
  const isNonGitSession =
    sessionGitRoot === undefined &&
    (resumedPath === undefined || recordedMode === 'non-git' || sessionCwdIsDirectory)
  if (!isNonGitSession && !sessionFile)
    return yield* new LauncherError({
      message: 'A conversation that uses a checkout needs a saved session file',
    })
  const sessionId = sessions.getSessionId()
  const readerScope = yield* Effect.acquireRelease(Scope.make(), scope =>
    Scope.close(scope, Exit.void)
  )
  const { webReader, webRenderer } = yield* makeLazyWebReader(dataHome, readerScope)
  const workspaceLifecycle = isNonGitSession ? undefined : yield* prepareLifecycle
  const { attachment, prefetchedModelRuntime, sessionModules } = yield* Effect.all(
    {
      attachment:
        workspaceLifecycle === undefined || sessionFile === undefined
          ? Effect.undefined
          : Effect.exit(
              workspaceLifecycle.attach({
                conversation: { sessionId, sessionFile, dataHome },
                cwd: sessionCwd,
              })
            ),
      prefetchedModelRuntime: Effect.exit(
        fromPromise('Cannot create Pi model runtime', () =>
          api.ModelRuntime.create({ authPath: globalPiAuthPath() })
        )
      ),
      sessionModules:
        prefetchedSessionModules === undefined
          ? fromPromise('Cannot load session runtime modules', () => import('./session-modules.ts'))
          : Effect.succeed(prefetchedSessionModules),
    },
    { concurrency: 'unbounded' }
  )
  const {
    inspectUpdateCheck,
    keptConversationGuidance,
    makeLeadProgramStatus,
    makeTerminalModuleSource,
    makeUnboundHost,
    makeWorkspaceHost,
    sameConversation,
  } = sessionModules
  let effectiveCwd = sessionCwd
  let attached: WorkspaceAttachment | undefined
  let workspaceHost: WorkspaceHost | undefined
  let unboundHost: UnboundHost | undefined
  const programStatus = makeLeadProgramStatus()
  if (attachment !== undefined && workspaceLifecycle !== undefined && sessionFile !== undefined) {
    if (Exit.isFailure(attachment)) {
      const cause = Cause.squash(attachment.cause)
      return yield* new LauncherError({
        message: `Cannot attach this conversation to a checkout: ${errorText(cause)}\n${keptConversationGuidance(sessionFile)}`,
        cause,
      })
    }
    attached = attachment.value
    effectiveCwd = attached.binding.cwd
  }
  const refusedBroadRoot = isNonGitSession && !options.noSandbox && isBroadNonGitRoot(effectiveCwd)
  let pendingPrewarmError: string | undefined
  let prewarmUi: ExtensionUIContext | undefined
  let prewarmNotified = false
  const reportPrewarmFailure = (message: string): void => {
    if (prewarmNotified) return
    pendingPrewarmError = message
    if (prewarmUi !== undefined) {
      prewarmNotified = true
      prewarmUi.notify(message, 'warning')
    }
  }
  const sandbox: TecaSession | undefined =
    options.noSandbox || refusedBroadRoot
      ? undefined
      : yield* fromPromise(
          'Cannot load teca sandbox client module',
          () => import('../core/teca-client.ts')
        ).pipe(
          Effect.map(({ makeTecaSession }) => {
            const session = makeTecaSession({
              workspace: attached?.binding.checkout ?? effectiveCwd,
              onPrewarmFailure: error => {
                reportPrewarmFailure(error.message)
              },
            })
            session.startPrewarm()
            return session
          })
        )
  const refusedRootMessage = refusedBroadRoot
    ? `dev does not mount ${effectiveCwd} into the teca VM sandbox. Run !<cmd> on the host, reopen inside a project directory (dev --cwd <project-dir>), or restart with --yolo.`
    : undefined
  const refusedRootShell =
    refusedRootMessage === undefined
      ? undefined
      : {
          exec: async () => {
            throw new Error(refusedRootMessage)
          },
        }
  if (attached !== undefined && workspaceLifecycle !== undefined && sessionFile !== undefined) {
    if (resolve(sessions.getCwd()) !== resolve(effectiveCwd)) {
      sessions = yield* fromSync('Cannot reopen Pi session at its authorized checkout cwd', () =>
        api.SessionManager.open(sessionFile, sessionsPath, effectiveCwd)
      )
      if (
        !sameConversation(
          { sessionId: sessions.getSessionId(), sessionFile: sessions.getSessionFile() },
          { sessionId, sessionFile }
        )
      )
        return yield* new LauncherError({
          message: 'Reopened Pi session changed conversation identity',
        })
    }
    workspaceHost = yield* makeWorkspaceHost({
      lifecycle: workspaceLifecycle,
      attachment: attached,
      dataHome,
      openSessionManager: (file, cwdOverride) =>
        api.SessionManager.open(file, sessionsPath, cwdOverride),
      onParkingChange: programStatus.changed,
      ...(sandbox === undefined ? {} : { sandbox }),
    })
  } else {
    if (sessionFile !== undefined && resolve(sessions.getCwd()) !== resolve(effectiveCwd)) {
      sessions = yield* fromSync('Cannot reopen Pi session at its conversation cwd', () =>
        api.SessionManager.open(sessionFile, sessionsPath, effectiveCwd)
      )
      if (
        !sameConversation(
          { sessionId: sessions.getSessionId(), sessionFile: sessions.getSessionFile() },
          { sessionId, sessionFile }
        )
      )
        return yield* new LauncherError({
          message: 'Reopened Pi session changed conversation identity',
        })
    }
    unboundHost = makeUnboundHost({
      ...(authorityRoot === undefined ? {} : { authorityRoot }),
      dataHome,
      cwd: effectiveCwd,
      ...(sandbox === undefined ? {} : { sandbox }),
      ...(refusedRootShell === undefined ? {} : { shellOperations: refusedRootShell }),
      canResumeSession: targetSessionFile =>
        checkNonGitResumeTarget(
          targetSessionFile,
          gitRoot,
          options.noSandbox ? undefined : effectiveCwd
        ).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
    })
  }

  const sameLaunchCwd = resolve(effectiveCwd) === resolve(launchCwd)
  const effectiveSelection = sameLaunchCwd
    ? selection
    : yield* resolveSelection({
        cwd: effectiveCwd,
        dataHome,
        defaultProfile: catalog.defaultProfile,
        explicit: options.profile,
      }).pipe(
        Effect.mapError(error =>
          toLauncherError(error, 'Cannot resolve profile selection for authorized cwd')
        )
      )
  const selectedName = recorded ?? effectiveSelection.profile
  let profile: Profile
  let resources: ComposedResources
  if (prefetchedLaunch !== undefined && sameLaunchCwd && selectedName === selection.profile) {
    ;({ profile, resources } = yield* prefetchedLaunch)
  } else {
    profile = yield* catalog
      .load(selectedName)
      .pipe(Effect.mapError(error => toLauncherError(error, CANNOT_LOAD_SELECTED_PROFILE)))
    const effectiveRoot = yield* gitCache.rootOf(effectiveCwd)
    resources = yield* composeResources({
      cwd: effectiveCwd,
      gitRoot: effectiveRoot,
      profile,
    }).pipe(Effect.mapError(error => toLauncherError(error, CANNOT_COMPOSE_PROFILE_RESOURCES)))
  }
  if (recorded === undefined)
    yield* Effect.sync(() => {
      sessions.appendCustomEntry('dev/profile', {
        profile: profile.name,
        source: effectiveSelection.source,
      })
    })
  if (unboundHost !== undefined && recordedMode === undefined)
    yield* Effect.sync(() => {
      sessions.appendCustomEntry('dev/mode', {
        mode: 'non-git',
      })
    })

  const terminalModule = makeTerminalModuleSource(pi.tui)
  const installationRoot = dependencies.coordination?.installationPath
  const updateCheck = options.probeRuntime
    ? { pending: undefined, due: false }
    : inspectUpdateCheck(dataHome, yield* Clock.currentTimeMillis, installationRoot)
  let updateUi: ExtensionUIContext | undefined
  let sandboxMode: 'teca' | 'no-sandbox' | 'broad-root' = 'teca'
  if (options.noSandbox) sandboxMode = 'no-sandbox'
  else if (refusedBroadRoot) sandboxMode = 'broad-root'
  const hostParts =
    workspaceHost !== undefined && workspaceLifecycle !== undefined
      ? { workspaceHost, lifecycle: workspaceLifecycle }
      : {
          unboundHost:
            unboundHost ??
            makeUnboundHost({
              ...(authorityRoot === undefined ? {} : { authorityRoot }),
              dataHome,
              cwd: effectiveCwd,
              ...(sandbox === undefined ? {} : { sandbox }),
              ...(refusedRootShell === undefined ? {} : { shellOperations: refusedRootShell }),
            }),
          ...(authorityRoot === undefined ? {} : { authorityRoot }),
        }
  const createRuntimeFactory = yield* makeRuntimeFactory(
    {
      api,
      packageRoot: packageInfo.root,
      packageVersion: packageInfo.version,
      dataHome,
      profile,
      guard,
      ...hostParts,
      webReader,
      webRenderer,
      terminalModule,
      programStatus,
      sandboxMode,
      ...(sandbox === undefined ? {} : { sandbox }),
      ...(refusedRootMessage === undefined ? {} : { processRefusal: refusedRootMessage }),
      onPrewarmUi: ui => {
        prewarmUi = ui
        if (pendingPrewarmError !== undefined && !prewarmNotified) {
          prewarmNotified = true
          ui.notify(pendingPrewarmError, 'warning')
        }
      },
      ...(updateCheck.pending === undefined
        ? {}
        : {
            onUpdateUi: ui => {
              updateUi = ui
            },
          }),
    },
    {
      cwd: effectiveCwd,
      resources,
      ...(workspaceHost === undefined ? { verifiedNonGitCwd: effectiveCwd } : {}),
      ...(Exit.isSuccess(prefetchedModelRuntime)
        ? { modelRuntime: prefetchedModelRuntime.value }
        : {}),
      sessionModules,
    }
  )

  return yield* runSessionLifecycle({
    api,
    createRuntimeFactory,
    effectiveCwd,
    sessions,
    profile,
    resources,
    probeRuntime: options.probeRuntime,
    dataHome,
    installationRoot,
    coordination: dependencies.coordination,
    guard,
    workspaceHost,
    workspaceLifecycle,
    activeClose:
      hostParts.workspaceHost === undefined
        ? hostParts.unboundHost.close
        : hostParts.workspaceHost.close,
    ...(sandbox === undefined ? {} : { closeSandbox: () => sandbox.close() }),
    releaseLease: lease.release,
    readerScope,
    terminalModule,
    programStatus,
    sessionModules,
    updateCheck,
    getUpdateUi: () => updateUi,
    exitSignal,
  })
}, Effect.scoped)

const LauncherServices = Layer.mergeAll(
  Layer.succeed(RepositoryRoot, RepositoryRoot.of({ resolve: gitRoot })),
  NodeFileSystem.layer,
  NodePath.layer
)

const defaultWorkspaceLifecycle: Effect.Effect<WorkspaceLifecycle, LauncherError, Scope.Scope> =
  Effect.flatMap(
    fromPromise('Cannot load checkout lifecycle module', () => import('../workspace/lifecycle.ts')),
    ({ makeWorkspaceLifecycle }) => makeWorkspaceLifecycle()
  )

const defaultWorkspaceCommandLifecycle: Effect.Effect<
  WorkspaceLifecycle,
  LauncherError,
  Scope.Scope
> = defaultWorkspaceLifecycle

export const launch = (
  argv: readonly string[],
  dependencies: LauncherDependencies = {
    workspaceLifecycle: defaultWorkspaceLifecycle,
    workspaceCommandLifecycle: defaultWorkspaceCommandLifecycle,
  }
) =>
  Effect.suspend(() => {
    const exitSignal: { code: SignalCode | undefined } = { code: undefined }
    return run(argv, dependencies, exitSignal).pipe(
      Effect.catch(error =>
        Effect.sync(() => {
          if (exitSignal.code !== undefined) return false
          process.stderr.write(`${error.message}\n`)
          process.exitCode = error._tag === 'WorkspaceCommandError' ? error.exitCode : 1
          return false
        })
      ),
      Effect.onExit(() =>
        exitSignal.code === undefined
          ? Effect.void
          : Effect.sync(() => process.exit(exitSignal.code))
      ),
      Effect.tap(quit =>
        quit === true ? Effect.sync(() => process.exit(process.exitCode ?? 0)) : Effect.void
      ),
      Effect.asVoid,
      Effect.provide(LauncherServices)
    )
  })

export const main = () =>
  NodeRuntime.runMain(launch(process.argv.slice(2)), { disableErrorReporting: true })
