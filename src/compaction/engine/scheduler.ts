import { randomUUID } from 'node:crypto'
import type * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Schema from 'effect/Schema'
import type {
  AgentSession,
  BoundaryState,
  CompactionEntry,
  CompactionEntryDraft,
  ProjectedSessionEntry,
  SessionEntry,
} from '@earendil-works/pi-coding-agent'
import {
  getCachedPiAiCompactionHelpers,
  getCachedPiCompactionInternals,
  type PiAiCompactionHelpers,
  type PiCompactionInternals,
  type PiCompactionResult,
} from '../../core/pi-internals.ts'
import type { PiApi } from '../../core/pi-runtime.ts'
import {
  CompactionRunId,
  PreparationId,
  type CompactionObservation,
  type DiscardReason,
} from '../observation.ts'
import {
  advanceWindow,
  compactionThreshold,
  fastProjectedTokens,
  isVirtualModel,
  type DormantPhase,
  type NativeSpanState,
} from '../background.ts'
import {
  BACKGROUND_KEEP_RECENT_FLOOR,
  evaluateApplication,
  fingerprint,
  isPreparationValid,
  matchesCommit,
  sameAttempt,
  sameWaitCheck,
  shallowPreparation,
  updateActivity,
  waitCheckState,
  type ApplicationDecision,
  type AttemptSignature,
  type PendingCommit,
  type PendingHandoff,
  type PendingPublication,
  type Preparation,
  type SessionProjection,
  type State,
  type WaitCheckState,
} from './projection.ts'
import {
  generateCompactionResult,
  generateSyncCompactionResult,
  loadCompactionInternals,
} from './summarize.ts'

export interface CompactionEngineDeps {
  readonly api: PiApi
  readonly packageRoot: string
  readonly services: Context.Context<never>
  readonly runId: typeof CompactionRunId.Type
  readonly record: (active: AgentSession, event: CompactionObservation) => void
  readonly observe: (run: () => void) => void
  readonly getSession: () => AgentSession | undefined
  readonly initialPhase: DormantPhase
  readonly initialNativeSpan: NativeSpanState | undefined
}

interface CompactionRuntime {
  state: State
  lastWaitCheck: WaitCheckState | undefined
  publication: PendingPublication | undefined
  pendingCommit: PendingCommit | undefined
  handoffJob: Preparation | undefined
  pendingHandoff: PendingHandoff | undefined
  nativeSpan: NativeSpanState | undefined
  generation: number
  nativeLoading: boolean
  pendingSchedule: boolean
  readonly takePublication: () => PendingPublication | undefined
  readonly announce: (active: AgentSession, compactionEntry: CompactionEntry) => void
  readonly endPreparation: (
    job: Preparation,
    outcome: Extract<CompactionObservation, { kind: 'background-ended' }>['outcome']
  ) => void
  readonly invalidate: (phase: 'dormant' | 'suspended' | 'closed', reason: DiscardReason) => void
  readonly isValid: (
    job: Preparation,
    entries?: readonly ProjectedSessionEntry[],
    branch?: readonly SessionEntry[],
    allowCompacting?: boolean
  ) => boolean
  readonly evaluate: (
    active: AgentSession,
    result: PiCompactionResult,
    context?: {
      readonly boundary?: BoundaryState
      readonly branch?: readonly SessionEntry[]
      readonly projection?: SessionProjection
      readonly requireThreshold?: boolean
    }
  ) => ApplicationDecision
  readonly applyIdle: (validated?: {
    readonly job: Preparation
    readonly branch: readonly SessionEntry[]
    readonly projection: SessionProjection
  }) => void
  readonly ensureNative: () => void
  readonly compactSynchronously: (params: {
    readonly active: AgentSession
    readonly preparation: Parameters<typeof generateSyncCompactionResult>[0]['preparation']
    readonly customInstructions: string | undefined
    readonly signal: AbortSignal
  }) => Promise<PiCompactionResult | undefined>
  readonly schedule: () => void
  readonly awaitAnnouncement: () => Promise<void>
  readonly onInput: () => void
}

export const createCompactionRuntime = ({
  api,
  packageRoot,
  services,
  runId,
  record,
  observe,
  getSession,
  initialPhase,
  initialNativeSpan,
}: CompactionEngineDeps): CompactionRuntime => {
  let loadedNative: PiCompactionInternals | undefined = getCachedPiCompactionInternals(packageRoot)
  let loadedPiAi: PiAiCompactionHelpers | undefined = getCachedPiAiCompactionHelpers(packageRoot)
  const runFork = Effect.runForkWith(services)
  const runSync = Effect.runSyncWith(services)
  let lastAttempt: AttemptSignature | undefined
  let announcement: Fiber.Fiber<void> | undefined

  const takePublication = () => {
    const proposed = runtime.publication
    runtime.publication = undefined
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
    if (runtime.state.phase === 'closed') return
    runtime.pendingSchedule = false
    runtime.lastWaitCheck = undefined
    runtime.generation += 1
    const job =
      runtime.state.phase === 'preparing' || runtime.state.phase === 'ready'
        ? runtime.state.job
        : (runtime.publication?.job ?? runtime.pendingCommit?.job ?? runtime.pendingHandoff?.job)
    if (runtime.state.phase === 'preparing' || runtime.state.phase === 'ready')
      runtime.state.job.controller.abort()
    runtime.state = { phase }
    const committed = runtime.pendingCommit
    runtime.pendingCommit = undefined
    const handed = runtime.pendingHandoff
    runtime.pendingHandoff = undefined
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
    const currentSession = getSession()
    if (phase === 'closed' && currentSession) record(currentSession, { runId, kind: 'detached' })
  }

  const isValid: CompactionRuntime['isValid'] = (
    job,
    entries = job.session.sessionManager.buildSessionProjection().entries,
    branch = job.session.sessionManager.getBranch(),
    allowCompacting = false
  ) => isPreparationValid(job, getSession(), runtime.generation, entries, branch, allowCompacting)

  const evaluate: CompactionRuntime['evaluate'] = (active, result, context) =>
    evaluateApplication(loadedNative, active, result, context)

  const applyIdle: CompactionRuntime['applyIdle'] = validated => {
    const ready = runtime.state
    if (loadedNative === undefined || ready.phase !== 'ready' || !ready.job.session.isIdle) return
    const active = ready.job.session
    const waitState = waitCheckState(active, ready.job)
    if (validated === undefined && sameWaitCheck(runtime.lastWaitCheck, waitState)) return
    let branch: readonly SessionEntry[]
    let projection: SessionProjection
    if (validated !== undefined && validated.job === ready.job) {
      ;({ branch, projection } = validated)
    } else {
      branch = active.sessionManager.getBranch()
      projection = active.sessionManager.buildSessionProjection()
      if (!isValid(ready.job, projection.entries, branch)) {
        invalidate('dormant', 'stale-context')
        return
      }
    }
    const decision = evaluate(active, ready.result, { branch, projection })
    if (decision.kind === 'wait') {
      runtime.lastWaitCheck = waitState
      return
    }
    runtime.lastWaitCheck = undefined
    if (decision.kind === 'stale') {
      invalidate('dormant', 'stale-context')
      return
    }
    runtime.state = { phase: 'dormant' }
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
    const result = yield* generateCompactionResult({
      job,
      loadedNative,
      loadedPiAi,
      runFork,
      isCurrentGeneration: () => runtime.generation === job.generation,
    })
    if (result === undefined) return
    if (runtime.state.phase !== 'preparing' || runtime.state.job !== job) return
    const active = job.session
    const thresholdCompacting =
      runtime.handoffJob === job || runtime.nativeSpan?.reason === 'threshold'
    const branch = active.sessionManager.getBranch()
    const projection = active.sessionManager.buildSessionProjection()
    if (!isValid(job, projection.entries, branch, thresholdCompacting)) {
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
    runtime.state = { phase: 'ready', job, result }
    yield* Deferred.succeed(job.settled, result)
    if (!thresholdCompacting) applyIdle({ job, branch, projection })
  })

  const ensureNative = () => {
    if (loadedNative !== undefined || runtime.nativeLoading || runtime.state.phase === 'closed')
      return
    runtime.nativeLoading = true
    runFork(
      loadCompactionInternals(packageRoot, loadedPiAi).pipe(
        Effect.tap(({ native, piAi }) =>
          Effect.sync(() => {
            loadedNative = native
            if (piAi !== undefined) loadedPiAi = piAi
            if (runtime.pendingSchedule && runtime.state.phase === 'dormant') {
              runtime.pendingSchedule = false
              observe(schedule)
            }
          })
        ),
        Effect.ensuring(
          Effect.sync(() => {
            runtime.nativeLoading = false
          })
        ),
        Effect.ignoreCause
      )
    )
  }

  const schedule = () => {
    const active = getSession()
    if (!active || runtime.state.phase !== 'dormant' || active.isCompacting) return
    const { model } = active
    if (!model) return
    const settings = active.settingsManager.getCompactionSettings(model)
    if (!settings.enabled) return
    const isVirtual = isVirtualModel(model)
    const window = isVirtual
      ? (active.getContextUsage()?.contextWindow ?? model.contextWindow)
      : model.contextWindow
    const { effective: threshold, native: nativeThreshold } = compactionThreshold(
      window,
      settings.reserveTokens
    )
    const quickTokens = fastProjectedTokens(active, api)
    if (
      quickTokens !== undefined &&
      (quickTokens <= threshold - advanceWindow(threshold) || quickTokens > nativeThreshold)
    )
      return
    const native = loadedNative
    if (native === undefined) {
      runtime.pendingSchedule = true
      ensureNative()
      return
    }
    const branch = active.sessionManager.getBranch()
    const projection = active.sessionManager.buildSessionProjection()
    const tokens = quickTokens ?? native.estimateProjectedContextTokens(projection, branch).tokens
    if (tokens <= threshold - advanceWindow(threshold) || tokens > nativeThreshold) return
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
      generation: runtime.generation,
      branchIds: branch.map(entry => entry.id),
      projection: projected,
      controller: new AbortController(),
      settled: runSync(Deferred.make<PiCompactionResult | undefined>()),
      preparation: shallowPreparation(preparation),
      model: { ...model },
      thinkingLevel: active.thinkingLevel,
      thinkingBudgets: active.settingsManager.getThinkingBudgets(),
      sessionId: active.sessionId,
      sessionFile: active.sessionManager.getSessionFile(),
      activeTools: active.getActiveToolNames(),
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
    runtime.state = { phase: 'preparing', job }
    record(active, { runId, kind: 'background-started', id: job.id })
    runFork(
      generate(job).pipe(
        Effect.catchCause(() =>
          Effect.sync(() => {
            if (runtime.state.phase === 'preparing' && runtime.state.job === job) {
              runtime.state = { phase: 'dormant' }
              endPreparation(job, { kind: 'discarded', reason: 'failure' })
            }
          })
        ),
        Effect.ensuring(Deferred.succeed(job.settled, undefined))
      )
    )
  }

  const awaitAnnouncement = async () => {
    const pending = announcement
    if (pending) await Effect.runPromiseWith(services)(Fiber.await(pending))
  }

  const onInput = () => {
    if (runtime.state.phase === 'suspended') runtime.state = { phase: 'dormant' }
  }

  const compactSynchronously: CompactionRuntime['compactSynchronously'] = async ({
    active,
    preparation,
    customInstructions,
    signal,
  }) => {
    let native = loadedNative
    if (native === undefined) {
      const loaded = await Effect.runPromiseWith(services)(
        loadCompactionInternals(packageRoot, loadedPiAi).pipe(Effect.option)
      )
      if (loaded._tag === 'None') return undefined
      ;({ native } = loaded.value)
      loadedNative = native
      if (loaded.value.piAi !== undefined) loadedPiAi = loaded.value.piAi
    }
    const controller = new AbortController()
    return Effect.runPromiseWith(services)(
      generateSyncCompactionResult({
        active,
        preparation,
        customInstructions,
        signal,
        controller,
        loadedNative: native,
        loadedPiAi,
      })
    )
  }

  const runtime: CompactionRuntime = {
    state: { phase: initialPhase },
    lastWaitCheck: undefined,
    publication: undefined,
    pendingCommit: undefined,
    handoffJob: undefined,
    pendingHandoff: undefined,
    nativeSpan: initialNativeSpan,
    generation: 0,
    nativeLoading: false,
    pendingSchedule: false,
    takePublication,
    announce,
    endPreparation,
    invalidate,
    isValid,
    evaluate,
    applyIdle,
    ensureNative,
    compactSynchronously,
    schedule,
    awaitAnnouncement,
    onInput,
  }

  return runtime
}
