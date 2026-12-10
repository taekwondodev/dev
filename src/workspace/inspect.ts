import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { inDb, validateWorkspaceIdentity, type WorkspaceAuthority } from './authority.ts'
import type { ReleaseDecider, WorkspaceHead, WorkspaceId, WorkspaceView } from './domain.ts'
import { incarnationHeld } from './gates.ts'
import { canonicalGitWorkspace, resolveGitDirs, worktreeHeads, workspaceHeadsFor } from './git.ts'
import {
  getAllReservations,
  getAllUseRowsForActiveWorkspaces,
  getAllWorkspaces,
  getTaskWorkspaces,
  getWorkspace,
  getReservation,
  confirmedReleases,
  getUse,
  getUseRows,
  isActiveUse,
  matchesVerifiedConfigStamp,
  openOperations,
  rememberConfigStamp,
  type OperationRecord,
  type ReleaseOperationRecord,
  type ReservationRecord,
  type UseRecord,
  type WorkspaceRecord,
} from './records.ts'
import { errorText } from '../core/error-text.ts'
import { instruction, pendingStage, releaseNext } from './labels.ts'
import { effectiveUid, hasErrorCode, lstatIfExists } from './platform.ts'

const logAvailability = (path: string): boolean | undefined => {
  try {
    const info = lstatSync(path)
    return (
      info.isFile() &&
      !info.isSymbolicLink() &&
      info.nlink === 1 &&
      info.uid === effectiveUid() &&
      (info.mode & 0o400) !== 0 &&
      realpathSync.native(path) === path
    )
  } catch (cause) {
    return hasErrorCode(cause, 'ENOENT') ? false : undefined
  }
}

export const checkoutMissing = (workspace: WorkspaceRecord): boolean => {
  if (workspace.origin !== 'pre-existing') return false
  try {
    return lstatIfExists(workspace.path) === undefined
  } catch {
    return false
  }
}

const MISSING_REASON = 'The checkout directory no longer exists.'

const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`)

export const assessWorkspace = (input: {
  readonly identityReason: string | undefined
  readonly missing: boolean
  readonly pending: { readonly id: string; readonly stage: string } | undefined
  readonly unresolved: boolean
  readonly unknown: readonly string[]
  readonly live: boolean
  readonly abandoned: () => readonly string[]
  readonly reserved: boolean
  readonly taskId?: string
}): Pick<WorkspaceView, 'outcome' | 'reason' | 'nextAction'> => {
  const operation =
    input.pending === undefined
      ? undefined
      : `Earlier operation ${input.pending.id}: ${pendingStage(input.pending.stage)}; checking does not redo it.`
  const taskId = input.reserved ? (input.taskId ?? '<taskId>') : undefined
  const abandoned = input.abandoned()
  const blockers = [
    ...(input.unknown.length > 0
      ? [`Dev could not confirm operations ${input.unknown.join(', ')} stopped.`]
      : []),
    ...(abandoned.length > 0
      ? [`Operations ${abandoned.join(', ')} of ended sessions may still be running.`]
      : []),
  ]
  const withBlockers = (reason: string): string => [reason, ...blockers].join(' ')
  if (input.missing && input.pending === undefined)
    return {
      outcome: 'review-required',
      reason: withBlockers(MISSING_REASON),
      nextAction: releaseNext(taskId),
    }
  if (input.identityReason !== undefined || input.unresolved)
    return {
      outcome: 'review-required',
      reason: withBlockers(
        [input.identityReason, operation]
          .filter(part => part !== undefined)
          .map(sentence)
          .join(' ') || 'An earlier operation may not have finished.'
      ),
      nextAction: instruction('Check what changed. Do not retry automatically.'),
    }
  if (blockers.length > 0)
    return {
      outcome: 'blocked',
      reason: [...(operation === undefined ? [] : [operation]), ...blockers].join(' '),
      nextAction: releaseNext(taskId, 'Do not write here or retry those operations.'),
    }
  if (input.live)
    return {
      outcome: 'active',
      reason: operation ?? 'A session or process is using this checkout.',
      nextAction: instruction('Wait until it is no longer in use.'),
    }
  if (input.reserved)
    return {
      outcome: 'paused',
      reason: operation ?? 'Checkout kept for this task.',
      nextAction: instruction('Select the task and checkout to resume.'),
    }
  return {
    outcome: 'idle',
    reason: operation ?? 'No task holds this checkout.',
    nextAction: instruction('Select or create a task before requesting write access.'),
  }
}

const stillActive = (db: DatabaseSync, useId: WorkspaceId): boolean => {
  const current = getUse(db, useId)
  return current !== undefined && isActiveUse(current)
}
export const abandonedUseIds = (
  authority: WorkspaceAuthority,
  db: DatabaseSync,
  uses: readonly UseRecord[]
): readonly WorkspaceId[] => {
  const heldByIncarnation = new Map<WorkspaceId, boolean>()
  const isHeld = (incarnation: WorkspaceId): boolean => {
    const cached = heldByIncarnation.get(incarnation)
    if (cached !== undefined) return cached
    const live = incarnationHeld(authority.paths, incarnation)
    heldByIncarnation.set(incarnation, live)
    return live
  }
  return uses
    .filter(use => isActiveUse(use) && !isHeld(use.incarnation) && stillActive(db, use.id))
    .map(use => use.id)
}

const LISTED_PATHS = 5
export const sampledPaths = (paths: readonly string[]): string =>
  `${paths.slice(0, LISTED_PATHS).join(', ')}${paths.length > LISTED_PATHS ? ', …' : ''}`

const DECIDER_TEXT: Record<ReleaseDecider, string> = {
  user: 'By dev workspace release',
  quit: 'By cleanup at quit',
  allocation: 'By cleanup before creating a worktree',
  'orb-recovery': 'By the orb recovery at dev --orb startup',
  'orb-start': 'By the failed dev --orb start that kept it',
  admission: 'By allowing a write before the first commit',
}

const receiptView = (
  repositoryId: WorkspaceId,
  workspace: WorkspaceRecord,
  release: ReleaseOperationRecord
): WorkspaceView => {
  const removed = workspace.status === 'removed'
  return {
    repositoryId,
    taskId: release.taskId,
    reservationId: release.reservationId,
    workspaceId: workspace.id,
    path: workspace.path,
    origin: workspace.origin,
    outcome: release.effect === 'remove-worktree' ? 'removed' : 'released',
    reason: `${DECIDER_TEXT[release.decider]}: ${release.result ?? (removed ? 'Removed.' : 'Checkout freed for other work.')}`,
    nextAction: instruction(
      removed
        ? 'Do not resume a conversation into this path; start from an existing checkout with dev --cwd PATH.'
        : 'Select or create a task before writing here.'
    ),
    uses: [],
    pending: [],
  }
}

type PendingOperation = WorkspaceView['pending'][number]

export interface WorkspaceStanding extends Pick<
  WorkspaceView,
  'outcome' | 'reason' | 'nextAction'
> {
  readonly missing: boolean
  readonly pending: readonly PendingOperation[]
}

export const workspaceStanding = (
  authority: WorkspaceAuthority,
  db: DatabaseSync,
  workspace: WorkspaceRecord,
  reserved: boolean,
  uses: readonly UseRecord[],
  taskId?: string,
  knownOpenOperations?: readonly OperationRecord[]
): WorkspaceStanding => {
  const pending = (knownOpenOperations ?? openOperations(db, workspace.id)).map(value => ({
    id: value.id,
    kind: value.kind,
    stage: value.phase,
  }))
  const missing = checkoutMissing(workspace)
  let identityReason: string | undefined = missing ? MISSING_REASON : undefined
  if (!missing)
    try {
      validateWorkspaceIdentity(authority, workspace)
    } catch (cause) {
      identityReason = errorText(cause)
    }
  return {
    ...assessWorkspace({
      identityReason,
      missing,
      pending: pending[0],
      unresolved: pending.some(operation => operation.stage !== 'intent'),
      unknown: uses.filter(use => use.stage === 'unknown').map(use => use.id),
      live: uses.some(use => isActiveUse(use)),
      abandoned: () => abandonedUseIds(authority, db, uses),
      reserved,
      ...(taskId === undefined ? {} : { taskId }),
    }),
    missing,
    pending,
  }
}

export const lastUsedAt = (
  reservation: ReservationRecord | undefined,
  uses: readonly UseRecord[]
): number | undefined => {
  const times = [
    ...(reservation === undefined ? [] : [reservation.createdAt]),
    ...uses.map(use => use.updatedAt),
  ]
  return times.length === 0 ? undefined : Math.max(...times)
}

export const repositoryHeads = (commonPath: string): ReadonlyMap<string, WorkspaceHead> => {
  try {
    return worktreeHeads(commonPath)
  } catch {
    return new Map()
  }
}

const resolveRepositoryForCwd = (
  authority: WorkspaceAuthority,
  cwd: string
): WorkspaceId | undefined => {
  if (isAbsolute(cwd)) {
    try {
      const resolvedCwd = realpathSync.native(cwd)
      const dirs = resolveGitDirs(resolvedCwd)
      if (dirs !== undefined) {
        const record = authority.findRepositoryByCommonPath(dirs.commonPath)
        if (
          record !== undefined &&
          matchesVerifiedConfigStamp(
            resolvedCwd,
            dirs.commonPath,
            dirs.gitAdminPath,
            record.objectFormat
          )
        )
          return record.id
      }
    } catch {}
  }
  const git = canonicalGitWorkspace(cwd)
  rememberConfigStamp(git)
  return authority.findRepository(git)
}

export const inspectWorkspaces = (
  authority: WorkspaceAuthority,
  input: { readonly cwd?: string; readonly taskId?: WorkspaceId }
): readonly WorkspaceView[] => {
  const namespace = authority.existingNamespaceId()
  if (namespace === undefined) return []
  let repositoryFilter: WorkspaceId | undefined
  if (input.cwd !== undefined) {
    repositoryFilter = resolveRepositoryForCwd(authority, input.cwd)
    if (repositoryFilter === undefined) return []
  }
  let repositories: readonly { readonly id: WorkspaceId; readonly commonPath: string }[]
  if (repositoryFilter !== undefined) {
    repositories = authority
      .listRepositories()
      .filter(repository => repository.id === repositoryFilter)
  } else if (input.taskId === undefined) {
    repositories = authority.listRepositories()
  } else {
    const taskRepoIds = new Set(authority.repositoriesForTask(input.taskId))
    repositories =
      taskRepoIds.size === 0
        ? authority.listRepositories()
        : authority.listRepositories().filter(repository => taskRepoIds.has(repository.id))
  }
  const views: WorkspaceView[] = []
  const visibleOperationIds = new Set<string>()
  for (const repository of repositories) {
    inDb(authority, repository.id, db => {
      const bulk = input.taskId === undefined
      const workspaces = bulk ? getAllWorkspaces(db) : getTaskWorkspaces(db, input.taskId)
      const allOpen = openOperations(db)
      const opsByWorkspace = new Map<WorkspaceId, OperationRecord[]>()
      for (const operation of allOpen) {
        const list = opsByWorkspace.get(operation.workspaceId)
        if (list === undefined) opsByWorkspace.set(operation.workspaceId, [operation])
        else list.push(operation)
      }
      const reservations = bulk && workspaces.length > 0 ? getAllReservations(db) : undefined
      const usesByWorkspace =
        bulk && workspaces.length > 0 ? getAllUseRowsForActiveWorkspaces(db) : undefined
      const present = new Set<string>()
      const pendingViews: {
        readonly workspace: WorkspaceRecord
        readonly reservation: ReservationRecord | undefined
        readonly uses: readonly UseRecord[]
        readonly standing: WorkspaceStanding
      }[] = []
      for (const workspace of workspaces) {
        const { id } = workspace
        present.add(id)
        const reservation =
          reservations === undefined ? getReservation(db, id) : reservations.get(id)
        if (input.taskId !== undefined && reservation?.taskId !== input.taskId) continue

        if (workspace.status === 'removed') continue
        const uses =
          usesByWorkspace === undefined ? getUseRows(db, id) : (usesByWorkspace.get(id) ?? [])
        const standing = workspaceStanding(
          authority,
          db,
          workspace,
          reservation !== undefined,
          uses,
          reservation?.taskId,
          opsByWorkspace.get(id) ?? []
        )
        for (const operation of standing.pending) visibleOperationIds.add(operation.id)
        pendingViews.push({ workspace, reservation, uses, standing })
      }
      let heads: ReadonlyMap<string, WorkspaceHead> = new Map()
      if (pendingViews.length > 0) {
        try {
          heads = workspaceHeadsFor(
            repository.commonPath,
            pendingViews.map(({ workspace }) => ({
              path: workspace.path,
              gitAdminPath: workspace.gitAdminPath,
            }))
          )
        } catch {
          heads = repositoryHeads(repository.commonPath)
        }
      }
      for (const { workspace, reservation, uses, standing } of pendingViews) {
        const { outcome, reason, nextAction, missing, pending } = standing
        const head = heads.get(workspace.path)
        const usedAt = lastUsedAt(reservation, uses)
        views.push({
          repositoryId: repository.id,
          ...(reservation === undefined
            ? {}
            : { taskId: reservation.taskId, reservationId: reservation.id }),
          workspaceId: workspace.id,
          path: workspace.path,
          origin: workspace.origin,
          outcome,
          reason,
          nextAction,
          ...(missing ? { directoryMissing: true } : {}),
          ...(head === undefined ? {} : { head }),
          ...(usedAt === undefined ? {} : { lastUsedAt: usedAt }),
          uses: uses.map(use => ({
            id: use.id,
            access: use.access,
            stage: use.stage,
            effect: use.effect,
            path: use.operationPath,
            reason: use.reason,
            execution: use.execution,
            logsAvailable:
              use.execution?.logs === undefined ? undefined : logAvailability(use.execution.logs),
          })),
          pending,
        })
      }
      if (input.taskId !== undefined)
        for (const operation of confirmedReleases(db, input.taskId)) {
          if (views.some(view => view.workspaceId === operation.workspaceId)) continue
          const workspace = getWorkspace(db, operation.workspaceId)
          if (workspace === undefined) continue
          views.push(receiptView(repository.id, workspace, operation))
        }
      const orphanOperations = allOpen.filter(
        operation =>
          !present.has(operation.workspaceId) &&
          !visibleOperationIds.has(operation.id) &&
          (input.taskId === undefined || operation.taskId === input.taskId)
      )
      for (const operation of orphanOperations) {
        visibleOperationIds.add(operation.id)
        views.push({
          repositoryId: repository.id,
          taskId: operation.taskId,
          workspaceId: operation.workspaceId,
          path: operation.targetPath,
          origin: 'managed',
          outcome: 'review-required',
          reason: `No usable checkout after operation ${operation.id} (${pendingStage(operation.phase)}).`,
          nextAction:
            operation.kind === 'allocation'
              ? releaseNext(
                  operation.taskId,
                  'Do not retry or use it; releasing the task also deletes what Git created of it.'
                )
              : instruction(
                  'Check what Git changed. Do not retry or use the checkout; the user must resolve it.'
                ),
          uses: [],
          pending: [{ id: operation.id, kind: operation.kind, stage: operation.phase }],
          reservationId: operation.reservationId,
        })
      }
    })
  }
  return views
}
