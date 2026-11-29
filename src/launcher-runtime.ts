import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { realpathSync } from 'node:fs'
import { flushCompileCache } from 'node:module'
import { homedir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { requestCleanup } from './cleanup-launch.ts'
import { helpText, type PersonalPaths } from './launcher-cli.ts'
import { createInterface } from 'node:readline'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as DateTime from 'effect/DateTime'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import type * as FileSystem from 'effect/FileSystem'
import type * as ChildProcessSpawner from 'effect/process/ChildProcessSpawner'
import type { AgentSessionServices, InlineExtension } from '@earendil-works/pi-coding-agent'
import {
  CANNOT_PREPARE_SESSION_DIRECTORY,
  CANNOT_RESOLVE_DATA_HOME,
  CANNOT_RESOLVE_PROFILE_SELECTION,
  defaultDataHome,
  globalPiAgentDir,
  globalPiAuthPath,
  gitRoot,
  initRepository,
  RepositoryRoot,
  resolveSelection,
  saveSelection,
  sessionDir,
} from './preferences.ts'
import {
  composeResources,
  loadCatalog,
  manifestPaths,
  resourceSummary,
  type ComposedResources,
  type Profile,
  CANNOT_COMPOSE_PROFILE_RESOURCES,
} from './profiles.ts'
import { errorText } from './error-text.ts'
import {
  CANNOT_RESOLVE_PI_RELEASE,
  findRecentSession,
  importPiModule,
  loadPi,
  resolvePiPackage,
  type PiApi,
} from './pi-runtime.ts'
import { displayPath } from './display-text.ts'
import { createWorkExtension } from './work-extension.ts'
import type { WebReader } from './web-reader.ts'
import type { BrowserOwnerStatus } from './web-browser-owner.ts'
import { PublicationDestinations } from './workspace-tool.ts'
import { dispatchPaths, readDispatch } from './work-dispatch.ts'
import { acquireRuntime, type CoordinationOptions } from './runtime-coordination.ts'
import { createSessionGuard } from './session-guard.ts'
import { makeWorkspaceLifecycle } from './workspace-lifecycle.ts'
import type {
  SweepReceipt,
  WorkspaceError,
  WorkspaceId,
  WorkspaceLifecycle,
  WorkspaceReleaseResult,
} from './workspace-domain.ts'
import {
  keptConversationGuidance,
  makeWorkspaceHost,
  noUiTrustContext,
  sameConversation,
  type WorkspaceHost,
} from './workspace-host.ts'
import {
  exactId,
  headSubject,
  headText,
  notResumableText,
  parseWorkspaceCommand,
  resumableWorkspaces,
  runReadOnlyWorkspaceCommand,
  existingTaskArtifacts,
  formatReleaseResults,
  isReleaseCommand,
  preExistingReleasePlan,
  releaseExitCode,
  releasePlan,
  reservedViews,
  unreservedCheckoutViews,
  sweepExitCode,
  type ResumeCandidate,
} from './workspace-command.ts'
import type * as QuitDisplay from './quit-display.ts'
import type { TaskReleasePlan, TerminalStyle } from './quit-display.ts'
import type { QuitTerminal } from './quit-animation.ts'
import { makeSessionEnd, type SessionEnd, type SignalCode } from './session-end.ts'
import { makeLeadProgramStatus, type LeadProgramStatus } from './program-status.ts'
import {
  loadStartupTerminalModule,
  makeTerminalModuleSource,
  type TerminalModuleSource,
} from './terminal-module.ts'
import type { BranchState, QuitGraphics, Scene, TerminalHold } from './quit-scene.ts'
import type * as PiProjectTrust from '../node_modules/@earendil-works/pi-coding-agent/dist/core/project-trust.js'
import type { OrbOpenInput, OrbQuit, OrbSession } from './orb/session.ts'

export class LauncherError extends Schema.TaggedError<
  LauncherError,
  { readonly brand: unique symbol }
>()('LauncherError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

interface LaunchOptions {
  readonly cwd: string
  readonly dataHome?: string
  readonly profile?: string
  readonly saveProfile?: string
  readonly resume?: string
  readonly continueSession: boolean
  readonly diagnostics: boolean
  readonly probeRuntime: boolean
  readonly help: boolean
  readonly orb: boolean
  readonly workspaceArgs?: readonly string[]
  readonly browserArgs?: readonly string[]
  readonly orbArgs?: readonly string[]
  readonly task?: { readonly id?: string }
}

type RuntimeFactory = Parameters<PiApi['createAgentSessionRuntime']>[0]
type RuntimeFactoryOptions = Parameters<RuntimeFactory>[0]
type RuntimeFactoryResult = Awaited<ReturnType<RuntimeFactory>>
type AgentRuntime = Awaited<ReturnType<PiApi['createAgentSessionRuntime']>>
type ModelRuntime = Awaited<ReturnType<PiApi['ModelRuntime']['create']>>
type SessionModel = Parameters<PiApi['createAgentSessionFromServices']>[0]['model']
type SessionGuard = ReturnType<typeof createSessionGuard>
type NamedExtension = Extract<InlineExtension, { readonly factory: unknown }>
type SessionManager = RuntimeFactoryOptions['sessionManager']
type SessionEntry = ReturnType<SessionManager['getEntries']>[number]
type CustomSessionEntry = Extract<SessionEntry, { type: 'custom' }>

const SessionProfileSchema = Schema.Struct({
  profile: Schema.String,
})

const toLauncherError = (error: unknown, operation: string): LauncherError =>
  error instanceof LauncherError
    ? error
    : new LauncherError({ message: `${operation}: ${errorText(error)}`, cause: error })

const fromPromise = <A>(
  operation: string,
  run: () => PromiseLike<A>
): Effect.Effect<A, LauncherError> =>
  Effect.tryPromise({
    try: run,
    catch: error => toLauncherError(error, operation),
  })

const fromSync = <A>(operation: string, run: () => A): Effect.Effect<A, LauncherError> =>
  Effect.try({
    try: run,
    catch: error => toLauncherError(error, operation),
  })

const nextArgument = (argv: readonly string[], index: number, option: string): string => {
  const value = argv[index]
  if (value === undefined) throw new Error(`${option} requires a value`)
  return value
}

const SUBCOMMANDS: ReadonlySet<string> = new Set(['workspace', 'browser', 'orb'])

const parseArgs = (argv: readonly string[]): Effect.Effect<LaunchOptions, LauncherError> =>
  Effect.try({
    try: () => {
      const values: {
        cwd: string
        dataHome?: string
        profile?: string
        saveProfile?: string
        resume?: string
        continueSession: boolean
        diagnostics: boolean
        probeRuntime: boolean
        help: boolean
        orb: boolean
        workspaceArgs?: readonly string[]
        browserArgs?: readonly string[]
        orbArgs?: readonly string[]
        task?: { readonly id?: string }
      } = {
        cwd: realpathSync(process.cwd()),
        continueSession: false,
        diagnostics: false,
        probeRuntime: false,
        help: false,
        orb: false,
      }
      for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]
        if (arg === '--cwd') values.cwd = realpathSync(resolve(nextArgument(argv, ++index, arg)))
        else if (arg === '--data-home') values.dataHome = resolve(nextArgument(argv, ++index, arg))
        else if (arg === '--profile') values.profile = nextArgument(argv, ++index, arg)
        else if (arg === '--save-profile') values.saveProfile = nextArgument(argv, ++index, arg)
        else if (arg === '--resume') values.resume = resolve(nextArgument(argv, ++index, arg))
        else if (arg === '--continue') values.continueSession = true
        else if (arg === '--diagnostics') values.diagnostics = true
        else if (arg === '--probe-runtime') values.probeRuntime = true
        else if (arg === '--help') values.help = true
        else if (arg === '--orb') values.orb = true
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
        } else if (arg === 'orb') {
          values.orbArgs = argv.slice(index + 1)
          break
        } else throw new Error(`Unknown option ${arg}. Use --help.`)
      }
      return {
        ...values,
        cwd: values.cwd,
        dataHome: values.dataHome,
        resume: values.resume,
      }
    },
    catch: error => toLauncherError(error, 'Cannot parse launcher arguments'),
  })

const printHelp = (manifests: PersonalPaths, dispatch: PersonalPaths): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stdout.write(helpText(manifests, dispatch))
  })

const profileFromSession = (sessions: SessionManager): string | undefined => {
  const entry = sessions
    .getEntries()
    .findLast(
      (candidate): candidate is CustomSessionEntry =>
        candidate.type === 'custom' && candidate.customType === 'dev/profile'
    )
  if (entry === undefined) return undefined
  return Option.getOrUndefined(Schema.decodeUnknownOption(SessionProfileSchema)(entry.data))
    ?.profile
}

const validateDiagnostics = (
  services: AgentSessionServices,
  profile: Profile,
  resources: ComposedResources,
  verbose: boolean
): void => {
  const skillDiagnostics = services.resourceLoader.getSkills().diagnostics
  const extensionErrors = services.resourceLoader.getExtensions().errors
  const errors = [
    ...services.diagnostics.filter(({ type }) => type === 'error').map(({ message }) => message),
    ...skillDiagnostics.filter(({ type }) => type === 'error').map(({ message }) => message),
    ...extensionErrors.map(({ error, path }) => `${path}: ${error}`),
  ]
  if (errors.length > 0)
    throw new Error(
      `Pi startup cannot continue for profile "${profile.name}":\n${errors.join('\n')}`
    )
  if (verbose) {
    const { skills } = services.resourceLoader.getSkills()
    process.stdout.write(`profile: ${profile.name}\nskills loaded: ${skills.length}\n`)
    process.stdout.write(
      `resources:\n${resourceSummary(resources)}\nskill provenance:\n${skills
        .map(
          ({ name, filePath, disableModelInvocation }) =>
            `${name} -> ${filePath}${disableModelInvocation ? ' [hidden]' : ''}`
        )
        .join('\n')}\n`
    )
  }
}

export interface RuntimeParts {
  readonly api: PiApi
  readonly packageRoot: string
  readonly piRelease?: string
  readonly dataHome: string
  readonly profile: Profile
  readonly guard: SessionGuard
  readonly workspaceHost: WorkspaceHost
  readonly lifecycle: WorkspaceLifecycle
  readonly webReader: WebReader
  readonly terminalModule: TerminalModuleSource
  readonly programStatus: LeadProgramStatus
  readonly modelRuntime?: Effect.Effect<ModelRuntime, LauncherError>
  readonly model?: SessionModel
  readonly extensions?: (dev: readonly NamedExtension[], cwd: string) => readonly InlineExtension[]
  readonly orb?: OrbRuntime
}

export interface OrbRuntime {
  open(input: OrbOpenInput): Effect.Effect<OrbSession, LauncherError, RuntimeFactoryServices>
  bindWork(close: () => Promise<void>): void
}

type RuntimeFactoryServices = FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner

export interface LaunchResources {
  readonly cwd: string
  readonly resources: ComposedResources
  readonly modelRuntime?: ModelRuntime
}

const createRuntime = Effect.fnUntraced(function* (
  parts: RuntimeParts,
  runtimeOptions: RuntimeFactoryOptions,
  launched: LaunchResources | undefined
): Effect.fn.Return<RuntimeFactoryResult, LauncherError, RuntimeFactoryServices> {
  const { api, packageRoot, dataHome, profile, guard, workspaceHost, lifecycle, webReader } = parts
  const { attachment, cwd, sessionManager } = yield* workspaceHost
    .prepareRuntime({ sessionManager: runtimeOptions.sessionManager, cwd: runtimeOptions.cwd })
    .pipe(
      Effect.mapError(error =>
        toLauncherError(
          error,
          'Cannot resolve the checkout for this conversation before Pi startup'
        )
      )
    )
  yield* guard
    .protect(sessionManager)
    .pipe(Effect.mapError(error => toLauncherError(error, 'Cannot claim Pi conversation')))
  const resources =
    launched?.cwd === cwd
      ? launched.resources
      : yield* composeResources({
          cwd,
          gitRoot: yield* gitRoot(cwd),
          profile,
        }).pipe(
          Effect.mapError(error => toLauncherError(error, 'Cannot compose runtime resources'))
        )
  if (profileFromSession(sessionManager) === undefined)
    yield* Effect.sync(() => {
      sessionManager.appendCustomEntry('dev/profile', {
        profile: profile.name,
        source: 'session',
      })
    })
  const settingsManager = yield* fromSync('Cannot create trust-gated Pi settings', () =>
    api.SettingsManager.create(cwd, runtimeOptions.agentDir, { projectTrusted: false })
  )
  const commandPrefix = settingsManager.getShellCommandPrefix()
  const orb =
    parts.orb === undefined
      ? undefined
      : yield* parts.orb.open({
          attachment,
          lifecycle,
          cwd,
          skillPaths: resources.skillPaths,
          conversation: sessionManager.getSessionFile() ?? sessionManager.getSessionId(),
          ...(commandPrefix === undefined ? {} : { commandPrefix }),
        })
  const work = yield* fromSync('Cannot create background-work extension', () =>
    createWorkExtension({
      dataHome,
      profile: profile.name,
      ...(parts.piRelease === undefined ? {} : { piRelease: parts.piRelease }),
      workspace: { lifecycle, attachment, requestHandoff: workspaceHost.requestHandoff },
      isWorkspaceParked: workspaceHost.isParked,
      workspaceBlockedAccess: workspaceHost.blockedAccess,
      onReactivationChange: parts.programStatus.changed,
      ...(orb === undefined ? {} : { remote: orb.workRemote }),
    })
  )
  parts.orb?.bindWork(() => work.close('quit'))
  const trustStore = new api.ProjectTrustStore(runtimeOptions.agentDir)
  const projectTrustContext =
    runtimeOptions.projectTrustContext?.cwd === cwd
      ? runtimeOptions.projectTrustContext
      : noUiTrustContext(cwd)
  const { modelRuntime, compaction, codemode, webExtension } = yield* Effect.all(
    {
      modelRuntime:
        parts.modelRuntime ??
        (launched?.modelRuntime === undefined
          ? fromPromise('Cannot create Pi model runtime', () =>
              api.ModelRuntime.create({ authPath: globalPiAuthPath() })
            )
          : Effect.succeed(launched.modelRuntime)),
      compaction: fromPromise(
        'Cannot load background compaction module',
        () => import('./background-compaction.ts')
      ).pipe(
        Effect.flatMap(module =>
          module
            .createBackgroundCompaction(api, packageRoot)
            .pipe(
              Effect.mapError(error => toLauncherError(error, 'Cannot load background compaction'))
            )
        )
      ),
      codemode: fromPromise(
        'Cannot load codemode output limit module',
        () => import('./codemode-output-limit.ts')
      ).pipe(
        Effect.flatMap(module =>
          module.loadCodemodeOutputLimit(packageRoot).pipe(
            Effect.map(codemodeOutputLimit => ({
              showingOutputLimit: module.showingOutputLimit,
              codemodeOutputLimit,
            })),
            Effect.mapError(error =>
              toLauncherError(error, 'Cannot load the codemode output limit')
            )
          )
        )
      ),
      webExtension: fromPromise(
        'Cannot load web extension module',
        () => import('./web-extension.ts')
      ),
    },
    { concurrency: 'unbounded' }
  )
  const extensions: readonly NamedExtension[] = [
    { name: 'dev:background-compaction', factory: compaction.factory },
    { name: 'dev:session-guard', factory: guard.factory },
    { name: 'dev:work', factory: work.factory },
    { name: 'dev:workspace-host', factory: workspaceHost.extensionFactory },
    { name: 'dev:web', factory: webExtension.createWebExtension(webReader).factory },
    {
      name: 'dev:codemode',
      factory: codemode.showingOutputLimit(api.createCodemodeExtension({ mode: 'on' })),
    },
    { name: 'dev:codemode-output-limit', factory: codemode.codemodeOutputLimit },
    ...(orb === undefined ? [] : [{ name: 'dev:orb', factory: orb.extensionFactory }]),
    { name: 'dev:terminal-module', factory: parts.terminalModule.askingExtension },
  ]
  const services = yield* fromPromise('Cannot create Pi session services', () =>
    api.createAgentSessionServices({
      cwd,
      agentDir: runtimeOptions.agentDir,
      settingsManager,
      modelRuntime,
      resourceLoaderOptions: {
        additionalSkillPaths: [...resources.skillPaths],
        additionalExtensionPaths: [parts.terminalModule.answeringExtensionPath],
        appendSystemPrompt: [profile.guidance],
        extensionFactories: [...(parts.extensions?.(extensions, cwd) ?? extensions)],
      },
      resourceLoaderReloadOptions: {
        resolveProjectTrust: async ({ extensionsResult }) => {
          if (!api.hasTrustRequiringProjectResources(cwd)) return trustStore.get(cwd) ?? true
          const trustResolver = await importPiModule<typeof PiProjectTrust>(
            resolve(packageRoot, 'dist/core/project-trust.js')
          )
          return trustResolver.resolveProjectTrusted({
            cwd,
            trustStore,
            defaultProjectTrust: settingsManager.getDefaultProjectTrust(),
            extensionsResult,
            projectTrustContext,
          })
        },
      },
    })
  )
  const result = yield* fromPromise('Cannot create Pi session', () =>
    api.createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent: runtimeOptions.sessionStartEvent,
      ...(parts.model === undefined ? {} : { model: parts.model }),
      tools: ['+codemode'],
      customTools:
        orb === undefined
          ? [
              api.defineTool(
                api.createBashToolDefinition(cwd, {
                  operations: workspaceHost.shellOperations,
                  commandPrefix,
                })
              ),
              api.defineTool(
                api.createWriteToolDefinition(cwd, { operations: workspaceHost.writeOperations })
              ),
              api.defineTool(
                api.createEditToolDefinition(cwd, { operations: workspaceHost.editOperations })
              ),
            ]
          : [],
    })
  )
  yield* workspaceHost
    .commitRuntime(attachment)
    .pipe(
      Effect.mapError(error =>
        toLauncherError(error, 'Cannot record the checkout this conversation uses')
      )
    )
  yield* Effect.sync(() => {
    compaction.bindSession(result.session)
    work.bindSession(result.session)
    parts.programStatus.observe(work.restingState)
  })
  const { modelFallbackMessage } = result
  const switchedModelWarning =
    modelFallbackMessage !== undefined && result.session.model !== undefined
      ? [{ type: 'warning' as const, message: modelFallbackMessage }]
      : []
  return { ...result, services, diagnostics: [...services.diagnostics, ...switchedModelWarning] }
})

export const interactiveStartup = (runtime: AgentRuntime) => {
  const { modelFallbackMessage } = runtime
  const loginGuidance =
    runtime.session.model === undefined && modelFallbackMessage !== undefined
      ? { modelFallbackMessage }
      : {}
  return { startupDiagnostics: runtime.takeUnreportedDiagnostics(), ...loginGuidance }
}

export const makeRuntimeFactory = (
  parts: RuntimeParts,
  launched?: LaunchResources
): Effect.Effect<RuntimeFactory, never, RuntimeFactoryServices> =>
  Effect.map(Effect.context<RuntimeFactoryServices>(), context => {
    let unused = launched
    return runtimeOptions => {
      const first = unused
      unused = undefined
      return Effect.runPromiseWith(context)(createRuntime(parts, runtimeOptions, first))
    }
  })

type InteractiveTerminal = NonNullable<
  NonNullable<ConstructorParameters<PiApi['InteractiveMode']>[1]>['terminal']
>

const toolExpansionStatus = /^Tool output: (?:expanded|collapsed)$/

const silenceToolExpansionStatus = (mode: object): void => {
  const target = mode as { showStatus?: (message: string) => void }
  const { showStatus } = target
  if (typeof showStatus !== 'function') return
  target.showStatus = function (this: object, message: string) {
    if (!toolExpansionStatus.test(message)) showStatus.call(this, message)
  }
}

const runInteractive = Effect.fnUntraced(function* (
  api: PiApi,
  runtime: AgentRuntime,
  ending: SessionEnd,
  terminal: InteractiveTerminal | undefined
): Effect.fn.Return<void, LauncherError> {
  const mode = new api.InteractiveMode(runtime, {
    ...interactiveStartup(runtime),
    ...(terminal === undefined ? {} : { terminal }),
  })
  silenceToolExpansionStatus(mode)
  yield* Effect.raceFirst(
    fromPromise('Pi interactive mode failed', () => mode.run()),
    ending.requested
  )
  const endedPhase = ending.current().phase
  if (endedPhase === 'quitting' || endedPhase === 'signalled')
    yield* Effect.sync(() => {
      mode.stop()
    })
})

type ReleaseExitCode = ReturnType<typeof releaseExitCode> | 130

const exitText = (code: ReleaseExitCode): string => {
  switch (code) {
    case 0:
      return 'done'
    case 1:
      return 'at least one checkout release that started did not reach a final result'
    case 130:
      return 'interrupted; no checkout was attempted after the signal'
  }
}

const tuiClosedNotice = (detached: boolean): string =>
  `\nThe TUI is closed and its session disposed; ${detached ? 'its checkout access is closed' : 'closing its checkout access was not confirmed, so automatic cleanup rechecks every use'}.`

const quitFailureNotice = (detached: boolean, cause: Cause.Cause<unknown>): string =>
  Cause.hasInterruptsOnly(cause)
    ? `${tuiClosedNotice(detached)}\nQuitting was interrupted before automatic cleanup started; nothing was released.\nExit 130: ${exitText(130)}.`
    : `\nClosing the session failed (${errorText(Cause.squash(cause))}), so its checkout uses may still be recorded; nothing was cleaned up or released.\nExit 1.`

interface QuitExit {
  readonly code: ReleaseExitCode
  readonly text: string
}

const sweepExit = (receipt: SweepReceipt): QuitExit => {
  const code = sweepExitCode(receipt)
  return { code, text: exitText(code) }
}

const releaseAtQuit = Effect.fnUntraced(function* (
  quitDisplay: typeof QuitDisplay,
  settledAt: number,
  lifecycle: WorkspaceLifecycle,
  receipt: SweepReceipt,
  style: TerminalStyle,
  proceed: () => boolean,
  elapsedMs: number,
  graphics: QuitGraphics | undefined,
  settle: (branches: number) => Effect.Effect<void>
): Effect.fn.Return<QuitExit> {
  const swept = sweepExit(receipt)
  const excluded = new Map<WorkspaceId, string>()
  const preflight = Effect.fnUntraced(function* (
    taskIds: readonly WorkspaceId[],
    exclusion: typeof quitDisplay.quitReleaseExclusion
  ): Effect.fn.Return<readonly TaskReleasePlan[]> {
    const inspected = yield* Effect.forEach(
      taskIds,
      taskId =>
        Effect.exit(lifecycle.inspect({ taskId })).pipe(Effect.map(listed => ({ taskId, listed }))),
      { concurrency: 'unbounded' }
    )
    const plans: TaskReleasePlan[] = []
    for (const { taskId, listed } of inspected) {
      if (Exit.isFailure(listed)) {
        excluded.set(taskId, 'The task could not be inspected before confirmation.')
        continue
      }
      const views = reservedViews(listed.value)
      const reason = exclusion(receipt, views)
      if (reason !== undefined) {
        excluded.set(taskId, reason)
        continue
      }
      const artifacts = existingTaskArtifacts(lifecycle.root, taskId)
      plans.push({ taskId, views, ...(artifacts === undefined ? {} : { artifacts }) })
    }
    return plans
  })
  const { plans, singles } = yield* Effect.all(
    {
      plans: preflight(quitDisplay.tasksToRelease(receipt), quitDisplay.quitReleaseExclusion),
      singles: preflight(quitDisplay.tasksToConfirm(receipt), quitDisplay.taskReleaseExclusion),
    },
    { concurrency: 'unbounded' }
  )
  const branchTasks = [...plans, ...singles].map(plan => plan.taskId)
  yield* settle(branchTasks.length)
  yield* write(quitDisplay.formatQuitReceipt(receipt, elapsedMs, style, excluded))
  const released = new Set<WorkspaceId>()
  const outcomes = new Map<WorkspaceId, BranchState>()
  let failed = false
  const release = Effect.fnUntraced(function* (taskIds: readonly WorkspaceId[]) {
    const initial: Scene = {
      dots: quitDisplay.sweptWorktrees(receipt),
      branches: branchTasks.map(taskId => outcomes.get(taskId) ?? { kind: 'waiting' }),
    }
    yield* Effect.scoped(
      Effect.gen(function* () {
        const strip = yield* quitDisplay.releaseIndicator(
          style,
          process.stdout,
          graphics,
          initial,
          taskIds.length
        )
        const reported: WorkspaceReleaseResult[] = []
        const failures: string[] = []
        const report = (
          taskId: WorkspaceId,
          results: readonly WorkspaceReleaseResult[] | 'unreported'
        ): Effect.Effect<void> => {
          const unreported = quitDisplay.formatQuitReleaseFailure(taskId, 'unreported', style)
          if (strip === undefined)
            return write(
              results === 'unreported'
                ? unreported
                : quitDisplay.formatQuitReleaseResults(taskId, results, style)
            )
          return Effect.sync(() => {
            if (results === 'unreported') failures.push(unreported)
            else {
              reported.push(...results)
              failures.push(...quitDisplay.formatQuitReleaseFailures(taskId, results, style))
            }
          })
        }
        const settled = Effect.gen(function* () {
          if (strip === undefined) return
          const summary = quitDisplay.formatQuitReleaseSummary(reported, style)
          yield* strip.finish(summary)
          const text = [summary, ...failures].filter(line => line.length > 0).join('\n')
          if (text.length > 0) yield* write(text)
        })
        yield* Effect.gen(function* () {
          for (const taskId of taskIds) {
            if (!proceed()) return
            const index = branchTasks.indexOf(taskId)
            if (strip !== undefined) yield* strip.begin(index)
            const results = yield* Effect.exit(
              lifecycle.release({ taskId }).pipe(Effect.uninterruptible)
            )
            if (Exit.isFailure(results)) {
              failed = true
              outcomes.set(taskId, { kind: 'failed', at: settledAt })
              if (strip !== undefined) yield* strip.end(index, false)
              yield* report(taskId, 'unreported')
              continue
            }
            const merged = releaseExitCode(results.value) === 0
            outcomes.set(
              taskId,
              merged ? { kind: 'merged', at: settledAt } : { kind: 'failed', at: settledAt }
            )
            if (strip !== undefined) yield* strip.end(index, merged)
            yield* report(taskId, results.value)
            if (merged) released.add(taskId)
            else failed = true
          }
        }).pipe(Effect.ensuring(settled))
      })
    )
  })
  const cancelled = (): QuitExit => ({
    code: 130,
    text:
      released.size === 0 && !failed
        ? 'release cancelled; nothing was released'
        : 'release cancelled; each confirmed release reached its recorded result and no other was started',
  })
  const confirmations: (readonly [string, readonly WorkspaceId[]])[] = [
    ...(plans.length === 0
      ? []
      : [
          [
            quitDisplay.formatQuitReleasePlan(plans, style),
            plans.map(plan => plan.taskId),
          ] as const,
        ]),
    ...singles.map(
      plan => [quitDisplay.formatQuitTaskReleasePlan(receipt, plan, style), [plan.taskId]] as const
    ),
  ]
  if (confirmations.length === 0 || !proceed()) return swept
  for (const [question, taskIds] of confirmations) {
    if (!proceed()) break
    const confirmation = yield* askConfirmation(
      `${question} ${quitDisplay.formatQuitReleasePrompt(style)}`
    )
    if (confirmation === 'interrupted') return cancelled()
    if (confirmation === 'confirmed') yield* release(taskIds)
  }
  if (!proceed())
    return {
      code: 130,
      text: 'interrupted; each started release reached its recorded result and no other was started',
    }
  if (failed) return { code: 1, text: 'at least one release at quit failed or did not report back' }
  return sweepExit({
    ...receipt,
    rows: receipt.rows.filter(row => row.kind !== 'workspace' || !released.has(row.taskId)),
  })
})

const INTERRUPTED_AFTER_AUTOMATIC_CLEANUP = 'interrupted after automatic cleanup'

export const sweepAtQuit = Effect.fnUntraced(function* (
  lifecycle: WorkspaceLifecycle,
  input: {
    readonly anchorWorkspaceId: WorkspaceId
    readonly delegatedCwds: readonly string[]
    readonly occupiedPaths: readonly string[]
    readonly detached: boolean
    readonly proceed: () => boolean
    readonly terminal?: {
      readonly hold: TerminalHold
      readonly module: QuitTerminal | undefined
    }
  }
): Effect.fn.Return<void> {
  const { quitDisplay, quitAnimation, quitScene } = yield* Effect.all(
    {
      quitDisplay: Effect.promise(() => import('./quit-display.ts')),
      quitAnimation: Effect.promise(() => import('./quit-animation.ts')),
      quitScene: Effect.promise(() => import('./quit-scene.ts')),
    },
    { concurrency: 'unbounded' }
  )
  const style = quitDisplay.terminalStyle(process.stdout, process.env)
  const graphics =
    input.terminal === undefined
      ? undefined
      : yield* quitAnimation.loadQuitGraphics(
          style.live,
          process.stdout.columns,
          input.terminal.hold,
          input.terminal.module
        )
  yield* write(
    input.detached
      ? ''
      : '\nClosing checkout access was not confirmed, so automatic cleanup rechecks every use.'
  )
  const started = yield* Clock.currentTimeMillis
  yield* Effect.scoped(
    Effect.gen(function* () {
      const indicator = yield* quitDisplay.sweepIndicator(style, process.stdout, graphics)
      const swept = yield* Effect.exit(
        lifecycle.sweep({
          moment: 'quit',
          anchorWorkspaceId: input.anchorWorkspaceId,
          delegatedCwds: input.delegatedCwds,
          occupiedPaths: input.occupiedPaths.map(path => resolve(path)),
        })
      )
      const elapsed = (yield* Clock.currentTimeMillis) - started
      yield* indicator.sweepDone
      if (Exit.isFailure(swept)) {
        yield* indicator.settle({ dots: 0, branches: 0 }, '')
        yield* write(
          `${quitDisplay.progressDone(style, true)}${quitDisplay.formatQuitSweepFailure(style)}\nExit 1.`
        )
        process.exitCode = 1
        return
      }
      const receipt = swept.value
      const sweptExit = sweepExit(receipt)
      const settle = (branches: number): Effect.Effect<void> =>
        indicator
          .settle(
            { dots: quitDisplay.sweptWorktrees(receipt), branches },
            quitDisplay.formatQuitSummary(receipt, elapsed, style)
          )
          .pipe(
            Effect.andThen(
              Effect.sync(() => {
                process.stdout.write(
                  quitDisplay.progressDone(
                    style,
                    sweptExit.code !== 0 || quitDisplay.tasksToRelease(receipt).length > 0
                  )
                )
              })
            )
          )
      let exit: QuitExit
      if (input.proceed() && process.stdin.isTTY === true && process.stdout.isTTY === true) {
        exit = yield* releaseAtQuit(
          quitDisplay,
          quitScene.SETTLED_AT,
          lifecycle,
          receipt,
          style,
          input.proceed,
          elapsed,
          graphics,
          settle
        )
        if (!input.proceed() && exit.code !== 130)
          exit = { code: 130, text: INTERRUPTED_AFTER_AUTOMATIC_CLEANUP }
      } else {
        yield* settle(0)
        yield* write(quitDisplay.formatQuitReceipt(receipt, elapsed, style))
        exit = input.proceed()
          ? sweptExit
          : { code: 130, text: INTERRUPTED_AFTER_AUTOMATIC_CLEANUP }
      }
      yield* write(
        `${quitDisplay.progressDone(style, exit.code !== 0)}${quitDisplay.formatExitLine(style, exit.code, exit.text)}`
      )
      process.exitCode = exit.code
    })
  )
}, Effect.uninterruptible)

const SWEEP_INTERRUPT_NOTICE =
  'Interrupt received: automatic cleanup, or a confirmed release, runs on until each release already started reaches its recorded result; dev exits 130 after the receipt.'

const reported = (effect: Effect.Effect<void>): Effect.Effect<void> =>
  Effect.catchCause(effect, cause =>
    Effect.sync(() => {
      process.stderr.write(`${errorText(Cause.squash(cause))}\n`)
    })
  )

interface LauncherDependencies {
  readonly workspaceLifecycle: Effect.Effect<WorkspaceLifecycle, never, Scope.Scope>
  readonly coordination?: CoordinationOptions
}

type Confirmation = 'confirmed' | 'declined' | 'interrupted'

const askConfirmation = (prompt: string): Effect.Effect<Confirmation> =>
  Effect.callback<Confirmation>(resume => {
    const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: true })
    let answered = false
    const answer = (confirmation: Confirmation): void => {
      if (answered) return
      answered = true
      reader.close()
      resume(Effect.succeed(confirmation))
    }
    const cancel = (confirmation: Confirmation) => (): void => {
      if (answered) return
      process.stdout.write('(cancelled)\n')
      answer(confirmation)
    }
    reader.on('SIGINT', cancel('interrupted'))
    reader.on('SIGTSTP', cancel('declined'))
    reader.on('close', cancel('declined'))
    reader.question(prompt, line => answer(line.trim() === 'y' ? 'confirmed' : 'declined'))
    return Effect.sync(() => reader.close())
  })

export const orbQuit = (
  cancel: Pick<OrbQuit, 'proceed' | 'interrupted' | 'terminal'>,
  terminal: {
    readonly stdin: { readonly isTTY?: boolean }
    readonly stdout: { readonly isTTY?: boolean }
  },
  ask: (prompt: string) => Effect.Effect<Confirmation> = askConfirmation
): OrbQuit =>
  terminal.stdin.isTTY === true && terminal.stdout.isTTY === true
    ? {
        ...cancel,
        askRetry: Effect.raceFirst(
          Effect.promise(() => import('./quit-display.ts')).pipe(
            Effect.flatMap(display =>
              ask(
                display.formatQuitRetryPrompt(
                  cancel.terminal?.style ?? { live: true, color: false }
                )
              )
            ),
            Effect.map(answer => answer === 'confirmed')
          ),
          Effect.as(cancel.interrupted, false)
        ),
      }
    : cancel

const ORB_INTERRUPT_NOTICE =
  'Interrupt received: the started orb step finishes, so the checkout is never half-written; an orb whose work has not returned is kept, a returned orb is deleted without waiting for orbit to confirm it, and dev exits 130 afterwards.'

const latchSignal = (signalled: Deferred.Deferred<void>): void => {
  const onSignal = (): void => {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    Deferred.doneUnsafe(signalled, Effect.void)
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
}

const cancelOnSignal = <A, E, R>(
  start: Effect.Effect<A, E, R>,
  secondInterrupt: Deferred.Deferred<void>
): Effect.Effect<A, E | LauncherError, R> =>
  Effect.gen(function* () {
    const starting = yield* Effect.forkDetach(start)
    const runFork = Effect.runForkWith(yield* Effect.context<never>())
    const onSignal = (): void => {
      stopListening()
      latchSignal(secondInterrupt)
      runFork(Fiber.interrupt(starting))
    }
    const stopListening = (): void => {
      process.removeListener('SIGINT', onSignal)
      process.removeListener('SIGTERM', onSignal)
    }
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
    const exit = yield* Fiber.await(starting).pipe(Effect.ensuring(Effect.sync(stopListening)))
    if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
      return yield* new LauncherError({ message: 'The orb start was cancelled.' })
    return yield* exit
  })

const write = (text: string, stream: NodeJS.WriteStream = process.stdout): Effect.Effect<void> =>
  Effect.sync(() => {
    stream.write(`${text}\n`)
  })

const confirmRelease = Effect.fnUntraced(function* (
  plan: string,
  subject: string,
  inspectCommand: string,
  release: Effect.Effect<readonly WorkspaceReleaseResult[], WorkspaceError>
): Effect.fn.Return<ReleaseExitCode> {
  yield* write(plan)
  const confirmation = yield* askConfirmation('Type y to release, anything else to cancel: ')
  if (confirmation !== 'confirmed') {
    yield* write('Release cancelled; nothing was changed.')
    return 130
  }
  const released = yield* Effect.exit(release.pipe(Effect.uninterruptible))
  if (Exit.isFailure(released)) {
    yield* write(
      `The release did not report back (${errorText(Cause.squash(released.cause))}); run ${inspectCommand} and release again if anything remains.`,
      process.stderr
    )
    return 1
  }
  yield* write(formatReleaseResults(subject, released.value))
  return releaseExitCode(released.value)
})

const releaseInspectionFailedText = (detail: string): string =>
  `Checkout inspection failed; nothing was released: ${detail}`

const terminalRelease = Effect.fnUntraced(function* (
  dependencies: LauncherDependencies,
  taskId: WorkspaceId
): Effect.fn.Return<ReleaseExitCode, never, Scope.Scope> {
  const lifecycle = yield* dependencies.workspaceLifecycle
  const listed = yield* Effect.exit(lifecycle.inspect({ taskId }))
  if (Exit.isFailure(listed)) {
    yield* write(releaseInspectionFailedText(errorText(Cause.squash(listed.cause))), process.stderr)
    return 1
  }
  const views = reservedViews(listed.value)
  if (views.length === 0) {
    yield* write(`Task ${taskId} keeps no checkout; nothing to release.`, process.stderr)
    return 1
  }
  return yield* confirmRelease(
    releasePlan(taskId, views, existingTaskArtifacts(lifecycle.root, taskId)),
    `task ${taskId}`,
    `dev workspace inspect ${taskId}`,
    lifecycle.release({ taskId })
  )
})

const terminalPreExistingRelease = Effect.fnUntraced(function* (
  dependencies: LauncherDependencies,
  repositoryRoot: string | undefined
): Effect.fn.Return<ReleaseExitCode, never, Scope.Scope> {
  if (repositoryRoot === undefined) {
    yield* write(
      'Releasing pre-existing checkouts requires a Git repository; run dev from a Git checkout or pass --cwd PATH.',
      process.stderr
    )
    return 1
  }
  const lifecycle = yield* dependencies.workspaceLifecycle
  const listed = yield* Effect.exit(lifecycle.inspect({ cwd: repositoryRoot }))
  if (Exit.isFailure(listed)) {
    yield* write(releaseInspectionFailedText(errorText(Cause.squash(listed.cause))), process.stderr)
    return 1
  }
  const views = unreservedCheckoutViews(listed.value)
  const [first] = views
  if (first === undefined) {
    yield* write(
      `No pre-existing checkout of ${repositoryRoot} that no task keeps records a use or is missing; nothing to release.`,
      process.stderr
    )
    return 1
  }
  return yield* confirmRelease(
    preExistingReleasePlan(views),
    `the pre-existing checkouts of ${repositoryRoot}`,
    `dev --cwd ${repositoryRoot} workspace list`,
    lifecycle.releasePreExisting({
      repositoryId: first.repositoryId,
      workspaceIds: views.map(view => view.workspaceId),
    })
  )
})

const formatOwner = (owner: BrowserOwnerStatus['owner']): string => {
  switch (owner.kind) {
    case 'absent':
      return 'browser service: stopped; the next Chrome read starts it'
    case 'unavailable':
      return `browser service: ${owner.message}`
    case 'live':
      return `browser service: running with ${owner.activity.clients} connection(s), ${owner.activity.rendering} rendering, ${owner.activity.queued} queued, Chrome ${owner.activity.chrome ? 'live' : 'closed'}${owner.activity.draining ? ', shutting down' : ''}${owner.activity.unobserved === undefined ? '' : `; unverified Chrome shutdown: ${owner.activity.unobserved}`}`
  }
}

const formatBrowserStatus = (status: BrowserOwnerStatus): string =>
  [
    `chrome: ${status.profile.chrome ?? 'not installed in /Applications or ~/Applications'}`,
    `source profile: ${status.profile.source}/${status.profile.profileDirectory}`,
    `authenticated rendering: ${status.profile.enabled ? 'enabled' : 'disabled (dev browser enable)'}`,
    `dev copy: ${
      status.profile.copy === undefined
        ? 'absent'
        : `${status.profile.copy.complete ? 'complete' : 'incomplete'}, refreshed ${DateTime.formatIso(DateTime.makeUnsafe(status.profile.copy.refreshedAt))} from ${status.profile.copy.source}/${status.profile.copy.profileDirectory}`
    }`,
    `in use: ${status.profile.inUse ? 'yes, Chrome uses the copy or is not yet confirmed closed' : 'no'}`,
    formatOwner(status.owner),
  ].join('\n')

const BrowserSubcommand = Schema.Literals(['status', 'revoke', 'enable'])
const REVOKE_SETTLE = Duration.seconds(10)

const browserCommand = Effect.fnUntraced(function* (
  args: readonly string[],
  dataHome: string
): Effect.fn.Return<number, LauncherError> {
  const [first = 'status', ...rest] = args
  const command = Schema.decodeUnknownOption(BrowserSubcommand)(first)
  if (rest.length > 0 || Option.isNone(command)) {
    yield* write(
      `Unknown browser command: ${args.join(' ')}. Use: dev browser [status | revoke | enable].`,
      process.stderr
    )
    return 2
  }
  const { makeBrowserAdmin } = yield* fromPromise(
    'Cannot load browser admin module',
    () => import('./web-browser-owner.ts')
  )
  const owner = makeBrowserAdmin({ dataHome })
  const operations = {
    status: Effect.map(owner.status, formatBrowserStatus),
    enable: Effect.as(
      owner.enable,
      'Authenticated browser rendering is enabled for this data home.'
    ),
    revoke: Effect.map(owner.revoke(REVOKE_SETTLE), revoked => {
      switch (revoked.kind) {
        case 'removed':
          return `Authenticated browser rendering is disabled and dev's profile copy was deleted: ${revoked.path}. Your Chrome profile was not touched.`
        case 'already-absent':
          return 'Authenticated browser rendering is disabled; dev held no profile copy. Your Chrome profile was not touched.'
        case 'kept-live':
          return `Authenticated browser rendering is disabled: no further launch will use the copy. The copy at ${revoked.path} was kept because reads were still draining or Chrome's shutdown could not be verified; rerun dev browser revoke once they finish. Your Chrome profile was not touched.`
      }
    }),
  }
  const outcome = yield* Effect.exit(operations[command.value])
  if (Exit.isFailure(outcome)) {
    yield* write(errorText(Cause.squash(outcome.cause)), process.stderr)
    return 1
  }
  yield* write(outcome.value)
  return 0
})

const ORB_USAGE = 'Use: dev orb setup | dev orb delete <orb-id>.'

const printLine = (line: string): void => {
  process.stdout.write(`${line}\n`)
}

const orbCommand = Effect.fnUntraced(function* (
  args: readonly string[],
  dataHome: string,
  dependencies: LauncherDependencies
): Effect.fn.Return<number, LauncherError, RuntimeFactoryServices | Scope.Scope> {
  const [command, ...rest] = args
  const deleting = command === 'delete' && rest.length === 1
  if (!(command === 'setup' && rest.length === 0) && !deleting) {
    yield* write(
      `${args.length === 0 ? 'Missing orb command' : `Unknown orb command: ${args.join(' ')}`}. ${ORB_USAGE}`,
      process.stderr
    )
    return 2
  }
  if (!deleting && (process.stdin.isTTY !== true || process.stdout.isTTY !== true)) {
    yield* write(
      'dev orb setup asks for the password at an interactive terminal; nothing was written.',
      process.stderr
    )
    return 2
  }
  const orb = yield* fromPromise('Cannot load orb mode', () => import('./orb/command.ts'))
  return yield* (
    deleting
      ? Effect.flatMap(dependencies.workspaceLifecycle, lifecycle =>
          orb.deleteOrbById({ dataHome, orbId: rest[0] ?? '', lifecycle, print: printLine })
        )
      : orb.setupOrb({ dataHome, prompt: orb.terminalPrompt, print: printLine })
  ).pipe(
    Effect.as(0),
    Effect.catch(error =>
      Effect.as(write(error.message, process.stderr), error.status === 130 ? 130 : 1)
    )
  )
})

const launchDirectory = Effect.fnUntraced(function* (
  options: LaunchOptions,
  rootOf: (cwd: string) => Effect.Effect<string | undefined>
) {
  if (
    options.resume !== undefined ||
    options.continueSession ||
    options.diagnostics ||
    options.probeRuntime ||
    options.saveProfile !== undefined ||
    (yield* rootOf(options.cwd)) !== undefined
  )
    return options.cwd
  const dataHome = yield* (
    options.dataHome === undefined ? defaultDataHome : Effect.succeed(options.dataHome)
  ).pipe(Effect.mapError(error => toLauncherError(error, CANNOT_RESOLVE_DATA_HOME)))
  const picker = yield* fromPromise(
    'Cannot load repository picker module',
    () => import('./repository-picker.ts')
  )
  const repositories = yield* picker.findRepositories(options.cwd, join(dataHome, 'sessions'))
  const initializable =
    !options.orb &&
    process.stdin.isTTY &&
    process.stdout.isTTY &&
    options.cwd !== homedir() &&
    options.cwd !== parse(options.cwd).root
  if (repositories.length === 0 && !initializable)
    return yield* new LauncherError({
      message: `${displayPath(options.cwd)} is not a Git repository and contains none. Run dev inside a repository or pass --cwd PATH.`,
    })
  const { root } = yield* resolvePiPackage.pipe(
    Effect.mapError(error => toLauncherError(error, CANNOT_RESOLVE_PI_RELEASE))
  )
  if (repositories.length > 0)
    return yield* picker
      .chooseRepository(root, options.cwd, repositories)
      .pipe(Effect.mapError(error => toLauncherError(error, 'Cannot open the repository picker')))
  const confirmed = yield* picker
    .confirmInitialization(root, options.cwd)
    .pipe(Effect.mapError(error => toLauncherError(error, 'Cannot open the initialization prompt')))
  if (!confirmed) return undefined
  yield* initRepository(options.cwd).pipe(
    Effect.mapError(error =>
      toLauncherError(error, `Cannot open dev in ${displayPath(options.cwd)}`)
    )
  )
  return options.cwd
})

const usageError = (message: string): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stderr.write(`${message}\n`)
    process.exitCode = 2
  })

const taskUsageRefusal = (options: LaunchOptions): string | undefined => {
  if (
    options.resume !== undefined ||
    options.continueSession ||
    options.diagnostics ||
    options.probeRuntime ||
    options.saveProfile !== undefined ||
    options.orb ||
    options.workspaceArgs !== undefined ||
    options.browserArgs !== undefined ||
    options.orbArgs !== undefined
  )
    return '--task opens a new conversation in paused work; it cannot be combined with --resume, --continue, --diagnostics, --probe-runtime, --save-profile, --orb, a workspace command, a browser command or an orb command.'
  if (
    options.task?.id === undefined &&
    (process.stdin.isTTY !== true || process.stdout.isTTY !== true)
  )
    return '--task without a task ID lists paused work and needs an interactive terminal; name the task instead: dev --task <task-id> (dev workspace list shows them).'
  return undefined
}

type TaskChoice =
  | { readonly kind: 'chosen'; readonly candidate: ResumeCandidate }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'cancelled' }

const chooseTask = Effect.fnUntraced(function* (
  lifecycle: WorkspaceLifecycle,
  repositoryRoot: string,
  taskId: WorkspaceId | undefined,
  packageRoot: string
): Effect.fn.Return<TaskChoice, LauncherError> {
  const views = yield* lifecycle
    .inspect({ cwd: repositoryRoot })
    .pipe(Effect.mapError(error => toLauncherError(error, 'Checkout inspection failed')))
  const resumable = resumableWorkspaces(views)
  const candidates =
    taskId === undefined
      ? resumable
      : resumable.filter(candidate => candidate.selection.taskId === taskId)
  const [only] = candidates
  if (only === undefined)
    return {
      kind: 'refused',
      reason:
        taskId === undefined
          ? notResumableText({ repositoryRoot }, views)
          : notResumableText(
              { repositoryRoot, taskId },
              views.filter(view => view.taskId === taskId)
            ),
    }
  if (taskId !== undefined && candidates.length === 1) return { kind: 'chosen', candidate: only }
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true)
    return {
      kind: 'refused',
      reason: `Task ${taskId} retains several checkouts of ${repositoryRoot}; choosing one needs an interactive terminal.`,
    }
  const { chooseWorkspace } = yield* fromPromise(
    'Cannot load repository picker module',
    () => import('./repository-picker.ts')
  )
  const index = yield* chooseWorkspace(
    packageRoot,
    repositoryRoot,
    candidates.map(({ view }) => ({
      head: headText(view.head),
      subject: headSubject(view.head),
      path: view.path,
      lastUsed: view.lastUsedAt,
    }))
  ).pipe(Effect.mapError(error => toLauncherError(error, 'Cannot open the list of paused work')))
  const candidate = index === undefined ? undefined : candidates[index]
  return candidate === undefined ? { kind: 'cancelled' } : { kind: 'chosen', candidate }
})

const CANNOT_LOAD_SELECTED_PROFILE = 'Cannot load selected profile'

const diagnosticNodeLine = (): string => {
  let executable: string
  try {
    executable = realpathSync(process.execPath)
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

const run = Effect.fnUntraced(function* (
  argv: readonly string[],
  dependencies: LauncherDependencies
) {
  const options = yield* parseArgs(argv)
  if (options.help) return yield* printHelp(yield* manifestPaths, yield* dispatchPaths)
  const taskRefusal = options.task === undefined ? undefined : taskUsageRefusal(options)
  if (taskRefusal !== undefined) return yield* usageError(taskRefusal)
  const requestedTaskId =
    options.task?.id === undefined ? undefined : yield* exactId(options.task.id, 'Task')

  if (options.workspaceArgs !== undefined) {
    const command = yield* parseWorkspaceCommand(options.workspaceArgs)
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
    if (!isReleaseCommand(command)) {
      const result = yield* runReadOnlyWorkspaceCommand(dependencies.workspaceLifecycle, command, {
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
    process.exitCode =
      command.kind === 'release'
        ? yield* terminalRelease(dependencies, command.taskId)
        : yield* terminalPreExistingRelease(dependencies, yield* gitRoot(options.cwd))
    return
  }

  if (options.browserArgs !== undefined) {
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
    process.exitCode = yield* browserCommand(
      options.browserArgs,
      options.dataHome ?? (yield* defaultDataHome)
    )
    return
  }

  if (options.orbArgs !== undefined) {
    if (
      options.orb ||
      options.profile !== undefined ||
      options.saveProfile !== undefined ||
      options.resume !== undefined ||
      options.continueSession ||
      options.diagnostics ||
      options.probeRuntime
    ) {
      yield* write(
        'orb commands cannot be combined with --orb, --profile, --save-profile, --resume, --continue, --diagnostics, or --probe-runtime.',
        process.stderr
      )
      process.exitCode = 2
      return
    }
    process.exitCode = yield* orbCommand(
      options.orbArgs,
      options.dataHome ?? (yield* defaultDataHome),
      dependencies
    )
    return
  }

  if (options.orb && (options.diagnostics || options.probeRuntime))
    return yield* new LauncherError({
      message: '--orb cannot be combined with --diagnostics or --probe-runtime.',
    })
  const knownRoots = new Map<string, string>()
  const rootOf = (cwd: string): Effect.Effect<string | undefined> => {
    const known = knownRoots.get(cwd)
    return known === undefined
      ? Effect.tap(gitRoot(cwd), root =>
          Effect.sync(() => {
            if (root !== undefined) knownRoots.set(cwd, root)
          })
        )
      : Effect.succeed(known)
  }
  const launchCwd = yield* launchDirectory(options, rootOf)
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
    yield* catalog
      .load(options.saveProfile)
      .pipe(Effect.mapError(error => toLauncherError(error, 'Cannot validate profile preference')))
    const path = yield* saveSelection({
      cwd: launchCwd,
      dataHome,
      profile: options.saveProfile,
    }).pipe(Effect.mapError(error => toLauncherError(error, 'Cannot save profile preference')))
    yield* Effect.sync(() => {
      process.stdout.write(`saved profile ${options.saveProfile} at ${path}\n`)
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
  const {
    selection,
    pi: { api, packageInfo },
    sessionsPath,
    webModules,
  } = yield* Effect.all(
    {
      lifecycle: options.diagnostics ? Effect.void : Effect.asVoid(prepareLifecycle),
      selection: resolveSelection({
        cwd: launchCwd,
        dataHome,
        defaultProfile: catalog.defaultProfile,
        explicit: options.profile,
      }).pipe(Effect.mapError(error => toLauncherError(error, CANNOT_RESOLVE_PROFILE_SELECTION))),
      pi: loadPi.pipe(Effect.tap(() => Effect.sync(() => flushCompileCache()))),
      sessionsPath: sessionDir(dataHome).pipe(
        Effect.mapError(error => toLauncherError(error, CANNOT_PREPARE_SESSION_DIRECTORY))
      ),
      webModules: options.diagnostics
        ? Effect.undefined
        : Effect.all(
            {
              owner: fromPromise(
                'Cannot load browser module',
                () => import('./web-browser-owner.ts')
              ),
              reader: fromPromise('Cannot load web reader module', () => import('./web-reader.ts')),
              compaction: fromPromise(
                'Cannot load background compaction module',
                () => import('./background-compaction.ts')
              ),
            },
            { concurrency: 'unbounded' }
          ),
    },
    { concurrency: 'unbounded' }
  )
  const guard = createSessionGuard(lease)
  let pausedWork: ResumeCandidate | undefined
  if (options.task !== undefined) {
    const choice = yield* chooseTask(
      yield* prepareLifecycle,
      (yield* rootOf(launchCwd)) ?? launchCwd,
      requestedTaskId,
      packageInfo.root
    )
    if (choice.kind === 'cancelled') return
    if (choice.kind === 'refused') {
      yield* Effect.sync(() => {
        process.stderr.write(`${choice.reason}\n`)
        process.exitCode = 1
      })
      return
    }
    pausedWork = choice.candidate
  }
  const resumedPath =
    options.resume ??
    (options.continueSession
      ? yield* findRecentSession(packageInfo.root, launchCwd, sessionsPath)
      : undefined)
  const openSessions = Effect.gen(function* () {
    if (resumedPath !== undefined && !options.diagnostics)
      yield* lease.protect({ path: resumedPath })
    const opened = yield* fromSync('Cannot create Pi session manager', () =>
      resumedPath === undefined
        ? api.SessionManager.create(pausedWork?.view.path ?? launchCwd, sessionsPath)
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
    const diagnosticProfile = yield* catalog
      .load(recorded ?? selection.profile)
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
        dispatch: readDispatch.pipe(
          Effect.mapError(error => toLauncherError(error, 'Cannot read dispatch configuration'))
        ),
      },
      { concurrency: 'unbounded' }
    )
    yield* Effect.sync(() => {
      process.stdout.write(
        `cwd: ${launchCwd}\n${diagnosticNodeLine()}\npi: ${packageInfo.version} (${packageInfo.root})\ndata home: ${dataHome}\ndispatch: ${dispatch.path}\nselection: ${recorded ?? selection.profile} (${recorded === undefined ? selection.source : 'conversation metadata'})\n`
      )
      process.stdout.write(
        `SOUL.md: ${diagnosticResources.soulPath}\nresource paths:\n${resourceSummary(diagnosticResources)}\n`
      )
    })
    return
  }
  const workspaceLifecycle = yield* prepareLifecycle
  const sessionFile = sessions.getSessionFile()
  if (!sessionFile)
    return yield* new LauncherError({
      message: 'A conversation that uses a checkout needs a saved session file',
    })
  const sessionId = sessions.getSessionId()
  const readerScope = yield* Effect.acquireRelease(Scope.make(), scope =>
    Scope.close(scope, Exit.void)
  )
  if (webModules === undefined)
    return yield* new LauncherError({ message: 'Web modules were not loaded for session startup' })
  const { makeOwnerBootstrap, makeSessionRenderer } = webModules.owner
  const { makeWebReader } = webModules.reader
  const { fenceRuntimeDisposal } = webModules.compaction
  const canPrefetchLaunchResources = pausedWork === undefined && resumedPath === undefined
  const { attachment, webReader, prefetchedLaunch, prefetchedModelRuntime } = yield* Effect.all(
    {
      attachment: workspaceLifecycle
        .attach({
          conversation: { sessionId, sessionFile, dataHome },
          cwd: sessions.getCwd(),
          ...(pausedWork === undefined ? {} : { selection: pausedWork.selection }),
        })
        .pipe(
          Effect.mapError(
            error =>
              new LauncherError({
                message: `Cannot attach this conversation to a checkout: ${error.message}\n${keptConversationGuidance(sessionFile)}`,
                cause: error,
              })
          )
        ),
      webReader: Scope.provide(readerScope)(
        Effect.flatMap(
          makeSessionRenderer({
            dataHome,
            ensureOwner: makeOwnerBootstrap({
              dataHome,
              onFailure: message => {
                process.stderr.write(`The shared dev browser could not start: ${message}\n`)
              },
            }).ensure,
          }),
          renderer => makeWebReader({ renderer })
        )
      ),
      prefetchedModelRuntime: Effect.exit(
        fromPromise('Cannot create Pi model runtime', () =>
          api.ModelRuntime.create({ authPath: globalPiAuthPath() })
        )
      ),
      prefetchedLaunch: canPrefetchLaunchResources
        ? Effect.exit(
            Effect.gen(function* () {
              const prefetchedProfile = yield* catalog
                .load(selection.profile)
                .pipe(
                  Effect.mapError(error => toLauncherError(error, CANNOT_LOAD_SELECTED_PROFILE))
                )
              const prefetchedRoot = yield* rootOf(launchCwd)
              const prefetchedResources = yield* composeResources({
                cwd: launchCwd,
                gitRoot: prefetchedRoot,
                profile: prefetchedProfile,
              }).pipe(
                Effect.mapError(error => toLauncherError(error, CANNOT_COMPOSE_PROFILE_RESOURCES))
              )
              return { profile: prefetchedProfile, resources: prefetchedResources }
            })
          )
        : Effect.undefined,
    },
    { concurrency: 'unbounded' }
  )
  const effectiveCwd = attachment.binding.cwd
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
  const programStatus = makeLeadProgramStatus()
  const workspaceHost = yield* makeWorkspaceHost({
    lifecycle: workspaceLifecycle,
    attachment,
    dataHome,
    openSessionManager: (file, cwdOverride) =>
      api.SessionManager.open(file, sessionsPath, cwdOverride),
    orbMode: options.orb,
    onParkingChange: programStatus.changed,
  })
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
    const effectiveRoot = yield* rootOf(effectiveCwd)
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
  const orbModules = options.orb
    ? yield* Effect.all(
        {
          session: fromPromise('Cannot load orb mode', () => import('./orb/session.ts')),
          display: fromPromise('Cannot load the quit display', () => import('./quit-display.ts')),
        },
        { concurrency: 'unbounded' }
      )
    : undefined
  const startupTerminal =
    orbModules === undefined
      ? undefined
      : yield* loadStartupTerminalModule(packageInfo.root, process.stdin, process.stdout)
  let orbSession: OrbSession | undefined
  const secondInterrupt = Deferred.makeUnsafe<void>()
  let stopWork: (() => Promise<void>) | undefined
  const orbRuntime: OrbRuntime | undefined =
    orbModules === undefined
      ? undefined
      : {
          open: input =>
            orbSession === undefined
              ? cancelOnSignal(
                  orbModules.session.openOrbSession(
                    {
                      pi: api,
                      dataHome,
                      print: line => {
                        process.stdout.write(`${line}\n`)
                      },
                      secondInterrupt: Deferred.await(secondInterrupt),
                      terminal: {
                        style: orbModules.display.terminalStyle(process.stdout, process.env),
                        out: process.stdout,
                        columns: process.stdout.columns,
                        module: startupTerminal,
                      },
                      ...(process.stdin.isTTY && process.stdout.isTTY
                        ? {
                            confirm: (prompt: string) =>
                              Effect.map(askConfirmation(prompt), answer => answer === 'confirmed'),
                          }
                        : {}),
                    },
                    input
                  ),
                  secondInterrupt
                ).pipe(
                  Effect.mapError(error => toLauncherError(error, 'Cannot start the orb')),
                  Effect.tap(opened =>
                    Effect.sync(() => {
                      orbSession = opened
                    })
                  )
                )
              : Effect.fail(
                  new LauncherError({ message: 'Orb mode keeps one conversation per launch' })
                ),
          bindWork: close => {
            stopWork = close
          },
        }
  const terminalModule = makeTerminalModuleSource()
  const createRuntimeFactory = yield* makeRuntimeFactory(
    {
      api,
      packageRoot: packageInfo.root,
      piRelease: packageInfo.release,
      dataHome,
      profile,
      guard,
      workspaceHost,
      lifecycle: workspaceLifecycle,
      webReader,
      terminalModule,
      programStatus,
      ...(orbRuntime === undefined ? {} : { orb: orbRuntime }),
    },
    {
      cwd: effectiveCwd,
      resources,
      ...(Exit.isSuccess(prefetchedModelRuntime)
        ? { modelRuntime: prefetchedModelRuntime.value }
        : {}),
    }
  )
  const returnCwd = process.cwd()
  const outerScope = yield* Effect.scope
  const ending = makeSessionEnd()
  const exitOnSignal = (code: SignalCode): Effect.Effect<never> =>
    reported(lease.release.pipe(Effect.orDie)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          process.exitCode = code
          return process.exit(code)
        })
      )
    )

  const sessionProgram = Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.succeed(workspaceHost), host =>
        host.close.pipe(Effect.orDie)
      )
      const { runtime } = yield* Effect.acquireRelease(
        fromPromise('Cannot create Pi runtime', () =>
          api.createAgentSessionRuntime(createRuntimeFactory, {
            cwd: effectiveCwd,
            agentDir: globalPiAgentDir(),
            sessionManager: sessions,
          })
        ).pipe(
          Effect.onError(() => {
            const opened = orbSession
            if (opened === undefined) return Effect.void
            latchSignal(secondInterrupt)
            return opened.close({
              proceed: () => true,
              interrupted: Deferred.await(secondInterrupt),
            })
          }),
          Effect.map(created => {
            fenceRuntimeDisposal(created)
            const dispose = ending.parkPiDispose(created)
            workspaceHost.bindRuntime(created)
            guard.bind(created)
            return { runtime: created, dispose }
          })
        ),
        ({ dispose }) => fromPromise('Cannot dispose Pi runtime', dispose).pipe(Effect.orDie)
      )
      yield* fromSync('Pi startup diagnostics failed', () =>
        validateDiagnostics(runtime.services, profile, resources, options.probeRuntime)
      )

      if (options.probeRuntime) {
        yield* Effect.sync(() => {
          process.stdout.write('runtime probe: ok\n')
        })
        return
      }
      requestCleanup(dataHome, 'startup', dependencies.coordination)
      yield* Scope.provide(outerScope)(ending.watchSignals)
      const tui = terminalModule.current()
      yield* runInteractive(
        api,
        runtime,
        ending,
        tui === undefined ? undefined : programStatus.attach(new tui.ProcessTerminal())
      )
      const closing = orbSession
      const step = closing === undefined ? undefined : ending.beginQuitStep(ORB_INTERRUPT_NOTICE)
      if (closing !== undefined && step !== undefined && orbModules !== undefined) {
        const stop = stopWork
        if (stop !== undefined)
          yield* Effect.ignore(fromPromise('Cannot stop background work', stop))
        const quit = orbQuit(
          {
            proceed: step.proceed,
            interrupted: step.interrupted,
            terminal: {
              style: orbModules.display.terminalStyle(process.stdout, process.env),
              out: process.stdout,
              columns: process.stdout.columns,
              hold: step.hold,
              module: terminalModule.current(),
            },
          },
          process
        )
        yield* Effect.uninterruptible(closing.close(quit)).pipe(
          Effect.ensuring(Effect.sync(step.end))
        )
      }
    })
  )
  return yield* Effect.gen(function* () {
    yield* Effect.ensuring(sessionProgram, Scope.close(readerScope, Exit.void))
    const ended = ending.current()
    if (ended.phase === 'signalled') return yield* exitOnSignal(ended.code)
    if (ended.phase !== 'quitting') return false
    yield* lease.release
    const { binding } = workspaceHost.attachment
    const { delegatedCwds } = workspaceHost
    yield* Effect.sync(() => {
      try {
        process.chdir(returnCwd)
      } catch {}
    })
    yield* Effect.uninterruptible(
      Effect.suspend(() => {
        const interruption = ending.beginSweep(SWEEP_INTERRUPT_NOTICE)
        return interruption === undefined
          ? Effect.interrupt
          : sweepAtQuit(workspaceLifecycle, {
              anchorWorkspaceId: binding.workspaceId,
              delegatedCwds,
              occupiedPaths: [returnCwd, process.cwd(), binding.conversation.sessionFile],
              detached: workspaceHost.isDetached(),
              proceed: interruption.proceed,
              terminal: { hold: interruption.hold, module: terminalModule.current() },
            })
      })
    )
    requestCleanup(dataHome, 'graceful-exit', dependencies.coordination)
    return true
  }).pipe(
    Effect.onExit(exit => {
      if (Exit.isSuccess(exit)) return Effect.void
      const ended = ending.current()
      switch (ended.phase) {
        case 'running':
        case 'sweeping':
          return Effect.void
        case 'signalled':
          return (
            Cause.hasInterruptsOnly(exit.cause)
              ? Effect.void
              : write(errorText(Cause.squash(exit.cause)), process.stderr)
          ).pipe(Effect.andThen(exitOnSignal(ended.code)))
        case 'quitting':
          return write(quitFailureNotice(workspaceHost.isDetached(), exit.cause))
      }
    })
  )
}, Effect.scoped)

const LauncherServices = Layer.mergeAll(RepositoryRoot.layer, PublicationDestinations.layer).pipe(
  Layer.provideMerge(NodeServices.layer)
)

export const launch = (
  argv: readonly string[],
  dependencies: LauncherDependencies = { workspaceLifecycle: makeWorkspaceLifecycle() }
) =>
  run(argv, dependencies).pipe(
    Effect.catch(error =>
      Effect.sync(() => {
        process.stderr.write(`${error.message}\n`)
        process.exitCode = error._tag === 'WorkspaceCommandError' ? error.exitCode : 1
        return false
      })
    ),

    Effect.tap(quit =>
      quit === true ? Effect.sync(() => process.exit(process.exitCode ?? 0)) : Effect.void
    ),
    Effect.asVoid,
    Effect.provide(LauncherServices)
  )

export const main = () =>
  NodeRuntime.runMain(launch(process.argv.slice(2)), { disableErrorReporting: true })
