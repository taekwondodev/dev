import type { DatabaseSync } from 'node:sqlite'
import { errorText } from '../../core/error-text.ts'
import {
  allocateDelegatedWorkspace,
  isolateContendedWriter,
  isolateLeadWorkspace,
} from '../allocation.ts'
import {
  inDb,
  registerWorkspace,
  toGrant,
  validateWorkspace,
  type WorkspaceAuthority,
} from '../authority.ts'
import {
  isScoped,
  type AttachmentHandle,
  type ConversationState,
  type CurrentSource,
  type GrantLease,
  type WorkspaceSource,
} from '../conversation.ts'
import {
  blocked,
  invalid,
  isResumable,
  requireReview,
  WorkspaceError,
  type IsolateResult,
  type IsolateTarget,
  type PausedAuthorization,
  type PausedTask,
  type PausedTaskDecision,
  type ScopedContinuation,
  type WorkspaceAuthorization,
  type WorkspaceGrant,
  type WorkspaceId,
  type WorkspaceOperation,
  type WriteOperation,
  type WriterAdmission,
} from '../domain.ts'
import { acquirePathGates, releaseGates, type PathGates } from '../runtime-coordination.ts'
import {
  canonicalGitWorkspace,
  changedFileCount,
  checkoutHead,
  hasNoCommits,
  type GitWorkspace,
} from '../git.ts'
import { lastUsedAt, settleEndedSessionUses, workspaceStanding } from '../inspect.ts'
import { assertNonAdministrativePath, isWithin } from '../paths.ts'
import { newId, now } from '../platform.ts'
import {
  getActiveUseRows,
  getBinding,
  getReservation,
  getTask,
  getUseRows,
  openOperations,
  putBinding,
  putTask,
  putUse,
  type BindingRecord,
  type GitWorkspaceIdentity,
  type ReservationRecord,
  type UseRecord,
  type WorkspaceRecord,
} from '../records.ts'
import { transaction } from '../sqlite.ts'
import {
  assertAdmitting,
  assertNoCommitArrived,
  attributeReader,
  authorizeRead,
  authorizeScoped,
  claimGrant,
  currentSource,
  currentSourceIdentity,
  executionUse,
  fencedUse,
  foreignWriters,
  refuseWithoutCommits,
  reserveForTask,
  resolveOperationCwd,
  validateGrant,
  type CurrentSourceIdentity,
  type Takeover,
} from './grants.ts'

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

const authorizeHeld = async <Reply extends PausedAuthorization>(
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  operation: WorkspaceOperation,
  onHeld: OnHeldCheckout<Reply>
): Promise<AdmittedOperation<WorkspaceAuthorization | Reply>> => {
  const admitted = await admit(authority, attachment, operation, onHeld)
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
  operation: WorkspaceOperation
): Promise<AdmittedOperation> => authorizeHeld(authority, attachment, operation, isolateFromHolder)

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
  decision: PausedTaskDecision
): Promise<AdmittedOperation<WriterAdmission>> =>
  authorizeHeld(authority, attachment, operation, (source, holder) => {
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
  target: IsolateTarget | undefined
): Promise<IsolateResult> => {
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
    target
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

type OrdinaryOperation = Exclude<
  WorkspaceOperation,
  { readonly kind: 'native-file-write' | 'opaque' }
>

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

const admit = async <Reply>(
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  operation: WorkspaceOperation,
  onHeld: OnHeldCheckout<Reply>
): Promise<{
  readonly authorization: WorkspaceAuthorization | Reply
  readonly source?: CurrentSourceIdentity
}> => {
  assertAdmitting(authority, attachment)
  if (operation.kind === 'native-file-write' || operation.kind === 'opaque')
    return { authorization: authorizeScoped(authority, attachment, operation, undefined) }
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
    authorization: await admitFrom(authority, attachment, operation, source, onHeld),
    source,
  }
}

const admitFrom = async <Reply>(
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle,
  operation: OrdinaryOperation,
  source: CurrentSource,
  onHeld: OnHeldCheckout<Reply>
): Promise<WorkspaceAuthorization | Reply> => {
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
    return authorizeForeign(authority, state, operation, source.binding.revision, cwd)
  if (operation.kind === 'delegated-write')
    return allocateDelegatedWorkspace(
      authority,
      state,
      source,
      source.binding.taskId ?? newId(),
      operation.execution
    )
  settleEndedSessionUses(authority, source.repo, [source.workspace.id])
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
  const isolate = (taskId: WorkspaceId): Promise<WorkspaceAuthorization> =>
    unborn
      ? refuseWithoutCommits(source.workspace.path, reservation?.taskId)
      : isolateContendedWriter(authority, state, source, taskId)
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
    inDb(authority, source.repo, db =>
      transaction(db, () => {
        const currentBinding = getBinding(db, state.key, source.repo)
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
        if (getTask(db, taskId, source.repo) === undefined)
          putTask(db, { id: taskId, repositoryId: source.repo, revision: 0, createdAt: now() })
        if (rebound) putBinding(db, updatedBinding, source.repo)
        putUse(db, use, source.repo)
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
  settleEndedSessionUses(authority, repo, [workspace.id])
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
    inDb(authority, repo, db =>
      transaction(db, () => {
        reserveForTask(
          db,
          source,
          { taskId, reservationId, acquisitionId },
          takeover,
          keptByAnotherTask
        )
        if (getTask(db, taskId, repo) === undefined)
          putTask(db, { id: taskId, repositoryId: repo, revision: 0, createdAt: now() })
        putUse(db, use, repo)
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

const authorizeForeign = async (
  authority: WorkspaceAuthority,
  state: ConversationState,
  operation: Extract<WorkspaceOperation, { readonly kind: 'read' | 'write' | 'delegated-write' }>,
  bindingRevision: number,
  cwd: string
): Promise<WorkspaceAuthorization> => {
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
  const allocated = await allocateDelegatedWorkspace(
    authority,
    state,
    source,
    taskId ?? newId(),
    operation.execution
  )
  if (allocated.kind === 'ready' && allocated.grant.taskId !== undefined)
    state.foreignTasks.set(source.workspace.id, allocated.grant.taskId)
  return allocated
}
