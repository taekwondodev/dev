import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type * as Pi from '@earendil-works/pi-coding-agent'
import { outcomeView } from '../actions.ts'
import { WorkError, type AttemptId } from '../domain.ts'
import { quietFacts, quietTextFromFacts, type QuietOutcome } from '../model-text.ts'
import { cacheWarmFromSession, wakesForQuiet, type QuietNotice } from '../quiet.ts'
import { errorText } from '../../core/error-text.ts'
import { QUIET_GUIDANCE } from '../extension.ts'
import {
  isFailure,
  ownedBy,
  type DeliveryScope,
  type RuntimeState,
  type SessionOwner,
} from './state.ts'

const QUIET_MESSAGE = 'dev/work-quiet'

interface QuietItem {
  readonly id: AttemptId
  readonly notice: QuietNotice
  readonly quiet: QuietOutcome
}

interface DescribedQuiet {
  readonly id: AttemptId
  readonly notice: QuietNotice
  readonly failed: boolean
  readonly item?: QuietItem
}

const decodeQuietDetails = Schema.decodeUnknownResult(
  Schema.Struct({ attempts: Schema.Array(Schema.String) })
)

const quietReached = (
  sessions: Pick<Pi.SessionManager, 'getBranch'> &
    Partial<Pick<Pi.SessionManager, 'getLeafEntry' | 'getEntry'>>,
  id: AttemptId
): boolean => {
  if (typeof sessions.getLeafEntry === 'function' && typeof sessions.getEntry === 'function') {
    let entry = sessions.getLeafEntry()
    while (entry !== undefined) {
      if (entry.type === 'custom_message' && entry.customType === QUIET_MESSAGE) {
        const details = decodeQuietDetails(entry.details)
        if (details._tag === 'Success' && details.success.attempts.includes(id)) return true
      }
      entry = entry.parentId === null ? undefined : sessions.getEntry(entry.parentId)
    }
    return false
  }
  return sessions.getBranch().some(entry => {
    if (entry.type !== 'custom_message' || entry.customType !== QUIET_MESSAGE) return false
    const details = decodeQuietDetails(entry.details)
    return details._tag === 'Success' && details.success.attempts.includes(id)
  })
}

const quietMessage = (items: readonly QuietItem[]) => {
  const facts = items.map(item => quietFacts(item.quiet))
  return {
    customType: QUIET_MESSAGE,
    display: true,
    content: quietTextFromFacts(facts, QUIET_GUIDANCE),
    details: {
      attempts: items.map(item => item.id),
      quiet: facts,
    },
  }
}

export interface QuietDelivery {
  readonly deliverQuiet: (id: AttemptId) => void
  readonly retryHeldQuiet: () => void
  readonly takeHeldQuiet: () => Promise<Pi.BeforeAgentStartEventResult['message']> | undefined
  readonly collectQuietEffect: (
    taken: readonly (readonly [AttemptId, QuietNotice])[]
  ) => Effect.Effect<Pi.BeforeAgentStartEventResult['message']>
  readonly collectQuiet: (
    taken: readonly (readonly [AttemptId, QuietNotice])[]
  ) => Promise<Pi.BeforeAgentStartEventResult['message']>
}

export const makeQuietDelivery = (state: RuntimeState): QuietDelivery => {
  const canWakeForQuiet = (scope: DeliveryScope): boolean => {
    const streaming = scope.session.isStreaming
    const idle = state.idleDeliveryReady && scope.context.isIdle()
    if (streaming || !idle) return false
    const canReactivate = state.canWake(scope)
    if (!canReactivate) return false
    return wakesForQuiet({
      streaming,
      idle,
      warm: cacheWarmFromSession(scope.session.sessionManager, state.now()),
      canReactivate,
    })
  }

  const describeQuiet = (
    owner: SessionOwner,
    notices: readonly (readonly [AttemptId, QuietNotice])[]
  ): Effect.Effect<readonly DescribedQuiet[]> => {
    const at = state.now()
    return Effect.forEach(
      notices,
      ([id, notice]) =>
        ownedBy(owner, work =>
          Effect.all([work.inspect(id), work.quietDetails(id)], { concurrency: 'unbounded' })
        ).pipe(
          Effect.map(([description, details]): DescribedQuiet => {
            if (description.status !== 'running' && description.status !== 'waiting')
              return { id, notice, failed: false }
            return {
              id,
              notice,
              failed: false,
              item: {
                id,
                notice,
                quiet: {
                  outcome: outcomeView(description),
                  since: notice.since,
                  quietSeconds: Math.max(0, Math.round((at - notice.since) / 1000)),
                  runningSeconds: Math.max(0, Math.round((at - description.startedAt) / 1000)),
                  ...(details?.activity === undefined ? {} : { activity: details.activity }),
                  ...(details?.outputFiles === undefined
                    ? {}
                    : { outputFiles: details.outputFiles }),
                },
              },
            }
          }),
          Effect.catchCause(cause =>
            (isFailure(cause) ? state.reportFailure(cause) : Effect.void).pipe(
              Effect.as<DescribedQuiet>({ id, notice, failed: true })
            )
          )
        ),
      { concurrency: 4 }
    )
  }

  const deliverQuiet = (id: AttemptId): void => {
    const scope = state.deliveryScope()
    const notice = state.quietLedger.forModel(id)
    if (scope === undefined || notice === undefined) return
    if (!canWakeForQuiet(scope)) return
    state.quietLedger.reserve(id, notice)
    Effect.runFork(
      describeQuiet(scope.owner, [[id, notice]]).pipe(
        Effect.flatMap(([described]) => {
          if (!state.quietLedger.isReserved(id, notice)) return Effect.void
          if (!state.isCurrent(scope)) {
            state.quietLedger.release(id, notice)
            return Effect.void
          }
          if (described === undefined || described.failed) {
            state.quietLedger.restore(id, notice)
            return Effect.void
          }
          const { item } = described
          if (item === undefined) {
            state.quietLedger.release(id, notice)
            return Effect.void
          }
          if (!canWakeForQuiet(scope)) {
            state.quietLedger.restore(id, notice)
            return Effect.void
          }
          state.quietLedger.begin(id)
          return Effect.tryPromise({
            try: () =>
              scope.session.sendCustomMessage(quietMessage([item]), {
                triggerTurn: true,
                deliverAs: 'followUp',
              }),
            catch: cause => new WorkError({ message: errorText(cause), cause }),
          }).pipe(
            Effect.andThen(
              Effect.sync(() =>
                state.quietLedger.acknowledge(
                  id,
                  notice,
                  quietReached(scope.session.sessionManager, id)
                )
              )
            ),
            Effect.catch(cause =>
              Effect.sync(() => {
                state.quietLedger.acknowledge(
                  id,
                  notice,
                  quietReached(scope.session.sessionManager, id)
                )
                state.notifyError(cause)
              })
            )
          )
        }),
        Effect.catchCause(state.reportFailure),
        Effect.ensuring(Effect.sync(state.onReactivationChange))
      )
    )
    state.onReactivationChange()
  }

  const retryHeldQuiet = (): void => {
    for (const [id, notice] of state.quietLedger.held())
      if (notice.reach === 'model') deliverQuiet(id)
  }

  const collectQuietEffect = Effect.fnUntraced(function* (
    taken: readonly (readonly [AttemptId, QuietNotice])[]
  ): Effect.fn.Return<Pi.BeforeAgentStartEventResult['message']> {
    const owner = state.sessionOwner
    if (owner?._tag !== 'active' || taken.length === 0) {
      for (const [id, notice] of taken) state.quietLedger.release(id, notice)
      return undefined
    }
    const described = yield* describeQuiet(owner, taken)
    const items: QuietItem[] = []
    for (const { id, notice, failed, item } of described) {
      if (failed) state.quietLedger.restore(id, notice)
      else if (item === undefined) state.quietLedger.release(id, notice)
      else if (state.quietLedger.include(id, notice)) items.push(item)
    }
    state.onReactivationChange()
    return items.length === 0 ? undefined : quietMessage(items)
  })

  const collectQuiet = (
    taken: readonly (readonly [AttemptId, QuietNotice])[]
  ): Promise<Pi.BeforeAgentStartEventResult['message']> =>
    Effect.runPromise(collectQuietEffect(taken))

  const takeHeldQuiet = (): Promise<Pi.BeforeAgentStartEventResult['message']> | undefined => {
    if (state.quietLedger.held().length === 0) return undefined
    const taken = state.quietLedger.takeForRun()
    state.onReactivationChange()
    if (taken.length === 0) return undefined
    return collectQuiet(taken)
  }

  return {
    deliverQuiet,
    retryHeldQuiet,
    takeHeldQuiet,
    collectQuietEffect,
    collectQuiet,
  }
}
