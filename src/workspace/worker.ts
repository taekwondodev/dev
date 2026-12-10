import '../core/compile-cache-adoption.ts'
import { realpathSync } from 'node:fs'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import * as Option from 'effect/Option'
import {
  authorizeOperation,
  authorizeScopedWithin,
  authorizeWriter,
  isolateWorkspace,
  reportExecutionFact,
  validateDurableGrant,
  type AdmittedOperation,
} from './admission.ts'
import { assertCanContinue } from './attachment.ts'
import type { AllocationSweep } from './allocation.ts'
import { inDb, type WorkspaceAuthority } from './authority.ts'
import { defaultAuthorityRoot } from './authority-root.ts'
import { conversationWorkspaces } from './conversation.ts'
import {
  attachmentClosed,
  invalid,
  sameBinding,
  WorkspaceError,
  type ScopedContinuation,
  type SweepReceipt,
  type SweepRequest,
  type SweepRow,
  type WorkspaceBinding,
  type WorkspaceId,
  type WriterAdmission,
} from './domain.ts'
import { WorkspaceEngine, type EngineAttachment } from './engine.ts'
import { inspectWorkspaces } from './inspect.ts'
import {
  decodeWorkspaceWorkerData,
  decodeWorkspaceParentMessage,
  decodeWorkspaceRpcInput,
  type WorkspaceRpcInput,
  type WorkspaceRpcOperation,
  type WorkspaceRpcResults,
  type WorkspaceWorkerMessage,
} from './protocol.ts'
import { performHandoff, selectWorkspace } from './transitions.ts'
import type * as Branch from './branch.ts'
import type * as Evidence from './evidence.ts'
import type * as EvidenceRecords from './evidence-records.ts'
import type * as Release from './release.ts'
import { canonicalGitWorkspace, resolveGitDirs, resolveIdentityGit } from './git.ts'
import { getWorkspace, matchesVerifiedConfigStamp, rememberConfigStamp } from './records.ts'
import { errorText } from '../core/error-text.ts'
import { now } from './platform.ts'

const MAX_ATTACHMENTS = 256
const port = parentPort

interface CallbackWaiter {
  readonly resolve: (outcome: 'confirmed' | 'cancelled') => void
  readonly reject: (cause: unknown) => void
}

const outcomeOf = (cause: unknown): WorkspaceError['outcome'] =>
  cause instanceof WorkspaceError ? cause.outcome : 'unavailable'
const send = (message: WorkspaceWorkerMessage): void => {
  if (port === null) throw new Error('The dev checkout service thread has no parent port')
  port.postMessage(message)
}
const failResponse = (id: number, cause: unknown): void => {
  send({ id, ok: false, outcome: outcomeOf(cause), message: errorText(cause) })
}

const startEngine = (): WorkspaceEngine | undefined => {
  try {
    let data
    try {
      data = decodeWorkspaceWorkerData(workerData)
    } catch {
      throw new WorkspaceError({
        outcome: 'invalid',
        message: 'Dev could not start checkout support: invalid settings',
      })
    }
    resolveIdentityGit()
    const started = new WorkspaceEngine(data.root ?? defaultAuthorityRoot())
    send({ type: 'ready' })
    setImmediate(() => {
      try {
        started.warm()
      } catch {}
    })
    return started
  } catch (cause) {
    send({ type: 'startup-failure', outcome: outcomeOf(cause), message: errorText(cause) })
    port?.close()
    return undefined
  }
}

interface RpcReply {
  readonly op: WorkspaceRpcOperation
  readonly value: unknown
}
const replyTo = <K extends WorkspaceRpcOperation>(
  op: K,
  value: WorkspaceRpcResults[K]
): RpcReply => ({ op, value })

const engine = port === null ? undefined : startEngine()

let loadedBranch: typeof Branch | undefined
let loadedEvidence: typeof Evidence | undefined
let loadedEvidenceRecords: typeof EvidenceRecords | undefined
let loadedRelease: typeof Release | undefined
let branchModule: Promise<typeof Branch> | undefined
let evidenceModule: Promise<typeof Evidence> | undefined
let evidenceRecordsModule: Promise<typeof EvidenceRecords> | undefined
let releaseModule: Promise<typeof Release> | undefined

const loadBranch = (): Promise<typeof Branch> => {
  if (loadedBranch !== undefined) return Promise.resolve(loadedBranch)
  branchModule ??= import('./branch.ts').then(
    loaded => {
      loadedBranch = loaded
      return loaded
    },
    (cause: unknown) => {
      branchModule = undefined
      throw cause
    }
  )
  return branchModule
}
const loadEvidence = (): Promise<typeof Evidence> => {
  if (loadedEvidence !== undefined) return Promise.resolve(loadedEvidence)
  evidenceModule ??= import('./evidence.ts').then(
    loaded => {
      loadedEvidence = loaded
      return loaded
    },
    (cause: unknown) => {
      evidenceModule = undefined
      throw cause
    }
  )
  return evidenceModule
}
const loadEvidenceRecords = (): Promise<typeof EvidenceRecords> => {
  if (loadedEvidenceRecords !== undefined) return Promise.resolve(loadedEvidenceRecords)
  evidenceRecordsModule ??= import('./evidence-records.ts').then(
    loaded => {
      loadedEvidenceRecords = loaded
      return loaded
    },
    (cause: unknown) => {
      evidenceRecordsModule = undefined
      throw cause
    }
  )
  return evidenceRecordsModule
}
const loadRelease = (): Promise<typeof Release> => {
  if (loadedRelease !== undefined) return Promise.resolve(loadedRelease)
  releaseModule ??= import('./release.ts').then(
    loaded => {
      loadedRelease = loaded
      return loaded
    },
    (cause: unknown) => {
      releaseModule = undefined
      throw cause
    }
  )
  return releaseModule
}

const readersUntil = (evidence: typeof Evidence, deadline: number): Release.EvidenceReaders => ({
  github: evidence.makeGitHubReader(undefined, Math.max(0, deadline - now())),
})

const needsReleaseAndEvidence = (request: WorkspaceRpcInput): boolean =>
  request.op === 'authorize-writer' ||
  request.op === 'isolate' ||
  request.op === 'check' ||
  request.op === 'sweep' ||
  (request.op === 'authorize' &&
    (request.operation.kind === 'write' || request.operation.kind === 'delegated-write'))

const needsReleaseOnly = (request: WorkspaceRpcInput): boolean =>
  request.op === 'release' ||
  request.op === 'release-pre-existing' ||
  request.op === 'settle-orb-presence' ||
  request.op === 'withdraw-orb-presence'

const needsEvidenceRecords = (request: WorkspaceRpcInput): boolean =>
  request.op === 'record-target' || request.op === 'record-publication'

const needsBranch = (request: WorkspaceRpcInput): boolean => request.op === 'write-branch'

const repositoryOf = (authority: WorkspaceAuthority, workspaceId: WorkspaceId): WorkspaceId => {
  const indexed = authority.repositoryForWorkspace(workspaceId)
  if (
    indexed !== undefined &&
    inDb(authority, indexed, db => getWorkspace(db, workspaceId) !== undefined)
  )
    return indexed
  let failure: Error | undefined
  for (const repository of authority.listRepositories()) {
    try {
      if (inDb(authority, repository.id, db => getWorkspace(db, workspaceId) !== undefined)) {
        authority.tryIndexWorkspace(repository.id, workspaceId)
        return repository.id
      }
    } catch (cause) {
      failure ??= cause instanceof Error ? cause : new Error(errorText(cause))
    }
  }
  if (failure !== undefined) throw failure
  return invalid(`Dev has no saved checkout ${workspaceId}`)
}

const registeredRepositoryOf = (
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
  try {
    const git = canonicalGitWorkspace(cwd)
    rememberConfigStamp(git)
    return authority.findRepository(git)
  } catch {
    return undefined
  }
}

const sweepAtClose = async (
  authority: WorkspaceAuthority,
  request: SweepRequest,
  sentAt: number,
  release: typeof Release,
  evidence: typeof Evidence
): Promise<SweepReceipt> => {
  const deadline = release.sweepDeadline(request.moment, sentAt)
  const repositories = new Set([repositoryOf(authority, request.anchorWorkspaceId)])
  for (const cwd of request.delegatedCwds) {
    const repository = registeredRepositoryOf(authority, cwd)
    if (repository !== undefined) repositories.add(repository)
  }
  const commonPaths = new Map(
    authority.listRepositories().map(repository => [repository.id, repository.commonPath])
  )
  const readers = readersUntil(evidence, deadline)
  const rows: SweepRow[] = []
  for (const repositoryId of repositories) {
    try {
      const receipt = await release.sweepRepositoryAtClose(
        authority,
        { repositoryId, moment: request.moment, deadline, occupiedPaths: request.occupiedPaths },
        readers
      )
      rows.push(...receipt.rows)
    } catch (cause) {
      rows.push({
        kind: 'sweep-failure',
        reason: `Automatic cleanup could not check ${commonPaths.get(repositoryId) ?? repositoryId}; nothing was released: ${errorText(cause)}`,
      })
    }
  }
  return { moment: request.moment, rows }
}

if (port !== null && engine !== undefined) {
  let nextAttachmentId = 0
  const attachments = new Map<number, EngineAttachment>()
  const callbacks = new Map<number, CallbackWaiter>()
  const activeRequests = new Map<number, Promise<void>>()
  let closing = false

  const requireAttachment = (id: number): EngineAttachment => {
    const attachment = attachments.get(id)
    if (attachment === undefined) throw attachmentClosed()
    return attachment
  }

  const hostReplace = (
    callbackId: number,
    attachmentId: number,
    transition: Extract<WorkspaceRpcInput, { readonly op: 'handoff' }>['transition']
  ): Promise<'confirmed' | 'cancelled'> =>
    new Promise((resolve, reject) => {
      if (callbacks.has(callbackId)) {
        reject(new WorkspaceError({ outcome: 'invalid', message: 'Duplicate host callback ID' }))
        return
      }
      callbacks.set(callbackId, { resolve, reject })
      try {
        send({ type: 'host-callback', id: callbackId, attachmentId, transition })
      } catch (cause) {
        callbacks.delete(callbackId)
        reject(cause)
      }
    })

  const sentBindings = new Map<number, WorkspaceBinding>()
  const refreshBindings = (): void => {
    const updates: { readonly attachmentId: number; readonly binding: WorkspaceBinding }[] = []
    for (const [attachmentId, attachment] of attachments) {
      const { binding } = attachment
      const previous = sentBindings.get(attachmentId)
      if (previous !== undefined && sameBinding(previous, binding)) continue
      sentBindings.set(attachmentId, binding)
      updates.push({ attachmentId, binding })
    }
    if (updates.length > 0) send({ type: 'bindings', updates })
  }

  const MAY_CHANGE_BINDINGS = new Set<WorkspaceRpcOperation>([
    'authorize',
    'authorize-writer',
    'select',
    'handoff',
  ])

  const allocationSweep =
    (
      attachmentId: number,
      sentAt: number,
      release: typeof Release,
      evidence: typeof Evidence
    ): AllocationSweep =>
    (authority, repositoryId, state) => {
      const deadline = release.sweepDeadline('allocation', sentAt)
      let receipt: SweepReceipt
      try {
        receipt = release.sweepRepositoryForAllocation(
          authority,
          {
            repositoryId,
            moment: 'allocation',
            deadline,
            occupiedPaths: [resolvePath(process.cwd())],
            excluded: conversationWorkspaces(state),
          },
          readersUntil(evidence, deadline)
        )
      } catch (cause) {
        receipt = {
          moment: 'allocation',
          rows: [
            {
              kind: 'sweep-failure',
              reason: `Automatic cleanup before worktree creation failed; nothing was released: ${errorText(cause)}`,
            },
          ],
        }
      }
      if (receipt.rows.length > 0) send({ type: 'sweep-receipt', attachmentId, receipt })
    }

  const attachScoped = <Authorization extends WriterAdmission>(
    authority: Parameters<typeof authorizeScopedWithin>[0],
    attachment: EngineAttachment,
    { authorization, observed }: AdmittedOperation<Authorization>,
    scoped: ScopedContinuation | undefined
  ): Authorization => {
    if (authorization.kind !== 'ready' || scoped === undefined) return authorization
    try {
      const grant = authorizeScopedWithin(
        authority,
        attachment,
        authorization.grant,
        scoped,
        observed
      )
      return { ...authorization, scoped: { kind: 'ready', grant } }
    } catch (cause) {
      return {
        ...authorization,
        scoped: { kind: 'refused', outcome: outcomeOf(cause), message: errorText(cause) },
      }
    }
  }

  const ensureModulesFor = (request: WorkspaceRpcInput): Promise<unknown> | undefined => {
    if (needsReleaseAndEvidence(request)) {
      if (loadedRelease !== undefined && loadedEvidence !== undefined) return undefined
      return Promise.all([loadRelease(), loadEvidence()])
    }
    if (needsReleaseOnly(request)) return loadedRelease === undefined ? loadRelease() : undefined
    if (needsEvidenceRecords(request))
      return loadedEvidenceRecords === undefined ? loadEvidenceRecords() : undefined
    if (needsBranch(request)) return loadedBranch === undefined ? loadBranch() : undefined
    return undefined
  }

  const execute = (request: WorkspaceRpcInput, sentAt: number): Promise<RpcReply> => {
    switch (request.op) {
      case 'attach': {
        if (attachments.size >= MAX_ATTACHMENTS)
          return Promise.reject(
            new WorkspaceError({
              outcome: 'blocked',
              message: 'Too many conversations have checkout access',
            })
          )
        return engine.attach(request).then(attachment => {
          const attachmentId = ++nextAttachmentId
          attachments.set(attachmentId, attachment)
          const { binding } = attachment
          sentBindings.set(attachmentId, binding)
          return replyTo('attach', { attachmentId, binding })
        })
      }
      case 'authorize': {
        const attachment = requireAttachment(request.attachmentId)
        const { operation } = request
        const sweep: AllocationSweep =
          operation.kind === 'write' || operation.kind === 'delegated-write'
            ? allocationSweep(
                request.attachmentId,
                sentAt,
                loadedRelease as typeof Release,
                loadedEvidence as typeof Evidence
              )
            : () => undefined
        const scoped = operation.kind === 'write' ? operation.scoped : undefined
        return engine
          .run(authority =>
            attachScoped(
              authority,
              attachment,
              authorizeOperation(authority, attachment, operation, sweep),
              scoped
            )
          )
          .then(result => replyTo('authorize', result))
      }
      case 'authorize-writer': {
        const attachment = requireAttachment(request.attachmentId)
        const { operation, paused } = request
        const sweep = allocationSweep(
          request.attachmentId,
          sentAt,
          loadedRelease as typeof Release,
          loadedEvidence as typeof Evidence
        )
        return engine
          .run(authority =>
            attachScoped(
              authority,
              attachment,
              authorizeWriter(authority, attachment, operation, paused, sweep),
              operation.scoped
            )
          )
          .then(result => replyTo('authorize-writer', result))
      }
      case 'select': {
        const attachment = requireAttachment(request.attachmentId)
        return engine
          .run(authority => selectWorkspace(authority, attachment, request.selection))
          .then(result => replyTo('select', result))
      }
      case 'isolate': {
        const attachment = requireAttachment(request.attachmentId)
        const sweep = allocationSweep(
          request.attachmentId,
          sentAt,
          loadedRelease as typeof Release,
          loadedEvidence as typeof Evidence
        )
        return engine
          .run(authority => isolateWorkspace(authority, attachment, request.target, sweep))
          .then(result => replyTo('isolate', result))
      }
      case 'report-execution': {
        const attachment = requireAttachment(request.attachmentId)
        return engine
          .run(authority => reportExecutionFact(authority, attachment, request.grant, request.fact))
          .then(result => replyTo('report-execution', result))
      }
      case 'handoff': {
        const attachment = requireAttachment(request.attachmentId)
        return engine
          .run(authority =>
            performHandoff(authority, attachment, request.transition, target =>
              hostReplace(request.callbackId, request.attachmentId, {
                ...request.transition,
                target,
              })
            )
          )
          .then(() => replyTo('handoff', null))
      }
      case 'withdraw-orb-presence': {
        const attachment = requireAttachment(request.attachmentId)
        const release = loadedRelease as typeof Release
        return engine
          .run(authority => release.withdrawOrbPresence(authority, attachment, request.grant))
          .then(result => replyTo('withdraw-orb-presence', result))
      }
      case 'can-continue': {
        const attachment = requireAttachment(request.attachmentId)
        return engine
          .run(authority => assertCanContinue(authority, attachment))
          .then(() => replyTo('can-continue', null))
      }
      case 'close-attachment': {
        const attachment = attachments.get(request.attachmentId)
        if (attachment === undefined) return Promise.resolve(replyTo('close-attachment', null))
        attachments.delete(request.attachmentId)
        sentBindings.delete(request.attachmentId)
        return engine.closeAttachment(attachment).then(() => replyTo('close-attachment', null))
      }
      case 'inspect':
        return engine
          .run(authority => inspectWorkspaces(authority, request))
          .then(result => replyTo('inspect', result))
      case 'validate':
        return engine
          .run(authority => validateDurableGrant(authority, request.grant))
          .then(() => replyTo('validate', null))
      case 'check': {
        const release = loadedRelease as typeof Release
        const evidence = loadedEvidence as typeof Evidence
        return engine
          .run(authority =>
            release.checkTaskAsync(
              authority,
              request.taskId,
              readersUntil(evidence, sentAt + evidence.PROVIDER_BUDGET_MS),
              engine.ownConversation(request.ownConversation)
            )
          )
          .then(result => replyTo('check', result))
      }
      case 'release': {
        const release = loadedRelease as typeof Release
        return engine
          .run(authority => release.releaseTask(authority, request.taskId))
          .then(result => replyTo('release', result))
      }
      case 'release-pre-existing': {
        const release = loadedRelease as typeof Release
        return engine
          .run(authority =>
            release.releasePreExisting(authority, request.repositoryId, request.workspaceIds)
          )
          .then(result => replyTo('release-pre-existing', result))
      }
      case 'sweep': {
        const release = loadedRelease as typeof Release
        const evidence = loadedEvidence as typeof Evidence
        return engine
          .run(authority => sweepAtClose(authority, request.request, sentAt, release, evidence))
          .then(result => replyTo('sweep', result))
      }
      case 'record-target': {
        const evidenceRecords = loadedEvidenceRecords as typeof EvidenceRecords
        return engine
          .run(authority => evidenceRecords.recordTarget(authority, request.taskId, request.target))
          .then(() => replyTo('record-target', null))
      }
      case 'record-publication': {
        const evidenceRecords = loadedEvidenceRecords as typeof EvidenceRecords
        return engine
          .run(authority => evidenceRecords.recordPublication(authority, request.reference))
          .then(() => replyTo('record-publication', null))
      }
      case 'write-branch': {
        const branch = loadedBranch as typeof Branch
        return engine
          .run(authority => branch.writeDevBranch(authority, request.request))
          .then(result => replyTo('write-branch', result))
      }
      case 'settle-orb-presence': {
        const release = loadedRelease as typeof Release
        return engine
          .run(authority => release.settleOrbPresence(authority, request.request))
          .then(result => replyTo('settle-orb-presence', result))
      }
      case 'close': {
        if (closing) return Promise.resolve(replyTo('close', null))
        closing = true
        for (const waiter of callbacks.values())
          waiter.reject(
            new WorkspaceError({
              outcome: 'unavailable',
              message: 'Checkout access closed during the switch',
            })
          )
        callbacks.clear()
        const inFlight = [...activeRequests.entries()]
          .filter(([activeId]) => activeId !== currentCloseId)
          .map(([, promise]) => promise)
        return Promise.allSettled(inFlight)
          .then(() => engine.close())
          .then(() => {
            attachments.clear()
            return replyTo('close', null)
          })
      }
      default: {
        const exhaustive: never = request
        return Promise.reject(
          new WorkspaceError({
            outcome: 'invalid',
            message: `Unsupported checkout RPC: ${exhaustive}`,
          })
        )
      }
    }
  }

  let currentCloseId = -1
  let arrivalTail: Promise<void> | undefined
  const handleRpc = (id: number, request: WorkspaceRpcInput, sentAt: number): Promise<void> => {
    const settle = async (execution: Promise<RpcReply>): Promise<void> => {
      let executionSucceeded = false
      try {
        const reply = await execution
        executionSucceeded = true
        if (MAY_CHANGE_BINDINGS.has(request.op)) refreshBindings()
        send({ id, ok: true, ...reply })
        if (request.op === 'close') port.close()
      } catch (cause) {
        if (executionSucceeded) {
          port.close()
          return
        }
        try {
          failResponse(id, cause)
        } catch {
          port.close()
        }
      } finally {
        if (request.op === 'close') currentCloseId = -1
      }
    }
    const start = (): Promise<void> => {
      let execution: Promise<RpcReply>
      try {
        if (closing && request.op !== 'close')
          throw new WorkspaceError({
            outcome: 'unavailable',
            message: 'Dev checkout service is closing',
          })
        if (request.op === 'close') currentCloseId = id
        execution = execute(request, sentAt)
      } catch (cause) {
        execution = Promise.reject(cause)
      }
      return settle(execution)
    }
    const pendingModules = request.op === 'close' ? undefined : ensureModulesFor(request)
    if (request.op === 'close' || (arrivalTail === undefined && pendingModules === undefined))
      return start()
    const previous = arrivalTail ?? Promise.resolve()
    let releaseArrival!: () => void
    const currentArrival = new Promise<void>(resolve => {
      releaseArrival = resolve
    })
    const tail = currentArrival
    arrivalTail = tail
    const clearArrival = (): void => {
      if (arrivalTail === tail) arrivalTail = undefined
      releaseArrival()
    }
    return previous.then(async () => {
      let started: Promise<void>
      try {
        await (pendingModules ?? ensureModulesFor(request))
        started = start()
      } catch (cause) {
        try {
          failResponse(id, cause)
        } catch {
          port.close()
        }
        clearArrival()
        return undefined
      }
      clearArrival()
      await started
      return undefined
    })
  }

  port.on('message', (raw: unknown) => {
    try {
      const message = decodeWorkspaceParentMessage(raw)
      if ('type' in message) {
        const waiter = callbacks.get(message.id)
        if (waiter === undefined) return
        callbacks.delete(message.id)
        if (message.ok && message.outcome !== undefined) waiter.resolve(message.outcome)
        else
          waiter.reject(
            new WorkspaceError({
              outcome: 'unavailable',
              message: 'Dev could not finish switching checkouts',
            })
          )
        return
      }
      if (activeRequests.has(message.id)) {
        failResponse(
          message.id,
          new WorkspaceError({ outcome: 'invalid', message: 'Duplicate checkout RPC ID' })
        )
        return
      }
      const request = decodeWorkspaceRpcInput(message.request)
      if (Option.isNone(request)) {
        failResponse(
          message.id,
          new WorkspaceError({ outcome: 'invalid', message: 'Invalid checkout request' })
        )
        return
      }
      const operation = handleRpc(message.id, request.value, message.sentAt)
      activeRequests.set(message.id, operation)
      void operation.finally(() => activeRequests.delete(message.id))
    } catch {
      try {
        send({
          type: 'startup-failure',
          outcome: 'unavailable',
          message: 'Dev received an invalid checkout request',
        })
      } finally {
        port.close()
      }
    }
  })
}
