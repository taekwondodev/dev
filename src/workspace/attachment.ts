import { realpathSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  inDb,
  findBinding,
  registerWorkspace,
  validateWorkspaceIdentity,
  type WorkspaceAuthority,
} from './authority.ts'
import {
  settleDependentsFirst,
  type AttachmentHandle,
  type ConversationState,
} from './conversation.ts'
import {
  blocked,
  invalid,
  requireReview,
  type BoundConversation,
  CanonicalSessionFile,
  type WorkspaceConversation,
  type WorkspaceId,
  type WorkspaceSelection,
} from './domain.ts'
import {
  acquirePathGates,
  acquireConversationPresenceAsync,
  MOMENTARY_HOLD_WAIT_MS,
  conversationIdentity,
  releaseGates,
} from './runtime-coordination.ts'
import { canonicalGitWorkspace } from './git.ts'
import { canonicalPathSlot, conversationFileSlot, isWithin } from './paths.ts'
import {
  assertNoUnresolvedRelease,
  getWorkspace,
  getBinding,
  putBinding,
  getUse,
  saveUse,
  getOperation,
  saveOperation,
  getActiveUseRows,
  type BindingRecord,
  type UseRecord,
} from './records.ts'
import { transaction } from './sqlite.ts'
import { now, hash, lstatIfExists } from './platform.ts'
import { resolveSelection } from './transitions.ts'
import { missingCheckoutText } from './labels.ts'
import { settleEndedSessionUses } from './inspect.ts'

export const conversationRecordFromCanonical = (input: {
  readonly sessionId: string
  readonly sessionFile: string
  readonly dataHome: string
}): {
  readonly conversation: BoundConversation
  readonly key: string
  readonly identity: string
} => {
  const conversation = {
    sessionId: input.sessionId,
    sessionFile: CanonicalSessionFile.make(input.sessionFile),
    dataHome: input.dataHome,
  }
  return {
    conversation,
    key: hash(JSON.stringify(conversation)),
    identity: conversationIdentity(conversation),
  }
}

export const conversationRecord = (
  input: WorkspaceConversation
): {
  readonly conversation: BoundConversation
  readonly key: string
  readonly identity: string
} => {
  const sessionPath = resolve(input.sessionFile)
  const sessionInfo = lstatIfExists(sessionPath)
  if (sessionInfo !== undefined && (!sessionInfo.isFile() || sessionInfo.isSymbolicLink()))
    requireReview(`Conversation file is not a regular file: ${sessionPath}`)
  const sessionFile = conversationFileSlot(sessionPath, sessionInfo)
  const dataHome = realpathSync.native(resolve(input.dataHome))
  if (!statSync(dataHome).isDirectory())
    invalid(`Conversation data home is not a directory: ${dataHome}`)
  return conversationRecordFromCanonical({ sessionId: input.sessionId, sessionFile, dataHome })
}

const CHECKOUT_CHANGED_DURING_RECOVERY = 'The checkout changed during recovery'

export const attachConversation = async (
  authority: WorkspaceAuthority,
  states: Map<string, ConversationState>,
  input: {
    conversation: WorkspaceConversation
    cwd: string
    selection?: WorkspaceSelection
  }
): Promise<{
  readonly state: ConversationState
  readonly targetOperationId?: WorkspaceId
}> => {
  authority.initialize()
  const normalized = conversationRecord(input.conversation)
  const live = states.get(normalized.key)
  if (live !== undefined) {
    const { pending } = live
    if (pending !== undefined) {
      const selected = input.selection
      const selectionMatches =
        selected === undefined ||
        (selected.taskId === pending.handoff.target.taskId &&
          selected.workspaceId === pending.handoff.target.workspaceId)
      if (selectionMatches && canonicalPathSlot(input.cwd) === pending.handoff.target.checkout)
        return { state: live, targetOperationId: pending.handoff.operationId }
      requireReview('The checkout switch can only reopen its selected destination')
    }
    if (input.selection !== undefined) {
      const selection = resolveSelection(authority, input.selection)
      if (
        selection.repo === live.repositoryId &&
        selection.workspace.id === live.binding.workspaceId &&
        selection.reservation.taskId === live.binding.taskId
      )
        return { state: live }
      requireReview(
        'This conversation already works in another checkout and has no switch to the selected one pending. Nothing changed.'
      )
    }
    return { state: live }
  }

  const presence = await acquireConversationPresenceAsync(
    authority.paths,
    normalized.identity,
    MOMENTARY_HOLD_WAIT_MS
  )
  try {
    const { repoId, binding, checkout } = authority.withHandles(() => {
      let previous = findBinding(authority, normalized.key)
      const pendingOperationId = previous?.binding.pendingOperationId
      if (previous !== undefined && pendingOperationId !== undefined) {
        if (!retireUnstartedTransition(authority, pendingOperationId))
          requireReview(
            `The last checkout switch may not have finished. Dev cannot reopen this conversation safely; its history is unchanged`
          )
        const { repo } = previous
        const kept = inDb(authority, repo, db =>
          transaction(db, () => {
            const current = getBinding(db, normalized.key, repo)
            if (current === undefined || current.pendingOperationId !== pendingOperationId)
              requireReview('The checkout changed while cancelling the switch')
            const withdrawn = { ...current, pendingOperationId: undefined }
            putBinding(db, withdrawn, repo)
            return withdrawn
          })
        )
        previous = { repo, binding: kept }
      }
      if (input.selection !== undefined) {
        const selected = resolveSelection(authority, input.selection)
        validateWorkspaceIdentity(authority, selected.workspace)
        settleEndedSessionUses(authority, selected.repo, [selected.workspace.id])
        ensureNoUnresolvedUse(authority, selected.repo, selected.workspace.id)
        const probe = acquirePathGates(authority.paths, selected.workspace.path, 'writer')
        releaseGates(probe)
        const nextBinding: BindingRecord = {
          key: normalized.key,
          conversation: normalized.conversation,
          taskId: selected.reservation.taskId,
          workspaceId: selected.workspace.id,
          cwd: selectionCwd(selected.workspace.path, input.cwd, input.selection.preserveCwd),
          revision: (previous?.binding.revision ?? -1) + 1,
        }
        inDb(authority, selected.repo, db =>
          transaction(db, () => {
            if (previous !== undefined) {
              const current = getBinding(db, normalized.key, previous.repo)
              if (current === undefined || current.revision !== previous.binding.revision)
                requireReview(CHECKOUT_CHANGED_DURING_RECOVERY)
              if (previous.repo !== selected.repo) {
                putBinding(
                  db,
                  { ...current, superseded: true, pendingOperationId: undefined },
                  previous.repo
                )
              }
            }
            putBinding(db, nextBinding, selected.repo)
          })
        )
        return { repoId: selected.repo, binding: nextBinding, checkout: selected.workspace.path }
      }
      if (previous === undefined) {
        const git = canonicalGitWorkspace(input.cwd)
        const nextRepoId = authority.registerRepository(git)
        const workspace = registerWorkspace(authority, nextRepoId, git)
        const actualCwd = realpathSync.native(resolve(input.cwd))
        if (!isWithin(workspace.path, actualCwd))
          invalid(`Conversation cwd is outside its Git checkout: ${input.cwd}`)
        const nextBinding: BindingRecord = {
          key: normalized.key,
          conversation: normalized.conversation,
          workspaceId: workspace.id,
          cwd: actualCwd,
          revision: 0,
        }
        inDb(authority, nextRepoId, db =>
          transaction(db, () => putBinding(db, nextBinding, nextRepoId))
        )
        return { repoId: nextRepoId, binding: nextBinding, checkout: workspace.path }
      }
      const nextRepoId = previous.repo
      const nextBinding = previous.binding
      const workspace = inDb(authority, nextRepoId, db => getWorkspace(db, nextBinding.workspaceId))
      if (workspace === undefined) requireReview(missingCheckoutText(nextBinding.workspaceId))
      if (workspace.status === 'removed')
        requireReview(
          `This conversation's checkout was removed and will not be recreated: ${workspace.path}`
        )
      if (lstatIfExists(workspace.path) === undefined)
        requireReview(
          `This conversation's checkout is gone and will not be recreated: ${workspace.path}`
        )
      validateWorkspaceIdentity(authority, workspace)
      inDb(authority, nextRepoId, db => assertNoUnresolvedRelease(db, workspace.id))
      if (lstatIfExists(nextBinding.cwd)?.isDirectory() !== true)
        requireReview(`The working directory is gone and will not be recreated: ${nextBinding.cwd}`)
      return { repoId: nextRepoId, binding: nextBinding, checkout: workspace.path }
    })
    const state: ConversationState = {
      key: normalized.key,
      conversation: normalized.conversation,
      binding,
      checkout,
      repositoryId: repoId,
      leases: new Map(),
      leaseAttachments: new Map(),
      deferredGateReleases: new Map(),
      foreignTasks: new Map(),
      refs: 0,
      parked: false,
      closing: false,
      incarnation: presence.incarnation,
      releaseConversation: presence.release,
    }
    states.set(normalized.key, state)
    return { state }
  } catch (cause) {
    presence.release()
    throw cause
  }
}

const retireUnstartedTransition = (
  authority: WorkspaceAuthority,
  operationId: WorkspaceId
): boolean => {
  for (const repository of authority.listRepositories()) {
    const existing = inDb(authority, repository.id, db => getOperation(db, operationId))
    if (existing === undefined) continue
    let withdrawn = existing.phase === 'cancelled'
    if (existing.phase === 'intent' && existing.kind !== 'release') {
      inDb(authority, repository.id, db =>
        transaction(db, () => {
          const operation = getOperation(db, operationId)
          if (operation?.phase === 'cancelled') withdrawn = true
          if (
            operation === undefined ||
            operation.phase !== 'intent' ||
            operation.kind === 'release'
          )
            return
          withdrawn = true
          for (const use of getActiveUseRows(db, operation.workspaceId))
            if (
              use.acquisitionId === operation.acquisitionId &&
              use.execution === undefined &&
              use.effect === undefined &&
              use.stage === 'authorized'
            )
              saveUse(db, {
                ...use,
                stage: 'quiescent',
                reason: 'superseded-by-explicit-recovery-before-host-transition',
                revision: use.revision + 1,
                updatedAt: now(),
              })
          saveOperation(db, {
            ...operation,
            phase: 'cancelled',
            result: 'Superseded by an explicit recovery selection before the host acted.',
          })
        })
      )
    }
    return withdrawn
  }
  return false
}

const selectionCwd = (
  workspacePath: string,
  cwd: string,
  preserveCwd: boolean | undefined
): string => {
  if (preserveCwd !== true) return workspacePath
  if (lstatIfExists(cwd)?.isDirectory() !== true) return workspacePath
  const actual = realpathSync.native(resolve(cwd))
  return isWithin(workspacePath, actual) ? actual : workspacePath
}

const isBlockingUse = (use: UseRecord): boolean => use.access === 'write' || use.stage === 'unknown'

const ensureNoUnresolvedUse = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  workspaceIdValue: WorkspaceId
): void => {
  const active = inDb(authority, repo, db => getActiveUseRows(db, workspaceIdValue)).filter(
    isBlockingUse
  )
  if (active.length > 0)
    blocked(`Dev cannot confirm prior use stopped, so it cannot resume: ${workspaceIdValue}`)
  inDb(authority, repo, db => assertNoUnresolvedRelease(db, workspaceIdValue))
}

export const assertCanContinue = (
  authority: WorkspaceAuthority,
  attachment: AttachmentHandle
): void => {
  attachment.assertOpen()
  const { state } = attachment
  if (state.review !== undefined) requireReview(state.review)
  if (state.closing) blocked('This conversation is closing its checkout access')
  if (state.parked || state.pending !== undefined)
    blocked('This conversation is switching checkouts')
  const { taskId, workspaceId } = state.binding
  if (taskId === undefined) return
  const selected = resolveSelection(authority, { taskId, workspaceId })
  validateWorkspaceIdentity(authority, selected.workspace)
  settleEndedSessionUses(authority, selected.repo, [selected.workspace.id])
  const blocking = inDb(authority, selected.repo, db => {
    assertNoUnresolvedRelease(db, selected.workspace.id)
    return getActiveUseRows(db, selected.workspace.id).filter(
      use => use.stage === 'unknown' || (use.access === 'write' && !state.leases.has(use.id))
    )
  })
  if (blocking.length > 0)
    blocked(
      `Dev cannot confirm prior use stopped, so it cannot continue this task: ${selected.workspace.id}`
    )
  const holdsWriterGate = [...state.leases.values()].some(
    lease =>
      !lease.released &&
      lease.repositoryId === selected.repo &&
      lease.grant.workspaceId === selected.workspace.id &&
      lease.gates?.writer !== undefined
  )
  if (!holdsWriterGate) {
    const probe = acquirePathGates(authority.paths, selected.workspace.path, 'writer')
    releaseGates(probe)
  }
}

export const settleClosingState = (
  authority: WorkspaceAuthority,
  state: ConversationState
): void => {
  state.closing = true
  try {
    const preserved = state.pending?.targetLease.useId
    const leases = [...state.leases.values()]
    const useIdsByRepo = new Map<WorkspaceId, WorkspaceId[]>()
    for (const lease of leases) {
      if (lease.useId === preserved) continue
      const ids = useIdsByRepo.get(lease.repositoryId)
      if (ids === undefined) useIdsByRepo.set(lease.repositoryId, [lease.useId])
      else ids.push(lease.useId)
    }
    const usesByKey = new Map<string, UseRecord>()
    for (const [repositoryId, useIds] of useIdsByRepo) {
      try {
        inDb(authority, repositoryId, db => {
          for (const useId of useIds) {
            try {
              const use = getUse(db, useId)
              if (use !== undefined) usesByKey.set(`${repositoryId}/${useId}`, use)
            } catch {}
          }
        })
      } catch {}
    }
    const closing = leases.flatMap(lease => {
      if (lease.useId === preserved) return []
      const use = usesByKey.get(`${lease.repositoryId}/${lease.useId}`)
      return use === undefined ? [] : [{ lease, use }]
    })

    settleDependentsFirst(
      authority,
      closing,
      use =>
        use.stage === 'authorized'
          ? {
              stage: 'quiescent',
              reason: 'attachment-closed-before-operation-boundary',
            }
          : {
              stage: 'unknown',
              reason: 'attachment-closed-without-authoritative-operation-cessation',
            },
      'attachment-closed-while-dependent-scoped-operations-were-live',
      () => {}
    )
    for (const lease of leases.toReversed()) {
      if (lease.gates !== undefined) {
        try {
          releaseGates(lease.gates)
        } catch {}
        lease.gates = undefined
      }
      if (lease.useId !== preserved) lease.released = true
    }
    state.deferredGateReleases.clear()
  } finally {
    state.closing = false
  }
}
