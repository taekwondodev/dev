import { executionLabel, isConversationShell } from './workspace-labels.ts'
import { inDb, type WorkspaceAuthority } from './workspace-authority.ts'
import {
  blocked,
  requireReview,
  type BoundConversation,
  type WorkspaceExecution,
  type WorkspaceGrant,
  type WorkspaceHandoff,
  type WorkspaceId,
} from './workspace-domain.ts'
import { releaseGates, type PathGates } from './workspace-gates.ts'
import type { GitWorkspace } from './workspace-git.ts'
import {
  activeDependentUses,
  getUse,
  isActiveUse,
  saveUse,
  type BindingRecord,
  type UseRecord,
  type WorkspaceRecord,
} from './workspace-records.ts'
import { transaction } from './workspace-sqlite.ts'
import { now } from './workspace-platform.ts'
import { errorText } from './error-text.ts'

export type LeaseKind =
  | { readonly kind: 'ordinary' }
  | { readonly kind: 'execution'; readonly execution: WorkspaceExecution }
  | { readonly kind: 'native-file-write'; readonly withinUseId: WorkspaceId }
  | { readonly kind: 'orb-return'; readonly withinUseId: WorkspaceId }
  | {
      readonly kind: 'opaque'
      readonly withinUseId: WorkspaceId
      readonly execution: WorkspaceExecution
    }
export type GrantLease = LeaseKind & {
  readonly grant: WorkspaceGrant
  readonly repositoryId: WorkspaceId
  readonly useId: WorkspaceId
  gates?: PathGates
  released: boolean
}
export type ScopedLease = Extract<GrantLease, { readonly withinUseId: WorkspaceId }>
export const isScoped = (lease: GrantLease): lease is ScopedLease =>
  lease.kind === 'native-file-write' || lease.kind === 'orb-return' || lease.kind === 'opaque'
export interface WorkspaceSource {
  readonly repo: WorkspaceId
  readonly workspace: WorkspaceRecord
  readonly git: GitWorkspace
}
export interface CurrentSource extends WorkspaceSource {
  readonly binding: BindingRecord
}
export interface GateIntent {
  readonly repositoryId: WorkspaceId
  readonly workspaceId: WorkspaceId
  readonly path: string
  readonly writer: boolean
}
export type GateWorkspace = Pick<WorkspaceGrant, 'repositoryId' | 'workspaceId'>
export interface HeldPathGate extends GateIntent {
  readonly gates: PathGates
}
export interface PendingTransition {
  readonly handoff: WorkspaceHandoff
  readonly sourceRepositoryId: WorkspaceId
  readonly targetRepositoryId: WorkspaceId
  readonly targetBinding: BindingRecord
  readonly targetLease: GrantLease
  readonly previousWriteGrant: WorkspaceGrant | undefined
  phase: 'intent' | 'started' | 'confirmed' | 'cancelled' | 'unknown'
}
export interface ConversationState {
  readonly key: string
  readonly conversation: BoundConversation
  binding: BindingRecord
  repositoryId: WorkspaceId
  readonly leases: Map<WorkspaceId, GrantLease>
  readonly leaseAttachments: Map<WorkspaceId, Set<WorkspaceId>>
  readonly extraGates: HeldPathGate[]
  readonly deferredGateReleases: Map<string, GateWorkspace>
  readonly foreignTasks: Map<WorkspaceId, WorkspaceId>
  refs: number
  parked: boolean
  review?: string
  closing: boolean
  pending?: PendingTransition
  writeGrant?: WorkspaceGrant
  readonly incarnation: WorkspaceId
  readonly releaseConversation: () => void
}

export interface AttachmentHandle {
  readonly state: ConversationState
  readonly token: WorkspaceId
  assertOpen(): void
}

export const conversationWorkspaces = (state: ConversationState): ReadonlySet<WorkspaceId> =>
  new Set([
    state.binding.workspaceId,
    ...(state.pending === undefined ? [] : [state.pending.targetBinding.workspaceId]),
    ...[...state.leases.values()].map(lease => lease.grant.workspaceId),
    ...state.extraGates.map(held => held.workspaceId),
  ])

const assertPrunedLeaseSettled = (lease: GrantLease): void => {
  if (!lease.released && (lease.kind === 'execution' || lease.kind === 'opaque'))
    requireReview(`Dev lost track of an operation still running: ${lease.useId}`)
}

export const forgetPrunedLease = (state: ConversationState, lease: GrantLease): void => {
  lease.released = true
  state.leases.delete(lease.useId)
  state.leaseAttachments.delete(lease.useId)
}

const releaseQuiescentWorkspaceGates = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  workspace: GateWorkspace
): readonly unknown[] => {
  const matches = (repositoryId: WorkspaceId, workspaceId: WorkspaceId): boolean =>
    repositoryId === workspace.repositoryId && workspaceId === workspace.workspaceId
  const { pending } = state
  if (
    matches(state.repositoryId, state.binding.workspaceId) ||
    (pending !== undefined &&
      (matches(pending.sourceRepositoryId, pending.handoff.from.workspaceId) ||
        matches(pending.targetRepositoryId, pending.targetBinding.workspaceId)))
  )
    return []
  const leases = [...state.leases.values()].filter(lease =>
    matches(lease.repositoryId, lease.grant.workspaceId)
  )
  const pruned: GrantLease[] = []
  const quiescent = inDb(authority, workspace.repositoryId, db =>
    leases.every(lease => {
      const use = getUse(db, lease.useId)
      if (use === undefined) {
        assertPrunedLeaseSettled(lease)
        pruned.push(lease)
        return true
      }
      if (use.workspaceId !== workspace.workspaceId || use.incarnation !== state.incarnation)
        requireReview(`Dev lost track of the operation holding the lock: ${lease.useId}`)
      return !isActiveUse(use)
    })
  )
  if (!quiescent) return []
  const failures: unknown[] = []
  const released = (gates: PathGates): boolean => {
    try {
      releaseGates(gates)
      return true
    } catch (cause) {
      failures.push(cause)
      return false
    }
  }
  for (const lease of leases) {
    if (lease.gates !== undefined && released(lease.gates)) lease.gates = undefined
  }
  for (const lease of pruned) {
    if (lease.gates === undefined) forgetPrunedLease(state, lease)
  }
  for (let index = state.extraGates.length - 1; index >= 0; index--) {
    const held = state.extraGates[index]
    if (held !== undefined && matches(held.repositoryId, held.workspaceId) && released(held.gates))
      state.extraGates.splice(index, 1)
  }
  return failures
}

const gateWorkspaceKey = (workspace: GateWorkspace): string =>
  `${workspace.repositoryId}/${workspace.workspaceId}`

export const settleWorkspaceGates = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  workspace: GateWorkspace
): string | undefined => {
  const key = gateWorkspaceKey(workspace)
  state.deferredGateReleases.delete(key)
  const failures = releaseQuiescentWorkspaceGates(authority, state, workspace)
  if (failures.length === 0) return undefined
  state.deferredGateReleases.set(key, {
    repositoryId: workspace.repositoryId,
    workspaceId: workspace.workspaceId,
  })
  return `Dev could not close a checkout lock yet. It retries on the next checkout operation and at close: ${failures.map(errorText).join('; ')}`
}

export const retryDeferredGateReleases = (
  authority: WorkspaceAuthority,
  state: ConversationState
): string[] =>
  [...state.deferredGateReleases.values()].flatMap(workspace => {
    const warning = settleWorkspaceGates(authority, state, workspace)
    return warning === undefined ? [] : [warning]
  })

export const outgoingUses = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  sourceWorkspaceId: WorkspaceId,
  excludeUseId?: WorkspaceId
): { readonly lease: GrantLease; readonly use: UseRecord }[] => {
  const matching = [...state.leases.values()].filter(
    lease => lease.grant.workspaceId === sourceWorkspaceId && lease.useId !== excludeUseId
  )
  const leasesByRepo = new Map<WorkspaceId, GrantLease[]>()
  for (const lease of matching) {
    const group = leasesByRepo.get(lease.repositoryId)
    if (group === undefined) leasesByRepo.set(lease.repositoryId, [lease])
    else group.push(lease)
  }
  const usesByKey = new Map<string, UseRecord>()
  for (const [repositoryId, group] of leasesByRepo) {
    inDb(authority, repositoryId, db => {
      for (const lease of group) {
        const use = getUse(db, lease.useId)
        if (use !== undefined) usesByKey.set(`${repositoryId}/${lease.useId}`, use)
      }
    })
  }
  const result: { readonly lease: GrantLease; readonly use: UseRecord }[] = []
  for (const lease of matching) {
    const use = usesByKey.get(`${lease.repositoryId}/${lease.useId}`)
    if (use === undefined) {
      assertPrunedLeaseSettled(lease)
      if (lease.gates !== undefined) {
        releaseGates(lease.gates)
        lease.gates = undefined
      }
      forgetPrunedLease(state, lease)
      continue
    }
    result.push({ lease, use })
  }
  return result
}

export type UseSettlement = Pick<UseRecord, 'stage' | 'reason'>

export const settleDependentsFirst = (
  authority: WorkspaceAuthority,
  entries: readonly { readonly lease: GrantLease; readonly use: UseRecord }[],
  settlementOf: (use: UseRecord) => UseSettlement,
  dependentsReason: string,
  onFailure: (cause: unknown) => void = cause => {
    throw cause
  }
): void => {
  const pending: { readonly lease: GrantLease; readonly use: UseRecord }[] = []
  for (const entry of entries.toReversed()) {
    if (entry.use.stage === 'quiescent' || entry.use.stage === 'unknown') continue
    pending.push(entry)
  }
  let index = 0
  while (index < pending.length) {
    const first = pending[index]
    if (first === undefined) break
    const { repositoryId } = first.lease
    const batch = [first]
    index += 1
    while (index < pending.length) {
      const next = pending[index]
      if (next === undefined || next.lease.repositoryId !== repositoryId) break
      batch.push(next)
      index += 1
    }
    let aborted: { readonly cause: unknown } | undefined
    let txAborted = false
    try {
      inDb(authority, repositoryId, db =>
        transaction(db, () => {
          for (const { use } of batch) {
            let settlement: UseSettlement
            try {
              settlement = settlementOf(use)
            } catch (cause) {
              aborted = { cause }
              break
            }
            db.exec('SAVEPOINT settle_use')
            try {
              const dependents =
                settlement.stage === 'quiescent' ? activeDependentUses(db, use.id) : []
              const settled: UseSettlement =
                dependents.length === 0
                  ? settlement
                  : {
                      stage: 'unknown',
                      reason: `${dependentsReason}: ${dependents.map(dependent => dependent.id).join(', ')}`,
                    }
              saveUse(db, { ...use, ...settled, revision: use.revision + 1, updatedAt: now() })
              db.exec('RELEASE SAVEPOINT settle_use')
            } catch (cause) {
              try {
                db.exec('ROLLBACK TO SAVEPOINT settle_use')
                db.exec('RELEASE SAVEPOINT settle_use')
              } catch {
                txAborted = true
              }
              try {
                onFailure(cause)
              } catch (propagated) {
                aborted = { cause: propagated }
                break
              }
              if (txAborted) break
            }
          }
        })
      )
    } catch (cause) {
      if (aborted === undefined && !txAborted) onFailure(cause)
    }
    if (aborted !== undefined) throw aborted.cause
  }
}

export const assertNoLiveExecution = (
  authority: WorkspaceAuthority,
  state: ConversationState,
  source: { readonly workspaceId: WorkspaceId },
  action: string
): void => {
  const live = outgoingUses(authority, state, source.workspaceId).find(
    ({ use }) => use.execution !== undefined && use.stage !== 'quiescent' && use.stage !== 'unknown'
  )
  if (live !== undefined) {
    const { execution } = live.use
    const shell = execution !== undefined && isConversationShell(execution)
    const label = execution === undefined ? 'a process' : executionLabel(execution)
    const guidance = shell
      ? 'Wait for it, or ask the user to stop it; work cancel stops only background runs.'
      : 'Wait for it to finish, or call work cancel with that id.'
    blocked(`Cannot be ${action} while ${label} may still be running here. ${guidance}`)
  }
}
