import '../core/compile-cache-adoption.ts'
import { resolve as resolvePath } from 'node:path'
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
import type { EvidenceReaders } from './release.ts'
import { canonicalGitWorkspace, resolveIdentityGit } from './git.ts'
import { getWorkspace } from './records.ts'
import { errorText } from '../core/error-text.ts'
import { now } from './platform.ts'

let releaseBundlePromise:
  | Promise<{
      readonly release: typeof import('./release.ts')
      readonly evidence: typeof import('./evidence.ts')
    }>
  | undefined
let releaseBundleLoaded:
  | {
      readonly release: typeof import('./release.ts')
      readonly evidence: typeof import('./evidence.ts')
    }
  | undefined
const loadReleaseBundle = () =>
  (releaseBundlePromise ??= Promise.all([import('./release.ts'), import('./evidence.ts')]).then(
    ([release, evidence]) => {
      releaseBundleLoaded = { release, evidence }
      return releaseBundleLoaded
    }
  ))

let evidenceRecordsPromise: Promise<typeof import('./evidence-records.ts')> | undefined
const loadEvidenceRecords = () => (evidenceRecordsPromise ??= import('./evidence-records.ts'))

let branchPromise: Promise<typeof import('./branch.ts')> | undefined
const loadBranch = () => (branchPromise ??= import('./branch.ts'))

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

const readersUntil = (
  evidence: typeof import('./evidence.ts'),
  deadline: number
): EvidenceReaders => ({
  github: evidence.makeGitHubReader(undefined, Math.max(0, deadline - now())),
})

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
  try {
    return authority.findRepository(canonicalGitWorkspace(cwd))
  } catch {
    return undefined
  }
}

const sweepAtClose = async (
  authority: WorkspaceAuthority,
  request: SweepRequest,
  deadline: number,
  bundle: {
    readonly release: typeof import('./release.ts')
    readonly evidence: typeof import('./evidence.ts')
  }
): Promise<SweepReceipt> => {
  const repositories = new Set([repositoryOf(authority, request.anchorWorkspaceId)])
  for (const cwd of request.delegatedCwds) {
    const repository = registeredRepositoryOf(authority, cwd)
    if (repository !== undefined) repositories.add(repository)
  }
  const commonPaths = new Map(
    authority.listRepositories().map(repository => [repository.id, repository.commonPath])
  )
  const readers = readersUntil(bundle.evidence, deadline)
  const rows: SweepRow[] = []
  for (const repositoryId of repositories) {
    try {
      const receipt = await bundle.release.sweepRepositoryAtClose(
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
      bundle: {
        readonly release: typeof import('./release.ts')
        readonly evidence: typeof import('./evidence.ts')
      }
    ): AllocationSweep =>
    (authority, repositoryId, state) => {
      const deadline = bundle.release.sweepDeadline('allocation', sentAt)
      let receipt: SweepReceipt
      try {
        receipt = bundle.release.sweepRepositoryForAllocation(
          authority,
          {
            repositoryId,
            moment: 'allocation',
            deadline,
            occupiedPaths: [resolvePath(process.cwd())],
            excluded: conversationWorkspaces(state),
          },
          readersUntil(bundle.evidence, deadline)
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

  const execute = async (request: WorkspaceRpcInput, sentAt: number): Promise<RpcReply> => {
    switch (request.op) {
      case 'attach': {
        if (attachments.size >= MAX_ATTACHMENTS)
          throw new WorkspaceError({
            outcome: 'blocked',
            message: 'Too many conversations have checkout access',
          })
        const attachment = await engine.attach(request)
        const attachmentId = ++nextAttachmentId
        attachments.set(attachmentId, attachment)
        const { binding } = attachment
        sentBindings.set(attachmentId, binding)
        return replyTo('attach', { attachmentId, binding })
      }
      case 'authorize': {
        const attachment = requireAttachment(request.attachmentId)
        const { operation } = request
        const sweep: AllocationSweep =
          operation.kind === 'write'
            ? allocationSweep(
                request.attachmentId,
                sentAt,
                releaseBundleLoaded ?? (await loadReleaseBundle())
              )
            : () => undefined
        const scoped = operation.kind === 'write' ? operation.scoped : undefined
        return replyTo(
          'authorize',
          await engine.run(authority =>
            attachScoped(
              authority,
              attachment,
              authorizeOperation(authority, attachment, operation, sweep),
              scoped
            )
          )
        )
      }
      case 'authorize-writer': {
        const attachment = requireAttachment(request.attachmentId)
        const { operation, paused } = request
        const sweep = allocationSweep(
          request.attachmentId,
          sentAt,
          releaseBundleLoaded ?? (await loadReleaseBundle())
        )
        return replyTo(
          'authorize-writer',
          await engine.run(authority =>
            attachScoped(
              authority,
              attachment,
              authorizeWriter(authority, attachment, operation, paused, sweep),
              operation.scoped
            )
          )
        )
      }
      case 'select': {
        const attachment = requireAttachment(request.attachmentId)
        return replyTo(
          'select',
          await engine.run(authority => selectWorkspace(authority, attachment, request.selection))
        )
      }
      case 'isolate': {
        const attachment = requireAttachment(request.attachmentId)
        const sweep = allocationSweep(
          request.attachmentId,
          sentAt,
          releaseBundleLoaded ?? (await loadReleaseBundle())
        )
        return replyTo(
          'isolate',
          await engine.run(authority =>
            isolateWorkspace(authority, attachment, request.target, sweep)
          )
        )
      }
      case 'report-execution': {
        const attachment = requireAttachment(request.attachmentId)
        return replyTo(
          'report-execution',
          await engine.run(authority =>
            reportExecutionFact(authority, attachment, request.grant, request.fact)
          )
        )
      }
      case 'handoff': {
        const attachment = requireAttachment(request.attachmentId)
        await engine.run(authority =>
          performHandoff(authority, attachment, request.transition, target =>
            hostReplace(request.callbackId, request.attachmentId, {
              ...request.transition,
              target,
            })
          )
        )
        return replyTo('handoff', null)
      }
      case 'withdraw-orb-presence': {
        const attachment = requireAttachment(request.attachmentId)
        const { release } = releaseBundleLoaded ?? (await loadReleaseBundle())
        return replyTo(
          'withdraw-orb-presence',
          await engine.run(authority =>
            release.withdrawOrbPresence(authority, attachment, request.grant)
          )
        )
      }
      case 'can-continue': {
        const attachment = requireAttachment(request.attachmentId)
        await engine.run(authority => assertCanContinue(authority, attachment))
        return replyTo('can-continue', null)
      }
      case 'close-attachment': {
        const attachment = attachments.get(request.attachmentId)
        if (attachment === undefined) return replyTo('close-attachment', null)
        attachments.delete(request.attachmentId)
        sentBindings.delete(request.attachmentId)
        await engine.closeAttachment(attachment)
        return replyTo('close-attachment', null)
      }
      case 'inspect':
        return replyTo(
          'inspect',
          await engine.run(authority => inspectWorkspaces(authority, request))
        )
      case 'validate':
        await engine.run(authority => validateDurableGrant(authority, request.grant))
        return replyTo('validate', null)
      case 'check': {
        const bundle = releaseBundleLoaded ?? (await loadReleaseBundle())
        return replyTo(
          'check',
          await engine.run(authority =>
            bundle.release.checkTask(
              authority,
              request.taskId,
              readersUntil(bundle.evidence, sentAt + bundle.evidence.PROVIDER_BUDGET_MS),
              engine.ownConversation(request.ownConversation)
            )
          )
        )
      }
      case 'release': {
        const { release } = releaseBundleLoaded ?? (await loadReleaseBundle())
        return replyTo(
          'release',
          await engine.run(authority => release.releaseTask(authority, request.taskId))
        )
      }
      case 'release-pre-existing': {
        const { release } = releaseBundleLoaded ?? (await loadReleaseBundle())
        return replyTo(
          'release-pre-existing',
          await engine.run(authority =>
            release.releasePreExisting(authority, request.repositoryId, request.workspaceIds)
          )
        )
      }
      case 'sweep': {
        const bundle = releaseBundleLoaded ?? (await loadReleaseBundle())
        return replyTo(
          'sweep',
          await engine.run(authority =>
            sweepAtClose(
              authority,
              request.request,
              bundle.release.sweepDeadline(request.request.moment, sentAt),
              bundle
            )
          )
        )
      }
      case 'record-target': {
        const { recordTarget } = await loadEvidenceRecords()
        await engine.run(authority => recordTarget(authority, request.taskId, request.target))
        return replyTo('record-target', null)
      }
      case 'record-publication': {
        const { recordPublication } = await loadEvidenceRecords()
        await engine.run(authority => recordPublication(authority, request.reference))
        return replyTo('record-publication', null)
      }
      case 'write-branch': {
        const { writeDevBranch } = await loadBranch()
        return replyTo(
          'write-branch',
          await engine.run(authority => writeDevBranch(authority, request.request))
        )
      }
      case 'settle-orb-presence': {
        const { release } = releaseBundleLoaded ?? (await loadReleaseBundle())
        return replyTo(
          'settle-orb-presence',
          await engine.run(authority => release.settleOrbPresence(authority, request.request))
        )
      }
      case 'close': {
        if (closing) return replyTo('close', null)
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
        await Promise.allSettled(inFlight)
        await engine.close()
        attachments.clear()
        return replyTo('close', null)
      }
      default: {
        const exhaustive: never = request
        throw new WorkspaceError({
          outcome: 'invalid',
          message: `Unsupported checkout RPC: ${exhaustive}`,
        })
      }
    }
  }

  let currentCloseId = -1
  const handleRpc = async (
    id: number,
    request: WorkspaceRpcInput,
    sentAt: number
  ): Promise<void> => {
    let executionSucceeded = false
    try {
      if (closing && request.op !== 'close')
        throw new WorkspaceError({
          outcome: 'unavailable',
          message: 'Dev checkout service is closing',
        })
      if (request.op === 'close') currentCloseId = id
      const reply = await execute(request, sentAt)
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
