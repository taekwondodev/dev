import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Scope from 'effect/Scope'
import type * as Pi from '@earendil-works/pi-coding-agent'

import {
  READ_ONLY_CHILD_TOOLS,
  SKILL_COMMAND,
  type AttemptId,
  type GenerationId,
  type SessionId,
  type TaskId,
  type WorkAccess,
} from '../domain.ts'
import { gitRoot, inspectGitRoot } from '../../core/git-discovery.ts'
import { globalPiAgentDir, globalPiAuthPath } from '../../launcher/preferences.ts'
import { createDevBashToolDefinition } from '../../core/bash-tool.ts'
import { createDevEditToolDefinition } from '../../core/edit-tool.ts'
import { createDevReadExtension } from '../../core/read-tool.ts'
import { createDevWriteToolDefinition } from '../../core/write-tool.ts'
import { loadPi, type PiApi } from '../../core/pi-runtime.ts'
import { hasAppleProjectMarkers, type TecaSession } from '../../core/teca-client.ts'
import { acquireRuntime } from '../../workspace/runtime-coordination.ts'
import {
  composeResources,
  loadCatalog,
  prioritizeSkills,
  type ComposedResources,
  type Profile,
} from '../../launcher/profiles.ts'
import type { WorkspaceGrant } from '../../workspace/domain.ts'
import { childWorkspaceExtension, type CheckChildWorkspace } from '../child-workspace.ts'
import {
  CODEMODE_EXTENSION,
  CODEMODE_TOOL,
  READ_EXTENSION,
  READ_URL_TOOL,
} from '../../core/integrated-tools.ts'
import {
  BACKGROUND_COMPACTION_EXTENSION,
  createBackgroundCompaction,
  fenceRuntimeDisposal,
} from '../../compaction/index.ts'
import {
  codemodeOutputLimitExtension,
  createCodemodeExtension,
} from '../../launcher/codemode-output-limit.ts'
import {
  createWebExtension,
  WEB_EXTENSION,
  type SessionRenderer,
  type SessionRendererOptions,
  type WebFetch,
  type WebReader,
} from '../../web/index.ts'
import { makeNativeWrites } from '../../workspace/native-write.ts'
import { makeTecaBashOperations } from '../../workspace/index.ts'
import { isWithin } from '../../workspace/paths.ts'
import { RUN_CANCELLED } from '../model-text.ts'
import { createReviewGitTool } from './git-inspect.ts'
import {
  ChildError,
  fail,
  makeChildProcessTracker,
  toChildError,
  type ChildLogSink,
  type ChildProcessTracker,
} from './process-tracker.ts'

export interface ChildRequest {
  readonly dataHome: string
  readonly cwd: string
  readonly profile: string
  readonly sessionDir: string
  readonly access: WorkAccess
  readonly workspace?: WorkspaceGrant
  readonly authorityRoot: string
  readonly prompt: string
  readonly skill?: string
  readonly continueSessionFile?: string
  readonly owner: {
    readonly sessionId: SessionId
    readonly taskId: TaskId
    readonly attemptId: AttemptId
    readonly generation: GenerationId
  }
  readonly model?: string
  readonly effort?: string
}

export interface LoadedPiInfo {
  readonly api: PiApi
  readonly packageInfo: {
    readonly root: string
    readonly version: string
  }
}

export interface AgentHost {
  readonly pi?: LoadedPiInfo
  readonly modelRuntime?: Pi.ModelRuntime
  readonly providerExtensions?: (childRuntime: Pi.ExtensionRuntime) => readonly Pi.Extension[]
  readonly profile?: Profile
  readonly resources?: {
    readonly cwd: string
    readonly composed: ComposedResources
  }
  readonly skills?: {
    readonly cwd: string
    readonly load: () =>
      | ReturnType<Pi.AgentSessionServices['resourceLoader']['getSkills']>
      | undefined
  }
  readonly codemode?: {
    readonly createCodemodeExtension: typeof createCodemodeExtension
    readonly codemodeOutputLimit: Pi.ExtensionFactory
  }
  readonly fetch?: WebFetch
  readonly webRenderer?: SessionRenderer
  readonly browserOptions?: Omit<SessionRendererOptions, 'dataHome'>
  readonly createModelRuntime?: (
    pi: LoadedPiInfo,
    request: ChildRequest
  ) => Effect.Effect<Pi.ModelRuntime, ChildError>
  readonly installationPath?: (request: ChildRequest) => string
  readonly sandbox?: TecaSession
}

export interface ChildRunOptions {
  readonly host?: AgentHost
  readonly signal?: AbortSignal
  readonly checkWorkspace: CheckChildWorkspace
  readonly logs?: ChildLogSink
  readonly processes?: ChildProcessTracker
}

interface Resources {
  readonly skillPaths: readonly string[]
  readonly provenance: readonly {
    readonly source: string
    readonly path: string
    readonly precedence: number
  }[]
  readonly guidance: string
  readonly soulPath: string
}

type ContextUsage = ReturnType<Pi.AgentSession['getContextUsage']>

export interface Telemetry {
  readonly usage?: {
    readonly input: number
    readonly output: number
    readonly cacheRead: number
    readonly cacheWrite: number
    readonly total: number
    readonly cost: number
    readonly userMessages: number
    readonly assistantMessages: number
    readonly toolCalls: number
    readonly toolResults: number
  }
  readonly context?: ContextUsage
}

interface ResourceContext {
  readonly packageVersion: string
  readonly cwd: string
  readonly access: WorkAccess
  readonly profile: string
  readonly resources: Resources['provenance']
  readonly invokedSkill?: { readonly name: string; readonly path: string }
  readonly tools: readonly string[]
}

interface InitialPrompt {
  readonly text: string
  readonly skill?: Pi.Skill
}

export interface ChildState {
  request?: ChildRequest
  session?: Pi.AgentSession
  runtime?: Pi.AgentSessionRuntime
  managed: boolean
  telemetry?: Telemetry
  model?: string
  effort?: Pi.AgentSession['thinkingLevel']
  sessionFile?: string
  shutdownError?: ChildError
  abortPromise?: Promise<void>
}

export interface SessionOutcome {
  readonly text: string
  readonly error?: string
}

const requestCwdNotDirectoryText = (cwd: string): string =>
  `request.cwd must be an existing directory: ${cwd}`

export const prepareRequest = Effect.fn('prepareRequest')(function* (
  request: ChildRequest,
  checkWorkspace: CheckChildWorkspace,
  signal: AbortSignal | undefined
) {
  if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
  const fs = yield* FileSystem.FileSystem
  const cwdExists = yield* fs.exists(request.cwd).pipe(Effect.mapError(toChildError))
  if (request.workspace === undefined) {
    if (request.access !== 'read-only')
      return yield* new ChildError({
        message: 'Delegated write agents require a Git repository',
      })
  } else if (
    request.workspace.cwd !== request.cwd ||
    request.workspace.access !== (request.access === 'write' ? 'write' : 'read')
  )
    return yield* new ChildError({ message: 'Request does not match checkout permissions' })
  yield* checkWorkspace('read').pipe(Effect.mapError(toChildError))
  if (!cwdExists)
    return yield* new ChildError({
      message: requestCwdNotDirectoryText(request.cwd),
    })
  const cwdInfo = yield* fs.stat(request.cwd).pipe(Effect.mapError(toChildError))
  if (cwdInfo.type !== 'Directory')
    return yield* new ChildError({
      message: requestCwdNotDirectoryText(request.cwd),
    })
  yield* fs
    .makeDirectory(request.dataHome, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(toChildError))
  yield* fs
    .makeDirectory(request.sessionDir, { recursive: true, mode: 0o700 })
    .pipe(Effect.mapError(toChildError))
  return request
})

function modelReference(model: { readonly provider: string; readonly id: string }): string {
  return `${model.provider}/${model.id}`
}

function resolveExplicitModel(modelReferenceText: string, modelRuntime: Pi.ModelRuntime) {
  const available = [...modelRuntime.getModels()]
  if (
    !modelReferenceText.includes('/') ||
    modelReferenceText.startsWith('/') ||
    modelReferenceText.endsWith('/')
  )
    fail(`Invalid model "${modelReferenceText}". Use the exact provider/model-id form.`)
  const matches = available.filter(model => modelReference(model) === modelReferenceText)
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) fail(`Model "${modelReferenceText}" is ambiguous across supported models`)
  fail(`Unsupported model "${modelReferenceText}". Use an exact supported provider/model-id.`)
}

const resolveInitialPrompt = Effect.fn('resolveInitialPrompt')(function* (
  session: Pi.AgentSession,
  name: string | undefined,
  prompt: string
): Effect.fn.Return<InitialPrompt, ChildError, FileSystem.FileSystem> {
  if (name === undefined) return { text: prompt }
  const skill = session.resourceLoader.getSkills().skills.find(candidate => candidate.name === name)
  if (skill === undefined)
    return yield* new ChildError({
      message: `Skill "${name}" is unavailable; no model request was made`,
    })
  const fs = yield* FileSystem.FileSystem
  yield* fs.access(skill.filePath, { readable: true }).pipe(
    Effect.mapError(
      cause =>
        new ChildError({
          message: `Skill "${name}" is unreadable at ${skill.filePath}; no model request was made`,
          cause,
        })
    )
  )
  if (session.extensionRunner.getCommand(`skill:${name}`) !== undefined)
    return yield* new ChildError({
      message: `An extension command named "skill:${name}" would run instead of the skill; no model request was made`,
    })
  const text = prompt.trim()
  return {
    text: text === '' ? `${SKILL_COMMAND}${name}` : `${SKILL_COMMAND}${name} ${text}`,
    skill,
  }
})

const escapeRegExp = (text: string): string =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)

function assignedSkills(request: ChildRequest, skills: readonly Pi.Skill[]): Pi.Skill[] {
  return skills.filter(
    skill =>
      skill.name === request.skill ||
      (request.prompt.includes(skill.name) &&
        new RegExp(`(^|[^\\w-])${escapeRegExp(skill.name)}(?![\\w-])`).test(request.prompt))
  )
}

const canonicalChildPath = (path: string): string => {
  const resolved = resolve(path)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

const TECA_CHILD_SANDBOX_GUIDANCE =
  'Shell commands run inside an air-gapped macOS VM (teca) with no network egress. Local git (add, commit, checkout, branch, stash, rebase, reset) and configured-remote fetch/pull run directly in bash. Use read_url for public web pages/docs/APIs; report git push/config/hooks/signing/rebase -i or host-network needs back to the parent conversation so the user can run them on the host.'
const TECA_CHILD_IOS_SIMULATOR_GUIDANCE =
  'For iOS Simulator runs, wrap commands with `teca-sim run -- <cmd>` (exports `TECA_SIM_UDID`; add `--shared` for concurrent tests) and use `teca-sim build -- <xcodebuild args>` for cached Xcode builds.'

export function childBrief(
  request: Pick<ChildRequest, 'access'>,
  includeGitInspect = true
): string {
  const readTools = includeGitInspect
    ? READ_ONLY_CHILD_TOOLS
    : READ_ONLY_CHILD_TOOLS.filter(name => name !== 'git_inspect')
  const inspection = [...readTools, READ_URL_TOOL, CODEMODE_TOOL].join(', ')
  const access =
    request.access === 'read-only'
      ? `Read-only. Use only ${inspection}.`
      : 'You may edit files. Change only what the assignment requires.'
  return [
    'You are a delegated agent with one assignment.',
    access,
    'Filter or slice inside codemode scripts instead of returning whole raw files.',
    'Do not delegate or start other agents.',
    'If you cannot ask the user, do not assume approval.',
  ].join('\n')
}

function makeContext(
  request: ChildRequest,
  packageInfo: { readonly version: string },
  resources: Resources,
  invokedSkill: Pi.Skill | undefined,
  session: Pi.AgentSession
): ResourceContext {
  return {
    packageVersion: packageInfo.version,
    cwd: request.cwd,
    access: request.access,
    profile: request.profile,
    resources: resources.provenance,
    ...(invokedSkill === undefined
      ? {}
      : { invokedSkill: { name: invokedSkill.name, path: invokedSkill.filePath } }),
    tools: session.getActiveToolNames(),
  }
}

let cachedPi: LoadedPiInfo | undefined

const loadPiOnce = (
  host: AgentHost | undefined
): Effect.Effect<LoadedPiInfo, ChildError, FileSystem.FileSystem> => {
  if (host?.pi !== undefined) return Effect.succeed(host.pi)
  if (cachedPi !== undefined) return Effect.succeed(cachedPi)
  return loadPi.pipe(
    Effect.tap(loaded =>
      Effect.sync(() => {
        cachedPi = loaded
      })
    ),
    Effect.mapError(toChildError)
  )
}

const makeLazyChildWebReader = Effect.fnUntraced(function* (options: {
  readonly dataHome: string
  readonly webRenderer?: SessionRenderer
  readonly browserOptions?: Omit<SessionRendererOptions, 'dataHome'>
  readonly fetch?: WebFetch
  readonly readerScope: Scope.Scope
}): Effect.fn.Return<WebReader> {
  let used = false
  let browserUsed = false
  const browserRenderer = yield* Effect.cached(
    Effect.gen(function* () {
      const { makeSessionRenderer } = yield* Effect.promise(
        () => import('../../web/session-renderer.ts')
      )
      return yield* Scope.provide(options.readerScope)(
        makeSessionRenderer({
          ...options.browserOptions,
          dataHome: options.dataHome,
        })
      )
    })
  )
  const shared = options.browserOptions === undefined ? options.webRenderer : undefined
  const reader = yield* Effect.cached(
    Effect.gen(function* () {
      const { makeWebReader } = yield* Effect.promise(() => import('../../web/reader.ts'))
      return yield* Scope.provide(options.readerScope)(
        makeWebReader({
          renderer:
            shared === undefined
              ? {
                  render: (url, maxHtmlChars) =>
                    Effect.suspend(() => {
                      browserUsed = true
                      return Effect.flatMap(browserRenderer, active =>
                        active.render(url, maxHtmlChars)
                      )
                    }),
                  endSession: Effect.suspend(() =>
                    browserUsed
                      ? Effect.flatMap(browserRenderer, active => active.endSession)
                      : Effect.void
                  ),
                }
              : {
                  render: shared.render,
                  endSession: Effect.void,
                },
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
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

export const acquireSession = Effect.fn('acquireSession')(function* (
  state: ChildState,
  request: ChildRequest,
  options: ChildRunOptions
) {
  const { host, signal, checkWorkspace, logs, processes } = options
  if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
  const { lease, loaded, profile } = yield* Effect.all(
    {
      lease: acquireRuntime(request.dataHome, {
        namespacePath: request.authorityRoot,
        ...(host?.installationPath === undefined
          ? {}
          : { installationPath: host.installationPath(request) }),
      }).pipe(Effect.mapError(toChildError)),
      loaded: loadPiOnce(host),
      profile:
        host?.profile !== undefined && host.profile.name === request.profile
          ? Effect.succeed(host.profile)
          : loadCatalog.pipe(
              Effect.flatMap(catalog => catalog.load(request.profile)),
              Effect.mapError(toChildError)
            ),
    },
    { concurrency: 'unbounded' }
  )
  const readerScope = yield* Effect.scope
  const projectGitRoot =
    request.workspace === undefined ? yield* gitRoot(request.cwd) : request.workspace.checkout
  const settingsManager = yield* Effect.try({
    try: () =>
      loaded.api.SettingsManager.create(request.cwd, globalPiAgentDir(), {
        projectTrusted: false,
      }),
    catch: toChildError,
  })
  const sandbox = host?.sandbox
  const useChildSandbox = request.access === 'write' && sandbox !== undefined
  const attachTarget = request.workspace?.cwd ?? request.cwd
  let effectiveSandbox: TecaSession | undefined
  if (useChildSandbox) {
    const primaryCanon = canonicalChildPath(sandbox.primaryWorkspace)
    const targetCanon = canonicalChildPath(attachTarget)
    if (isWithin(primaryCanon, targetCanon)) {
      effectiveSandbox = sandbox
    } else {
      const [targetGit, primaryGit] = yield* Effect.all(
        [inspectGitRoot(targetCanon), inspectGitRoot(primaryCanon)],
        { concurrency: 'unbounded' }
      )
      if (
        targetGit.root !== undefined &&
        canonicalChildPath(targetGit.identity) === canonicalChildPath(primaryGit.identity)
      ) {
        effectiveSandbox = sandbox
        yield* Effect.tryPromise({
          try: () => sandbox.attachWorktree(attachTarget),
          catch: toChildError,
        })
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => sandbox.detachWorktree(attachTarget).catch(() => undefined))
        )
      } else {
        const { makeTecaSession } = yield* Effect.tryPromise({
          try: () => import('../../core/teca-client.ts'),
          catch: toChildError,
        })
        const childSandbox = makeTecaSession({ workspace: attachTarget })
        childSandbox.startPrewarm()
        effectiveSandbox = childSandbox
        yield* Effect.addFinalizer(() =>
          Effect.promise(() => childSandbox.close().catch(() => undefined))
        )
      }
    }
  }
  const nativeWrites = makeNativeWrites({
    runPromise: Effect.runPromise,
    onError: message => logs?.writeStderr(`${message}\n`),
    onWriteComplete: path => {
      effectiveSandbox?.recordDirtyPath(attachTarget, path)
    },
  })
  const resolveModelRuntime = () => {
    if (host?.createModelRuntime !== undefined) return host.createModelRuntime(loaded, request)
    if (host?.modelRuntime !== undefined) return Effect.succeed(host.modelRuntime)
    return Effect.tryPromise({
      try: () => loaded.api.ModelRuntime.create({ authPath: globalPiAuthPath() }),
      catch: toChildError,
    })
  }
  const sameProfile = host?.profile !== undefined && host.profile.name === request.profile
  const reusedResources =
    sameProfile && host.resources?.cwd === request.cwd ? host.resources.composed : undefined
  const reusedSkills =
    sameProfile && host.skills?.cwd === request.cwd ? host.skills.load() : undefined
  const { resources, modelRuntime, compaction, webReader } = yield* Effect.all(
    {
      resources:
        reusedResources === undefined
          ? composeResources({
              cwd: request.cwd,
              gitRoot: projectGitRoot,
              profile,
            }).pipe(Effect.mapError(toChildError))
          : Effect.succeed(reusedResources),
      modelRuntime: resolveModelRuntime(),
      compaction: createBackgroundCompaction(loaded.api, loaded.packageInfo.root, {
        interactive: false,
      }).pipe(Effect.mapError(toChildError)),
      webReader: makeLazyChildWebReader({
        dataHome: request.dataHome,
        ...(host?.webRenderer === undefined ? {} : { webRenderer: host.webRenderer }),
        ...(host?.browserOptions === undefined ? {} : { browserOptions: host.browserOptions }),
        ...(host?.fetch === undefined ? {} : { fetch: host.fetch }),
        readerScope,
      }),
    },
    { concurrency: 'unbounded' }
  )
  const codemodeOutputLimit = host?.codemode?.codemodeOutputLimit ?? codemodeOutputLimitExtension
  const makeCodemodeExtension = host?.codemode?.createCodemodeExtension ?? createCodemodeExtension
  if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
  const providerExtensionsFor = host?.providerExtensions
  const includeGitInspect = request.access === 'read-only' && projectGitRoot !== undefined
  const services = yield* Effect.tryPromise({
    try: () =>
      loaded.api.createAgentSessionServices({
        cwd: request.cwd,
        agentDir: globalPiAgentDir(),
        modelRuntime,
        settingsManager,
        resourceLoaderOptions: {
          noExtensions: true,
          noThemes: true,
          noPromptTemplates: true,
          ...(reusedSkills === undefined ? {} : { noSkills: true }),
          appendSystemPrompt: [
            resources.guidance,
            childBrief(request, includeGitInspect),
            ...(useChildSandbox
              ? [
                  TECA_CHILD_SANDBOX_GUIDANCE,
                  ...(hasAppleProjectMarkers(request.cwd)
                    ? [TECA_CHILD_IOS_SIMULATOR_GUIDANCE]
                    : []),
                ]
              : []),
          ].filter(Boolean),
          skillsOverride: base => {
            if (reusedSkills !== undefined) {
              return {
                ...reusedSkills,
                skills: assignedSkills(request, reusedSkills.skills),
              }
            }
            const prioritized = prioritizeSkills(
              {
                loadSkills: loaded.api.loadSkills,
                cwd: request.cwd,
                agentDir: globalPiAgentDir(),
                skillPaths: resources.prioritySkillPaths,
              },
              base
            )
            return { ...prioritized, skills: assignedSkills(request, prioritized.skills) }
          },
          ...(providerExtensionsFor === undefined
            ? {}
            : {
                extensionsOverride: base => {
                  const extra = providerExtensionsFor(base.runtime)
                  return extra.length === 0
                    ? base
                    : { ...base, extensions: [...base.extensions, ...extra] }
                },
              }),
          extensionFactories: [
            { name: BACKGROUND_COMPACTION_EXTENSION, factory: compaction.factory },
            {
              name: READ_EXTENSION,
              factory: createDevReadExtension(
                loaded.api,
                request.cwd,
                useChildSandbox ? { sandboxed: true } : undefined
              ),
            },
            {
              name: 'dev:child-workspace',
              factory: childWorkspaceExtension(
                request.workspace === undefined
                  ? { kind: 'unbound', hasGit: projectGitRoot !== undefined }
                  : { kind: 'bound', grant: request.workspace },
                request.authorityRoot,
                nativeWrites,
                checkWorkspace
              ),
            },
            { name: WEB_EXTENSION, factory: createWebExtension(webReader).factory },
            {
              name: CODEMODE_EXTENSION,
              factory: makeCodemodeExtension(loaded.api, { models: false }),
            },
            { name: 'dev:codemode-output-limit', factory: codemodeOutputLimit },
          ],
        },
      }),
    catch: toChildError,
  })
  if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
  const startupErrors = services.diagnostics.filter(diagnostic => diagnostic.type === 'error')
  if (startupErrors.length > 0)
    return yield* new ChildError({
      message: startupErrors.map(diagnostic => diagnostic.message).join('; '),
    })
  const requestedModel = request.model
  const explicitModel =
    requestedModel === undefined
      ? undefined
      : yield* Effect.try({
          try: () => resolveExplicitModel(requestedModel, services.modelRuntime),
          catch: toChildError,
        })
  const sessionManager = yield* lease
    .creating(
      Effect.gen(function* () {
        const manager = yield* Effect.try({
          try: () =>
            request.continueSessionFile === undefined
              ? loaded.api.SessionManager.create(request.cwd, request.sessionDir)
              : loaded.api.SessionManager.open(
                  request.continueSessionFile,
                  request.sessionDir,
                  request.cwd
                ),
          catch: toChildError,
        })
        const path = manager.getSessionFile()
        if (path === undefined)
          return yield* new ChildError({ message: 'Pi did not assign a history file' })
        yield* lease.protect({ path, sessionId: manager.getSessionId() })
        return manager
      })
    )
    .pipe(Effect.mapError(toChildError))
  const tracker = processes ?? makeChildProcessTracker()
  const childBashOperations =
    effectiveSandbox === undefined
      ? tracker.operations
      : makeTecaBashOperations(effectiveSandbox, { role: 'child' })
  let accessTools: ReturnType<typeof loaded.api.defineTool>[]
  if (includeGitInspect) accessTools = [createReviewGitTool(request.cwd, logs, tracker)]
  else if (request.access === 'read-only') accessTools = []
  else
    accessTools = [
      loaded.api.defineTool(
        createDevBashToolDefinition(loaded.api, request.cwd, {
          operations: childBashOperations,
          commandPrefix: settingsManager.getShellCommandPrefix(),
        })
      ),
      loaded.api.defineTool(
        createDevWriteToolDefinition(loaded.api, request.cwd, {
          operations: nativeWrites.writeOperations,
        })
      ),
      loaded.api.defineTool(
        createDevEditToolDefinition(loaded.api, request.cwd, {
          operations: nativeWrites.editOperations,
        })
      ),
    ]
  const customTools = accessTools
  const readOnlyTools = includeGitInspect
    ? READ_ONLY_CHILD_TOOLS
    : READ_ONLY_CHILD_TOOLS.filter(name => name !== 'git_inspect')
  const tools =
    request.access === 'read-only'
      ? [...readOnlyTools, READ_URL_TOOL, CODEMODE_TOOL]
      : [`+${CODEMODE_TOOL}`]
  const created = yield* Effect.tryPromise({
    try: () =>
      loaded.api.createAgentSessionFromServices({
        services,
        sessionManager,
        model: explicitModel,
        tools,
        customTools: customTools.length === 0 ? undefined : customTools,
      }),
    catch: toChildError,
  })
  const { session } = created
  state.session = session
  compaction.bindSession(session)
  const { sessionFile } = session
  if (!sessionFile) return yield* new ChildError({ message: 'Pi did not create a history file' })
  state.sessionFile = sessionFile
  yield* Effect.tryPromise({
    try: () => session.bindExtensions({ mode: 'json' }),
    catch: toChildError,
  })
  const runtime = yield* Effect.try({
    try: () =>
      new loaded.api.AgentSessionRuntime(session, services, async () => {
        throw new Error('Delegated agents cannot replace their conversation')
      }),
    catch: toChildError,
  })
  state.runtime = runtime
  fenceRuntimeDisposal(runtime)
  const { model } = session
  if (!model) return yield* new ChildError({ message: 'Pi did not select a model for this run' })
  const modelText = modelReference(model)
  state.model = modelText
  const initialEffort = session.thinkingLevel
  state.effort = initialEffort
  if (request.effort !== undefined) {
    const effort = session.getAvailableThinkingLevels().find(level => level === request.effort)
    if (effort === undefined)
      return yield* new ChildError({
        message: `Unsupported effort "${request.effort}" for ${modelText}`,
      })
    session.setThinkingLevel(effort)
    state.effort = session.thinkingLevel
  }
  const initialPrompt = yield* resolveInitialPrompt(session, request.skill, request.prompt)
  const resourceContext = makeContext(
    request,
    loaded.packageInfo,
    resources,
    initialPrompt.skill,
    session
  )
  return {
    session,
    runtime,
    initialPrompt,
    resourceContext,
    modelText,
    initialEffort,
    sessionFile,
  }
})
