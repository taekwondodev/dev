import { existsSync } from 'node:fs'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Scope from 'effect/Scope'
import { distEntryPath } from '../../src/core/dist-bundle.ts'
import { errorText } from '../../src/core/error-text.ts'
import type { RuntimeEntryName } from '../../src/core/installation-root.ts'
import {
  WorkspaceError,
  type IsolateResult,
  type IsolateTarget,
  type PausedTaskDecision,
  type SweepReceipt,
  type SweepRequest,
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
import { makeWorkspaceLifecycle } from '../../src/workspace/lifecycle.ts'
import type { WorkspaceAdmission } from '../../src/workspace/shell.ts'
import type { BashOperations } from '@earendil-works/pi-coding-agent'

const resolvedEntryPaths = new Map<string, string | null>()

export const bundledEntryPath = (name: RuntimeEntryName): string | undefined => {
  let resolved = resolvedEntryPaths.get(name)
  if (resolved === undefined) {
    const path = distEntryPath(name)
    resolved = existsSync(path) ? path : null
    resolvedEntryPaths.set(name, resolved)
  }
  return resolved ?? undefined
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
  sweep(request: SweepRequest): Promise<SweepReceipt>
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

export const openLifecycle = async (options: { readonly root: string }): Promise<TestLifecycle> => {
  const scope = await Effect.runPromise(Scope.make())
  let lifecycle: WorkspaceLifecycle
  try {
    lifecycle = await Effect.runPromise(Scope.provide(scope)(makeWorkspaceLifecycle(options)))
  } catch (cause) {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    throw cause
  }
  return {
    effect: lifecycle,
    attach: input => Effect.runPromise(lifecycle.attach(input)).then(promisedAttachment),
    inspect: input => Effect.runPromise(lifecycle.inspect(input)),
    validate: grant => Effect.runPromise(lifecycle.validate(grant)),
    check: taskId => Effect.runPromise(lifecycle.check({ taskId })),
    release: taskId => Effect.runPromise(lifecycle.release({ taskId })),
    sweep: request => Effect.runPromise(lifecycle.sweep(request)),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  }
}

export interface TestShell {
  readonly operations: BashOperations
  readonly withAdmission?: (
    admission: WorkspaceAdmission,
    onUnused: Effect.Effect<void>
  ) => BashOperations
  live(): number
  stop(): Promise<void>
  close?(): Promise<void>
}

export interface TestWriter {
  readonly attachment: WorkspaceAttachment
  readonly grant: WorkspaceGrant
}

export const openShell = async (
  admit: (cwd: string) => Promise<TestWriter>
): Promise<
  TestShell & {
    readonly withAdmission: (
      admission: WorkspaceAdmission,
      onUnused: Effect.Effect<void>
    ) => BashOperations
    close(): Promise<void>
  }
> => {
  const [NodeServices, { makeWorkspaceShell }] = await Promise.all([
    import('@effect/platform-node/NodeServices'),
    import('../../src/workspace/shell.ts'),
  ])
  const scope = await Effect.runPromise(Scope.make())
  let shell
  try {
    shell = await Effect.runPromise(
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
                    admitted.kind === 'ready'
                      ? { kind: 'ready', grant: admitted.grant }
                      : undefined,
                }))
              )
            })
          )
        ).pipe(Effect.provide(NodeServices.layer))
      )
    )
  } catch (cause) {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    throw cause
  }
  return {
    operations: shell.operations,
    withAdmission: (admission, onUnused) => shell.withAdmission(admission, onUnused),
    live: () => shell.live(),
    stop: () => Effect.runPromise(shell.stop),
    close: async () => {
      try {
        await Effect.runPromise(shell.stop)
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void))
      }
    },
  }
}
