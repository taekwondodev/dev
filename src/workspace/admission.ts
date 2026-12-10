import { realpathSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import {
  allocateDelegatedWorkspace,
  isolateContendedWriter,
  isolateLeadWorkspace,
  type AllocationSweep,
} from './allocation.ts'
import {
  toGrant,
  inDb,
  registerWorkspace,
  validateWorkspace,
  validateWorkspaceIdentity,
  type WorkspaceAuthority,
} from './authority.ts'
import {
  isScoped,
  retryDeferredGateReleases,
  settleWorkspaceGates,
  type AttachmentHandle,
  type ConversationState,
  type CurrentSource,
  type GrantLease,
  type LeaseKind,
  type WorkspaceSource,
} from './conversation.ts'
import {
  blocked,
  invalid,
  isResumable,
  requireReview,
  WorkspaceError,
  sameExecution,
  sameGrant,
  type IsolateResult,
  type IsolateTarget,
  type PausedAuthorization,
  type PausedTask,
  type PausedTaskDecision,
  type WorkspaceAuthorization,
  type WorkspaceExecution,
  type WorkspaceExecutionFact,
  type WorkspaceExecutionReport,
  type WorkspaceGrant,
  type WorkspaceId,
  type ScopedOperation,
  type ScopedContinuation,
  type WorkspaceOperation,
  type WriteOperation,
  type WriterAdmission,
} from './domain.ts'
import { acquirePathGates, releaseGates, type PathGates } from './gates.ts'
import {
  canonicalGitWorkspace,
  changedFileCount,
  checkoutHead,
  hasNoCommits,
  type GitWorkspace,
} from './git.ts'
import { lastUsedAt, workspaceStanding } from './inspect.ts'
import {
  assertDestinationUnchanged,
  assertNonAdministrativePath,
  classifyWriteDestination,
  isWithin,
} from './paths.ts'
import {
  getTask,
  putTask,
  getWorkspace,
  getReservation,
  putReservation,
  updateReservation,
  deleteReservation,
  putOperation,
  startedRelease,
  getBinding,
  putBinding,
  getUse,
  getUseRows,
  putUse,
  saveUse,
  getActiveUseRows,
  hasForeignActiveWriter,
  openOperations,
  rememberConfigStamp,
  assertWithinLiveInDb,
  type GitWorkspaceIdentity,
  type WorkspaceRecord,
  type BindingRecord,
  type ReservationRecord,
  type UseRecord,
} from './records.ts'
import { transaction } from './sqlite.ts'
import { newId, now } from './platform.ts'
import { errorText } from '../core/error-text.ts'
import { checkoutUseStage, releaseOnceStopped, missingCheckoutText } from './labels.ts'

const claimGrant = (attachment: AttachmentHandle, grant: WorkspaceGrant): void => {
  const owners = attachment.state.leaseAttachments.get(grant.useId) ?? new Set<WorkspaceId>()
  owners.add(attachment.token)
  attachment.state.leaseAttachments.set(grant.useId, owners)
}

interface CurrentSourceIdentity {
  readonly repo: WorkspaceId
  readonly binding: BindingRecord
  readonly workspace: WorkspaceRecord
  readonly git: GitWorkspaceIdentity
}

export const currentSourceIdentity = (
  authority: WorkspaceAuthority,
  state: ConversationState
): CurrentSourceIdentity => {
  const binding =
    state.pending !== undefined && state.pending.phase === 'confirmed'
      ? state.pending.targetBinding
      : state.binding
  const workspace = inDb(authority, state.repositoryId, db => getWorkspace(db, binding.workspaceId))
  if (workspace === undefined) requireReview(missingCheckoutText(binding.workspaceId))
  return {
    repo: state.repositoryId,
    binding,
    workspace,
    git: validateWorkspaceIdentity(authority, workspace),
  }
}

export const currentSource = (
  authority: WorkspaceAuthority,
  state: ConversationState
): CurrentSource => {
  const binding =
    state.pending !== undefined && state.pending.phase === 'confirmed'
      ? state.pending.targetBinding
      : state.binding
  const workspace = inDb(authority, state.repositoryId, db => getWorkspace(db, binding.workspaceId))
  if (workspace === undefined) requireReview(missingCheckoutText(binding.workspaceId))
  return {
    repo: state.repositoryId,
    binding,
    workspace,
    git: validateWorkspace(authority, workspace),
  }
}

const checkWithinGrantInDb = (
  db: DatabaseSync,
  lease: GrantLease,
  grant: WorkspaceGrant
): { readonly workspace: WorkspaceRecord; readonly use: UseRecord } => {
  const scoped = isScoped(lease) ? lease : undefined
  const fenced = fencedUse(db, grant, 'Dev lost the record of this checkout permission')
  if (
    !matchesGrant(fenced.use, grant) ||
    fenced.use.effect !== scoped?.kind ||
    fenced.use.withinUseId !== scoped?.withinUseId
  )
    requireReview('Permission no longer matches checkout use')
  if (!holdsCurrentAcquisition(db, grant))
    requireReview('This run no longer has permission to write')
  if (fenced.use.effect !== undefined || fenced.use.execution !== undefined)
    invalid('This operation needs checkout access')
  if (fenced.use.access !== grant.access || fenced.use.stage === 'quiescent')
    requireReview('Permission for this operation ended')
  if (fenced.use.stage !== 'authorized') blocked(`Dev cannot confirm permission for this operation`)
  return fenced
}

const foreignWriters =
  (state: ConversationState, workspaceId: WorkspaceId) =>
  (db: DatabaseSync): boolean =>
    hasForeignActiveWriter(db, workspaceId, state.leases)

interface Takeover {
  readonly from: ReservationRecord
  readonly foreignWriters: (db: DatabaseSync) => boolean
}

const refuseWithoutCommits = (path: string, holder: WorkspaceId | undefined): never =>
  blocked(
    `Checkout ${path} has no commits to create a worktree from. Another session is writing here or dev cannot confirm it stopped. The call did not run; retry once that session's work is confirmed stopped. ${releaseOnceStopped(holder)}`
  )

const assertNoCommitArrived = (authority: WorkspaceAuthority, workspace: WorkspaceRecord): void => {
  if (!hasNoCommits(validateWorkspace(authority, workspace)))
    blocked(`Checkout ${workspace.path} got its first commit during the write check. Retry.`)
}

const assertStillPaused = (
  db: DatabaseSync,
  state: ConversationState,
  workspace: WorkspaceRecord,
  holder: ReservationRecord
): void => {
  const recorded = getReservation(db, workspace.id)
  if (
    recorded === undefined ||
    recorded.id !== holder.id ||
    recorded.revision !== holder.revision ||
    getActiveUseRows(db, workspace.id).some(use => !state.leases.has(use.id)) ||
    openOperations(db, workspace.id).some(operation => operation.phase !== 'intent')
  )
    blocked(`The paused task of ${workspace.path} changed during the write check. Retry.`)
}

const reserveForTask = (
  db: DatabaseSync,
  source: WorkspaceSource,
  claim: {
    readonly taskId: WorkspaceId
    readonly reservationId: WorkspaceId
    readonly acquisitionId: WorkspaceId
  },
  takeover: Takeover | undefined,
  refusal: string
): void => {
  const recorded = getReservation(db, source.workspace.id)
  if (recorded !== undefined && recorded.taskId === claim.taskId) {
    if (recorded.id !== claim.reservationId) requireReview('The checkout kept for the task changed')
    updateReservation(db, {
      ...recorded,
      acquisitionId: claim.acquisitionId,
      revision: recorded.revision + 1,
    })
    return
  }
  if (recorded !== undefined) {
    if (takeover === undefined || recorded.id !== takeover.from.id || takeover.foreignWriters(db))
      blocked(refusal)
    putOperation(db, {
      ...startedRelease(
        source.repo,
        recorded,
        source.workspace,
        'admission',
        'release-reservation',
        undefined
      ),
      phase: 'confirmed',
      result: `Checkout now kept for task ${claim.taskId}; files unchanged.`,
    })
    deleteReservation(db, recorded)
  }
  putReservation(db, {
    id: claim.reservationId,
    taskId: claim.taskId,
    workspaceId: source.workspace.id,
    acquisitionId: claim.acquisitionId,
    revision: 0,
    createdAt: now(),
  })
}

export interface AdmittedOperation<Authorization = WorkspaceAuthorization> {
  readonly authorization: Authorization
  readonly observed?: GitWorkspaceIdentity
}

type HeldCheckoutDecision<Reply> =
  | { readonly kind: 'isolate' }
  | { readonly kind: 'join' }
  | { readonly kind: 'reply'; readonly reply: Reply }
type OnHeldCheckout<Reply> = (
  source: CurrentSource,
  holder: ReservationRecord
) => HeldCheckoutDecision<Reply>

const isolateFromHolder: OnHeldCheckout<never> = () => ({ kind: 'isolate' })

const authorizeHeld = <Reply extends PausedAuthorization>(
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  operation: WorkspaceOperation,
  sweep: AllocationSweep,
  onHeld: OnHeldCheckout<Reply>
): AdmittedOperation<WorkspaceAuthorization | Reply> => {
  const admitted = admit(authority, attachment, operation, sweep, onHeld)
  const { authorization } = admitted
  if (authorization.kind !== 'ready') return { authorization }
  claimGrant(attachment, authorization.grant)
  return admitted.source?.workspace.id === authorization.grant.workspaceId
    ? { authorization, observed: admitted.source.git }
    : { authorization }
}

export const authorizeOperation = (
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  operation: WorkspaceOperation,
  sweep: AllocationSweep
): AdmittedOperation => authorizeHeld(authority, attachment, operation, sweep, isolateFromHolder)

const resumableHolderUses = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  source: CurrentSource
): readonly UseRecord[] | undefined =>
  inDb(authority, source.repo, db => {
    const others = getUseRows(db, source.workspace.id).filter(use => !state.leases.has(use.id))
    const { outcome } = workspaceStanding(authority, db, source.workspace, true, others)
    return isResumable(true, outcome) ? others : undefined
  })

const changedFilesIn = (checkout: string): number | undefined => {
  try {
    return changedFileCount(checkout)
  } catch {
    return undefined
  }
}

const checkoutHeadSafe = (checkoutPath: string, gitAdminPath: string) => {
  try {
    return checkoutHead(checkoutPath, gitAdminPath)
  } catch {
    return undefined
  }
}

const describePausedTask = (
  source: CurrentSource,
  holder: ReservationRecord,
  uses: readonly UseRecord[]
): PausedTask => {
  const head = checkoutHeadSafe(source.workspace.path, source.workspace.gitAdminPath)
  const changedFiles = changedFilesIn(source.workspace.path)
  const usedAt = lastUsedAt(holder, uses)
  return {
    taskId: holder.taskId,
    reservationId: holder.id,
    reservationRevision: holder.revision,
    workspaceId: source.workspace.id,
    path: source.workspace.path,
    ...(head === undefined ? {} : { head }),
    ...(changedFiles === undefined ? {} : { changedFiles }),
    ...(usedAt === undefined ? {} : { lastUsedAt: usedAt }),
  }
}

const joins = (decision: PausedTaskDecision, holder: ReservationRecord): boolean =>
  decision.kind === 'join' &&
  decision.taskId === holder.taskId &&
  decision.reservationId === holder.id &&
  decision.reservationRevision === holder.revision

export const authorizeWriter = (
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  operation: WriteOperation,
  decision: PausedTaskDecision,
  sweep: AllocationSweep
): AdmittedOperation<WriterAdmission> =>
  authorizeHeld(authority, attachment, operation, sweep, (source, holder) => {
    const uses = resumableHolderUses(authority, attachment.state, source)
    if (uses === undefined) return { kind: 'isolate' }
    if (joins(decision, holder)) return { kind: 'join' }
    return {
      kind: 'reply',
      reply: { kind: 'paused', task: describePausedTask(source, holder, uses) },
    }
  })

export const isolateWorkspace = (
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  target: IsolateTarget | undefined,
  sweep: AllocationSweep
): IsolateResult => {
  assertAdmitting(authority, attachment)
  const identity = currentSourceIdentity(authority, attachment.state)
  const needsHead =
    identity.workspace.origin !== 'managed' &&
    target?.branch === undefined &&
    target?.from === undefined
  const git: GitWorkspace = needsHead
    ? validateWorkspace(authority, identity.workspace)
    : { ...identity.git, head: '' }
  return isolateLeadWorkspace(
    authority,
    attachment.state,
    { ...identity, git },
    identity.binding.taskId ?? newId(),
    target,
    sweep
  )
}

export const authorizeScopedWithin = (
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  within: WorkspaceGrant,
  continuation: ScopedContinuation,
  observed: GitWorkspaceIdentity | undefined
): WorkspaceGrant => {
  assertAdmitting(authority, attachment)
  const { grant } = authorizeScoped(authority, attachment, { ...continuation, within }, observed)
  claimGrant(attachment, grant)
  return grant
}

const assertAdmitting = (authority: WorkspaceAuthority, attachment: AttachmentHandle): void => {
  attachment.assertOpen()
  const { state } = attachment
  if (state.review !== undefined) requireReview(state.review)
  if (state.closing) blocked('This conversation is closing its checkout access')
  if (state.parked) blocked('This conversation is switching checkouts')
  retryDeferredGateReleases(authority, state)
}

type OrdinaryOperation = Exclude<
  WorkspaceOperation,
  { readonly kind: 'native-file-write' | 'orb-return' | 'opaque' | 'leaf-read' }
>

const resolveOperationCwd = (
  operationCwd: string | undefined,
  bindingCwd: string,
  workspacePath: string
): string => {
  if (operationCwd === undefined) return bindingCwd
  const rawCwd = resolve(operationCwd)
  if (rawCwd === workspacePath) return workspacePath
  return realpathSync.native(rawCwd)
}

const admit = <Reply>(
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  operation: WorkspaceOperation,
  sweep: AllocationSweep,
  onHeld: OnHeldCheckout<Reply>
): {
  readonly authorization: WorkspaceAuthorization | Reply
  readonly source?: CurrentSourceIdentity
} => {
  assertAdmitting(authority, attachment)
  if (
    operation.kind === 'native-file-write' ||
    operation.kind === 'orb-return' ||
    operation.kind === 'opaque'
  )
    return { authorization: authorizeScoped(authority, attachment, operation, undefined) }
  if (operation.kind === 'leaf-read')
    return {
      authorization: authorizeLeafRead(
        authority,
        attachment,
        operation.coordinator,
        operation.execution
      ),
    }
  if (operation.kind === 'delegated-write' && operation.coordinator !== undefined)
    assertLocalCoordinator(attachment, operation.coordinator)
  if (
    operation.kind === 'read' ||
    (operation.kind === 'write' && attachment.state.writeGrant !== undefined)
  ) {
    const fast = currentSourceIdentity(authority, attachment.state)
    const cwd = resolveOperationCwd(operation.cwd, fast.binding.cwd, fast.workspace.path)
    if (operation.kind === 'read' && isWithin(fast.workspace.path, cwd)) {
      const ready = authorizeRead(
        authority,
        attachment.state,
        fast,
        fast.binding.taskId,
        fast.binding.revision,
        cwd
      )
      return {
        authorization:
          operation.execution === undefined
            ? ready
            : attributeReader(authority, attachment.state, ready.grant, operation.execution),
        source: fast,
      }
    }
    const existing = attachment.state.writeGrant
    if (
      operation.kind === 'write' &&
      isWithin(fast.workspace.path, cwd) &&
      existing !== undefined &&
      existing.workspaceId === fast.workspace.id &&
      existing.taskId === fast.binding.taskId
    ) {
      const lease = validateGrant(authority, attachment.state, existing, fast.git)
      const grant = lease.grant.cwd === cwd ? lease.grant : { ...lease.grant, cwd }
      return {
        authorization:
          operation.execution === undefined
            ? { kind: 'ready', grant }
            : executionUse(authority, attachment.state, lease, operation.execution),
        source: fast,
      }
    }
  }
  const source = currentSource(authority, attachment.state)
  return {
    authorization: admitFrom(authority, attachment, operation, source, sweep, onHeld),
    source,
  }
}

const admitFrom = <Reply>(
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  operation: OrdinaryOperation,
  source: CurrentSource,
  sweep: AllocationSweep,
  onHeld: OnHeldCheckout<Reply>
): WorkspaceAuthorization | Reply => {
  const { state } = attachment
  const cwd = resolveOperationCwd(operation.cwd, source.binding.cwd, source.workspace.path)
  if (operation.kind === 'foreign-write') {
    assertForeignWriteScope(authority, attachment, cwd, operation.caller)
    const foreign = foreignSource(authority, cwd)
    if (foreign.repo === (operation.caller?.repositoryId ?? source.repo))
      invalid(
        `The destination is in the caller's repository; write the file in its current checkout instead: ${operation.caller?.checkout ?? source.workspace.path}`
      )
    return reserveForeignWriter(authority, state, foreign, cwd)
  }
  if (!isWithin(source.workspace.path, cwd))
    return authorizeForeign(authority, state, operation, source.binding.revision, cwd, sweep)
  if (operation.kind === 'delegated-write')
    return allocateDelegatedWorkspace(
      authority,
      state,
      source,
      source.binding.taskId ?? newId(),
      operation.execution,
      operation.startCommit,
      sweep
    )
  const reservation = inDb(authority, source.repo, db => getReservation(db, source.workspace.id))
  const writers = foreignWriters(state, source.workspace.id)
  const unborn = hasNoCommits(source.git)
  let boundTaskId = source.binding.taskId
  let joined: ReservationRecord | undefined
  if (reservation !== undefined && reservation.taskId !== boundTaskId && !unborn) {
    const held = onHeld(source, reservation)
    if (held.kind === 'reply') return held.reply
    if (held.kind === 'join') {
      joined = reservation
      boundTaskId = reservation.taskId
    }
  }
  const takeover: Takeover | undefined =
    reservation !== undefined && reservation.taskId !== boundTaskId
      ? { from: reservation, foreignWriters: writers }
      : undefined
  const ownTaskContended = boundTaskId !== undefined && takeover === undefined
  const isolate = (taskId: WorkspaceId): WorkspaceAuthorization =>
    unborn
      ? refuseWithoutCommits(source.workspace.path, reservation?.taskId)
      : isolateContendedWriter(authority, state, source, taskId, sweep)
  if (takeover !== undefined && !unborn) return isolate(boundTaskId ?? newId())
  if (inDb(authority, source.repo, writers)) {
    if (ownTaskContended)
      blocked(`Dev cannot confirm the previous writer stopped: ${source.workspace.path}`)
    return isolate(newId())
  }
  let gates: PathGates
  try {
    gates = acquirePathGates(authority.paths, source.workspace.path, 'writer')
  } catch (cause) {
    if (!(cause instanceof WorkspaceError) || cause.outcome !== 'blocked' || ownTaskContended)
      throw cause
    return isolate(newId())
  }
  try {
    if (takeover !== undefined) assertNoCommitArrived(authority, source.workspace)
    const taskId = boundTaskId ?? newId()
    const useId = newId()
    const reservationId = takeover === undefined ? (reservation?.id ?? newId()) : newId()
    const acquisitionId = newId()
    const rebound = source.binding.taskId !== taskId
    const updatedBinding = {
      ...source.binding,
      ...(rebound ? { taskId } : {}),
      revision: source.binding.revision + (rebound ? 1 : 0),
    } satisfies BindingRecord
    const use = {
      id: useId,
      workspaceId: source.workspace.id,
      taskId,
      reservationId,
      acquisitionId,
      access: 'write',
      stage: 'authorized',
      processes: [],
      incarnation: state.incarnation,
      bindingRevision: updatedBinding.revision,
      revision: 0,
      createdAt: now(),
      updatedAt: now(),
    } satisfies UseRecord
    authority.ensureTaskIndexed(source.repo, taskId)
    inDb(authority, source.repo, db =>
      transaction(db, () => {
        const currentBinding = getBinding(db, state.key)
        if (
          currentBinding === undefined ||
          currentBinding.revision !== source.binding.revision ||
          currentBinding.workspaceId !== source.workspace.id
        )
          requireReview('The checkout changed before the write')
        if (joined !== undefined) assertStillPaused(db, state, source.workspace, joined)
        reserveForTask(
          db,
          source,
          { taskId, reservationId, acquisitionId },
          takeover,
          `Another task is keeping this checkout: ${source.workspace.path}`
        )
        if (getTask(db, taskId) === undefined)
          putTask(db, { id: taskId, repositoryId: source.repo, revision: 0, createdAt: now() })
        if (rebound) putBinding(db, updatedBinding)
        putUse(db, use)
      })
    )
    const grant = toGrant(authority, source.repo, source.workspace, use, cwd, 'write')
    const lease: GrantLease = {
      grant,
      repositoryId: source.repo,
      useId,
      gates,
      kind: 'ordinary',
      released: false,
    }
    const previousWriteGrant = state.writeGrant
    const previousBinding = state.binding
    state.leases.set(useId, lease)
    state.writeGrant = grant
    state.binding = updatedBinding
    try {
      if (operation.execution !== undefined)
        return executionUse(
          authority,
          state,
          validateGrant(authority, state, grant, source.git),
          operation.execution
        )
      return { kind: 'ready', grant }
    } catch (cause) {
      state.leases.delete(useId)
      state.writeGrant = previousWriteGrant
      state.binding = previousBinding
      throw cause
    }
  } catch (cause) {
    releaseGates(gates)
    throw cause
  }
}

const AGENT_NOT_AUTHORIZED = 'This conversation did not authorize that delegated agent'

const assertLocalCoordinator = (
  attachment: AttachmentHandle,
  coordinator: WorkspaceGrant
): void => {
  const owners = attachment.state.leaseAttachments.get(coordinator.useId)
  if (owners === undefined || !owners.has(attachment.token)) requireReview(AGENT_NOT_AUTHORIZED)
  if (coordinator.repositoryId !== attachment.state.repositoryId)
    invalid(
      'An agent sent to another checkout must write there itself; it can delegate only read-only work'
    )
}

const assertForeignWriteScope = (
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  cwd: string,
  caller: WorkspaceGrant | undefined
): void => {
  assertNonAdministrativePath(cwd)
  if (caller !== undefined) {
    const owners = attachment.state.leaseAttachments.get(caller.useId)
    if (owners === undefined || !owners.has(attachment.token))
      requireReview('Permission changed; retry from the current checkout')
    const lease = validateGrant(authority, attachment.state, caller)
    if (caller.access !== 'write' || isScoped(lease))
      blocked('No permission to write; ask a conversation or delegated agent with write access')
    const stage = inDb(
      authority,
      caller.repositoryId,
      db => fencedUse(db, caller, 'Dev lost track of checkout access').use.stage
    )
    if (stage !== (lease.kind === 'execution' ? 'started' : 'authorized'))
      blocked('Checkout access ended; retry from the current checkout')
  }
  if (isWithin(authority.root, cwd) && !isWithin(authority.paths.worktrees, cwd))
    invalid(`Dev private storage: ${cwd}. Select a project checkout`)
  if (
    isWithin(authority.root, cwd) &&
    (caller === undefined ||
      caller.origin !== 'managed' ||
      !isWithin(authority.paths.worktrees, caller.checkout) ||
      !isWithin(caller.checkout, cwd))
  )
    invalid(`No permission to write in ${cwd}. Ask the conversation using that checkout`)
}

const foreignSource = (authority: WorkspaceAuthority, cwd: string): WorkspaceSource => {
  let git: GitWorkspace
  try {
    git = canonicalGitWorkspace(cwd)
    rememberConfigStamp(git)
  } catch (cause) {
    return invalid(
      `cwd is outside this checkout and not inside another Git checkout: ${cwd} (${errorText(cause)})`
    )
  }
  const repo = authority.registerRepository(git)
  return { repo, workspace: registerWorkspace(authority, repo, git), git }
}

const reserveForeignWriter = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  source: WorkspaceSource,
  cwd: string
): WorkspaceAuthorization => {
  const { repo, workspace } = source
  for (const lease of state.leases.values()) {
    if (
      !lease.released &&
      lease.kind === 'ordinary' &&
      lease.grant.access === 'write' &&
      lease.grant.workspaceId === workspace.id
    ) {
      const validated = validateGrant(authority, state, lease.grant, source.git).grant
      return { kind: 'ready', grant: validated.cwd === cwd ? validated : { ...validated, cwd } }
    }
  }
  const remedy = `delegate the change with work delegate and a cwd in that checkout, or wait for that task`
  const taskId = state.foreignTasks.get(workspace.id) ?? newId()
  const reservation = inDb(authority, repo, db => getReservation(db, workspace.id))
  const writers = foreignWriters(state, workspace.id)
  const takeover: Takeover | undefined =
    reservation !== undefined && reservation.taskId !== taskId
      ? { from: reservation, foreignWriters: writers }
      : undefined
  const unborn = hasNoCommits(source.git)
  const keptByAnotherTask = `Another task is keeping ${workspace.path}; ${remedy}`
  if (takeover !== undefined && !unborn) blocked(keptByAnotherTask)
  if (inDb(authority, repo, writers)) {
    if (unborn) refuseWithoutCommits(workspace.path, reservation?.taskId)
    blocked(`Checkout ${workspace.path} has a live writer from another conversation; ${remedy}`)
  }
  const gates = acquirePathGates(authority.paths, workspace.path, 'writer')
  try {
    if (takeover !== undefined) assertNoCommitArrived(authority, workspace)
    const reservationId = takeover === undefined ? (reservation?.id ?? newId()) : newId()
    const acquisitionId = newId()
    const use = {
      id: newId(),
      workspaceId: workspace.id,
      taskId,
      reservationId,
      acquisitionId,
      access: 'write',
      stage: 'authorized',
      processes: [],
      incarnation: state.incarnation,
      bindingRevision: state.binding.revision,
      revision: 0,
      createdAt: now(),
      updatedAt: now(),
    } satisfies UseRecord
    authority.ensureTaskIndexed(repo, taskId)
    inDb(authority, repo, db =>
      transaction(db, () => {
        reserveForTask(
          db,
          source,
          { taskId, reservationId, acquisitionId },
          takeover,
          keptByAnotherTask
        )
        if (getTask(db, taskId) === undefined)
          putTask(db, { id: taskId, repositoryId: repo, revision: 0, createdAt: now() })
        putUse(db, use)
      })
    )
    const grant = toGrant(authority, repo, workspace, use, cwd, 'write')
    state.leases.set(use.id, {
      grant,
      repositoryId: repo,
      useId: use.id,
      gates,
      kind: 'ordinary',
      released: false,
    })
    state.foreignTasks.set(workspace.id, taskId)
    return { kind: 'ready', grant }
  } catch (cause) {
    releaseGates(gates)
    throw cause
  }
}

const authorizeForeign = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  operation: Extract<WorkspaceOperation, { readonly kind: 'read' | 'write' | 'delegated-write' }>,
  bindingRevision: number,
  cwd: string,
  sweep: AllocationSweep
): WorkspaceAuthorization => {
  if (
    operation.kind === 'write' ||
    (operation.kind === 'read' && operation.execution === undefined)
  )
    invalid(
      `The working directory is outside this conversation's checkout: ${cwd}. Nothing ran. If this call named the directory, name one inside the checkout; a shell command can change directory itself. Otherwise ask the user to quit and reopen this conversation.`
    )
  if (isWithin(authority.root, cwd))
    invalid(`Cannot delegate into dev private storage: ${cwd}. Choose a checkout outside it`)
  const source = foreignSource(authority, cwd)
  const taskId = state.foreignTasks.get(source.workspace.id)
  if (operation.kind === 'read') {
    const ready = authorizeRead(authority, state, source, taskId, bindingRevision, cwd)
    return attributeReader(authority, state, ready.grant, operation.execution)
  }
  const allocated = allocateDelegatedWorkspace(
    authority,
    state,
    source,
    taskId ?? newId(),
    operation.execution,
    operation.kind === 'delegated-write' ? operation.startCommit : undefined,
    sweep
  )
  if (allocated.kind === 'ready' && allocated.grant.taskId !== undefined)
    state.foreignTasks.set(source.workspace.id, allocated.grant.taskId)
  return allocated
}

const attributeReader = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  grant: WorkspaceGrant,
  execution: WorkspaceExecution | undefined
): WorkspaceAuthorization => {
  if (execution === undefined) invalid('No run ID for the delegated reader')
  const base = state.leases.get(grant.useId)
  if (base === undefined) requireReview('Read permission ended before the run')
  return executionUse(authority, state, validateGrant(authority, state, base.grant), execution)
}

const buildScopedUse = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  workspace: WorkspaceRecord,
  withinUse: UseRecord,
  operation: ScopedOperation,
  cwd: string
): { readonly kind: LeaseKind; readonly use: UseRecord } => {
  if (!isWithin(workspace.path, cwd)) invalid(`Working directory is outside the checkout: ${cwd}`)
  const kind: LeaseKind =
    operation.kind === 'opaque'
      ? { kind: operation.kind, withinUseId: withinUse.id, execution: operation.execution }
      : { kind: operation.kind, withinUseId: withinUse.id }
  const destination =
    operation.kind === 'native-file-write'
      ? classifyWriteDestination(
          { checkout: workspace.path, authorityRoot: authority.root },
          cwd,
          operation.path
        )
      : undefined
  if (destination !== undefined && destination.kind !== 'workspace')
    invalid('Write permission covers only this checkout')
  const operationPath = destination?.path
  const timestamp = now()
  const use = {
    id: newId(),
    workspaceId: workspace.id,
    taskId: withinUse.taskId,
    ...(withinUse.reservationId === undefined ? {} : { reservationId: withinUse.reservationId }),
    ...(withinUse.acquisitionId === undefined ? {} : { acquisitionId: withinUse.acquisitionId }),
    access: 'write',
    stage: 'authorized',
    effect: operation.kind,
    withinUseId: withinUse.id,
    ...(operationPath === undefined ? {} : { operationPath }),
    ...(operation.kind === 'opaque' ? { execution: operation.execution } : {}),
    processes: [],
    incarnation: state.incarnation,
    bindingRevision: withinUse.bindingRevision,
    revision: 0,
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies UseRecord
  return { kind, use }
}

const authorizeScoped = (
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  operation: ScopedOperation,
  observed: GitWorkspaceIdentity | undefined
): Extract<WorkspaceAuthorization, { readonly kind: 'ready' }> => {
  const { state } = attachment
  const { within } = operation
  const owners = state.leaseAttachments.get(within.useId)
  if (owners === undefined || !owners.has(attachment.token))
    requireReview('No permission for this operation in this conversation')
  if (within.namespaceId !== authority.initialize())
    requireReview('Permission came from different dev storage')
  const withinLease = state.leases.get(within.useId)
  if (withinLease === undefined || withinLease.released || !sameGrant(withinLease.grant, within))
    requireReview('No current permission in this conversation')
  const rawCwd = resolve(operation.cwd ?? within.cwd)
  const cwd =
    rawCwd === within.cwd && within.cwd === withinLease.grant.checkout
      ? within.cwd
      : realpathSync.native(rawCwd)
  const prechecked = inDb(authority, withinLease.repositoryId, db =>
    checkWithinGrantInDb(db, withinLease, within)
  )
  validateWorkspaceIdentity(authority, prechecked.workspace, observed)
  if (within.access !== 'write') blocked('Read-only access does not allow writes')
  const { workspace } = prechecked
  const { kind, use } = buildScopedUse(authority, state, workspace, prechecked.use, operation, cwd)
  inDb(authority, withinLease.repositoryId, db =>
    transaction(db, () => {
      const current = checkWithinGrantInDb(db, withinLease, within)
      if (
        current.workspace.id !== workspace.id ||
        current.use.id !== prechecked.use.id ||
        current.use.bindingRevision !== prechecked.use.bindingRevision ||
        current.use.acquisitionId !== prechecked.use.acquisitionId ||
        current.use.reservationId !== prechecked.use.reservationId ||
        current.use.taskId !== prechecked.use.taskId
      )
        requireReview('Checkout permission changed before the operation')
      putUse(db, use)
    })
  )
  const grant = toGrant(authority, withinLease.repositoryId, workspace, use, cwd, 'write')
  state.leases.set(use.id, {
    ...kind,
    grant,
    repositoryId: withinLease.repositoryId,
    useId: use.id,
    released: false,
  })
  return { kind: 'ready', grant }
}

const authorizeRead = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  source: Pick<WorkspaceSource, 'repo' | 'workspace'>,
  taskId: WorkspaceId | undefined,
  bindingRevision: number,
  cwd: string
): WorkspaceAuthorization & { readonly kind: 'ready' } => {
  const { repo, workspace } = source
  const ready = (grant: WorkspaceGrant): WorkspaceAuthorization & { readonly kind: 'ready' } => {
    const warning = writerWarning(authority, state, repo, workspace.id)
    return { kind: 'ready', grant, ...(warning === undefined ? {} : { warning }) }
  }
  for (const lease of state.leases.values()) {
    if (
      !lease.released &&
      lease.kind === 'ordinary' &&
      lease.grant.access === 'read' &&
      lease.grant.workspaceId === workspace.id &&
      lease.grant.revision === bindingRevision
    )
      return ready(lease.grant.cwd === cwd ? lease.grant : { ...lease.grant, cwd })
  }
  const gates = acquirePathGates(authority.paths, workspace.path, 'reader')
  try {
    const reservation = inDb(authority, repo, db => getReservation(db, workspace.id))
    const use = {
      id: newId(),
      workspaceId: workspace.id,
      taskId,
      ...(reservation === undefined ? {} : { reservationId: reservation.id }),
      access: 'read',
      stage: 'authorized',
      processes: [],
      incarnation: state.incarnation,
      bindingRevision,
      revision: 0,
      createdAt: now(),
      updatedAt: now(),
    } satisfies UseRecord
    inDb(authority, repo, db => transaction(db, () => putUse(db, use)))
    const grant = toGrant(authority, repo, workspace, use, cwd, 'read')
    const lease: GrantLease = {
      grant,
      repositoryId: repo,
      useId: use.id,
      gates,
      kind: 'ordinary',
      released: false,
    }
    state.leases.set(use.id, lease)
    return ready(grant)
  } catch (cause) {
    releaseGates(gates)
    throw cause
  }
}

const writerWarning = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  repo: WorkspaceId,
  workspaceIdValue: WorkspaceId
): string | undefined => {
  if (inDb(authority, repo, db => hasForeignActiveWriter(db, workspaceIdValue, state.leases)))
    return 'Another session can write here. Files may change while you read.'
  return undefined
}

const executionUse = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  parent: GrantLease,
  execution: WorkspaceExecution
): WorkspaceAuthorization => {
  const base = inDb(authority, parent.repositoryId, db => getUse(db, parent.useId))
  if (base === undefined) requireReview('Dev could not confirm checkout access')
  const use = {
    ...base,
    id: newId(),
    execution,
    stage: 'authorized',
    processes: [],
    revision: 0,
    createdAt: now(),
    updatedAt: now(),
    reason: undefined,
  } satisfies UseRecord
  inDb(authority, parent.repositoryId, db => transaction(db, () => putUse(db, use)))
  const grant = { ...parent.grant, useId: use.id } satisfies WorkspaceGrant
  const lease: GrantLease = {
    grant,
    repositoryId: parent.repositoryId,
    useId: use.id,
    kind: 'execution',
    execution,
    released: false,
  }
  state.leases.set(use.id, lease)
  return { kind: 'ready', grant }
}

const authorizeLeafRead = (
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  coordinator: WorkspaceGrant,
  execution: WorkspaceExecution
): WorkspaceAuthorization => {
  const { state } = attachment
  const owners = state.leaseAttachments.get(coordinator.useId)
  if (owners === undefined || !owners.has(attachment.token)) requireReview(AGENT_NOT_AUTHORIZED)
  const lease = validateGrant(authority, state, coordinator)
  if (lease.kind !== 'execution')
    invalid('A delegated reader uses the checkout of the agent that started it')
  const use = inDb(authority, coordinator.repositoryId, db =>
    transaction(db, () => {
      const running = fencedUse(db, coordinator, 'Delegating agent no longer has checkout access')
      if (running.use.stage !== 'started')
        blocked(`The delegating agent is not running in this checkout`)
      const reservation = getReservation(db, running.workspace.id)
      const leaf = {
        id: newId(),
        workspaceId: running.workspace.id,
        taskId: running.use.taskId,
        ...(reservation === undefined ? {} : { reservationId: reservation.id }),
        access: 'read',
        stage: 'authorized',
        execution,
        processes: [],
        incarnation: state.incarnation,
        bindingRevision: running.use.bindingRevision,
        revision: 0,
        createdAt: now(),
        updatedAt: now(),
      } satisfies UseRecord
      putUse(db, leaf)
      return { leaf, workspace: running.workspace }
    })
  )
  const grant = toGrant(
    authority,
    coordinator.repositoryId,
    use.workspace,
    use.leaf,
    coordinator.cwd,
    'read'
  )
  state.leases.set(use.leaf.id, {
    kind: 'execution',
    execution,
    grant,
    repositoryId: coordinator.repositoryId,
    useId: use.leaf.id,
    released: false,
  })
  return { kind: 'ready', grant }
}

const fencedUse = (
  db: DatabaseSync,
  grant: WorkspaceGrant,
  missing: string
): { readonly workspace: WorkspaceRecord; readonly use: UseRecord } => {
  const workspace = getWorkspace(db, grant.workspaceId)
  const use = getUse(db, grant.useId)
  if (workspace === undefined || use === undefined) requireReview(missing)
  return { workspace, use }
}
const matchesGrant = (use: UseRecord, grant: WorkspaceGrant): boolean =>
  use.workspaceId === grant.workspaceId &&
  use.bindingRevision === grant.revision &&
  use.acquisitionId === grant.acquisitionId &&
  use.reservationId === grant.reservationId &&
  use.taskId === grant.taskId &&
  use.access === grant.access &&
  use.operationPath === grant.path
const holdsCurrentAcquisition = (db: DatabaseSync, grant: WorkspaceGrant): boolean => {
  if (grant.access !== 'write') return true
  const reservation = getReservation(db, grant.workspaceId)
  return (
    reservation !== undefined &&
    reservation.id === grant.reservationId &&
    reservation.taskId === grant.taskId &&
    reservation.acquisitionId === grant.acquisitionId
  )
}

const grantRecords = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  grant: WorkspaceGrant
): {
  readonly lease: GrantLease
  readonly workspace: WorkspaceRecord
  readonly use: UseRecord
} => {
  if (grant.namespaceId !== authority.initialize())
    requireReview('Permission came from different dev storage')
  const lease = state.leases.get(grant.useId)
  if (lease === undefined || lease.released || !sameGrant(lease.grant, grant))
    requireReview('No current permission in this conversation')
  const scoped = isScoped(lease) ? lease : undefined
  const fenced = inDb(authority, grant.repositoryId, db => {
    const row = fencedUse(db, grant, 'Dev lost the record of this checkout permission')
    if (
      !matchesGrant(row.use, grant) ||
      row.use.effect !== scoped?.kind ||
      row.use.withinUseId !== scoped?.withinUseId
    )
      requireReview('Permission no longer matches checkout use')
    if (!holdsCurrentAcquisition(db, grant))
      requireReview('This run no longer has permission to write')
    return row
  })
  return { lease, workspace: fenced.workspace, use: fenced.use }
}

export const validateGrant = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  grant: WorkspaceGrant,
  observed?: GitWorkspaceIdentity
): GrantLease => {
  const { lease, workspace } = grantRecords(authority, state, grant)
  validateWorkspaceIdentity(authority, workspace, observed)
  return lease
}

const confirmsCheckout = (fact: WorkspaceExecutionFact): boolean => {
  switch (fact.kind) {
    case 'started':
    case 'operation-started':
    case 'quiescent':
    case 'launch-failed':
    case 'operation-completed':
      return true
    case 'launch-intent':
    case 'spawned':
    case 'observed':
    case 'unknown':
      return false
  }
}

export const validateDurableGrant = (
  authority: WorkspaceAuthority,
  grant: WorkspaceGrant
): void => {
  const namespace = authority.existingNamespaceId()
  if (namespace === undefined || namespace !== grant.namespaceId)
    requireReview('Permission does not match dev storage')
  if (!authority.hasReadyRepository(grant.repositoryId))
    requireReview('Dev has no record of this repository')
  const workspace = inDb(authority, grant.repositoryId, db => {
    const fenced = fencedUse(db, grant, 'No saved record of this checkout permission')
    if (!matchesGrant(fenced.use, grant)) requireReview('Permission does not match checkout use')
    const { stage } = fenced.use
    if (stage === 'quiescent' || stage === 'observed' || stage === 'unknown')
      requireReview(`The delegated agent no longer has checkout access`)
    if (!holdsCurrentAcquisition(db, grant))
      requireReview('The run no longer has permission to write')
    return fenced.workspace
  })
  if (grant.checkout !== workspace.path || grant.origin !== workspace.origin)
    requireReview('The checkout permission was altered')
  if (!isWithin(workspace.path, grant.cwd))
    requireReview('Working directory is outside the permitted checkout')
  let actualCwd: string
  try {
    actualCwd = realpathSync.native(grant.cwd)
  } catch {
    return requireReview(`Permitted working directory unavailable: ${grant.cwd}`)
  }
  if (actualCwd !== grant.cwd || !isWithin(workspace.path, actualCwd))
    requireReview('Working directory does not match the permitted path')
  validateWorkspaceIdentity(authority, workspace)
}

const withWarnings = (
  report: WorkspaceExecutionReport,
  warnings: readonly string[]
): WorkspaceExecutionReport => {
  const all = [...warnings, ...(report.warning === undefined ? [] : [report.warning])]
  return all.length === 0 ? report : { ...report, warning: all.join('\n') }
}

export const reportExecutionFact = (
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  grant: WorkspaceGrant,
  fact: WorkspaceExecutionFact
): WorkspaceExecutionReport => {
  attachment.assertOpen()
  if (attachment.state.closing) blocked('Dev cannot record execution while closing checkout access')
  const retried = retryDeferredGateReleases(authority, attachment.state)
  return withWarnings(recordExecutionFact(authority, attachment, grant, fact), retried)
}

const settled = (warning: string | undefined): WorkspaceExecutionReport =>
  warning === undefined ? {} : { warning }

const recordExecutionFact = (
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  grant: WorkspaceGrant,
  fact: WorkspaceExecutionFact
): WorkspaceExecutionReport => {
  const { state } = attachment

  if (
    state.parked &&
    ['launch-intent', 'spawned', 'started', 'operation-started'].includes(fact.kind)
  )
    blocked('No operation can start while switching checkouts')
  const { lease, workspace, use } = grantRecords(authority, state, grant)
  if (confirmsCheckout(fact)) validateWorkspaceIdentity(authority, workspace)
  if (isScoped(lease)) {
    const owners = state.leaseAttachments.get(lease.useId)
    if (owners === undefined || !owners.has(attachment.token))
      requireReview('This conversation did not start that operation')
  }
  if (lease.kind === 'ordinary') invalid('No permission for this operation')
  if (lease.kind === 'native-file-write' || lease.kind === 'orb-return') {
    reportScopedOperation(authority, lease, fact, use, workspace)
    return {}
  }
  if (fact.kind === 'operation-started' || fact.kind === 'operation-completed')
    invalid('This start or stop report cannot describe a process')
  const updatedAt = now()
  const finished = inDb(authority, lease.repositoryId, db =>
    transaction(db, () => {
      const current = getUse(db, lease.useId)
      if (
        current === undefined ||
        current.execution === undefined ||
        !sameExecution(current.execution, lease.execution)
      )
        requireReview('Execution no longer matches the permission dev issued')
      if (current.stage === 'quiescent') requireReview('Execution already ended')
      switch (fact.kind) {
        case 'launch-intent': {
          if (!sameExecution(fact.execution, lease.execution))
            invalid('Launch does not match the permitted operation')
          if (current.stage !== 'authorized')
            requireReview(`Cannot record a planned launch after ${checkoutUseStage(current.stage)}`)
          saveUse(
            db,
            {
              ...current,
              stage: 'launch-intent',
              revision: current.revision + 1,
              updatedAt,
            },
            current
          )
          return false
        }
        case 'spawned': {
          if (current.stage !== 'launch-intent')
            requireReview(`Cannot record process identity after ${checkoutUseStage(current.stage)}`)
          saveUse(
            db,
            {
              ...current,
              stage: 'spawned',
              processes: [fact.process],
              revision: current.revision + 1,
              updatedAt,
            },
            current
          )
          return false
        }
        case 'started': {
          if (
            current.stage !== 'spawned' &&
            !(fact.inProcess === true && current.stage === 'launch-intent')
          )
            requireReview(`Dev must verify the process before letting code run`)
          saveUse(
            db,
            { ...current, stage: 'started', revision: current.revision + 1, updatedAt },
            current
          )
          return false
        }
        case 'observed': {
          if (!['spawned', 'started', 'observed'].includes(current.stage))
            requireReview(
              `Cannot record a process observation after ${checkoutUseStage(current.stage)}`
            )
          saveUse(
            db,
            {
              ...current,
              stage: 'observed',
              processes: fact.processes,
              revision: current.revision + 1,
              updatedAt,
            },
            current
          )
          return false
        }
        case 'unknown': {
          saveUse(
            db,
            {
              ...current,
              stage: 'unknown',
              reason: fact.reason,
              revision: current.revision + 1,
              updatedAt,
            },
            current
          )
          return false
        }
        case 'launch-failed': {
          if (current.stage !== 'authorized' && current.stage !== 'launch-intent')
            requireReview(
              `A launch cannot be reported failed after ${checkoutUseStage(current.stage)}`
            )
          saveUse(
            db,
            {
              ...current,
              stage: 'quiescent',
              reason: `launch-failed: ${fact.reason}`,
              revision: current.revision + 1,
              updatedAt,
            },
            current,
            current.withinUseId !== undefined
          )
          return true
        }
        case 'quiescent': {
          if (fact.observedEmpty === true) {
            if (!['spawned', 'started', 'observed'].includes(current.stage))
              requireReview(
                `Cannot record a process observation after ${checkoutUseStage(current.stage)}`
              )
            saveUse(
              db,
              {
                ...current,
                stage: 'quiescent',
                processes: [],
                reason: fact.reason,
                revision: current.revision + 1,
                updatedAt,
              },
              current,
              current.withinUseId !== undefined
            )
            return true
          }
          if (current.stage !== 'observed' || current.processes.length > 0)
            requireReview(`Dev must confirm the process and its descendants stopped`)
          saveUse(
            db,
            {
              ...current,
              stage: 'quiescent',
              reason: fact.reason,
              revision: current.revision + 1,
              updatedAt,
            },
            current,
            current.withinUseId !== undefined
          )
          return true
        }
        default: {
          const exhaustive: never = fact
          return exhaustive
        }
      }
    })
  )
  if (!finished) return {}
  lease.released = true
  return settled(settleWorkspaceGates(authority, state, grant))
}

const reportScopedOperation = (
  authority: WorkspaceAuthority,
  lease: Extract<GrantLease, { readonly kind: 'native-file-write' | 'orb-return' }>,
  fact: WorkspaceExecutionFact,
  current: UseRecord,
  targetWorkspace: WorkspaceRecord
): void => {
  if (
    fact.kind !== 'operation-started' &&
    fact.kind !== 'operation-completed' &&
    fact.kind !== 'unknown'
  )
    invalid('Dev needs a start or stop report for this file operation')
  if (current.effect !== lease.kind) requireReview('Dev lost the record of this operation')
  if (fact.kind === 'operation-started' && current.operationPath !== undefined) {
    assertDestinationUnchanged(
      { checkout: targetWorkspace.path, authorityRoot: authority.root },
      { kind: 'workspace', operand: current.operationPath, path: current.operationPath }
    )
  }
  const next = inDb(authority, lease.repositoryId, db =>
    transaction(db, () => {
      const latest = getUse(db, lease.useId)
      if (
        latest === undefined ||
        latest.revision !== current.revision ||
        latest.effect !== lease.kind ||
        latest.withinUseId !== lease.withinUseId
      )
        requireReview('Operation report is stale')
      if (fact.kind === 'operation-started') {
        if (latest.stage !== 'authorized')
          requireReview(`Cannot start operation after ${checkoutUseStage(latest.stage)}`)
        assertWithinLiveInDb(db, latest)
        const started: UseRecord = {
          ...latest,
          stage: 'operation-started',
          revision: latest.revision + 1,
          updatedAt: now(),
        }
        saveUse(db, started, latest)
        return started
      }
      if (fact.kind === 'operation-completed') {
        if (latest.stage !== 'operation-started' && latest.stage !== 'authorized')
          requireReview(`Cannot record completion after ${checkoutUseStage(latest.stage)}`)
        const completed: UseRecord = {
          ...latest,
          stage: 'quiescent',
          reason:
            latest.stage === 'authorized'
              ? `operation-ended-before-start:${lease.kind}`
              : `operation-completed:${lease.kind}`,
          revision: latest.revision + 1,
          updatedAt: now(),
        }
        saveUse(db, completed, latest, latest.withinUseId !== undefined)
        return completed
      }
      if (latest.stage !== 'authorized' && latest.stage !== 'operation-started')
        requireReview(`Cannot mark execution unconfirmed after ${checkoutUseStage(latest.stage)}`)
      const unknown: UseRecord = {
        ...latest,
        stage: 'unknown',
        reason: fact.reason,
        revision: latest.revision + 1,
        updatedAt: now(),
      }
      saveUse(db, unknown, latest)
      return unknown
    })
  )
  if (next.stage === 'quiescent' || next.stage === 'unknown') lease.released = true
}
