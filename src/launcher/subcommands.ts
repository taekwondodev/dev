import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import * as Cause from 'effect/Cause'
import * as DateTime from 'effect/DateTime'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import type * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { errorText } from '../core/error-text.ts'
import type { BrowserOwnerStatus } from '../web/index.ts'
import type * as WorkspaceCommand from '../workspace/command.ts'
import type { ResumeCandidate } from '../workspace/command.ts'
import type {
  WorkspaceError,
  WorkspaceId,
  WorkspaceLifecycle,
  WorkspaceReleaseResult,
} from '../workspace/index.ts'
import { askConfirmation, writeLine } from './confirmation.ts'

export type ReleaseExitCode = ReturnType<typeof WorkspaceCommand.releaseExitCode> | 130

export class SubcommandError extends Schema.TaggedError<
  SubcommandError,
  { readonly brand: unique symbol }
>()('SubcommandError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const loadModule = <A>(message: string, load: () => Promise<A>) =>
  Effect.tryPromise({
    try: load,
    catch: cause => new SubcommandError({ message: `${message}: ${errorText(cause)}`, cause }),
  })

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
  taskId: WorkspaceId
): Effect.fn.Return<ReleaseExitCode, never, Scope.Scope> {
  const lifecycle = yield* Effect.exit(workspaceLifecycle)
  if (Exit.isFailure(lifecycle)) {
    yield* writeLine(
      releaseInspectionFailedText(errorText(Cause.squash(lifecycle.cause))),
      process.stderr
    )
    return 1
  }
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

const formatOwner = (owner: BrowserOwnerStatus['owner']): string => {
  switch (owner.kind) {
    case 'absent':
      return 'browser service: stopped; the next Chrome read starts it'
    case 'unavailable':
      return `browser service: ${owner.message}`
    case 'live':
      return `browser service: running with ${owner.activity.clients} connection(s), ${owner.activity.rendering} rendering, ${owner.activity.queued} queued, Chrome ${owner.activity.chrome ? 'live' : 'closed'}${owner.activity.draining ? ', shutting down' : ''}${owner.activity.unobserved === undefined ? '' : `; unverified Chrome shutdown: ${owner.activity.unobserved}`}`
  }
}

const formatBrowserStatus = (status: BrowserOwnerStatus): string =>
  [
    `chrome: ${status.profile.chrome ?? 'not installed in /Applications or ~/Applications'}`,
    `source profile: ${status.profile.source}/${status.profile.profileDirectory}`,
    `authenticated rendering: ${status.profile.enabled ? 'enabled' : 'disabled (dev browser enable)'}`,
    `dev copy: ${
      status.profile.copy === undefined
        ? 'absent'
        : `${status.profile.copy.complete ? 'complete' : 'incomplete'}, refreshed ${DateTime.formatIso(DateTime.makeUnsafe(status.profile.copy.refreshedAt))} from ${status.profile.copy.source}/${status.profile.copy.profileDirectory}`
    }`,
    `in use: ${status.profile.inUse ? 'yes, Chrome uses the copy or is not yet confirmed closed' : 'no'}`,
    formatOwner(status.owner),
  ].join('\n')

const BrowserSubcommand = Schema.Literals(['status', 'revoke', 'enable'])
const REVOKE_SETTLE = Duration.seconds(10)

export const browserCommand = Effect.fnUntraced(function* (
  args: readonly string[],
  dataHome: string
): Effect.fn.Return<number, SubcommandError> {
  const [first = 'status', ...rest] = args
  const command = Schema.decodeUnknownOption(BrowserSubcommand)(first)
  if (rest.length > 0 || Option.isNone(command)) {
    yield* writeLine(
      `Unknown browser command: ${args.join(' ')}. Use: dev browser [status | revoke | enable].`,
      process.stderr
    )
    return 2
  }
  const { makeBrowserAdmin } = yield* loadModule(
    'Cannot load browser admin module',
    () => import('../web/browser-admin.ts')
  )
  const owner = makeBrowserAdmin({ dataHome })
  const operations = {
    status: Effect.map(owner.status, formatBrowserStatus),
    enable: Effect.as(
      owner.enable,
      'Authenticated browser rendering is enabled for this data home.'
    ),
    revoke: Effect.map(owner.revoke(REVOKE_SETTLE), revoked => {
      switch (revoked.kind) {
        case 'removed':
          return `Authenticated browser rendering is disabled and dev's profile copy was deleted: ${revoked.path}. Your Chrome profile was not touched.`
        case 'already-absent':
          return 'Authenticated browser rendering is disabled; dev held no profile copy. Your Chrome profile was not touched.'
        case 'kept-live':
          return `Authenticated browser rendering is disabled: no further launch will use the copy. The copy at ${revoked.path} was kept because reads were still draining or Chrome's shutdown could not be verified; rerun dev browser revoke once they finish. Your Chrome profile was not touched.`
      }
    }),
  }
  const outcome = yield* Effect.exit(operations[command.value])
  if (Exit.isFailure(outcome)) {
    yield* writeLine(errorText(Cause.squash(outcome.cause)), process.stderr)
    return 1
  }
  yield* writeLine(outcome.value)
  return 0
})

const ORB_USAGE = 'Use: dev orb setup | dev orb delete <orb-id>.'

const printLine = (line: string): void => {
  process.stdout.write(`${line}\n`)
}

export const orbCommand = Effect.fnUntraced(function* (
  args: readonly string[],
  dataHome: string,
  workspaceLifecycle: Effect.Effect<WorkspaceLifecycle, unknown, Scope.Scope>
): Effect.fn.Return<number, SubcommandError, FileSystem.FileSystem | Scope.Scope> {
  const [command, ...rest] = args
  const deleting = command === 'delete' && rest.length === 1
  if (!(command === 'setup' && rest.length === 0) && !deleting) {
    yield* writeLine(
      `${args.length === 0 ? 'Missing orb command' : `Unknown orb command: ${args.join(' ')}`}. ${ORB_USAGE}`,
      process.stderr
    )
    return 2
  }
  if (!deleting && (process.stdin.isTTY !== true || process.stdout.isTTY !== true)) {
    yield* writeLine(
      'dev orb setup asks for the password at an interactive terminal; nothing was written.',
      process.stderr
    )
    return 2
  }
  const { orb, spawner } = yield* Effect.all(
    {
      orb: loadModule('Cannot load orb mode', () => import('../orb/command.ts')),
      spawner: loadModule(
        'Cannot load process spawner',
        () => import('@effect/platform-node/NodeChildProcessSpawner')
      ),
    },
    { concurrency: 'unbounded' }
  )
  const spawnerLayer = spawner.layer.pipe(
    Layer.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))
  )
  const lifecycle = deleting
    ? yield* workspaceLifecycle.pipe(
        Effect.mapError(
          cause =>
            new SubcommandError({
              message: `Cannot load checkout lifecycle: ${errorText(cause)}`,
              cause,
            })
        )
      )
    : undefined
  return yield* (
    lifecycle === undefined
      ? orb.setupOrb({ dataHome, prompt: orb.terminalPrompt, print: printLine })
      : orb.deleteOrbById({ dataHome, orbId: rest[0] ?? '', lifecycle, print: printLine })
  ).pipe(
    Effect.provide(spawnerLayer),
    Effect.as(0),
    Effect.catch(error =>
      Effect.as(writeLine(error.message, process.stderr), error.status === 130 ? 130 : 1)
    )
  )
})

export type TaskChoice =
  | { readonly kind: 'chosen'; readonly candidate: ResumeCandidate }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'cancelled' }

export const chooseTask = Effect.fnUntraced(function* (
  workspaceCommand: typeof WorkspaceCommand,
  lifecycle: WorkspaceLifecycle,
  repositoryRoot: string,
  taskId: WorkspaceId | undefined,
  packageRoot: string
): Effect.fn.Return<TaskChoice, SubcommandError> {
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
  const { chooseWorkspace } = yield* loadModule(
    'Cannot load repository picker module',
    () => import('./repository-picker.ts')
  )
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
