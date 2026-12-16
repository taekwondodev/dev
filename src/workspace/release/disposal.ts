import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmdirSync,
  type Dirent,
} from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { errorText, hasErrorCode } from '../../core/error-text.ts'
import { gitdirPointer } from '../../core/git-env.ts'
import { native } from '../../core/native.ts'
import { inDb, taskWorkspaces, type WorkspaceAuthority } from '../authority.ts'
import { taskArtifactsPath } from '../authority-root.ts'
import { requireReview, WorkspaceId, type TaskArtifactsResult } from '../domain.ts'
import { registeredWorktrees, removeWorktree, type GitResult } from '../git.ts'
import { isWithin } from '../paths.ts'
import { lstatIfExists } from '../platform.ts'
import {
  getWorkspace,
  saveOperation,
  saveWorkspace,
  type AllocationOperationRecord,
  type ReleaseOperationRecord,
  type WorkspaceRecord,
} from '../records.ts'
import { rows, textField, transaction } from '../sqlite.ts'

export type Absence = 'present' | 'absent' | { readonly inaccessible: string }

export type Worktree = Pick<WorkspaceRecord, 'path' | 'commonPath' | 'repositoryId'> & {
  readonly gitAdminPath: string | undefined
}

export type AdminLink = 'free' | 'other-worktree' | { readonly unreadable: string }

export interface RemovalObservation {
  readonly complete: boolean
  readonly text: string
}

const MAX_ADMIN_POINTER_BYTES = 64 * 1024

export const WORKTREE_AND_GIT_REGISTRATION_REMOVED =
  'Dev removed the worktree and its Git registration.'

export const CHECKOUT_FREED_WITHOUT_CHANGES =
  'Checkout freed for other work. Files and commits unchanged.'

export const gitWorktreeRemovalText = (git: GitResult): string =>
  git.status === 0
    ? 'git worktree remove --force exited 0'
    : `git worktree remove --force failed: ${git.stderr.trim() || `exit ${git.status ?? 'signal'}`}`

export const incompleteRemovalText = (detail: string, observed: string): string =>
  `The removal did not complete (${detail}): ${observed}`

export const worktreeRemovedText = (detail: string): string => `Worktree removed; ${detail}.`

export const observeAbsence = (path: string, anchor: string = dirname(path)): Absence => {
  try {
    lstatSync(path)
    return 'present'
  } catch (cause) {
    if (!hasErrorCode(cause, 'ENOENT')) return { inaccessible: errorText(cause) }
  }
  try {
    if (!lstatSync(anchor).isDirectory()) return { inaccessible: `${anchor} is not a directory` }
    return 'absent'
  } catch (cause) {
    if (hasErrorCode(cause, 'ENOENT') && dirname(anchor) !== anchor) {
      const parent = observeAbsence(anchor)
      if (parent === 'absent') return parent
    }
    return { inaccessible: `anchor directory ${anchor}: ${errorText(cause)}` }
  }
}

const absenceText = (what: string, absence: Absence): string => {
  if (absence === 'present') return `${what} present`
  if (absence === 'absent') return `${what} absent`
  return `${what} inaccessible (${absence.inaccessible})`
}

const readBoundedRegularFileNoFollow = (path: string): string => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) throw new Error(`Admin pointer is not a regular file: ${path}`)
    if (info.size > MAX_ADMIN_POINTER_BYTES) throw new Error(`Admin pointer is too large: ${path}`)
    const buffer = Buffer.allocUnsafe(MAX_ADMIN_POINTER_BYTES + 1)
    let offset = 0
    for (;;) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, offset)
      if (count === 0) break
      offset += count
      if (offset > MAX_ADMIN_POINTER_BYTES) throw new Error(`Admin pointer is too large: ${path}`)
    }
    return buffer.toString('utf8', 0, offset)
  } finally {
    try {
      closeSync(fd)
    } catch {}
  }
}

const inspectAdminLink = (workspace: Worktree): AdminLink => {
  if (workspace.gitAdminPath === undefined) return 'free'
  try {
    const gitdir = readBoundedRegularFileNoFollow(join(workspace.gitAdminPath, 'gitdir')).trim()
    return gitdir.length > 0 && dirname(gitdir) !== workspace.path ? 'other-worktree' : 'free'
  } catch (cause) {
    if (hasErrorCode(cause, 'ENOENT')) return 'free'
    return { unreadable: errorText(cause) }
  }
}

const listedDirect = (workspace: Worktree): boolean | undefined => {
  if (workspace.path === dirname(workspace.commonPath)) return undefined
  try {
    if (!lstatSync(workspace.commonPath).isDirectory()) return undefined
    if (!lstatSync(join(workspace.commonPath, 'HEAD')).isFile()) return undefined
    if (!lstatSync(join(workspace.commonPath, 'objects')).isDirectory()) return undefined
  } catch {
    return undefined
  }
  const worktreesDir = join(workspace.commonPath, 'worktrees')
  let entries: readonly Dirent[]
  try {
    if (!lstatSync(worktreesDir).isDirectory()) return undefined
    entries = readdirSync(worktreesDir, { withFileTypes: true })
  } catch (cause) {
    return hasErrorCode(cause, 'ENOENT') ? false : undefined
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) return undefined
    let gitdir: string
    try {
      gitdir = readBoundedRegularFileNoFollow(join(worktreesDir, entry.name, 'gitdir')).trim()
    } catch {
      return undefined
    }
    if (gitdir.length === 0 || !isAbsolute(gitdir) || basename(gitdir) !== '.git') return undefined
    const candidate = dirname(gitdir)
    if (candidate === workspace.path) return true
    try {
      if (realpathSync.native(candidate) === workspace.path) return true
    } catch {}
  }
  return false
}

export const listed = (workspace: Worktree): boolean | undefined => {
  const direct = listedDirect(workspace)
  if (direct !== undefined) return direct
  try {
    return registeredWorktrees(workspace.commonPath).includes(workspace.path)
  } catch {
    return undefined
  }
}

export const observeRemoval = (workspace: Worktree): RemovalObservation => {
  const directory = observeAbsence(workspace.path)
  const admin =
    workspace.gitAdminPath === undefined
      ? 'absent'
      : observeAbsence(workspace.gitAdminPath, workspace.commonPath)
  const adminLink = admin === 'present' ? inspectAdminLink(workspace) : 'free'
  const registered = listed(workspace)
  let registrationText = 'worktree not registered'
  if (registered === undefined) registrationText = 'worktree registration unreadable'
  else if (registered) registrationText = 'worktree still registered'
  let adminText = 'no admin directory linked'
  if (workspace.gitAdminPath !== undefined) {
    adminText = absenceText(`admin directory ${workspace.gitAdminPath}`, admin)
    if (typeof adminLink === 'object')
      adminText = `${adminText} (gitdir unreadable: ${adminLink.unreadable})`
  }
  return {
    complete:
      directory === 'absent' &&
      registered === false &&
      (admin === 'absent' || adminLink === 'other-worktree'),
    text: [absenceText('directory', directory), adminText, registrationText].join('; '),
  }
}

export const linkedAdminPath = (commonPath: string, target: string): string | undefined => {
  const admins = join(commonPath, 'worktrees')
  const linksBack = (admin: string): boolean => {
    try {
      return readBoundedRegularFileNoFollow(join(admin, 'gitdir')).trim() === join(target, '.git')
    } catch (cause) {
      if (hasErrorCode(cause, 'ENOENT')) return false
      throw cause
    }
  }
  let pointer: string | undefined
  try {
    pointer = gitdirPointer(readBoundedRegularFileNoFollow(join(target, '.git')))
  } catch {}
  if (pointer !== undefined && dirname(pointer) === admins && linksBack(pointer)) return pointer
  const named = join(admins, basename(target))
  return linksBack(named) ? named : undefined
}

export const saveOperationTx = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  operation: ReleaseOperationRecord | AllocationOperationRecord
): void => inDb(authority, repo, db => transaction(db, () => saveOperation(db, operation)))

export const markWorkspaceRemoved = (
  db: DatabaseSync,
  workspace: WorkspaceRecord,
  operation: ReleaseOperationRecord
): void => {
  const stored = getWorkspace(db, workspace.id)
  if (stored === undefined)
    requireReview(`Checkout record disappeared while it was being removed: ${workspace.id}`)
  saveWorkspace(db, {
    ...stored,
    status: 'removed',
    removalOperationId: operation.id,
    revision: stored.revision + 1,
  })
  saveOperation(db, operation)
}

export const removeEmptyRepositoryDirectory = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId
): void => {
  try {
    rmdirSync(join(authority.paths.worktrees, repo))
  } catch {}
}

const deleteVerifiedSubpathNoSymlinkParent = (root: string, path: string): string | undefined => {
  if (observeAbsence(path) === 'absent') return undefined
  const parent = dirname(path)
  let canonical = false
  try {
    canonical = isWithin(root, path) && path !== root && realpathSync.native(parent) === parent
  } catch {}
  if (!canonical) return path
  native().removePathRecursive(path)
  return undefined
}

export const disposeWorktree = (authority: WorkspaceAuthority, workspace: Worktree): string => {
  let detail = 'Git does not list the worktree'
  const registered = listed(workspace)
  if (registered === undefined)
    return 'Git worktree registration is unreadable; nothing was deleted'
  if (registered) {
    const git = removeWorktree(workspace.commonPath, workspace.path)
    detail = gitWorktreeRemovalText(git)
    if (git.status === 0) return detail
    if (listed(workspace) !== false) return detail
  }
  try {
    const adminLink = inspectAdminLink(workspace)
    const unsafe = [
      deleteVerifiedSubpathNoSymlinkParent(
        resolve(authority.paths.worktrees, workspace.repositoryId),
        workspace.path
      ),
      adminLink !== 'free' || workspace.gitAdminPath === undefined
        ? undefined
        : deleteVerifiedSubpathNoSymlinkParent(
            join(workspace.commonPath, 'worktrees'),
            workspace.gitAdminPath
          ),
    ].filter(path => path !== undefined)
    let adminNote = ''
    if (adminLink === 'other-worktree')
      adminNote = `; ${workspace.gitAdminPath} serves a moved worktree and stays`
    else if (adminLink !== 'free')
      adminNote = `; ${workspace.gitAdminPath} could not be checked (${adminLink.unreadable}) and stays`
    return unsafe.length === 0
      ? `${detail}; dev deleted what remained of it${adminNote}`
      : `${detail}; dev kept ${unsafe.join(' and ')}: outside dev's managed root or the repository's worktrees directory, or reached through a symbolic link${adminNote}`
  } catch (cause) {
    return `${detail}; dev could not delete what remained: ${errorText(cause)}`
  }
}

export const removeTaskArtifacts = (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId,
  reservedTasks?: ReadonlySet<string>
): TaskArtifactsResult | undefined => {
  const path = taskArtifactsPath(authority.paths, taskId)
  const info = lstatIfExists(path)
  if (info === undefined) return undefined
  if (
    reservedTasks === undefined
      ? taskWorkspaces(authority, taskId).length > 0
      : reservedTasks.has(taskId)
  )
    return undefined
  const row = (outcome: TaskArtifactsResult['outcome'], reason: string): TaskArtifactsResult => ({
    kind: 'task-artifacts',
    taskId,
    path,
    outcome,
    reason,
  })
  if (info.isSymbolicLink() || !info.isDirectory())
    return row(
      'review-required',
      'Dev kept the task files: the path is not a normal directory. Inspect it before removing.'
    )
  try {
    if (realpathSync.native(authority.paths.artifacts) !== authority.paths.artifacts)
      return row(
        'review-required',
        'Dev kept the task files because their parent folder uses a symlink.'
      )
    native().removePathRecursive(path)
  } catch (cause) {
    return row(
      'review-required',
      `The task's artifacts folder was not deleted: ${errorText(cause)}`
    )
  }
  if (lstatIfExists(path) !== undefined)
    return row('review-required', 'The task folder still exists. Cleanup at quit will retry.')
  return row('removed', 'Dev removed the task folder: no checkout is kept for it.')
}

export const reportTaskArtifacts = (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId,
  reservedTasks?: ReadonlySet<string>
): TaskArtifactsResult | undefined => {
  try {
    return removeTaskArtifacts(authority, taskId, reservedTasks)
  } catch (cause) {
    return {
      kind: 'task-artifacts',
      taskId,
      path: taskArtifactsPath(authority.paths, taskId),
      outcome: 'review-required',
      reason: `Dev could not check the task's artifacts folder: ${errorText(cause)}`,
    }
  }
}

const decodeTaskId = Schema.decodeUnknownOption(WorkspaceId)

const reservedTaskIds = (authority: WorkspaceAuthority): ReadonlySet<string> => {
  const ids = new Set<string>()
  for (const repository of authority.listRepositories()) {
    inDb(authority, repository.id, db => {
      for (const row of rows(db, 'SELECT DISTINCT task_id FROM reservations'))
        ids.add(textField(row, 'task_id'))
    })
  }
  return ids
}

export const removeOrphanArtifacts = (
  authority: WorkspaceAuthority,
  expired: () => boolean = () => false
): readonly TaskArtifactsResult[] => {
  let entries: string[]
  try {
    entries = readdirSync(authority.paths.artifacts)
  } catch (cause) {
    if (hasErrorCode(cause, 'ENOENT')) return []
    throw cause
  }
  if (entries.length === 0) return []
  const taskIds: WorkspaceId[] = []
  for (const entry of entries.toSorted()) {
    const taskId = decodeTaskId(entry)
    if (Option.isSome(taskId)) taskIds.push(taskId.value)
  }
  if (taskIds.length === 0) return []
  const reserved = reservedTaskIds(authority)
  const results: TaskArtifactsResult[] = []
  for (const taskId of taskIds) {
    if (expired()) break
    const result = reportTaskArtifacts(authority, taskId, reserved)
    if (result !== undefined) results.push(result)
  }
  return results
}
