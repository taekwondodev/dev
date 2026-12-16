import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { type WorkspaceAuthority, inDb } from './authority.ts'
import { conversationRecord } from './attachment.ts'
import type { WorkspaceConversation } from './domain.ts'
import {
  acquireConversationGate,
  acquireConversationFileGate,
  acquirePathGates,
  conversationFileHeld,
  conversationPresent,
  type GateRelease,
} from './gates.ts'
import { getAllBindings, openOperations } from './records.ts'
import { rows, textField } from './sqlite.ts'

export { WorkspaceAuthority } from './authority.ts'
export { conversationRecordFromCanonical } from './attachment.ts'
export { canonicalPath } from './paths.ts'

const holdConversationInventory = (
  authority: WorkspaceAuthority,
  dataHome: string,
  mode: 'reader' | 'removal'
): GateRelease => {
  authority.initialize()
  const gates = acquirePathGates(
    authority.paths,
    join(realpathSync.native(dataHome), '.conversation-inventory'),
    mode
  )
  return () => {
    try {
      gates.writer?.()
    } finally {
      gates.use()
    }
  }
}

export type ConversationIdentity = ReturnType<typeof conversationRecord>

export interface RetentionFacts {
  readonly retains: (conversation: ConversationIdentity) => boolean
}

const sessionKey = (conversation: { dataHome: string; sessionId: string }): string =>
  `${conversation.dataHome}\0${conversation.sessionId}`

export const retentionFacts = (authority: WorkspaceAuthority): RetentionFacts => {
  const keys = new Set<string>()
  const files = new Set<string>()
  const sessions = new Set<string>()
  const reservedTasks = new Set<string>()
  const taskBound: { readonly taskId: string; readonly conversation: WorkspaceConversation }[] = []
  for (const repository of authority.listRepositories()) {
    inDb(authority, repository.id, db => {
      const operations = openOperations(db)
      const activeOperationWorkspaces = new Set<string>()
      const activeOperationTasks = new Set<string>()
      for (const operation of operations) {
        if (operation.kind !== 'release') keys.add(operation.conversationKey)
        activeOperationWorkspaces.add(operation.workspaceId)
        if (operation.taskId !== undefined) activeOperationTasks.add(operation.taskId)
      }
      const activeUseWorkspaces = new Set<string>()
      for (const row of rows(db, "SELECT DISTINCT workspace_id FROM uses WHERE stage<>'quiescent'"))
        activeUseWorkspaces.add(textField(row, 'workspace_id'))
      for (const row of rows(db, 'SELECT DISTINCT task_id FROM reservations'))
        reservedTasks.add(textField(row, 'task_id'))
      for (const binding of getAllBindings(db)) {
        if (
          binding.pendingOperationId !== undefined ||
          activeOperationWorkspaces.has(binding.workspaceId) ||
          (binding.taskId !== undefined && activeOperationTasks.has(binding.taskId)) ||
          activeUseWorkspaces.has(binding.workspaceId)
        ) {
          files.add(binding.conversation.sessionFile)
          sessions.add(sessionKey(binding.conversation))
        } else if (binding.taskId !== undefined)
          taskBound.push({ taskId: binding.taskId, conversation: binding.conversation })
      }
    })
  }
  for (const bound of taskBound) {
    if (!reservedTasks.has(bound.taskId)) continue
    files.add(bound.conversation.sessionFile)
    sessions.add(sessionKey(bound.conversation))
  }
  return {
    retains: conversation =>
      keys.has(conversation.key) ||
      files.has(conversation.conversation.sessionFile) ||
      sessions.has(sessionKey(conversation.conversation)),
  }
}

const holdConversationGates = <A>(
  authority: WorkspaceAuthority,
  conversation: ConversationIdentity,
  held: () => A
): A => {
  const releaseFile = acquireConversationFileGate(
    authority.paths,
    conversation.conversation.sessionFile,
    true,
    true
  )
  try {
    const releaseConversation = acquireConversationGate(authority.paths, conversation.identity, 0)
    try {
      return held()
    } finally {
      releaseConversation()
    }
  } finally {
    releaseFile()
  }
}

export const conversationInUse = (
  authority: WorkspaceAuthority,
  conversation: ConversationIdentity
): boolean => {
  try {
    return (
      conversationFileHeld(authority.paths, conversation.conversation.sessionFile) ||
      conversationPresent(authority.paths, conversation.identity)
    )
  } catch {
    return true
  }
}

export const withDisposableConversation = <A>(
  authority: WorkspaceAuthority,
  conversation: WorkspaceConversation,
  admitted: () => A
): A | undefined => {
  const releaseInventory = holdConversationInventory(authority, conversation.dataHome, 'removal')
  try {
    const normalized = conversationRecord(conversation)
    return holdConversationGates(authority, normalized, () =>
      retentionFacts(authority).retains(normalized) ? undefined : admitted()
    )
  } finally {
    releaseInventory()
  }
}

const DISPOSAL_CHUNK_SIZE = 32

export const withBatchedDisposableConversations = (
  authority: WorkspaceAuthority,
  dataHome: string,
  run: (
    disposeIdentities: <T extends { readonly identity: ConversationIdentity }>(
      candidates: readonly T[],
      admitted: (disposable: readonly T[]) => void
    ) => void
  ) => void
): void => {
  const releaseInventory = holdConversationInventory(authority, dataHome, 'removal')
  try {
    let facts = retentionFacts(authority)
    const disposeIdentities = <T extends { readonly identity: ConversationIdentity }>(
      candidates: readonly T[],
      admitted: (disposable: readonly T[]) => void
    ): void => {
      for (let offset = 0; offset < candidates.length; offset += DISPOSAL_CHUNK_SIZE) {
        const chunk = candidates.slice(offset, offset + DISPOSAL_CHUNK_SIZE)
        const locked: { readonly item: T; readonly release: GateRelease }[] = []
        try {
          for (const item of chunk) {
            if (facts.retains(item.identity)) continue
            let releaseFile: GateRelease | undefined
            let releaseConversation: GateRelease | undefined
            try {
              releaseFile = acquireConversationFileGate(
                authority.paths,
                item.identity.conversation.sessionFile,
                true,
                true
              )
              releaseConversation = acquireConversationGate(
                authority.paths,
                item.identity.identity,
                0
              )
            } catch {
              try {
                releaseConversation?.()
              } catch {}
              try {
                releaseFile?.()
              } catch {}
              continue
            }
            const fileGate = releaseFile
            const convGate = releaseConversation
            locked.push({
              item,
              release: () => {
                try {
                  convGate()
                } finally {
                  fileGate()
                }
              },
            })
          }
          if (locked.length === 0) continue
          facts = retentionFacts(authority)
          const disposable = locked
            .filter(entry => !facts.retains(entry.item.identity))
            .map(entry => entry.item)
          if (disposable.length > 0) admitted(disposable)
        } finally {
          for (let i = locked.length - 1; i >= 0; i -= 1) {
            try {
              locked[i]?.release()
            } catch {}
          }
        }
      }
    }
    run(disposeIdentities)
  } finally {
    releaseInventory()
  }
}
