import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Semaphore from 'effect/Semaphore'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEventResult,
  UserBashEventResult,
} from '@earendil-works/pi-coding-agent'
import { currentShellToolCallId } from '../../core/bash-tool.ts'
import { errorText, hasErrorCode } from '../../core/error-text.ts'
import {
  isIntegratedCodemode,
  isIntegratedMcp,
  isIntegratedRead,
  isIntegratedReader,
  isIntegratedWork,
  isIntegratedWorkspace,
} from '../../core/integrated-tools.ts'
import {
  scopedGrantOf,
  WorkspaceError,
  type ScopedContinuation,
  type WorkspaceAttachment,
  type WorkspaceAuthorization,
  type WorkspaceBinding,
  type WorkspaceExecution,
  type WorkspaceGrant,
  type WorkspaceHandoff,
  type WriteOperation,
} from '../domain.ts'
import {
  hostFailure,
  notify,
  piCall,
  settleRefusedOperation,
  type Admission,
  type HostState,
  type HostToolCallEvent,
  type HostToolInfo,
  type PendingTransition,
  type RefusedAdmission,
} from './state.ts'
import {
  blockedByMismatch,
  SWITCH_REQUESTED,
  switchNotRequested,
  type RefusalDetails,
  type SwitchRequest,
} from '../model-text.ts'
import type { NativeWrites } from '../native-write.ts'
import { classifyWriteDestination, decodeWriteOperand, isWithin } from '../paths.ts'
import { leadShellExecution, type makeWorkspaceShell, type WorkspaceShell } from '../shell.ts'

export type ToolEffect =
  | 'read'
  | 'native-write'
  | 'workspace-shell'
  | 'work-owner'
  | 'workspace-tool'
  | 'web-read'
  | 'codemode'
  | 'mcp'

const READ_BUILTIN_TOOLS = new Set(['read', 'grep', 'find', 'ls'])
const WRITE_ADMISSION_CHANGED = 'the checkout changed before the write'

const dismissedQuestionRefusal: RefusedAdmission = {
  kind: 'refused',
  endsTurn: true,
  reason:
    'The question about the paused task in this checkout was dismissed, so the operation was not executed and nothing changed. The next write asks again.',
}

const refusalOf = (refused: RefusedAdmission): ToolCallEventResult => ({
  block: true,
  ...(refused.endsTurn ? { terminate: true } : {}),
  reason: refused.reason,
})

type WriterAdmission =
  | {
      readonly kind: 'admitted'
      readonly attachment: WorkspaceAttachment
      readonly grant: WorkspaceGrant
      readonly scoped: WorkspaceGrant | WorkspaceError | undefined
    }
  | { readonly kind: 'refused'; readonly refusal: ToolCallEventResult }

function toolEffect(tool: HostToolInfo | undefined): ToolEffect | undefined {
  if (!tool) return undefined
  const { source, path } = tool.sourceInfo
  if (source === 'builtin' && READ_BUILTIN_TOOLS.has(tool.name)) return 'read'
  if (isIntegratedRead(tool)) return 'read'
  if (source === 'sdk' && path === '<sdk:bash>') return 'workspace-shell'
  if (source === 'sdk' && (path === '<sdk:write>' || path === '<sdk:edit>')) return 'native-write'
  if (isIntegratedWork(tool)) return 'work-owner'
  if (isIntegratedWorkspace(tool)) return 'workspace-tool'
  if (isIntegratedReader(tool)) return 'web-read'
  if (isIntegratedCodemode(tool)) return 'codemode'
  if (isIntegratedMcp(tool)) return 'mcp'
  return undefined
}

export const resolveToolEffect = (api: ExtensionAPI, toolName: string): ToolEffect | undefined =>
  toolEffect(api.getAllTools().find(tool => tool.name === toolName))

export const isFastPassToolEffect = (effect: ToolEffect | undefined): boolean =>
  effect === 'work-owner' || effect === 'web-read' || effect === 'codemode' || effect === 'mcp'

const canonicalShellCwd = (cwd: string): string => {
  const resolved = resolve(cwd)
  try {
    return realpathSync.native(resolved)
  } catch (cause) {
    if (hasErrorCode(cause, 'ENOENT')) return resolved
    throw cause
  }
}

export interface PendingShellAdmission {
  readonly toolCallId: string
  readonly rawCwd: string
  readonly cwd: string
  readonly attachment: WorkspaceAttachment
  readonly execution: WorkspaceExecution
  readonly grant: WorkspaceGrant
}

export interface PendingShellQueue {
  readonly push: (entry: PendingShellAdmission) => void
  readonly consume: (
    attachment: WorkspaceAttachment,
    cwd: string
  ) => PendingShellAdmission | undefined
  readonly hasAny: () => boolean
  readonly settleUnconsumed: (toolCallId: string, context: ExtensionContext) => Effect.Effect<void>
  readonly settleAll: Effect.Effect<void>
}

export const makePendingShellQueue = (state: HostState): PendingShellQueue => {
  const entries: PendingShellAdmission[] = []
  return {
    push(entry) {
      entries.push(entry)
    },
    consume(attachment, cwd) {
      const toolCallId = currentShellToolCallId()
      if (toolCallId === undefined) return undefined
      const resolvedRaw = resolve(cwd)
      const rawIndex = entries.findIndex(
        entry =>
          entry.toolCallId === toolCallId &&
          entry.attachment === attachment &&
          entry.rawCwd === entry.cwd &&
          entry.rawCwd === resolvedRaw
      )
      if (rawIndex !== -1) {
        const [matched] = entries.splice(rawIndex, 1)
        return matched
      }
      let resolvedCwd: string
      try {
        resolvedCwd = canonicalShellCwd(cwd)
      } catch {
        return undefined
      }
      const index = entries.findIndex(
        entry =>
          entry.toolCallId === toolCallId &&
          entry.attachment === attachment &&
          entry.cwd === resolvedCwd
      )
      if (index === -1) return undefined
      const [matched] = entries.splice(index, 1)
      return matched
    },
    hasAny() {
      return entries.length > 0
    },
    settleUnconsumed(toolCallId, context) {
      return Effect.suspend(() => {
        const index = entries.findIndex(entry => entry.toolCallId === toolCallId)
        if (index === -1) return Effect.void
        const [unconsumed] = entries.splice(index, 1)
        return unconsumed === undefined
          ? Effect.void
          : settleRefusedOperation(
              unconsumed.attachment,
              unconsumed.grant,
              context,
              'bash',
              'opaque'
            )
      })
    },
    settleAll: Effect.suspend(() => {
      if (entries.length === 0) return Effect.void
      const remaining = entries.splice(0)
      return Effect.forEach(
        remaining,
        entry =>
          settleRefusedOperation(
            entry.attachment,
            entry.grant,
            state.currentContext,
            'bash',
            'opaque'
          ),
        { concurrency: 'unbounded', discard: true }
      )
    }),
  }
}

export const makeShellAuthorizer =
  (state: HostState, pendingShells: PendingShellQueue): Parameters<typeof makeWorkspaceShell>[0] =>
  (cwd, executionOf) =>
    Effect.suspend(() => {
      if (state.isBlocked())
        return Effect.fail(
          new WorkspaceError({
            outcome: 'blocked',
            message: state.blockedNow('the command did not run'),
          })
        )
      const attachment = state.activeAttachment
      const preadmitted = pendingShells.consume(attachment, cwd)
      if (preadmitted !== undefined)
        return Effect.succeed({
          attachment: preadmitted.attachment,
          execution: preadmitted.execution,
          scoped: { kind: 'ready' as const, grant: preadmitted.grant },
        })
      const execution = executionOf(attachment)
      return attachment
        .authorize({ kind: 'write', cwd, scoped: { kind: 'opaque', execution, cwd } })
        .pipe(
          Effect.flatMap(result =>
            result.kind === 'ready'
              ? Effect.succeed({ attachment, execution, scoped: result.scoped })
              : Effect.fail(
                  new WorkspaceError({
                    outcome: 'blocked',
                    message: 'Dev must switch checkouts first; the command did not run.',
                  })
                )
          )
        )
    })

export interface HostAdmissionDeps {
  readonly nativeWrites: NativeWrites
  readonly shell: WorkspaceShell
  readonly userShell?: WorkspaceShell
  readonly pendingShells: PendingShellQueue
  readonly onUserBash?: () => void
  readonly requestHandoff: (
    handoff: WorkspaceHandoff,
    origin: PendingTransition['origin'],
    context: ExtensionContext,
    immediate: boolean,
    source: WorkspaceAttachment
  ) => SwitchRequest
}

export interface HostAdmission {
  readonly safeToolCall: (
    api: ExtensionAPI,
    event: HostToolCallEvent,
    context: ExtensionContext
  ) => Effect.Effect<ToolCallEventResult | void>
  readonly handleUserBash: (
    event: { readonly cwd: string },
    context: ExtensionContext
  ) => Effect.Effect<UserBashEventResult>
  readonly takeReaderWarning: (toolCallId: string) => string | undefined
  readonly clearReaderWarning: (toolCallId: string) => void
}

const matchesCached = (
  cached:
    | {
        readonly attachment: WorkspaceAttachment
        readonly workspaceId: string
        readonly revision: number
        readonly cwd: string
      }
    | undefined,
  attachment: WorkspaceAttachment,
  cwd: string
): boolean =>
  cached !== undefined &&
  cached.attachment === attachment &&
  attachment.admitting !== false &&
  cached.workspaceId === attachment.binding.workspaceId &&
  cached.revision === attachment.binding.revision &&
  cached.cwd === resolve(cwd)

export const makeHostAdmission = Effect.fnUntraced(function* (
  state: HostState,
  deps: HostAdmissionDeps
): Effect.fn.Return<HostAdmission> {
  const pausedQuestion = yield* Semaphore.make(1)
  const checkoutRoots = new Map<string, string>()
  const readerWarnings = new Map<string, string>()
  let writerWarned = false
  let cachedRead:
    | {
        readonly attachment: WorkspaceAttachment
        readonly workspaceId: string
        readonly revision: number
        readonly cwd: string
      }
    | undefined
  let cachedWrite:
    | {
        readonly attachment: WorkspaceAttachment
        readonly workspaceId: string
        readonly revision: number
        readonly cwd: string
        readonly grant: WorkspaceGrant
      }
    | undefined

  const resolveCheckoutRoot = Effect.fnUntraced(function* (binding: WorkspaceBinding) {
    const key = `${binding.workspaceId}\0${binding.cwd}`
    const cached = checkoutRoots.get(key)
    if (cached !== undefined) return cached
    const resolved = yield* state.repositoryRoot.resolve(binding.cwd)
    if (resolved !== undefined) checkoutRoots.set(key, resolved)
    return resolved
  })

  const answerPausedTask = Effect.fnUntraced(function* (
    attachment: WorkspaceAttachment,
    operation: WriteOperation,
    context: ExtensionContext,
    origin: 'tool-call' | 'user-bash'
  ): Effect.fn.Return<WorkspaceAuthorization | RefusedAdmission, WorkspaceError> {
    let admitted = yield* attachment.authorizeWriter(operation, { kind: 'ask' })
    while (admitted.kind === 'paused') {
      const { task } = admitted
      const { pausedTaskQuestion } = yield* state.loadCommand
      const question = pausedTaskQuestion(task, yield* Clock.currentTimeMillis)
      const choice = yield* piCall(() =>
        context.ui.select(question.title, [question.continueHere, question.separately])
      )
      if (state.isBlocked() || state.blockCause(attachment) !== undefined)
        return state.parkedRefusal(origin, attachment)
      if (choice === question.separately) return yield* attachment.authorize(operation)
      if (choice !== question.continueHere) {
        if (origin === 'tool-call') state.armDismissalEnd()
        return dismissedQuestionRefusal
      }
      admitted = yield* attachment.authorizeWriter(operation, {
        kind: 'join',
        taskId: task.taskId,
        reservationId: task.reservationId,
        reservationRevision: task.reservationRevision,
      })
    }
    return admitted
  })

  const authorizeWriter = Effect.fnUntraced(function* (
    attachment: WorkspaceAttachment,
    operation: WriteOperation,
    context: ExtensionContext,
    origin: 'tool-call' | 'user-bash'
  ): Effect.fn.Return<WorkspaceAuthorization | RefusedAdmission, WorkspaceError> {
    if (!context.hasUI) return yield* attachment.authorize(operation)
    const admitted = yield* attachment.authorizeWriter(operation, { kind: 'ask' })
    if (admitted.kind !== 'paused') return admitted
    return yield* pausedQuestion.withPermit(
      answerPausedTask(attachment, operation, context, origin)
    )
  })

  const recordReviewRefusal = (error: unknown, origin: 'tool-call' | 'user-bash'): boolean => {
    const endsTurn = error instanceof WorkspaceError && error.outcome === 'review-required'
    if (endsTurn) {
      const refusal: RefusalDetails = {
        kind: 'refusal',
        reason: errorText(error),
        endedTurn: origin === 'tool-call',
        next: 'dev workspace list shows the state and its next action.',
      }
      if (refusal.endedTurn) state.armReviewEnd(refusal)
      else state.showRefusal(refusal)
    }
    return endsTurn
  }

  const authorization = Effect.fnUntraced(
    function* (
      context: ExtensionContext,
      access: WorkspaceGrant['access'],
      cwd: string,
      origin: 'tool-call' | 'user-bash',
      scoped: ScopedContinuation | undefined
    ): Effect.fn.Return<Admission, WorkspaceError> {
      if (state.isBlocked()) return state.parkedRefusal(origin)
      const attachment = state.activeAttachment
      const result =
        access === 'read' && scoped === undefined
          ? yield* attachment.authorize({ kind: 'read', cwd })
          : yield* authorizeWriter(
              attachment,
              { kind: 'write', cwd, ...(scoped === undefined ? {} : { scoped }) },
              context,
              origin
            )
      if (result.kind === 'refused') return result
      if (result.kind === 'handoff') {
        const request = deps.requestHandoff(
          result.handoff,
          origin,
          context,
          origin === 'user-bash',
          attachment
        )
        return {
          kind: 'refused',
          endsTurn: true,
          reason: `The call did not run: ${result.handoff.reason}. ${
            request === 'requested' ? SWITCH_REQUESTED : switchNotRequested(request)
          }`,
        }
      }
      return {
        kind: 'admitted',
        attachment,
        grant: result.grant,
        ...(result.warning ? { warning: result.warning } : {}),
        ...(result.scoped === undefined ? {} : { scoped: result.scoped }),
      }
    },
    (effect, _context, _access, _cwd, origin) =>
      Effect.catchCause(effect, cause =>
        Effect.sync((): Admission => {
          const error = Cause.squash(cause)
          const reason = `The call did not run: ${errorText(error)}`
          const endsTurn = recordReviewRefusal(error, origin)
          return { kind: 'refused', endsTurn, reason }
        })
      )
  )

  const validateNativeGrant = (
    grant: WorkspaceGrant,
    context: ExtensionContext,
    access: WorkspaceGrant['access']
  ): string | undefined => {
    const { binding } = state.activeAttachment
    if (grant.access !== access)
      return blockedByMismatch(`This call needs ${access} access but got ${grant.access}`)
    if (resolve(grant.cwd) !== resolve(context.cwd))
      return blockedByMismatch(`Permission was for ${grant.cwd}, not ${context.cwd}`)
    if (grant.workspaceId !== binding.workspaceId)
      return blockedByMismatch(
        `Permission was for checkout ${grant.workspaceId}, not ${binding.workspaceId}`
      )
    return undefined
  }

  const admitWriter = Effect.fnUntraced(function* (
    context: ExtensionContext,
    within?: { readonly toolName: string; readonly operation: ScopedContinuation }
  ): Effect.fn.Return<WriterAdmission> {
    const admitted = yield* authorization(
      context,
      'write',
      context.cwd,
      'tool-call',
      within?.operation
    )
    if (admitted.kind === 'refused') return { kind: 'refused', refusal: refusalOf(admitted) }
    const scoped = scopedGrantOf(admitted.scoped)
    const mismatch = validateNativeGrant(admitted.grant, context, 'write')
    if (mismatch) {
      state.holdAccess('mismatch')
      if (within !== undefined && scoped !== undefined && !(scoped instanceof WorkspaceError))
        yield* settleRefusedOperation(
          admitted.attachment,
          scoped,
          context,
          within.toolName,
          within.operation.kind
        )
      return { kind: 'refused', refusal: { block: true, terminate: true, reason: mismatch } }
    }
    return { kind: 'admitted', attachment: admitted.attachment, grant: admitted.grant, scoped }
  })

  const admitRead = (toolCallId: string, context: ExtensionContext) =>
    Effect.suspend((): Effect.Effect<ToolCallEventResult | undefined> => {
      if (!state.isBlocked()) {
        const attachment = state.activeAttachment
        if (
          matchesCached(cachedRead, attachment, context.cwd) &&
          attachment.hasForeignWriter?.() !== true
        )
          return Effect.undefined
      }
      return Effect.map(
        authorization(context, 'read', context.cwd, 'tool-call', undefined),
        (admitted): ToolCallEventResult | undefined => {
          if (admitted.kind === 'refused') return refusalOf(admitted)
          const mismatch = validateNativeGrant(admitted.grant, context, 'read')
          if (mismatch) {
            state.holdAccess('mismatch')
            return { block: true, terminate: true, reason: mismatch }
          }
          if (admitted.warning === undefined) {
            writerWarned = false
            cachedRead = {
              attachment: admitted.attachment,
              workspaceId: admitted.attachment.binding.workspaceId,
              revision: admitted.attachment.binding.revision,
              cwd: resolve(admitted.attachment.binding.cwd),
            }
          } else {
            cachedRead = undefined
            readerWarnings.set(toolCallId, admitted.warning)
            if (!writerWarned) notify(context, admitted.warning, 'warning')
            writerWarned = true
          }
          return undefined
        }
      )
    })

  const admitNativeWrite = Effect.fnUntraced(
    function* (event: HostToolCallEvent, context: ExtensionContext) {
      const attachment = state.activeAttachment
      const { binding } = attachment
      const checkout = yield* resolveCheckoutRoot(binding)
      if (checkout === undefined) return yield* hostFailure('Cannot identify the current checkout')
      const scope = {
        checkout,
        authorityRoot: state.authority.root,
        ...(binding.taskId === undefined ? {} : { taskId: binding.taskId }),
      }
      const path = yield* Effect.try({
        try: () => decodeWriteOperand(event.input),
        catch: cause => hostFailure(errorText(cause)),
      })
      const destination = yield* Effect.try({
        try: () => classifyWriteDestination(scope, context.cwd, path),
        catch: cause => hostFailure(errorText(cause)),
      })
      const makeValidate = (
        activeAttachment: WorkspaceAttachment,
        expectedRevision: number,
        expectedCwd: string
      ) =>
        Effect.suspend(() =>
          !state.closed &&
          !state.quitting &&
          state.replacement === undefined &&
          !state.isBlocked() &&
          !state.isDetached(activeAttachment) &&
          state.activeAttachment === activeAttachment &&
          activeAttachment.binding.revision === expectedRevision &&
          resolve(context.cwd) === resolve(expectedCwd)
            ? Effect.void
            : Effect.fail(
                new WorkspaceError({
                  outcome: 'blocked',
                  message: 'This conversation changed checkouts or is switching',
                })
              )
        )
      const validate = makeValidate(attachment, binding.revision, binding.cwd)
      yield* validate
      if (destination.kind === 'external') {
        yield* deps.nativeWrites.admit({
          toolCallId: event.toolCallId,
          scope,
          destination,
          lifecycle: { kind: 'local', validate },
        })
        return undefined
      }
      if (destination.kind === 'foreign') {
        let caller: WorkspaceGrant | undefined
        if (isWithin(state.authority.root, destination.checkout)) {
          const writer = yield* admitWriter(context)
          if (writer.kind === 'refused') return writer.refusal
          caller = writer.grant
        }
        const foreign = yield* attachment.authorize({
          kind: 'foreign-write',
          cwd: destination.checkout,
          ...(caller === undefined ? {} : { caller }),
        })
        if (foreign.kind !== 'ready')
          return yield* hostFailure('no permission to write in the other checkout')
        const writeScope = { checkout: foreign.grant.checkout, authorityRoot: state.authority.root }
        const scopedCwd = foreign.grant.checkout
        const admitted = yield* Effect.try({
          try: () => classifyWriteDestination(writeScope, scopedCwd, destination.operand),
          catch: cause => hostFailure(errorText(cause)),
        })
        const operation = yield* attachment.authorize({
          kind: 'native-file-write',
          within: foreign.grant,
          path: destination.operand,
          cwd: scopedCwd,
        })
        if (operation.kind !== 'ready') return yield* hostFailure(WRITE_ADMISSION_CHANGED)
        yield* deps.nativeWrites
          .admit({
            toolCallId: event.toolCallId,
            scope: writeScope,
            destination: admitted,
            lifecycle: { kind: 'workspace', attachment, grant: operation.grant },
          })
          .pipe(
            Effect.tapError(() =>
              settleRefusedOperation(
                attachment,
                operation.grant,
                context,
                event.toolName,
                'native-file-write'
              )
            )
          )
        return undefined
      }
      if (destination.kind === 'artifact') {
        let activeValidate = validate
        const grant = matchesCached(cachedWrite, attachment, context.cwd)
          ? cachedWrite?.grant
          : undefined
        if (grant === undefined) {
          const writer = yield* admitWriter(context)
          if (writer.kind === 'refused') return writer.refusal
          if (writer.grant.taskId !== scope.taskId)
            return yield* hostFailure('the task changed before writing the file')
          cachedWrite = {
            attachment: writer.attachment,
            workspaceId: writer.attachment.binding.workspaceId,
            revision: writer.attachment.binding.revision,
            cwd: resolve(writer.attachment.binding.cwd),
            grant: writer.grant,
          }
          activeValidate = makeValidate(
            writer.attachment,
            writer.attachment.binding.revision,
            writer.attachment.binding.cwd
          )
        } else if (grant.taskId !== scope.taskId) {
          return yield* hostFailure('the task changed before writing the file')
        }
        yield* deps.nativeWrites.admit({
          toolCallId: event.toolCallId,
          scope,
          destination,
          lifecycle: { kind: 'local', validate: activeValidate },
        })
        return undefined
      }
      let activeValidate = validate
      if (!matchesCached(cachedWrite, attachment, context.cwd)) {
        const writer = yield* admitWriter(context)
        if (writer.kind === 'refused') return writer.refusal
        if (writer.attachment !== attachment) return yield* hostFailure(WRITE_ADMISSION_CHANGED)
        cachedWrite = {
          attachment: writer.attachment,
          workspaceId: writer.attachment.binding.workspaceId,
          revision: writer.attachment.binding.revision,
          cwd: resolve(writer.attachment.binding.cwd),
          grant: writer.grant,
        }
        activeValidate = makeValidate(
          writer.attachment,
          writer.attachment.binding.revision,
          writer.attachment.binding.cwd
        )
      }
      yield* deps.nativeWrites.admit({
        toolCallId: event.toolCallId,
        scope,
        destination,
        lifecycle: { kind: 'local', validate: activeValidate },
      })
      return undefined
    },
    (effect, event) =>
      Effect.catchCause(effect, cause => {
        const error = Cause.squash(cause)
        const endsTurn = error instanceof WorkspaceError && error.outcome === 'review-required'
        if (endsTurn) {
          state.armReviewEnd({
            kind: 'refusal',
            reason: errorText(error),
            endedTurn: true,
            next: 'dev workspace list shows the state and its next action.',
          })
        }
        return Effect.succeed<ToolCallEventResult | undefined>({
          block: true,
          reason: `${event.toolName} did not run: ${errorText(error)}`,
        })
      })
  )

  const admitShellToolCall = (
    event: HostToolCallEvent,
    context: ExtensionContext
  ): Effect.Effect<ToolCallEventResult | void> => {
    const execution = leadShellExecution(state.activeAttachment)
    return Effect.flatMap(
      admitWriter(context, {
        toolName: event.toolName,
        operation: { kind: 'opaque', execution, cwd: context.cwd },
      }),
      writer => {
        if (writer.kind === 'refused') return Effect.succeed(writer.refusal)
        if (writer.scoped instanceof WorkspaceError) {
          const endsTurn = recordReviewRefusal(writer.scoped, 'tool-call')
          return Effect.succeed({
            block: true,
            ...(endsTurn ? { terminate: true } : {}),
            reason: `The call did not run: ${writer.scoped.message}`,
          })
        }
        if (writer.scoped !== undefined) {
          if (writer.attachment !== state.activeAttachment)
            return settleRefusedOperation(
              writer.attachment,
              writer.scoped,
              context,
              event.toolName,
              'opaque'
            ).pipe(
              Effect.as({
                block: true,
                reason: 'The call did not run: the checkout changed before the command started.',
              })
            )
          let cwd: string
          try {
            cwd = canonicalShellCwd(context.cwd)
          } catch (cause) {
            return settleRefusedOperation(
              writer.attachment,
              writer.scoped,
              context,
              event.toolName,
              'opaque'
            ).pipe(
              Effect.as({
                block: true,
                reason: `The call did not run: dev could not verify the working directory (${errorText(cause)}).`,
              })
            )
          }
          deps.pendingShells.push({
            toolCallId: event.toolCallId,
            rawCwd: resolve(context.cwd),
            cwd,
            attachment: writer.attachment,
            execution,
            grant: writer.scoped,
          })
        }
        return Effect.undefined
      }
    )
  }

  const safeToolCall: HostAdmission['safeToolCall'] = (api, event, context) => {
    if (state.isBlocked())
      return Effect.succeed({
        block: true,
        terminate: true,
        reason: state.blockedNow('the tool did not run'),
      })
    const effect = resolveToolEffect(api, event.toolName)
    switch (effect) {
      case undefined:
        return Effect.succeed({
          block: true,
          reason: `${event.toolName} did not run. Dev has not verified what this tool can do to project files.`,
        })
      case 'work-owner':
      case 'web-read':
      case 'codemode':
      case 'mcp':
        return Effect.void
      case 'read':
      case 'workspace-tool':
        return admitRead(event.toolCallId, context)
      case 'workspace-shell':
        return admitShellToolCall(event, context)
      case 'native-write':
        return admitNativeWrite(event, context)
      default: {
        const exhaustive: never = effect
        return exhaustive
      }
    }
  }

  const wrapUserBashOps = (
    inner: NonNullable<UserBashEventResult['operations']>
  ): NonNullable<UserBashEventResult['operations']> => {
    if (deps.onUserBash === undefined) return inner
    const onDone = deps.onUserBash
    return {
      exec: async (command, cwd, options) => {
        try {
          return await inner.exec(command, cwd, options)
        } finally {
          onDone()
        }
      },
    }
  }

  const handleUserBash: HostAdmission['handleUserBash'] = (event, context) => {
    const execution = leadShellExecution(state.activeAttachment)
    return Effect.flatMap(
      authorization(context, 'write', event.cwd, 'user-bash', {
        kind: 'opaque',
        execution,
        cwd: event.cwd,
      }),
      (admitted): Effect.Effect<UserBashEventResult> => {
        if (admitted.kind !== 'admitted')
          return Effect.succeed({
            result: {
              output: admitted.reason,
              exitCode: 1,
              cancelled: false,
              truncated: false,
            },
          })
        const scoped = scopedGrantOf(admitted.scoped)
        if (scoped instanceof WorkspaceError) {
          recordReviewRefusal(scoped, 'user-bash')
          return Effect.succeed({
            result: {
              output: `The command did not run: ${scoped.message}`,
              exitCode: 1,
              cancelled: false,
              truncated: false,
            },
          })
        }
        if (scoped === undefined)
          return Effect.succeed({
            operations: wrapUserBashOps((deps.userShell ?? deps.shell).operations),
          })
        if (admitted.attachment !== state.activeAttachment)
          return settleRefusedOperation(
            admitted.attachment,
            scoped,
            context,
            'user-bash',
            'opaque'
          ).pipe(
            Effect.as({
              result: {
                output: 'The command did not run: the checkout changed before the command started.',
                exitCode: 1,
                cancelled: false,
                truncated: false,
              },
            })
          )
        return Effect.succeed({
          operations: wrapUserBashOps(
            (deps.userShell ?? deps.shell).withAdmission(
              {
                attachment: admitted.attachment,
                execution,
                scoped: { kind: 'ready', grant: scoped },
              },
              settleRefusedOperation(admitted.attachment, scoped, context, 'user-bash', 'opaque')
            )
          ),
        })
      }
    )
  }

  return {
    safeToolCall,
    handleUserBash,
    takeReaderWarning(toolCallId) {
      const warning = readerWarnings.get(toolCallId)
      if (warning !== undefined) readerWarnings.delete(toolCallId)
      return warning
    },
    clearReaderWarning(toolCallId) {
      readerWarnings.delete(toolCallId)
    },
  }
})
