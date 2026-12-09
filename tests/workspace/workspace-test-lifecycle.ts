import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import { distSourceDigest } from '../../src/core/dist-bundle.ts'
import { errorText } from '../../src/core/error-text.ts'
import { INSTALLATION_ROOT } from '../../src/core/installation-root.ts'
import {
  WorkspaceError,
  type IsolateResult,
  type IsolateTarget,
  type PausedTaskDecision,
  type PublicationReference,
  type SweepReceipt,
  type SweepRequest,
  type TaskTarget,
  type WorkspaceAssessment,
  type WorkspaceAttachment,
  type WorkspaceAuthorization,
  type WorkspaceBinding,
  type WorkspaceConversation,
  type WorkspaceExecutionFact,
  type WorkspaceExecutionReport,
  type WorkspaceGrant,
  type WorkspaceHandoff,
  type WorkspaceId,
  type WorkspaceLifecycle,
  type WorkspaceOperation,
  type WorkspaceReleaseResult,
  type WorkspaceSelection,
  type WorkspaceView,
  type WriteOperation,
  type WriterAdmission,
} from '../../src/workspace/domain.ts'
import { makeWorkspaceLifecycle, type StartWorkspaceWorker } from '../../src/workspace/lifecycle.ts'
import type { WorkspaceAdmission } from '../../src/workspace/shell.ts'
import {
  WorkspaceWorkerMessageSchema,
  type WorkspaceRpcOperation,
} from '../../src/workspace/protocol.ts'
import type { BashOperations } from '../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js'

const isWorkerMessage = Schema.is(WorkspaceWorkerMessageSchema)

const resolvedEntryPaths = new Map<string, string | null>()

export const bundledEntryPath = (name: string): string | undefined => {
  let resolved = resolvedEntryPaths.get(name)
  if (resolved === undefined) {
    const path = join(INSTALLATION_ROOT, '.dev', 'dist', distSourceDigest(), `${name}.mjs`)
    resolved = existsSync(path) ? path : null
    resolvedEntryPaths.set(name, resolved)
  }
  return resolved ?? undefined
}

export const bundledWorkerUrl = (): URL | undefined => {
  const path = bundledEntryPath('workspace-worker')
  return path === undefined ? undefined : pathToFileURL(path)
}

export const startBundledWorker: StartWorkspaceWorker = (url, options) =>
  new Worker(bundledWorkerUrl() ?? url, options)

export const faultInjector = () => {
  let started: Worker | undefined
  let armedFor: WorkspaceRpcOperation | undefined
  const dropped: WorkspaceRpcOperation[] = []
  const startWorker: StartWorkspaceWorker = (url, options) => {
    const worker = new Worker(bundledWorkerUrl() ?? url, options)
    started = worker
    return {
      postMessage: (value, transferList) => worker.postMessage(value, transferList),
      terminate: () => worker.terminate(),
      on: (event, listener) =>
        worker.on(
          event,
          event === 'message'
            ? (value: unknown) => {
                if (
                  armedFor !== undefined &&
                  isWorkerMessage(value) &&
                  !('type' in value) &&
                  value.ok &&
                  value.op === armedFor
                ) {
                  dropped.push(value.op)
                  armedFor = undefined
                  void worker.terminate()
                  return
                }
                listener(value)
              }
            : listener
        ),
    }
  }
  return {
    startWorker,
    dropped,
    dropNextAcknowledgment: (operation: WorkspaceRpcOperation) => {
      armedFor = operation
    },
    worker: (): Worker => {
      if (started === undefined) throw new Error('The lifecycle started no worker')
      return started
    },
  }
}

export interface TestAttachment {
  readonly effect: WorkspaceAttachment
  readonly binding: WorkspaceBinding
  authorize(operation: WorkspaceOperation): Promise<WorkspaceAuthorization>
  authorizeWriter(operation: WriteOperation, paused: PausedTaskDecision): Promise<WriterAdmission>
  select(selection: WorkspaceSelection): Promise<WorkspaceHandoff>
  isolate(target?: IsolateTarget): Promise<IsolateResult>
  reportExecution(
    grant: WorkspaceGrant,
    fact: WorkspaceExecutionFact
  ): Promise<WorkspaceExecutionReport>
  handoff(
    transition: WorkspaceHandoff,
    replace: (target: WorkspaceGrant) => Promise<'confirmed' | 'cancelled'>
  ): Promise<void>
  close(): Promise<void>
}

export interface TestLifecycle {
  readonly effect: WorkspaceLifecycle
  attach(input: {
    readonly conversation: WorkspaceConversation
    readonly cwd: string
    readonly selection?: WorkspaceSelection
  }): Promise<TestAttachment>
  inspect(input: {
    readonly cwd?: string
    readonly taskId?: WorkspaceId
  }): Promise<readonly WorkspaceView[]>
  validate(grant: WorkspaceGrant): Promise<void>
  check(taskId: WorkspaceId): Promise<readonly WorkspaceAssessment[]>
  release(taskId: WorkspaceId): Promise<readonly WorkspaceReleaseResult[]>
  releasePreExisting(
    repositoryId: WorkspaceId,
    workspaceIds: readonly WorkspaceId[]
  ): Promise<readonly WorkspaceReleaseResult[]>
  sweep(request: SweepRequest): Promise<SweepReceipt>
  recordTarget(taskId: WorkspaceId, target: TaskTarget): Promise<void>
  recordPublication(reference: PublicationReference): Promise<void>
  close(): Promise<void>
}

const promisedAttachment = (attachment: WorkspaceAttachment): TestAttachment => ({
  effect: attachment,
  get binding() {
    return attachment.binding
  },
  authorize: operation => Effect.runPromise(attachment.authorize(operation)),
  authorizeWriter: (operation, paused) =>
    Effect.runPromise(attachment.authorizeWriter(operation, paused)),
  select: selection => Effect.runPromise(attachment.select(selection)),
  isolate: target => Effect.runPromise(attachment.isolate(target)),
  reportExecution: (grant, fact) => Effect.runPromise(attachment.reportExecution(grant, fact)),
  handoff: (transition, replace) =>
    Effect.runPromise(
      attachment.handoff(transition, target => Effect.promise(() => replace(target)))
    ),
  close: () => Effect.runPromise(attachment.close),
})

export const openLifecycle = async (options: {
  readonly root: string
  readonly startWorker?: StartWorkspaceWorker
}): Promise<TestLifecycle> => {
  const scope = await Effect.runPromise(Scope.make())
  const lifecycle = await Effect.runPromise(
    Scope.provide(scope)(
      makeWorkspaceLifecycle({
        ...options,
        startWorker: options.startWorker ?? startBundledWorker,
      })
    )
  )
  return {
    effect: lifecycle,
    attach: input => Effect.runPromise(lifecycle.attach(input)).then(promisedAttachment),
    inspect: input => Effect.runPromise(lifecycle.inspect(input)),
    validate: grant => Effect.runPromise(lifecycle.validate(grant)),
    check: taskId => Effect.runPromise(lifecycle.check({ taskId })),
    release: taskId => Effect.runPromise(lifecycle.release({ taskId })),
    releasePreExisting: (repositoryId, workspaceIds) =>
      Effect.runPromise(lifecycle.releasePreExisting({ repositoryId, workspaceIds })),
    sweep: request => Effect.runPromise(lifecycle.sweep(request)),
    recordTarget: (taskId, target) => Effect.runPromise(lifecycle.recordTarget({ taskId, target })),
    recordPublication: reference => Effect.runPromise(lifecycle.recordPublication({ reference })),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  }
}

export interface TestShell {
  readonly operations: BashOperations
  live(): number
  stop(): Promise<void>
}

export interface TestWriter {
  readonly attachment: WorkspaceAttachment
  readonly grant: WorkspaceGrant
}

export const openShell = async (
  admit: (cwd: string) => Promise<TestWriter>
): Promise<TestShell> => {
  const [NodeServices, { makeWorkspaceShell }] = await Promise.all([
    import('@effect/platform-node/NodeServices'),
    import('../../src/workspace/shell.ts'),
  ])
  const scope = await Effect.runPromise(Scope.make())
  const shell = await Effect.runPromise(
    Scope.provide(scope)(
      makeWorkspaceShell((cwd, executionOf) =>
        Effect.tryPromise({
          try: () => admit(cwd),
          catch: cause =>
            cause instanceof WorkspaceError
              ? cause
              : new WorkspaceError({
                  outcome: 'unavailable',
                  message: errorText(cause),
                }),
        }).pipe(
          Effect.flatMap(({ attachment, grant: within }) => {
            const execution = executionOf(attachment)
            return attachment.authorize({ kind: 'opaque', within, cwd, execution }).pipe(
              Effect.map((admitted): WorkspaceAdmission => ({
                attachment,
                execution,
                scoped:
                  admitted.kind === 'ready' ? { kind: 'ready', grant: admitted.grant } : undefined,
              }))
            )
          })
        )
      ).pipe(Effect.provide(NodeServices.layer))
    )
  )
  return {
    operations: shell.operations,
    live: () => shell.live(),
    stop: () => Effect.runPromise(shell.stop),
  }
}
