import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import type * as Scope from 'effect/Scope'
import { errorText } from '../core/error-text.ts'
import type * as WorkspaceCommand from '../workspace/command.ts'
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
    'dev workspace list',
    lifecycle.value.release({ taskId })
  )
})
