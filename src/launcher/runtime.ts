import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import { AsyncLocalStorage } from 'node:async_hooks'
import { realpathSync } from 'node:fs'
import { flushCompileCache } from 'node:module'
import { homedir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { requestCleanup } from './cleanup-launch.ts'
import { helpText, type PersonalPaths } from './cli.ts'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import * as FileSystem from 'effect/FileSystem'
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
  repositoryRootLayer,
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
import type { WebReader } from '../web/index.ts'
import { acquireRuntime, type CoordinationOptions } from '../workspace/runtime-coordination.ts'
import { createSessionGuard } from './session-guard.ts'
import { resolveRepositoryTrust, withRepositoryTrust } from './project-trust.ts'
import type { WorkspaceAttachment } from '../workspace/domain.ts'
import type { UnboundHost, WorkspaceHost, WorkspaceLifecycle } from '../workspace/index.ts'
import type { ResumeCandidate } from '../workspace/command.ts'
import type { SessionEnd, SignalCode } from './session-end.ts'
import type { LeadProgramStatus } from '../core/program-status.ts'
import type { TerminalModule, TerminalModuleSource } from '../core/terminal-module.ts'
import type { PendingUpdate } from './update-check.ts'
import type * as PiProjectTrust from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/project-trust.js'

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
  readonly workspaceArgs?: readonly string[]
  readonly browserArgs?: readonly string[]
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

const SessionModeSchema = Schema.Struct({
  mode: Schema.Literal('non-git'),
})

const SessionFileHeaderSchema = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal('session'),
    cwd: Schema.NonEmptyString,
  })
)

const SessionCustomEntrySchema = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal('custom'),
    customType: Schema.String,
    data: Schema.Unknown,
  })
)

const decodeSessionHeader = Schema.decodeOption(SessionFileHeaderSchema)
const decodeSessionCustomEntry = Schema.decodeOption(SessionCustomEntrySchema)
const decodeSessionProfile = Schema.decodeUnknownOption(SessionProfileSchema)
const decodeSessionMode = Schema.decodeUnknownOption(SessionModeSchema)

const RESUME_HEADER_INITIAL_BYTES = 4 * 1024
const RESUME_READ_CHUNK_BYTES = 256 * 1024
const CANNOT_INSPECT_SESSION = 'Cannot inspect that conversation before switching; nothing changed.'

const NON_GIT_SWITCH_REFUSAL =
  'Quit and reopen dev inside that repository to resume a Git-repository conversation.'

const toLauncherError = (error: unknown, operation: string): LauncherError =>
  error instanceof LauncherError
    ? error
    : new LauncherError({ message: `${operation}: ${errorText(error)}`, cause: error })

const fromSubcommandError = (error: {
  readonly message: string
  readonly cause?: unknown
}): LauncherError => new LauncherError({ message: error.message, cause: error.cause ?? error })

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

const SUBCOMMANDS: ReadonlySet<string> = new Set(['workspace', 'browser', 'update'])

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

const modeFromSession = (sessions: SessionManager): 'non-git' | undefined => {
  const entry = sessions
    .getEntries()
    .findLast(
      (candidate): candidate is CustomSessionEntry =>
        candidate.type === 'custom' && candidate.customType === 'dev/mode'
    )
  if (entry === undefined) return undefined
  return Option.getOrUndefined(Schema.decodeUnknownOption(SessionModeSchema)(entry.data))?.mode
}

const decodeUtf8Chunks = (chunks: readonly Uint8Array[]): string => {
  const [first] = chunks
  if (first === undefined) return ''
  if (chunks.length === 1)
    return Buffer.from(first.buffer, first.byteOffset, first.byteLength).toString('utf8')
  return Buffer.concat(chunks).toString('utf8')
}

const stripTrailingCarriageReturn = (line: string): string =>
  line.endsWith('\r') ? line.slice(0, -1) : line

export const checkNonGitResumeTarget = Effect.fnUntraced(function* (
  targetSessionFile: string,
  rootOf: (cwd: string) => Effect.Effect<string | undefined>
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const outcome = yield* Effect.scoped(
    Effect.gen(function* () {
      const opened = yield* fs.open(targetSessionFile).pipe(Effect.option)
      if (Option.isNone(opened)) return { kind: 'refuse' as const, reason: CANNOT_INSPECT_SESSION }
      const file = opened.value
      const headerChunks: Uint8Array[] = []
      const tailChunks: Uint8Array[] = []
      let reachedEof = false
      let chunkSize = RESUME_HEADER_INITIAL_BYTES
      for (;;) {
        const read = yield* file.readAlloc(chunkSize).pipe(Effect.option)
        if (Option.isNone(read)) return { kind: 'refuse' as const, reason: CANNOT_INSPECT_SESSION }
        if (Option.isNone(read.value)) {
          reachedEof = true
          break
        }
        const chunk = read.value.value
        const newline = chunk.indexOf(10)
        if (newline !== -1) {
          if (newline > 0) headerChunks.push(chunk.subarray(0, newline))
          if (newline + 1 < chunk.byteLength) tailChunks.push(chunk.subarray(newline + 1))
          break
        }
        headerChunks.push(chunk)
        chunkSize = RESUME_READ_CHUNK_BYTES
      }
      const firstLine = stripTrailingCarriageReturn(decodeUtf8Chunks(headerChunks))
      const header = decodeSessionHeader(firstLine)
      if (Option.isNone(header)) return { kind: 'refuse' as const, reason: CANNOT_INSPECT_SESSION }
      const headerCwd = header.value.cwd
      if ((yield* rootOf(headerCwd)) !== undefined)
        return { kind: 'refuse' as const, reason: NON_GIT_SWITCH_REFUSAL }
      if (!reachedEof) {
        for (;;) {
          const read = yield* file.readAlloc(RESUME_READ_CHUNK_BYTES).pipe(Effect.option)
          if (Option.isNone(read))
            return { kind: 'refuse' as const, reason: CANNOT_INSPECT_SESSION }
          if (Option.isNone(read.value)) break
          tailChunks.push(read.value.value)
        }
      }
      const body = decodeUtf8Chunks(tailChunks)
      let hasProfile = false
      let nonGitMode = false
      let searchFrom = 0
      while (searchFrom < body.length) {
        const hit = body.indexOf('customType', searchFrom)
        if (hit === -1) break
        const lineStart = body.lastIndexOf('\n', hit) + 1
        const lineEndIndex = body.indexOf('\n', hit)
        const lineEnd = lineEndIndex === -1 ? body.length : lineEndIndex
        searchFrom = lineEndIndex === -1 ? body.length : lineEndIndex + 1
        const trimmedEnd =
          lineEnd > lineStart && body.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd
        if (trimmedEnd <= lineStart) continue
        const entry = decodeSessionCustomEntry(body.slice(lineStart, trimmedEnd))
        if (Option.isNone(entry)) continue
        if (entry.value.customType === 'dev/profile') {
          if (Option.isSome(decodeSessionProfile(entry.value.data))) hasProfile = true
        } else if (entry.value.customType === 'dev/mode') {
          nonGitMode = Option.isSome(decodeSessionMode(entry.value.data))
        }
      }
      if (hasProfile && !nonGitMode)
        return { kind: 'refuse' as const, reason: NON_GIT_SWITCH_REFUSAL }
      return { kind: 'check-dir' as const, headerCwd, hasProfile }
    })
  )
  if (outcome.kind === 'refuse') return outcome.reason
  if (!outcome.hasProfile) {
    const isDir = yield* fs.stat(outcome.headerCwd).pipe(
      Effect.map(info => info.type === 'Directory'),
      Effect.orElseSucceed(() => false)
    )
    if (!isDir) return NON_GIT_SWITCH_REFUSAL
  }
  return undefined
})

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

export type RuntimeParts = {
  readonly api: PiApi
  readonly packageRoot: string
  readonly packageVersion?: string
  readonly dataHome: string
  readonly profile: Profile
  readonly guard: SessionGuard
  readonly webReader: WebReader
  readonly terminalModule: TerminalModuleSource
  readonly programStatus: LeadProgramStatus
  readonly onUpdateUi?: (ui: ExtensionUIContext) => void
  readonly modelRuntime?: Effect.Effect<ModelRuntime, LauncherError>
  readonly model?: SessionModel
  readonly extensions?: (dev: readonly NamedExtension[], cwd: string) => readonly InlineExtension[]
} & (
  | {
      readonly workspaceHost: WorkspaceHost
      readonly lifecycle: WorkspaceLifecycle
      readonly unboundHost?: undefined
      readonly authorityRoot?: undefined
    }
  | {
      readonly unboundHost: UnboundHost
      readonly authorityRoot?: string
      readonly workspaceHost?: undefined
      readonly lifecycle?: undefined
    }
)

const OMITTED_CHILD_EVENTS = new Set(['input', 'user_bash', 'resources_discover'])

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

const readOnlyPendingNamespaces = (
  target: PiExtensionRuntime['pendingNamespaces']
): PiExtensionRuntime['pendingNamespaces'] => {
  const view: PiExtensionRuntime['pendingNamespaces'] = {
    get size() {
      return target.size
    },
    [Symbol.toStringTag]: 'Map',
    [Symbol.iterator]: () => target[Symbol.iterator](),
    entries: () => target.entries(),
    forEach: (callback, thisArg) => {
      for (const [key, value] of target) callback.call(thisArg, value, key, view)
    },
    get: key => target.get(key),
    has: key => target.has(key),
    keys: () => target.keys(),
    values: () => target.values(),
    set: () => view,
    delete: () => false,
    clear: () => undefined,
  }
  return view
}

const readOnlyMcpServers = (
  target: PiExtensionRuntime['mcpServers']
): PiExtensionRuntime['mcpServers'] =>
  new Proxy(target, {
    get(registry, prop): unknown {
      switch (prop) {
        case 'register':
        case 'unregister':
        case 'setChangeListener':
          return () => undefined
        case 'get':
          return (name: string) => registry.get(name)
        case 'list':
          return () => registry.list()
        default:
          return Reflect.get(registry, prop, registry)
      }
    },
  })

const guardKey =
  <K extends keyof PiExtensionRuntime>(
    key: K,
    onChild: (child: PiExtensionRuntime) => PiExtensionRuntime[K]
  ) =>
  (runtime: PiExtensionRuntime, scope: AsyncLocalStorage<PiExtensionRuntime>): void =>
    guardRuntimeProperty(runtime, key, onChild, scope)

const leaveUnguarded = (): void => undefined

const LEAD_RUNTIME_GUARDS: {
  readonly [K in keyof PiExtensionRuntime]: (
    runtime: PiExtensionRuntime,
    scope: AsyncLocalStorage<PiExtensionRuntime>
  ) => void
} = {
  assertActive: guardKey('assertActive', child => () => child.assertActive()),
  getActiveTools: guardKey('getActiveTools', child => () => child.getActiveTools()),
  getAllTools: guardKey('getAllTools', child => () => child.getAllTools()),
  getSettings: guardKey('getSettings', child => () => child.getSettings()),
  getThinkingLevel: guardKey('getThinkingLevel', child => () => child.getThinkingLevel()),
  getSessionName: guardKey('getSessionName', child => () => child.getSessionName()),
  getCommands: guardKey('getCommands', child => () => child.getCommands()),
  pendingNamespaces: guardKey('pendingNamespaces', child =>
    readOnlyPendingNamespaces(child.pendingNamespaces)
  ),
  mcpServers: guardKey('mcpServers', child => readOnlyMcpServers(child.mcpServers)),
  setActiveTools: guardKey('setActiveTools', () => () => undefined),
  sendMessage: guardKey('sendMessage', () => () => undefined),
  sendUserMessage: guardKey('sendUserMessage', () => () => undefined),
  appendEntry: guardKey('appendEntry', () => () => undefined),
  appendUsage: guardKey('appendUsage', () => () => undefined),
  setSessionName: guardKey('setSessionName', () => () => undefined),
  setLabel: guardKey('setLabel', () => () => undefined),
  setModel: guardKey('setModel', () => () => Promise.resolve(false)),
  setThinkingLevel: guardKey('setThinkingLevel', () => () => undefined),
  refreshTools: guardKey('refreshTools', () => () => undefined),
  registerProvider: guardKey('registerProvider', () => () => undefined),
  unregisterProvider: guardKey('unregisterProvider', () => () => undefined),
  registerNativeProvider: guardKey('registerNativeProvider', () => () => undefined),
  registerVirtualModel: guardKey('registerVirtualModel', () => () => undefined),
  unregisterVirtualModel: guardKey('unregisterVirtualModel', () => () => undefined),
  flagValues: leaveUnguarded,
  pendingProviderRegistrations: leaveUnguarded,
  pendingNativeProviderRegistrations: leaveUnguarded,
  pendingVirtualModelRegistrations: leaveUnguarded,
  createContext: leaveUnguarded,
  invalidate: leaveUnguarded,
  trackEventBusSubscription: leaveUnguarded,
  reportError: leaveUnguarded,
}

const guardLeadRuntime = (
  runtime: PiExtensionRuntime,
  scope: AsyncLocalStorage<PiExtensionRuntime>
): void => {
  for (const apply of Object.values(LEAD_RUNTIME_GUARDS)) apply(runtime, scope)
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
              childScope.run(childRuntime, () => listener(...args))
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
  readonly verifiedNonGitCwd?: string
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
  const { api, packageRoot, dataHome, profile, guard, webReader } = parts
  const host =
    parts.workspaceHost === undefined
      ? { kind: 'unbound' as const, unboundHost: parts.unboundHost }
      : { kind: 'bound' as const, workspaceHost: parts.workspaceHost, lifecycle: parts.lifecycle }
  const bound = host.kind === 'bound' ? host : undefined
  let attachment: WorkspaceAttachment | undefined
  let cwd: string
  let sessionManager: SessionManager
  if (host.kind === 'unbound') {
    ;({ sessionManager } = runtimeOptions)
    cwd = sessionManager.getCwd() || runtimeOptions.cwd
    const headerCwd = sessionManager.getHeader()?.cwd
    const skipInitialGitCheck =
      launched?.verifiedNonGitCwd !== undefined &&
      cwd === launched.verifiedNonGitCwd &&
      (headerCwd === undefined || headerCwd === cwd)
    const gitTarget =
      (!skipInitialGitCheck &&
        ((yield* gitRoot(cwd)) !== undefined ||
          (headerCwd !== undefined &&
            headerCwd !== cwd &&
            (yield* gitRoot(headerCwd)) !== undefined))) ||
      (profileFromSession(sessionManager) !== undefined &&
        modeFromSession(sessionManager) !== 'non-git')
    if (gitTarget)
      return yield* new LauncherError({
        message: NON_GIT_SWITCH_REFUSAL,
      })
  } else {
    const prepared = yield* host.workspaceHost
      .prepareRuntime({ sessionManager: runtimeOptions.sessionManager, cwd: runtimeOptions.cwd })
      .pipe(
        Effect.mapError(error =>
          toLauncherError(
            error,
            'Cannot resolve the checkout for this conversation before Pi startup'
          )
        )
      )
    ;({ attachment, cwd, sessionManager } = prepared)
  }
  yield* guard
    .protect(sessionManager)
    .pipe(Effect.mapError(error => toLauncherError(error, 'Cannot claim Pi conversation')))
  const resources =
    launched?.cwd === cwd
      ? launched.resources
      : yield* composeResources({
          cwd,
          gitRoot: bound === undefined ? undefined : yield* gitRoot(cwd),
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
  if (bound === undefined && modeFromSession(sessionManager) === undefined)
    yield* Effect.sync(() => {
      sessionManager.appendCustomEntry('dev/mode', {
        mode: 'non-git',
      })
    })
  const settingsManager = yield* fromSync('Cannot create trust-gated Pi settings', () =>
    api.SettingsManager.create(cwd, runtimeOptions.agentDir, { projectTrusted: false })
  )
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
      workspace:
        bound !== undefined && attachment !== undefined
          ? {
              lifecycle: bound.lifecycle,
              attachment,
              requestHandoff: bound.workspaceHost.requestHandoff,
            }
          : {
              kind: 'unbound',
              ...(parts.authorityRoot === undefined ? {} : { authorityRoot: parts.authorityRoot }),
            },
      isWorkspaceParked: bound === undefined ? () => false : bound.workspaceHost.isParked,
      workspaceBlockedAccess:
        bound === undefined ? didNotRun => didNotRun : bound.workspaceHost.blockedAccess,
      onReactivationChange: parts.programStatus.changed,
    })
  )
  const hostExtension: NamedExtension =
    host.kind === 'unbound'
      ? { name: 'dev:non-git-host', factory: host.unboundHost.extensionFactory }
      : {
          name: sessionModules.WORKSPACE_HOST_EXTENSION,
          factory: host.workspaceHost.extensionFactory,
        }
  const extensions: readonly NamedExtension[] = [
    { name: sessionModules.BACKGROUND_COMPACTION_EXTENSION, factory: compaction.factory },
    { name: 'dev:session-guard', factory: guard.factory },
    { name: sessionModules.WORK_EXTENSION, factory: work.factory },
    hostExtension,
    {
      name: sessionModules.WEB_EXTENSION,
      factory: sessionModules.createWebExtension(webReader).factory,
    },
    {
      name: sessionModules.CODEMODE_EXTENSION,
      factory: sessionModules.showingOutputLimit(api.createCodemodeExtension({ mode: 'on' })),
    },
    { name: 'dev:codemode-output-limit', factory: codemodeOutputLimit },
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
  const appendSystemPrompt =
    bound === undefined
      ? [profile.guidance, sessionModules.NON_GIT_SESSION_GUIDANCE]
      : [profile.guidance]
  const services = yield* fromPromise('Cannot create Pi session services', () =>
    api.createAgentSessionServices({
      cwd,
      agentDir: runtimeOptions.agentDir,
      settingsManager,
      modelRuntime,
      resourceLoaderOptions: {
        additionalExtensionPaths: [parts.terminalModule.answeringExtensionPath],
        appendSystemPrompt,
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
          const hasHandlers = hasProjectTrustHandlers(extensionsResult)
          if (!hasHandlers) {
            const decision = resolveRepositoryTrust(cwd, trustStore)
            if (decision !== null) return decision
            if (defaultProjectTrust === 'always') return true
            if (defaultProjectTrust === 'never' || !projectTrustContext.hasUI) return false
          }
          const trustResolver = await importPiModule<typeof PiProjectTrust>(
            resolve(packageRoot, 'dist/core/project-trust.js')
          )
          return trustResolver.resolveProjectTrusted({
            cwd,
            trustStore: hasHandlers ? withRepositoryTrust(trustStore) : trustStore,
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
      customTools: [
        api.defineTool(
          api.createBashToolDefinition(cwd, {
            ...(host.kind === 'bound' ? { operations: host.workspaceHost.shellOperations } : {}),
            commandPrefix: settingsManager.getShellCommandPrefix(),
          })
        ),
        api.defineTool(
          api.createWriteToolDefinition(cwd, {
            operations:
              host.kind === 'unbound'
                ? host.unboundHost.writeOperations
                : host.workspaceHost.writeOperations,
          })
        ),
        api.defineTool(
          api.createEditToolDefinition(cwd, {
            operations:
              host.kind === 'unbound'
                ? host.unboundHost.editOperations
                : host.workspaceHost.editOperations,
          })
        ),
      ],
    })
  )
  if (bound !== undefined && attachment !== undefined)
    yield* bound.workspaceHost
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
  tui: TerminalModule | undefined,
  formatUpdateNoticeText: typeof LauncherSessionModules.formatUpdateNoticeText,
  renderUpdateNoticeLines: typeof LauncherSessionModules.renderUpdateNoticeLines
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
    readonly formatUpdateNoticeText: typeof LauncherSessionModules.formatUpdateNoticeText
    readonly renderUpdateNoticeLines: typeof LauncherSessionModules.renderUpdateNoticeLines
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
        showUpdateNotice(
          mode,
          api,
          updateNotice.update,
          updateNotice.uiContext(),
          updateNotice.tui,
          updateNotice.formatUpdateNoticeText,
          updateNotice.renderUpdateNoticeLines
        )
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

const SWEEP_INTERRUPT_NOTICE =
  'Interrupt received: automatic cleanup, or a confirmed release, runs on until each release already started reaches its recorded result; dev exits 130 after the receipt.'

const quitFailureNotice = (detached: boolean, cause: Cause.Cause<unknown>): string =>
  Cause.hasInterruptsOnly(cause)
    ? `\nThe TUI is closed and its session disposed; ${detached ? 'its checkout access is closed' : 'closing its checkout access was not confirmed, so automatic cleanup rechecks every use'}.\nQuitting was interrupted before automatic cleanup started; nothing was released.\nExit 130: interrupted; no checkout was attempted after the signal.`
    : `\nClosing the session failed (${errorText(Cause.squash(cause))}), so its checkout uses may still be recorded; nothing was cleaned up or released.\nExit 1.`

const unboundQuitFailureNotice = (cause: Cause.Cause<unknown>): string =>
  Cause.hasInterruptsOnly(cause)
    ? '\nQuitting was interrupted.\nExit 130.'
    : `\nClosing the session failed (${errorText(Cause.squash(cause))}).\nExit 1.`

const reported = (effect: Effect.Effect<void>): Effect.Effect<void> =>
  Effect.catchCause(effect, cause =>
    Effect.sync(() => {
      process.stderr.write(`${errorText(Cause.squash(cause))}\n`)
    })
  )

interface LauncherDependencies {
  readonly workspaceLifecycle: Effect.Effect<WorkspaceLifecycle, LauncherError, Scope.Scope>
  readonly coordination?: CoordinationOptions
}

const write = (text: string, stream: NodeJS.WriteStream = process.stdout): Effect.Effect<void> =>
  Effect.sync(() => {
    stream.write(`${text}\n`)
  })

const canonicalHomePath = (): string => {
  const home = homedir()
  try {
    return realpathSync.native(home)
  } catch {
    return resolve(home)
  }
}

const launchDirectory = Effect.fnUntraced(function* (
  options: LaunchOptions,
  rootOf: (cwd: string) => Effect.Effect<string | undefined>,
  authorityRoot?: string,
  onInitialize?: (cwd: string) => void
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
      fromPromise('Cannot load repository picker module', () => import('./repository-picker.ts')),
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
      onInitialize?.(options.cwd)
      return options.cwd
  }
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
    const { terminalPreExistingRelease, terminalRelease } = yield* fromPromise(
      'Cannot load release command module',
      () => import('./subcommands.ts')
    )
    process.exitCode =
      command.kind === 'release'
        ? yield* terminalRelease(workspaceCommand, dependencies.workspaceLifecycle, command.taskId)
        : yield* terminalPreExistingRelease(
            workspaceCommand,
            dependencies.workspaceLifecycle,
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
    const { browserCommand } = yield* fromPromise(
      'Cannot load browser command module',
      () => import('./subcommands.ts')
    )
    process.exitCode = yield* browserCommand(
      options.browserArgs,
      options.dataHome ?? (yield* defaultDataHome)
    ).pipe(Effect.mapError(fromSubcommandError))
    return
  }

  const knownGit = new Map<string, GitRootIdentity>()
  const inspectCwd = (cwd: string): Effect.Effect<GitRootIdentity> => {
    const known = knownGit.get(cwd)
    return known === undefined
      ? Effect.tap(inspectGitRoot(cwd), info =>
          Effect.sync(() => {
            knownGit.set(cwd, info)
          })
        )
      : Effect.succeed(known)
  }
  const rootOf = (cwd: string): Effect.Effect<string | undefined> =>
    inspectCwd(cwd).pipe(Effect.map(info => info.root))
  const authorityRoot = dependencies.coordination?.namespacePath
  const launchCwd = yield* launchDirectory(options, rootOf, authorityRoot, initializedCwd => {
    knownGit.delete(initializedCwd)
  })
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
  const launchGit = yield* inspectCwd(launchCwd)
  const shouldPrefetchLifecycle =
    !options.diagnostics &&
    options.resume === undefined &&
    (options.task !== undefined || launchGit.root !== undefined)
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
      lifecycle: shouldPrefetchLifecycle ? Effect.asVoid(prepareLifecycle) : Effect.void,
      leasePrepare: options.diagnostics ? Effect.void : Effect.ignore(lease.prepare),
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
    const { chooseTask } = yield* fromPromise(
      'Cannot load task selection module',
      () => import('./subcommands.ts')
    )
    const choice = yield* chooseTask(
      taskWorkspaceCommand,
      yield* prepareLifecycle,
      (yield* rootOf(launchCwd)) ?? launchCwd,
      requestedTaskId,
      packageInfo.root
    ).pipe(Effect.mapError(fromSubcommandError))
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
  const sessionFile = sessions.getSessionFile()
  const sessionCwd =
    (resumedPath === undefined ? undefined : sessions.getHeader()?.cwd) ?? sessions.getCwd()
  const sessionGitRoot = yield* rootOf(sessionCwd)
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
    options.task === undefined &&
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
  const webReader = yield* makeLazyWebReader(dataHome, readerScope)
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
    formatUpdateNoticeText,
    inspectUpdateCheck,
    keptConversationGuidance,
    makeLeadProgramStatus,
    makeSessionEnd,
    makeTerminalModuleSource,
    makeUnboundHost,
    makeWorkspaceHost,
    publicationDestinationsLayer,
    refreshUpdateCheck,
    renderUpdateNoticeLines,
    sameConversation,
  } = sessionModules
  let effectiveCwd = sessionCwd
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
    const attached = attachment.value
    effectiveCwd = attached.binding.cwd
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
    const hostServices = publicationDestinationsLayer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))
    )
    workspaceHost = yield* makeWorkspaceHost({
      lifecycle: workspaceLifecycle,
      attachment: attached,
      dataHome,
      openSessionManager: (file, cwdOverride) =>
        api.SessionManager.open(file, sessionsPath, cwdOverride),
      onParkingChange: programStatus.changed,
    }).pipe(Effect.provide(hostServices))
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
      canResumeSession: targetSessionFile =>
        checkNonGitResumeTarget(targetSessionFile, gitRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, fs)
        ),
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
  if (unboundHost !== undefined && recordedMode === undefined)
    yield* Effect.sync(() => {
      sessions.appendCustomEntry('dev/mode', {
        mode: 'non-git',
      })
    })
  const terminalModule = makeTerminalModuleSource()
  const installationRoot = dependencies.coordination?.installationPath
  const updateCheck = options.probeRuntime
    ? { pending: undefined, due: false }
    : inspectUpdateCheck(dataHome, yield* Clock.currentTimeMillis, installationRoot)
  const pendingUpdate = updateCheck.pending
  let updateUi: ExtensionUIContext | undefined
  const hostParts =
    workspaceHost !== undefined && workspaceLifecycle !== undefined
      ? { workspaceHost, lifecycle: workspaceLifecycle }
      : {
          unboundHost:
            unboundHost ??
            makeUnboundHost({
              ...(authorityRoot === undefined ? {} : { authorityRoot }),
              dataHome,
              canResumeSession: targetSessionFile =>
                checkNonGitResumeTarget(targetSessionFile, gitRoot).pipe(
                  Effect.provideService(FileSystem.FileSystem, fs)
                ),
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
      terminalModule,
      programStatus,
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
      ...(workspaceHost === undefined ? { verifiedNonGitCwd: effectiveCwd } : {}),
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

  const activeClose =
    hostParts.workspaceHost === undefined
      ? hostParts.unboundHost.close
      : hostParts.workspaceHost.close
  const sessionProgram = Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(Effect.void, () => activeClose.pipe(Effect.orDie))
      const { runtime } = yield* Effect.acquireRelease(
        fromPromise('Cannot create Pi runtime', () =>
          api.createAgentSessionRuntime(createRuntimeFactory, {
            cwd: effectiveCwd,
            agentDir: globalPiAgentDir(),
            sessionManager: sessions,
          })
        ).pipe(
          Effect.map(created => {
            fenceRuntimeDisposal(created)
            const dispose = ending.parkPiDispose(created)
            workspaceHost?.bindRuntime(created)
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
          : {
              update: pendingUpdate,
              uiContext: () => updateUi,
              tui,
              formatUpdateNoticeText,
              renderUpdateNoticeLines,
            }
      )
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
    yield* Effect.sync(() => {
      try {
        process.chdir(returnCwd)
      } catch {}
    })
    if (workspaceHost !== undefined && workspaceLifecycle !== undefined) {
      const { binding } = workspaceHost.attachment
      const { delegatedCwds } = workspaceHost
      const activeHost = workspaceHost
      const activeLifecycle = workspaceLifecycle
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
            : Effect.promise(() => import('./quit-runtime.ts')).pipe(
                Effect.flatMap(({ sweepAtQuit }) =>
                  sweepAtQuit(activeLifecycle, {
                    anchorWorkspaceId: binding.workspaceId,
                    delegatedCwds,
                    occupiedPaths,
                    detached: activeHost.isDetached(),
                    proceed: interruption.proceed,
                    terminal: { hold: interruption.hold, module: terminalModule.current() },
                  })
                )
              )
        })
      )
    }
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
          return write(
            workspaceHost === undefined
              ? unboundQuitFailureNotice(exit.cause)
              : quitFailureNotice(workspaceHost.isDetached(), exit.cause)
          )
      }
    })
  )
}, Effect.scoped)

const LauncherServices = Layer.mergeAll(repositoryRootLayer, NodeFileSystem.layer, NodePath.layer)

const defaultWorkspaceLifecycle: Effect.Effect<WorkspaceLifecycle, LauncherError, Scope.Scope> =
  Effect.flatMap(
    fromPromise('Cannot load checkout lifecycle module', () => import('../workspace/lifecycle.ts')),
    ({ makeWorkspaceLifecycle }) => makeWorkspaceLifecycle()
  )

export const launch = (
  argv: readonly string[],
  dependencies: LauncherDependencies = { workspaceLifecycle: defaultWorkspaceLifecycle }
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
