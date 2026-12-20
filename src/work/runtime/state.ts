import { join, resolve as resolvePath } from 'node:path'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import type * as Latch from 'effect/Latch'
import type * as Pi from '@earendil-works/pi-coding-agent'
import {
  WorkPersistenceError,
  type AttemptId,
  type AttemptView,
  type SessionId,
  type WorkFailure,
  type WorkOwnerService,
  type WorkResult,
  type WorkSetupError,
} from '../domain.ts'
import { makeQuietLedger } from '../quiet.ts'
import type { RestingState } from '../../core/program-status.ts'
import { makeWorkViewEmitter, WORK_VIEW_EVENT } from '../view.ts'
import { errorText } from '../../core/error-text.ts'
import type { WorkReactivation, WorkSession } from '../extension.ts'

export interface SessionOwner {
  readonly _tag: 'active'
  readonly sessionId: SessionId
  readonly service: WorkOwnerService
  readonly wake: Latch.Latch
  readonly dispose: (reason?: string) => Effect.Effect<void>
}

export type OwnerState =
  | SessionOwner
  | { readonly _tag: 'unavailable'; readonly message: string }
  | { readonly _tag: 'closed'; readonly shutdown: Promise<void> }

interface PendingOutcome {
  attempt: AttemptView
  publication: {
    readonly state: 'ready' | 'submitted' | 'sending' | 'recording-failure' | 'failed'
  }
}

export interface PublicationReservation {
  readonly item: PendingOutcome
  readonly publication: PendingOutcome['publication']
}

export interface DeliveryScope {
  readonly owner: SessionOwner
  readonly session: WorkSession
  readonly context: Pi.ExtensionContext
}

export interface WorkRuntimeHydration {
  readonly pi: Pi.ExtensionAPI | undefined
  readonly session: WorkSession | undefined
  readonly context: Pi.ExtensionContext | undefined
  readonly batchStart: number | undefined
  readonly reactivation: WorkReactivation
  readonly closed: boolean
}

export interface WorkRuntime {
  readonly bindSession: (session: WorkSession) => void
  readonly willReactivate: () => boolean
  readonly restingState: () => RestingState
  readonly close: (reason?: string) => Promise<void>
  readonly onSessionStart: (ctx: Pi.ExtensionContext) => Promise<void>
  readonly onTurnEnd: (
    event: Pi.TurnEndEvent
  ) => Promise<Pi.TurnEndEventResult | undefined> | undefined
  readonly onBeforeAgentStart: () => Promise<Pi.BeforeAgentStartEventResult | undefined> | undefined
  readonly onAgentStart: () => Promise<void> | undefined
  readonly onAgentBeforeSettle: (
    event: Pi.AgentBeforeSettleEvent,
    ctx: Pi.ExtensionContext
  ) => Promise<Pi.AgentBeforeSettleEventResult | undefined> | undefined
  readonly onAgentSettled: (ctx: Pi.ExtensionContext) => Promise<void> | undefined
  readonly onInput: (event: Pi.InputEvent) => void
  readonly onAgentEnd: (event: Pi.AgentEndEvent) => Promise<void>
  readonly onMessageEnd: (event: Pi.MessageEndEvent) => Promise<void>
  readonly onModelSelect: (event: Pi.ModelSelectEvent) => Promise<void>
  readonly onSessionTree: (ctx: Pi.ExtensionContext) => Promise<void> | undefined
  readonly onToolResult: (event: Pi.ToolResultEvent) => { readonly isError: true } | undefined
  readonly activeWaitRefusal: (waitOnly: boolean) => Promise<string | undefined>
  readonly interruptFromTerminal: (ctx: Pi.ExtensionContext) => void
  readonly executeTool: (
    toolCallId: string,
    input: unknown,
    ctx: Pi.ExtensionContext
  ) => Promise<{
    readonly content: { readonly type: 'text'; readonly text: string }[]
    readonly details: unknown
    readonly structuredContent?: WorkResult
    readonly terminate?: true
  }>
  readonly runCommand: (
    pi: Pi.ExtensionAPI,
    args: string,
    ctx: Pi.ExtensionContext
  ) => Promise<void>
}

export interface RuntimeState {
  sessionOwner: OwnerState | undefined
  session: WorkSession | undefined
  context: Pi.ExtensionContext | undefined
  idleDeliveryReady: boolean
  reactivation: WorkReactivation
  runExhaustions: number | undefined
  retryBeforeExhaustion: boolean | undefined
  readonly pending: Map<AttemptId, PendingOutcome>
  readonly quietLedger: ReturnType<typeof makeQuietLedger>
  readonly isWorkspaceParked: () => boolean
  readonly onReactivationChange: () => void
  readonly now: () => number
  readonly notifyError: (cause: unknown) => void
  readonly reportFailure: (cause: Cause.Cause<unknown>) => Effect.Effect<void>
  readonly scheduleView: () => void
  readonly closeView: (owner?: SessionOwner) => void
  readonly setBatchStart: (timestamp: number) => void
  readonly deliveryScope: () => DeliveryScope | undefined
  readonly isCurrent: (scope: DeliveryScope) => boolean
  readonly willReactivate: () => boolean
  readonly restingState: () => RestingState
  readonly canWake: (scope: DeliveryScope) => boolean
  readonly handleCorruptDatabase: (
    ctx: Pi.ExtensionContext,
    error: WorkSetupError
  ) => Effect.Effect<string, WorkSetupError>
}

export const ownedBy = <A>(
  owner: SessionOwner,
  f: (work: WorkOwnerService) => Effect.Effect<A, WorkFailure>
): Effect.Effect<A, WorkFailure> => f(owner.service)

export const nextMacrotask = Effect.callback<void>(resume => {
  const scheduled = setImmediate(() => resume(Effect.void))
  return Effect.sync(() => clearImmediate(scheduled))
})

export const isFailure = (cause: Cause.Cause<unknown>): boolean => !Cause.hasInterruptsOnly(cause)

const canStillReactivate = ({ attempt, publication }: PendingOutcome): boolean =>
  !attempt.deliveryError &&
  (publication.state === 'ready' ||
    publication.state === 'sending' ||
    publication.state === 'submitted')

export const reserve = (
  reservations: readonly PublicationReservation[],
  state: PendingOutcome['publication']['state']
): PublicationReservation[] =>
  reservations.map(({ item }) => {
    const publication = { state }
    item.publication = publication
    return { item, publication }
  })

export const makeRuntimeState = (
  options: {
    readonly dataHome: string
    readonly isWorkspaceParked: () => boolean
    readonly onReactivationChange: () => void
    readonly now: () => number
  },
  hydrated: WorkRuntimeHydration
): RuntimeState => {
  const { dataHome, isWorkspaceParked, onReactivationChange, now } = options
  const events: Pi.ExtensionAPI['events'] | undefined = hydrated.pi?.events
  const pending = new Map<AttemptId, PendingOutcome>()
  const quietLedger = makeQuietLedger()

  const notifyError = (cause: unknown): void => {
    const message = errorText(cause)
    if (state.context?.hasUI) state.context.ui.notify(`Background work: ${message}`, 'error')
  }

  const reportFailure = (cause: Cause.Cause<unknown>): Effect.Effect<void> =>
    Effect.sync(() => notifyError(Cause.squash(cause))).pipe(Effect.ignoreCause)

  const deliveryScope = (): DeliveryScope | undefined =>
    state.sessionOwner?._tag === 'active' &&
    state.session !== undefined &&
    state.context !== undefined
      ? { owner: state.sessionOwner, session: state.session, context: state.context }
      : undefined

  const isCurrent = (scope: DeliveryScope): boolean =>
    state.sessionOwner === scope.owner &&
    state.session === scope.session &&
    scope.context.sessionManager.getSessionId() === scope.owner.sessionId &&
    scope.session.sessionManager.getSessionId() === scope.owner.sessionId

  const willReactivate = (): boolean => {
    const scope = deliveryScope()
    if (
      scope === undefined ||
      !isCurrent(scope) ||
      state.reactivation !== 'ready' ||
      isWorkspaceParked()
    )
      return false
    const status = scope.owner.service.deliveryStatusSync([])
    return (
      !status.agentsBlocked &&
      (status.outstanding || [...pending.values()].some(canStillReactivate))
    )
  }

  const restingState = (): RestingState => {
    const held = quietLedger.held()
    if (held.length > 0)
      return {
        state: 'blocked',
        message: `Quiet ${held.length === 1 ? 'command' : 'commands'}: ${held.map(([, notice]) => notice.taskId).join(', ')}`,
      }
    return willReactivate() ? { state: 'working' } : { state: 'done' }
  }

  const canWake = (scope: DeliveryScope): boolean => {
    if (state.reactivation !== 'ready' || isWorkspaceParked()) return false
    return !scope.owner.service.deliveryStatusSync([]).agentsBlocked
  }

  const handleCorruptDatabase = (
    ctx: Pi.ExtensionContext,
    error: WorkSetupError
  ): Effect.Effect<string, WorkSetupError> => {
    if (!(error.cause instanceof WorkPersistenceError) || error.cause.code !== 'corrupt-database')
      return Effect.fail(error)
    const attempts = join(resolvePath(dataHome), 'work', 'attempts')
    const command = `rm -rf -- '${attempts.replaceAll("'", String.raw`'\''`)}'{.sqlite,.sqlite-wal,.sqlite-shm,.sqlite-journal,}`
    const message = [
      'Saved runs database is corrupt. Background work is unavailable.',
      'To reset it:',
      '1. Stop all dev sessions and maintenance using this data directory.',
      `2. Run: ${command}`,
      '3. Restart dev.',
      'Warning: this deletes saved runs, logs and results.',
    ].join('\n')
    const current = state.sessionOwner
    return (current?._tag === 'active' ? current.dispose() : Effect.void).pipe(
      Effect.andThen(
        Effect.sync(() => {
          state.sessionOwner = { _tag: 'unavailable', message }
          state.context = undefined
          if (ctx.hasUI) ctx.ui.notify(message, 'error')
          return message
        })
      )
    )
  }

  const state: RuntimeState = {
    sessionOwner: hydrated.closed ? { _tag: 'closed', shutdown: Promise.resolve() } : undefined,
    session: hydrated.session,
    context: hydrated.context,
    idleDeliveryReady: false,
    reactivation: hydrated.reactivation,
    runExhaustions: undefined,
    retryBeforeExhaustion: undefined,
    pending,
    quietLedger,
    isWorkspaceParked,
    onReactivationChange,
    now,
    notifyError,
    reportFailure,
    scheduleView: () => viewEmitter.schedule(),
    closeView: owner => viewEmitter.close(owner?.sessionId),
    setBatchStart: timestamp => viewEmitter.setBatchStart(timestamp),
    deliveryScope,
    isCurrent,
    willReactivate,
    restingState,
    canWake,
    handleCorruptDatabase,
  }

  const viewEmitter = makeWorkViewEmitter({
    sessionId: () =>
      state.sessionOwner?._tag === 'active' ? state.sessionOwner.sessionId : undefined,
    hasUI: () => state.context?.hasUI === true,
    readSnapshot: () =>
      state.sessionOwner?._tag === 'active' ? state.sessionOwner.service.snapshotSync() : undefined,
    readState: () =>
      state.sessionOwner?._tag === 'active' ? state.sessionOwner.service.viewState() : undefined,
    reactivationSuspended: () => state.reactivation === 'suspended',
    emit: nextView => {
      events?.emit(WORK_VIEW_EVENT, nextView)
    },
    onError: notifyError,
  })

  return state
}
