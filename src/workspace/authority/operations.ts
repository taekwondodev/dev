import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { blocked, requireReview, type WorkspaceGrant, type WorkspaceId } from '../domain.ts'
import type { GitWorkspace } from '../git.ts'
import { isWithin } from '../paths.ts'
import {
  findActiveBindings,
  getTaskReservedWorkspaces,
  getWorkspaceByPath,
  makeWorkspaceRecord,
  matchesGitWorkspace,
  putWorkspace,
  unfinishedWorktreeCreationText,
  validateWorkspacePath,
  validateWorkspacePathIdentity,
  type BindingRecord,
  type GitWorkspaceIdentity,
  type ReservationRecord,
  type UseRecord,
  type WorkspaceRecord,
} from '../records.ts'
import { transaction } from '../sqlite.ts'
import { isUpgradeStagingWorktree } from '../upgrade.ts'
import type { WorkspaceAuthority } from './store.ts'

export const toGrant = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  workspace: WorkspaceRecord,
  use: UseRecord,
  cwd: string,
  access: WorkspaceGrant['access']
): WorkspaceGrant => ({
  namespaceId: authority.initialize(),
  repositoryId: repo,
  workspaceId: workspace.id,
  useId: use.id,
  ...(use.acquisitionId === undefined ? {} : { acquisitionId: use.acquisitionId }),
  ...(use.reservationId === undefined ? {} : { reservationId: use.reservationId }),
  ...(use.taskId === undefined ? {} : { taskId: use.taskId }),
  revision: use.bindingRevision,
  cwd,
  checkout: workspace.path,
  access,
  origin: workspace.origin,
  ...(use.operationPath === undefined ? {} : { path: use.operationPath }),
})

export const inDb = <A>(
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  callback: (db: DatabaseSync) => A,
  _create = false,
  git?: GitWorkspace
): A => authority.inDb(callback, { id: repo, ...(git === undefined ? {} : { git }) })

const validateExistingWorkspace = (
  existing: WorkspaceRecord,
  git: GitWorkspace
): WorkspaceRecord => {
  if (!matchesGitWorkspace(existing, git))
    requireReview(`Checkout path was replaced: ${existing.path}`)
  if (existing.status !== 'ready') requireReview(unfinishedWorktreeCreationText(existing.path))
  return existing
}

export const registerWorkspace = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  git: GitWorkspace
): WorkspaceRecord => {
  if (isUpgradeStagingWorktree(git))
    blocked(
      `Cannot use the upgrade staging worktree ${git.path} in a dev session. Check out the upgrade branch in a separate worktree instead.`
    )
  return inDb(
    authority,
    repo,
    db => {
      const existing = getWorkspaceByPath(db, git.path)
      if (existing !== undefined) return validateExistingWorkspace(existing, git)
      return transaction(db, () => {
        const raced = getWorkspaceByPath(db, git.path)
        if (raced !== undefined) return validateExistingWorkspace(raced, git)
        const fresh = makeWorkspaceRecord(repo, git, 'pre-existing')
        putWorkspace(db, fresh)
        return fresh
      })
    },
    true,
    git
  )
}

export const taskWorkspaces = (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId
): { repo: WorkspaceId; reservation: ReservationRecord; workspace: WorkspaceRecord }[] =>
  authority.inDb(db => getTaskReservedWorkspaces(db, taskId))

export const findBinding = (
  authority: WorkspaceAuthority,
  key: string
): { repo: WorkspaceId; binding: BindingRecord } | undefined => {
  const matches = authority.inDb(db => findActiveBindings(db, key))
  if (matches.length > 1) requireReview(`Conversation is active in multiple repositories: ${key}`)
  return matches[0]
}

export const validateWorkspace = (
  authority: WorkspaceAuthority,
  workspace: WorkspaceRecord,
  observed?: GitWorkspace
): GitWorkspace => {
  const actual = validateWorkspacePath(workspace, observed)
  if (workspace.origin === 'managed') {
    const base = resolve(authority.paths.worktrees, workspace.repositoryId)
    if (!isWithin(base, workspace.path) || workspace.path === base)
      requireReview(`Dev-created worktree is outside dev storage: ${workspace.path}`)
  }
  return actual
}

export const validateWorkspaceIdentity = (
  authority: WorkspaceAuthority,
  workspace: WorkspaceRecord,
  observed?: GitWorkspaceIdentity
): GitWorkspaceIdentity => {
  const actual = validateWorkspacePathIdentity(workspace, observed)
  const repository = authority.cachedRepository(workspace.repositoryId)
  if (repository !== undefined && repository.commonPath !== workspace.commonPath)
    requireReview(`Saved repository does not match Git: ${workspace.repositoryId}`)
  if (workspace.origin === 'managed') {
    const base = resolve(authority.paths.worktrees, workspace.repositoryId)
    if (!isWithin(base, workspace.path) || workspace.path === base)
      requireReview(`Dev-created worktree is outside dev storage: ${workspace.path}`)
  }
  return actual
}
