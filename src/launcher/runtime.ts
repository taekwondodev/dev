import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import { AsyncLocalStorage } from 'node:async_hooks'
import { realpathSync } from 'node:fs'
import { flushCompileCache } from 'node:module'
import { homedir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import type * as Readline from 'node:readline'
import { requestCleanup } from './cleanup-launch.ts'
import { helpText, type PersonalPaths } from './cli.ts'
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
import type {
  AgentSessionServices,
  Extension as PiExtension,
  ExtensionAPI,
  ExtensionRuntime as PiExtensionRuntime,
  ExtensionUIContext,
  InlineExtension,
  LoadExtensionsResult,
  ProjectTrustContext,
} from '@earendil-works/pi-coding-agent'
import {
  CANNOT_PREPARE_SESSION_DIRECTORY,
  CANNOT_RESOLVE_DATA_HOME,
  CANNOT_RESOLVE_PROFILE_SELECTION,
  defaultDataHome,
  globalPiAgentDir,
  globalPiAuthPath,
  gitRoot,
  initRepository,
  inspectGitRoot,
  RepositoryRoot,
  resolveSelection,
  saveSelection,
  sessionDir,
  type GitRootIdentity,
} from './preferences.ts'
import {
  composeResources,
  loadCatalog,
  manifestPaths,
  prioritizeSkills,
  resourceSummary,
  type ComposedResources,
  type Profile,
  CANNOT_COMPOSE_PROFILE_RESOURCES,
} from './profiles.ts'
import { errorText } from '../core/error-text.ts'
import {
  CANNOT_RESOLVE_PI_RELEASE,
  findRecentSession,
  importPiModule,
  loadPi,
  resolvePiPackage,
  type PiApi,
} from '../core/pi-runtime.ts'
import { displayPath } from '../core/display-text.ts'
import type * as LauncherSessionModules from './session-modules.ts'
import type { BrowserOwnerStatus, WebReader } from '../web/index.ts'
import { acquireRuntime, type CoordinationOptions } from '../core/runtime-coordination.ts'
import { createSessionGuard } from './session-guard.ts'
import { makeWorkspaceLifecycle } from '../workspace/lifecycle.ts'
import type {
  SweepReceipt,
  WorkspaceError,
  WorkspaceHost,
  WorkspaceId,
  WorkspaceLifecycle,
  WorkspaceReleaseResult,
} from '../workspace/index.ts'
import type * as WorkspaceCommand from '../workspace/command.ts'
import type { ResumeCandidate } from '../workspace/command.ts'
import type * as QuitDisplay from './quit-display.ts'
import type { TaskReleasePlan, TerminalStyle } from './quit-display.ts'
import type { QuitTerminal } from './quit-animation.ts'
import { makeSessionEnd, type SessionEnd, type SignalCode } from './session-end.ts'
import { makeLeadProgramStatus, type LeadProgramStatus } from '../core/program-status.ts'
import {
  loadStartupTerminalModule,
  makeTerminalModuleSource,
  type TerminalModule,
  type TerminalModuleSource,
} from '../core/terminal-module.ts'
import {
  formatUpdateNoticeText,
  inspectUpdateCheck,
  refreshUpdateCheck,
  renderUpdateNoticeLines,
  type PendingUpdate,
} from './update-check.ts'
import type { BranchState, QuitGraphics, Scene, TerminalHold } from './quit-scene.ts'
import type * as PiProjectTrust from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/project-trust.js'
import type { OrbOpenInput, OrbQuit, OrbSession } from '../orb/index.ts'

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

const SUBCOMMANDS: ReadonlySet<string> = new Set(['workspace', 'browser', 'orb', 'update'])

const parseArgs = (argv: readonly string[]): Effect.Effect<LaunchOptions, LauncherError> =>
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
        orb: boolean
        workspaceArgs?: readonly string[]
        browserArgs?: readonly string[]
        orbArgs?: readonly string[]
        task?: { readonly id?: string }
      } = {
        continueSession: false,
        diagnostics: false,
        probeRuntime: false,
        help: false,
        orb: false,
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
  readonly packageVersion?: string
  readonly dataHome: string
  readonly profile: Profile
  readonly guard: SessionGuard
  readonly workspaceHost: WorkspaceHost
  readonly lifecycle: WorkspaceLifecycle
  readonly webReader: WebReader
  readonly terminalModule: TerminalModuleSource
  readonly programStatus: LeadProgramStatus
  readonly onUpdateUi?: (ui: ExtensionUIContext) => void
  readonly modelRuntime?: Effect.Effect<ModelRuntime, LauncherError>
  readonly model?: SessionModel
  readonly extensions?: (dev: readonly NamedExtension[], cwd: string) => readonly InlineExtension[]
  readonly orb?: OrbRuntime
}

export interface OrbRuntime {
  open(input: OrbOpenInput): Effect.Effect<OrbSession, LauncherError, RuntimeFactoryServices>
  bindWork(close: () => Promise<void>): void
}

const OMITTED_CHILD_EVENTS = new Set(['input', 'user_bash', 'resources_discover'])

interface GuardedGlobalSymbol {
  readonly enumerable: boolean
  readonly prototype?: object
  value: unknown
  readonly get: () => unknown
  readonly set: (next: unknown) => void
}

const childShutdownScope = new AsyncLocalStorage<boolean>()
const guardedGlobalSymbols = new Map<symbol, GuardedGlobalSymbol>()
let activeChildShutdowns = 0

const globalFallbackPrototype = (): object | undefined => {
  const proto: unknown = Object.getPrototypeOf(globalThis)
  return proto !== null &&
    typeof proto === 'object' &&
    proto !== Object.prototype &&
    Object.isExtensible(proto)
    ? proto
    : undefined
}

const installGlobalSymbolAccessor = (symbol: symbol, entry: GuardedGlobalSymbol): void => {
  Object.defineProperty(globalThis, symbol, {
    configurable: true,
    enumerable: entry.enumerable,
    get: entry.get,
    set: entry.set,
  })
}

const acquireGlobalSymbolGuard = (): void => {
  activeChildShutdowns += 1
  const fallbackProto = globalFallbackPrototype()
  for (const symbol of Object.getOwnPropertySymbols(globalThis)) {
    if (guardedGlobalSymbols.has(symbol)) continue
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, symbol)
    if (
      descriptor === undefined ||
      !descriptor.configurable ||
      !descriptor.writable ||
      !('value' in descriptor)
    )
      continue
    const prototype =
      fallbackProto !== undefined && !Object.hasOwn(fallbackProto, symbol)
        ? fallbackProto
        : undefined
    const entry: GuardedGlobalSymbol = {
      enumerable: descriptor.enumerable === true,
      ...(prototype === undefined ? {} : { prototype }),
      value: descriptor.value,
      get: () => entry.value,
      set: next => {
        if (childShutdownScope.getStore() === true) return
        entry.value = next
      },
    }
    guardedGlobalSymbols.set(symbol, entry)
    installGlobalSymbolAccessor(symbol, entry)
    if (prototype !== undefined)
      Object.defineProperty(prototype, symbol, {
        configurable: true,
        enumerable: false,
        get: entry.get,
        set: entry.set,
      })
  }
}

const restoreDeletedGlobalSymbols = (): void => {
  for (const [symbol, entry] of guardedGlobalSymbols) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, symbol)
    if (descriptor === undefined) {
      installGlobalSymbolAccessor(symbol, entry)
      continue
    }
    if (!descriptor.configurable) continue
    if (descriptor.get !== entry.get || descriptor.set !== entry.set)
      installGlobalSymbolAccessor(symbol, entry)
  }
}

const releaseGlobalSymbolGuard = (): void => {
  activeChildShutdowns -= 1
  if (activeChildShutdowns > 0) {
    restoreDeletedGlobalSymbols()
    return
  }
  const entries = [...guardedGlobalSymbols]
  guardedGlobalSymbols.clear()
  for (const [symbol, entry] of entries) {
    if (entry.prototype !== undefined) {
      const protoDescriptor = Object.getOwnPropertyDescriptor(entry.prototype, symbol)
      if (
        protoDescriptor !== undefined &&
        protoDescriptor.configurable &&
        protoDescriptor.get === entry.get &&
        protoDescriptor.set === entry.set
      )
        Reflect.deleteProperty(entry.prototype, symbol)
    }
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, symbol)
    if (descriptor !== undefined && !descriptor.configurable) continue
    Object.defineProperty(globalThis, symbol, {
      configurable: true,
      enumerable: entry.enumerable,
      writable: true,
      value: entry.value,
    })
  }
}

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === 'object' || typeof value === 'function') &&
  value !== null &&
  'then' in value &&
  typeof value.then === 'function'

const runGuardedChildShutdown = (run: () => Promise<unknown>): Promise<unknown> => {
  acquireGlobalSymbolGuard()
  try {
    const result: unknown = childShutdownScope.run(true, run)
    if (!isPromiseLike(result)) {
      releaseGlobalSymbolGuard()
      return Promise.resolve(result)
    }
    restoreDeletedGlobalSymbols()
    return Promise.resolve(result).finally(releaseGlobalSymbolGuard)
  } catch (cause) {
    releaseGlobalSymbolGuard()
    throw cause
  }
}

const guardRuntimeProperty = <K extends keyof PiExtensionRuntime>(
  runtime: PiExtensionRuntime,
  key: K,
  onChild: (child: PiExtensionRuntime) => PiExtensionRuntime[K],
  scope: AsyncLocalStorage<PiExtensionRuntime>
): void => {
  let current = runtime[key]
  Object.defineProperty(runtime, key, {
    configurable: true,
    enumerable: true,
    get: () => {
      const child = scope.getStore()
      return child === undefined ? current : onChild(child)
    },
    set: (next: PiExtensionRuntime[K]) => {
      current = next
    },
  })
}

const guardLeadRuntime = (
  runtime: PiExtensionRuntime,
  scope: AsyncLocalStorage<PiExtensionRuntime>
): void => {
  guardRuntimeProperty(runtime, 'assertActive', child => () => child.assertActive(), scope)
  guardRuntimeProperty(runtime, 'getActiveTools', child => () => child.getActiveTools(), scope)
  guardRuntimeProperty(runtime, 'getAllTools', child => () => child.getAllTools(), scope)
  guardRuntimeProperty(runtime, 'getSettings', child => () => child.getSettings(), scope)
  guardRuntimeProperty(runtime, 'getThinkingLevel', child => () => child.getThinkingLevel(), scope)
  guardRuntimeProperty(runtime, 'getSessionName', child => () => child.getSessionName(), scope)
  guardRuntimeProperty(runtime, 'getCommands', child => () => child.getCommands(), scope)
  guardRuntimeProperty(runtime, 'setActiveTools', () => () => undefined, scope)
  guardRuntimeProperty(runtime, 'sendMessage', () => () => undefined, scope)
  guardRuntimeProperty(runtime, 'sendUserMessage', () => () => undefined, scope)
  guardRuntimeProperty(runtime, 'appendEntry', () => () => undefined, scope)
  guardRuntimeProperty(runtime, 'appendUsage', () => () => undefined, scope)
  guardRuntimeProperty(runtime, 'setSessionName', () => () => undefined, scope)
  guardRuntimeProperty(runtime, 'setLabel', () => () => undefined, scope)
  guardRuntimeProperty(runtime, 'setModel', () => () => Promise.resolve(false), scope)
  guardRuntimeProperty(runtime, 'setThinkingLevel', () => () => undefined, scope)
  guardRuntimeProperty(runtime, 'refreshTools', () => () => undefined, scope)
  guardRuntimeProperty(runtime, 'registerProvider', () => () => undefined, scope)
  guardRuntimeProperty(runtime, 'unregisterProvider', () => () => undefined, scope)
  guardRuntimeProperty(runtime, 'registerNativeProvider', () => () => undefined, scope)
  guardRuntimeProperty(runtime, 'registerVirtualModel', () => () => undefined, scope)
  guardRuntimeProperty(runtime, 'unregisterVirtualModel', () => () => undefined, scope)
}

const isUserProviderExtension = (extension: PiExtension, paths: ReadonlySet<string>): boolean =>
  extension.sourceInfo.source !== 'sdk' &&
  extension.sourceInfo.scope === 'user' &&
  (paths.has(extension.resolvedPath) || paths.has(extension.path))

export interface ProviderExtensionForwarder {
  readonly record: (loaded: LoadExtensionsResult) => LoadExtensionsResult
  readonly forChild: (
    extensions: readonly PiExtension[],
    childRuntime: PiExtensionRuntime
  ) => readonly PiExtension[]
}

export const createProviderExtensionForwarder = (): ProviderExtensionForwarder => {
  const activePaths = new Set<string>()
  const childScope = new AsyncLocalStorage<PiExtensionRuntime>()
  const guardedRuntimes = new WeakSet<PiExtensionRuntime>()

  const record = (loaded: LoadExtensionsResult): LoadExtensionsResult => {
    const registered = new Set<string>()
    for (const registration of loaded.runtime.pendingProviderRegistrations)
      registered.add(registration.extensionPath)
    for (const registration of loaded.runtime.pendingNativeProviderRegistrations)
      registered.add(registration.extensionPath)
    for (const registration of loaded.runtime.pendingVirtualModelRegistrations)
      registered.add(registration.extensionPath)
    activePaths.clear()
    for (const extension of loaded.extensions) {
      if (!registered.has(extension.resolvedPath) && !registered.has(extension.path)) continue
      activePaths.add(extension.resolvedPath)
      activePaths.add(extension.path)
    }
    if (!guardedRuntimes.has(loaded.runtime)) {
      guardedRuntimes.add(loaded.runtime)
      guardLeadRuntime(loaded.runtime, childScope)
    }
    return loaded
  }

  const wrapForChild = (extension: PiExtension, childRuntime: PiExtensionRuntime): PiExtension => {
    const handlers: PiExtension['handlers'] = new Map()
    for (const [event, listeners] of extension.handlers) {
      if (OMITTED_CHILD_EVENTS.has(event)) continue
      handlers.set(
        event,
        listeners.map(
          listener =>
            (...args: unknown[]) =>
              childScope.run(childRuntime, () =>
                event === 'session_shutdown'
                  ? runGuardedChildShutdown(() => listener(...args))
                  : listener(...args)
              )
        )
      )
    }
    return {
      path: extension.path,
      resolvedPath: extension.resolvedPath,
      sourceInfo: extension.sourceInfo,
      handlers,
      tools: new Map(),
      commands: new Map(),
      shortcuts: new Map(),
      flags: new Map(),
      messageRenderers: new Map(),
      entryRenderers: new Map(),
      toolRenderers: [],
    }
  }

  return {
    record,
    forChild: (extensions, childRuntime) => {
      const selected: PiExtension[] = []
      for (const extension of extensions) {
        if (!isUserProviderExtension(extension, activePaths)) continue
        selected.push(wrapForChild(extension, childRuntime))
      }
      return selected
    },
  }
}

type RuntimeFactoryServices = FileSystem.FileSystem

export interface LaunchResources {
  readonly cwd: string
  readonly resources: ComposedResources
  readonly modelRuntime?: ModelRuntime
  readonly sessionModules?: typeof LauncherSessionModules
}

const hasProjectTrustHandlers = (extensionsResult: LoadExtensionsResult): boolean =>
  extensionsResult.extensions.some(
    extension => (extension.handlers.get('project_trust')?.length ?? 0) > 0
  )

const fallbackNoUiTrustContext = (cwd: string): ProjectTrustContext => ({
  cwd,
  mode: 'tui',
  hasUI: false,
  ui: {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: () => undefined,
  },
})

const makeLazyWebReader = Effect.fnUntraced(function* (
  dataHome: string,
  readerScope: Scope.Scope
): Effect.fn.Return<WebReader> {
  let used = false
  let browserUsed = false
  const browserRenderer = yield* Effect.cached(
    Effect.gen(function* () {
      const { makeOwnerBootstrap, makeSessionRenderer } = yield* Effect.promise(
        () => import('../web/browser-client.ts')
      )
      return yield* Scope.provide(readerScope)(
        makeSessionRenderer({
          dataHome,
          ensureOwner: makeOwnerBootstrap({
            dataHome,
            onFailure: message => {
              process.stderr.write(`The shared dev browser could not start: ${message}\n`)
            },
          }).ensure,
        })
      )
    })
  )
  const reader = yield* Effect.cached(
    Effect.gen(function* () {
      const { makeWebReader } = yield* Effect.promise(() => import('../web/reader.ts'))
      return yield* Scope.provide(readerScope)(
        makeWebReader({
          renderer: {
            render: (url, maxHtmlChars) =>
              Effect.suspend(() => {
                browserUsed = true
                return Effect.flatMap(browserRenderer, active => active.render(url, maxHtmlChars))
              }),
            endSession: Effect.suspend(() =>
              browserUsed
                ? Effect.flatMap(browserRenderer, active => active.endSession)
                : Effect.void
            ),
          },
        })
      )
    })
  )
  return {
    read: (input, signal) =>
      Effect.suspend(() => {
        used = true
        return Effect.flatMap(reader, active => active.read(input, signal))
      }),
    endSession: reason =>
      Effect.suspend(() =>
        used ? Effect.flatMap(reader, active => active.endSession(reason)) : Effect.void
      ),
  }
})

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
  const trustStore = new api.ProjectTrustStore(runtimeOptions.agentDir)
  const projectTrustContext =
    runtimeOptions.projectTrustContext?.cwd === cwd
      ? runtimeOptions.projectTrustContext
      : fallbackNoUiTrustContext(cwd)
  const { modelRuntime, sessionModules } = yield* Effect.all(
    {
      modelRuntime:
        parts.modelRuntime ??
        (launched?.modelRuntime === undefined
          ? fromPromise('Cannot create Pi model runtime', () =>
              api.ModelRuntime.create({ authPath: globalPiAuthPath() })
            )
          : Effect.succeed(launched.modelRuntime)),
      sessionModules:
        launched?.sessionModules === undefined
          ? fromPromise('Cannot load session runtime modules', () => import('./session-modules.ts'))
          : Effect.succeed(launched.sessionModules),
    },
    { concurrency: 'unbounded' }
  )
  const { compaction, codemodeOutputLimit } = yield* Effect.all(
    {
      compaction: sessionModules
        .createBackgroundCompaction(api, packageRoot)
        .pipe(
          Effect.mapError(error => toLauncherError(error, 'Cannot load background compaction'))
        ),
      codemodeOutputLimit: sessionModules
        .loadCodemodeOutputLimit(packageRoot)
        .pipe(
          Effect.mapError(error => toLauncherError(error, 'Cannot load the codemode output limit'))
        ),
    },
    { concurrency: 'unbounded' }
  )
  const providerForwarder = createProviderExtensionForwarder()
  let sessionServices: AgentSessionServices | undefined
  const work = yield* fromSync('Cannot create background-work extension', () =>
    sessionModules.createWorkExtension({
      dataHome,
      profile: profile.name,
      host: {
        pi: {
          api,
          packageInfo: { root: packageRoot, version: parts.packageVersion ?? api.VERSION },
        },
        modelRuntime,
        profile,
        codemode: {
          showingOutputLimit: sessionModules.showingOutputLimit,
          codemodeOutputLimit,
        },
        providerExtensions: childRuntime =>
          sessionServices === undefined
            ? []
            : providerForwarder.forChild(
                sessionServices.resourceLoader.getExtensions().extensions,
                childRuntime
              ),
      },
      workspace: { lifecycle, attachment, requestHandoff: workspaceHost.requestHandoff },
      isWorkspaceParked: workspaceHost.isParked,
      workspaceBlockedAccess: workspaceHost.blockedAccess,
      onReactivationChange: parts.programStatus.changed,
      ...(orb === undefined ? {} : { remote: orb.workRemote }),
    })
  )
  parts.orb?.bindWork(() => work.close('quit'))
  const extensions: readonly NamedExtension[] = [
    { name: sessionModules.BACKGROUND_COMPACTION_EXTENSION, factory: compaction.factory },
    { name: 'dev:session-guard', factory: guard.factory },
    { name: sessionModules.WORK_EXTENSION, factory: work.factory },
    { name: sessionModules.WORKSPACE_HOST_EXTENSION, factory: workspaceHost.extensionFactory },
    ...(orb === undefined
      ? [
          {
            name: sessionModules.WEB_EXTENSION,
            factory: sessionModules.createWebExtension(webReader).factory,
          },
        ]
      : []),
    {
      name: sessionModules.CODEMODE_EXTENSION,
      factory: sessionModules.showingOutputLimit(api.createCodemodeExtension({ mode: 'on' })),
    },
    { name: 'dev:codemode-output-limit', factory: codemodeOutputLimit },
    ...(orb === undefined
      ? []
      : [{ name: sessionModules.ORB_EXTENSION, factory: orb.extensionFactory }]),
    { name: 'dev:terminal-module', factory: parts.terminalModule.askingExtension },
    ...(parts.onUpdateUi === undefined
      ? []
      : [
          {
            name: 'dev:update-notice',
            factory: (pi: ExtensionAPI) => {
              pi.on('session_start', (_event, ctx) => {
                if (ctx.mode === 'tui') parts.onUpdateUi?.(ctx.ui)
              })
            },
          },
        ]),
  ]
  const services = yield* fromPromise('Cannot create Pi session services', () =>
    api.createAgentSessionServices({
      cwd,
      agentDir: runtimeOptions.agentDir,
      settingsManager,
      modelRuntime,
      resourceLoaderOptions: {
        additionalExtensionPaths: [parts.terminalModule.answeringExtensionPath],
        appendSystemPrompt: [profile.guidance],
        extensionsOverride: providerForwarder.record,
        skillsOverride: base =>
          prioritizeSkills(
            {
              loadSkills: api.loadSkills,
              cwd,
              agentDir: runtimeOptions.agentDir,
              skillPaths: resources.prioritySkillPaths,
            },
            base
          ),
        extensionFactories: [...(parts.extensions?.(extensions, cwd) ?? extensions)],
      },
      resourceLoaderReloadOptions: {
        resolveProjectTrust: async ({ extensionsResult }) => {
          if (!api.hasTrustRequiringProjectResources(cwd)) return trustStore.get(cwd) ?? true
          const defaultProjectTrust = settingsManager.getDefaultProjectTrust()
          if (!hasProjectTrustHandlers(extensionsResult)) {
            const decision = trustStore.get(cwd)
            if (decision !== null) return decision
            if (defaultProjectTrust === 'always') return true
            if (defaultProjectTrust === 'never' || !projectTrustContext.hasUI) return false
          }
          const trustResolver = await importPiModule<typeof PiProjectTrust>(
            resolve(packageRoot, 'dist/core/project-trust.js')
          )
          return trustResolver.resolveProjectTrusted({
            cwd,
            trustStore,
            defaultProjectTrust,
            extensionsResult,
            projectTrustContext,
          })
        },
      },
    })
  )
  sessionServices = services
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

interface NoticeComponent {
  render(width: number): string[]
  invalidate(): void
}

interface InteractiveChatHost {
  readonly chatContainer?: { readonly addChild: (component: NoticeComponent) => void }
  readonly ui?: { readonly requestRender: () => void }
}

const makeUpdateBorder = (api: PiApi, borderColor: (text: string) => string): NoticeComponent =>
  typeof api.DynamicBorder === 'function'
    ? new api.DynamicBorder(borderColor)
    : {
        render: width => [borderColor('─'.repeat(Math.max(1, width)))],
        invalidate: () => undefined,
      }

const showUpdateNotice = (
  mode: object,
  api: PiApi,
  update: PendingUpdate,
  uiContext: ExtensionUIContext | undefined,
  tui: TerminalModule | undefined
): void => {
  if (uiContext === undefined) return
  const host = mode as InteractiveChatHost
  if (
    typeof host.chatContainer?.addChild !== 'function' ||
    typeof host.ui?.requestRender !== 'function'
  ) {
    uiContext.notify(formatUpdateNoticeText(update), 'info')
    return
  }
  const borderColor = (text: string) => uiContext.theme.fg('accent', text)
  const spacer: NoticeComponent =
    tui === undefined ? { render: () => [''], invalidate: () => undefined } : new tui.Spacer(1)
  const body: NoticeComponent = {
    render: width => renderUpdateNoticeLines(update, uiContext.theme, width, tui?.wrapTextWithAnsi),
    invalidate: () => undefined,
  }
  host.chatContainer.addChild(spacer)
  host.chatContainer.addChild(makeUpdateBorder(api, borderColor))
  host.chatContainer.addChild(body)
  host.chatContainer.addChild(makeUpdateBorder(api, borderColor))
  host.ui.requestRender()
}

const runInteractive = Effect.fnUntraced(function* (
  api: PiApi,
  runtime: AgentRuntime,
  ending: SessionEnd,
  terminal: InteractiveTerminal | undefined,
  updateNotice?: {
    readonly update: PendingUpdate
    readonly uiContext: () => ExtensionUIContext | undefined
    readonly tui: TerminalModule | undefined
  }
): Effect.fn.Return<void, LauncherError> {
  const mode = new api.InteractiveMode(runtime, {
    ...interactiveStartup(runtime),
    ...(terminal === undefined ? {} : { terminal }),
  })
  silenceToolExpansionStatus(mode)
  yield* Effect.raceFirst(
    fromPromise('Pi interactive mode failed', async () => {
      if (updateNotice !== undefined) {
        await mode.init()
        showUpdateNotice(mode, api, updateNotice.update, updateNotice.uiContext(), updateNotice.tui)
      }
      await mode.run()
    }),
    ending.requested
  )
  const endedPhase = ending.current().phase
  if (endedPhase === 'quitting' || endedPhase === 'signalled')
    yield* Effect.sync(() => {
      mode.stop()
    })
})

type ReleaseExitCode = ReturnType<typeof WorkspaceCommand.releaseExitCode> | 130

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

const sweepExit = (workspaceCommand: typeof WorkspaceCommand, receipt: SweepReceipt): QuitExit => {
  const code = workspaceCommand.sweepExitCode(receipt)
  return { code, text: exitText(code) }
}

const releaseAtQuit = Effect.fnUntraced(function* (
  workspaceCommand: typeof WorkspaceCommand,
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
  const swept = sweepExit(workspaceCommand, receipt)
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
      const views = workspaceCommand.reservedViews(listed.value)
      const reason = exclusion(receipt, views)
      if (reason !== undefined) {
        excluded.set(taskId, reason)
        continue
      }
      const artifacts = workspaceCommand.existingTaskArtifacts(lifecycle.root, taskId)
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
            const merged = workspaceCommand.releaseExitCode(results.value) === 0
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
  return sweepExit(workspaceCommand, {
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
  const { workspaceCommand, quitDisplay, quitAnimation, quitScene } = yield* Effect.promise(
    () => import('./quit-runtime.ts')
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
      const sweptExit = sweepExit(workspaceCommand, receipt)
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
          workspaceCommand,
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
    const readline = process.getBuiltinModule('node:readline') as typeof Readline
    const reader = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    })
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
  workspaceCommand: typeof WorkspaceCommand,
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
  yield* write(workspaceCommand.formatReleaseResults(subject, released.value))
  return workspaceCommand.releaseExitCode(released.value)
})

const releaseInspectionFailedText = (detail: string): string =>
  `Checkout inspection failed; nothing was released: ${detail}`

const terminalRelease = Effect.fnUntraced(function* (
  workspaceCommand: typeof WorkspaceCommand,
  dependencies: LauncherDependencies,
  taskId: WorkspaceId
): Effect.fn.Return<ReleaseExitCode, never, Scope.Scope> {
  const lifecycle = yield* dependencies.workspaceLifecycle
  const listed = yield* Effect.exit(lifecycle.inspect({ taskId }))
  if (Exit.isFailure(listed)) {
    yield* write(releaseInspectionFailedText(errorText(Cause.squash(listed.cause))), process.stderr)
    return 1
  }
  const views = workspaceCommand.reservedViews(listed.value)
  if (views.length === 0) {
    yield* write(`Task ${taskId} keeps no checkout; nothing to release.`, process.stderr)
    return 1
  }
  return yield* confirmRelease(
    workspaceCommand,
    workspaceCommand.releasePlan(
      taskId,
      views,
      workspaceCommand.existingTaskArtifacts(lifecycle.root, taskId)
    ),
    `task ${taskId}`,
    `dev workspace inspect ${taskId}`,
    lifecycle.release({ taskId })
  )
})

const terminalPreExistingRelease = Effect.fnUntraced(function* (
  workspaceCommand: typeof WorkspaceCommand,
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
  const views = workspaceCommand.unreservedCheckoutViews(listed.value)
  const [first] = views
  if (first === undefined) {
    yield* write(
      `No pre-existing checkout of ${repositoryRoot} that no task keeps records a use or is missing; nothing to release.`,
      process.stderr
    )
    return 1
  }
  return yield* confirmRelease(
    workspaceCommand,
    workspaceCommand.preExistingReleasePlan(views),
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
    () => import('../web/browser-owner.ts')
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
): Effect.fn.Return<number, LauncherError, FileSystem.FileSystem | Scope.Scope> {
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
  const { orb, spawner } = yield* Effect.all(
    {
      orb: fromPromise('Cannot load orb mode', () => import('../orb/command.ts')),
      spawner: fromPromise(
        'Cannot load process spawner',
        () => import('@effect/platform-node/NodeChildProcessSpawner')
      ),
    },
    { concurrency: 'unbounded' }
  )
  const spawnerLayer = spawner.layer.pipe(
    Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))
  )
  return yield* (
    deleting
      ? Effect.flatMap(dependencies.workspaceLifecycle, lifecycle =>
          orb.deleteOrbById({ dataHome, orbId: rest[0] ?? '', lifecycle, print: printLine })
        )
      : orb.setupOrb({ dataHome, prompt: orb.terminalPrompt, print: printLine })
  ).pipe(
    Effect.provide(spawnerLayer),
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
  workspaceCommand: typeof WorkspaceCommand,
  lifecycle: WorkspaceLifecycle,
  repositoryRoot: string,
  taskId: WorkspaceId | undefined,
  packageRoot: string
): Effect.fn.Return<TaskChoice, LauncherError> {
  const views = yield* lifecycle
    .inspect({ cwd: repositoryRoot })
    .pipe(Effect.mapError(error => toLauncherError(error, 'Checkout inspection failed')))
  const resumable = workspaceCommand.resumableWorkspaces(views)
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
          ? workspaceCommand.notResumableText({ repositoryRoot }, views)
          : workspaceCommand.notResumableText(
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
      head: workspaceCommand.headText(view.head),
      subject: workspaceCommand.headSubject(view.head),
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
  const taskRefusal = options.task === undefined ? undefined : taskUsageRefusal(options)
  if (taskRefusal !== undefined) return yield* usageError(taskRefusal)
  if (options.workspaceArgs !== undefined) {
    const workspaceCommand = yield* fromPromise(
      'Cannot load checkout command module',
      () => import('../workspace/command.ts')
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
    if (!workspaceCommand.isReleaseCommand(command)) {
      const result = yield* workspaceCommand.runReadOnlyWorkspaceCommand(
        dependencies.workspaceLifecycle,
        command,
        {
          repositoryRoot: gitRoot(options.cwd),
        }
      )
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
        ? yield* terminalRelease(workspaceCommand, dependencies, command.taskId)
        : yield* terminalPreExistingRelease(
            workspaceCommand,
            dependencies,
            yield* gitRoot(options.cwd)
          )
    return
  }
  const taskWorkspaceCommand =
    options.task === undefined
      ? undefined
      : yield* fromPromise(
          'Cannot load checkout command module',
          () => import('../workspace/command.ts')
        )
  const requestedTaskId =
    options.task?.id === undefined || taskWorkspaceCommand === undefined
      ? undefined
      : yield* taskWorkspaceCommand.exactId(options.task.id, 'Task')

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
      options.probeRuntime ||
      options.task !== undefined
    ) {
      yield* write(
        'orb commands cannot be combined with --orb, --profile, --save-profile, --resume, --continue, --task, --diagnostics, or --probe-runtime.',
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
  const knownGit = new Map<string, GitRootIdentity>()
  const inspectCwd = (cwd: string): Effect.Effect<GitRootIdentity> => {
    const known = knownGit.get(cwd)
    return known === undefined
      ? Effect.tap(inspectGitRoot(cwd), info =>
          Effect.sync(() => {
            if (info.root !== undefined) knownGit.set(cwd, info)
          })
        )
      : Effect.succeed(known)
  }
  const rootOf = (cwd: string): Effect.Effect<string | undefined> =>
    inspectCwd(cwd).pipe(Effect.map(info => info.root))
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
  const canPrefetchFreshLaunch =
    !options.diagnostics &&
    options.task === undefined &&
    options.resume === undefined &&
    !options.continueSession
  const diagnosticsWithoutPiApi =
    options.diagnostics && options.resume === undefined && !options.continueSession
  const {
    profileState: { selection, prefetchedLaunch },
    pi,
    sessionsPath,
  } = yield* Effect.all(
    {
      lifecycle: options.diagnostics ? Effect.void : Effect.asVoid(prepareLifecycle),
      leasePrepare: options.diagnostics ? Effect.void : Effect.ignore(lease.prepare),
      profileState: Effect.gen(function* () {
        const launchGit = yield* inspectCwd(launchCwd)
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
          : undefined
        return { selection: resolvedSelection, prefetchedLaunch: prefetched }
      }),
      pi: diagnosticsWithoutPiApi
        ? resolvePiPackage.pipe(Effect.map(packageInfo => ({ api: undefined, packageInfo })))
        : loadPi,
      sessionsPath: sessionDir(dataHome).pipe(
        Effect.mapError(error => toLauncherError(error, CANNOT_PREPARE_SESSION_DIRECTORY))
      ),
    },
    { concurrency: 'unbounded' }
  )
  const { packageInfo } = pi
  const printDiagnostics = (recordedProfile: string | undefined) =>
    Effect.gen(function* () {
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
            () => import('../work/dispatch.ts')
          ).pipe(
            Effect.flatMap(({ readDispatch }) =>
              readDispatch.pipe(
                Effect.mapError(error =>
                  toLauncherError(error, 'Cannot read dispatch configuration')
                )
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
  if (diagnosticsWithoutPiApi) {
    yield* printDiagnostics(undefined)
    return
  }
  const { api } = pi
  if (api === undefined) return yield* new LauncherError({ message: CANNOT_RESOLVE_PI_RELEASE })
  const guard = createSessionGuard(lease)
  let pausedWork: ResumeCandidate | undefined
  if (options.task !== undefined && taskWorkspaceCommand !== undefined) {
    const choice = yield* chooseTask(
      taskWorkspaceCommand,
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
    (options.continueSession ? yield* findRecentSession(launchCwd, sessionsPath) : undefined)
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
    yield* printDiagnostics(recorded)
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
  const webReader = yield* makeLazyWebReader(dataHome, readerScope)
  const { attachment, prefetchedModelRuntime, sessionModules } = yield* Effect.all(
    {
      attachment: Effect.exit(
        workspaceLifecycle.attach({
          conversation: { sessionId, sessionFile, dataHome },
          cwd: sessions.getCwd(),
          ...(pausedWork === undefined ? {} : { selection: pausedWork.selection }),
        })
      ),
      prefetchedModelRuntime: Effect.exit(
        fromPromise('Cannot create Pi model runtime', () =>
          api.ModelRuntime.create({ authPath: globalPiAuthPath() })
        )
      ),
      sessionModules: fromPromise(
        'Cannot load session runtime modules',
        () => import('./session-modules.ts')
      ),
    },
    { concurrency: 'unbounded' }
  )
  const {
    fenceRuntimeDisposal,
    keptConversationGuidance,
    makeWorkspaceHost,
    PublicationDestinations,
    sameConversation,
  } = sessionModules
  if (Exit.isFailure(attachment)) {
    const cause = Cause.squash(attachment.cause)
    return yield* new LauncherError({
      message: `Cannot attach this conversation to a checkout: ${errorText(cause)}\n${keptConversationGuidance(sessionFile)}`,
      cause,
    })
  }
  const attached = attachment.value
  const effectiveCwd = attached.binding.cwd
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
  const hostServices = PublicationDestinations.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))
  )
  const workspaceHost = yield* makeWorkspaceHost({
    lifecycle: workspaceLifecycle,
    attachment: attached,
    dataHome,
    openSessionManager: (file, cwdOverride) =>
      api.SessionManager.open(file, sessionsPath, cwdOverride),
    orbMode: options.orb,
    onParkingChange: programStatus.changed,
  }).pipe(Effect.provide(hostServices))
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
          session: fromPromise('Cannot load orb mode', () => import('../orb/index.ts')),
          display: fromPromise('Cannot load the quit display', () => import('./quit-display.ts')),
          spawner: fromPromise(
            'Cannot load process spawner',
            () => import('@effect/platform-node/NodeChildProcessSpawner')
          ),
        },
        { concurrency: 'unbounded' }
      )
    : undefined
  const orbSpawnerLayer =
    orbModules === undefined
      ? undefined
      : orbModules.spawner.layer.pipe(
          Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))
        )
  const startupTerminal =
    orbModules === undefined
      ? undefined
      : yield* loadStartupTerminalModule(packageInfo.root, process.stdin, process.stdout)
  let orbSession: OrbSession | undefined
  const secondInterrupt = Deferred.makeUnsafe<void>()
  let stopWork: (() => Promise<void>) | undefined
  const orbRuntime: OrbRuntime | undefined =
    orbModules === undefined || orbSpawnerLayer === undefined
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
                  Effect.provide(orbSpawnerLayer),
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
  const installationRoot = dependencies.coordination?.installationPath
  const updateCheck = options.probeRuntime
    ? { pending: undefined, due: false }
    : inspectUpdateCheck(dataHome, yield* Clock.currentTimeMillis, installationRoot)
  const pendingUpdate = updateCheck.pending
  let updateUi: ExtensionUIContext | undefined
  const createRuntimeFactory = yield* makeRuntimeFactory(
    {
      api,
      packageRoot: packageInfo.root,
      packageVersion: packageInfo.version,
      dataHome,
      profile,
      guard,
      workspaceHost,
      lifecycle: workspaceLifecycle,
      webReader,
      terminalModule,
      programStatus,
      ...(orbRuntime === undefined ? {} : { orb: orbRuntime }),
      ...(pendingUpdate === undefined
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
      ...(Exit.isSuccess(prefetchedModelRuntime)
        ? { modelRuntime: prefetchedModelRuntime.value }
        : {}),
      sessionModules,
    }
  )
  const returnCwd = process.cwd()
  const outerScope = yield* Effect.scope
  const ending = makeSessionEnd()
  const recordSignalExit = (code: SignalCode): Effect.Effect<void> =>
    reported(lease.release.pipe(Effect.orDie)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          process.exitCode = code
          if (exitSignal !== undefined) exitSignal.code = code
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
      if ((process.env.PI_OFFLINE ?? '') === '' && updateCheck.due)
        yield* Effect.forkScoped(
          refreshUpdateCheck({
            dataHome,
            ...(installationRoot === undefined ? {} : { installationRoot }),
          }).pipe(Effect.ignore)
        )
      setImmediate(() => flushCompileCache()).unref()
      yield* Scope.provide(outerScope)(ending.watchSignals)
      const tui = terminalModule.current()
      yield* runInteractive(
        api,
        runtime,
        ending,
        tui === undefined ? undefined : programStatus.attach(new tui.ProcessTerminal()),
        pendingUpdate === undefined
          ? undefined
          : { update: pendingUpdate, uiContext: () => updateUi, tui }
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
    if (ended.phase === 'signalled') {
      yield* recordSignalExit(ended.code)
      return false
    }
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
        let currentCwd: string | undefined
        try {
          currentCwd = process.cwd()
        } catch {}
        const occupiedPaths = [
          returnCwd,
          ...(currentCwd === undefined ? [] : [currentCwd]),
          binding.conversation.sessionFile,
        ]
        return interruption === undefined
          ? Effect.interrupt
          : sweepAtQuit(workspaceLifecycle, {
              anchorWorkspaceId: binding.workspaceId,
              delegatedCwds,
              occupiedPaths,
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
          ).pipe(Effect.andThen(recordSignalExit(ended.code)))
        case 'quitting':
          return write(quitFailureNotice(workspaceHost.isDetached(), exit.cause))
      }
    })
  )
}, Effect.scoped)

const LauncherServices = Layer.mergeAll(RepositoryRoot.layer, NodeFileSystem.layer, NodePath.layer)

export const launch = (
  argv: readonly string[],
  dependencies: LauncherDependencies = { workspaceLifecycle: makeWorkspaceLifecycle() }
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
