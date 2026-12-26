import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  inDb,
  toGrant,
  validateWorkspace,
  validateWorkspaceIdentity,
  type WorkspaceAuthority,
} from '../authority.ts'
import {
  isScoped,
  retryDeferredGateReleases,
  type AttachmentHandle,
  type ConversationState,
  type CurrentSource,
  type GrantLease,
  type LeaseKind,
  type WorkspaceSource,
} from '../conversation.ts'
import {
  blocked,
  invalid,
  requireReview,
  sameGrant,
  type ScopedOperation,
  type WorkspaceAuthorization,
  type WorkspaceExecution,
  type WorkspaceGrant,
  type WorkspaceId,
} from '../domain.ts'
import { acquirePathGates, releaseGates } from '../runtime-coordination.ts'
import { hasNoCommits } from '../git.ts'
import { missingCheckoutText, releaseOnceStopped } from '../labels.ts'
import { classifyWriteDestination, isWithin } from '../paths.ts'
import { newId, now } from '../platform.ts'
import {
  deleteReservation,
  getReservation,
  getUse,
  getWorkspace,
  hasForeignActiveWriter,
  putOperation,
  putReservation,
  putUse,
  startedRelease,
  updateReservation,
  type BindingRecord,
  type GitWorkspaceIdentity,
  type ReservationRecord,
  type UseRecord,
  type WorkspaceRecord,
} from '../records.ts'
import { transaction } from '../sqlite.ts'

export const claimGrant = (attachment: AttachmentHandle, grant: WorkspaceGrant): void => {
  const owners = attachment.state.leaseAttachments.get(grant.useId) ?? new Set<WorkspaceId>()
  owners.add(attachment.token)
  attachment.state.leaseAttachments.set(grant.useId, owners)
}

export interface CurrentSourceIdentity {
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

export const fencedUse = (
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

export const grantRecords = (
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

export const assertAdmitting = (
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle
): void => {
  attachment.assertOpen()
  const { state } = attachment
  if (state.review !== undefined) requireReview(state.review)
  if (state.closing) blocked('This conversation is closing its checkout access')
  if (state.parked) blocked('This conversation is switching checkouts')
  retryDeferredGateReleases(authority, state)
}

export const resolveOperationCwd = (
  operationCwd: string | undefined,
  bindingCwd: string,
  workspacePath: string
): string => {
  if (operationCwd === undefined) return bindingCwd
  const rawCwd = resolve(operationCwd)
  if (rawCwd === workspacePath) return workspacePath
  return realpathSync.native(rawCwd)
}

export const foreignWriters =
  (state: ConversationState, workspaceId: WorkspaceId) =>
  (db: DatabaseSync): boolean =>
    hasForeignActiveWriter(db, workspaceId, state.leases)

export interface Takeover {
  readonly from: ReservationRecord
  readonly foreignWriters: (db: DatabaseSync) => boolean
}

export const refuseWithoutCommits = (path: string, holder: WorkspaceId | undefined): never =>
  blocked(
    `Checkout ${path} has no commits to create a worktree from. Another session is writing here or dev cannot confirm it stopped. The call did not run; retry once that session's work is confirmed stopped. ${releaseOnceStopped(holder)}`
  )

export const assertNoCommitArrived = (
  authority: WorkspaceAuthority,
  workspace: WorkspaceRecord
): void => {
  if (!hasNoCommits(validateWorkspace(authority, workspace)))
    blocked(`Checkout ${workspace.path} got its first commit during the write check. Retry.`)
}

export const reserveForTask = (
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
  putReservation(
    db,
    {
      id: claim.reservationId,
      taskId: claim.taskId,
      workspaceId: source.workspace.id,
      acquisitionId: claim.acquisitionId,
      revision: 0,
      createdAt: now(),
    },
    source.repo
  )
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

export const authorizeRead = (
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
    inDb(authority, repo, db => transaction(db, () => putUse(db, use, repo)))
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

export const executionUse = (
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
  inDb(authority, parent.repositoryId, db =>
    transaction(db, () => putUse(db, use, parent.repositoryId))
  )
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

export const attributeReader = (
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
    operation.kind === 'native-file-write'
      ? { kind: operation.kind, withinUseId: withinUse.id }
      : { kind: operation.kind, withinUseId: withinUse.id, execution: operation.execution }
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

export const authorizeScoped = (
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
  const grant = authority.withHandles(() => {
    const prechecked = inDb(authority, withinLease.repositoryId, db =>
      checkWithinGrantInDb(db, withinLease, within)
    )
    validateWorkspaceIdentity(authority, prechecked.workspace, observed)
    if (within.access !== 'write') blocked('Read-only access does not allow writes')
    const { workspace: precheckedWorkspace } = prechecked
    const built = buildScopedUse(
      authority,
      state,
      precheckedWorkspace,
      prechecked.use,
      operation,
      cwd
    )
    inDb(authority, withinLease.repositoryId, db =>
      transaction(db, () => {
        const current = checkWithinGrantInDb(db, withinLease, within)
        if (
          current.workspace.id !== precheckedWorkspace.id ||
          current.use.id !== prechecked.use.id ||
          current.use.bindingRevision !== prechecked.use.bindingRevision ||
          current.use.acquisitionId !== prechecked.use.acquisitionId ||
          current.use.reservationId !== prechecked.use.reservationId ||
          current.use.taskId !== prechecked.use.taskId
        )
          requireReview('Checkout permission changed before the operation')
        putUse(db, built.use, withinLease.repositoryId)
      })
    )
    const issued = toGrant(
      authority,
      withinLease.repositoryId,
      precheckedWorkspace,
      built.use,
      cwd,
      'write'
    )
    state.leases.set(built.use.id, {
      ...built.kind,
      grant: issued,
      repositoryId: withinLease.repositoryId,
      useId: built.use.id,
      released: false,
    })
    return issued
  })
  return { kind: 'ready', grant }
}
