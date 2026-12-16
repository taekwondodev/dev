import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as FiberSet from 'effect/FiberSet'
import * as Latch from 'effect/Latch'
import type * as Pi from '@earendil-works/pi-coding-agent'
import { factsOf, outcomeView } from '../actions.ts'
import {
  WorkPersistenceError,
  type AttemptId,
  type AttemptView,
  type WorkFailure,
} from '../domain.ts'
import { outcomeAttempts, outcomeMessage, trackOutcomeAttempts } from '../protocol.ts'
import { errorText } from '../../core/error-text.ts'
import { LEAD_OUTCOME_GUIDANCE, type WorkSession } from '../extension.ts'
import type { QuietDelivery } from './quiet.ts'
import {
  isFailure,
  nextMacrotask,
  ownedBy,
  reserve,
  withOwner,
  type DeliveryScope,
  type PublicationReservation,
  type RuntimeState,
} from './state.ts'

const UNACKNOWLEDGED = 'Result delivery not confirmed'

const leadOutcomeMessage = (items: readonly AttemptView[]) =>
  outcomeMessage(
    items.map(view => ({ outcome: outcomeView(view), facts: factsOf(view) })),
    LEAD_OUTCOME_GUIDANCE
  )

export const makeOutcomeDelivery = (state: RuntimeState, quiet: QuietDelivery) => {
  let receipts:
    | {
        readonly sessions: WorkSession['sessionManager']
        readonly received: () => ReadonlySet<AttemptId>
      }
    | undefined

  const acknowledge = (scope: DeliveryScope): void => {
    if (!state.isCurrent(scope) || state.pending.size === 0) return
    const sessions = scope.session.sessionManager
    if (receipts?.sessions !== sessions)
      receipts = { sessions, received: trackOutcomeAttempts(sessions) }
    const received = receipts.received()
    for (const id of state.pending.keys()) if (received.has(id)) state.pending.delete(id)
  }

  const isReserved = (scope: DeliveryScope, reservation: PublicationReservation): boolean =>
    state.isCurrent(scope) &&
    state.pending.get(reservation.item.attempt.id) === reservation.item &&
    reservation.item.publication === reservation.publication

  const publications = (): PublicationReservation[] =>
    [...state.pending.values()].map(item => ({ item, publication: item.publication }))

  const deliveryFailure = Effect.fnUntraced(function* (
    scope: DeliveryScope,
    reservations: readonly PublicationReservation[],
    cause: unknown
  ): Effect.fn.Return<void, WorkFailure> {
    acknowledge(scope)
    const message = errorText(cause)
    const failed = reserve(
      reservations.filter(item => isReserved(scope, item)),
      'recording-failure'
    )
    yield* Effect.forEach(
      failed,
      reservation =>
        Effect.suspend(() =>
          isReserved(scope, reservation)
            ? ownedBy(scope.owner, owner =>
                owner.recordDeliveryFailure(reservation.item.attempt.id, message)
              )
            : Effect.void
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (isReserved(scope, reservation)) reserve([reservation], 'failed')
            })
          ),
          Effect.uninterruptible
        ),
      { concurrency: 'unbounded', discard: true }
    )
  })

  const reconcileSubmitted = Effect.fnUntraced(function* (
    scope: DeliveryScope
  ): Effect.fn.Return<void, WorkFailure> {
    acknowledge(scope)
    const submitted = publications().filter(item => item.publication.state === 'submitted')
    if (submitted.length > 0) yield* deliveryFailure(scope, submitted, UNACKNOWLEDGED)
  })

  const inspectPending = Effect.fnUntraced(function* (
    scope: DeliveryScope
  ): Effect.fn.Return<PublicationReservation[], WorkFailure> {
    acknowledge(scope)
    const candidates = publications().filter(
      item => item.publication.state === 'ready' || item.publication.state === 'failed'
    )
    const healthy: PublicationReservation[] = []
    yield* Effect.forEach(
      candidates,
      reservation =>
        ownedBy(scope.owner, owner => owner.inspect(reservation.item.attempt.id)).pipe(
          Effect.flatMap(attempt =>
            Effect.sync(() => {
              if (isReserved(scope, reservation)) {
                reservation.item.attempt = attempt
                healthy.push(reservation)
              }
            })
          ),
          Effect.catchCauseIf(
            cause => !Cause.hasInterruptsOnly(cause),
            cause =>
              deliveryFailure(scope, [reservation], Cause.squash(cause)).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    const failure = Cause.squash(cause)
                    if (
                      failure instanceof WorkPersistenceError &&
                      failure.code === 'record-unavailable'
                    )
                      state.pending.delete(reservation.item.attempt.id)
                  })
                )
              )
          )
        ),
      { concurrency: 'unbounded', discard: true }
    )
    return healthy
  })

  const selectBatch = (
    scope: DeliveryScope,
    candidates: readonly PublicationReservation[],
    drafts: readonly Pi.SessionBoundaryDraft[] = []
  ) => {
    if (!state.isCurrent(scope)) return { items: [], canReactivate: false }
    acknowledge(scope)
    const status = scope.owner.runtime.runSync(
      withOwner(owner => owner.deliveryStatus(candidates.map(({ item }) => item.attempt)))
    )
    const eligible = new Set(status.eligible)
    const proposed = outcomeAttempts(drafts)
    const items: PublicationReservation[] = []
    for (const reservation of candidates) {
      const { item } = reservation
      const { id } = item.attempt
      if (!isReserved(scope, reservation)) continue
      if (!eligible.has(id)) state.pending.delete(id)
      else if (proposed.has(id)) reserve([reservation], 'submitted')
      else items.push(reservation)
    }
    return {
      items,
      canReactivate:
        state.reactivation === 'ready' &&
        !state.isWorkspaceParked() &&
        !status.agentsBlocked &&
        items.every(
          ({ item, publication }) => publication.state === 'ready' && !item.attempt.deliveryError
        ),
    }
  }

  const confirmSend = Effect.fnUntraced(function* (
    scope: DeliveryScope,
    items: readonly PublicationReservation[],
    cause: unknown
  ): Effect.fn.Return<void, WorkFailure> {
    yield* deliveryFailure(scope, items, cause ?? UNACKNOWLEDGED)
    if (cause !== undefined) state.notifyError(cause)
  })

  const sendWhileIdle = (scope: DeliveryScope, candidates: readonly PublicationReservation[]) => {
    if (!state.idleDeliveryReady || !state.isCurrent(scope) || !scope.context.isIdle())
      return undefined
    const { items, canReactivate } = selectBatch(scope, candidates)
    if (items.length === 0) return undefined
    const sending = reserve(items, 'sending')
    return {
      sending,
      refusal: new Promise<void>(resolve => {
        resolve(
          scope.session.sendCustomMessage(
            leadOutcomeMessage(items.map(({ item }) => item.attempt)),
            { triggerTurn: canReactivate, deliverAs: 'followUp' }
          )
        )
      }).then(
        () => undefined,
        (cause: unknown) => cause
      ),
    }
  }

  const flush = Effect.fnUntraced(function* (
    confirmations: FiberSet.FiberSet<void>
  ): Effect.fn.Return<void, WorkFailure> {
    const scope = state.deliveryScope()
    if (
      !state.idleDeliveryReady ||
      scope === undefined ||
      !scope.context.isIdle() ||
      state.pending.size === 0
    )
      return
    const candidates = yield* inspectPending(scope)
    const sent = sendWhileIdle(scope, candidates)
    if (sent === undefined) return
    yield* FiberSet.run(
      confirmations,
      Effect.promise(() => sent.refusal).pipe(
        Effect.flatMap(cause => confirmSend(scope, sent.sending, cause)),
        Effect.catchCauseIf(isFailure, state.reportFailure),
        Effect.ensuring(Effect.sync(state.onReactivationChange))
      )
    )
  })

  const deliverOutcomes = Effect.fnUntraced(function* (wake: Latch.Latch) {
    const confirmations = yield* FiberSet.make<void>()
    yield* Latch.await(wake).pipe(
      Effect.andThen(nextMacrotask),
      Effect.andThen(Effect.sync(() => Latch.closeUnsafe(wake))),
      Effect.andThen(flush(confirmations)),
      Effect.catchCauseIf(isFailure, state.reportFailure),
      Effect.ensuring(Effect.sync(state.onReactivationChange)),
      Effect.forever,
      Effect.forkScoped
    )
  })

  const scheduleDelivery = (): void => {
    if (state.sessionOwner?._tag === 'active') Latch.openUnsafe(state.sessionOwner.wake)
  }

  const recoverQuota = Effect.fnUntraced(function* (scope: DeliveryScope, since: number) {
    if (!(yield* ownedBy(scope.owner, owner => owner.recover(since)))) return
    if (state.retryBeforeExhaustion !== undefined)
      scope.session.settingsManager.applyOverrides({
        retry: { enabled: state.retryBeforeExhaustion },
      })
    state.retryBeforeExhaustion = undefined
    state.scheduleView(true)
  })

  const settleBoundary = Effect.fnUntraced(function* (
    event: Pi.AgentBeforeSettleEvent
  ): Effect.fn.Return<Pi.AgentBeforeSettleEventResult | undefined, WorkFailure> {
    const scope = state.deliveryScope()
    if (scope === undefined) return undefined
    if (event.outcome === 'completed' && state.runExhaustions !== undefined)
      yield* recoverQuota(scope, state.runExhaustions)
    yield* reconcileSubmitted(scope)
    const candidates = yield* inspectPending(scope)
    const quietNow =
      event.outcome === 'completed'
        ? yield* quiet.collectQuietEffect(state.quietLedger.takeForBoundary())
        : undefined
    const { items, canReactivate } = selectBatch(scope, candidates, event.entries)
    if (items.length === 0 && quietNow === undefined) return undefined
    if (items.length > 0) reserve(items, 'submitted')
    return {
      entries: [
        ...event.entries,
        ...(items.length === 0
          ? []
          : [
              {
                type: 'custom_message' as const,
                ...leadOutcomeMessage(items.map(({ item }) => item.attempt)),
              },
            ]),
        ...(quietNow === undefined ? [] : [{ type: 'custom_message' as const, ...quietNow }]),
      ],
      continue: event.continue || (event.outcome === 'completed' && canReactivate),
    }
  })

  const reconcileSettled: Effect.Effect<void, WorkFailure> = Effect.suspend(() => {
    const scope = state.deliveryScope()
    return scope === undefined ? Effect.void : reconcileSubmitted(scope)
  })

  return {
    deliverOutcomes,
    scheduleDelivery,
    recoverQuota,
    settleBoundary,
    reconcileSettled,
  }
}
