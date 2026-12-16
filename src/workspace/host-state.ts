import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FiberSet from 'effect/FiberSet'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { resolve } from 'node:path'
import type {
  AgentSessionRuntime,
  BashOperations,
  EditOperations,
  ExtensionAPI,
  ExtensionContext,
  ProjectTrustContext,
  SessionManager,
  WriteOperations,
} from '@earendil-works/pi-coding-agent'
import { errorText, hasErrorCode } from '../core/error-text.ts'
import type { WorkspaceCommandResult } from './command.ts'
import {
  RepositoryRoot,
  WorkspaceError,
  type BoundConversation,
  type ScopedOutcome,
  type WorkspaceAttachment,
  type WorkspaceConversation,
  type WorkspaceGrant,
  type WorkspaceHandoff,
  type WorkspaceLifecycle,
  type WorkspaceSelection,
} from './domain.ts'
import {
  blockedAccess,
  notDoneWhileBlocked,
  REFUSAL_ENTRY,
  reportText,
  WORKSPACE_MESSAGE,
  type BlockedConversation,
  type RefusalDetails,
  type SwitchRequest,
} from './model-text.ts'
import { canonicalConversationFile } from './paths.ts'

export type ReplacedSessionContext = Parameters<
  NonNullable<NonNullable<Parameters<AgentSessionRuntime['switchSession']>[1]>['withSession']>
>[0]

export class WorkspaceHostError extends Schema.TaggedError<
  WorkspaceHostError,
  { readonly brand: unique symbol }
>()('WorkspaceHostError', { message: Schema.String }) {}

export interface WorkspaceHostOptions {
  readonly lifecycle: WorkspaceLifecycle
  readonly attachment: WorkspaceAttachment
  readonly dataHome: string
  readonly openSessionManager: (sessionFile: string, cwdOverride?: string) => SessionManager
  readonly onParkingChange?: () => void
}

export interface RuntimeWorkspace {
  readonly attachment: WorkspaceAttachment
  readonly sessionManager: SessionManager
  readonly cwd: string
}

export interface WorkspaceHost {
  readonly extensionFactory: (api: ExtensionAPI) => void
  readonly attachment: WorkspaceAttachment
  readonly delegatedCwds: readonly string[]
  readonly shellOperations: BashOperations
  readonly writeOperations: WriteOperations
  readonly editOperations: EditOperations
  isParked(): boolean
  blockedAccess(didNotRun: string): string
  isDetached(): boolean
  requestHandoff(
    handoff: WorkspaceHandoff,
    source: WorkspaceAttachment,
    context: ExtensionContext
  ): SwitchRequest
  prepareRuntime(input: {
    readonly sessionManager: SessionManager
    readonly cwd: string
  }): Effect.Effect<RuntimeWorkspace, WorkspaceHostError | WorkspaceError>
  commitRuntime(attachment: WorkspaceAttachment): Effect.Effect<void, WorkspaceError>
  bindRuntime(runtime: AgentSessionRuntime): void
  readonly close: Effect.Effect<void, WorkspaceError>
}

const TRANSITION_STAGES = ['requested', 'scheduled', 'handoff-sent', 'switch-started'] as const
export type TransitionStage = (typeof TRANSITION_STAGES)[number]

export const reached = (
  transition: PendingTransition | undefined,
  stage: TransitionStage
): boolean =>
  transition !== undefined &&
  TRANSITION_STAGES.indexOf(transition.stage) >= TRANSITION_STAGES.indexOf(stage)

export type TransitionOrigin =
  | 'tool-call'
  | 'tool-resume'
  | 'tool-isolate'
  | 'tool-artifacts'
  | 'user-bash'
  | 'user-resume'

export const startsWithoutTurn = (origin: TransitionOrigin): boolean =>
  origin === 'user-bash' || origin === 'user-resume'

export type ArtifactsOutcome =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly message: string }

export type Surface = Pick<ExtensionContext, 'mode' | 'hasUI' | 'ui'>

export interface PendingTransition {
  readonly handoff: WorkspaceHandoff
  readonly origin: TransitionOrigin
  readonly surface: Surface
  readonly settled: Deferred.Deferred<void>
  readonly transitionSource: WorkspaceAttachment
  stage: TransitionStage
  capturedInput: boolean
  hadSiblings: boolean
  artifacts?: ArtifactsOutcome
}

export interface HostToolInfo {
  readonly name: string
  readonly sourceInfo: { readonly path: string; readonly source: string }
}

export interface HostToolCallEvent {
  readonly toolName: string
  readonly toolCallId: string
  readonly input: unknown
}

export interface RefusedAdmission {
  readonly kind: 'refused'
  readonly reason: string
  readonly endsTurn: boolean
}

export type Admission =
  | {
      readonly kind: 'admitted'
      readonly attachment: WorkspaceAttachment
      readonly grant: WorkspaceGrant
      readonly warning?: string
      readonly scoped?: ScopedOutcome
    }
  | RefusedAdmission

export type Hold = 'mismatch' | 'unresolved'

export interface Replacement {
  phase: 'preparing' | 'switching'
}

export type ReplacementIntent =
  | { readonly kind: 'new'; readonly selection?: WorkspaceSelection }
  | { readonly kind: 'fork'; readonly cwd: string }

export type ChangeOutcome = 'confirmed' | 'cancelled' | 'unconfirmed'

export interface PendingReopen {
  readonly sessionFile: string
  readonly sessionId: string
  readonly minimumEntries: number
  readonly unwritten?: SessionManager
}

export interface ConversationIdentity {
  readonly sessionId: string
  readonly sessionFile: string | undefined
}

export const NO_SESSION_FILE = 'Dev needs a saved Pi session file for this conversation'
export const SESSION_NOT_REPLACED = 'the session was not replaced'
export const CONVERSATION_NOT_SWITCHED = 'the conversation was not switched'

export const hostFailure = (message: string): WorkspaceHostError =>
  new WorkspaceHostError({ message })

export const changeOutcome = (changed: boolean, unchanged: boolean): ChangeOutcome => {
  if (changed) return 'confirmed'
  return unchanged ? 'cancelled' : 'unconfirmed'
}

export const piCall = <A>(call: () => Promise<A>): Effect.Effect<A> => Effect.promise(call)

export const fromPi = <A>(operation: () => Promise<A>): Effect.Effect<A, WorkspaceHostError> =>
  Effect.tryPromise({
    try: operation,
    catch: cause => hostFailure(errorText(cause)),
  })

export const isWithdrawn = (error: unknown): boolean =>
  error instanceof WorkspaceError && error.outcome === 'blocked'

export const conversationFile = (file: string): string => {
  try {
    return canonicalConversationFile(file)
  } catch {
    return resolve(file)
  }
}

export const sessionKey = (file: string, id: string): string => `${conversationFile(file)}\0${id}`

export const identityOf = (
  manager: Pick<SessionManager, 'getSessionId' | 'getSessionFile'>
): ConversationIdentity => ({
  sessionId: manager.getSessionId(),
  sessionFile: manager.getSessionFile(),
})

export const isBoundTo = (bound: BoundConversation, identity: ConversationIdentity): boolean =>
  bound.sessionId === identity.sessionId &&
  identity.sessionFile !== undefined &&
  conversationFile(identity.sessionFile) === bound.sessionFile

export const sameConversation = (a: ConversationIdentity, b: ConversationIdentity): boolean =>
  a.sessionId === b.sessionId &&
  a.sessionFile !== undefined &&
  b.sessionFile !== undefined &&
  conversationFile(a.sessionFile) === conversationFile(b.sessionFile)

export const noUiTrustContext = (cwd: string): ProjectTrustContext => ({
  cwd,
  mode: 'tui',
  hasUI: false,
  ui: {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: () => undefined,
  },
})

export const surfaceOf = (context: ExtensionContext): Surface => ({
  mode: context.mode,
  hasUI: context.hasUI,
  ui: context.ui,
})

export const trustContextFor = (context: Surface | undefined, cwd: string): ProjectTrustContext =>
  context
    ? { cwd, mode: context.mode, hasUI: context.hasUI, ui: context.ui }
    : noUiTrustContext(cwd)

export const notify = (
  context: Pick<ExtensionContext, 'hasUI' | 'ui'> | undefined,
  message: string,
  level: 'info' | 'warning' | 'error' = 'info'
): void => {
  if (context?.hasUI) context.ui.notify(message, level)
  else process.stderr.write(`${message}\n`)
}

export const display = (
  api: ExtensionAPI,
  context: ExtensionContext,
  { text, report }: Pick<WorkspaceCommandResult, 'text' | 'report'>
): void => {
  if (context.hasUI) {
    api.sendMessage(
      {
        customType: WORKSPACE_MESSAGE,
        content: report === undefined ? text : reportText(report),
        display: true,
        ...(report === undefined ? {} : { details: report }),
      },
      { triggerTurn: false }
    )
  } else {
    process.stderr.write(`${text}\n`)
  }
}

export const handoffTurnEndNotice = (handoff: WorkspaceHandoff): string =>
  `Ending the turn to switch checkouts: ${handoff.reason}.`

export const keptConversationGuidance = (sessionFile: string): string => {
  let fileState: string
  try {
    const stat = lstatSync(sessionFile)
    fileState =
      stat.isFile() && !stat.isSymbolicLink()
        ? `The existing conversation file and its saved history were not modified: ${sessionFile}`
        : `The session path is not a regular conversation file; its filesystem entry was not modified: ${sessionFile}`
  } catch (cause) {
    fileState = hasErrorCode(cause, 'ENOENT')
      ? `No conversation file currently exists at: ${sessionFile}`
      : `The conversation file state could not be verified; dev did not modify it: ${sessionFile}`
  }
  return `${fileState}\nResolve the reported refusal before retrying this conversation. A new conversation does not bypass repository identity checks.`
}

export const settleRefusedOperation = (
  attachment: WorkspaceAttachment,
  grant: WorkspaceGrant,
  context: ExtensionContext | undefined,
  toolName: string,
  kind: 'native-file-write' | 'opaque'
): Effect.Effect<void> =>
  attachment
    .reportExecution(
      grant,
      kind === 'opaque'
        ? { kind: 'launch-failed', reason: 'The shell command did not run' }
        : { kind: 'operation-completed' }
    )
    .pipe(
      Effect.asVoid,
      Effect.catch(settleError =>
        Effect.sync(() =>
          notify(
            context,
            `Dev could not close the refused ${toolName} call: ${settleError.message}`,
            'error'
          )
        )
      )
    )

export const endRun = (context: ExtensionContext, purpose: string): void => {
  try {
    context.abort()
  } catch (error) {
    notify(
      context,
      `The turn could not be ended for ${purpose}, so Pi may spend one more request: ${errorText(error)}`,
      'warning'
    )
  }
}

export const workspaceConversation = (
  manager: SessionManager,
  dataHome: string
): Effect.Effect<WorkspaceConversation, WorkspaceHostError> =>
  Effect.suspend(() => {
    const sessionFile = manager.getSessionFile()
    if (!sessionFile) return Effect.fail(hostFailure(NO_SESSION_FILE))
    return Effect.succeed({ sessionId: manager.getSessionId(), sessionFile, dataHome })
  })

export const withdraw = (source: WorkspaceAttachment, handoff: WorkspaceHandoff) =>
  source
    .handoff(handoff, () => Effect.succeed('cancelled' as const))
    .pipe(Effect.catchIf(isWithdrawn, () => Effect.void))

type UnwrittenConversation = Pick<SessionManager, 'getHeader' | 'getEntries' | 'getSessionId'>

export const materializeUnwrittenSessionFile = (
  outgoing: UnwrittenConversation,
  sessionFile: string,
  reopen: (sessionFile: string) => Pick<SessionManager, 'getSessionId'>,
  cwdOverride?: string
): void => {
  try {
    const info = lstatSync(sessionFile)
    if (!info.isFile() || info.isSymbolicLink())
      throw new Error(`Conversation path is not a regular file: ${sessionFile}`)
    return
  } catch (cause) {
    if (!hasErrorCode(cause, 'ENOENT')) throw cause
  }
  const header = outgoing.getHeader()
  if (header === null) throw new Error('Pi holds no session header for the conversation')
  const writtenHeader = cwdOverride === undefined ? header : { ...header, cwd: cwdOverride }
  const lines = [writtenHeader, ...outgoing.getEntries()].map(entry => `${JSON.stringify(entry)}\n`)
  const fd = openSync(
    sessionFile,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600
  )
  try {
    try {
      writeFileSync(fd, lines.join(''))
      fsyncSync(fd)
    } finally {
      try {
        closeSync(fd)
      } catch {}
    }
    if (reopen(sessionFile).getSessionId() !== outgoing.getSessionId())
      throw new Error('Pi did not reopen the written file as the same conversation')
  } catch (cause) {
    try {
      rmSync(sessionFile, { force: true })
    } catch {}
    throw cause
  }
}

export interface HostState {
  readonly authority: WorkspaceLifecycle
  readonly repositoryRoot: Effect.Success<typeof RepositoryRoot>
  readonly dataHome: string
  readonly openSessionManager: WorkspaceHostOptions['openSessionManager']
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>
  readonly runDeferred: (effect: Effect.Effect<void>) => Fiber.Fiber<void>
  readonly loadCommand: Effect.Effect<typeof import('./command.ts')>
  activeAttachment: WorkspaceAttachment
  activeConversation: BoundConversation
  activeManager: SessionManager | undefined
  runtime: AgentSessionRuntime | undefined
  currentContext: ExtensionContext | undefined
  currentApi: ExtensionAPI | undefined
  closed: boolean
  quitting: boolean
  invokingHandoffSwitch: boolean
  pendingReopen: PendingReopen | undefined
  readonly pending: PendingTransition | undefined
  readonly replacement: Replacement | undefined
  readonly hold: Hold | undefined
  isBlocked(): boolean
  blockCause(source?: WorkspaceAttachment): Exclude<BlockedConversation, 'busy'> | undefined
  blockedNow(didNotRun: string, source?: WorkspaceAttachment): string
  parkedRefusal(origin: 'tool-call' | 'user-bash', source?: WorkspaceAttachment): RefusedAdmission
  declinedSwitch(source: WorkspaceAttachment): Exclude<SwitchRequest, 'requested'> | undefined
  holdAccess(cause: Hold): void
  setPending(transition: PendingTransition): void
  settleHandoff(transition: PendingTransition, outcome: ChangeOutcome): void
  beginReplacement(): Replacement
  blockForReplacement(owner: Replacement): void
  settleReplacement(owner: Replacement, outcome: ChangeOutcome): void
  closeAttachmentOnce(attachment: WorkspaceAttachment): Effect.Effect<void, WorkspaceError>
  withdrawOrReport(source: WorkspaceAttachment, handoff: WorkspaceHandoff): Effect.Effect<void>
  queueDeclinedWithdrawal(source: WorkspaceAttachment, handoff: WorkspaceHandoff): void
  isDetached(attachment?: WorkspaceAttachment): boolean
  delegatedCwds(): readonly string[]
  armRunEnd(transition: PendingTransition): void
  armReviewEnd(refusal: RefusalDetails): void
  armDismissalEnd(): void
  flushArmedTurnEnds(context: ExtensionContext): void
  capturePendingInput(context: Surface): void
  restoreInput(context: Surface | undefined): void
  preserveUserInput(text: string): void
  showRefusal(refusal: RefusalDetails): void
  readonly currentSessionIdentity: Effect.Effect<
    { readonly sessionId: string; readonly sessionFile: string },
    WorkspaceHostError
  >
}

export const makeHostState = Effect.fnUntraced(function* (
  options: WorkspaceHostOptions
): Effect.fn.Return<HostState, never, Scope.Scope | RepositoryRoot> {
  let commandModule: Promise<typeof import('./command.ts')> | undefined
  const loadCommand = Effect.promise(() => (commandModule ??= import('./command.ts')))
  const authority = options.lifecycle
  const repositoryRoot = yield* RepositoryRoot
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
  const background = yield* FiberSet.make<void>()
  const runInBackground = yield* FiberSet.runtime(background)()
  const runDeferred = (effect: Effect.Effect<void>) =>
    runInBackground(Effect.yieldNow.pipe(Effect.andThen(effect)))

  let activeAttachment = options.attachment
  let activeConversation = activeAttachment.binding.conversation
  let activeManager: SessionManager | undefined
  let runtime: AgentSessionRuntime | undefined
  let currentContext: ExtensionContext | undefined
  let currentApi: ExtensionAPI | undefined
  let closed = false
  let quitting = false
  let invokingHandoffSwitch = false
  let pendingReopen: PendingReopen | undefined
  let pending: PendingTransition | undefined
  let replacement: Replacement | undefined
  let hold: Hold | undefined
  let armedRunEnd: PendingTransition | undefined
  let armedReviewEnd: RefusalDetails | undefined
  let armedDismissalEnd = false

  const sessionDelegatedCwds = new Set<string>()
  const withdrawals = new Map<WorkspaceAttachment, Fiber.Fiber<void>>()
  const closingAttachments = new WeakSet<WorkspaceAttachment>()
  const detachedAttachments = new WeakSet<WorkspaceAttachment>()
  const preservedInput: string[] = []

  const rememberDelegatedCwds = (attachment: WorkspaceAttachment): void => {
    for (const cwd of attachment.delegatedCwds) sessionDelegatedCwds.add(cwd)
  }

  const isBlocked = (): boolean =>
    hold !== undefined || pending !== undefined || replacement?.phase === 'switching'

  const updateAccess = (change: () => void): void => {
    const was = isBlocked()
    change()
    if (isBlocked() !== was) options.onParkingChange?.()
  }

  const blockCause = (
    source: WorkspaceAttachment = activeAttachment
  ): Exclude<BlockedConversation, 'busy'> | undefined => {
    if (closed || quitting) return 'closing'
    if (hold !== undefined) return hold
    if (source !== activeAttachment) return 'changed'
    if (pending !== undefined) return 'switch'
    return replacement === undefined ? undefined : 'replacing'
  }

  const blockedNow = (didNotRun: string, source: WorkspaceAttachment = activeAttachment): string =>
    blockedAccess(blockCause(source) ?? 'switch', didNotRun)

  const parkedRefusal = (
    origin: 'tool-call' | 'user-bash',
    source: WorkspaceAttachment = activeAttachment
  ): RefusedAdmission => ({
    kind: 'refused',
    endsTurn: true,
    reason:
      origin === 'user-bash'
        ? notDoneWhileBlocked(blockCause(source) ?? 'switch', 'the command did not run')
        : blockedNow('the call did not run', source),
  })

  const declinedSwitch = (
    source: WorkspaceAttachment
  ): Exclude<SwitchRequest, 'requested'> | undefined => {
    const cause = blockCause(source)
    return cause === 'switch' || cause === 'replacing' ? 'busy' : cause
  }

  const showRefusal = (refusal: RefusalDetails): void => {
    const plain = `Dev could not verify checkout access: ${refusal.reason}. ${refusal.endedTurn ? 'The turn ended' : 'The command did not run'}; ${refusal.next}`
    if (currentApi === undefined || !currentContext?.hasUI) {
      process.stderr.write(`${plain}\n`)
      return
    }
    try {
      currentApi.appendEntry(REFUSAL_ENTRY, refusal)
    } catch {
      process.stderr.write(`${plain}\n`)
    }
  }

  const withdrawOrReport = (source: WorkspaceAttachment, handoff: WorkspaceHandoff) =>
    withdraw(source, handoff).pipe(
      Effect.catch(error =>
        Effect.sync(() =>
          notify(
            currentContext,
            `Dev could not cancel the switch. Checkout access is blocked. ${error.message}`,
            'error'
          )
        )
      )
    )

  const closeAttachmentOnce = (attachment: WorkspaceAttachment) =>
    Effect.suspend(() => {
      rememberDelegatedCwds(attachment)
      if (closingAttachments.has(attachment)) return Effect.void
      closingAttachments.add(attachment)
      const withdrawal = withdrawals.get(attachment)
      withdrawals.delete(attachment)
      return (withdrawal === undefined ? Effect.void : Fiber.await(withdrawal)).pipe(
        Effect.andThen(attachment.close),
        Effect.tap(() =>
          Effect.sync(() => {
            detachedAttachments.add(attachment)
          })
        )
      )
    })

  const queueDeclinedWithdrawal = (
    source: WorkspaceAttachment,
    handoff: WorkspaceHandoff
  ): void => {
    const previous = withdrawals.get(source)
    const next = runDeferred(
      (previous === undefined ? Effect.void : Fiber.await(previous)).pipe(
        Effect.andThen(withdrawOrReport(source, handoff)),
        Effect.ensuring(
          Effect.sync(() => {
            if (withdrawals.get(source) === next) withdrawals.delete(source)
          })
        )
      )
    )
    withdrawals.set(source, next)
  }

  const endRunForHandoff = (context: ExtensionContext): void => {
    const transition = armedRunEnd
    if (transition === undefined) return
    armedRunEnd = undefined
    if (pending !== transition) return
    notify(context, handoffTurnEndNotice(transition.handoff))
    endRun(context, 'switching checkouts')
  }

  const endRunForReview = (context: ExtensionContext): void => {
    const refusal = armedReviewEnd
    if (refusal === undefined) return
    armedReviewEnd = undefined
    showRefusal(refusal)
    endRun(context, 'the checkout review')
  }

  const endRunForDismissal = (context: ExtensionContext): void => {
    if (!armedDismissalEnd) return
    armedDismissalEnd = false
    endRun(context, 'the dismissed checkout question')
  }

  const state: HostState = {
    authority,
    repositoryRoot,
    dataHome: options.dataHome,
    openSessionManager: options.openSessionManager,
    runPromise,
    runDeferred,
    loadCommand,
    get activeAttachment() {
      return activeAttachment
    },
    set activeAttachment(next) {
      activeAttachment = next
    },
    get activeConversation() {
      return activeConversation
    },
    set activeConversation(next) {
      activeConversation = next
    },
    get activeManager() {
      return activeManager
    },
    set activeManager(next) {
      activeManager = next
    },
    get runtime() {
      return runtime
    },
    set runtime(next) {
      runtime = next
    },
    get currentContext() {
      return currentContext
    },
    set currentContext(next) {
      currentContext = next
    },
    get currentApi() {
      return currentApi
    },
    set currentApi(next) {
      currentApi = next
    },
    get closed() {
      return closed
    },
    set closed(next) {
      closed = next
    },
    get quitting() {
      return quitting
    },
    set quitting(next) {
      quitting = next
    },
    get invokingHandoffSwitch() {
      return invokingHandoffSwitch
    },
    set invokingHandoffSwitch(next) {
      invokingHandoffSwitch = next
    },
    get pendingReopen() {
      return pendingReopen
    },
    set pendingReopen(next) {
      pendingReopen = next
    },
    get pending() {
      return pending
    },
    get replacement() {
      return replacement
    },
    get hold() {
      return hold
    },
    isBlocked,
    blockCause,
    blockedNow,
    parkedRefusal,
    declinedSwitch,
    holdAccess(cause) {
      updateAccess(() => {
        hold ??= cause
      })
    },
    setPending(transition) {
      updateAccess(() => {
        pending = transition
      })
    },
    settleHandoff(transition, outcome) {
      updateAccess(() => {
        if (pending !== transition) return
        if (outcome === 'unconfirmed') hold = 'unresolved'
        else pending = undefined
      })
    },
    beginReplacement() {
      const started: Replacement = { phase: 'preparing' }
      replacement = started
      return started
    },
    blockForReplacement(owner) {
      updateAccess(() => {
        owner.phase = 'switching'
      })
    },
    settleReplacement(owner, outcome) {
      updateAccess(() => {
        if (replacement !== owner) return
        replacement = undefined
        if (outcome === 'confirmed') hold = undefined
        else if (outcome === 'unconfirmed') hold = 'unresolved'
      })
    },
    closeAttachmentOnce,
    withdrawOrReport,
    queueDeclinedWithdrawal,
    isDetached(attachment = activeAttachment) {
      return detachedAttachments.has(attachment)
    },
    delegatedCwds() {
      return [...new Set([...sessionDelegatedCwds, ...activeAttachment.delegatedCwds])]
    },
    armRunEnd(transition) {
      armedRunEnd = transition
    },
    armReviewEnd(refusal) {
      armedReviewEnd = refusal
    },
    armDismissalEnd() {
      armedDismissalEnd = true
    },
    flushArmedTurnEnds(context) {
      endRunForHandoff(context)
      endRunForReview(context)
      endRunForDismissal(context)
    },
    capturePendingInput(context) {
      if (pending?.capturedInput) return
      const session = runtime?.session
      if (session) {
        const queued = session.clearQueue()
        preservedInput.push(...queued.steering, ...queued.followUp)
      }
      if (context.hasUI) {
        const draft = context.ui.getEditorText()
        if (draft.length > 0) preservedInput.push(draft)
        context.ui.setEditorText('')
      }
      if (pending) pending.capturedInput = true
    },
    restoreInput(context) {
      if (!preservedInput.length || !context?.hasUI) return
      context.ui.setEditorText(preservedInput.splice(0).join('\n\n'))
    },
    preserveUserInput(text) {
      preservedInput.push(text)
    },
    showRefusal,
    currentSessionIdentity: Effect.suspend(() => {
      const manager = runtime?.session.sessionManager ?? activeManager
      const sessionFile = manager?.getSessionFile()
      if (!manager || !sessionFile)
        return Effect.fail(hostFailure('Active Pi runtime has no persisted session file'))
      return Effect.succeed({ sessionId: manager.getSessionId(), sessionFile })
    }),
  }

  return state
})
