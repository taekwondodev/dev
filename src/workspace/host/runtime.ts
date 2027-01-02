import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { AgentSessionRuntime, SessionManager } from '@earendil-works/pi-coding-agent'
import { errorText } from '../../core/error-text.ts'
import type { WorkspaceAttachment, WorkspaceError, WorkspaceSelection } from '../domain.ts'
import {
  changeOutcome,
  conversationFile,
  fromPi,
  hostFailure,
  identityOf,
  isBoundTo,
  keptConversationGuidance,
  materializeUnwrittenSessionFile,
  NO_SESSION_FILE,
  notify,
  piCall,
  reached,
  sameConversation,
  SESSION_NOT_REPLACED,
  sessionKey,
  trustContextFor,
  withdraw,
  workspaceConversation,
  type ConversationIdentity,
  type HostState,
  type ReplacementIntent,
  type RuntimeWorkspace,
  type WorkspaceHostError,
} from './state.ts'
import { notDoneWhileBlocked } from '../model-text.ts'
import { isWithin } from '../paths.ts'

export interface HostRuntimeDeps {
  readonly settleNativeWrites: Effect.Effect<void>
  readonly stopShell: Effect.Effect<void>
  readonly settleAllPendingShells: Effect.Effect<void>
}

export interface HostRuntime {
  readonly prepareRuntime: (input: {
    readonly sessionManager: SessionManager
    readonly cwd: string
  }) => Effect.Effect<RuntimeWorkspace, WorkspaceHostError | WorkspaceError>
  readonly commitRuntime: (attachment: WorkspaceAttachment) => Effect.Effect<void, WorkspaceError>
  readonly bindRuntime: (runtime: AgentSessionRuntime) => void
  readonly close: Effect.Effect<void, WorkspaceError>
  readonly sessionShutdown: (reason: string) => Effect.Effect<void, WorkspaceError>
}

const canonicalPath = (path: string): string => {
  const resolved = resolve(path)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

export const makeHostRuntime = (state: HostState, deps: HostRuntimeDeps): HostRuntime => {
  let replacementIntent: ReplacementIntent | undefined
  let runtimePreparationSerial = 0
  const stagedAttachments = new Map<string, WorkspaceAttachment>()
  const preparedAttachments = new Set<WorkspaceAttachment>()

  const attachForManager = Effect.fnUntraced(function* (
    manager: SessionManager,
    cwd: string,
    existing?: WorkspaceAttachment,
    selection?: WorkspaceSelection
  ) {
    const conversation = yield* workspaceConversation(manager, state.dataHome)
    const attachment =
      existing ??
      (yield* state.authority.attach({
        conversation,
        cwd,
        ...(selection === undefined ? {} : { selection }),
      }))
    if (attachment !== state.activeAttachment) preparedAttachments.add(attachment)
    const effectiveCwd = attachment.binding.cwd
    const { checkout } = attachment.binding
    const { sandbox } = state
    if (
      sandbox !== undefined &&
      !isWithin(canonicalPath(sandbox.primaryWorkspace), canonicalPath(checkout))
    )
      void sandbox.attachWorktree(checkout).catch(() => undefined)
    let reopened = manager
    if (
      resolve(effectiveCwd) !== resolve(cwd) ||
      resolve(manager.getCwd()) !== resolve(effectiveCwd)
    ) {
      if (!existsSync(conversation.sessionFile))
        yield* Effect.try({
          try: () =>
            materializeUnwrittenSessionFile(
              manager,
              conversation.sessionFile,
              state.openSessionManager,
              effectiveCwd
            ),
          catch: cause =>
            hostFailure(
              `This conversation has no message yet, and its file could not be written for the checkout root: ${errorText(cause)}`
            ),
        })
      reopened = state.openSessionManager(conversation.sessionFile, effectiveCwd)
    }
    if (reopened !== manager && !sameConversation(identityOf(reopened), conversation))
      return yield* hostFailure('Reopened Pi SessionManager changed conversation identity')
    return { attachment, manager: reopened, cwd: effectiveCwd }
  })

  const prepareRuntime: HostRuntime['prepareRuntime'] = Effect.fnUntraced(function* (input) {
    runtimePreparationSerial += 1
    const identity = identityOf(input.sessionManager)
    const file = identity.sessionFile
    if (!file) return yield* hostFailure(NO_SESSION_FILE)
    let manager = input.sessionManager
    const key = sessionKey(file, identity.sessionId)
    const reopenTarget = state.pendingReopen
    const unwritten =
      reopenTarget !== undefined &&
      conversationFile(reopenTarget.sessionFile) === conversationFile(file)
        ? reopenTarget.unwritten
        : undefined
    const reopen =
      reopenTarget !== undefined &&
      (unwritten !== undefined || sameConversation(reopenTarget, identity))
    if (reopen) {
      if (unwritten !== undefined)
        yield* Effect.try({
          try: () => materializeUnwrittenSessionFile(unwritten, file, state.openSessionManager),
          catch: cause =>
            hostFailure(
              `This conversation has no message yet, and its file could not be written for the switch: ${errorText(cause)}`
            ),
        })
      manager = state.openSessionManager(file, input.cwd)
      if (
        !sameConversation(identityOf(manager), reopenTarget) ||
        manager.getEntries().length < reopenTarget.minimumEntries
      )
        return yield* hostFailure('The switch did not reopen the same Pi conversation')
    }
    const staged = stagedAttachments.get(key)
    const canReuse = !reopen && !staged && isBoundTo(state.activeConversation, identity)
    const intent = !reopen && !staged && !canReuse ? replacementIntent : undefined
    const continuingSelection = intent?.kind === 'new' ? intent.selection : undefined
    if (continuingSelection !== undefined) yield* state.closeAttachmentOnce(state.activeAttachment)
    const targetCwd = intent?.kind === 'fork' ? intent.cwd : input.cwd

    const resolved = yield* attachForManager(
      manager,
      targetCwd,
      staged ?? (canReuse ? state.activeAttachment : undefined),
      continuingSelection
    )
    if (staged) stagedAttachments.delete(key)
    const { replacement } = state
    if (
      replacement !== undefined &&
      !canReuse &&
      state.activeConversation.sessionId !== identity.sessionId
    )
      state.blockForReplacement(replacement)
    return {
      attachment: resolved.attachment,
      sessionManager: resolved.manager,
      cwd: resolved.cwd,
    }
  })

  const commitRuntime: HostRuntime['commitRuntime'] = Effect.fnUntraced(function* (attachment) {
    const previous = state.activeAttachment
    const nextIdentity = attachment.binding.conversation
    preparedAttachments.delete(attachment)
    const continuing =
      state.activeConversation.sessionId === nextIdentity.sessionId &&
      state.activeConversation.sessionFile === nextIdentity.sessionFile
    state.activeAttachment = attachment
    state.activeConversation = nextIdentity
    state.activeManager = state.runtime?.session.sessionManager
    if (previous !== attachment) {
      const { sandbox } = state
      const previousCheckout = previous.binding.checkout
      const nextCheckout = attachment.binding.checkout
      if (
        sandbox !== undefined &&
        canonicalPath(previousCheckout) !== canonicalPath(nextCheckout) &&
        !isWithin(canonicalPath(sandbox.primaryWorkspace), canonicalPath(previousCheckout))
      ) {
        sandbox.invalidateDirtyPaths(previousCheckout)
        void sandbox.detachWorktree(previousCheckout).catch(() => undefined)
      }
      if (!continuing) yield* state.closeAttachmentOnce(previous)
    }
    const owner = state.replacement
    if (owner !== undefined && !continuing) {
      const expectedId = nextIdentity.sessionId
      state.runDeferred(
        Effect.sync(() => {
          if (
            state.activeConversation.sessionId === expectedId &&
            state.runtime?.session.sessionManager.getSessionId() === expectedId
          )
            state.settleReplacement(owner, 'confirmed')
        })
      )
    }
  })

  const refusedWhileSwitching = Effect.sync(() => {
    if (state.hold !== 'unresolved' && state.pending === undefined) return false
    notify(
      state.currentContext,
      notDoneWhileBlocked(
        state.hold === 'unresolved' ? 'unresolved' : 'switch',
        SESSION_NOT_REPLACED
      ),
      'warning'
    )
    return true
  })

  const guardedReplacement = Effect.fnUntraced(function* <
    A extends { readonly cancelled: boolean },
    E,
  >(replace: Effect.Effect<A, E>): Effect.fn.Return<A | { readonly cancelled: true }, E> {
    if (yield* refusedWhileSwitching) return { cancelled: true }
    const owner = state.beginReplacement()
    return yield* Effect.onExit(replace, exit =>
      Effect.sync(() => {
        if (state.replacement === owner) replacementIntent = undefined
        state.settleReplacement(
          owner,
          changeOutcome(Exit.isSuccess(exit) && !exit.value.cancelled, owner.phase !== 'switching')
        )
      })
    )
  })

  const startNewSession = (
    rawNew: AgentSessionRuntime['newSession'],
    newOptions: Parameters<AgentSessionRuntime['newSession']>[0]
  ) =>
    guardedReplacement(
      Effect.gen(function* () {
        const leaving = state.activeAttachment
        const { taskId, workspaceId } = leaving.binding
        if (taskId !== undefined) {
          const ready = yield* Effect.exit(leaving.canContinue)
          if (Exit.isFailure(ready)) {
            notify(
              state.currentContext,
              `The session was not replaced: ${errorText(Cause.squash(ready.cause))}`,
              'warning'
            )
            return { cancelled: true }
          }
        }
        replacementIntent =
          taskId === undefined
            ? { kind: 'new' }
            : { kind: 'new', selection: { taskId, workspaceId, preserveCwd: true } }
        return yield* piCall(() => rawNew(newOptions))
      })
    )

  const switchSession = Effect.fnUntraced(function* (
    rawSwitch: AgentSessionRuntime['switchSession'],
    sessionFile: string,
    switchOptions: Parameters<AgentSessionRuntime['switchSession']>[1]
  ) {
    if (state.invokingHandoffSwitch)
      return yield* fromPi(() => rawSwitch(sessionFile, switchOptions))
    if (yield* refusedWhileSwitching) return { cancelled: true }
    const owner = state.beginReplacement()
    const previousSerial = runtimePreparationSerial
    const nothingPrepared = () => runtimePreparationSerial === previousSerial
    let staged: { readonly key: string; readonly attachment: WorkspaceAttachment } | undefined
    let target: ConversationIdentity | undefined
    let switchStarted = false
    const clearReopen = () => {
      if (
        target !== undefined &&
        state.pendingReopen !== undefined &&
        sameConversation(state.pendingReopen, target)
      )
        state.pendingReopen = undefined
    }
    const unstage = Effect.suspend(() => {
      if (staged === undefined) return Effect.void
      stagedAttachments.delete(staged.key)
      return state.closeAttachmentOnce(staged.attachment)
    })
    return yield* Effect.gen(function* () {
      const targetManager = state.openSessionManager(sessionFile)
      const trustSnapshot = trustContextFor(state.currentContext, targetManager.getCwd())
      const file = targetManager.getSessionFile()
      if (!file) return yield* fromPi(() => rawSwitch(sessionFile, switchOptions))
      const id = targetManager.getSessionId()
      target = { sessionId: id, sessionFile: file }
      if (isBoundTo(state.activeConversation, target)) {
        notify(state.currentContext, 'This conversation is already active and kept its checkout.')
        return { cancelled: true }
      }
      if (state.activeConversation.sessionFile === conversationFile(file))
        state.pendingReopen = {
          sessionFile: file,
          sessionId: id,
          minimumEntries: targetManager.getEntries().length,
        }

      const attached = yield* Effect.exit(
        workspaceConversation(targetManager, state.dataHome).pipe(
          Effect.flatMap(conversation =>
            state.authority.attach({ conversation, cwd: targetManager.getCwd() })
          )
        )
      )
      if (Exit.isFailure(attached)) {
        clearReopen()
        notify(
          state.currentContext,
          `The session was not switched: ${errorText(Cause.squash(attached.cause))}\n${keptConversationGuidance(file)}`,
          'warning'
        )
        return { cancelled: true }
      }
      const prepared = attached.value
      staged = { key: sessionKey(file, id), attachment: prepared }
      stagedAttachments.set(staged.key, prepared)
      state.blockForReplacement(owner)
      switchStarted = true
      return yield* fromPi(() =>
        rawSwitch(sessionFile, {
          ...switchOptions,
          cwdOverride: prepared.binding.cwd,
          projectTrustContextFactory:
            switchOptions?.projectTrustContextFactory ?? (cwd => ({ ...trustSnapshot, cwd })),
        })
      )
    }).pipe(
      Effect.onExit(exit =>
        Effect.gen(function* () {
          const changed = Exit.isSuccess(exit) && !exit.value.cancelled
          const unchanged =
            !changed && nothingPrepared() && (Exit.isSuccess(exit) || !switchStarted)
          if (unchanged) yield* Effect.ignore(unstage)
          if (changed || unchanged) clearReopen()
          state.settleReplacement(owner, changeOutcome(changed, unchanged))
        })
      )
    )
  })

  const bindRuntime: HostRuntime['bindRuntime'] = nextRuntime => {
    state.runtime = nextRuntime
    state.activeManager = nextRuntime.session.sessionManager
    const rawSwitch = nextRuntime.switchSession.bind(nextRuntime)
    nextRuntime.switchSession = (sessionFile, switchOptions) =>
      state.runPromise(switchSession(rawSwitch, sessionFile, switchOptions))
    const rawDispose = nextRuntime.dispose.bind(nextRuntime)
    nextRuntime.dispose = () => {
      state.quitting = true
      return rawDispose()
    }
    const rawNew = nextRuntime.newSession.bind(nextRuntime)
    nextRuntime.newSession = newOptions => state.runPromise(startNewSession(rawNew, newOptions))
    const rawFork = nextRuntime.fork.bind(nextRuntime)
    nextRuntime.fork = (entryId, forkOptions) =>
      state.runPromise(
        guardedReplacement(
          Effect.suspend(() => {
            replacementIntent = { kind: 'fork', cwd: state.activeAttachment.binding.cwd }
            return piCall(() => rawFork(entryId, forkOptions))
          })
        )
      )
  }

  const close: HostRuntime['close'] = Effect.gen(function* () {
    if (state.closed) return
    state.closed = true
    if (reached(state.pending, 'switch-started')) return
    yield* deps.settleNativeWrites
    yield* deps.settleAllPendingShells
    yield* deps.stopShell
    for (const attachment of stagedAttachments.values())
      yield* state.closeAttachmentOnce(attachment)
    stagedAttachments.clear()
    for (const attachment of preparedAttachments) yield* state.closeAttachmentOnce(attachment)
    preparedAttachments.clear()
    yield* state.closeAttachmentOnce(state.activeAttachment)
  })

  const sessionShutdown: HostRuntime['sessionShutdown'] = Effect.fnUntraced(function* (reason) {
    if (reason === 'quit') state.quitting = true
    else if (reason !== 'reload' && state.replacement !== undefined)
      state.blockForReplacement(state.replacement)
    yield* deps.settleNativeWrites
    yield* deps.settleAllPendingShells
    if (reason !== 'reload') yield* deps.stopShell
    if (reason !== 'quit') return
    if (reached(state.pending, 'switch-started')) return

    const inFlight = state.pending
    if (inFlight !== undefined && reached(inFlight, 'handoff-sent')) {
      yield* Deferred.await(inFlight.settled)
      if (state.pending === inFlight) return
    }
    const waiting = state.pending
    if (waiting) {
      const withdrawn = yield* Effect.exit(withdraw(waiting.transitionSource, waiting.handoff))
      if (Exit.isFailure(withdrawn)) {
        state.settleHandoff(waiting, 'unconfirmed')
        notify(
          state.currentContext,
          `Dev could not safely cancel the checkout switch. ${errorText(Cause.squash(withdrawn.cause))}`,
          'error'
        )
        return
      }
      state.settleHandoff(waiting, 'cancelled')
    }
    yield* state.closeAttachmentOnce(state.activeAttachment)
  })

  return { prepareRuntime, commitRuntime, bindRuntime, close, sessionShutdown }
}
