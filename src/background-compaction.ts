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
import type * as Native from '../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js'
import type * as VirtualModels from '../node_modules/@earendil-works/pi-coding-agent/dist/core/virtual-models.js'
import type * as Keys from '../node_modules/@earendil-works/pi-tui/dist/keys.js'
import { PiError, importPiModule, type PiApi } from './pi-runtime.ts'
import {
  BACKGROUND_COMPACTION_USAGE,
  COMPACTION_OBSERVATION,
  CompactionRunId,
  decodeCompactionObservation,
  NativeSpanId,
  PreparationId,
  type CompactionObservation,
  type DiscardReason,
} from './compaction-observation.ts'

const ADVANCE_TOKENS = 49152
const NO_PRIOR_HISTORY = 'No prior history.'
const advanceWindow = (threshold: number): number =>
  Math.min(ADVANCE_TOKENS, Math.floor(threshold / 2))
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
  { readonly messages: readonly unknown[]; readonly digest: string }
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
  readonly messages: AgentSession['messages']
  readonly retry: ReturnType<AgentSession['settingsManager']['getRetrySettings']>
  readonly providerOptions: NonNullable<Parameters<Stream>[2]>
  readonly stream: Stream
}

type State =
  | { readonly phase: 'dormant' | 'suspended' | 'closed' }
  | { readonly phase: 'preparing'; readonly job: Preparation }
  | { readonly phase: 'ready'; readonly job: Preparation; readonly result: Native.CompactionResult }

const fingerprint = (
  entries: readonly ProjectedSessionEntry[],
  limit = Number.POSITIVE_INFINITY
): string[] => {
  const digests: string[] = []
  for (const entry of entries) {
    if (digests.length >= limit) break
    if (entry.messages.length === 0) continue
    const cached = entryDigests.get(entry.sourceEntry)
    if (
      cached !== undefined &&
      cached.messages.length === entry.messages.length &&
      cached.messages.every((message, index) => message === entry.messages[index])
    ) {
      digests.push(cached.digest)
      continue
    }
    const digest = createHash('sha256')
      .update(JSON.stringify([entry.sourceEntry.id, entry.messages]))
      .digest('hex')
    entryDigests.set(entry.sourceEntry, { messages: [...entry.messages], digest })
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

interface CompactionInternals {
  readonly native: typeof Native
  readonly virtual: typeof VirtualModels
}

const fastProjectedTokens = (active: AgentSession, native: typeof Native): number | undefined => {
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
        const usageTokens = native.calculateContextTokens(message.usage)
        if (usageTokens > 0) return usageTokens + trailingTokens
      }
      trailingTokens += native.estimateTokens(message)
    } else if (!NON_PROJECTED_ENTRY_TYPES.has(entry.type)) {
      return undefined
    }
    id = entry.parentId
  }
  return undefined
}

const cachedInternals = new Map<string, CompactionInternals>()
const cachedKeys = new Map<string, typeof Keys>()

export const createBackgroundCompaction = Effect.fnUntraced(function* (
  api: PiApi,
  packageRoot: string,
  config?: { readonly interactive?: boolean }
) {
  const interactive = config?.interactive ?? true
  const nativePath = join(packageRoot, 'dist/core/compaction/compaction.js')
  const virtualPath = join(packageRoot, 'dist/core/virtual-models.js')
  const keysPath = join(packageRoot, '../pi-tui/dist/keys.js')
  if (!existsSync(nativePath))
    return yield* new PiError({ message: 'Cannot load native Pi compaction' })
  if (!existsSync(virtualPath))
    return yield* new PiError({ message: 'Cannot load native Pi model routing' })
  if (interactive && !existsSync(keysPath))
    return yield* new PiError({ message: 'Cannot load Pi terminal key parsing' })
  const services = yield* Effect.context<never>()
  const runFork = Effect.runForkWith(services)
  const runSync = Effect.runSyncWith(services)
  const runId = yield* Schema.decodeEffect(CompactionRunId)(randomUUID()).pipe(Effect.orDie)
  let internals = cachedInternals.get(packageRoot)
  let internalsLoading = false
  let pendingSchedule = false
  let keys = interactive ? cachedKeys.get(packageRoot) : undefined
  let keysLoading = false
  const loadInternals = Effect.all(
    {
      native: Effect.tryPromise({
        try: () => importPiModule<typeof Native>(nativePath),
        catch: cause => new PiError({ message: 'Cannot load native Pi compaction', cause }),
      }),
      virtual: Effect.tryPromise({
        try: () => importPiModule<typeof VirtualModels>(virtualPath),
        catch: cause => new PiError({ message: 'Cannot load native Pi model routing', cause }),
      }),
    },
    { concurrency: 'unbounded' }
  )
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
  let lastAttempt = ''
  let removeInput: (() => void) | undefined
  let unsubscribe: (() => void) | undefined
  let publication:
    | {
        readonly entry: CompactionEntryDraft
        readonly job: Preparation
        readonly result: Native.CompactionResult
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
    branch = job.session.sessionManager.getBranch(),
    allowCompacting = false
  ): boolean => {
    if (session !== job.session || generation !== job.generation || job.controller.signal.aborted)
      return false
    if (!job.session.autoCompactionEnabled || (!allowCompacting && job.session.isCompacting))
      return false
    if (!job.branchIds.every((id, index) => branch[index]?.id === id)) return false
    if (branch.slice(job.branchIds.length).some(entry => entry.type === 'compaction')) return false
    const current = fingerprint(entries, job.projection.length)
    return job.projection.every((value, index) => current[index] === value)
  }

  const tokensForApplication = (
    active: AgentSession,
    result: Native.CompactionResult,
    boundary?: BoundaryState
  ): number | undefined => {
    const loaded = internals
    if (loaded === undefined) return undefined
    const { native, virtual } = loaded
    const { model } = active
    if (!model) return undefined
    const settings = active.settingsManager.getCompactionSettings(model)
    if (!settings.enabled) return undefined
    const branch = active.sessionManager.getBranch()
    const projection = active.sessionManager.buildSessionProjection()
    if (boundary) {
      projection.entries = boundary.context.contextEntries
      projection.messages = boundary.context.contextMessages
      const ids = new Set(branch.map(entry => entry.id))
      branch.push(
        ...projection.entries
          .filter(entry => !ids.has(entry.sourceEntry.id))
          .map(entry => entry.sourceEntry)
      )
    }
    const stopReason = latestAssistantStopReason(projection.messages)
    if (stopReason === 'length' || stopReason === 'error') return undefined
    const tokensBefore = native.estimateProjectedContextTokens(projection, branch).tokens
    const window = virtual.isVirtualModel(model)
      ? (active.getContextUsage()?.contextWindow ?? model.contextWindow)
      : model.contextWindow
    if (tokensBefore > window) return undefined
    const threshold = window - settings.reserveTokens
    if (tokensBefore <= threshold) return tokensBefore
    const keptIndex = projection.entries.findIndex(
      entry => entry.sourceEntry.id === result.firstKeptEntryId
    )
    if (keptIndex === -1) return undefined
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
    return keptTokens <= threshold ? tokensBefore : undefined
  }

  const applyIdle = () => {
    const ready = state
    if (internals === undefined || ready.phase !== 'ready' || !ready.job.session.isIdle) return
    const active = ready.job.session
    const branch = active.sessionManager.getBranch()
    const projection = active.sessionManager.buildSessionProjection()
    if (!valid(ready.job, projection.entries, branch)) {
      invalidate('dormant', 'stale-context')
      return
    }
    const tokensBefore = tokensForApplication(active, ready.result)
    if (tokensBefore === undefined) {
      invalidate('dormant', 'stale-context')
      return
    }
    state = { phase: 'dormant' }
    const entryId = active.sessionManager.appendCompaction(
      ready.result.summary,
      ready.result.firstKeptEntryId,
      tokensBefore,
      ready.result.details,
      true
    )
    endPreparation(ready.job, { kind: 'applied', placement: 'idle', entryId })
    active.refreshContext()
    const entry = active.sessionManager.getEntry(entryId)
    if (entry?.type === 'compaction') announce(active, entry)
  }

  const generate = Effect.fnUntraced(function* (job: Preparation, loaded: CompactionInternals) {
    const { native, virtual } = loaded
    const active = job.session
    const { signal } = job.controller
    const route = virtual.isVirtualModel(job.model)
      ? yield* Effect.tryPromise({
          try: () =>
            active.modelRuntime.resolveModel(job.model, api.convertToLlm(job.messages), {
              reason: 'direct',
              thinkingLevel: 'off',
              signal,
            }),
          catch: inferenceFailure,
        })
      : { model: job.model }
    if (signal.aborted) return
    const stream: Stream = async (requestModel, context, options) => {
      if (signal.aborted || generation !== job.generation)
        throw new Error('Background compaction cancelled')
      const response = await job.stream(requestModel, context, {
        ...options,
        ...job.providerOptions,
      })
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
      return response
    }
    const runCompact = (preparation: Native.CompactionPreparation) =>
      Effect.tryPromise({
        try: () =>
          native.compact(
            preparation,
            route.model,
            undefined,
            undefined,
            undefined,
            signal,
            'off',
            stream,
            undefined,
            job.retry
          ),
        catch: inferenceFailure,
      })
    let result: Native.CompactionResult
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
      result = {
        ...turnResult,
        summary: `${historyResult.summary}${turnResult.summary.slice(NO_PRIOR_HISTORY.length)}`,
      }
    } else {
      result = yield* runCompact(job.preparation)
    }
    if (state.phase !== 'preparing' || state.job !== job) return
    const thresholdCompacting = handoffJob === job || nativeSpan?.reason === 'threshold'
    if (!valid(job, undefined, undefined, thresholdCompacting)) {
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
    if (!thresholdCompacting) applyIdle()
  })

  const ensureInternals = () => {
    if (internals !== undefined || internalsLoading || state.phase === 'closed') return
    internalsLoading = true
    runFork(
      loadInternals.pipe(
        Effect.tap(loaded =>
          Effect.sync(() => {
            internals = loaded
            cachedInternals.set(packageRoot, loaded)
            if (pendingSchedule && state.phase === 'dormant') {
              pendingSchedule = false
              observe(schedule)
            }
          })
        ),
        Effect.ensuring(
          Effect.sync(() => {
            internalsLoading = false
          })
        ),
        Effect.ignoreCause
      )
    )
  }

  const schedule = () => {
    const active = session
    if (!active || state.phase !== 'dormant' || active.isCompacting) return
    const loaded = internals
    if (loaded === undefined) {
      pendingSchedule = true
      ensureInternals()
      return
    }
    const { native, virtual } = loaded
    const { model } = active
    if (!model) return
    const settings = active.settingsManager.getCompactionSettings(model)
    if (!settings.enabled) return
    const isVirtual = virtual.isVirtualModel(model)
    if (!isVirtual) {
      const threshold = model.contextWindow - settings.reserveTokens
      const quickTokens = fastProjectedTokens(active, native)
      if (
        quickTokens !== undefined &&
        (quickTokens <= threshold - advanceWindow(threshold) || quickTokens > threshold)
      )
        return
    }
    const branch = active.sessionManager.getBranch()
    const projection = active.sessionManager.buildSessionProjection()
    const { tokens } = native.estimateProjectedContextTokens(projection, branch)
    const window = isVirtual
      ? (active.getContextUsage()?.contextWindow ?? model.contextWindow)
      : model.contextWindow
    const threshold = window - settings.reserveTokens
    if (tokens <= threshold - advanceWindow(threshold) || tokens > threshold) return
    const projected = fingerprint(projection.entries)
    const key = JSON.stringify([model.provider, model.id, settings, projected])
    if (key === lastAttempt) return
    const preparation = native.prepareCompaction(branch, settings)
    if (!preparation) return
    inheritFiles(preparation, branch)
    lastAttempt = key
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
      messages: virtual.isVirtualModel(model) ? [...projection.messages] : [],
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
      generate(job, loaded).pipe(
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
    if (
      !valid(ready.job, event.context.contextEntries) ||
      tokensForApplication(ready.job.session, ready.result, event) === undefined
    ) {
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
    publication = { entry, job: ready.job, result: ready.result }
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
          const context = yield* Effect.promise(() => Promise.resolve(buildContext(entries)))
          if (
            valid(proposed.job, context.contextEntries) &&
            tokensForApplication(active, proposed.result, {
              ...event,
              entries,
              context,
              continue: result.continue,
            }) !== undefined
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
    pi.on('input', () => {
      if (state.phase === 'suspended') state = { phase: 'dormant' }
    })
    pi.on('session_start', (_event, context) => {
      if (session) fenceBoundary(session)
      removeInput?.()
      if (interactive) {
        ensureKeys()
        removeInput = context.ui.onTerminalInput(data => {
          if (keys !== undefined && keys.matchesKey(data, keys.Key.escape))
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
      if (!valid(job, undefined, event.branchEntries, true)) {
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
        const result =
          state.phase === 'ready'
            ? state.result
            : await Effect.runPromiseWith(services)(Deferred.await(job.settled))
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
        if (
          !valid(job, undefined, undefined, true) ||
          tokensForApplication(active, result) === undefined
        ) {
          invalidate('dormant', 'stale-context')
          return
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
        if (event.type === 'agent_start') ensureInternals()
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
