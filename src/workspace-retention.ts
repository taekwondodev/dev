import { type WorkspaceAuthority, inDb } from './workspace-authority.ts'
import { conversationRecord } from './workspace-attachment.ts'
import type { WorkspaceConversation } from './workspace-domain.ts'
import {
  acquireConversationGate,
  acquireConversationFileGate,
  conversationPresent,
} from './workspace-gates.ts'
import { getAllBindings, openOperations } from './workspace-records.ts'
import { rows, textField } from './workspace-sqlite.ts'
import { holdConversationInventory } from './runtime-coordination.ts'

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
    const releaseFile = acquireConversationFileGate(
      authority.paths,
      conversation.conversation.sessionFile,
      true
    )
    try {
      return conversationPresent(authority.paths, conversation.identity)
    } finally {
      releaseFile()
    }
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

export const withBatchedDisposableConversations = (
  authority: WorkspaceAuthority,
  dataHome: string,
  run: (
    dispose: <A>(conversation: WorkspaceConversation, admitted: () => A) => A | undefined
  ) => void
): void => {
  const releaseInventory = holdConversationInventory(authority, dataHome, 'removal')
  try {
    let facts = retentionFacts(authority)
    run((conversation, admitted) => {
      const normalized = conversationRecord(conversation)
      if (facts.retains(normalized)) return undefined
      return holdConversationGates(authority, normalized, () => {
        facts = retentionFacts(authority)
        return facts.retains(normalized) ? undefined : admitted()
      })
    })
  } finally {
    releaseInventory()
  }
}
