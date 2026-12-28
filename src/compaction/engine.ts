import { randomUUID } from 'node:crypto'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type {
  AgentSession,
  BoundaryResult,
  BoundaryState,
  CompactionEntryDraft,
  SessionBeforeCompactEvent,
  SessionCompactEvent,
} from '@earendil-works/pi-coding-agent'
import { errorText, redactSecrets } from '../core/error-text.ts'
import { PiError } from '../core/pi-runtime.ts'
import { NativeSpanId, type DiscardReason } from './observation.ts'
import type { DormantPhase } from './background.ts'
import {
  latestAssistantStopReason,
  matchesCommit,
  updateActivity,
  waitCheckState,
} from './engine/projection.ts'
import { createCompactionRuntime, type CompactionEngineDeps } from './engine/scheduler.ts'

export type { CompactionEngineDeps } from './engine/scheduler.ts'

export interface CompactionEngine {
  readonly invalidate: (next: DormantPhase, reason: DiscardReason) => void
  readonly schedule: () => void
  readonly onInput: () => void
  readonly onSessionBeforeCompact: (event: SessionBeforeCompactEvent) => Promise<
    | {
        readonly compaction: {
          readonly summary: string
          readonly firstKeptEntryId: string
          readonly tokensBefore: number
          readonly details?: unknown
        }
      }
    | undefined
  >
  readonly compactSynchronously: (event: SessionBeforeCompactEvent) => Promise<
    | {
        readonly cancel: true
      }
    | {
        readonly compaction: {
          readonly summary: string
          readonly firstKeptEntryId: string
          readonly tokensBefore: number
          readonly usage?: unknown
          readonly details?: unknown
        }
      }
    | undefined
  >
  readonly onSessionCompact: (event: SessionCompactEvent) => void
  readonly boundary: (event: BoundaryState) => BoundaryResult | undefined
  readonly emitBoundary: (
    active: AgentSession,
    emit: AgentSession['extensionRunner']['emitBoundary'],
    event: Parameters<AgentSession['extensionRunner']['emitBoundary']>[0],
    buildContext: Parameters<AgentSession['extensionRunner']['emitBoundary']>[1]
  ) => ReturnType<AgentSession['extensionRunner']['emitBoundary']>
  readonly awaitAnnouncement: () => Promise<void>
  readonly onSessionEvent: (event: Parameters<Parameters<AgentSession['subscribe']>[0]>[0]) => void
}

export const createCompactionEngine = (deps: CompactionEngineDeps): CompactionEngine => {
  const { services, runId, record, observe, getSession } = deps
  const runtime = createCompactionRuntime(deps)
  let managedBoundaryDepth = 0

  const boundary = (event: BoundaryState): BoundaryResult | undefined => {
    if (event.outcome !== 'completed') {
      runtime.invalidate('suspended', event.outcome === 'aborted' ? 'abort' : 'failure')
      return
    }
    if (latestAssistantStopReason(event.context.contextMessages) === 'length') {
      runtime.invalidate('dormant', 'stale-context')
      return
    }
    const ready = runtime.state
    if (managedBoundaryDepth === 0 || ready.phase !== 'ready') return
    const active = ready.job.session
    const branch = active.sessionManager.getBranch()
    if (!runtime.isValid(ready.job, event.context.contextEntries, branch)) {
      runtime.invalidate('dormant', 'stale-context')
      return
    }
    const decision = runtime.evaluate(active, ready.result, { boundary: event, branch })
    if (decision.kind === 'wait') {
      runtime.lastWaitCheck =
        event.entries.length === 0 ? waitCheckState(active, ready.job) : undefined
      return
    }
    runtime.lastWaitCheck = undefined
    if (decision.kind === 'stale') {
      runtime.invalidate('dormant', 'stale-context')
      return
    }
    runtime.state = { phase: 'dormant' }
    const entry: CompactionEntryDraft = {
      type: 'compaction',
      summary: ready.result.summary,
      firstKeptEntryId: ready.result.firstKeptEntryId,
      details: ready.result.details,
    }
    runtime.publication = {
      entry,
      job: ready.job,
      result: ready.result,
      validatedLeafId: active.sessionManager.getLeafId(),
      validatedEntries: event.entries,
    }
    return { entries: [...event.entries, entry] }
  }

  const emitBoundary: CompactionEngine['emitBoundary'] = (active, emit, event, buildContext) => {
    if (
      runtime.state.phase !== 'ready' &&
      runtime.state.phase !== 'preparing' &&
      runtime.publication === undefined &&
      !runtime.nativeLoading &&
      !runtime.pendingSchedule
    )
      return emit(event, buildContext)
    return Effect.runPromiseWith(services)(
      Effect.gen(function* () {
        runtime.takePublication()
        managedBoundaryDepth += 1
        const result = yield* Effect.promise(() => emit(event, buildContext)).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              managedBoundaryDepth -= 1
            })
          )
        )
        const proposed = runtime.takePublication()
        if (!proposed) return result
        const entries = result.entries.filter(
          entry =>
            entry.type !== 'compaction' ||
            entry.summary !== proposed.entry.summary ||
            entry.firstKeptEntryId !== proposed.entry.firstKeptEntryId
        )
        if (entries.length === result.entries.length) {
          runtime.endPreparation(proposed.job, { kind: 'discarded', reason: 'boundary-rejected' })
          return result
        }
        const remaining = result.entries.indexOf(proposed.entry)
        runtime.pendingCommit = remaining === -1 ? undefined : { ...proposed, remaining }
        const unchangedEntries =
          entries.length === proposed.validatedEntries.length &&
          entries.every((item, index) => item === proposed.validatedEntries[index])
        if (
          unchangedEntries &&
          getSession() === active &&
          runtime.generation === proposed.job.generation &&
          !proposed.job.controller.signal.aborted &&
          active.autoCompactionEnabled &&
          !active.isCompacting &&
          active.sessionManager.getLeafId() === proposed.validatedLeafId
        )
          return result
        const context = yield* Effect.promise(() => Promise.resolve(buildContext(entries)))
        const branch = active.sessionManager.getBranch()
        if (
          runtime.isValid(proposed.job, context.contextEntries, branch) &&
          runtime.evaluate(active, proposed.result, {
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
        runtime.endPreparation(proposed.job, { kind: 'discarded', reason: 'stale-context' })
        runtime.pendingCommit = undefined
        return { ...result, entries, context }
      })
    )
  }

  return {
    invalidate: runtime.invalidate,
    schedule: runtime.schedule,
    onInput: runtime.onInput,
    onSessionBeforeCompact: async event => {
      if (event.reason !== 'threshold') {
        runtime.invalidate(event.reason === 'manual' ? 'suspended' : 'dormant', 'superseded')
        return
      }
      const active = getSession()
      const current = runtime.state
      if (!active || (current.phase !== 'preparing' && current.phase !== 'ready')) return
      const { job } = current
      const initialBranch = active.sessionManager.getBranch()
      const initialProjection = active.sessionManager.buildSessionProjection()
      if (!runtime.isValid(job, initialProjection.entries, initialBranch, true)) {
        runtime.invalidate('dormant', 'stale-context')
        return
      }
      const onAbort = () => {
        if (
          (runtime.state.phase === 'preparing' || runtime.state.phase === 'ready') &&
          runtime.state.job === job
        )
          runtime.invalidate('dormant', 'abort')
      }
      if (event.signal.aborted) {
        onAbort()
        return
      }
      event.signal.addEventListener('abort', onAbort, { once: true })
      runtime.handoffJob = job
      try {
        const readyResult = runtime.state.phase === 'ready' ? runtime.state.result : undefined
        const wasReady = readyResult !== undefined
        const result =
          readyResult ?? (await Effect.runPromiseWith(services)(Deferred.await(job.settled)))
        if (
          result === undefined ||
          event.signal.aborted ||
          runtime.state.phase !== 'ready' ||
          runtime.state.job !== job
        ) {
          if (
            (runtime.state.phase === 'preparing' || runtime.state.phase === 'ready') &&
            runtime.state.job === job
          )
            runtime.invalidate('dormant', event.signal.aborted ? 'abort' : 'stale-context')
          return
        }
        if (wasReady) {
          if (
            runtime.evaluate(active, result, {
              branch: initialBranch,
              projection: initialProjection,
              requireThreshold: false,
            }).kind !== 'apply'
          ) {
            runtime.invalidate('dormant', 'stale-context')
            return
          }
        } else {
          const branch = active.sessionManager.getBranch()
          const projection = active.sessionManager.buildSessionProjection()
          if (
            !runtime.isValid(job, projection.entries, branch, true) ||
            runtime.evaluate(active, result, {
              branch,
              projection,
              requireThreshold: false,
            }).kind !== 'apply'
          ) {
            runtime.invalidate('dormant', 'stale-context')
            return
          }
        }
        runtime.state = { phase: 'dormant' }
        runtime.pendingHandoff = { job, result }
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
        if (runtime.handoffJob === job) runtime.handoffJob = undefined
      }
    },
    compactSynchronously: async event => {
      const active = getSession()
      if (!active) return
      if (event.signal.aborted) return { cancel: true }
      try {
        const result = await runtime.compactSynchronously({
          active,
          preparation: event.preparation,
          customInstructions: event.customInstructions,
          signal: event.signal,
        })
        if (event.signal.aborted) return { cancel: true }
        if (result === undefined) return
        return {
          compaction: {
            summary: result.summary,
            firstKeptEntryId: result.firstKeptEntryId,
            tokensBefore: event.preparation.tokensBefore,
            usage: result.usage,
            details: result.details,
          },
        }
      } catch (error) {
        if (event.signal.aborted) return { cancel: true }
        if (error instanceof PiError && error.cause !== undefined)
          throw new Error(redactSecrets(errorText(error.cause)), { cause: error })
        throw error
      }
    },
    onSessionCompact: event => {
      const handed = runtime.pendingHandoff
      if (!handed) return
      if (event.fromExtension && matchesCommit(event.compactionEntry, handed.result)) {
        runtime.pendingHandoff = undefined
        runtime.endPreparation(handed.job, {
          kind: 'applied',
          placement: 'boundary',
          entryId: event.compactionEntry.id,
        })
      }
    },
    boundary,
    emitBoundary,
    awaitAnnouncement: runtime.awaitAnnouncement,
    onSessionEvent: event => {
      const active = getSession()
      if (!active) return
      if (event.type === 'compaction_start') {
        if (event.reason !== 'threshold')
          runtime.invalidate(event.reason === 'manual' ? 'suspended' : 'dormant', 'superseded')
        runtime.nativeSpan = {
          id: Schema.decodeSync(NativeSpanId)(randomUUID()),
          startedAt: performance.now(),
          reason: event.reason,
        }
        record(active, {
          runId,
          kind: 'native-started',
          id: runtime.nativeSpan.id,
          reason: event.reason,
        })
      } else if (event.type === 'compaction_end') {
        const span = runtime.nativeSpan
        runtime.nativeSpan = undefined
        const handed = runtime.pendingHandoff
        if (handed) {
          runtime.pendingHandoff = undefined
          runtime.endPreparation(handed.job, {
            kind: 'discarded',
            reason: event.aborted ? 'abort' : 'boundary-rejected',
          })
        } else if (
          span?.reason === 'threshold' &&
          (runtime.state.phase === 'preparing' || runtime.state.phase === 'ready')
        ) {
          if (event.result) runtime.invalidate('dormant', 'superseded')
          else if (event.aborted) runtime.invalidate('dormant', 'abort')
          else if (runtime.state.phase === 'ready') observe(runtime.applyIdle)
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
      } else if (event.type === 'entry_appended' && runtime.pendingCommit) {
        const proposed = runtime.pendingCommit
        if (proposed.remaining-- === 0) {
          runtime.pendingCommit = undefined
          if (matchesCommit(event.entry, proposed.entry)) {
            runtime.endPreparation(proposed.job, {
              kind: 'applied',
              placement: 'boundary',
              entryId: event.entry.id,
            })
            runtime.announce(active, event.entry)
          }
        }
      } else if (event.type === 'agent_start' || event.type === 'agent_end') {
        if (runtime.state.phase === 'preparing')
          updateActivity(runtime.state.job, event.type === 'agent_start', performance.now())
      } else if (event.type === 'turn_end') {
        if (event.message.role === 'assistant' && event.message.stopReason === 'aborted')
          runtime.invalidate('suspended', 'abort')
        else if (event.message.role === 'assistant' && event.message.stopReason === 'error')
          runtime.invalidate('suspended', 'failure')
        else if (event.message.role === 'assistant' && event.message.stopReason === 'length')
          runtime.invalidate('dormant', 'stale-context')
        else observe(runtime.schedule)
      } else if (event.type === 'agent_settled') observe(runtime.applyIdle)
    },
  }
}
