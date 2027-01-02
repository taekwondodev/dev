import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { errorText } from '../core/error-text.ts'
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
import { defaultAuthorityRoot } from './authority-root.ts'
import type { WorkspaceAuthority } from './authority.ts'
import {
  attachmentClosed,
  invalid,
  IsolateTargetSchema,
  WorkspaceError,
  WorkspaceExecutionFactSchema,
  WorkspaceGrantSchema,
  WorkspaceOperationSchema,
  type ScopedContinuation,
  type SweepReceipt,
  type SweepRequest,
  type SweepRow,
  type WorkspaceAttachment,
  type WorkspaceId,
  type WorkspaceLifecycle,
  type WriterAdmission,
} from './domain.ts'
import { WorkspaceEngine, type EngineAttachment } from './engine.ts'
import { canonicalGitWorkspace, resolveIdentityGit } from './git.ts'
import { inspectWorkspaces } from './inspect.ts'
import { now } from './platform.ts'
import type * as Release from './release.ts'
import { pathWriterHeldAtLock, pathWriterLockPath } from './runtime-coordination.ts'
import { beginHandoff, completeHandoff, selectWorkspace } from './transitions.ts'

const MAX_ATTACHMENTS = 256
const closedAttachment = attachmentClosed()

const outcomeOf = (cause: unknown): WorkspaceError['outcome'] =>
  cause instanceof WorkspaceError ? cause.outcome : 'unavailable'

const decodeGrant = Schema.decodeUnknownSync(WorkspaceGrantSchema)
const decodeExecutionFact = Schema.decodeUnknownSync(WorkspaceExecutionFactSchema)
const decodeOperation = Schema.decodeUnknownSync(WorkspaceOperationSchema)
const decodeIsolateTarget = Schema.decodeUnknownSync(IsolateTargetSchema)

const validInput = <A>(decode: (value: unknown) => A, value: unknown, label: string): A => {
  try {
    return decode(value)
  } catch (cause) {
    return invalid(`Invalid ${label}: ${errorText(cause)}`)
  }
}

const asWorkspaceError = (cause: unknown): WorkspaceError =>
  cause instanceof WorkspaceError
    ? cause
    : new WorkspaceError({ outcome: 'unavailable', message: errorText(cause) })

const attachScoped = <Authorization extends WriterAdmission>(
  authority: WorkspaceAuthority,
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

let releaseModule: Promise<typeof Release> | undefined
const loadRelease = (): Promise<typeof Release> => {
  releaseModule ??= import('./release.ts').catch((cause: unknown) => {
    releaseModule = undefined
    throw cause
  })
  return releaseModule
}

const repositoryOf = (authority: WorkspaceAuthority, workspaceId: WorkspaceId): WorkspaceId => {
  const repositoryId = authority.repositoryForWorkspace(workspaceId)
  if (repositoryId !== undefined) return repositoryId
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
  requestedAt: number,
  release: typeof Release
): Promise<SweepReceipt> => {
  const deadline = release.sweepDeadline(request.moment, requestedAt)
  const repositories = new Set([repositoryOf(authority, request.anchorWorkspaceId)])
  for (const cwd of request.delegatedCwds) {
    const repository = registeredRepositoryOf(authority, cwd)
    if (repository !== undefined) repositories.add(repository)
  }
  const commonPaths = new Map(
    authority.listRepositories().map(repository => [repository.id, repository.commonPath])
  )
  const rows: SweepRow[] = []
  for (const repositoryId of repositories) {
    try {
      const receipt = await release.sweepRepositoryAtClose(authority, {
        repositoryId,
        moment: request.moment,
        deadline,
        occupiedPaths: request.occupiedPaths,
      })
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

const startEngine = (
  root: string
): { readonly engine?: WorkspaceEngine; readonly startupError?: WorkspaceError } => {
  try {
    resolveIdentityGit()
    const engine = new WorkspaceEngine(root)
    engine.warm()
    return { engine }
  } catch (cause) {
    return { startupError: asWorkspaceError(cause) }
  }
}

export const makeWorkspaceLifecycle = Effect.fnUntraced(function* (options?: {
  readonly root?: string
}): Effect.fn.Return<WorkspaceLifecycle, never, Scope.Scope> {
  const root = options?.root ?? defaultAuthorityRoot()
  const { engine, startupError } = startEngine(root)

  let closed = false
  let queue: Promise<void> = Promise.resolve()
  const attachments = new Set<EngineAttachment>()

  const serialized = <A>(
    work: (active: WorkspaceEngine) => Promise<A>
  ): Effect.Effect<A, WorkspaceError> =>
    Effect.tryPromise({
      try: () => {
        if (startupError !== undefined) return Promise.reject(startupError)
        if (closed || engine === undefined)
          return Promise.reject(
            new WorkspaceError({
              outcome: 'unavailable',
              message: 'Dev checkout service is unavailable',
            })
          )
        const active = engine
        const next = queue.then(() => work(active))
        queue = next.then(
          () => undefined,
          () => undefined
        )
        return next
      },
      catch: asWorkspaceError,
    })

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      if (closed) return
      closed = true
      await queue
      attachments.clear()
      if (engine !== undefined) {
        try {
          await engine.close()
        } catch {}
      }
    })
  )

  const wrapAttachment = (
    ownerEngine: WorkspaceEngine,
    inner: EngineAttachment
  ): WorkspaceAttachment => {
    let done = false
    const delegated = new Set<string>()
    let cachedWriterPath: string | undefined
    let cachedWriterLock: string | undefined
    const open = <A>(effect: Effect.Effect<A, WorkspaceError>) =>
      Effect.suspend(() => (done ? Effect.fail(closedAttachment) : effect))
    return {
      get binding() {
        return inner.binding
      },
      get delegatedCwds() {
        return [...delegated]
      },
      get admitting() {
        return !done && !inner.state.parked && inner.state.review === undefined
      },
      hasForeignWriter: () => {
        if (done) return true
        const ownWriter = [...inner.state.leases.values()].some(
          lease =>
            !lease.released &&
            lease.grant.workspaceId === inner.binding.workspaceId &&
            lease.grant.access === 'write'
        )
        if (ownWriter) return false
        const target = inner.binding.checkout
        if (cachedWriterPath !== target || cachedWriterLock === undefined) {
          try {
            cachedWriterLock = pathWriterLockPath(ownerEngine.paths, target)
            cachedWriterPath = target
          } catch {
            return true
          }
        }
        return pathWriterHeldAtLock(cachedWriterLock)
      },
      authorize: operation =>
        open(
          Effect.suspend(() => {
            return serialized(active =>
              active.runAsync(async authority => {
                const decoded = validInput(decodeOperation, operation, 'checkout operation')
                if (
                  (decoded.kind === 'delegated-write' || decoded.kind === 'foreign-write') &&
                  decoded.cwd !== undefined
                )
                  delegated.add(decoded.cwd)
                const scoped = decoded.kind === 'write' ? decoded.scoped : undefined
                return attachScoped(
                  authority,
                  inner,
                  await authorizeOperation(authority, inner, decoded),
                  scoped
                )
              })
            )
          })
        ),
      authorizeWriter: (operation, paused) =>
        open(
          serialized(active =>
            active.runAsync(async authority =>
              attachScoped(
                authority,
                inner,
                await authorizeWriter(authority, inner, operation, paused),
                operation.scoped
              )
            )
          )
        ),
      select: selection =>
        open(
          serialized(active =>
            active.run(authority => selectWorkspace(authority, inner, selection))
          )
        ),
      isolate: target =>
        open(
          serialized(active =>
            active.runAsync(authority =>
              isolateWorkspace(
                authority,
                inner,
                target === undefined
                  ? undefined
                  : validInput(decodeIsolateTarget, target, 'isolation target')
              )
            )
          )
        ),
      reportExecution: (grant, fact) =>
        open(
          serialized(active =>
            active.run(authority =>
              reportExecutionFact(
                authority,
                inner,
                validInput(decodeGrant, grant, 'checkout permission'),
                validInput(decodeExecutionFact, fact, 'execution fact')
              )
            )
          )
        ),
      handoff: (transition, replace) =>
        open(
          Effect.gen(function* () {
            const started = yield* serialized(active =>
              active.run(authority => beginHandoff(authority, inner, transition))
            )
            const replaced = yield* replace(started.target).pipe(
              Effect.map(outcome => ({ ok: true as const, outcome })),
              Effect.catchCause(cause =>
                Effect.succeed({ ok: false as const, reason: errorText(cause) })
              )
            )
            yield* serialized(active =>
              active.run(authority => completeHandoff(authority, inner, started, replaced))
            )
          })
        ),
      canContinue: open(
        serialized(active => active.run(authority => assertCanContinue(authority, inner)))
      ),
      close: Effect.suspend(() => {
        if (done) return Effect.void
        done = true
        attachments.delete(inner)
        return serialized(active => active.closeAttachment(inner))
      }),
    }
  }

  return {
    root,
    attach: input =>
      serialized(async active => {
        if (attachments.size >= MAX_ATTACHMENTS)
          throw new WorkspaceError({
            outcome: 'blocked',
            message: 'Too many conversations have checkout access',
          })
        const inner = await active.attach(input)
        attachments.add(inner)
        return wrapAttachment(active, inner)
      }),
    inspect: input =>
      serialized(active => active.run(authority => inspectWorkspaces(authority, input))),
    validate: grant =>
      serialized(active =>
        active.run(authority =>
          validateDurableGrant(authority, validInput(decodeGrant, grant, 'checkout permission'))
        )
      ),
    check: input =>
      serialized(async active => {
        const release = await loadRelease()
        return active.runAsync(authority =>
          release.checkTask(authority, input.taskId, active.ownConversation(input.ownConversation))
        )
      }),
    release: input =>
      serialized(async active => {
        const release = await loadRelease()
        return active.runAsync(authority => release.releaseTask(authority, input.taskId))
      }),
    sweep: input =>
      serialized(async active => {
        const release = await loadRelease()
        const requestedAt = now()
        return active.runAsync(authority => sweepAtClose(authority, input, requestedAt, release))
      }),
  }
})
