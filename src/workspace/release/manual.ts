import type { DatabaseSync } from 'node:sqlite'
import { errorText } from '../../core/error-text.ts'
import { inDb, taskWorkspaces, validateWorkspace, type WorkspaceAuthority } from '../authority.ts'
import type { WorkspaceId, WorkspaceReleaseResult } from '../domain.ts'
import {
  acquirePathGatesAsync,
  acquireStructureGateAsync,
  releaseGates,
  type GateRelease,
  type PathGates,
} from '../runtime-coordination.ts'
import {
  forgetReservation,
  getWorkspace,
  getWorkspaceByPath,
  putOperation,
  saveOperation,
  startedRelease,
  unfinishedAllocations,
  unresolvedReleases,
  type AllocationOperationRecord,
  type ReservationRecord,
  type WorkspaceRecord,
} from '../records.ts'
import { transaction } from '../sqlite.ts'
import {
  CHECKOUT_FREED_WITHOUT_CHANGES,
  disposeWorktree,
  incompleteRemovalText,
  linkedAdminPath,
  markWorkspaceRemoved,
  observeAbsence,
  observeRemoval,
  removeEmptyRepositoryDirectory,
  reportTaskArtifacts,
  saveOperationTx,
  WORKTREE_AND_GIT_REGISTRATION_REMOVED,
  worktreeRemovedText,
  type Worktree,
} from './disposal.ts'

const closeUnfinishedReleases = (db: DatabaseSync, workspaceId: WorkspaceId): void => {
  for (const operation of unresolvedReleases(db, workspaceId))
    saveOperation(db, {
      ...operation,
      phase: 'cancelled',
      result: `${operation.result === undefined ? '' : `${operation.result} `}Superseded by dev workspace release.`,
    })
}

const headOf = (authority: WorkspaceAuthority, workspace: WorkspaceRecord): string | undefined => {
  try {
    const { head } = validateWorkspace(authority, workspace)
    return head.length > 0 ? head : undefined
  } catch {
    return undefined
  }
}

const releaseResult = (
  repo: WorkspaceId,
  workspace: WorkspaceRecord,
  outcome: Extract<WorkspaceReleaseResult, { readonly kind: 'workspace' }>['outcome'],
  reason: string
): WorkspaceReleaseResult => ({
  kind: 'workspace',
  repositoryId: repo,
  workspaceId: workspace.id,
  path: workspace.path,
  origin: workspace.origin,
  outcome,
  reason,
})

const fixCauseAndReleaseAgainText = (detail: string): string =>
  `${detail}. Fix the cause and release again.`

const removeForUser = async (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  reservation: ReservationRecord,
  workspace: WorkspaceRecord
): Promise<WorkspaceReleaseResult> => {
  let head = headOf(authority, workspace)
  if (head === undefined && observeAbsence(workspace.path) === 'absent')
    head = inDb(
      authority,
      repo,
      db =>
        unresolvedReleases(db, workspace.id).findLast(
          operation =>
            operation.reservationId === reservation.id && operation.effect === 'remove-worktree'
        )?.head
    )
  const started = startedRelease(repo, reservation, workspace, 'user', 'remove-worktree', head)
  inDb(authority, repo, db =>
    transaction(db, () => {
      closeUnfinishedReleases(db, workspace.id)
      putOperation(db, started)
    })
  )
  const detail = await disposeWorktree(authority, workspace)
  const after = observeRemoval(workspace)
  if (!after.complete) {
    const result = incompleteRemovalText(detail, after.text)
    saveOperationTx(authority, repo, { ...started, phase: 'review-required', result })
    return releaseResult(repo, workspace, 'failed', fixCauseAndReleaseAgainText(result))
  }
  removeEmptyRepositoryDirectory(authority, workspace.repositoryId)
  inDb(authority, repo, db =>
    transaction(db, () => {
      forgetReservation(db, reservation)
      markWorkspaceRemoved(db, workspace, {
        ...started,
        phase: 'confirmed',
        result: worktreeRemovedText(detail),
      })
    })
  )
  return releaseResult(repo, workspace, 'removed', WORKTREE_AND_GIT_REGISTRATION_REMOVED)
}

const releaseForUser = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  reservation: ReservationRecord,
  workspace: WorkspaceRecord
): WorkspaceReleaseResult => {
  inDb(authority, repo, db =>
    transaction(db, () => {
      closeUnfinishedReleases(db, workspace.id)
      putOperation(db, {
        ...startedRelease(
          repo,
          reservation,
          workspace,
          'user',
          'release-reservation',
          headOf(authority, workspace)
        ),
        phase: 'confirmed',
        result: CHECKOUT_FREED_WITHOUT_CHANGES,
      })
      forgetReservation(db, reservation)
    })
  )
  return releaseResult(repo, workspace, 'released', CHECKOUT_FREED_WITHOUT_CHANGES)
}

const clearUnfinishedAllocation = async (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  operation: AllocationOperationRecord
): Promise<WorkspaceReleaseResult> => {
  const result = (
    outcome: Extract<WorkspaceReleaseResult, { readonly kind: 'workspace' }>['outcome'],
    reason: string
  ): WorkspaceReleaseResult => ({
    kind: 'workspace',
    repositoryId: repo,
    workspaceId: operation.workspaceId,
    path: operation.targetPath,
    origin: 'managed',
    outcome,
    reason,
  })
  let structure: GateRelease | undefined
  let gates: PathGates | undefined
  try {
    const source = inDb(authority, repo, db => getWorkspace(db, operation.sourceWorkspaceId))
    if (source === undefined)
      return result(
        'failed',
        `The source checkout of the unfinished worktree creation is no longer recorded: ${operation.sourcePath}. Remove ${operation.targetPath} by hand.`
      )
    structure = await acquireStructureGateAsync(authority.paths, source, repo)
    const occupied = observeAbsence(operation.targetPath) !== 'absent'
    if (occupied)
      gates = await acquirePathGatesAsync(authority.paths, operation.targetPath, 'removal')
    const { current, owner } = inDb(authority, repo, db => ({
      current: unfinishedAllocations(db, operation.taskId).find(open => open.id === operation.id),
      owner: occupied ? getWorkspaceByPath(db, operation.targetPath) : undefined,
    }))
    if (current === undefined)
      return result('failed', 'The worktree creation finished meanwhile; release the task again.')
    const closed = (detail: string): AllocationOperationRecord => ({
      ...current,
      phase: 'cancelled',
      result: `${current.result === undefined ? '' : `${current.result} `}Superseded by dev workspace release: ${detail}.`,
    })
    if (owner !== undefined) {
      saveOperationTx(authority, repo, closed(`${current.targetPath} is now checkout ${owner.id}`))
      return result(
        'released',
        `The unfinished worktree creation was closed; its path is now checkout ${owner.id}, so nothing was removed.`
      )
    }
    const worktree: Worktree = {
      path: current.targetPath,
      commonPath: source.commonPath,
      gitAdminPath: linkedAdminPath(source.commonPath, current.targetPath),
      repositoryId: repo,
    }
    const detail = await disposeWorktree(authority, worktree)
    const after = observeRemoval(worktree)
    if (!after.complete)
      return result(
        'failed',
        fixCauseAndReleaseAgainText(
          `The unfinished worktree creation was not cleared (${detail}): ${after.text}`
        )
      )
    saveOperationTx(authority, repo, closed(detail))
    removeEmptyRepositoryDirectory(authority, repo)
    return result(
      'removed',
      'The unfinished worktree creation was cleared; nothing of the worktree remains.'
    )
  } catch (cause) {
    return result('failed', fixCauseAndReleaseAgainText(errorText(cause)))
  } finally {
    try {
      if (gates !== undefined) releaseGates(gates)
    } finally {
      structure?.()
    }
  }
}

const taskUnfinishedAllocations = (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId
): { readonly repo: WorkspaceId; readonly operation: AllocationOperationRecord }[] =>
  authority.inDb(db =>
    unfinishedAllocations(db, taskId).map(operation => ({
      repo: operation.repositoryId,
      operation,
    }))
  )

export const releaseTask = async (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId
): Promise<readonly WorkspaceReleaseResult[]> => {
  if (authority.existingNamespaceId() === undefined) return []
  const reserved: WorkspaceReleaseResult[] = []
  for (const { repo, reservation, workspace } of taskWorkspaces(authority, taskId)) {
    let structure: GateRelease | undefined
    try {
      if (workspace.origin === 'pre-existing') {
        reserved.push(releaseForUser(authority, repo, reservation, workspace))
        continue
      }
      structure = await acquireStructureGateAsync(authority.paths, workspace, repo)
      reserved.push(await removeForUser(authority, repo, reservation, workspace))
    } catch (cause) {
      reserved.push(
        releaseResult(repo, workspace, 'failed', fixCauseAndReleaseAgainText(errorText(cause)))
      )
    } finally {
      structure?.()
    }
  }
  const unfinished: WorkspaceReleaseResult[] = []
  for (const { repo, operation } of taskUnfinishedAllocations(authority, taskId)) {
    unfinished.push(await clearUnfinishedAllocation(authority, repo, operation))
  }
  const results = [...reserved, ...unfinished]
  const artifacts = reportTaskArtifacts(authority, taskId)
  return artifacts === undefined ? results : [...results, artifacts]
}
