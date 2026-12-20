import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { errorText } from '../core/error-text.ts'
import type * as WorkspaceCommand from '../workspace/command.ts'
import type { ResumeCandidate } from '../workspace/command.ts'
import type {
  WorkspaceError,
  WorkspaceLifecycle,
  WorkspaceReleaseResult,
} from '../workspace/index.ts'
import { askConfirmation, writeLine } from './confirmation.ts'

export type ReleaseExitCode = ReturnType<typeof WorkspaceCommand.releaseExitCode> | 130

const confirmRelease = Effect.fnUntraced(function* (
  workspaceCommand: typeof WorkspaceCommand,
  plan: string,
  subject: string,
  inspectCommand: string,
  release: Effect.Effect<readonly WorkspaceReleaseResult[], WorkspaceError>
): Effect.fn.Return<ReleaseExitCode> {
  yield* writeLine(plan)
  const confirmation = yield* askConfirmation('Type y to release, anything else to cancel: ')
  if (confirmation !== 'confirmed') {
    yield* writeLine('Release cancelled; nothing was changed.')
    return 130
  }
  const released = yield* Effect.exit(release.pipe(Effect.uninterruptible))
  if (Exit.isFailure(released)) {
    yield* writeLine(
      `The release did not report back (${errorText(Cause.squash(released.cause))}); run ${inspectCommand} and release again if anything remains.`,
      process.stderr
    )
    return 1
  }
  yield* writeLine(workspaceCommand.formatReleaseResults(subject, released.value))
  return workspaceCommand.releaseExitCode(released.value)
})

const releaseInspectionFailedText = (detail: string): string =>
  `Checkout inspection failed; nothing was released: ${detail}`

export const terminalRelease = Effect.fnUntraced(function* (
  workspaceCommand: typeof WorkspaceCommand,
  workspaceLifecycle: Effect.Effect<WorkspaceLifecycle, unknown, Scope.Scope>,
  taskRef: string
): Effect.fn.Return<ReleaseExitCode, never, Scope.Scope> {
  const lifecycle = yield* Effect.exit(workspaceLifecycle)
  if (Exit.isFailure(lifecycle)) {
    yield* writeLine(
      releaseInspectionFailedText(errorText(Cause.squash(lifecycle.cause))),
      process.stderr
    )
    return 1
  }
  const resolved = yield* Effect.exit(workspaceCommand.resolveTaskId(lifecycle.value, taskRef))
  if (Exit.isFailure(resolved)) {
    yield* writeLine(errorText(Cause.squash(resolved.cause)), process.stderr)
    return 1
  }
  const taskId = resolved.value
  const listed = yield* Effect.exit(lifecycle.value.inspect({ taskId }))
  if (Exit.isFailure(listed)) {
    yield* writeLine(
      releaseInspectionFailedText(errorText(Cause.squash(listed.cause))),
      process.stderr
    )
    return 1
  }
  const views = workspaceCommand.reservedViews(listed.value)
  if (views.length === 0) {
    yield* writeLine(`Task ${taskId} keeps no checkout; nothing to release.`, process.stderr)
    return 1
  }
  return yield* confirmRelease(
    workspaceCommand,
    workspaceCommand.releasePlan(
      taskId,
      views,
      workspaceCommand.existingTaskArtifacts(lifecycle.value.root, taskId)
    ),
    `task ${taskId}`,
    `dev workspace inspect ${taskId}`,
    lifecycle.value.release({ taskId })
  )
})

export const terminalPreExistingRelease = Effect.fnUntraced(function* (
  workspaceCommand: typeof WorkspaceCommand,
  workspaceLifecycle: Effect.Effect<WorkspaceLifecycle, unknown, Scope.Scope>,
  repositoryRoot: string | undefined
): Effect.fn.Return<ReleaseExitCode, never, Scope.Scope> {
  if (repositoryRoot === undefined) {
    yield* writeLine(
      'Releasing pre-existing checkouts requires a Git repository; run dev from a Git checkout or pass --cwd PATH.',
      process.stderr
    )
    return 1
  }
  const lifecycle = yield* Effect.exit(workspaceLifecycle)
  if (Exit.isFailure(lifecycle)) {
    yield* writeLine(
      releaseInspectionFailedText(errorText(Cause.squash(lifecycle.cause))),
      process.stderr
    )
    return 1
  }
  const listed = yield* Effect.exit(lifecycle.value.inspect({ cwd: repositoryRoot }))
  if (Exit.isFailure(listed)) {
    yield* writeLine(
      releaseInspectionFailedText(errorText(Cause.squash(listed.cause))),
      process.stderr
    )
    return 1
  }
  const views = workspaceCommand.unreservedCheckoutViews(listed.value)
  const [first] = views
  if (first === undefined) {
    yield* writeLine(
      `No pre-existing checkout of ${repositoryRoot} that no task keeps records a use or is missing; nothing to release.`,
      process.stderr
    )
    return 1
  }
  return yield* confirmRelease(
    workspaceCommand,
    workspaceCommand.preExistingReleasePlan(views),
    `the pre-existing checkouts of ${repositoryRoot}`,
    `dev --cwd ${repositoryRoot} workspace list`,
    lifecycle.value.releasePreExisting({
      repositoryId: first.repositoryId,
      workspaceIds: views.map(view => view.workspaceId),
    })
  )
})

export class SubcommandError extends Schema.TaggedError<
  SubcommandError,
  { readonly brand: unique symbol }
>()('SubcommandError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export type TaskChoice =
  | { readonly kind: 'chosen'; readonly candidate: ResumeCandidate }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'cancelled' }

export const chooseTask = Effect.fnUntraced(function* (
  workspaceCommand: typeof WorkspaceCommand,
  lifecycle: WorkspaceLifecycle,
  repositoryRoot: string,
  taskRef: string | undefined,
  packageRoot: string
): Effect.fn.Return<TaskChoice, SubcommandError> {
  const taskId =
    taskRef === undefined
      ? undefined
      : yield* workspaceCommand.resolveTaskId(lifecycle, taskRef).pipe(
          Effect.mapError(
            cause =>
              new SubcommandError({
                message: errorText(cause),
                cause,
              })
          )
        )
  const views = yield* lifecycle.inspect({ cwd: repositoryRoot }).pipe(
    Effect.mapError(
      cause =>
        new SubcommandError({
          message: `Checkout inspection failed: ${errorText(cause)}`,
          cause,
        })
    )
  )
  const resumable = workspaceCommand.resumableWorkspaces(views)
  const candidates =
    taskId === undefined
      ? resumable
      : resumable.filter(candidate => candidate.selection.taskId === taskId)
  const [only] = candidates
  if (only === undefined)
    return {
      kind: 'refused',
      reason:
        taskId === undefined
          ? workspaceCommand.notResumableText({ repositoryRoot }, views)
          : workspaceCommand.notResumableText(
              { repositoryRoot, taskId },
              views.filter(view => view.taskId === taskId)
            ),
    }
  if (taskId !== undefined && candidates.length === 1) return { kind: 'chosen', candidate: only }
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true)
    return {
      kind: 'refused',
      reason:
        taskId === undefined
          ? `Choosing paused work in ${repositoryRoot} needs an interactive terminal.`
          : `Task ${taskId} retains several checkouts of ${repositoryRoot}; choosing one needs an interactive terminal.`,
    }
  const { chooseWorkspace } = yield* Effect.tryPromise({
    try: () => import('./repository-picker.ts'),
    catch: cause =>
      new SubcommandError({
        message: `Cannot load repository picker module: ${errorText(cause)}`,
        cause,
      }),
  })
  const index = yield* chooseWorkspace(
    packageRoot,
    repositoryRoot,
    candidates.map(({ view }) => ({
      head: workspaceCommand.headText(view.head),
      subject: workspaceCommand.headSubject(view.head),
      path: view.path,
      lastUsed: view.lastUsedAt,
    }))
  ).pipe(
    Effect.mapError(
      cause =>
        new SubcommandError({
          message: `Cannot open the list of paused work: ${errorText(cause)}`,
          cause,
        })
    )
  )
  const candidate = index === undefined ? undefined : candidates[index]
  return candidate === undefined ? { kind: 'cancelled' } : { kind: 'chosen', candidate }
})
