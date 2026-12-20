import * as Effect from 'effect/Effect'
import type * as Scope from 'effect/Scope'
import { errorText } from '../core/error-text.ts'
import { defaultAuthorityRoot } from './authority-root.ts'
import { WorkspaceError, type WorkspaceLifecycle } from './domain.ts'
import { WorkspaceEngine } from './engine.ts'
import { resolveIdentityGit } from './git.ts'
import { inspectWorkspaces } from './inspect.ts'

const asWorkspaceError = (cause: unknown): WorkspaceError =>
  cause instanceof WorkspaceError
    ? cause
    : new WorkspaceError({ outcome: 'unavailable', message: errorText(cause) })

const unsupported = (operation: string): Effect.Effect<never, WorkspaceError> =>
  Effect.fail(
    new WorkspaceError({
      outcome: 'invalid',
      message: `Direct checkout lifecycle does not support ${operation}.`,
    })
  )

const runDirect = <A>(work: () => Promise<A>): Effect.Effect<A, WorkspaceError> =>
  Effect.tryPromise({
    try: work,
    catch: asWorkspaceError,
  })

export const makeDirectWorkspaceLifecycle = Effect.fnUntraced(function* (options?: {
  readonly root?: string
}): Effect.fn.Return<WorkspaceLifecycle, WorkspaceError, Scope.Scope> {
  const { root, engine } = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const resolvedRoot = options?.root ?? defaultAuthorityRoot()
        resolveIdentityGit()
        return { root: resolvedRoot, engine: new WorkspaceEngine(resolvedRoot) }
      },
      catch: asWorkspaceError,
    }),
    started => Effect.promise(() => started.engine.close().catch(() => undefined))
  )

  return {
    root,
    attach: () => unsupported('attach'),
    inspect: input => runDirect(() => engine.run(authority => inspectWorkspaces(authority, input))),
    validate: () => unsupported('validate'),
    check: input =>
      runDirect(async () => {
        const [release, evidence] = await Promise.all([
          import('./release.ts'),
          import('./evidence.ts'),
        ])
        return engine.run(authority =>
          release.checkTask(
            authority,
            input.taskId,
            { github: evidence.makeGitHubReader(undefined, evidence.PROVIDER_BUDGET_MS) },
            engine.ownConversation(input.ownConversation)
          )
        )
      }),
    release: input =>
      runDirect(async () => {
        const release = await import('./release.ts')
        return engine.run(authority => release.releaseTask(authority, input.taskId))
      }),
    releasePreExisting: input =>
      runDirect(async () => {
        const release = await import('./release.ts')
        return engine.run(authority =>
          release.releasePreExisting(authority, input.repositoryId, input.workspaceIds)
        )
      }),
    sweep: () => unsupported('sweep'),
    recordTarget: () => unsupported('record-target'),
  }
})
