import { existsSync } from 'node:fs'
import { attachConversation, conversationRecord, settleClosingState } from './attachment.ts'
import { WorkspaceAuthority, CHECKOUT_SERVICE_CLOSED } from './authority.ts'
import type { AttachmentHandle, ConversationState } from './conversation.ts'
import {
  attachmentClosed,
  blocked,
  WorkspaceError,
  type WorkspaceBinding,
  type WorkspaceConversation,
  type WorkspaceId,
  type WorkspaceSelection,
} from './domain.ts'
import type { OwnConversation } from './release.ts'
import { toBinding } from './records.ts'
import { errorText } from '../core/error-text.ts'
import { newId } from './platform.ts'

export class EngineAttachment implements AttachmentHandle {
  readonly state: ConversationState
  readonly token = newId()
  private readonly targetOperationId: WorkspaceId | undefined
  closed = false

  constructor(state: ConversationState, targetOperationId: WorkspaceId | undefined) {
    this.state = state
    this.targetOperationId = targetOperationId
    state.refs += 1
  }

  get binding(): WorkspaceBinding {
    const { pending } = this.state
    return pending !== undefined && this.targetOperationId === pending.handoff.operationId
      ? toBinding(pending.targetBinding, pending.handoff.target.checkout)
      : toBinding(this.state.binding, this.state.checkout)
  }
  assertOpen(): void {
    if (this.closed) throw attachmentClosed()
  }
}

const sqliteBusy = (cause: unknown): boolean =>
  cause instanceof Error &&
  (('errcode' in cause && (cause.errcode === 5 || cause.errcode === 6)) ||
    /database is locked|database table is locked|SQLITE_BUSY/i.test(cause.message))

const asWorkspaceError = (cause: unknown): WorkspaceError => {
  if (cause instanceof WorkspaceError) return cause
  if (sqliteBusy(cause))
    return new WorkspaceError({
      outcome: 'blocked',
      message: `Dev checkout database is busy: ${errorText(cause)}`,
    })
  return new WorkspaceError({
    outcome: 'unavailable',
    message: `Dev checkout operation failed: ${errorText(cause)}`,
  })
}

const attempt = <A>(work: () => A | Promise<A>): Promise<A> => {
  try {
    return Promise.resolve(work()).catch((cause: unknown) => {
      throw asWorkspaceError(cause)
    })
  } catch (cause) {
    return Promise.reject(asWorkspaceError(cause))
  }
}

export class WorkspaceEngine {
  private readonly authority: WorkspaceAuthority
  private readonly states = new Map<string, ConversationState>()
  private closed = false

  constructor(root: string) {
    this.authority = new WorkspaceAuthority(root)
  }

  get paths() {
    return this.authority.paths
  }

  warm(): void {
    if (this.closed) return
    if (existsSync(this.authority.paths.protocol) && existsSync(this.authority.paths.database))
      this.authority.initialize()
  }

  ownConversation(conversation: WorkspaceConversation | undefined): OwnConversation | undefined {
    if (conversation === undefined) return undefined
    try {
      const state = this.states.get(conversationRecord(conversation).key)
      return state === undefined
        ? undefined
        : { incarnation: state.incarnation, conversationKey: state.key }
    } catch (cause) {
      if (cause instanceof WorkspaceError) return undefined
      throw cause
    }
  }

  run<A>(work: (authority: WorkspaceAuthority) => A): Promise<A> {
    return attempt(() => {
      if (this.closed) blocked(CHECKOUT_SERVICE_CLOSED)
      return this.authority.withHandles(() => work(this.authority))
    })
  }

  runAsync<A>(work: (authority: WorkspaceAuthority) => Promise<A>): Promise<A> {
    return attempt(() => {
      if (this.closed) blocked(CHECKOUT_SERVICE_CLOSED)
      return work(this.authority)
    })
  }

  attach(input: {
    readonly conversation: WorkspaceConversation
    readonly cwd: string
    readonly selection?: WorkspaceSelection
  }): Promise<EngineAttachment> {
    return this.runAsync(async authority => {
      const attached = await attachConversation(authority, this.states, input)
      return new EngineAttachment(attached.state, attached.targetOperationId)
    })
  }

  closeAttachment(attachment: EngineAttachment): Promise<void> {
    return attempt(() => {
      if (attachment.closed) return
      attachment.closed = true
      const { state } = attachment
      state.refs = Math.max(0, state.refs - 1)
      if (state.refs > 0) return
      this.authority.withHandles(() => settleClosingState(this.authority, state))
      if (state.pending !== undefined) return
      this.states.delete(state.key)
      state.releaseConversation()
    })
  }

  close(): Promise<void> {
    return attempt(() => {
      if (this.closed) return
      this.closed = true
      const states = [...this.states.values()]
      this.states.clear()
      let firstError: WorkspaceError | undefined
      try {
        for (const state of states) {
          try {
            this.authority.withHandles(() => settleClosingState(this.authority, state))
          } catch (cause) {
            firstError ??= asWorkspaceError(cause)
          }
          try {
            state.releaseConversation()
          } catch (cause) {
            firstError ??= asWorkspaceError(cause)
          }
        }
      } finally {
        try {
          this.authority.close()
        } catch (cause) {
          firstError ??= asWorkspaceError(cause)
        }
      }
      if (firstError !== undefined) throw firstError
    })
  }
}
