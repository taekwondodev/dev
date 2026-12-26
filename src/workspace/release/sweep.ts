import type { DatabaseSync } from 'node:sqlite'
import { errorText } from '../../core/error-text.ts'
import { holdExistingInstallationForRemoval } from '../../core/lock-file.ts'
import { inDb, type WorkspaceAuthority } from '../authority.ts'
import { RETAINED, roleOf } from '../completion.ts'
import {
  requireReview,
  WorkspaceError,
  WorkspaceId,
  type SweepMoment,
  type SweepOutcome,
  type SweepReceipt,
  type SweepRow,
} from '../domain.ts'
import { createGitObservationCache } from '../evidence/inventory.ts'
import { removeWorktreeAsync } from '../git.ts'
import { checkoutMissing } from '../inspect.ts'
import { releaseOnceStopped } from '../labels.ts'
import { isWithin } from '../paths.ts'
import { hash, now } from '../platform.ts'
import {
  deleteReservation,
  deleteUses,
  getAllWorkspaces,
  getBindingRows,
  getReservation,
  getUseRows,
  isActiveUse,
  openOperations,
  putOperation,
  saveWorkspace,
  startedRelease,
  unfinishedAllocations,
  type ReleaseOperationRecord,
  type ReservationRecord,
} from '../records.ts'
import {
  acquirePathGatesAsync,
  acquireStructureGateAsync,
  conversationIdentity,
  conversationPresent,
  incarnationHeld,
  releaseGates,
  type GateRelease,
  type PathGates,
} from '../runtime-coordination.ts'
import { rows, textField, transaction } from '../sqlite.ts'
import {
  assessTaskAtClose,
  assessWorkspaceAsync,
  type Assessed,
  type AssessmentContext,
} from './assessment.ts'
import {
  CHECKOUT_FREED_WITHOUT_CHANGES,
  gitWorktreeRemovalText,
  incompleteRemovalText,
  markWorkspaceRemoved,
  observeRemoval,
  removeEmptyRepositoryDirectory,
  removeOrphanArtifacts,
  reportTaskArtifacts,
  saveOperationTx,
  WORKTREE_AND_GIT_REGISTRATION_REMOVED,
  worktreeRemovedText,
} from './disposal.ts'

export interface SweepInput {
  readonly repositoryId: WorkspaceId
  readonly moment: SweepMoment
  readonly deadline: number
  readonly occupiedPaths: readonly string[]
}

interface SweepAttempt {
  readonly outcome: SweepOutcome
  readonly reason: string
  readonly operationId?: WorkspaceId
}

interface SweepState {
  readonly authority: WorkspaceAuthority
  readonly input: SweepInput
  readonly context: AssessmentContext
  readonly taskIds: readonly WorkspaceId[]
  readonly hasExistingAuthority: boolean
  readonly budgetSeconds: number
  readonly rows: SweepRow[]
}

const SWEEP_BUDGET_MS: Record<SweepMoment, number> = {
  quit: 40_000,
}

export const sweepDeadline = (moment: SweepMoment, requestedAt: number): number =>
  requestedAt + SWEEP_BUDGET_MS[moment]

const requireCurrentReservation = (
  db: DatabaseSync,
  reservation: ReservationRecord,
  moment: string
): ReservationRecord => {
  const current = getReservation(db, reservation.workspaceId)
  if (
    current === undefined ||
    current.id !== reservation.id ||
    current.revision !== reservation.revision
  )
    requireReview(`The task keeping this checkout changed ${moment}`)
  return current
}

const removeFinishedWorktree = async (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  assessed: Assessed,
  moment: SweepMoment
): Promise<SweepAttempt> => {
  const { reservation, workspace } = assessed
  const started = startedRelease(
    repo,
    reservation,
    workspace,
    moment,
    'remove-worktree',
    assessed.head
  )
  inDb(authority, repo, db =>
    transaction(db, () => {
      requireCurrentReservation(db, reservation, 'before dev recorded removal')
      putOperation(db, started)
    })
  )
  const git = await removeWorktreeAsync(workspace.commonPath, workspace.path)
  const detail = gitWorktreeRemovalText(git)
  const after = observeRemoval(workspace)
  const unfinished = (result: string): SweepAttempt => {
    try {
      saveOperationTx(authority, repo, { ...started, phase: 'review-required', result })
    } catch {}
    return {
      outcome: 'review-required',
      reason: `${result}. Do not retry it. ${releaseOnceStopped(reservation.taskId)} That retries the removal; check its result.`,
      operationId: started.id,
    }
  }
  if (!after.complete) return unfinished(incompleteRemovalText(detail, after.text))
  const confirmed: ReleaseOperationRecord = {
    ...started,
    phase: 'confirmed',
    result: worktreeRemovedText(detail),
  }
  try {
    inDb(authority, repo, db =>
      transaction(db, () => {
        const current = requireCurrentReservation(db, reservation, 'after worktree removal')
        markWorkspaceRemoved(db, workspace, confirmed)
        deleteReservation(db, current)
      })
    )
  } catch (cause) {
    return unfinished(
      `Worktree was removed (${detail}), but saving the result failed: ${errorText(cause)}`
    )
  }
  removeEmptyRepositoryDirectory(authority, repo)
  return {
    outcome: 'removed',
    reason: WORKTREE_AND_GIT_REGISTRATION_REMOVED,
    operationId: started.id,
  }
}

const releaseFinishedReservation = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  assessed: Assessed,
  moment: SweepMoment
): SweepAttempt => {
  const { reservation, workspace } = assessed
  const operation: ReleaseOperationRecord = {
    ...startedRelease(repo, reservation, workspace, moment, 'release-reservation', assessed.head),
    phase: 'confirmed',
    result: CHECKOUT_FREED_WITHOUT_CHANGES,
  }
  inDb(authority, repo, db =>
    transaction(db, () => {
      const current = requireCurrentReservation(db, reservation, 'before its release was recorded')
      putOperation(db, operation)
      deleteReservation(db, current)
    })
  )
  return {
    outcome: 'released',
    reason: CHECKOUT_FREED_WITHOUT_CHANGES,
    operationId: operation.id,
  }
}

const attemptUnderGates = async (
  authority: WorkspaceAuthority,
  input: SweepInput,
  repo: WorkspaceId,
  workspaceId: WorkspaceId,
  context: AssessmentContext
): Promise<SweepAttempt> => {
  const uncachedContext: AssessmentContext = {
    moment: context.moment,
    forSweep: true,
    ...(context.own === undefined ? {} : { own: context.own }),
    ...(context.gitCache === undefined ? {} : { gitCache: context.gitCache }),
  }
  const fresh = await assessWorkspaceAsync(authority, repo, workspaceId, uncachedContext)
  if (fresh === undefined)
    return {
      outcome: 'retained',
      reason: 'No task holds this checkout; nothing changed.',
    }
  const { completion } = fresh.assessment
  if (completion.kind !== 'finished')
    return {
      outcome: 'retained',
      reason: `It is no longer finished (${completion.reason}); nothing changed.`,
    }
  if (fresh.blockers.length > 0)
    return {
      outcome: 'retained',
      reason: `${fresh.blockers.join(' ')} Nothing changed.`,
    }
  if (fresh.workspace.origin === 'pre-existing')
    return releaseFinishedReservation(authority, repo, fresh, input.moment)
  const inside = input.occupiedPaths.filter(path => isWithin(fresh.workspace.path, path))
  if (inside.length > 0)
    return {
      outcome: 'retained',
      reason: `A shell or launcher working directory, or the conversation being closed, is still inside this worktree (${inside.join(', ')}); nothing changed.`,
    }
  let releaseInstallation: GateRelease
  try {
    releaseInstallation = holdExistingInstallationForRemoval(fresh.workspace.path)
  } catch (cause) {
    return {
      outcome: 'retained',
      reason: `Dev could not confirm the installation was idle (${errorText(cause)}). Nothing changed.`,
    }
  }
  try {
    return await removeFinishedWorktree(authority, repo, fresh, input.moment)
  } finally {
    releaseInstallation()
  }
}

const attemptFinished = async (
  authority: WorkspaceAuthority,
  input: SweepInput,
  assessed: Assessed,
  context: AssessmentContext
): Promise<SweepAttempt> => {
  const { workspace } = assessed
  const repo = assessed.assessment.repositoryId
  let structure: GateRelease | undefined
  let gates: PathGates | undefined
  try {
    if (workspace.origin === 'managed')
      structure = await acquireStructureGateAsync(authority.paths, workspace, repo)
    gates = await acquirePathGatesAsync(authority.paths, workspace.path, 'removal')
  } catch (cause) {
    structure?.()
    if (cause instanceof WorkspaceError && cause.outcome === 'blocked')
      return {
        outcome: 'retained',
        reason: `Another dev session can still use this checkout or repository (${cause.message}). Nothing changed.`,
      }
    throw cause
  }
  try {
    return await attemptUnderGates(authority, input, repo, workspace.id, context)
  } finally {
    try {
      releaseGates(gates)
    } finally {
      structure?.()
    }
  }
}

const createSweepState = (authority: WorkspaceAuthority, input: SweepInput): SweepState => {
  const hasExistingAuthority = authority.existingNamespaceId() !== undefined
  const taskIds = hasExistingAuthority
    ? inDb(authority, input.repositoryId, db =>
        rows(
          db,
          'SELECT DISTINCT task_id FROM reservations WHERE repository_id=? ORDER BY task_id',
          input.repositoryId
        ).map(row => WorkspaceId.make(textField(row, 'task_id')))
      )
    : []
  return {
    authority,
    input,
    context: {
      moment: input.moment,
      forSweep: true,
      validatedWorkspaces: new Map(),
      conversationPresence: new Map(),
      gitCache: createGitObservationCache(),
    },
    taskIds,
    hasExistingAuthority,
    budgetSeconds: SWEEP_BUDGET_MS[input.moment] / 1000,
    rows: [],
  }
}

const deferRemainingTasks = (sweep: SweepState, index: number, started: boolean): void => {
  sweep.rows.push(
    ...sweep.taskIds.slice(index).map((taskId, offset) => ({
      kind: 'task-deferred' as const,
      taskId,
      reason:
        started && offset === 0
          ? `Cleanup reached its ${sweep.budgetSeconds}-second limit. Dev will check the remaining checkouts next time.`
          : `Cleanup reached its ${sweep.budgetSeconds}-second limit before this task. Dev will check it next time.`,
    }))
  )
}

const settleSweepTask = async (
  sweep: SweepState,
  index: number,
  taskId: WorkspaceId,
  assessed: readonly Assessed[]
): Promise<boolean> => {
  const { authority, input, context } = sweep
  for (const entry of assessed.toSorted((left, right) =>
    left.workspace.id.localeCompare(right.workspace.id)
  )) {
    const { assessment } = entry
    const row = {
      kind: 'workspace' as const,
      taskId,
      workspaceId: assessment.workspaceId,
      path: assessment.path,
      origin: assessment.origin,
      verdict: assessment.completion,
    }
    if (assessment.completion.kind === 'retained') {
      sweep.rows.push({
        ...row,
        outcome: RETAINED[assessment.completion.retained].sweep,
        reason: assessment.completion.reason,
      })
      continue
    }
    if (entry.blockers.length > 0) {
      sweep.rows.push({
        ...row,
        outcome: 'retained',
        reason: entry.blockers.join(' '),
      })
      continue
    }
    if (now() >= input.deadline) {
      deferRemainingTasks(sweep, index, true)
      return true
    }
    try {
      const result = await attemptFinished(authority, input, entry, context)
      sweep.rows.push({
        ...row,
        outcome: result.outcome,
        reason: result.reason,
        ...(result.operationId === undefined ? {} : { operationId: result.operationId }),
      })
      if (result.outcome === 'released' || result.outcome === 'removed') {
        const artifacts = reportTaskArtifacts(authority, taskId)
        if (artifacts !== undefined) sweep.rows.push(artifacts)
      }
    } catch (cause) {
      sweep.rows.push({
        ...row,
        outcome:
          cause instanceof WorkspaceError && cause.outcome === 'invalid'
            ? 'retained'
            : 'review-required',
        reason: `Dev refused the operation or cannot confirm its result: ${errorText(cause)}`,
      })
    }
  }
  return false
}

const recordUnfinishedAllocations = (sweep: SweepState): void => {
  if (!sweep.hasExistingAuthority) return
  const reason = 'Worktree creation did not finish. Releasing the task removes what Git created.'
  sweep.rows.push(
    ...inDb(sweep.authority, sweep.input.repositoryId, db =>
      unfinishedAllocations(db, undefined, sweep.input.repositoryId)
    ).map(operation => ({
      kind: 'workspace' as const,
      taskId: operation.taskId,
      workspaceId: operation.workspaceId,
      path: operation.targetPath,
      origin: 'managed' as const,
      verdict: {
        kind: 'retained' as const,
        role: roleOf({ origin: 'managed', branch: undefined, allocation: operation.reason }),
        retained: 'transition-unresolved' as const,
        reason,
      },
      outcome: RETAINED['transition-unresolved'].sweep,
      reason,
      operationId: operation.id,
    }))
  )
}

const removeUnreportedOrphanArtifacts = (sweep: SweepState): void => {
  const reported = new Set(
    sweep.rows.flatMap(row => (row.kind === 'task-artifacts' ? [row.taskId] : []))
  )
  sweep.rows.push(
    ...removeOrphanArtifacts(sweep.authority, () => now() >= sweep.input.deadline).filter(
      row => !reported.has(row.taskId)
    )
  )
}

const cleanUnreservedPreExisting = (sweep: SweepState): void => {
  if (!sweep.hasExistingAuthority || now() >= sweep.input.deadline) return
  inDb(sweep.authority, sweep.input.repositoryId, db => {
    const candidates: WorkspaceId[] = []
    for (const workspace of getAllWorkspaces(db, sweep.input.repositoryId)) {
      if (workspace.origin !== 'pre-existing' || workspace.status !== 'ready') continue
      if (getReservation(db, workspace.id) !== undefined) continue
      const uses = getUseRows(db, workspace.id)
      const live = uses.filter(
        use => isActiveUse(use) && incarnationHeld(sweep.authority.paths, use.incarnation)
      )
      const kept = new Set(live.flatMap(use => [use.id, use.withinUseId ?? use.id]))
      const hasEnded = uses.some(use => !kept.has(use.id))
      const missingCheckout =
        kept.size === 0 &&
        checkoutMissing(workspace) &&
        openOperations(db, workspace.id).length === 0 &&
        !getBindingRows(db, workspace.id).some(
          binding =>
            binding.superseded !== true &&
            conversationPresent(sweep.authority.paths, conversationIdentity(binding.conversation))
        )
      if (hasEnded || missingCheckout) candidates.push(workspace.id)
    }
    if (candidates.length === 0) return
    const candidateSet = new Set(candidates)
    transaction(db, () => {
      for (const workspace of getAllWorkspaces(db, sweep.input.repositoryId)) {
        if (!candidateSet.has(workspace.id)) continue
        if (workspace.origin !== 'pre-existing' || workspace.status !== 'ready') continue
        if (getReservation(db, workspace.id) !== undefined) continue
        const uses = getUseRows(db, workspace.id)
        const live = uses.filter(
          use => isActiveUse(use) && incarnationHeld(sweep.authority.paths, use.incarnation)
        )
        const kept = new Set(live.flatMap(use => [use.id, use.withinUseId ?? use.id]))
        const ended = uses.filter(use => !kept.has(use.id))
        if (ended.length > 0)
          deleteUses(
            db,
            ended.map(use => use.id)
          )
        if (!checkoutMissing(workspace)) continue
        if (
          kept.size > 0 ||
          openOperations(db, workspace.id).length > 0 ||
          getBindingRows(db, workspace.id).some(
            binding =>
              binding.superseded !== true &&
              conversationPresent(sweep.authority.paths, conversationIdentity(binding.conversation))
          )
        )
          continue
        saveWorkspace(db, {
          ...workspace,
          status: 'removed',
          pathKey: hash(workspace.id),
          revision: workspace.revision + 1,
        })
      }
    })
  })
}

export const sweepRepositoryAtClose = async (
  authority: WorkspaceAuthority,
  input: SweepInput & { readonly moment: 'quit' }
): Promise<SweepReceipt> => {
  const sweep = createSweepState(authority, input)
  try {
    for (const [index, taskId] of sweep.taskIds.entries()) {
      if (now() >= input.deadline) {
        deferRemainingTasks(sweep, index, false)
        break
      }
      let assessed: readonly Assessed[]
      try {
        assessed = await assessTaskAtClose(authority, taskId, sweep.context)
      } catch (cause) {
        sweep.rows.push({
          kind: 'task-failure',
          taskId,
          reason: `Could not check the task. Nothing changed: ${errorText(cause)}`,
        })
        continue
      }
      if (await settleSweepTask(sweep, index, taskId, assessed)) break
    }
    recordUnfinishedAllocations(sweep)
    removeUnreportedOrphanArtifacts(sweep)
    cleanUnreservedPreExisting(sweep)
  } catch (cause) {
    sweep.rows.push({
      kind: 'sweep-failure',
      reason: `Automatic cleanup stopped early. Dev tried only the listed operations: ${errorText(cause)}`,
    })
  }
  return { moment: input.moment, rows: sweep.rows }
}
