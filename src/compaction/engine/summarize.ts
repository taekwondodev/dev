import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import type { Usage } from '@earendil-works/pi-ai'
import {
  loadPiAiCompactionHelpers,
  loadPiCompactionInternals,
  type PiAiCompactionHelpers,
  type PiCompactionInternals,
  type PiCompactionPreparation,
  type PiCompactionResult,
} from '../../core/pi-internals.ts'
import { PiError } from '../../core/pi-runtime.ts'
import { BACKGROUND_COMPACTION_USAGE } from '../observation.ts'
import { formatCompactionArchive, stripCompactionTrailer } from '../archive.ts'
import { isVirtualModel, modelCompat } from '../background.ts'
import type { Model, Preparation, Stream } from './projection.ts'

const FORK_SUMMARY_OVERHEAD_TOKENS = 4096
const NO_PRIOR_HISTORY = 'No prior history.'
const TOOL_RESULT_MAX_CHARS = 2000
const MAX_SUMMARY_MODIFIED_FILES = 25
const MAX_SUMMARY_READ_FILES = 15

export const SUMMARIZATION_SYSTEM_PROMPT =
  'You are a context summarization assistant. Your task is to read a conversation and produce a structured checkpoint summary following the exact format specified. Do NOT continue the conversation, do NOT call any tools, and do NOT respond to user requests. ONLY output the structured summary.'

const BOUNDED_SUMMARIZATION_FORMAT = `Use this EXACT format and stay within the length budget (target ~900-1,300 tokens; hard cap 1,600 tokens):

## Goal
[1-3 concise bullets of overall objective and current active workstream.]

## Constraints & Preferences
- [Only STILL-ACTIVE user constraints and repository rules. Drop constraints for finished workstreams.]
- [Or "(none)" if none apply]

## Progress
### Done
- [x] [Collapse each completed milestone or task into ONE single line (commit hash + brief result). Do NOT enumerate every file or sub-stage of already-finished work.]

### In Progress
- [ ] [Exact current unfinished items]

### Blocked
- [Current blockers, if any]

## Active Decisions
- **[Decision]**: [1-line rationale. Drop superseded decisions or decisions scoped only to already-completed work.]

## Next Steps
1. [Ordered list of immediate next actions]

## Critical Context
- [Only exact facts needed for the next turn (HEAD/base commits, active failing checks, exact file paths, function names, and error messages). Do NOT archive old logs or historical metrics when the full session log remains on disk.]
- [Or "(none)" if not applicable]`

const buildForkSummarizationPrompt = (hasPreviousSummary: boolean): string =>
  hasPreviousSummary
    ? `You are a context summarization assistant. Do NOT continue the conversation, do NOT call any tools, and do NOT respond to user requests. ONLY output the updated structured checkpoint summary.

Rewrite and compress the previous compaction summary plus the new conversation messages above into a SINGLE fresh, bounded checkpoint summary that another turn will use to continue work. The most recent messages will remain verbatim after this checkpoint.
- Treat the length budget (~900-1,300 tokens, hard cap 1,600 tokens) as mandatory: the summary MUST NOT grow monotonically across compactions.
- Collapse completed milestones into 1 line each; delete per-stage and per-file implementation logs of finished work.
- Remove superseded decisions, resolved blockers, completed steps, and any <compaction-archive> block (a fresh archive pointer is appended automatically).
- Preserve active constraints, exact active file paths, function names, commit hashes, error messages, and immediate next steps.

${BOUNDED_SUMMARIZATION_FORMAT}`
    : `You are a context summarization assistant. Do NOT continue the conversation, do NOT call any tools, and do NOT respond to user requests. ONLY output the structured checkpoint summary.

Summarize the conversation above into a compact checkpoint summary that another turn will use to continue work after earlier messages are compacted. The most recent messages will remain verbatim after this checkpoint. Optimize for high signal-to-noise rather than exhaustive history.

${BOUNDED_SUMMARIZATION_FORMAT}`

const buildSerializedSummarizationPrompt = (
  hasPreviousSummary: boolean,
  customInstructions?: string
): string => {
  const base = hasPreviousSummary
    ? `The messages above are NEW conversation messages to consolidate with the existing summary provided in <previous-summary> tags into a SINGLE fresh, bounded checkpoint summary.
- Treat the length budget (~900-1,300 tokens, hard cap 1,600 tokens) as mandatory: the summary MUST NOT grow monotonically across compactions.
- Collapse completed milestones into 1 line each; delete per-stage and per-file implementation logs of finished work.
- Remove superseded decisions, resolved blockers, completed steps, and any <compaction-archive> block (a fresh archive pointer is appended automatically).
- Preserve active constraints, exact active file paths, function names, commit hashes, error messages, and immediate next steps.

${BOUNDED_SUMMARIZATION_FORMAT}`
    : `The messages above are a conversation to summarize into a compact checkpoint summary for continuing work. Optimize for high signal-to-noise rather than exhaustive history.

${BOUNDED_SUMMARIZATION_FORMAT}`
  return customInstructions ? `${base}\n\nAdditional focus: ${customInstructions}` : base
}

const TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above (target <= 400 tokens). This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`

const inferenceFailure = (cause: unknown) =>
  new PiError({ message: 'Compaction inference failed', cause })

const FORK_SAFE_APIS = new Set<string>([
  'openai-completions',
  'mistral-conversations',
  'openai-responses',
  'azure-openai-responses',
  'openai-codex-responses',
  'anthropic-messages',
  'bedrock-converse-stream',
  'google-generative-ai',
  'google-interactions',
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

const addFileOp = (
  toolName: string,
  args: Readonly<Record<string, unknown>> | undefined,
  fileOps: PiCompactionPreparation['fileOps']
): void => {
  const path = typeof args?.path === 'string' ? args.path : undefined
  if (!path) return
  if (toolName === 'read') fileOps.read.add(path)
  else if (toolName === 'write') fileOps.written.add(path)
  else if (toolName === 'edit') fileOps.edited.add(path)
}

const extractCurrentFileOps = (
  preparation: PiCompactionPreparation
): PiCompactionPreparation['fileOps'] => {
  const fileOps: PiCompactionPreparation['fileOps'] = {
    read: new Set<string>(),
    written: new Set<string>(),
    edited: new Set<string>(),
  }
  const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]
  for (const message of messages) {
    if (message.role === 'toolResult') {
      const nested = (
        message as {
          readonly nestedCalls?: {
            readonly calls?: readonly {
              readonly name: string
              readonly arguments?: Readonly<Record<string, unknown>>
            }[]
          }
        }
      ).nestedCalls?.calls
      if (nested) {
        for (const call of nested) addFileOp(call.name, call.arguments, fileOps)
      }
      continue
    }
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block.type === 'toolCall')
        addFileOp(block.name, block.arguments as Readonly<Record<string, unknown>>, fileOps)
    }
  }
  return fileOps
}

const capList = (items: readonly string[], limit: number): readonly string[] =>
  items.length <= limit ? items : [...items.slice(0, limit), `... (+${items.length - limit} more)`]

const formatFileOperations = (fileOps: PiCompactionPreparation['fileOps']) => {
  const modified = new Set([...fileOps.edited, ...fileOps.written])
  const allRead = [...fileOps.read].filter(file => !modified.has(file)).toSorted()
  const allModified = [...modified].toSorted()
  const readFiles = allRead.slice(0, MAX_SUMMARY_READ_FILES)
  const modifiedFiles = allModified.slice(0, MAX_SUMMARY_MODIFIED_FILES)
  const sections: string[] = []
  if (allRead.length > 0)
    sections.push(
      `<read-files>\n${capList(allRead, MAX_SUMMARY_READ_FILES).join('\n')}\n</read-files>`
    )
  if (allModified.length > 0)
    sections.push(
      `<modified-files>\n${capList(allModified, MAX_SUMMARY_MODIFIED_FILES).join('\n')}\n</modified-files>`
    )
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

const extractTextParts = (
  content: string | readonly { readonly type: string; readonly text?: string }[]
): string => {
  if (typeof content === 'string') return content
  return content
    .flatMap(block => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
    .join('\n')
}

const truncateSerialized = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text
  const code = text.charCodeAt(maxChars - 1)
  const end = code >= 0xd800 && code <= 0xdbff ? maxChars - 1 : maxChars
  return `${text.slice(0, end)}\n\n[... ${text.length - end} more characters truncated]`
}

const serializeLlmMessages = (
  messages: readonly Awaited<ReturnType<AgentSession['agent']['convertToLlm']>>[number][]
): string => {
  const parts: string[] = []
  for (const message of messages) {
    if (message.role === 'user') {
      const text = extractTextParts(message.content)
      if (text) parts.push(`[User]: ${text}`)
    } else if (message.role === 'assistant') {
      const textBlocks: string[] = []
      const toolCalls: string[] = []
      for (const block of message.content) {
        if (block.type === 'text') textBlocks.push(block.text)
        else if (block.type === 'toolCall') {
          const args = Object.entries(block.arguments)
            .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
            .join(', ')
          toolCalls.push(`${block.name}(${args})`)
        }
      }
      if (textBlocks.length > 0) parts.push(`[Assistant]: ${textBlocks.join('\n')}`)
      if (toolCalls.length > 0) parts.push(`[Assistant tool calls]: ${toolCalls.join('; ')}`)
    } else if (message.role === 'toolResult') {
      const text = extractTextParts(message.content)
      if (text) parts.push(`[Tool result]: ${truncateSerialized(text, TOOL_RESULT_MAX_CHARS)}`)
    }
  }
  return parts.join('\n\n')
}

const combineUsage = (first: Usage | undefined, second: Usage): Usage =>
  first === undefined
    ? second
    : {
        input: first.input + second.input,
        output: first.output + second.output,
        cacheRead: first.cacheRead + second.cacheRead,
        cacheWrite: first.cacheWrite + second.cacheWrite,
        totalTokens: first.totalTokens + second.totalTokens,
        cost: {
          input: first.cost.input + second.cost.input,
          output: first.cost.output + second.cost.output,
          cacheRead: first.cost.cacheRead + second.cost.cacheRead,
          cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
          total: first.cost.total + second.cost.total,
        },
      }

const buildStandaloneContext = (
  promptText: string,
  loadedPiAi: PiAiCompactionHelpers | undefined
): Parameters<PiCompactionInternals['completeSummarization']>[1] => {
  const raw = {
    systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
    messages: [
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: promptText }],
        timestamp: Date.now(),
      },
    ],
  }
  return loadedPiAi === undefined
    ? (raw as unknown as Parameters<PiCompactionInternals['completeSummarization']>[1])
    : loadedPiAi.normalizeContext(raw)
}

export const loadCompactionInternals = Effect.fnUntraced(function* (
  packageRoot: string,
  loadedPiAi: PiAiCompactionHelpers | undefined
): Effect.fn.Return<
  { readonly native: PiCompactionInternals; readonly piAi: PiAiCompactionHelpers | undefined },
  PiError
> {
  const native = yield* Effect.tryPromise({
    try: () => loadPiCompactionInternals(packageRoot),
    catch: cause =>
      cause instanceof PiError
        ? cause
        : new PiError({ message: 'Cannot load native Pi compaction', cause }),
  })
  let piAi = loadedPiAi
  if (piAi === undefined) {
    const helpers = yield* Effect.tryPromise({
      try: () => loadPiAiCompactionHelpers(packageRoot),
      catch: cause =>
        cause instanceof PiError
          ? cause
          : new PiError({ message: 'Cannot load Pi compaction helpers', cause }),
    }).pipe(Effect.option)
    if (Option.isSome(helpers) && helpers.value !== undefined) piAi = helpers.value
  }
  return { native, piAi }
})

const runSerializedCompact = Effect.fnUntraced(function* (params: {
  readonly active: AgentSession
  readonly preparation: PiCompactionPreparation
  readonly model: Model
  readonly reasoning: NonNullable<Parameters<Stream>[2]>['reasoning']
  readonly stream: Stream
  readonly retry: ReturnType<AgentSession['settingsManager']['getRetrySettings']>
  readonly signal: AbortSignal
  readonly onAbortBoth?: () => void
  readonly customInstructions?: string
  readonly sessionFile: string | undefined
  readonly activeTools: readonly string[]
  readonly loadedNative: PiCompactionInternals
  readonly loadedPiAi: PiAiCompactionHelpers | undefined
}): Effect.fn.Return<PiCompactionResult, PiError> {
  const {
    active,
    preparation,
    model,
    reasoning,
    stream,
    retry,
    signal,
    onAbortBoth,
    customInstructions,
    sessionFile,
    activeTools,
    loadedNative,
    loadedPiAi,
  } = params

  const completeOne = Effect.fnUntraced(function* (
    promptText: string,
    label: string
  ): Effect.fn.Return<{ readonly text: string; readonly usage: Usage }, PiError> {
    const context = buildStandaloneContext(promptText, loadedPiAi)
    const response = yield* Effect.tryPromise({
      try: () =>
        loadedNative.completeSummarization(
          model,
          context,
          { signal, ...(reasoning === undefined ? {} : { reasoning }) },
          stream,
          retry
        ),
      catch: inferenceFailure,
    })
    if (signal.aborted || response.stopReason === 'aborted')
      return yield* inferenceFailure(`${label} cancelled`)
    const failure = loadedNative.getSummarizationFailure(response, label)
    if (failure !== undefined) return yield* inferenceFailure(failure)
    if (response.content.some(block => block.type === 'toolCall'))
      return yield* inferenceFailure(`${label} attempted to call a tool`)
    const text = stripCompactionTrailer(extractAssistantText(response.content))
    if (text.length === 0) return yield* inferenceFailure(`${label} returned empty summary`)
    return { text, usage: response.usage }
  })

  const serialize = (messages: readonly AgentSession['messages'][number][]) =>
    Effect.tryPromise({
      try: () => Promise.resolve(active.agent.convertToLlm([...messages])),
      catch: inferenceFailure,
    }).pipe(Effect.map(serializeLlmMessages))

  const summarizeHistory = Effect.fnUntraced(function* () {
    const conversationText = yield* serialize(preparation.messagesToSummarize)
    const previousClean =
      preparation.previousSummary === undefined
        ? undefined
        : stripCompactionTrailer(preparation.previousSummary)
    let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`
    if (previousClean !== undefined && previousClean.length > 0)
      promptText += `<previous-summary>\n${previousClean}\n</previous-summary>\n\n`
    promptText += buildSerializedSummarizationPrompt(
      previousClean !== undefined && previousClean.length > 0,
      customInstructions
    )
    return yield* completeOne(promptText, 'Summarization')
  })

  const summarizeTurnPrefix = Effect.fnUntraced(function* () {
    const conversationText = yield* serialize(preparation.turnPrefixMessages)
    let promptText = `# Conversation\n${conversationText}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`
    if (customInstructions) promptText += `\n\nAdditional focus: ${customInstructions}`
    return yield* completeOne(promptText, 'Turn prefix summarization')
  })

  let summaryText: string
  let totalUsage: Usage
  if (preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0) {
    if (preparation.messagesToSummarize.length > 0) {
      const abortBoth = () =>
        Effect.sync(() => {
          onAbortBoth?.()
        })
      const [historyResult, turnResult] = yield* Effect.all(
        [
          summarizeHistory().pipe(Effect.tapError(abortBoth)),
          summarizeTurnPrefix().pipe(Effect.tapError(abortBoth)),
        ],
        { concurrency: 2 }
      )
      summaryText = `${historyResult.text}\n\n---\n\n**Turn Context (split turn):**\n\n${turnResult.text}`
      totalUsage = combineUsage(historyResult.usage, turnResult.usage)
    } else {
      const priorText =
        preparation.previousSummary === undefined
          ? NO_PRIOR_HISTORY
          : stripCompactionTrailer(preparation.previousSummary)
      const turnResult = yield* summarizeTurnPrefix()
      summaryText = `${priorText || NO_PRIOR_HISTORY}\n\n---\n\n**Turn Context (split turn):**\n\n${turnResult.text}`
      totalUsage = turnResult.usage
    }
  } else {
    const historyResult = yield* summarizeHistory()
    summaryText = historyResult.text
    totalUsage = historyResult.usage
  }

  const files = formatFileOperations(extractCurrentFileOps(preparation))
  const archive = formatCompactionArchive(sessionFile, activeTools)
  return {
    summary: `${summaryText}${files.suffix}${archive}`,
    firstKeptEntryId: preparation.firstKeptEntryId,
    tokensBefore: preparation.tokensBefore,
    usage: totalUsage,
    details: { readFiles: files.readFiles, modifiedFiles: files.modifiedFiles },
  }
})

export const generateCompactionResult = Effect.fnUntraced(function* (params: {
  readonly job: Preparation
  readonly loadedNative: PiCompactionInternals | undefined
  readonly loadedPiAi: PiAiCompactionHelpers | undefined
  readonly runFork: ReturnType<typeof Effect.runForkWith<never>>
  readonly isCurrentGeneration: () => boolean
}): Effect.fn.Return<PiCompactionResult | undefined, PiError> {
  const { job, loadedNative, loadedPiAi, runFork, isCurrentGeneration } = params
  if (loadedNative === undefined) return undefined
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
  if (signal.aborted) return undefined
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
  const serializedStream: Stream = async (requestModel, context, options) => {
    if (signal.aborted || !isCurrentGeneration()) throw new Error('Background compaction cancelled')
    const response = await job.stream(requestModel, context, {
      ...options,
      ...job.providerOptions,
    })
    recordUsage(requestModel, response)
    return response
  }
  const runForkedCompact = Effect.fnUntraced(function* (): Effect.fn.Return<
    { readonly kind: 'ok'; readonly result: PiCompactionResult } | { readonly kind: 'fallback' },
    PiError
  > {
    if (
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
      if (signal.aborted || !isCurrentGeneration())
        throw new Error('Background compaction cancelled')
      const { cacheRetention: _omitNoCache, sessionId: _omitRandomSession, ...rest } = options ?? {}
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
      Parameters<typeof loadedNative.completeSummarization>[1]['messages'][number],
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
    const forkedContext: Parameters<typeof loadedNative.completeSummarization>[1] =
      loadedPiAi === undefined
        ? ({ messages: forkedMessages } as Parameters<typeof loadedNative.completeSummarization>[1])
        : loadedPiAi.normalizeContext({ messages: forkedMessages })
    const isFallbackErrorText = (text: string | undefined): boolean =>
      fallbackOverflowErrorText(text) || isForkPromptShapeError(text)
    const response = yield* Effect.tryPromise({
      try: () =>
        loadedNative.completeSummarization(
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
    const failure = loadedNative.getSummarizationFailure(response, 'Summarization')
    if (failure !== undefined) return yield* inferenceFailure(failure)
    if (response.content.some(block => block.type === 'toolCall')) return { kind: 'fallback' }
    const text = stripCompactionTrailer(extractAssistantText(response.content))
    if (text.length === 0) return { kind: 'fallback' }
    const files = formatFileOperations(extractCurrentFileOps(job.preparation))
    const archive = formatCompactionArchive(job.sessionFile, job.activeTools)
    return {
      kind: 'ok',
      result: {
        summary: `${text}${files.suffix}${archive}`,
        firstKeptEntryId: job.preparation.firstKeptEntryId,
        tokensBefore: job.preparation.tokensBefore,
        usage: response.usage,
        details: { readFiles: files.readFiles, modifiedFiles: files.modifiedFiles },
      },
    }
  })
  const forked = yield* runForkedCompact()
  if (forked.kind === 'ok') return forked.result
  return yield* runSerializedCompact({
    active,
    preparation: job.preparation,
    model: route.model,
    reasoning: undefined,
    stream: serializedStream,
    retry: job.retry,
    signal,
    onAbortBoth: () => {
      job.controller.abort()
    },
    sessionFile: job.sessionFile,
    activeTools: job.activeTools,
    loadedNative,
    loadedPiAi,
  })
})

export const generateSyncCompactionResult = Effect.fnUntraced(function* (params: {
  readonly active: AgentSession
  readonly preparation: PiCompactionPreparation
  readonly customInstructions: string | undefined
  readonly signal: AbortSignal
  readonly controller: AbortController
  readonly loadedNative: PiCompactionInternals
  readonly loadedPiAi: PiAiCompactionHelpers | undefined
}): Effect.fn.Return<PiCompactionResult | undefined, PiError> {
  const { active, preparation, customInstructions, signal, controller, loadedNative, loadedPiAi } =
    params
  if (!active.model || signal.aborted) return undefined
  const selectedModel: Model = { ...active.model }
  const route = isVirtualModel(selectedModel)
    ? yield* Effect.gen(function* () {
        const llmForRouting = yield* Effect.tryPromise({
          try: () => Promise.resolve(active.agent.convertToLlm([...active.messages])),
          catch: inferenceFailure,
        })
        return yield* Effect.tryPromise({
          try: () =>
            active.modelRuntime.resolveModel(selectedModel, llmForRouting, {
              reason: 'direct',
              thinkingLevel: active.thinkingLevel,
              signal,
            }),
          catch: inferenceFailure,
        })
      })
    : { model: selectedModel, thinkingLevel: active.thinkingLevel }
  if (signal.aborted) return undefined
  const onParentAbort = () => {
    controller.abort()
  }
  signal.addEventListener('abort', onParentAbort, { once: true })
  const provider = active.settingsManager.getProviderRetrySettings()
  const timeout = active.settingsManager.getHttpIdleTimeoutMs()
  const providerOptions: NonNullable<Parameters<Stream>[2]> = {
    timeoutMs: provider.timeoutMs ?? (timeout === 0 ? 2147483647 : timeout),
    maxRetries: provider.maxRetries,
    maxRetryDelayMs: provider.maxRetryDelayMs,
    websocketConnectTimeoutMs: active.settingsManager.getWebSocketConnectTimeoutMs(),
  }
  const syncStream: Stream = async (requestModel, context, options) => {
    if (controller.signal.aborted) throw new Error('Compaction cancelled')
    return active.agent.streamFunction(requestModel, context, {
      ...options,
      ...providerOptions,
    })
  }
  const reasoning =
    route.model.reasoning && route.thinkingLevel !== 'off' ? route.thinkingLevel : undefined
  return yield* runSerializedCompact({
    active,
    preparation,
    model: route.model,
    reasoning,
    stream: syncStream,
    retry: active.settingsManager.getRetrySettings(),
    signal: controller.signal,
    onAbortBoth: () => {
      controller.abort()
    },
    customInstructions,
    sessionFile: active.sessionManager.getSessionFile(),
    activeTools: active.getActiveToolNames(),
    loadedNative,
    loadedPiAi,
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        signal.removeEventListener('abort', onParentAbort)
      })
    )
  )
})
