import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type {
  AgentSession,
  AgentSessionRuntime,
  BoundaryState,
  BoundaryResult,
  CompactionEntry,
  CompactionEntryDraft,
  ExtensionFactory,
  ProjectedSessionEntry,
  SessionEntry,
} from '@earendil-works/pi-coding-agent'
import type { Api, Model as PiModel } from '@earendil-works/pi-ai'
import type * as Native from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js'
import type * as VirtualModels from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/virtual-models.js'
import type * as PiAiOverflow from '../../node_modules/@earendil-works/pi-ai/dist/utils/overflow.js'
import type * as PiAiTranscript from '../../node_modules/@earendil-works/pi-ai/dist/utils/transcript.js'
import type * as Keys from '../../node_modules/@earendil-works/pi-tui/dist/keys.js'
import { PiError, importPiModule, type PiApi } from '../core/pi-runtime.ts'
import {
  BACKGROUND_COMPACTION_USAGE,
  COMPACTION_OBSERVATION,
  CompactionRunId,
  decodeCompactionObservation,
  NativeSpanId,
  PreparationId,
  type CompactionObservation,
  type DiscardReason,
} from './observation.ts'

const VIRTUAL_MODEL_API: typeof VirtualModels.VIRTUAL_MODEL_API = 'pi-virtual'
const isVirtualModel = (model: { readonly api: string }): boolean => model.api === VIRTUAL_MODEL_API
const ADVANCE_TOKENS = 16384
const BACKGROUND_KEEP_RECENT_FLOOR = 8192
const FORK_SUMMARY_OVERHEAD_TOKENS = 4096
const NO_PRIOR_HISTORY = 'No prior history.'
const advanceWindow = (threshold: number): number =>
  Math.min(ADVANCE_TOKENS, Math.floor(threshold / 2))
const FORK_SUMMARIZATION_FORMAT = `Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`
const buildForkSummarizationPrompt = (hasPreviousSummary: boolean): string =>
  hasPreviousSummary
    ? `You are a context summarization assistant. Do NOT continue the conversation, do NOT call any tools, and do NOT respond to user requests. ONLY output the updated structured checkpoint summary.

Consolidate the previous compaction summary and the new conversation messages above into a single updated checkpoint summary that another turn will use to continue work after earlier messages are compacted. The most recent messages will remain verbatim after this checkpoint. Preserve all still-relevant goals, constraints, decisions, file paths, function names, and error messages; update Progress and Next Steps; and prune completed or obsolete detail so the summary stays concise.

${FORK_SUMMARIZATION_FORMAT}`
    : `You are a context summarization assistant. Do NOT continue the conversation, do NOT call any tools, and do NOT respond to user requests. ONLY output the structured checkpoint summary.

Summarize the conversation above into a structured context checkpoint summary that another turn will use to continue work after earlier messages are compacted. The most recent messages will remain verbatim after this checkpoint.

${FORK_SUMMARIZATION_FORMAT}`
const NON_PROJECTED_ENTRY_TYPES = new Set([
  'model_change',
  'thinking_level_change',
  'custom',
  'label',
  'session_info',
  'usage',
])
const entryDigests = new WeakMap<
  object,
  {
    readonly messages: readonly unknown[]
    readonly content?: unknown
    readonly digest: string
  }
>()
const shallowPreparation = (
  preparation: Native.CompactionPreparation
): Native.CompactionPreparation => ({
  ...preparation,
  messagesToSummarize: [...preparation.messagesToSummarize],
  turnPrefixMessages: [...preparation.turnPrefixMessages],
  fileOps: {
    read: new Set(preparation.fileOps.read),
    written: new Set(preparation.fileOps.written),
    edited: new Set(preparation.fileOps.edited),
  },
  settings: { ...preparation.settings },
})
const inferenceFailure = (cause: unknown) =>
  new PiError({ message: 'Background compaction inference failed', cause })
const FileLists = Schema.Struct({
  readFiles: Schema.Array(Schema.String),
  modifiedFiles: Schema.Array(Schema.String),
})
const decodeFileLists = Schema.decodeUnknownOption(FileLists)
type Stream = AgentSession['agent']['streamFunction']
type Model = PiModel<Api>
type RequestUpdate = Exclude<
  Awaited<ReturnType<NonNullable<AgentSession['agent']['prepareRequest']>>>,
  void
>

type SystemMessage = Extract<AgentSession['messages'][number], { role: 'system' }>
interface PiAiHelpers {
  readonly isContextOverflow: typeof PiAiOverflow.isContextOverflow
  readonly normalizeContext: typeof PiAiTranscript.normalizeContext
}
interface ModelCompat {
  readonly supportsMidConvoEffort?: boolean
  readonly supportsMidConvoSystemMessages?: boolean
  readonly supportsMidConvoToolChanges?: boolean
  readonly supportsAdditionalTools?: boolean
  readonly sendSessionAffinityHeaders?: boolean
}
const modelCompat = (model: Model): ModelCompat | undefined =>
  'compat' in model && typeof model.compat === 'object' && model.compat !== null
    ? (model.compat as ModelCompat)
    : undefined
const supportsMidConvoSystem = (model: Model): boolean =>
  modelCompat(model)?.supportsMidConvoSystemMessages === true
const supportsMidConvoTools = (model: Model): boolean => {
  const compat = modelCompat(model)
  return (
    compat?.supportsMidConvoSystemMessages === true &&
    (compat.supportsMidConvoToolChanges === true || compat.supportsAdditionalTools === true)
  )
}
const FORK_SAFE_APIS = new Set<string>([
  'openai-completions',
  'mistral-conversations',
  'openai-responses',
  'azure-openai-responses',
  'openai-codex-responses',
  'anthropic-messages',
  'bedrock-converse-stream',
  'google-generative-ai',
  'google-vertex',
  'pi-messages',
])
const isOpenAiChatGptSignIn = (model: Model, usingOAuth: boolean): boolean =>
  usingOAuth &&
  model.api === 'openai-responses' &&
  model.provider === 'openai' &&
  model.baseUrl === 'https://api.openai.com/v1'
const forkReasoningLevel = (
  model: Model,
  thinkingLevel: AgentSession['thinkingLevel'],
  usingOAuth: boolean
): NonNullable<Parameters<Stream>[2]>['reasoning'] => {
  if (!model.reasoning) return undefined
  const offDisabled = model.thinkingLevelMap?.off === null
  if (thinkingLevel === 'off') return offDisabled ? 'low' : undefined
  if (
    modelCompat(model)?.supportsMidConvoEffort === true &&
    !isOpenAiChatGptSignIn(model, usingOAuth)
  )
    return 'low'
  return thinkingLevel
}
const isDirectAnthropicWithoutAffinity = (model: Model): boolean =>
  model.api === 'anthropic-messages' &&
  model.baseUrl.includes('api.anthropic.com') &&
  modelCompat(model)?.sendSessionAffinityHeaders !== true
const isForkPromptShapeError = (message: string | undefined): boolean =>
  message !== undefined &&
  /(?:^|\b)(?:400|invalid_request_error|invalid_parameter_error)\b|messages?\s*:\s*.*(?:role|alternat|consecutive|unexpected)|must alternate|invalid message/i.test(
    message
  )
const fallbackOverflowErrorText = (message: string | undefined): boolean =>
  message !== undefined &&
  /context(?:_length_exceeded| length| window)|prompt (?:is )?too long|request_too_large|too many tokens|maximum context|(?:^|\b)413\b/i.test(
    message
  )
const systemText = (content: SystemMessage['content']): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .flatMap(part =>
      typeof part === 'object' &&
      part !== null &&
      part.type === 'text' &&
      typeof part.text === 'string'
        ? [part.text]
        : []
    )
    .join('\n')
}
const splitCompactedSystem = (
  model: Model,
  messages: readonly AgentSession['messages'][number][],
  branch: readonly SessionEntry[]
): AgentSession['messages'][number][] | undefined => {
  if (!supportsMidConvoSystem(model) || messages.length < 2) return undefined
  const [head, second] = messages
  if (head?.role !== 'system' || second?.role !== 'compactionSummary') return undefined
  let latestCompactionIndex = -1
  for (let index = branch.length - 1; index >= 0; index--) {
    if (branch[index]?.type === 'compaction') {
      latestCompactionIndex = index
      break
    }
  }
  if (latestCompactionIndex <= 0) return undefined
  let initial: SystemMessage | undefined
  for (let index = 0; index < latestCompactionIndex; index++) {
    const entry = branch[index]
    if (entry?.type === 'message' && entry.message.role === 'system') {
      initial = entry.message
      break
    }
  }
  if (initial === undefined) return undefined
  const initialContent = systemText(initial.content)
  const headContent = systemText(head.content)
  let deltaContent = ''
  if (headContent !== initialContent) {
    if (initialContent === '') deltaContent = headContent
    else if (headContent.startsWith(`${initialContent}\n\n`))
      deltaContent = headContent.slice(initialContent.length + 2)
    else return undefined
  }
  const initialSections = initial.sections ?? {}
  const headSections = head.sections ?? {}
  const deltaSections: Record<string, string | null> = {}
  let hasDeltaSections = false
  for (const [key, value] of Object.entries(headSections)) {
    if (initialSections[key] !== value) {
      deltaSections[key] = value
      hasDeltaSections = true
    }
  }
  for (const [key, value] of Object.entries(initialSections)) {
    if (!(key in headSections) && value !== null) {
      deltaSections[key] = null
      hasDeltaSections = true
    }
  }
  const initialTools = initial.toolsAdded ?? []
  const headTools = head.toolsAdded ?? []
  const initialToolsByName = new Map(initialTools.map(tool => [tool.name, JSON.stringify(tool)]))
  const headToolsByName = new Map(headTools.map(tool => [tool.name, JSON.stringify(tool)]))
  const toolsAdded = headTools.filter(
    tool => initialToolsByName.get(tool.name) !== JSON.stringify(tool)
  )
  const toolsRemoved = initialTools
    .filter(tool => !headToolsByName.has(tool.name))
    .map(tool => ({ name: tool.name }))
  const hasToolChanges = toolsAdded.length > 0 || toolsRemoved.length > 0
  if (hasToolChanges && (!supportsMidConvoTools(model) || initialTools.length === 0))
    return undefined
  if (deltaContent === '' && !hasDeltaSections && !hasToolChanges) return undefined
  const deltaSystem: SystemMessage = {
    role: 'system',
    content: deltaContent,
    ...(hasDeltaSections ? { sections: deltaSections } : {}),
    ...(toolsAdded.length > 0 ? { toolsAdded } : {}),
    ...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
    timestamp: head.timestamp,
  }
  return [{ ...initial }, second, deltaSystem, ...messages.slice(2)]
}
const formatFileOperations = (fileOps: Native.CompactionPreparation['fileOps']) => {
  const modified = new Set([...fileOps.edited, ...fileOps.written])
  const readFiles = [...fileOps.read].filter(file => !modified.has(file)).toSorted()
  const modifiedFiles = [...modified].toSorted()
  const sections: string[] = []
  if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join('\n')}\n</read-files>`)
  if (modifiedFiles.length > 0)
    sections.push(`<modified-files>\n${modifiedFiles.join('\n')}\n</modified-files>`)
  return {
    readFiles,
    modifiedFiles,
    suffix: sections.length === 0 ? '' : `\n\n${sections.join('\n\n')}`,
  }
}
const extractAssistantText = (
  content: readonly Extract<
    AgentSession['messages'][number],
    { role: 'assistant' }
  >['content'][number][]
): string =>
  content
    .flatMap(block => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim()

interface Preparation {
  readonly id: typeof PreparationId.Type
  readonly startedAt: number
  observation:
    | { readonly phase: 'preparing'; overlapMs: number; activeSince: number | undefined }
    | { readonly phase: 'ready'; readonly overlapMs: number }
    | { readonly phase: 'ended' }
  readonly session: AgentSession
  readonly generation: number
  readonly branchIds: readonly string[]
  readonly projection: readonly string[]
  readonly controller: AbortController
  readonly settled: Deferred.Deferred<Native.CompactionResult | undefined>
  readonly preparation: Native.CompactionPreparation
  readonly model: Model
  readonly thinkingLevel: AgentSession['thinkingLevel']
  readonly thinkingBudgets: ReturnType<AgentSession['settingsManager']['getThinkingBudgets']>
  readonly sessionId: string
  readonly cacheWarmingOff: boolean
  readonly tokensBefore: number
  readonly contextWindow: number
  readonly messages: AgentSession['messages']
  readonly retry: ReturnType<AgentSession['settingsManager']['getRetrySettings']>
  readonly providerOptions: NonNullable<Parameters<Stream>[2]>
  readonly stream: Stream
}

type State =
  | { readonly phase: 'dormant' | 'suspended' | 'closed' }
  | { readonly phase: 'preparing'; readonly job: Preparation }
  | { readonly phase: 'ready'; readonly job: Preparation; readonly result: Native.CompactionResult }

interface AttemptSignature {
  readonly provider: string
  readonly modelId: string
  readonly enabled: boolean
  readonly reserveTokens: number
  readonly keepRecentTokens: number
  readonly projected: readonly string[]
}

const sameAttempt = (previous: AttemptSignature | undefined, next: AttemptSignature): boolean =>
  previous !== undefined &&
  previous.provider === next.provider &&
  previous.modelId === next.modelId &&
  previous.enabled === next.enabled &&
  previous.reserveTokens === next.reserveTokens &&
  previous.keepRecentTokens === next.keepRecentTokens &&
  previous.projected.length === next.projected.length &&
  previous.projected.every((value, index) => value === next.projected[index])

const isUneditedProjectedEntry = (entry: ProjectedSessionEntry): boolean => {
  const { sourceEntry, messages } = entry
  switch (sourceEntry.type) {
    case 'message':
      return messages.length === 1 && messages[0] === sourceEntry.message
    case 'custom_message': {
      if (messages.length !== 1) return false
      const [message] = messages
      if (message?.role !== 'custom') return false
      return (
        message.customType === sourceEntry.customType &&
        message.display === sourceEntry.display &&
        message.details === sourceEntry.details &&
        (sourceEntry.content === null || sourceEntry.content === undefined
          ? Array.isArray(message.content) && message.content.length === 0
          : message.content === sourceEntry.content)
      )
    }
    case 'compaction': {
      if (sourceEntry.systemMessage) {
        if (messages.length !== 2) return false
        const [system, summary] = messages
        return (
          system === sourceEntry.systemMessage &&
          summary?.role === 'compactionSummary' &&
          summary.summary === sourceEntry.summary &&
          summary.tokensBefore === sourceEntry.tokensBefore
        )
      }
      if (messages.length !== 1) return false
      const [summary] = messages
      return (
        summary?.role === 'compactionSummary' &&
        summary.summary === sourceEntry.summary &&
        summary.tokensBefore === sourceEntry.tokensBefore
      )
    }
    case 'branch_summary': {
      if (messages.length !== 1) return false
      const [summary] = messages
      return (
        summary?.role === 'branchSummary' &&
        summary.summary === sourceEntry.summary &&
        summary.fromId === sourceEntry.fromId
      )
    }
    default:
      return false
  }
}

const fingerprint = (
  entries: readonly ProjectedSessionEntry[],
  limit = Number.POSITIVE_INFINITY
): string[] => {
  const digests: string[] = []
  for (const entry of entries) {
    if (digests.length >= limit) break
    if (entry.messages.length === 0) continue
    if (isUneditedProjectedEntry(entry)) {
      digests.push(`u:${entry.sourceEntry.id}`)
      continue
    }
    const cached = entryDigests.get(entry.sourceEntry)
    const first = entry.messages[0]
    const singleContent =
      entry.messages.length === 1 && first !== undefined && 'content' in first
        ? first.content
        : undefined
    if (
      cached !== undefined &&
      cached.messages.length === entry.messages.length &&
      (cached.messages.every((message, index) => message === entry.messages[index]) ||
        (entry.messages.length === 1 &&
          singleContent !== undefined &&
          cached.content === singleContent &&
          cached.messages[0] !== undefined &&
          (cached.messages[0] as { readonly role?: unknown }).role === first?.role))
    ) {
      digests.push(cached.digest)
      continue
    }
    const digest = `e:${entry.sourceEntry.id}:${createHash('sha256')
      .update(JSON.stringify([entry.sourceEntry.id, entry.messages]))
      .digest('hex')}`
    entryDigests.set(entry.sourceEntry, {
      messages: [...entry.messages],
      content: singleContent,
      digest,
    })
    digests.push(digest)
  }
  return digests
}

const inheritFiles = (
  preparation: Native.CompactionPreparation,
  branch: readonly SessionEntry[]
): void => {
  const previous = branch.findLast(entry => entry.type === 'compaction')
  if (!previous?.fromHook) return
  const files = decodeFileLists(previous.details)
  if (Option.isNone(files)) return
  for (const file of files.value.readFiles) preparation.fileOps.read.add(file)
  for (const file of files.value.modifiedFiles) preparation.fileOps.edited.add(file)
}

const updateActivity = (job: Preparation, active: boolean, now: number) => {
  const timing = job.observation
  if (timing.phase !== 'preparing') return
  if (timing.activeSince !== undefined) timing.overlapMs += now - timing.activeSince
  timing.activeSince = active ? now : undefined
}

const matchesCommit = (
  entry: SessionEntry,
  proposed: Pick<CompactionEntryDraft, 'summary' | 'firstKeptEntryId' | 'details'>
): entry is CompactionEntry =>
  entry.type === 'compaction' &&
  entry.fromHook === true &&
  entry.summary === proposed.summary &&
  entry.firstKeptEntryId === proposed.firstKeptEntryId &&
  entry.details === proposed.details

const latestAssistantStopReason = (
  messages: readonly AgentSession['messages'][number][]
): string | undefined => {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role === 'compactionSummary') return undefined
    if (message?.role === 'assistant') return message.stopReason
  }
  return undefined
}

const closers = new WeakMap<AgentSession, () => void>()

export const fenceRuntimeDisposal = (runtime: AgentSessionRuntime): void => {
  const dispose = runtime.dispose.bind(runtime)
  runtime.dispose = () => {
    closers.get(runtime.session)?.()
    return dispose()
  }
}

const fastProjectedTokens = (active: AgentSession, api: PiApi): number | undefined => {
  let id = active.sessionManager.getLeafId()
  let trailingTokens = 0
  while (id !== null) {
    const entry = active.sessionManager.getEntry(id)
    if (entry === undefined) return undefined
    if (entry.type === 'message') {
      const { message } = entry
      if (
        message.role === 'assistant' &&
        message.stopReason !== 'aborted' &&
        message.stopReason !== 'error'
      ) {
        const usageTokens = api.calculateContextTokens(message.usage)
        if (usageTokens > 0) return usageTokens + trailingTokens
      }
      if (
        (message.role === 'user' ||
          message.role === 'assistant' ||
          message.role === 'toolResult' ||
          message.role === 'system') &&
        (message.content === null || message.content === undefined)
      )
        return undefined
      trailingTokens += api.estimateTokens(message)
    } else if (entry.type === 'custom_message') {
      trailingTokens += api.estimateTokens({
        role: 'custom',
        customType: entry.customType,
        content: entry.content ?? [],
        display: entry.display,
        details: entry.details,
        timestamp: 0,
      })
    } else if (!NON_PROJECTED_ENTRY_TYPES.has(entry.type)) {
      return undefined
    }
    id = entry.parentId
  }
  return undefined
}

const cachedNative = new Map<string, typeof Native>()
const cachedPiAi = new Map<string, PiAiHelpers>()
const cachedKeys = new Map<string, typeof Keys>()

export const createBackgroundCompaction = Effect.fnUntraced(function* (
  api: PiApi,
  packageRoot: string,
  config?: { readonly interactive?: boolean }
) {
  const interactive = config?.interactive ?? true
  const nativePath = join(packageRoot, 'dist/core/compaction/compaction.js')
  const piAiOverflowPath = join(packageRoot, '../pi-ai/dist/utils/overflow.js')
  const piAiTranscriptPath = join(packageRoot, '../pi-ai/dist/utils/transcript.js')
  const keysPath = join(packageRoot, '../pi-tui/dist/keys.js')
  let loadedNative = cachedNative.get(packageRoot)
  let loadedPiAi = cachedPiAi.get(packageRoot)
  let keys = interactive ? cachedKeys.get(packageRoot) : undefined
  if (loadedNative === undefined && !existsSync(nativePath))
    return yield* new PiError({ message: 'Cannot load native Pi compaction' })
  if (interactive && keys === undefined && !existsSync(keysPath))
    return yield* new PiError({ message: 'Cannot load Pi terminal key parsing' })
  const services = yield* Effect.context<never>()
  const runFork = Effect.runForkWith(services)
  const runSync = Effect.runSyncWith(services)
  const runId = yield* Schema.decodeEffect(CompactionRunId)(randomUUID()).pipe(Effect.orDie)
  let nativeLoading = false
  let pendingSchedule = false
  let keysLoading = false
  const loadNative = Effect.gen(function* () {
    const loaded = yield* Effect.tryPromise({
      try: () => importPiModule<typeof Native>(nativePath),
      catch: cause => new PiError({ message: 'Cannot load native Pi compaction', cause }),
    })
    if (
      loadedPiAi === undefined &&
      existsSync(piAiOverflowPath) &&
      existsSync(piAiTranscriptPath)
    ) {
      const helpers = yield* Effect.tryPromise({
        try: async (): Promise<PiAiHelpers> => {
          const [overflow, transcript] = await Promise.all([
            importPiModule<typeof PiAiOverflow>(piAiOverflowPath),
            importPiModule<typeof PiAiTranscript>(piAiTranscriptPath),
          ])
          return {
            isContextOverflow: overflow.isContextOverflow,
            normalizeContext: transcript.normalizeContext,
          }
        },
        catch: cause => new PiError({ message: 'Cannot load Pi compaction helpers', cause }),
      }).pipe(Effect.option)
      if (Option.isSome(helpers)) {
        loadedPiAi = helpers.value
        cachedPiAi.set(packageRoot, helpers.value)
      }
    }
    return loaded
  })
  const ensureKeys = () => {
    if (!interactive || keys !== undefined || keysLoading || state.phase === 'closed') return
    keysLoading = true
    runFork(
      Effect.tryPromise({
        try: () => importPiModule<typeof Keys>(keysPath),
        catch: cause => new PiError({ message: 'Cannot load Pi terminal key parsing', cause }),
      }).pipe(
        Effect.tap(loaded =>
          Effect.sync(() => {
            keys = loaded
            cachedKeys.set(packageRoot, loaded)
          })
        ),
        Effect.ensuring(
          Effect.sync(() => {
            keysLoading = false
          })
        ),
        Effect.ignoreCause
      )
    )
  }
  const observe = (run: () => void) => runSync(Effect.sync(run).pipe(Effect.ignoreCause))
  const record = (active: AgentSession, event: CompactionObservation) =>
    observe(() => {
      const valid = decodeCompactionObservation(event)
      if (Option.isSome(valid))
        active.sessionManager.appendCustomEntry(COMPACTION_OBSERVATION, valid.value)
    })
  let nativeSpan:
    | {
        readonly id: typeof NativeSpanId.Type
        readonly startedAt: number
        readonly reason: Extract<CompactionObservation, { kind: 'native-started' }>['reason']
      }
    | undefined
  let pendingCommit:
    | { readonly entry: CompactionEntryDraft; readonly job: Preparation; remaining: number }
    | undefined
  let handoffJob: Preparation | undefined
  let pendingHandoff:
    | { readonly job: Preparation; readonly result: Native.CompactionResult }
    | undefined
  let session: AgentSession | undefined
  let generation = 0
  let state: State = { phase: 'dormant' }
  let lastAttempt: AttemptSignature | undefined
  let removeInput: (() => void) | undefined
  let unsubscribe: (() => void) | undefined
  let publication:
    | {
        readonly entry: CompactionEntryDraft
        readonly job: Preparation
        readonly result: Native.CompactionResult
        readonly validatedLeafId: string | null
        readonly validatedEntries: BoundaryState['entries']
      }
    | undefined
  let announcement: Fiber.Fiber<void> | undefined
  const fencedRunners = new WeakSet<AgentSession['extensionRunner']>()
  const takePublication = () => {
    const proposed = publication
    publication = undefined
    return proposed
  }

  const announce = (active: AgentSession, compactionEntry: CompactionEntry) => {
    announcement = runFork(
      Effect.promise(() =>
        active.extensionRunner.emit({
          type: 'session_compact',
          compactionEntry,
          fromExtension: true,
          reason: 'threshold',
          willRetry: false,
        })
      ).pipe(Effect.ignoreCause)
    )
  }

  const endPreparation = (
    job: Preparation,
    outcome: Extract<CompactionObservation, { kind: 'background-ended' }>['outcome']
  ) => {
    if (job.observation.phase === 'ended') return
    const now = performance.now()
    updateActivity(job, false, now)
    const activeRunOverlapMs = job.observation.overlapMs
    job.observation = { phase: 'ended' }
    record(job.session, {
      runId,
      kind: 'background-ended',
      id: job.id,
      outcome,
      elapsedMs: now - job.startedAt,
      activeRunOverlapMs,
    })
  }

  const invalidate = (phase: 'dormant' | 'suspended' | 'closed', reason: DiscardReason) => {
    if (state.phase === 'closed') return
    pendingSchedule = false
    generation += 1
    const job =
      state.phase === 'preparing' || state.phase === 'ready'
        ? state.job
        : (publication?.job ?? pendingCommit?.job ?? pendingHandoff?.job)
    if (state.phase === 'preparing' || state.phase === 'ready') state.job.controller.abort()
    state = { phase }
    const committed = pendingCommit
    pendingCommit = undefined
    const handed = pendingHandoff
    pendingHandoff = undefined
    if (job) runSync(Deferred.succeed(job.settled, undefined))
    let committedTarget:
      | Pick<CompactionEntryDraft, 'summary' | 'firstKeptEntryId' | 'details'>
      | undefined
    if (job !== undefined) {
      if (committed?.job === job) committedTarget = committed.entry
      else if (handed?.job === job) committedTarget = handed.result
    }
    const committedEntry =
      job !== undefined && committedTarget !== undefined
        ? job.session.sessionManager
            .getBranch()
            .findLast(entry => matchesCommit(entry, committedTarget))
        : undefined
    if (job) {
      if (committedEntry)
        endPreparation(job, {
          kind: 'applied',
          placement: 'boundary',
          entryId: committedEntry.id,
        })
      else endPreparation(job, { kind: 'discarded', reason })
    }
    if (phase === 'closed' && session) record(session, { runId, kind: 'detached' })
  }

  const valid = (
    job: Preparation,
    entries = job.session.sessionManager.buildSessionProjection().entries,
    branch: readonly SessionEntry[] = job.session.sessionManager.getBranch(),
    allowCompacting = false
  ): boolean => {
    if (session !== job.session || generation !== job.generation || job.controller.signal.aborted)
      return false
    if (!job.session.autoCompactionEnabled || (!allowCompacting && job.session.isCompacting))
      return false
    if (branch.length < job.branchIds.length) return false
    if (!job.branchIds.every((id, index) => branch[index]?.id === id)) return false
    for (let index = job.branchIds.length; index < branch.length; index++) {
      if (branch[index]?.type === 'compaction') return false
    }
    const current = fingerprint(entries, job.projection.length)
    return job.projection.every((value, index) => current[index] === value)
  }

  type SessionProjection = ReturnType<AgentSession['sessionManager']['buildSessionProjection']>

  type ApplicationDecision =
    | { readonly kind: 'apply'; readonly tokensBefore: number }
    | { readonly kind: 'wait' }
    | { readonly kind: 'stale' }

  const evaluateApplication = (
    active: AgentSession,
    result: Native.CompactionResult,
    context?: {
      readonly boundary?: BoundaryState
      readonly branch?: readonly SessionEntry[]
      readonly projection?: SessionProjection
      readonly requireThreshold?: boolean
    }
  ): ApplicationDecision => {
    const native = loadedNative
    if (native === undefined) return { kind: 'stale' }
    const { model } = active
    if (!model) return { kind: 'stale' }
    const settings = active.settingsManager.getCompactionSettings(model)
    if (!settings.enabled) return { kind: 'stale' }
    const boundary = context?.boundary
    const projection: SessionProjection = boundary
      ? {
          entries: boundary.context.contextEntries,
          messages: boundary.context.contextMessages,
          thinkingLevel: 'off',
          model: null,
        }
      : (context?.projection ?? active.sessionManager.buildSessionProjection())
    let branch: SessionEntry[]
    if (boundary) {
      const baseBranch = context?.branch ?? active.sessionManager.getBranch()
      if (boundary.entries.length === 0) {
        branch = baseBranch as SessionEntry[]
      } else {
        const ids = new Set(baseBranch.map(entry => entry.id))
        branch = [...baseBranch]
        for (const entry of projection.entries) {
          if (!ids.has(entry.sourceEntry.id)) branch.push(entry.sourceEntry)
        }
      }
    } else {
      branch = (context?.branch ?? active.sessionManager.getBranch()) as SessionEntry[]
    }
    const stopReason = latestAssistantStopReason(projection.messages)
    if (stopReason === 'length' || stopReason === 'error') return { kind: 'stale' }
    const tokensBefore = native.estimateProjectedContextTokens(projection, branch).tokens
    const window = isVirtualModel(model)
      ? (active.getContextUsage()?.contextWindow ?? model.contextWindow)
      : model.contextWindow
    if (tokensBefore > window) return { kind: 'stale' }
    const keptIndex = projection.entries.findIndex(
      entry => entry.sourceEntry.id === result.firstKeptEntryId
    )
    if (keptIndex === -1) return { kind: 'stale' }
    const threshold = window - settings.reserveTokens
    if (tokensBefore <= threshold)
      return context?.requireThreshold === false
        ? { kind: 'apply', tokensBefore }
        : { kind: 'wait' }
    const postMessages: AgentSession['messages'][number][] = [
      ...projection.messages.filter(message => message.role === 'system'),
      {
        role: 'compactionSummary',
        summary: result.summary,
        tokensBefore,
        timestamp: 0,
      },
      ...projection.entries
        .slice(keptIndex)
        .flatMap(entry => entry.messages.filter(message => message.role !== 'system')),
    ]
    const keptTokens = native.estimateProjectedContextTokens(
      { ...projection, entries: [], messages: postMessages },
      []
    ).tokens
    return keptTokens <= threshold ? { kind: 'apply', tokensBefore } : { kind: 'stale' }
  }

  const applyIdle = (validated?: {
    readonly job: Preparation
    readonly branch: readonly SessionEntry[]
    readonly projection: SessionProjection
  }) => {
    const ready = state
    if (loadedNative === undefined || ready.phase !== 'ready' || !ready.job.session.isIdle) return
    const active = ready.job.session
    let branch: readonly SessionEntry[]
    let projection: SessionProjection
    if (validated !== undefined && validated.job === ready.job) {
      ;({ branch, projection } = validated)
    } else {
      branch = active.sessionManager.getBranch()
      projection = active.sessionManager.buildSessionProjection()
      if (!valid(ready.job, projection.entries, branch)) {
        invalidate('dormant', 'stale-context')
        return
      }
    }
    const decision = evaluateApplication(active, ready.result, { branch, projection })
    if (decision.kind === 'wait') return
    if (decision.kind === 'stale') {
      invalidate('dormant', 'stale-context')
      return
    }
    state = { phase: 'dormant' }
    const entryId = active.sessionManager.appendCompaction(
      ready.result.summary,
      ready.result.firstKeptEntryId,
      decision.tokensBefore,
      ready.result.details,
      true
    )
    endPreparation(ready.job, { kind: 'applied', placement: 'idle', entryId })
    active.refreshContext()
    const entry = active.sessionManager.getEntry(entryId)
    if (entry?.type === 'compaction') announce(active, entry)
  }

  const generate = Effect.fnUntraced(function* (job: Preparation) {
    const active = job.session
    const { signal } = job.controller
    const convertMessages = (messages: readonly AgentSession['messages'][number][]) =>
      Effect.tryPromise({
        try: () => Promise.resolve(active.agent.convertToLlm([...messages])),
        catch: inferenceFailure,
      })
    const route = isVirtualModel(job.model)
      ? yield* Effect.gen(function* () {
          const llmForRouting = yield* convertMessages(job.messages)
          return yield* Effect.tryPromise({
            try: () =>
              active.modelRuntime.resolveModel(job.model, llmForRouting, {
                reason: 'direct',
                thinkingLevel: job.thinkingLevel,
                signal,
              }),
            catch: inferenceFailure,
          })
        })
      : { model: job.model, thinkingLevel: job.thinkingLevel }
    if (signal.aborted) return
    const recordUsage = (requestModel: Model, response: Awaited<ReturnType<Stream>>) => {
      runFork(
        Effect.tryPromise({ try: () => response.result(), catch: inferenceFailure }).pipe(
          Effect.flatMap(message =>
            Effect.sync(() => {
              const { usage } = message
              if (
                usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0 ||
                usage.cost.total > 0
              )
                active.sessionManager.appendUsage(
                  BACKGROUND_COMPACTION_USAGE,
                  requestModel.provider,
                  requestModel.id,
                  usage,
                  job.id
                )
            })
          ),
          Effect.ignoreCause
        )
      )
    }
    const nativeStream: Stream = async (requestModel, context, options) => {
      if (signal.aborted || generation !== job.generation)
        throw new Error('Background compaction cancelled')
      const response = await job.stream(requestModel, context, {
        ...options,
        ...job.providerOptions,
      })
      recordUsage(requestModel, response)
      return response
    }
    const runCompact = (preparation: Native.CompactionPreparation) =>
      Effect.tryPromise({
        try: () =>
          api.compact(
            preparation,
            route.model,
            undefined,
            undefined,
            undefined,
            signal,
            'off',
            nativeStream,
            undefined,
            job.retry
          ),
        catch: inferenceFailure,
      })
    const runNativeCompact = Effect.fnUntraced(function* () {
      if (
        job.preparation.isSplitTurn &&
        job.preparation.turnPrefixMessages.length > 0 &&
        job.preparation.messagesToSummarize.length > 0
      ) {
        const abortBoth = () =>
          Effect.sync(() => {
            job.controller.abort()
          })
        const [historyResult, turnResult] = yield* Effect.all(
          [
            runCompact({
              ...job.preparation,
              isSplitTurn: false,
              turnPrefixMessages: [],
              fileOps: { read: new Set(), written: new Set(), edited: new Set() },
            }).pipe(Effect.tapError(abortBoth)),
            runCompact({
              ...job.preparation,
              messagesToSummarize: [],
              previousSummary: undefined,
            }).pipe(Effect.tapError(abortBoth)),
          ],
          { concurrency: 2 }
        )
        if (!turnResult.summary.startsWith(NO_PRIOR_HISTORY))
          return yield* inferenceFailure('Unexpected split-turn summary prefix')
        return {
          ...turnResult,
          summary: `${historyResult.summary}${turnResult.summary.slice(NO_PRIOR_HISTORY.length)}`,
        }
      }
      return yield* runCompact(job.preparation)
    })
    const runForkedCompact = Effect.fnUntraced(function* (): Effect.fn.Return<
      | { readonly kind: 'ok'; readonly result: Native.CompactionResult }
      | { readonly kind: 'fallback' },
      PiError
    > {
      const native = loadedNative
      if (
        native === undefined ||
        !FORK_SAFE_APIS.has(route.model.api) ||
        job.messages.length === 0 ||
        job.tokensBefore + FORK_SUMMARY_OVERHEAD_TOKENS >= job.contextWindow
      )
        return { kind: 'fallback' }
      const transformed = yield* Effect.tryPromise({
        try: () =>
          active.agent.transformContext
            ? active.agent.transformContext([...job.messages], signal)
            : Promise.resolve([...job.messages]),
        catch: inferenceFailure,
      })
      if (signal.aborted) return yield* inferenceFailure('Background compaction cancelled')
      const llmMessages = yield* convertMessages(transformed)
      if (!llmMessages.some(message => message.role !== 'system')) return { kind: 'fallback' }
      const reasoning = forkReasoningLevel(
        route.model,
        route.thinkingLevel,
        active.modelRuntime.isUsingOAuth(route.model.provider)
      )
      const directAnthropic = isDirectAnthropicWithoutAffinity(route.model)
      const useModelRuntimeDirectly = !job.cacheWarmingOff && !directAnthropic
      const sessionId = directAnthropic && !job.cacheWarmingOff ? undefined : job.sessionId
      const forkedStream: Stream = async (requestModel, context, options) => {
        if (signal.aborted || generation !== job.generation)
          throw new Error('Background compaction cancelled')
        const {
          cacheRetention: _omitNoCache,
          sessionId: _omitRandomSession,
          ...rest
        } = options ?? {}
        const forkedOptions: NonNullable<Parameters<Stream>[2]> = {
          ...rest,
          ...job.providerOptions,
          ...(job.thinkingBudgets === undefined ? {} : { thinkingBudgets: job.thinkingBudgets }),
          ...(sessionId === undefined ? {} : { sessionId }),
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(requestModel.api === 'openai-codex-responses' ? { transport: 'sse' as const } : {}),
          disableContinuation: true,
        }
        const response = useModelRuntimeDirectly
          ? await active.modelRuntime.streamSimple(requestModel, context, forkedOptions)
          : await job.stream(requestModel, context, forkedOptions)
        recordUsage(requestModel, response)
        return response
      }
      const promptMessage: Extract<
        Parameters<typeof native.completeSummarization>[1]['messages'][number],
        { role: 'user' }
      > = {
        role: 'user',
        content: [
          {
            type: 'text',
            text: buildForkSummarizationPrompt(job.preparation.previousSummary !== undefined),
          },
        ],
        timestamp: Date.now(),
      }
      const forkedMessages = [...llmMessages, promptMessage]
      const forkedContext: Parameters<typeof native.completeSummarization>[1] =
        loadedPiAi === undefined
          ? ({ messages: forkedMessages } as Parameters<typeof native.completeSummarization>[1])
          : loadedPiAi.normalizeContext({ messages: forkedMessages })
      const isFallbackErrorText = (text: string | undefined): boolean =>
        fallbackOverflowErrorText(text) || isForkPromptShapeError(text)
      const response = yield* Effect.tryPromise({
        try: () =>
          native.completeSummarization(
            route.model,
            forkedContext,
            { signal, ...(reasoning === undefined ? {} : { reasoning }) },
            forkedStream,
            job.retry
          ),
        catch: inferenceFailure,
      }).pipe(
        Effect.catchIf(
          error =>
            !signal.aborted &&
            isFallbackErrorText(
              error.cause instanceof Error ? error.cause.message : String(error.cause ?? '')
            ),
          () => Effect.undefined
        )
      )
      if (response === undefined) return { kind: 'fallback' }
      if (signal.aborted || response.stopReason === 'aborted')
        return yield* inferenceFailure('Background compaction cancelled')
      if (
        response.stopReason === 'length' ||
        (loadedPiAi === undefined
          ? response.stopReason === 'error' && fallbackOverflowErrorText(response.errorMessage)
          : loadedPiAi.isContextOverflow(response, job.contextWindow)) ||
        (response.stopReason === 'error' && isForkPromptShapeError(response.errorMessage))
      )
        return { kind: 'fallback' }
      const failure = native.getSummarizationFailure(response, 'Summarization')
      if (failure !== undefined) return yield* inferenceFailure(failure)
      if (response.content.some(block => block.type === 'toolCall')) return { kind: 'fallback' }
      const text = extractAssistantText(response.content)
      if (text.length === 0) return { kind: 'fallback' }
      const files = formatFileOperations(job.preparation.fileOps)
      return {
        kind: 'ok',
        result: {
          summary: `${text}${files.suffix}`,
          firstKeptEntryId: job.preparation.firstKeptEntryId,
          tokensBefore: job.preparation.tokensBefore,
          usage: response.usage,
          details: { readFiles: files.readFiles, modifiedFiles: files.modifiedFiles },
        },
      }
    })
    const forked = yield* runForkedCompact()
    const result = forked.kind === 'ok' ? forked.result : yield* runNativeCompact()
    if (state.phase !== 'preparing' || state.job !== job) return
    const thresholdCompacting = handoffJob === job || nativeSpan?.reason === 'threshold'
    const branch = active.sessionManager.getBranch()
    const projection = active.sessionManager.buildSessionProjection()
    if (!valid(job, projection.entries, branch, thresholdCompacting)) {
      invalidate('dormant', 'stale-context')
      return
    }
    const now = performance.now()
    updateActivity(job, false, now)
    if (job.observation.phase === 'preparing') {
      const activeRunOverlapMs = job.observation.overlapMs
      job.observation = { phase: 'ready', overlapMs: activeRunOverlapMs }
      record(active, {
        runId,
        kind: 'background-ready',
        id: job.id,
        preparationMs: now - job.startedAt,
        activeRunOverlapMs,
      })
    }
    state = { phase: 'ready', job, result }
    yield* Deferred.succeed(job.settled, result)
    if (!thresholdCompacting) applyIdle({ job, branch, projection })
  })

  const ensureNative = () => {
    if (loadedNative !== undefined || nativeLoading || state.phase === 'closed') return
    nativeLoading = true
    runFork(
      loadNative.pipe(
        Effect.tap(loaded =>
          Effect.sync(() => {
            loadedNative = loaded
            cachedNative.set(packageRoot, loaded)
            if (pendingSchedule && state.phase === 'dormant') {
              pendingSchedule = false
              observe(schedule)
            }
          })
        ),
        Effect.ensuring(
          Effect.sync(() => {
            nativeLoading = false
          })
        ),
        Effect.ignoreCause
      )
    )
  }

  const schedule = () => {
    const active = session
    if (!active || state.phase !== 'dormant' || active.isCompacting) return
    const { model } = active
    if (!model) return
    const settings = active.settingsManager.getCompactionSettings(model)
    if (!settings.enabled) return
    const isVirtual = isVirtualModel(model)
    const window = isVirtual
      ? (active.getContextUsage()?.contextWindow ?? model.contextWindow)
      : model.contextWindow
    const threshold = window - settings.reserveTokens
    const quickTokens = fastProjectedTokens(active, api)
    if (
      quickTokens !== undefined &&
      (quickTokens <= threshold - advanceWindow(threshold) || quickTokens > threshold)
    )
      return
    const native = loadedNative
    if (native === undefined) {
      pendingSchedule = true
      ensureNative()
      return
    }
    const branch = active.sessionManager.getBranch()
    const projection = active.sessionManager.buildSessionProjection()
    const tokens = quickTokens ?? native.estimateProjectedContextTokens(projection, branch).tokens
    if (tokens <= threshold - advanceWindow(threshold) || tokens > threshold) return
    const projected = fingerprint(projection.entries)
    const attempt: AttemptSignature = {
      provider: model.provider,
      modelId: model.id,
      enabled: settings.enabled,
      reserveTokens: settings.reserveTokens,
      keepRecentTokens: settings.keepRecentTokens,
      projected,
    }
    if (sameAttempt(lastAttempt, attempt)) return
    const prepSettings = {
      ...settings,
      keepRecentTokens: Math.min(settings.keepRecentTokens, BACKGROUND_KEEP_RECENT_FLOOR),
    }
    const preparation = native.prepareCompaction(branch, prepSettings)
    if (!preparation) return
    inheritFiles(preparation, branch)
    lastAttempt = attempt
    const provider = active.settingsManager.getProviderRetrySettings()
    const timeout = active.settingsManager.getHttpIdleTimeoutMs()
    const startedAt = performance.now()
    const job: Preparation = {
      id: Schema.decodeSync(PreparationId)(randomUUID()),
      startedAt,
      observation: {
        phase: 'preparing',
        overlapMs: 0,
        activeSince: active.isStreaming ? startedAt : undefined,
      },
      session: active,
      generation,
      branchIds: branch.map(entry => entry.id),
      projection: projected,
      controller: new AbortController(),
      settled: runSync(Deferred.make<Native.CompactionResult | undefined>()),
      preparation: shallowPreparation(preparation),
      model: { ...model },
      thinkingLevel: active.thinkingLevel,
      thinkingBudgets: active.settingsManager.getThinkingBudgets(),
      sessionId: active.sessionId,
      cacheWarmingOff: active.settingsManager.getCacheWarmingMode() === 'off',
      tokensBefore: tokens,
      contextWindow: window,
      messages: [...projection.messages],
      retry: active.settingsManager.getRetrySettings(),
      stream: active.agent.streamFunction,
      providerOptions: {
        timeoutMs: provider.timeoutMs ?? (timeout === 0 ? 2147483647 : timeout),
        maxRetries: provider.maxRetries,
        maxRetryDelayMs: provider.maxRetryDelayMs,
        websocketConnectTimeoutMs: active.settingsManager.getWebSocketConnectTimeoutMs(),
      },
    }
    state = { phase: 'preparing', job }
    record(active, { runId, kind: 'background-started', id: job.id })
    runFork(
      generate(job).pipe(
        Effect.catchCause(() =>
          Effect.sync(() => {
            if (state.phase === 'preparing' && state.job === job) {
              state = { phase: 'dormant' }
              endPreparation(job, { kind: 'discarded', reason: 'failure' })
            }
          })
        ),
        Effect.ensuring(Deferred.succeed(job.settled, undefined))
      )
    )
  }

  const boundary = (event: BoundaryState): BoundaryResult | undefined => {
    if (event.outcome !== 'completed') {
      invalidate('suspended', event.outcome === 'aborted' ? 'abort' : 'failure')
      return
    }
    if (latestAssistantStopReason(event.context.contextMessages) === 'length') {
      invalidate('dormant', 'stale-context')
      return
    }
    const ready = state
    if (ready.phase !== 'ready') return
    const active = ready.job.session
    const branch = active.sessionManager.getBranch()
    if (!valid(ready.job, event.context.contextEntries, branch)) {
      invalidate('dormant', 'stale-context')
      return
    }
    const decision = evaluateApplication(active, ready.result, { boundary: event, branch })
    if (decision.kind === 'wait') return
    if (decision.kind === 'stale') {
      invalidate('dormant', 'stale-context')
      return
    }
    state = { phase: 'dormant' }
    const entry: CompactionEntryDraft = {
      type: 'compaction',
      summary: ready.result.summary,
      firstKeptEntryId: ready.result.firstKeptEntryId,
      details: ready.result.details,
    }
    publication = {
      entry,
      job: ready.job,
      result: ready.result,
      validatedLeafId: active.sessionManager.getLeafId(),
      validatedEntries: event.entries,
    }
    return { entries: [...event.entries, entry] }
  }

  const fenceBoundary = (active: AgentSession) => {
    const runner = active.extensionRunner
    if (fencedRunners.has(runner)) return
    fencedRunners.add(runner)
    const emitEvent = runner.emit.bind(runner)
    runner.emit = event => {
      if (event.type === 'session_shutdown')
        invalidate(
          event.reason === 'reload' ? 'suspended' : 'closed',
          event.reason === 'reload' ? 'reload' : 'shutdown'
        )
      return emitEvent(event)
    }
    const emit = runner.emitBoundary.bind(runner)
    runner.emitBoundary = (event, buildContext) => {
      if (state.phase !== 'ready' && state.phase !== 'preparing' && publication === undefined)
        return emit(event, buildContext)
      return Effect.runPromiseWith(services)(
        Effect.gen(function* () {
          takePublication()
          const result = yield* Effect.promise(() => emit(event, buildContext))
          const proposed = takePublication()
          if (!proposed) return result
          const entries = result.entries.filter(
            entry =>
              entry.type !== 'compaction' ||
              entry.summary !== proposed.entry.summary ||
              entry.firstKeptEntryId !== proposed.entry.firstKeptEntryId
          )
          if (entries.length === result.entries.length) {
            endPreparation(proposed.job, { kind: 'discarded', reason: 'boundary-rejected' })
            return result
          }
          const remaining = result.entries.indexOf(proposed.entry)
          pendingCommit = remaining === -1 ? undefined : { ...proposed, remaining }
          const unchangedEntries =
            entries.length === proposed.validatedEntries.length &&
            entries.every((item, index) => item === proposed.validatedEntries[index])
          if (
            unchangedEntries &&
            session === active &&
            generation === proposed.job.generation &&
            !proposed.job.controller.signal.aborted &&
            active.autoCompactionEnabled &&
            !active.isCompacting &&
            active.sessionManager.getLeafId() === proposed.validatedLeafId
          )
            return result
          const context = yield* Effect.promise(() => Promise.resolve(buildContext(entries)))
          const branch = active.sessionManager.getBranch()
          if (
            valid(proposed.job, context.contextEntries, branch) &&
            evaluateApplication(active, proposed.result, {
              boundary: {
                ...event,
                entries,
                context,
                continue: result.continue,
              },
              branch,
            }).kind === 'apply'
          )
            return result
          endPreparation(proposed.job, { kind: 'discarded', reason: 'stale-context' })
          pendingCommit = undefined
          return { ...result, entries, context }
        })
      )
    }
  }

  const factory: ExtensionFactory = pi => {
    pi.on('context_with_system', (event, ctx) => {
      const selected = ctx.model
      const model = selected && isVirtualModel(selected) ? session?.routedModel?.model : selected
      if (!model) return undefined
      const messages = splitCompactedSystem(model, event.messages, ctx.sessionManager.getBranch())
      return messages === undefined ? undefined : { messages }
    })
    pi.on('input', () => {
      if (state.phase === 'suspended') state = { phase: 'dormant' }
    })
    pi.on('session_start', (_event, context) => {
      if (session) fenceBoundary(session)
      removeInput?.()
      if (interactive) {
        ensureKeys()
        removeInput = context.ui.onTerminalInput(data => {
          if (data === '\u001b' || (keys !== undefined && keys.matchesKey(data, keys.Key.escape)))
            invalidate('suspended', 'escape')
        })
      }
    })
    pi.on('session_shutdown', event => {
      invalidate(
        event.reason === 'reload' ? 'suspended' : 'closed',
        event.reason === 'reload' ? 'reload' : 'shutdown'
      )
      removeInput?.()
      removeInput = undefined
    })
    pi.on('session_before_compact', async event => {
      inheritFiles(event.preparation, event.branchEntries)
      if (event.reason !== 'threshold') {
        invalidate(event.reason === 'manual' ? 'suspended' : 'dormant', 'superseded')
        return
      }
      const active = session
      if (!active || (state.phase !== 'preparing' && state.phase !== 'ready')) return
      const { job } = state
      const initialBranch = active.sessionManager.getBranch()
      const initialProjection = active.sessionManager.buildSessionProjection()
      if (!valid(job, initialProjection.entries, initialBranch, true)) {
        invalidate('dormant', 'stale-context')
        return
      }
      const onAbort = () => {
        if ((state.phase === 'preparing' || state.phase === 'ready') && state.job === job)
          invalidate('dormant', 'abort')
      }
      if (event.signal.aborted) {
        onAbort()
        return
      }
      event.signal.addEventListener('abort', onAbort, { once: true })
      handoffJob = job
      try {
        const readyResult = state.phase === 'ready' ? state.result : undefined
        const wasReady = readyResult !== undefined
        const result =
          readyResult ?? (await Effect.runPromiseWith(services)(Deferred.await(job.settled)))
        if (
          result === undefined ||
          event.signal.aborted ||
          state.phase !== 'ready' ||
          state.job !== job
        ) {
          if ((state.phase === 'preparing' || state.phase === 'ready') && state.job === job)
            invalidate('dormant', event.signal.aborted ? 'abort' : 'stale-context')
          return
        }
        if (wasReady) {
          if (
            evaluateApplication(active, result, {
              branch: initialBranch,
              projection: initialProjection,
              requireThreshold: false,
            }).kind !== 'apply'
          ) {
            invalidate('dormant', 'stale-context')
            return
          }
        } else {
          const branch = active.sessionManager.getBranch()
          const projection = active.sessionManager.buildSessionProjection()
          if (
            !valid(job, projection.entries, branch, true) ||
            evaluateApplication(active, result, {
              branch,
              projection,
              requireThreshold: false,
            }).kind !== 'apply'
          ) {
            invalidate('dormant', 'stale-context')
            return
          }
        }
        state = { phase: 'dormant' }
        pendingHandoff = { job, result }
        return {
          compaction: {
            summary: result.summary,
            firstKeptEntryId: result.firstKeptEntryId,
            tokensBefore: event.preparation.tokensBefore,
            details: result.details,
          },
        }
      } finally {
        event.signal.removeEventListener('abort', onAbort)
        if (handoffJob === job) handoffJob = undefined
      }
    })
    pi.on('session_compact', event => {
      const handed = pendingHandoff
      if (!handed) return
      if (event.fromExtension && matchesCommit(event.compactionEntry, handed.result)) {
        pendingHandoff = undefined
        endPreparation(handed.job, {
          kind: 'applied',
          placement: 'boundary',
          entryId: event.compactionEntry.id,
        })
      }
    })
    pi.on('turn_end', boundary)
    pi.on('agent_before_settle', boundary)
  }

  const bindSession = (active: AgentSession) => {
    if (session) throw new Error('Background compaction serves only one AgentSession')
    session = active
    record(active, { runId, kind: 'attached' })
    fenceBoundary(active)
    closers.set(active, () => invalidate('closed', 'shutdown'))
    const abort = active.abort.bind(active)
    active.abort = () => {
      invalidate('suspended', 'abort')
      return abort()
    }
    const dispose = active.dispose.bind(active)
    active.dispose = () => {
      invalidate('closed', 'shutdown')
      removeInput?.()
      unsubscribe?.()
      dispose()
    }
    const reload = active.reload.bind(active)
    active.reload = options => {
      invalidate('suspended', 'reload')
      return reload(options)
    }
    const prepareRequest = active.agent.prepareRequest?.bind(active.agent)
    active.agent.prepareRequest = async (request, signal): Promise<RequestUpdate | undefined> => {
      const pending = announcement
      if (pending) await Effect.runPromiseWith(services)(Fiber.await(pending))
      return (await prepareRequest?.(request, signal)) || undefined
    }
    const navigate = active.navigateTree.bind(active)
    active.navigateTree = (target, options) => {
      invalidate('suspended', 'navigation')
      return navigate(target, options)
    }
    unsubscribe = active.subscribe(event => {
      if (event.type === 'compaction_start') {
        if (event.reason !== 'threshold')
          invalidate(event.reason === 'manual' ? 'suspended' : 'dormant', 'superseded')
        nativeSpan = {
          id: Schema.decodeSync(NativeSpanId)(randomUUID()),
          startedAt: performance.now(),
          reason: event.reason,
        }
        record(active, { runId, kind: 'native-started', id: nativeSpan.id, reason: event.reason })
      } else if (event.type === 'compaction_end') {
        const span = nativeSpan
        nativeSpan = undefined
        const handed = pendingHandoff
        if (handed) {
          pendingHandoff = undefined
          endPreparation(handed.job, {
            kind: 'discarded',
            reason: event.aborted ? 'abort' : 'boundary-rejected',
          })
        } else if (
          span?.reason === 'threshold' &&
          (state.phase === 'preparing' || state.phase === 'ready')
        ) {
          if (event.result) invalidate('dormant', 'superseded')
          else if (event.aborted) invalidate('dormant', 'abort')
          else if (state.phase === 'ready') observe(applyIdle)
        }
        const unsuccessful = event.aborted ? 'aborted' : 'failed'
        if (span && span.reason === event.reason)
          record(active, {
            runId,
            kind: 'native-ended',
            id: span.id,
            outcome: event.result ? 'completed' : unsuccessful,
            elapsedMs: performance.now() - span.startedAt,
          })
      } else if (event.type === 'entry_appended' && pendingCommit) {
        const proposed = pendingCommit
        if (proposed.remaining-- === 0) {
          pendingCommit = undefined
          if (matchesCommit(event.entry, proposed.entry)) {
            endPreparation(proposed.job, {
              kind: 'applied',
              placement: 'boundary',
              entryId: event.entry.id,
            })
            announce(active, event.entry)
          }
        }
      } else if (event.type === 'agent_start' || event.type === 'agent_end') {
        if (state.phase === 'preparing')
          updateActivity(state.job, event.type === 'agent_start', performance.now())
      } else if (event.type === 'turn_end') {
        if (event.message.role === 'assistant' && event.message.stopReason === 'aborted')
          invalidate('suspended', 'abort')
        else if (event.message.role === 'assistant' && event.message.stopReason === 'error')
          invalidate('suspended', 'failure')
        else if (event.message.role === 'assistant' && event.message.stopReason === 'length')
          invalidate('dormant', 'stale-context')
        else observe(schedule)
      } else if (event.type === 'agent_settled') observe(applyIdle)
    })
  }
  return { factory, bindSession }
})
