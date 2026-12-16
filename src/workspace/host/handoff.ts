import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Predicate from 'effect/Predicate'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { errorText } from '../../core/error-text.ts'
import { authorityPaths, taskArtifactsPath } from '../authority-root.ts'
import type {
  WorkspaceAttachment,
  WorkspaceBinding,
  WorkspaceGrant,
  WorkspaceHandoff,
} from '../domain.ts'
import {
  fromPi,
  hostFailure,
  identityOf,
  isBoundTo,
  isWithdrawn,
  notify,
  reached,
  startsWithoutTurn,
  surfaceOf,
  trustContextFor,
  withdraw,
  type ArtifactsOutcome,
  type HostState,
  type PendingTransition,
  type ReplacedSessionContext,
} from './state.ts'
import { HANDOFF_MESSAGE, type SwitchDetails, type SwitchRequest } from '../model-text.ts'
import { privateDirectory } from '../platform.ts'

const cancelledSiblingsNotice =
  'Other calls of that batch reporting "Operation aborted" or "No result provided" were cancelled before running and may be issued again if still needed.'

const SUBMIT_NEW_PROMPT = 'Submit a new prompt.'

const headClause = (head: WorkspaceHandoff['head']): string => {
  if (head === undefined) return ''
  return head.kind === 'branch'
    ? ` (on branch ${head.name})`
    : ` (detached at ${head.commit.slice(0, 12)})`
}

const artifactsClause = (artifacts: ArtifactsOutcome | undefined): string => {
  if (artifacts === undefined) return ''
  return artifacts.ok
    ? ` Task folder: ${artifacts.path}.`
    : ` Could not create the task folder: ${artifacts.message}. Call artifacts again to retry.`
}

const switchNotices = (
  { origin, handoff, hadSiblings, artifacts }: PendingTransition,
  binding: WorkspaceBinding
): { readonly details: SwitchDetails; readonly model: string; readonly unqueued: string } => {
  const current = `Current checkout: ${handoff.target.cwd}${headClause(handoff.head)}.`
  const siblings = hadSiblings ? ` ${cancelledSiblingsNotice}` : ''
  const details: SwitchDetails = {
    kind: 'switch',
    resumed: origin === 'tool-resume' || origin === 'user-resume',
    workspaceId: binding.workspaceId,
    cwd: binding.cwd,
    reason: handoff.reason,
    ...(handoff.head === undefined ? {} : { head: handoff.head }),
    ...(artifacts?.ok === true ? { artifactsPath: artifacts.path } : {}),
  }
  if (origin === 'user-resume')
    return {
      details,
      model: `The user chose /workspace resume. ${handoff.reason}. ${current}`,
      unqueued: SUBMIT_NEW_PROMPT,
    }
  if (origin === 'tool-artifacts')
    return {
      details,
      model: `Dev switched checkouts and ended the requesting turn. ${handoff.reason}. ${current}${artifactsClause(artifacts)}${siblings}`,
      unqueued: SUBMIT_NEW_PROMPT,
    }
  return origin === 'tool-resume' || origin === 'tool-isolate'
    ? {
        details,
        model: `Dev switched checkouts and ended the requesting turn. ${handoff.reason}. ${current}${siblings}`,
        unqueued: SUBMIT_NEW_PROMPT,
      }
    : {
        details,
        model: `Dev switched checkouts and ended that turn. ${handoff.reason}. ${current} The blocked call did not run. Check this checkout before deciding whether to retry.${siblings}`,
        unqueued: 'The blocked request was not replayed; submit a new prompt.',
      }
}

export interface HostHandoffDeps {
  readonly stopShell: Effect.Effect<void>
  readonly settleAllPendingShells: Effect.Effect<void>
}

export interface HostHandoff {
  readonly requestHandoff: (
    handoff: WorkspaceHandoff,
    origin: PendingTransition['origin'],
    context: ExtensionContext,
    immediate: boolean,
    source: WorkspaceAttachment
  ) => SwitchRequest
  readonly handleTurnEnd: (
    event: {
      readonly toolResults: readonly unknown[]
      readonly message: { readonly role: string; readonly content?: unknown }
    },
    context: ExtensionContext
  ) => void
}

export const makeHostHandoff = (state: HostState, deps: HostHandoffDeps): HostHandoff => {
  const assertSessionIdle = Effect.gen(function* () {
    const { runtime } = state
    if (!runtime) return yield* hostFailure('Dev could not switch checkouts: no active Pi session')
    const { session } = runtime
    yield* fromPi(() => session.waitForIdle())
    if (!session.isIdle || session.pendingMessageCount !== 0 || session.isBashRunning)
      return yield* hostFailure('Pi is not idle. Checkout access is still blocked')
  })

  const replaceSession = Effect.fnUntraced(function* (
    transition: PendingTransition,
    identity: { readonly sessionId: string; readonly sessionFile: string },
    target: WorkspaceGrant,
    settle: (outcome: 'confirmed' | 'cancelled') => void
  ): Effect.fn.Return<'confirmed' | 'cancelled', ReturnType<typeof hostFailure>> {
    if (state.quitting) {
      settle('cancelled')
      return 'cancelled'
    }
    transition.stage = 'switch-started'
    const currentRuntime = state.runtime
    if (!currentRuntime)
      return yield* hostFailure('Pi runtime disappeared before checkout replacement')
    const trustSnapshot = trustContextFor(transition.surface, transition.handoff.target.cwd)
    const withSession = async (fresh: ReplacedSessionContext): Promise<void> => {
      state.restoreInput(fresh)
      const { binding } = state.activeAttachment
      if (
        !isBoundTo(binding.conversation, identityOf(fresh.sessionManager)) ||
        binding.workspaceId !== transition.handoff.target.workspaceId ||
        resolve(binding.cwd) !== resolve(fresh.cwd)
      ) {
        throw new Error('Pi did not open the selected checkout')
      }
    }
    state.invokingHandoffSwitch = true
    const result = yield* fromPi(() =>
      currentRuntime.switchSession(identity.sessionFile, {
        cwdOverride: target.cwd,
        projectTrustContextFactory: cwd => ({ ...trustSnapshot, cwd }),
        withSession,
      })
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          state.invokingHandoffSwitch = false
        })
      )
    )
    if (result.cancelled) {
      settle('cancelled')
      return 'cancelled' as const
    }
    const current = state.activeAttachment.binding
    if (
      !isBoundTo(current.conversation, identity) ||
      current.workspaceId !== target.workspaceId ||
      resolve(current.cwd) !== resolve(target.cwd) ||
      resolve(currentRuntime.cwd) !== resolve(target.cwd)
    )
      return yield* hostFailure('Pi did not switch to the selected checkout')
    settle('confirmed')
    return 'confirmed' as const
  })

  const queueReevaluation = (transition: PendingTransition): void => {
    const api = state.currentApi
    if (!api) {
      process.stderr.write(
        'Checkout switch completed, but no active Pi extension API is available for fresh re-evaluation; submit a new prompt.\n'
      )
      return
    }
    const notices = switchNotices(transition, state.activeAttachment.binding)
    try {
      api.sendMessage(
        {
          customType: HANDOFF_MESSAGE,
          content: notices.model,
          display: true,
          details: notices.details,
        },
        transition.origin === 'user-resume'
          ? { triggerTurn: false }
          : { triggerTurn: true, deliverAs: 'followUp' }
      )
    } catch (error) {
      process.stderr.write(
        `Checkout switch completed, but fresh re-evaluation was not queued: ${errorText(error)}. ${notices.unqueued}\n`
      )
    }
  }

  const ensureTaskArtifactsDirectory = Effect.fnUntraced(function* (
    transition: PendingTransition
  ): Effect.fn.Return<ArtifactsOutcome> {
    const { taskId } = transition.handoff.target
    if (taskId === undefined)
      return { ok: false, message: 'Dev could not find a task for this write' }
    const paths = authorityPaths(state.authority.root)
    const path = taskArtifactsPath(paths, taskId)
    const created = yield* Effect.exit(
      Effect.try({
        try: () => {
          privateDirectory(paths.artifacts, true)
          privateDirectory(path, true)
        },
        catch: cause => errorText(cause),
      })
    )
    return Exit.isSuccess(created)
      ? { ok: true, path }
      : { ok: false, message: errorText(Cause.squash(created.cause)) }
  })

  const recoverFailedHandoff = Effect.fnUntraced(function* (
    transition: PendingTransition,
    error: unknown
  ) {
    if (reached(transition, 'switch-started')) {
      state.settleHandoff(transition, 'unconfirmed')
      process.stderr.write(
        `Dev cannot confirm the switch finished. Checkout access is blocked. ${errorText(error)}\n`
      )
      return
    }
    const alreadyWithdrawn = isWithdrawn(error) ? Effect.void : Effect.fail(error)
    const withdrawn = yield* Effect.exit(
      reached(transition, 'handoff-sent')
        ? alreadyWithdrawn
        : withdraw(transition.transitionSource, transition.handoff)
    )
    if (Exit.isFailure(withdrawn)) {
      state.settleHandoff(transition, 'unconfirmed')
      process.stderr.write(
        `Dev could not cancel the switch. Checkout access is blocked. ${errorText(Cause.squash(withdrawn.cause))}\n`
      )
      return
    }
    state.pendingReopen = undefined
    state.settleHandoff(transition, 'cancelled')
    state.restoreInput(transition.surface)
    notify(
      transition.surface,
      `Checkout switch was not performed; the current checkout is kept. ${errorText(error)}`,
      'warning'
    )
  })

  const runHostHandoff = Effect.fnUntraced(function* (transition: PendingTransition) {
    if (transition.transitionSource !== state.activeAttachment) {
      state.settleHandoff(transition, 'cancelled')
      return yield* state.withdrawOrReport(transition.transitionSource, transition.handoff)
    }
    const performed = yield* Effect.exit(
      Effect.gen(function* () {
        state.capturePendingInput(transition.surface)
        yield* assertSessionIdle
        yield* deps.stopShell
        yield* deps.settleAllPendingShells
        if (state.pending !== transition || state.quitting) return
        const identity = yield* state.currentSessionIdentity
        const outgoing = state.runtime?.session.sessionManager
        state.pendingReopen = {
          ...identity,
          minimumEntries: outgoing?.getEntries().length ?? 0,
          ...(outgoing === undefined || existsSync(identity.sessionFile)
            ? {}
            : { unwritten: outgoing }),
        }
        let callbackResult: 'confirmed' | 'cancelled' | undefined
        transition.stage = 'handoff-sent'
        yield* transition.transitionSource.handoff(transition.handoff, target =>
          replaceSession(transition, identity, target, outcome => {
            callbackResult = outcome
          })
        )
        state.pendingReopen = undefined
        if (callbackResult === 'cancelled') {
          state.settleHandoff(transition, 'cancelled')
          if (state.quitting) return
          state.restoreInput(transition.surface)
          notify(
            transition.surface,
            'Checkout switch cancelled. Still using the previous checkout.',
            'info'
          )
          return
        }
        if (callbackResult !== 'confirmed')
          return yield* hostFailure('Dev did not confirm the checkout switch')
        if (transition.transitionSource !== state.activeAttachment)
          yield* state.closeAttachmentOnce(transition.transitionSource)
        if (transition.origin === 'tool-artifacts')
          transition.artifacts = yield* ensureTaskArtifactsDirectory(transition)
        state.settleHandoff(transition, 'confirmed')
        queueReevaluation(transition)
      })
    )
    if (Exit.isSuccess(performed)) return
    yield* recoverFailedHandoff(transition, Cause.squash(performed.cause))
  })

  const performPendingHandoff = Effect.fnUntraced(function* (transition: PendingTransition) {
    if (state.pending !== transition || reached(transition, 'switch-started')) return
    yield* runHostHandoff(transition).pipe(
      Effect.ensuring(Deferred.succeed(transition.settled, undefined))
    )
  })

  const scheduleHandoff = (transition: PendingTransition): void => {
    if (reached(transition, 'scheduled')) return
    transition.stage = 'scheduled'
    state.runDeferred(performPendingHandoff(transition))
  }

  const makeTransition = (
    handoff: WorkspaceHandoff,
    origin: PendingTransition['origin'],
    context: ExtensionContext,
    stage: PendingTransition['stage']
  ): PendingTransition => ({
    handoff,
    origin,
    surface: surfaceOf(context),
    settled: Deferred.makeUnsafe<void>(),
    transitionSource: state.activeAttachment,
    stage,
    capturedInput: false,
    hadSiblings: false,
  })

  const requestHandoff: HostHandoff['requestHandoff'] = (
    handoff,
    origin,
    context,
    immediate,
    source
  ) => {
    const declined = state.declinedSwitch(source)
    if (declined !== undefined) {
      state.queueDeclinedWithdrawal(source, handoff)
      return declined
    }
    const transition = makeTransition(handoff, origin, context, 'requested')
    state.setPending(transition)
    if (immediate) scheduleHandoff(transition)
    else state.armRunEnd(transition)
    return 'requested'
  }

  const handleTurnEnd: HostHandoff['handleTurnEnd'] = (event, context) => {
    const { pending } = state
    if (!pending || startsWithoutTurn(pending.origin)) return
    if (
      event.toolResults.length > 1 ||
      (event.message.role === 'assistant' &&
        Array.isArray(event.message.content) &&
        event.message.content.filter(
          part => Predicate.isObject(part) && 'type' in part && part.type === 'toolCall'
        ).length > 1)
    )
      pending.hadSiblings = true
    state.capturePendingInput(context)
    scheduleHandoff(pending)
  }

  return { requestHandoff, handleTurnEnd }
}
