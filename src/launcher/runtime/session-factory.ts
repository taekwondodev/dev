import { realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import type {
  AgentSessionRuntimeDiagnostic,
  AgentSessionServices,
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
  InlineExtension,
  LoadExtensionsResult,
  McpExtensionOptions,
  ProjectTrustContext,
} from '@earendil-works/pi-coding-agent'
import { BASH_QUIET_ENTRY, BASH_QUIET_EVENT, makeBashQuietMonitor } from '../../core/bash-quiet.ts'
import {
  createDevBashToolDefinition,
  TECA_HINT_ENTRY,
  USER_BASH_DONE_EVENT,
} from '../../core/bash-tool.ts'
import { createDevEditToolDefinition } from '../../core/edit-tool.ts'
import { READ_EXTENSION } from '../../core/integrated-tools.ts'
import { createDevReadExtension } from '../../core/read-tool.ts'
import { createDevWriteToolDefinition } from '../../core/write-tool.ts'
import { filterLegacyVisualExtensions } from '../../core/legacy-visual-packages.ts'
import { loadPiMcpInternals, loadPiProjectTrustResolver } from '../../core/pi-internals.ts'
import type { PiApi } from '../../core/pi-runtime.ts'
import type { LeadProgramStatus } from '../../core/program-status.ts'
import type { TecaSession } from '../../core/teca-client.ts'
import { hasAppleProjectMarkers } from '../../core/teca-client/helpers.ts'
import type { TerminalModuleSource } from '../../core/terminal-module.ts'
import type { SessionRenderer, WebReader } from '../../web/index.ts'
import { authorityPaths, taskArtifactsPath } from '../../workspace/authority-root.ts'
import type { WorkspaceAttachment } from '../../workspace/domain.ts'
import type { UnboundHost, WorkspaceHost, WorkspaceLifecycle } from '../../workspace/index.ts'
import { fromPromise, fromSync, LauncherError, toLauncherError } from './cli.ts'
import { gitRoot } from '../../core/git-discovery.ts'
import { globalPiAuthPath } from '../preferences.ts'
import {
  composeResources,
  prioritizeSkills,
  resourceSummary,
  type ComposedResources,
  type Profile,
} from '../profiles.ts'
import { resolveRepositoryTrust, withRepositoryTrust } from '../project-trust.ts'
import { createProviderExtensionForwarder } from './provider-forwarder.ts'
import type { createSessionGuard } from '../session-guard.ts'
import { createSlashGuardExtension, SLASH_GUARD_EXTENSION } from '../slash-guard.ts'
import type * as LauncherSessionModules from '../session-modules.ts'

export type RuntimeFactory = Parameters<PiApi['createAgentSessionRuntime']>[0]
type RuntimeFactoryOptions = Parameters<RuntimeFactory>[0]
type RuntimeFactoryResult = Awaited<ReturnType<RuntimeFactory>>
export type AgentRuntime = Awaited<ReturnType<PiApi['createAgentSessionRuntime']>>
type ModelRuntime = Awaited<ReturnType<PiApi['ModelRuntime']['create']>>
type SessionModel = Parameters<PiApi['createAgentSessionFromServices']>[0]['model']
type SessionThinkingLevel = Parameters<PiApi['createAgentSessionFromServices']>[0]['thinkingLevel']
export type SessionGuard = ReturnType<typeof createSessionGuard>
type NamedExtension = Extract<InlineExtension, { readonly factory: unknown }>
export type SessionManager = RuntimeFactoryOptions['sessionManager']
type SessionEntry = ReturnType<SessionManager['getEntries']>[number]
type CustomSessionEntry = Extract<SessionEntry, { type: 'custom' }>
type RuntimeFactoryServices = FileSystem.FileSystem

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
export const TECA_SANDBOX_GUIDANCE =
  'Shell commands (bash, work processes) run in an air-gapped macOS VM (teca) with no network egress. Local git (add, commit, checkout, branch, stash, rebase, reset) and configured-remote fetch/pull run directly in bash without host: true. Use read_url for public web pages/APIs and read/edit/write for host-only paths (task artifacts). Pass host: true only for git push/config/hooks/signing/interactive rebase -i, gh, or host-network commands (prompts user approval).'
export const BROAD_ROOT_NON_GIT_GUIDANCE =
  'This conversation started outside a Git repository in a broad directory where bash and work processes are disabled. You can read files anywhere, edit non-Git files, read web pages, and start read-only delegated agents. Write and edit calls cannot modify files inside a Git repository; ask the user to open dev inside that repository when they want to change a repository, or to run !<cmd> on the host / reopen dev inside a project directory for shell commands.'
export const TECA_IOS_SIMULATOR_GUIDANCE =
  'For iOS Simulator runs, wrap commands with `teca-sim run -- <cmd>` (exports `TECA_SIM_UDID`; add `--shared` for concurrent tests) and use `teca-sim build -- <xcodebuild args>` for cached Xcode builds.'
export const tecaSandboxGuidanceFor = (cwd: string): string =>
  hasAppleProjectMarkers(cwd)
    ? `${TECA_SANDBOX_GUIDANCE} ${TECA_IOS_SIMULATOR_GUIDANCE}`
    : TECA_SANDBOX_GUIDANCE

export type RuntimeParts = {
  readonly api: PiApi
  readonly packageRoot: string
  readonly packageVersion?: string
  readonly dataHome: string
  readonly profile: Profile
  readonly guard: SessionGuard
  readonly webReader: WebReader
  readonly webRenderer?: SessionRenderer
  readonly terminalModule: TerminalModuleSource
  readonly programStatus: LeadProgramStatus
  readonly sandbox?: TecaSession
  readonly sandboxMode?: 'teca' | 'no-sandbox' | 'broad-root'
  readonly processRefusal?: string
  readonly onUpdateUi?: (ui: ExtensionUIContext) => void
  readonly onPrewarmUi?: (ui: ExtensionUIContext) => void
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

export interface LaunchResources {
  readonly cwd: string
  readonly resources: ComposedResources
  readonly modelRuntime?: ModelRuntime
  readonly sessionModules?: typeof LauncherSessionModules
  readonly verifiedNonGitCwd?: string
}

export const profileFromSession = (sessions: SessionManager): string | undefined => {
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

export const modeFromSession = (sessions: SessionManager): 'non-git' | undefined => {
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

const canonicalDirPath = (path: string): string => {
  const resolved = resolve(path)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

export const checkNonGitResumeTarget = Effect.fnUntraced(function* (
  targetSessionFile: string,
  rootOf: (cwd: string) => Effect.Effect<string | undefined>,
  expectedNonGitCwd?: string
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
      if (
        expectedNonGitCwd !== undefined &&
        canonicalDirPath(headerCwd) !== canonicalDirPath(expectedNonGitCwd)
      )
        return {
          kind: 'refuse' as const,
          reason: `Quit and reopen dev inside ${headerCwd} to resume that conversation.`,
        }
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

export const validateDiagnostics = (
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

export const makeLazyWebReader = Effect.fnUntraced(function* (
  dataHome: string,
  readerScope: Scope.Scope
): Effect.fn.Return<{ readonly webReader: WebReader; readonly webRenderer: SessionRenderer }> {
  let readerLoaded = false
  let browserLoaded = false
  const browserRenderer = yield* Effect.cached(
    Effect.gen(function* () {
      const { makeSessionRenderer } = yield* Effect.promise(
        () => import('../../web/session-renderer.ts')
      )
      return yield* Scope.provide(readerScope)(makeSessionRenderer({ dataHome }))
    })
  )
  const renderShared: SessionRenderer['render'] = (url, maxHtmlChars) =>
    Effect.suspend(() => {
      browserLoaded = true
      return Effect.flatMap(browserRenderer, active => active.render(url, maxHtmlChars))
    })
  const endSharedBrowser = Effect.suspend(() =>
    browserLoaded ? Effect.flatMap(browserRenderer, active => active.endSession) : Effect.void
  )
  const reader = yield* Effect.cached(
    Effect.gen(function* () {
      const { makeWebReader } = yield* Effect.promise(() => import('../../web/reader.ts'))
      return yield* Scope.provide(readerScope)(
        makeWebReader({
          renderer: {
            render: renderShared,
            endSession: endSharedBrowser,
          },
        })
      )
    })
  )
  return {
    webReader: {
      read: (input, signal) =>
        Effect.suspend(() => {
          readerLoaded = true
          return Effect.flatMap(reader, active => active.read(input, signal))
        }),
      endSession: reason =>
        Effect.suspend(() =>
          readerLoaded
            ? Effect.flatMap(reader, active => active.endSession(reason))
            : endSharedBrowser
        ),
    },
    webRenderer: {
      render: renderShared,
      endSession: Effect.void,
    },
  }
})

const deduplicateDiagnostics = (
  diagnostics: readonly AgentSessionRuntimeDiagnostic[]
): AgentSessionRuntimeDiagnostic[] => {
  const seen = new Set<string>()
  return diagnostics.filter(diagnostic => {
    const key = `${diagnostic.type}\0${diagnostic.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const carriedModelSelection = (
  previousSession: RuntimeFactoryResult['session'] | undefined,
  modelRuntime: ModelRuntime
):
  | { readonly model: NonNullable<SessionModel>; readonly thinkingLevel: SessionThinkingLevel }
  | undefined => {
  if (previousSession === undefined || previousSession.model === undefined) return undefined
  const resolved = modelRuntime.getModel(previousSession.model.provider, previousSession.model.id)
  if (resolved === undefined || !modelRuntime.hasConfiguredAuth(resolved.provider)) return undefined
  return { model: resolved, thinkingLevel: previousSession.thinkingLevel }
}

const createRuntime = Effect.fnUntraced(function* (
  parts: RuntimeParts,
  runtimeOptions: RuntimeFactoryOptions,
  launched: LaunchResources | undefined,
  previousSession: RuntimeFactoryResult['session'] | undefined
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
  const { modelRuntime, sessionModules, visualUi } = yield* Effect.all(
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
          ? fromPromise(
              'Cannot load session runtime modules',
              () => import('../session-modules.ts')
            )
          : Effect.succeed(launched.sessionModules),
      visualUi: fromPromise('Cannot load visual UI modules', () => import('../../ui/index.ts')),
    },
    { concurrency: 'unbounded' }
  )
  const compaction = yield* sessionModules
    .createBackgroundCompaction(api, packageRoot, {
      terminalModule: parts.terminalModule.current,
    })
    .pipe(Effect.mapError(error => toLauncherError(error, 'Cannot load background compaction')))
  const codemodeOutputLimit =
    parts.sandbox === undefined
      ? sessionModules.codemodeOutputLimitExtension
      : sessionModules.createCodemodeOutputLimitExtension({ sandboxed: true })
  const providerForwarder = createProviderExtensionForwarder()
  let sessionServices: AgentSessionServices | undefined
  const work = yield* fromSync('Cannot create background-work extension', () =>
    sessionModules.createWorkExtension({
      dataHome,
      profile: profile.name,
      ...(parts.sandbox === undefined ? {} : { sandbox: parts.sandbox }),
      ...(parts.processRefusal === undefined ? {} : { processRefusal: parts.processRefusal }),
      host: {
        pi: {
          api,
          packageInfo: { root: packageRoot, version: parts.packageVersion ?? api.VERSION },
        },
        modelRuntime,
        profile,
        resources: { cwd, composed: resources },
        skills: {
          cwd,
          load: () => sessionServices?.resourceLoader.getSkills(),
        },
        codemode: {
          createCodemodeExtension: sessionModules.createCodemodeExtension,
          codemodeOutputLimit,
        },
        ...(parts.webRenderer === undefined ? {} : { webRenderer: parts.webRenderer }),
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
  const setBashQuietObserver =
    host.kind === 'unbound'
      ? host.unboundHost.setBashQuietObserver
      : host.workspaceHost.setBashQuietObserver
  let bashQuietApi: ExtensionAPI | undefined
  let bashQuietSessionId: string | undefined
  const bashQuietMonitor = makeBashQuietMonitor({
    onChange: commands => {
      if (bashQuietApi !== undefined && bashQuietSessionId !== undefined) {
        bashQuietApi.events.emit(BASH_QUIET_EVENT, {
          sessionId: bashQuietSessionId,
          commands,
        })
      }
      parts.programStatus.changed()
    },
    onObservation: observation => {
      try {
        bashQuietApi?.appendEntry(BASH_QUIET_ENTRY, observation)
      } catch {}
    },
  })
  const bashQuietExtension: NamedExtension = {
    name: 'dev:bash-quiet',
    factory: extensionApi => {
      bashQuietApi = extensionApi
      extensionApi.on('session_start', (_event, ctx) => {
        bashQuietSessionId = ctx.sessionManager.getSessionId()
        setBashQuietObserver(bashQuietMonitor.observer)
      })
      extensionApi.on('session_shutdown', () => {
        setBashQuietObserver(undefined)
        bashQuietMonitor.reset()
        if (bashQuietSessionId !== undefined) {
          extensionApi.events.emit(BASH_QUIET_EVENT, {
            sessionId: bashQuietSessionId,
            commands: [],
          })
        }
        bashQuietSessionId = undefined
        parts.programStatus.changed()
      })
    },
  }
  const mcpOptions: McpExtensionOptions | undefined =
    resolve(runtimeOptions.agentDir) === resolve(api.getAgentDir())
      ? undefined
      : yield* fromPromise('Cannot load Pi MCP internals', () =>
          loadPiMcpInternals(packageRoot)
        ).pipe(
          Effect.map(({ loadMcpConfig, McpOAuthCredentialStore, FileAuthStorageBackend }) => ({
            loadConfig: (ctx: ExtensionContext) =>
              loadMcpConfig({
                agentDir: runtimeOptions.agentDir,
                cwd: ctx.cwd,
                projectTrusted: ctx.isProjectTrusted(),
              }),
            credentials: new McpOAuthCredentialStore(
              new FileAuthStorageBackend(join(runtimeOptions.agentDir, 'mcp-auth.json')),
              runtimeOptions.agentDir
            ),
            logPath: join(runtimeOptions.agentDir, 'mcp.log'),
          }))
        )
  const lavagna = sessionModules.createLavagnaExtension({
    cwd,
    sandboxed: parts.sandbox !== undefined,
    getCropRootDir: () =>
      bound === undefined || attachment === undefined || attachment.binding.taskId === undefined
        ? undefined
        : taskArtifactsPath(authorityPaths(bound.lifecycle.root), attachment.binding.taskId),
    onActiveChange: parts.programStatus.changed,
  })
  const extensions: readonly NamedExtension[] = [
    {
      name: SLASH_GUARD_EXTENSION,
      factory: createSlashGuardExtension({
        terminalModule: parts.terminalModule.current,
        createWidget: visualUi.createSlashGuardWidget,
      }),
    },
    { name: sessionModules.BACKGROUND_COMPACTION_EXTENSION, factory: compaction.factory },
    { name: 'dev:session-guard', factory: guard.factory },
    {
      name: READ_EXTENSION,
      factory: createDevReadExtension(
        api,
        cwd,
        parts.sandbox !== undefined || parts.processRefusal !== undefined
          ? { sandboxed: true }
          : undefined
      ),
    },
    { name: sessionModules.WORK_EXTENSION, factory: work.factory },
    bashQuietExtension,
    hostExtension,
    {
      name: sessionModules.WEB_EXTENSION,
      factory: sessionModules.createWebExtension(webReader).factory,
    },
    {
      name: sessionModules.LAVAGNA_EXTENSION,
      factory: lavagna.factory,
    },
    {
      name: sessionModules.CODEMODE_EXTENSION,
      factory: sessionModules.createCodemodeExtension(api),
    },
    {
      name: sessionModules.MCP_EXTENSION,
      factory: api.createMcpExtension(mcpOptions),
      replaceable: true,
    },
    { name: 'dev:codemode-output-limit', factory: codemodeOutputLimit },
    ...visualUi.createVisualExtensions({
      api,
      terminalModule: parts.terminalModule.current,
      programStatus: parts.programStatus,
      ...(parts.sandboxMode === undefined ? {} : { sandboxMode: parts.sandboxMode }),
    }),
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
    ...(parts.onPrewarmUi === undefined
      ? []
      : [
          {
            name: 'dev:teca-prewarm-notice',
            factory: (pi: ExtensionAPI) => {
              pi.on('session_start', (_event, ctx) => {
                if (ctx.mode === 'tui') parts.onPrewarmUi?.(ctx.ui)
              })
            },
          },
        ]),
  ]
  let nonGitGuidance: readonly string[] = []
  if (bound === undefined) {
    nonGitGuidance =
      parts.processRefusal === undefined
        ? [sessionModules.NON_GIT_SESSION_GUIDANCE]
        : [BROAD_ROOT_NON_GIT_GUIDANCE]
  }
  const appendSystemPrompt = [
    profile.guidance,
    ...nonGitGuidance,
    ...(parts.sandbox === undefined ? [] : [tecaSandboxGuidanceFor(cwd)]),
  ]
  const services = yield* fromPromise('Cannot create Pi session services', () =>
    api.createAgentSessionServices({
      cwd,
      agentDir: runtimeOptions.agentDir,
      settingsManager,
      modelRuntime,
      resourceLoaderOptions: {
        packageCommandOutput: 'capture',
        appendSystemPrompt,
        extensionsOverride: loaded =>
          providerForwarder.record(filterLegacyVisualExtensions(loaded)),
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
          const resolveProjectTrusted = await loadPiProjectTrustResolver(packageRoot)
          return resolveProjectTrusted({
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
  const carried =
    runtimeOptions.sessionStartEvent?.reason === 'new'
      ? carriedModelSelection(previousSession, services.modelRuntime)
      : undefined
  const model = carried?.model ?? parts.model
  const result = yield* fromPromise('Cannot create Pi session', () =>
    api.createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent: runtimeOptions.sessionStartEvent,
      ...(model === undefined ? {} : { model }),
      ...(carried === undefined ? {} : { thinkingLevel: carried.thinkingLevel }),
      tools: ['+codemode'],
      customTools: [
        api.defineTool(
          createDevBashToolDefinition(api, cwd, {
            operations:
              host.kind === 'bound'
                ? host.workspaceHost.shellOperations
                : host.unboundHost.shellOperations,
            commandPrefix: settingsManager.getShellCommandPrefix(),
            terminalModule: parts.terminalModule.current,
            ...(parts.sandbox === undefined
              ? {}
              : {
                  host: {
                    operations:
                      host.kind === 'bound'
                        ? host.workspaceHost.hostShellOperations
                        : host.unboundHost.hostShellOperations,
                    approve: async (command, execCwd, ctx, signal) => {
                      const { requestHostBashApproval } =
                        await import('../../core/host-bash-prompt.ts')
                      return requestHostBashApproval({
                        command,
                        cwd: execCwd,
                        ctx,
                        packageRoot: parts.packageRoot,
                        signal,
                      })
                    },
                    onDone: () => {
                      parts.sandbox?.invalidateDirtyPaths()
                      bashQuietApi?.events.emit(USER_BASH_DONE_EVENT, undefined)
                    },
                  },
                  classifyHint: (output, command) =>
                    sessionModules.classifyTecaFailure(output, command, { role: 'lead' }),
                  onHint: hint => {
                    try {
                      bashQuietApi?.appendEntry(TECA_HINT_ENTRY, hint)
                    } catch {}
                  },
                }),
          })
        ),
        api.defineTool(
          createDevWriteToolDefinition(api, cwd, {
            operations:
              host.kind === 'unbound'
                ? host.unboundHost.writeOperations
                : host.workspaceHost.writeOperations,
          })
        ),
        api.defineTool(
          createDevEditToolDefinition(api, cwd, {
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
    parts.programStatus.observeActive(() => {
      const lavagnaActive = lavagna.activeStatus()
      if (lavagnaActive !== undefined) return lavagnaActive
      const quiet = bashQuietMonitor.quietCommands()
      if (quiet.length === 0) return undefined
      const label = quiet.map(item => item.command || 'bash').join(', ')
      return {
        state: 'blocked',
        message: `Quiet ${quiet.length === 1 ? 'command' : 'commands'}: ${label}`,
      }
    })
  })
  const settingsWarnings = services.settingsManager.drainErrors().map(({ scope, path, error }) => ({
    type: 'warning' as const,
    message: path
      ? `Invalid settings file ${path}: ${error.message}`
      : `Invalid ${scope} settings: ${error.message}`,
  }))
  const extensionWarnings = (services.resourceLoader.getExtensions().warnings ?? []).map(
    ({ path, warning }) => ({
      type: 'warning' as const,
      message: `Extension package "${path}": ${warning}`,
    })
  )
  const { modelFallbackMessage } = result
  const switchedModelWarning =
    modelFallbackMessage !== undefined && result.session.model !== undefined
      ? [{ type: 'warning' as const, message: modelFallbackMessage }]
      : []
  return {
    ...result,
    services,
    diagnostics: deduplicateDiagnostics([
      ...services.diagnostics,
      ...settingsWarnings,
      ...extensionWarnings,
      ...switchedModelWarning,
    ]),
  }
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
    let pendingInitialLaunch = launched
    let previousSession: RuntimeFactoryResult['session'] | undefined
    return runtimeOptions => {
      const first = pendingInitialLaunch
      pendingInitialLaunch = undefined
      return Effect.runPromiseWith(context)(
        createRuntime(parts, runtimeOptions, first, previousSession).pipe(
          Effect.tap(result =>
            Effect.sync(() => {
              previousSession = result.session
            })
          )
        )
      )
    }
  })
