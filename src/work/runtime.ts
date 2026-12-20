import * as Effect from 'effect/Effect'
import * as Latch from 'effect/Latch'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import type * as Pi from '@earendil-works/pi-coding-agent'
import { executeWork } from './actions.ts'
import { createWorkOwner } from './controller.ts'
import {
  asSessionId,
  BACKGROUND_WORK_CLOSED,
  WorkError,
  type WorkFailure,
  type WorkOwnerService,
  type WorkResult,
  type WorkSetupError,
} from './domain.ts'
import { quotaExhausted } from './dispatch.ts'
import { workResultText } from './model-text.ts'
import { waitRefusal } from './wait-guard.ts'
import { decodeWorkInput, LeadWorkInputSchema, type WorkInput } from './protocol.ts'
import { errorText } from '../core/error-text.ts'
import {
  canDeferWorkStore,
  isFreshSession,
  type WorkExtensionOptions,
  type WorkSession,
} from './extension.ts'
import { makeOutcomeDelivery } from './runtime/delivery.ts'
import { makeQuietDelivery } from './runtime/quiet.ts'
import {
  makeRuntimeState,
  ownedBy,
  type OwnerState,
  type SessionOwner,
  type WorkRuntime,
  type WorkRuntimeHydration,
} from './runtime/state.ts'

export type { WorkRuntime, WorkRuntimeHydration } from './runtime/state.ts'

const decodeInput = decodeWorkInput(LeadWorkInputSchema)

export const createWorkRuntime = (
  {
    dataHome,
    profile,
    workspace,
    isWorkspaceParked,
    workspaceBlockedAccess,
    onReactivationChange = () => undefined,
    host,
    quietAfterMs,
    now = Date.now,
  }: WorkExtensionOptions,
  hydrated: WorkRuntimeHydration
): WorkRuntime => {
  const state = makeRuntimeState(
    {
      dataHome,
      isWorkspaceParked,
      onReactivationChange,
      now,
    },
    hydrated
  )
  const quiet = makeQuietDelivery(state)
  const delivery = makeOutcomeDelivery(state, quiet)
  let removeSessionListener: (() => void) | undefined
  const handoffRefusals = new Set<string>()
  const initLock = Semaphore.makeUnsafe(1)

  const currentOwner = (): OwnerState | undefined => state.sessionOwner

  const ensureOwner = (
    ctx: Pi.ExtensionContext
  ): Effect.Effect<SessionOwner, WorkError | WorkSetupError> =>
    initLock.withPermit(
      Effect.gen(function* () {
        const existing = currentOwner()
        if (existing?._tag === 'closed')
          return yield* new WorkError({ message: BACKGROUND_WORK_CLOSED })
        if (existing?._tag === 'unavailable')
          return yield* new WorkError({ message: existing.message })
        const sessionId = yield* Effect.try({
          try: () => asSessionId(ctx.sessionManager.getSessionId()),
          catch: cause => new WorkError({ message: errorText(cause), cause }),
        })
        if (existing === undefined) {
          const wake = Latch.makeUnsafe()
          let createdOwner: SessionOwner | undefined
          const isActiveOwner = (): boolean =>
            state.context?.sessionManager.getSessionId() === sessionId &&
            state.sessionOwner?._tag === 'active' &&
            state.sessionOwner === createdOwner
          const controller = yield* createWorkOwner({
            dataHome,
            profile,
            cwd: ctx.cwd,
            sessionId,
            workspace:
              'kind' in workspace
                ? workspace
                : {
                    lifecycle: workspace.lifecycle,
                    attachment: workspace.attachment,
                    requestHandoff: handoff =>
                      workspace.requestHandoff(handoff, workspace.attachment, state.context ?? ctx),
                  },
            ...(host === undefined ? {} : { host }),
            ...(quietAfterMs === undefined ? {} : { quietAfterMs }),
            onQuiet: change => {
              if (!isActiveOwner()) return
              if (change.kind === 'resumed') state.quietLedger.invalidate(change.id)
              else state.quietLedger.quiet(change.id, change.taskId, change.since)
              state.scheduleView()
              onReactivationChange()
              if (change.kind === 'quiet') quiet.deliverQuiet(change.id)
            },
            onStall: notice => {
              if (!isActiveOwner()) return
              const silentSeconds = Math.max(1, Math.round((now() - notice.since) / 1000))
              if (state.context?.hasUI) {
                state.context.ui.notify(
                  `Delegated agent "${notice.taskId}" has had no activity for ${silentSeconds}s. Use /work inspect ${notice.id.slice(0, 8)} or /work stop ${notice.id.slice(0, 8)}.`,
                  'warning'
                )
              }
            },
            onChange: () => {
              state.scheduleView()
              onReactivationChange()
            },
            onLive: () => state.scheduleView(),
            onExhaust: () => {
              state.retryBeforeExhaustion ??= state.session?.settingsManager.getRetryEnabled()
              state.session?.settingsManager.applyOverrides({ retry: { enabled: false } })
              state.scheduleView()
            },
            onOutcome: attempt => {
              if (!isActiveOwner()) return
              state.quietLedger.invalidate(attempt.id)
              state.pending.set(attempt.id, { attempt, publication: { state: 'ready' } })
              delivery.scheduleDelivery()
            },
          })
          yield* Scope.provide(controller.scope)(delivery.deliverOutcomes(wake)).pipe(
            Effect.onError(() => controller.dispose('setup failed'))
          )
          if (currentOwner()?._tag === 'closed') {
            yield* controller.dispose('closed during setup')
            return yield* new WorkError({ message: BACKGROUND_WORK_CLOSED })
          }
          createdOwner = {
            _tag: 'active',
            sessionId,
            service: controller.owner,
            wake,
            dispose: reason => controller.dispose(reason),
          }
          state.sessionOwner = createdOwner
        }
        const active = currentOwner()
        if (active?._tag !== 'active' || active.sessionId !== sessionId)
          return yield* new WorkError({
            message: 'Background work is unavailable in this conversation',
          })
        state.context = ctx
        return active
      })
    )

  const runOwned = <A>(
    ctx: Pi.ExtensionContext,
    f: (owner: WorkOwnerService) => Effect.Effect<A, WorkFailure>
  ): Effect.Effect<A, WorkFailure> =>
    ensureOwner(ctx).pipe(Effect.flatMap(owner => f(owner.service)))

  const run = <A>(
    ctx: Pi.ExtensionContext,
    f: (owner: WorkOwnerService) => Effect.Effect<A, WorkFailure>
  ): Promise<A> => Effect.runPromise(runOwned(ctx, f))

  const interruptOwned = (ctx: Pi.ExtensionContext, reason: string) =>
    Effect.sync(() => {
      state.pending.clear()
      state.quietLedger.clear()
    }).pipe(
      Effect.andThen(runOwned(ctx, owner => owner.interrupt(reason))),
      Effect.andThen(Effect.sync(() => state.scheduleView())),
      Effect.ensuring(Effect.sync(onReactivationChange))
    )
  const interrupt = (ctx: Pi.ExtensionContext, reason: string): Promise<void> =>
    Effect.runPromise(interruptOwned(ctx, reason))

  const close = (reason = 'session ended'): Promise<void> => {
    if (state.sessionOwner?._tag === 'closed') return state.sessionOwner.shutdown
    state.pending.clear()
    state.quietLedger.reset()
    removeSessionListener?.()
    removeSessionListener = undefined
    state.idleDeliveryReady = false
    const current = state.sessionOwner
    if (current?._tag === 'active') state.closeView(current)
    else state.closeView()
    state.context = undefined
    const shutdown =
      current === undefined || current._tag !== 'active'
        ? Promise.resolve()
        : Effect.runPromise(current.dispose(reason))
    state.sessionOwner = { _tag: 'closed', shutdown }
    onReactivationChange()
    return shutdown
  }

  const execute = (
    owner: WorkOwnerService,
    input: WorkInput
  ): Effect.Effect<WorkResult, WorkFailure> =>
    isWorkspaceParked() && (input.action === 'process' || input.action === 'delegate')
      ? Effect.fail(
          new WorkError({ message: workspaceBlockedAccess('no background work started') })
        )
      : executeWork(owner, input)

  const bindSession = (value: WorkSession): void => {
    removeSessionListener?.()
    state.session = value
    state.idleDeliveryReady = value.isIdle
    removeSessionListener = value.subscribe(event => {
      if (state.session !== value) return
      if (event.type === 'agent_start') state.idleDeliveryReady = false
      else if (event.type === 'agent_settled') {
        state.idleDeliveryReady = true
        delivery.scheduleDelivery()
        quiet.retryHeldQuiet()
        onReactivationChange()
      }
    })
  }

  const activeWaitRefusal = async (waitOnly: boolean): Promise<string | undefined> => {
    const owner = state.sessionOwner
    if (!waitOnly || owner?._tag !== 'active') return undefined
    const snapshot = await Effect.runPromise(
      ownedBy(owner, work =>
        Effect.flatMap(work.hasActive, anyActive => (anyActive ? work.snapshot : Effect.undefined))
      ).pipe(Effect.option)
    )
    if (snapshot._tag === 'None' || snapshot.value === undefined) return undefined
    const active = snapshot.value.records.filter(
      record => record.status === 'running' || record.status === 'waiting'
    )
    if (active.length === 0) return undefined
    return waitRefusal(active.map(record => `${record.owner.taskId} ${record.status}`).join(', '))
  }

  if (hydrated.batchStart !== undefined) state.setBatchStart(hydrated.batchStart)
  if (hydrated.session !== undefined) bindSession(hydrated.session)

  const onSessionStart = async (ctx: Pi.ExtensionContext): Promise<void> => {
    const previous = state.sessionOwner
    if (previous?._tag === 'closed') {
      await previous.shutdown
      if (state.sessionOwner === previous) {
        state.sessionOwner = undefined
        state.reactivation = 'awaiting-success'
      }
    }
    if (state.sessionOwner?._tag === 'unavailable') return
    if (
      state.sessionOwner === undefined &&
      canDeferWorkStore(
        dataHome,
        ctx.sessionManager.getSessionId(),
        isFreshSession(ctx.sessionManager)
      )
    ) {
      state.context = ctx
      state.setBatchStart(Date.now())
      if (state.session !== undefined && removeSessionListener === undefined)
        bindSession(state.session)
      return
    }
    const ownerSnapshot = await Effect.runPromise(
      runOwned(ctx, owner => owner.snapshot).pipe(
        Effect.catchTag('WorkSetupError', error =>
          state.handleCorruptDatabase(ctx, error).pipe(Effect.as(undefined))
        )
      )
    )
    if (ownerSnapshot === undefined) return
    if (state.session !== undefined && removeSessionListener === undefined)
      bindSession(state.session)
    if (
      state.session !== undefined &&
      (ownerSnapshot.records.length > 0 || ownerSnapshot.unavailable.length > 0)
    ) {
      await state.session.sendCustomMessage(
        {
          customType: 'dev/work-recovery',
          display: true,
          content:
            'Read saved runs with work: list or inspect. This neither authorizes a restart nor verifies current files.',
          details: {
            attempts: ownerSnapshot.records.map(record => record.id),
            unavailable: ownerSnapshot.unavailable,
          },
        },
        { triggerTurn: false }
      )
    }
    state.setBatchStart(Date.now())
    state.scheduleView()
  }

  return {
    bindSession,
    willReactivate: state.willReactivate,
    restingState: state.restingState,
    close,
    onSessionStart,
    onTurnEnd: event => {
      if (event.outcome !== 'completed' || state.sessionOwner?._tag !== 'active') return undefined
      const taken = state.quietLedger.takeForBoundary()
      if (taken.length === 0) return undefined
      return quiet.collectQuiet(taken).then(message =>
        message === undefined
          ? undefined
          : {
              entries: [...event.entries, { type: 'custom_message' as const, ...message }],
              continue: true,
            }
      )
    },
    onBeforeAgentStart: () => {
      const pendingQuiet = quiet.takeHeldQuiet()
      if (pendingQuiet === undefined) return undefined
      return pendingQuiet.then(message => (message === undefined ? undefined : { message }))
    },
    onAgentStart: () => {
      state.runExhaustions = undefined
      const owner = state.sessionOwner
      if (owner?._tag !== 'active') return undefined
      state.runExhaustions = owner.service.exhaustionsSync()
      return undefined
    },
    onAgentBeforeSettle: (event, ctx) => {
      state.idleDeliveryReady = false
      if (event.outcome === 'error') state.reactivation = 'suspended'
      else if (state.reactivation !== 'suspended')
        state.reactivation = event.outcome === 'completed' ? 'ready' : 'awaiting-success'
      state.scheduleView()
      if (state.sessionOwner?._tag !== 'active') return undefined
      if (
        state.sessionOwner.sessionId === ctx.sessionManager.getSessionId() &&
        state.pending.size === 0 &&
        state.quietLedger.held().length === 0 &&
        (event.outcome !== 'completed' ||
          state.runExhaustions === undefined ||
          state.runExhaustions === 0)
      ) {
        state.context = ctx
        return undefined
      }
      return Effect.runPromise(
        ensureOwner(ctx).pipe(Effect.andThen(delivery.settleBoundary(event)))
      )
    },
    onAgentSettled: ctx => {
      state.idleDeliveryReady = false
      if (state.sessionOwner?._tag !== 'active') return undefined
      if (
        state.sessionOwner.sessionId === ctx.sessionManager.getSessionId() &&
        state.pending.size === 0
      ) {
        state.context = ctx
        return undefined
      }
      return Effect.runPromise(ensureOwner(ctx).pipe(Effect.andThen(delivery.reconcileSettled)))
    },
    onInput: event => {
      if (event.source !== 'extension') {
        state.reactivation = 'awaiting-success'
        state.setBatchStart(Date.now())
        state.scheduleView()
        onReactivationChange()
      }
      if (state.pending.size > 0) delivery.scheduleDelivery()
    },
    onAgentEnd: async event => {
      const last = event.messages.findLast(message => message.role === 'assistant')
      if (last?.stopReason === 'aborted' && state.context !== undefined && !isWorkspaceParked()) {
        if (state.reactivation !== 'suspended') state.reactivation = 'awaiting-success'
        if (state.sessionOwner?._tag === 'active')
          await interrupt(state.context, 'conversation interrupted')
      }
    },
    onMessageEnd: async event => {
      if (
        event.message.role === 'assistant' &&
        'errorMessage' in event.message &&
        quotaExhausted(event.message.errorMessage)
      ) {
        state.retryBeforeExhaustion ??= state.session?.settingsManager.getRetryEnabled()
        state.session?.settingsManager.applyOverrides({ retry: { enabled: false } })
        if (state.context !== undefined) await run(state.context, owner => owner.exhaust())
        state.scheduleView()
        delivery.scheduleDelivery()
      }
    },
    onModelSelect: async event => {
      const scope = state.deliveryScope()
      if (event.source === 'restore' || scope === undefined) return
      await Effect.runPromise(
        ownedBy(scope.owner, work => work.exhaustions).pipe(
          Effect.flatMap(since => delivery.recoverQuota(scope, since))
        )
      )
    },
    onSessionTree: ctx =>
      state.sessionOwner?._tag === 'active' ? interrupt(ctx, 'session navigation') : undefined,
    onToolResult: event =>
      handoffRefusals.delete(event.toolCallId) ? { isError: true } : undefined,
    activeWaitRefusal,
    interruptFromTerminal: ctx => {
      if (state.session?.isStreaming && state.sessionOwner?._tag === 'active')
        Effect.runFork(
          interruptOwned(ctx, 'voluntary interruption').pipe(Effect.catchCause(state.reportFailure))
        )
    },
    executeTool: (toolCallId, input, ctx) =>
      Effect.runPromise(
        runOwned(ctx, owner =>
          decodeInput(input).pipe(Effect.flatMap(parsed => execute(owner, parsed)))
        ).pipe(
          Effect.catchTag('WorkSetupError', error =>
            state
              .handleCorruptDatabase(ctx, error)
              .pipe(Effect.flatMap(message => Effect.fail(new WorkError({ message }))))
          ),
          Effect.map(result => ({
            content: [{ type: 'text' as const, text: workResultText(result) }],
            details: result,
            structuredContent: result,
          })),
          Effect.catchTag('WorkHandoffRequired', refusal =>
            Effect.sync(() => {
              handoffRefusals.add(toolCallId)
              return {
                content: [{ type: 'text' as const, text: refusal.message }],
                details: {},
                terminate: true as const,
              }
            })
          )
        )
      ),
    runCommand: async (pi, args, ctx) => {
      const [action, second, third, fourth] = args.trim().split(/\s+/)
      const operation = action === 'stop' ? 'cancel' : action || 'list'
      const id = operation === 'list' ? undefined : second
      const stream = operation === 'list' ? undefined : third
      const rawOffset = operation === 'list' ? second : fourth
      const offset = rawOffset === undefined ? undefined : Number(rawOffset)
      try {
        const result = await run(ctx, owner =>
          decodeInput({
            action: operation,
            ...(id === undefined ? {} : { id }),
            ...(stream === undefined ? {} : { stream }),
            ...(offset === undefined ? {} : { offset }),
          }).pipe(Effect.flatMap(parsed => execute(owner, parsed)))
        )
        pi.sendMessage(
          {
            customType: 'dev/work-inspection',
            content: workResultText(result),
            display: true,
            details: result,
          },
          { triggerTurn: false }
        )
      } catch (cause) {
        state.notifyError(cause)
      }
    },
  }
}
