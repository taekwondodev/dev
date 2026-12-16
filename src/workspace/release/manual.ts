import type { DatabaseSync } from 'node:sqlite'
import { errorText } from '../../core/error-text.ts'
import { inDb, taskWorkspaces, validateWorkspace, type WorkspaceAuthority } from '../authority.ts'
import { WorkspaceError, type WorkspaceId, type WorkspaceReleaseResult } from '../domain.ts'
import {
  acquirePathGates,
  acquireStructureGate,
  conversationIdentity,
  conversationPresent,
  incarnationHeld,
  releaseGates,
  type GateRelease,
  type PathGates,
} from '../gates.ts'
import { checkoutMissing } from '../inspect.ts'
import { hash } from '../platform.ts'
import {
  deleteUses,
  forgetReservation,
  getBindingRows,
  getReservation,
  getUseRows,
  getWorkspace,
  getWorkspaceByPath,
  isActiveUse,
  openOperations,
  putOperation,
  saveOperation,
  saveWorkspace,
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

const removeForUser = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  reservation: ReservationRecord,
  workspace: WorkspaceRecord
): WorkspaceReleaseResult => {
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
  const detail = disposeWorktree(authority, workspace)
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

const clearUnfinishedAllocation = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  operation: AllocationOperationRecord
): WorkspaceReleaseResult => {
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
    structure = acquireStructureGate(authority.paths, source, repo)
    const occupied = observeAbsence(operation.targetPath) !== 'absent'
    if (occupied) gates = acquirePathGates(authority.paths, operation.targetPath, 'removal')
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
    const detail = disposeWorktree(authority, worktree)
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
): { readonly repo: WorkspaceId; readonly operation: AllocationOperationRecord }[] => {
  const indexed = authority.repositoriesForTask(taskId)
  const repositories =
    indexed.length > 0 ? indexed : authority.listRepositories().map(repository => repository.id)
  return repositories.flatMap(repo =>
    inDb(authority, repo, db =>
      unfinishedAllocations(db, taskId).map(operation => ({ repo, operation }))
    )
  )
}

export const releaseTask = (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId
): readonly WorkspaceReleaseResult[] => {
  if (authority.existingNamespaceId() === undefined) return []
  const reserved = taskWorkspaces(authority, taskId).map(({ repo, reservation, workspace }) => {
    let structure: GateRelease | undefined
    try {
      if (workspace.origin === 'pre-existing')
        return releaseForUser(authority, repo, reservation, workspace)
      structure = acquireStructureGate(authority.paths, workspace, repo)
      return removeForUser(authority, repo, reservation, workspace)
    } catch (cause) {
      return releaseResult(repo, workspace, 'failed', fixCauseAndReleaseAgainText(errorText(cause)))
    } finally {
      structure?.()
    }
  })
  const results = [
    ...reserved,
    ...taskUnfinishedAllocations(authority, taskId).map(({ repo, operation }) =>
      clearUnfinishedAllocation(authority, repo, operation)
    ),
  ]
  const artifacts = reportTaskArtifacts(authority, taskId)
  return artifacts === undefined ? results : [...results, artifacts]
}

const clearEndedUses = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  workspaceId: WorkspaceId
): WorkspaceReleaseResult =>
  inDb(authority, repo, db =>
    transaction(db, () => {
      const workspace = getWorkspace(db, workspaceId)
      if (workspace?.origin !== 'pre-existing')
        throw new WorkspaceError({
          outcome: 'invalid',
          message: `${workspaceId} is not a pre-existing checkout of repository ${repo}.`,
        })
      const reservation = getReservation(db, workspace.id)
      if (reservation !== undefined)
        return releaseResult(
          repo,
          workspace,
          'failed',
          `This checkout is kept for a task. Run dev workspace release ${reservation.taskId} instead.`
        )
      const uses = getUseRows(db, workspace.id)
      const live = uses.filter(
        use => isActiveUse(use) && incarnationHeld(authority.paths, use.incarnation)
      )
      const kept = new Set(live.flatMap(use => [use.id, use.withinUseId ?? use.id]))
      const ended = uses.filter(use => !kept.has(use.id))
      deleteUses(
        db,
        ended.map(use => use.id)
      )
      const deleted = `${ended.length} use record(s) of ended dev sessions were deleted${
        kept.size === 0 ? '' : `; ${kept.size} use(s) of running dev sessions stay`
      }`
      if (!checkoutMissing(workspace))
        return releaseResult(
          repo,
          workspace,
          'released',
          `${deleted}; files and commits are unchanged.`
        )
      if (
        kept.size > 0 ||
        openOperations(db, workspace.id).length > 0 ||
        getBindingRows(db, workspace.id).some(
          binding =>
            binding.superseded !== true &&
            conversationPresent(authority.paths, conversationIdentity(binding.conversation))
        )
      )
        return releaseResult(
          repo,
          workspace,
          'released',
          `${deleted}; the checkout directory no longer exists, but a running dev session or pending operation still refers to it, so dev keeps it registered.`
        )
      saveWorkspace(db, {
        ...workspace,
        status: 'removed',
        pathKey: hash(workspace.id),
        revision: workspace.revision + 1,
      })
      return releaseResult(
        repo,
        workspace,
        'released',
        `${deleted}; the checkout directory no longer exists, so dev forgot it.`
      )
    })
  )

export const releasePreExisting = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  workspaceIds: readonly WorkspaceId[]
): readonly WorkspaceReleaseResult[] =>
  authority.existingNamespaceId() === undefined
    ? []
    : workspaceIds.map(workspaceId => clearEndedUses(authority, repo, workspaceId))
