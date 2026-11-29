import './compile-cache-adoption.ts'
import { spawn } from 'node:child_process'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from 'node:path'

import * as NodeServices from '@effect/platform-node/NodeServices'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import type * as Pi from '@earendil-works/pi-coding-agent'

import {
  GenerationId,
  OrbReaderSchema,
  READ_ONLY_CHILD_TOOLS,
  SKILL_COMMAND,
  SessionId,
  TaskId,
  type OrbReturn,
} from './work-domain.ts'
import { globalPiAgentDir, globalPiAuthPath } from './preferences.ts'
import { authorityPaths, taskArtifactsPath } from './workspace-authority-root.ts'
import { isMainEntry } from './installation-root.ts'
import { loadPi } from './pi-runtime.ts'
import { acquireRuntime } from './runtime-coordination.ts'
import type { ChildMessage, ChildResultMessage } from './work-protocol.ts'
import { composeResources, loadCatalog } from './profiles.ts'
import { AbsolutePath, WorkspaceGrantSchema } from './workspace-domain.ts'
import { checkChildWorkspace, childWorkspaceExtension } from './work-child-workspace.ts'
import { requestBrowserOwner } from './work-child-browser.ts'
import type { AddressResolver } from './web-network.ts'
import { CODEMODE_TOOL, READ_URL_TOOL } from './integrated-tools.ts'
import { makeNativeWrites } from './workspace-native-write.ts'
import { errorText, redactSecrets } from './error-text.ts'
import {
  initialActivity,
  liveLevel,
  makeActivitySender,
  reduceActivity,
} from './work-child-activity.ts'
import {
  acquireCoordinatorLink,
  coordinate,
  coordinatorWaitGuard,
  createCoordinatorWorkTool,
  type CoordinatorLink,
} from './work-child-coordination.ts'
import { RUN_CANCELLED } from './work-model-text.ts'

export class ChildError extends Schema.TaggedError<ChildError, { readonly brand: unique symbol }>()(
  'ChildError',
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {}

const ACCESS_MODES = ['read-only', 'write'] as const
type AccessMode = (typeof ACCESS_MODES)[number]

const REVIEW_OPERATIONS = ['status', 'diff', 'staged-diff', 'log', 'show', 'files'] as const

const optionalText = (description: string) =>
  Schema.optionalKey(Schema.String.annotate({ description }))

const GitInspectInput = Schema.Struct({
  operation: Schema.Literals(REVIEW_OPERATIONS).annotate({
    description:
      'status; diff: unstaged, or working tree against ref; staged-diff; log; show: commit, or file as ref:path; files: tracked.',
  }),
  path: optionalText('Limit to this repository-relative path.'),
  ref: optionalText(
    'Commit, branch or range like main..HEAD. Required for show; else diff base or log start.'
  ),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })).annotate({
      description: 'Log entries, default 20.',
    })
  ),
})
const gitInspectParameters = Schema.toJsonSchemaDocument(GitInspectInput, {
  onExcessProperty: 'error',
}).schema
const decodeGitInspectInput = Schema.decodeUnknownResult(GitInspectInput)

const MAX_GIT_OUTPUT = 64 * 1024
const FILES_INSTEAD_OF_PATCH = `The patch is larger than ${MAX_GIT_OUTPUT / 1024} KB. Its changed files follow as added lines, removed lines and path. Pass path to read one file's patch.`
const CHANGED_FILE = /^(?:\d+|-)\t(?:\d+|-)\t/
const PROGRESS_INTERVAL_MS = 1000
const SAFE_GIT_OPTIONS = [
  '--no-pager',
  '--no-optional-locks',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'diff.external=',
  '-c',
  'credential.helper=',
  '-c',
  'protocol.allow=never',
] as const

const sourceRepositoryOf = (checkout: string | undefined): string | undefined => {
  if (checkout === undefined) return undefined
  try {
    const dotGit = join(checkout, '.git')
    if (!lstatSync(dotGit).isFile()) return undefined
    const pointer = /^gitdir:\s*([^\r\n]+)(?:\r?\n)?$/
      .exec(readFileSync(dotGit, 'utf8'))?.[1]
      ?.trim()
    if (pointer === undefined) return undefined
    const admin = resolvePath(checkout, pointer)
    const commonPointer = readFileSync(join(admin, 'commondir'), 'utf8').trim()
    const common = realpathSync(resolvePath(admin, commonPointer))
    return basename(common) === '.git' ? dirname(common) : undefined
  } catch {
    return undefined
  }
}

const OwnerAttemptId = Schema.NonEmptyString.pipe(Schema.brand('dev/child/AttemptId'))

export const ChildRequestEnvelope = Schema.Struct({
  dataHome: AbsolutePath,
  cwd: AbsolutePath,
  profile: Schema.NonEmptyString,
  sessionDir: AbsolutePath,
  access: Schema.Literals(ACCESS_MODES),
  workspace: WorkspaceGrantSchema,
  authorityRoot: AbsolutePath,
  prompt: Schema.String,
  skill: Schema.optional(Schema.NonEmptyString),
  coordinate: Schema.optional(Schema.Boolean),
  owner: Schema.Struct({
    sessionId: SessionId,
    taskId: TaskId,
    attemptId: OwnerAttemptId,
    generation: GenerationId,
  }),
  model: Schema.optional(Schema.NonEmptyString),
  effort: Schema.optional(Schema.NonEmptyString),
  orb: Schema.optional(OrbReaderSchema),
})

export type ChildRequest = typeof ChildRequestEnvelope.Type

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

type SessionMessage = Pi.AgentSession['messages'][number]
type AssistantMessage = Extract<SessionMessage, { role: 'assistant' }>
type ContextUsage = ReturnType<Pi.AgentSession['getContextUsage']>

interface Telemetry {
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
  readonly access: AccessMode
  readonly profile: string
  readonly resources: Resources['provenance']
  readonly invokedSkill?: { readonly name: string; readonly path: string }
  readonly tools: readonly string[]
}

type ChildEmitter = (message: ChildMessage) => Promise<void>
type LoadedPi = Effect.Success<typeof loadPi>
export interface ChildServeOptions {
  readonly modelRuntime?: (
    pi: LoadedPi,
    request: ChildRequest
  ) => Effect.Effect<Pi.ModelRuntime, ChildError>
  readonly resolveAddress?: AddressResolver
  readonly installationPath?: (request: ChildRequest) => string
}
interface ChildRunOptions extends ChildServeOptions {
  readonly signal?: AbortSignal
}

interface InitialPrompt {
  readonly text: string
  readonly skill?: Pi.Skill
}

interface ChildState {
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
  orbReturn?: OrbReturn
}

interface GitCapture {
  readonly chunks: Buffer[]
  bytes: number
  truncated: boolean
}

export interface GitCommand {
  readonly file: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
}

export type GitRunner = (
  args: readonly string[],
  env: Readonly<Record<string, string>>
) => GitCommand

interface GitRequest {
  readonly args: readonly string[]
  readonly changedFiles?: readonly string[]
}

interface GitResult {
  readonly error?: unknown
  readonly stdout: string
  readonly stderr: string
  readonly truncated: boolean
}

interface SessionOutcome {
  readonly text: string
  readonly error?: string
}

function errorMessage(error: unknown): string {
  return redactSecrets(errorText(error))
}

function toChildError(error: unknown): ChildError {
  return error instanceof ChildError
    ? error
    : new ChildError({ message: errorMessage(error), cause: error })
}

function fail(message: string): never {
  throw new ChildError({ message })
}

const requestCwdNotDirectoryText = (cwd: string): string =>
  `request.cwd must be an existing directory: ${cwd}`

const validateRequest = Effect.fn('validateRequest')(function* (raw: unknown) {
  const request = yield* Schema.decodeUnknownEffect(ChildRequestEnvelope)(raw).pipe(
    Effect.mapError(
      cause =>
        new ChildError({
          message:
            Predicate.isObject(raw) && !Array.isArray(raw)
              ? 'request is invalid'
              : 'request must be an object',
          cause,
        })
    )
  )
  const fs = yield* FileSystem.FileSystem
  const cwdExists = yield* fs.exists(request.cwd).pipe(Effect.mapError(toChildError))
  if (
    request.workspace.cwd !== request.cwd ||
    request.workspace.access !== (request.access === 'write' ? 'write' : 'read')
  )
    return yield* new ChildError({ message: 'Request does not match checkout permissions' })
  if (
    request.orb !== undefined &&
    (request.access === 'write') !== (request.orb.record !== undefined)
  )
    return yield* new ChildError({
      message: "A writing agent works on its own orb; a read-only agent reads another agent's orb",
    })
  yield* checkChildWorkspace(request.workspace, 'read').pipe(Effect.mapError(toChildError))
  if (!cwdExists)
    return yield* new ChildError({
      message: requestCwdNotDirectoryText(request.cwd),
    })
  const cwdInfo = yield* fs.stat(request.cwd).pipe(Effect.mapError(toChildError))
  if (cwdInfo.type !== 'Directory')
    return yield* new ChildError({
      message: requestCwdNotDirectoryText(request.cwd),
    })
  yield* Effect.try({
    try: () => {
      if (process.cwd() !== request.cwd) process.chdir(request.cwd)
    },
    catch: toChildError,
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
      new RegExp(`(^|[^\\w-])${escapeRegExp(skill.name)}(?![\\w-])`).test(request.prompt)
  )
}

export function childBrief(request: Pick<ChildRequest, 'access' | 'coordinate'>): string {
  const inspection = [
    ...READ_ONLY_CHILD_TOOLS,
    READ_URL_TOOL,
    CODEMODE_TOOL,
    ...(request.coordinate === true ? ['work'] : []),
  ].join(', ')
  const access =
    request.access === 'read-only'
      ? `Read-only. Use only ${inspection}.`
      : 'You may edit files. Change only what the assignment requires.'
  const delegation =
    request.coordinate === true
      ? 'Use work to delegate subtasks.'
      : 'Do not delegate or start other agents.'
  return [
    'You are a delegated agent with one assignment.',
    access,
    delegation,
    'If you cannot ask the user, do not assume approval.',
  ].join('\n')
}

const GIT_OUTPUT_CUT = `\n\n[git output truncated at ${MAX_GIT_OUTPUT} bytes]`

function truncateGitOutput(text: string, rawTruncated = false): string {
  const bytes = Buffer.from(text, 'utf8')
  if (!rawTruncated && bytes.length <= MAX_GIT_OUTPUT) return text
  return `${bytes.subarray(0, MAX_GIT_OUTPUT).toString('utf8')}${GIT_OUTPUT_CUT}`
}

function wholeLines(lines: readonly string[], cut: boolean): string {
  let bytes = -1
  const kept = lines.filter(line => {
    bytes += Buffer.byteLength(line) + 1
    return bytes <= MAX_GIT_OUTPUT
  })
  return `${kept.join('\n')}${cut || kept.length < lines.length ? GIT_OUTPUT_CUT : ''}`
}

const GIT_ENVIRONMENT = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
}

const localGit: GitRunner = (args, env) => ({ file: 'git', args, env: { ...process.env, ...env } })

function captureGitChunk(capture: GitCapture, chunk: Buffer | string): void {
  const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
  const remaining = MAX_GIT_OUTPUT - capture.bytes
  if (remaining <= 0) {
    capture.truncated = true
    return
  }
  const kept = bytes.subarray(0, remaining)
  capture.chunks.push(Buffer.from(kept))
  capture.bytes += kept.length
  if (kept.length < bytes.length) capture.truncated = true
}

function capturedGitText(capture: GitCapture): string {
  return Buffer.concat(capture.chunks).toString('utf8')
}

const runGit = (
  git: GitRunner,
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal
): Effect.Effect<GitResult> =>
  Effect.callback<GitResult>(resume => {
    const stdoutCapture: GitCapture = { chunks: [], bytes: 0, truncated: false }
    const stderrCapture: GitCapture = { chunks: [], bytes: 0, truncated: false }
    let spawnError: unknown
    let child: ReturnType<typeof spawn> | undefined
    let settled = false

    const finish = (result: GitResult) => {
      if (settled) return
      settled = true
      resume(Effect.succeed(result))
    }

    try {
      const command = git([...SAFE_GIT_OPTIONS, '-C', cwd, ...args], GIT_ENVIRONMENT)
      child = spawn(command.file, command.args, {
        env: command.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      finish({ error, stdout: '', stderr: '', truncated: false })
      return
    }

    const abort = () => {
      child?.kill()
    }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    child.stdout?.on('data', (chunk: Buffer | string) => {
      process.stdout.write(chunk)
      captureGitChunk(stdoutCapture, chunk)
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      process.stderr.write(chunk)
      captureGitChunk(stderrCapture, chunk)
    })
    child.once('error', error => {
      spawnError = error
    })
    child.once('close', (code, signalName) => {
      signal?.removeEventListener('abort', abort)
      const error =
        spawnError ??
        (code === 0
          ? undefined
          : new Error(
              signalName ? `Git terminated by ${signalName}` : `Git exited with status ${code}`
            ))
      finish({
        error,
        stdout: capturedGitText(stdoutCapture),
        stderr: capturedGitText(stderrCapture),
        truncated: stdoutCapture.truncated || stderrCapture.truncated,
      })
    })

    return Effect.sync(() => {
      signal?.removeEventListener('abort', abort)
      if (!settled) child?.kill()
    })
  })

function validateRelativePath(path: string | undefined): string | undefined {
  if (path === undefined) return undefined
  if (path.length === 0 || path.includes('\0') || isAbsolute(path))
    fail('git_inspect path must be a non-empty relative path')
  if (path.split(/[\\/]/).includes('..')) fail('git_inspect path may not contain parent traversal')
  return path
}

function validateGitRef(ref: string): string {
  if (
    ref.length === 0 ||
    ref.startsWith('-') ||
    ref.includes('\0') ||
    /[\s\\]/.test(ref) ||
    !/^[A-Za-z0-9][A-Za-z0-9._/@~^:-]*$/.test(ref)
  )
    fail('git_inspect ref is not a safe Git reference')
  return ref
}

const CHANGED_FILES = ['--numstat', '-z', '--no-renames'] as const

function gitRequest(input: unknown): GitRequest {
  const decoded = decodeGitInspectInput(input, { onExcessProperty: 'error', errors: 'all' })
  if (decoded._tag === 'Failure')
    fail(`git_inspect parameters are invalid: ${decoded.failure.message}`)
  const params = decoded.success
  const path = validateRelativePath(params.path)
  const paths = ['--', ...(path ? [path] : [])]
  const from = () => (params.ref === undefined ? [] : [validateGitRef(params.ref)])
  switch (params.operation) {
    case 'status':
      return { args: ['status', '--short', '--branch'] }
    case 'diff': {
      const diff = ['diff', '--no-ext-diff', '--no-textconv']
      const selection = [...from(), ...paths]
      return {
        args: [...diff, ...selection],
        changedFiles: [...diff, ...CHANGED_FILES, ...selection],
      }
    }
    case 'staged-diff': {
      const diff = ['diff', '--cached', '--no-ext-diff', '--no-textconv']
      return { args: [...diff, ...paths], changedFiles: [...diff, ...CHANGED_FILES, ...paths] }
    }
    case 'log':
      return {
        args: [
          'log',
          '--oneline',
          '--decorate',
          `--max-count=${params.limit ?? 20}`,
          ...from(),
          ...paths,
        ],
      }
    case 'show': {
      if (params.ref === undefined) fail('git_inspect show needs ref')
      const show = ['show', '--no-ext-diff', '--no-textconv', '--oneline']
      const selection = [validateGitRef(params.ref), ...paths]
      return {
        args: [...show, ...selection],
        ...(params.ref.includes(':')
          ? {}
          : { changedFiles: [...show, ...CHANGED_FILES, ...selection] }),
      }
    }
    case 'files':
      return { args: ['ls-files', ...paths] }
  }
}

function toolResult(text: string): Pi.AgentToolResult<undefined> {
  return {
    content: [{ type: 'text', text }],
    details: undefined,
  }
}

export function createReviewGitTool(cwd: string, git: GitRunner): Pi.ToolDefinition {
  return {
    name: 'git_inspect',
    label: 'git_inspect',
    description:
      'Read Git state. Output past 64 KB is cut, or replaced by the changed files when a patch covers several; the agent that started you can read it in full.',
    promptSnippet: 'Read Git state',
    parameters: gitInspectParameters,
    async execute(_toolCallId, params, signal) {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const request = yield* Effect.try({ try: () => gitRequest(params), catch: toChildError })
          const gitResult = yield* runGit(git, cwd, request.args, signal).pipe(
            Effect.mapError(toChildError)
          )
          if (
            gitResult.error === undefined &&
            gitResult.truncated &&
            request.changedFiles !== undefined
          ) {
            const listed = yield* runGit(git, cwd, request.changedFiles, signal)
            if (signal?.aborted === true)
              return yield* new ChildError({ message: 'git_inspect was cancelled' })
            const records = listed.stdout.split('\0').map(record => record.trimStart())
            const whole = (listed.truncated ? records.slice(0, -1) : records).filter(
              record => record !== ''
            )
            const files = new Set(
              whole.flatMap(record =>
                CHANGED_FILE.test(record) ? [record.replace(CHANGED_FILE, '')] : []
              )
            )
            if (listed.error === undefined && files.size > 1)
              return toolResult(wholeLines([FILES_INSTEAD_OF_PATCH, ...whole], listed.truncated))
          }
          const output =
            [
              gitResult.stdout,
              gitResult.stderr,
              gitResult.error ? errorMessage(gitResult.error) : undefined,
            ]
              .filter(Boolean)
              .join('\n')
              .trim() || '(no Git output)'
          if (gitResult.error !== undefined)
            return yield* new ChildError({
              message: truncateGitOutput(output, gitResult.truncated),
            })
          return toolResult(truncateGitOutput(output, gitResult.truncated))
        })
      )
      return result
    },
  }
}

function telemetry(session: Pi.AgentSession): Telemetry {
  const stats = session.getSessionStats()
  const contextUsage = stats.contextUsage ?? session.getContextUsage()
  if (!Number.isFinite(stats.tokens.total) || stats.tokens.total <= 0)
    return contextUsage ? { context: contextUsage } : {}
  return {
    usage: {
      ...stats.tokens,
      cost: stats.cost,
      userMessages: stats.userMessages,
      assistantMessages: stats.assistantMessages,
      toolCalls: stats.toolCalls,
      toolResults: stats.toolResults,
    },
    ...(contextUsage ? { context: contextUsage } : {}),
  }
}

function finalAssistantOutcome(session: Pi.AgentSession): SessionOutcome {
  const assistant = session.messages.findLast(
    (message): message is AssistantMessage => message.role === 'assistant'
  )
  if (!assistant)
    return {
      text: '',
      error: 'No assistant response. Check saved history for tool results.',
    }
  if (assistant.stopReason === 'error')
    return {
      text: '',
      error: errorMessage(assistant.errorMessage ?? 'Model provider error.'),
    }
  if (assistant.stopReason === 'aborted') return { text: '', error: 'Run aborted.' }
  const text = assistant.content
    .filter(content => content.type === 'text')
    .map(content => content.text)
    .join('')
    .trim()
  if (!text)
    return {
      text: '',
      error: 'No written answer. Check saved history for tool results.',
    }
  return { text }
}

function turnFailed(session: Pi.AgentSession): boolean {
  const assistant = session.messages.findLast(
    (message): message is AssistantMessage => message.role === 'assistant'
  )
  return (
    assistant === undefined ||
    assistant.stopReason === 'error' ||
    assistant.stopReason === 'aborted'
  )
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

function serialEmitter(
  emit: ChildEmitter
): (message: ChildMessage) => Effect.Effect<void, ChildError> {
  let pending = Promise.resolve()
  return message =>
    Effect.tryPromise({
      try: () => {
        const next = pending.then(() => emit(message))
        pending = next.catch(() => {})
        return next
      },
      catch: toChildError,
    }).pipe(Effect.asVoid)
}

function abortSession(state: ChildState): Effect.Effect<void, ChildError> {
  const { session } = state
  if (!session) return Effect.void
  return Effect.tryPromise({
    try: () => {
      state.abortPromise ??= session.abort()
      return state.abortPromise
    },
    catch: toChildError,
  }).pipe(Effect.asVoid)
}

const releaseSession = Effect.fnUntraced(function* (
  state: ChildState,
  resource: { readonly runtime: Pi.AgentSessionRuntime },
  signal: AbortSignal | undefined
) {
  if (signal?.aborted) yield* abortSession(state).pipe(Effect.ignore)
  yield* Effect.tryPromise({
    try: () => resource.runtime.dispose(),
    catch: toChildError,
  }).pipe(
    Effect.catch(error =>
      Effect.sync(() => {
        state.shutdownError ??= error
      })
    )
  )
})

function disposeUnmanaged(state: ChildState): Effect.Effect<void, never> {
  if (state.managed) return Effect.void
  const { runtime, session } = state
  if (runtime !== undefined)
    return Effect.tryPromise({
      try: () => runtime.dispose(),
      catch: toChildError,
    }).pipe(
      Effect.catch(error =>
        Effect.sync(() => {
          state.shutdownError ??= error
        })
      ),
      Effect.asVoid
    )
  return Effect.sync(() => {
    try {
      session?.dispose()
    } catch (error) {
      state.shutdownError ??= toChildError(error)
    }
  })
}

function registerAbortSignal(
  state: ChildState,
  session: Pi.AgentSession,
  signal: AbortSignal | undefined
): Effect.Effect<void | (() => void), never> {
  if (!signal) return Effect.void
  const onAbort = () => {
    try {
      state.abortPromise ??= session.abort()
      void state.abortPromise.catch(() => {})
    } catch {}
  }
  return Effect.sync(() => {
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    return () => signal.removeEventListener('abort', onAbort)
  })
}

const openChildOrb = Effect.fnUntraced(function* (
  pi: LoadedPi['api'],
  request: ChildRequest,
  handle: NonNullable<ChildRequest['orb']>,
  options: { readonly skillPaths: readonly string[]; readonly commandPrefix: string | undefined }
) {
  const { openOrbReader, openOrbWriter } = yield* Effect.tryPromise({
    try: () => import('./orb/child.ts'),
    catch: toChildError,
  })
  const input = {
    pi,
    reader: handle,
    cwd: request.cwd,
    checkout: request.workspace.checkout,
    skillPaths: options.skillPaths,
    artifacts:
      request.workspace.taskId === undefined
        ? []
        : [taskArtifactsPath(authorityPaths(request.authorityRoot), request.workspace.taskId)],
  }
  if (handle.record === undefined) {
    const reader = openOrbReader(input)
    return { extensionFactory: reader.extensionFactory, git: reader.git, returnWork: undefined }
  }
  const writer = openOrbWriter({
    ...input,
    record: handle.record,
    ...(options.commandPrefix === undefined ? {} : { commandPrefix: options.commandPrefix }),
  })
  return {
    extensionFactory: writer.extensionFactory,
    git: undefined,
    returnWork: writer.returnWork,
  }
})

let preloadedPi: Promise<Effect.Success<typeof loadPi>> | undefined

const loadPiOnce = (): Effect.Effect<
  Effect.Success<typeof loadPi>,
  ChildError,
  FileSystem.FileSystem
> => {
  const pending = preloadedPi
  return pending === undefined
    ? loadPi.pipe(Effect.mapError(toChildError))
    : Effect.tryPromise({
        try: () => pending,
        catch: toChildError,
      })
}

const loadChildModulesPromise = () =>
  Promise.all([
    import('./background-compaction.ts'),
    import('./codemode-output-limit.ts'),
    import('./web-browser-owner.ts'),
    import('./web-reader.ts'),
    import('./web-extension.ts'),
  ])

let preloadedModules: ReturnType<typeof loadChildModulesPromise> | undefined

const loadChildModulesOnce = () => {
  const pending = preloadedModules
  preloadedModules = undefined
  return Effect.tryPromise({
    try: () => pending ?? loadChildModulesPromise(),
    catch: toChildError,
  })
}

const acquireSession = Effect.fn('acquireSession')(function* (
  state: ChildState,
  request: ChildRequest,
  options: ChildServeOptions,
  link: CoordinatorLink | undefined
) {
  if (request.access === 'read-only')
    yield* Effect.sync(() => {
      process.env.PI_OFFLINE = '1'
    })
  const { lease, loaded, profile, modules } = yield* Effect.all(
    {
      lease: acquireRuntime(request.dataHome, {
        namespacePath: request.authorityRoot,
        ...(options.installationPath === undefined
          ? {}
          : { installationPath: options.installationPath(request) }),
      }).pipe(Effect.mapError(toChildError)),
      loaded: loadPiOnce(),
      profile: loadCatalog.pipe(
        Effect.flatMap(catalog => catalog.load(request.profile)),
        Effect.mapError(toChildError)
      ),
      modules: loadChildModulesOnce(),
    },
    { concurrency: 'unbounded' }
  )
  const [compactionMod, codemodeMod, browserOwnerMod, webReaderMod, webExtensionMod] = modules
  const projectGitRoot = request.workspace.checkout
  const sourceRepoRoot = sourceRepositoryOf(projectGitRoot)
  const projectTrusted = yield* Effect.try({
    try: () => {
      if (request.access !== 'write') return false
      if (!loaded.api.hasTrustRequiringProjectResources(request.cwd)) return true
      const store = new loaded.api.ProjectTrustStore(globalPiAgentDir())
      const candidates = [request.cwd, projectGitRoot, sourceRepoRoot].filter(
        (candidate): candidate is string => candidate !== undefined
      )
      return candidates.some(candidate => store.get(candidate) === true)
    },
    catch: toChildError,
  })
  const settingsManager = yield* Effect.try({
    try: () =>
      loaded.api.SettingsManager.create(request.cwd, globalPiAgentDir(), {
        projectTrusted,
      }),
    catch: toChildError,
  })
  const nativeWrites = makeNativeWrites({
    runPromise: Effect.runPromise,
    onError: message => console.error(message),
  })
  const { resources, modelRuntime, compaction, codemodeOutputLimit, webReader } = yield* Effect.all(
    {
      resources: composeResources({
        cwd: request.cwd,
        gitRoot: projectGitRoot,
        profile,
      }).pipe(Effect.mapError(toChildError)),
      modelRuntime:
        options.modelRuntime === undefined
          ? Effect.tryPromise({
              try: () => loaded.api.ModelRuntime.create({ authPath: globalPiAuthPath() }),
              catch: toChildError,
            })
          : options.modelRuntime(loaded, request),
      compaction: compactionMod
        .createBackgroundCompaction(loaded.api, loaded.packageInfo.root, { interactive: false })
        .pipe(Effect.mapError(toChildError)),
      codemodeOutputLimit: codemodeMod
        .loadCodemodeOutputLimit(loaded.packageInfo.root)
        .pipe(Effect.mapError(toChildError)),
      webReader: Effect.flatMap(
        browserOwnerMod.makeSessionRenderer({
          dataHome: request.dataHome,
          ensureOwner: requestBrowserOwner(),
        }),
        renderer =>
          webReaderMod.makeWebReader({
            renderer,
            ...(options.resolveAddress === undefined
              ? {}
              : { resolveAddress: options.resolveAddress }),
          })
      ),
    },
    { concurrency: 'unbounded' }
  )
  const orb =
    request.orb === undefined
      ? undefined
      : yield* openChildOrb(loaded.api, request, request.orb, {
          skillPaths: resources.skillPaths,
          commandPrefix: settingsManager.getShellCommandPrefix(),
        })
  const services = yield* Effect.tryPromise({
    try: () =>
      loaded.api.createAgentSessionServices({
        cwd: request.cwd,
        agentDir: globalPiAgentDir(),
        modelRuntime,
        settingsManager,
        resourceLoaderOptions: {
          additionalSkillPaths: [...resources.skillPaths],
          appendSystemPrompt: [resources.guidance, childBrief(request)].filter(Boolean),
          skillsOverride: base => ({ ...base, skills: assignedSkills(request, base.skills) }),
          extensionFactories: [
            { name: 'dev:background-compaction', factory: compaction.factory },
            {
              name: 'dev:child-workspace',
              factory: childWorkspaceExtension(
                request.workspace,
                request.authorityRoot,
                nativeWrites
              ),
            },
            { name: 'dev:web', factory: webExtensionMod.createWebExtension(webReader).factory },
            {
              name: 'dev:codemode',
              factory: codemodeMod.showingOutputLimit(
                loaded.api.createCodemodeExtension({ mode: 'on', models: false })
              ),
            },
            { name: 'dev:codemode-output-limit', factory: codemodeOutputLimit },
            ...(link === undefined
              ? []
              : [{ name: 'dev:coordinator-wait-guard', factory: coordinatorWaitGuard(link) }]),
            ...(orb === undefined ? [] : [{ name: 'dev:orb', factory: orb.extensionFactory }]),
          ],
        },
      }),
    catch: toChildError,
  })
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
          try: () => loaded.api.SessionManager.create(request.cwd, request.sessionDir),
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
  const nativeEditTools =
    request.access === 'read-only' || orb !== undefined
      ? []
      : [
          loaded.api.defineTool(
            loaded.api.createWriteToolDefinition(request.cwd, {
              operations: nativeWrites.writeOperations,
            })
          ),
          loaded.api.defineTool(
            loaded.api.createEditToolDefinition(request.cwd, {
              operations: nativeWrites.editOperations,
            })
          ),
        ]
  const customTools = [
    ...(request.access === 'read-only'
      ? [createReviewGitTool(request.cwd, orb?.git ?? localGit)]
      : nativeEditTools),
    ...(link === undefined ? [] : [createCoordinatorWorkTool(link)]),
  ]
  const tools =
    request.access === 'read-only'
      ? [
          ...READ_ONLY_CHILD_TOOLS,
          READ_URL_TOOL,
          CODEMODE_TOOL,
          ...(link === undefined ? [] : ['work']),
        ]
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
  compactionMod.fenceRuntimeDisposal(runtime)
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
    returnWork: orb?.returnWork,
  }
})

function skillExpanded(session: Pi.AgentSession, skill: Pi.Skill): boolean {
  const first = session.messages.find(message => message.role === 'user')
  if (first === undefined) return false
  const text =
    typeof first.content === 'string'
      ? first.content
      : first.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('')
  return text.startsWith(`<skill name="${skill.name}"`)
}

const runSession = Effect.fnUntraced(
  function* (
    state: ChildState,
    request: ChildRequest,
    send: (message: ChildMessage) => Effect.Effect<void, ChildError>,
    options: ChildRunOptions
  ) {
    const { signal } = options
    const context = yield* Effect.context()
    const link = request.coordinate === true ? yield* acquireCoordinatorLink(signal) : undefined
    const resource = yield* Effect.acquireRelease(
      acquireSession(state, request, options, link),
      acquired => releaseSession(state, acquired, signal)
    )
    state.managed = true
    yield* Effect.acquireRelease(registerAbortSignal(state, resource.session, signal), cleanup =>
      Effect.sync(() => cleanup?.())
    )
    if (signal?.aborted) return yield* new ChildError({ message: 'Run cancelled during startup' })
    yield* send({
      type: 'ready',
      model: resource.modelText,
      effort: resource.session.thinkingLevel,
      sessionFile: resource.sessionFile,
      resources: resource.resourceContext,
    })
    const lastProgress = { value: 0 }
    const emitProgress = Effect.fnUntraced(function* (force: boolean) {
      const now = force ? 0 : yield* Clock.currentTimeMillis
      if (!force && now - lastProgress.value < PROGRESS_INTERVAL_MS) return
      if (!force) lastProgress.value = now
      const current = telemetry(resource.session)
      state.telemetry = current
      yield* send({ type: 'progress', usage: current.usage, context: current.context })
    })
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        resource.session.subscribe(event => {
          if (event.type !== 'turn_end') return
          void Effect.runPromiseWith(context)(emitProgress(false)).catch(() => {})
        })
      ),
      cleanup => Effect.sync(cleanup)
    )
    const activity = makeActivitySender(level => {
      void Effect.runPromiseWith(context)(send({ type: 'activity', ...level })).catch(() => {})
    })
    let observed = initialActivity
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        resource.session.subscribe(event => {
          const next = reduceActivity(observed, event)
          if (next === observed) return
          observed = next
          activity.offer(liveLevel(next))
        })
      ),
      cleanup =>
        Effect.sync(() => {
          cleanup()
          activity.stop()
        })
    )
    if (signal?.aborted)
      return yield* new ChildError({ message: 'Run cancelled before sending prompt' })
    const { initialPrompt } = resource
    yield* Effect.tryPromise({
      try: () =>
        resource.session.prompt(initialPrompt.text, {
          expandPromptTemplates: initialPrompt.skill !== undefined,
          source: 'rpc',
        }),
      catch: toChildError,
    })
    if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
    if (initialPrompt.skill !== undefined && !skillExpanded(resource.session, initialPrompt.skill))
      return yield* new ChildError({
        message: `Pi did not expand the invocation of skill "${initialPrompt.skill.name}"`,
      })
    if (link !== undefined)
      yield* coordinate(
        resource.session,
        link,
        () => signal?.aborted === true || turnFailed(resource.session)
      ).pipe(Effect.mapError(toChildError))
    if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
    const outcome = finalAssistantOutcome(resource.session)
    state.telemetry = telemetry(resource.session)
    if (resource.returnWork === undefined) return outcome
    const returned = yield* checkChildWorkspace(request.workspace, 'write').pipe(
      Effect.andThen(resource.returnWork),
      Effect.catch(error =>
        Effect.succeed<OrbReturn>({ kind: 'failed', reason: errorMessage(error) })
      )
    )
    state.orbReturn = returned
    return returned.kind === 'failed' && outcome.error === undefined
      ? { ...outcome, error: `The return from the orb failed: ${returned.reason}` }
      : outcome
  },
  (effect, state) =>
    Effect.tapError(effect, () =>
      Effect.sync(() => {
        if (state.session) state.telemetry = telemetry(state.session)
      })
    ),
  Effect.scoped,
  (effect, state) => Effect.ensuring(effect, disposeUnmanaged(state))
)

function childResult(state: ChildState, text: string, error?: string): ChildResultMessage {
  return {
    type: 'result',
    text,
    ...(error === undefined ? {} : { error }),
    ...state.telemetry,
    ...(state.model === undefined ? {} : { model: state.model }),
    ...(state.effort === undefined ? {} : { effort: state.effort }),
    ...(state.sessionFile === undefined ? {} : { sessionFile: state.sessionFile }),
    ...(state.orbReturn === undefined ? {} : { orbReturn: state.orbReturn }),
  }
}

const runPiChild = Effect.fn('runPiChild')(function* (
  rawRequest: unknown,
  emit: ChildEmitter,
  options: ChildRunOptions = {}
) {
  const send = serialEmitter(emit)
  const state: ChildState = { managed: false }
  const attempt = yield* Effect.result(
    Effect.gen(function* () {
      const request = yield* validateRequest(rawRequest)
      state.request = request
      return yield* Effect.result(runSession(state, request, send, options))
    })
  )

  let result: ChildResultMessage
  let exitCode = 1
  if (attempt._tag === 'Failure') {
    const cancelled = options.signal?.aborted === true
    result = childResult(state, '', cancelled ? RUN_CANCELLED : errorMessage(attempt.failure))
  } else if (attempt.success._tag === 'Failure') {
    const cancelled = options.signal?.aborted === true
    result = childResult(
      state,
      '',
      cancelled ? RUN_CANCELLED : errorMessage(attempt.success.failure)
    )
  } else {
    const outcome = attempt.success.success
    if (outcome.error !== undefined) {
      result = childResult(state, outcome.text, outcome.error)
      exitCode = 1
    } else if (state.shutdownError) {
      result = childResult(
        state,
        outcome.text,
        `Agent did not shut down cleanly: ${errorMessage(state.shutdownError)}`
      )
    } else {
      result = childResult(state, outcome.text)
      exitCode = 0
    }
  }
  yield* send(result)
  return exitCode
})

function sendIpc(message: ChildMessage): Promise<void> {
  return new Promise(resolve => {
    if (typeof process.send !== 'function' || !process.connected) {
      resolve()
      return
    }
    try {
      process.send(message, () => resolve())
    } catch {
      resolve()
    }
  })
}

const IpcMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal('cancel') }),
  Schema.Struct({ type: Schema.Literal('start'), request: Schema.optional(Schema.Unknown) }),
])
const decodeIpcMessage = Schema.decodeUnknownOption(IpcMessage)

export function serveChild(options: ChildServeOptions = {}): void {
  if (typeof process.send !== 'function') {
    console.error('The agent process must be forked with an IPC channel')
    process.exitCode = 2
    return
  }
  let controller: AbortController | undefined
  let started = false
  let closing = false
  let pendingAbort = false
  const abort = () => {
    pendingAbort = true
    controller?.abort()
    if (!started) {
      closing = true
      if (process.connected) process.disconnect?.()
      process.exitCode = 0
    }
  }
  process.on('SIGTERM', abort)
  process.on('SIGINT', abort)
  process.on('disconnect', abort)
  process.on('message', (rawMessage: unknown) => {
    const decoded = decodeIpcMessage(rawMessage)
    if (Option.isNone(decoded)) return
    const message = decoded.value
    if (message.type === 'cancel') {
      abort()
      return
    }
    if (started || closing) return
    started = true
    controller = new AbortController()
    if (pendingAbort) controller.abort()
    const program = runPiChild(message.request, sendIpc, {
      ...options,
      signal: controller.signal,
    }).pipe(Effect.provide(NodeServices.layer))
    void Effect.runPromise(program)
      .catch((error: unknown) => {
        console.error(errorMessage(error))
        return 1
      })
      .then(exitCode => {
        closing = true
        if (process.connected) process.disconnect?.()
        process.exitCode = exitCode ?? 1
      })
  })
}

if (isMainEntry('pi-child')) {
  const standby = process.env.DEV_WORK_STANDBY === '1'
  delete process.env.DEV_WORK_STANDBY
  if (
    standby ||
    (process.env.DEV_PI_RELEASE !== undefined && process.env.DEV_PI_RELEASE.length > 0)
  ) {
    preloadedPi = Effect.runPromise(loadPi.pipe(Effect.provide(NodeServices.layer)))
    void preloadedPi.catch(() => {})
  }
  if (standby) {
    preloadedModules = loadChildModulesPromise()
    void preloadedModules.catch(() => {})
  }
  serveChild()
}
