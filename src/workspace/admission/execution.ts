import { inDb, validateWorkspaceIdentity, type WorkspaceAuthority } from '../authority.ts'
import {
  isScoped,
  retryDeferredGateReleases,
  settleWorkspaceGates,
  type AttachmentHandle,
  type GrantLease,
} from '../conversation.ts'
import {
  blocked,
  invalid,
  requireReview,
  sameExecution,
  type WorkspaceExecutionFact,
  type WorkspaceExecutionReport,
  type WorkspaceGrant,
} from '../domain.ts'
import { checkoutUseStage } from '../labels.ts'
import { assertDestinationUnchanged } from '../paths.ts'
import { now } from '../platform.ts'
import {
  assertWithinLiveInDb,
  getUse,
  saveUse,
  type UseRecord,
  type WorkspaceRecord,
} from '../records.ts'
import { transaction } from '../sqlite.ts'
import { grantRecords } from './grants.ts'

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
  if (lease.kind === 'native-file-write') {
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
          const valid =
            fact.tracking === 'process'
              ? current.stage === 'spawned'
              : (fact.tracking === 'in-process' || fact.tracking === 'rpc') &&
                current.stage === 'launch-intent'
          if (!valid) requireReview(`Dev must verify the process before letting code run`)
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
  lease: Extract<GrantLease, { readonly kind: 'native-file-write' }>,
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
