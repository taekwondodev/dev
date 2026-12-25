import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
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
import { isVirtualModel, modelCompat } from '../background.ts'
import type { Model, Preparation, Stream } from './projection.ts'

const FORK_SUMMARY_OVERHEAD_TOKENS = 4096
const NO_PRIOR_HISTORY = 'No prior history.'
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

const inferenceFailure = (cause: unknown) =>
  new PiError({ message: 'Background compaction inference failed', cause })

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

const formatFileOperations = (fileOps: PiCompactionPreparation['fileOps']) => {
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
  const nativeStream: Stream = async (requestModel, context, options) => {
    if (signal.aborted || !isCurrentGeneration()) throw new Error('Background compaction cancelled')
    const response = await job.stream(requestModel, context, {
      ...options,
      ...job.providerOptions,
    })
    recordUsage(requestModel, response)
    return response
  }
  const runCompact = (preparation: PiCompactionPreparation) =>
    Effect.tryPromise({
      try: () =>
        loadedNative.compact(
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
    { readonly kind: 'ok'; readonly result: PiCompactionResult } | { readonly kind: 'fallback' },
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
  return forked.kind === 'ok' ? forked.result : yield* runNativeCompact()
})
