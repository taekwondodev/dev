import type { DatabaseSync } from 'node:sqlite'
import { inDb, type WorkspaceAuthority } from './workspace-authority.ts'
import {
  invalid,
  type PublicationReference,
  type TaskTarget,
  type WorkspaceId,
} from './workspace-domain.ts'
import { getTask, getWorkspace, putPublication, saveTask } from './workspace-records.ts'
import { transaction } from './workspace-sqlite.ts'

const inTaskShard = <A>(
  authority: WorkspaceAuthority,
  taskId: WorkspaceId,
  work: (db: DatabaseSync, repositoryId: WorkspaceId) => A
): A => {
  authority.initialize()
  const indexed = authority.repositoriesForTask(taskId)
  for (const repositoryId of indexed) {
    const found = inDb(authority, repositoryId, db =>
      getTask(db, taskId) === undefined ? undefined : { value: work(db, repositoryId) }
    )
    if (found !== undefined) return found.value
  }
  const checked = new Set(indexed)
  for (const repository of authority.listRepositories()) {
    if (checked.has(repository.id)) continue
    const found = inDb(authority, repository.id, db =>
      getTask(db, taskId) === undefined ? undefined : { value: work(db, repository.id) }
    )
    if (found !== undefined) {
      authority.tryEnsureTaskIndexed(repository.id, taskId)
      return found.value
    }
  }
  return invalid(`No saved task ${taskId}. Dev creates one when it first allows a write`)
}

export const recordTarget = (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId,
  target: TaskTarget
): void =>
  inTaskShard(authority, taskId, db =>
    transaction(db, () => {
      const task = getTask(db, taskId)
      if (task === undefined) return invalid(`Task ${taskId} disappeared`)
      saveTask(db, { ...task, target, revision: task.revision + 1 })
    })
  )

export const recordPublication = (
  authority: WorkspaceAuthority,
  reference: PublicationReference
): void =>
  inTaskShard(authority, reference.taskId, db =>
    transaction(db, () => {
      if (reference.workspaceId !== undefined) {
        const workspace = getWorkspace(db, reference.workspaceId)
        if (workspace === undefined)
          return invalid(
            `Publication names checkout ${reference.workspaceId}, which does not belong to the task's repository`
          )
      }
      putPublication(db, reference)
    })
  )
