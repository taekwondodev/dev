import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { blocked, requireReview, type WorkspaceGrant, type WorkspaceId } from '../domain.ts'
import type { GitWorkspace } from '../git.ts'
import { isWithin } from '../paths.ts'
import {
  getBinding,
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
  create = false,
  git?: GitWorkspace
): A => authority.inShard(repo, callback, create, git)

export const registerWorkspace = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  git: GitWorkspace
): WorkspaceRecord => {
  if (isUpgradeStagingWorktree(git))
    blocked(
      `Cannot use the upgrade staging worktree ${git.path} in a dev session. Check out the upgrade branch in a separate worktree instead.`
    )
  const { record } = inDb(
    authority,
    repo,
    db =>
      transaction(db, () => {
        const existing = getWorkspaceByPath(db, git.path)
        if (existing !== undefined) {
          if (!matchesGitWorkspace(existing, git))
            requireReview(`Checkout path was replaced: ${existing.path}`)
          if (existing.status !== 'ready')
            requireReview(unfinishedWorktreeCreationText(existing.path))
          return { record: existing }
        }
        const fresh = makeWorkspaceRecord(repo, git, 'pre-existing')
        putWorkspace(db, fresh)
        return { record: fresh }
      }),
    true,
    git
  )
  authority.ensureWorkspaceIndexed(repo, record.id)
  return record
}

export const taskWorkspaces = (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId
): { repo: WorkspaceId; reservation: ReservationRecord; workspace: WorkspaceRecord }[] => {
  const result: {
    repo: WorkspaceId
    reservation: ReservationRecord
    workspace: WorkspaceRecord
  }[] = []
  const indexed = authority.repositoriesForTask(taskId)
  const candidates =
    indexed.length > 0 ? indexed : authority.listRepositories().map(repository => repository.id)
  for (const repo of candidates) {
    let found = false
    inDb(authority, repo, db => {
      const entries = getTaskReservedWorkspaces(db, taskId)
      if (entries.length === 0) return
      found = true
      for (const { reservation, workspace } of entries)
        result.push({ repo, reservation, workspace })
    })
    if (found && indexed.length === 0) authority.tryEnsureTaskIndexed(repo, taskId)
  }
  return result
}

export const findBinding = (
  authority: WorkspaceAuthority,
  key: string
): { repo: WorkspaceId; binding: BindingRecord } | undefined => {
  const indexed = authority.repositoryForBinding(key)
  if (indexed !== undefined) {
    const binding = inDb(authority, indexed, db => getBinding(db, key))
    if (binding !== undefined && binding.superseded !== true) return { repo: indexed, binding }
  }
  const matches: { repo: WorkspaceId; binding: BindingRecord }[] = []
  for (const repository of authority.listRepositories()) {
    const binding = inDb(authority, repository.id, db => getBinding(db, key))
    if (binding !== undefined && binding.superseded !== true)
      matches.push({ repo: repository.id, binding })
  }
  if (matches.length > 1) requireReview(`Conversation is active in multiple repositories: ${key}`)
  const [match] = matches
  if (match !== undefined) authority.tryIndexBinding(match.repo, key)
  return match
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
  if (workspace.origin === 'managed') {
    const base = resolve(authority.paths.worktrees, workspace.repositoryId)
    if (!isWithin(base, workspace.path) || workspace.path === base)
      requireReview(`Dev-created worktree is outside dev storage: ${workspace.path}`)
  }
  return actual
}
