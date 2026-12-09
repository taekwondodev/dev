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
import type { BrowserOwnerStatus } from '../web/browser-admin.ts'
import type { WorkspaceLifecycle } from '../workspace/index.ts'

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

const write = (text: string, stream: NodeJS.WriteStream = process.stdout): Effect.Effect<void> =>
  Effect.sync(() => {
    stream.write(`${text}\n`)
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
    yield* write(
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
    yield* write(errorText(Cause.squash(outcome.cause)), process.stderr)
    return 1
  }
  yield* write(outcome.value)
  return 0
})

const ORB_USAGE = 'Use: dev orb setup | dev orb delete <orb-id>.'

const printLine = (line: string): void => {
  process.stdout.write(`${line}\n`)
}

export const orbCommand = Effect.fnUntraced(function* (
  args: readonly string[],
  dataHome: string,
  workspaceLifecycle: Effect.Effect<WorkspaceLifecycle, never, Scope.Scope>
): Effect.fn.Return<number, SubcommandError, FileSystem.FileSystem | Scope.Scope> {
  const [command, ...rest] = args
  const deleting = command === 'delete' && rest.length === 1
  if (!(command === 'setup' && rest.length === 0) && !deleting) {
    yield* write(
      `${args.length === 0 ? 'Missing orb command' : `Unknown orb command: ${args.join(' ')}`}. ${ORB_USAGE}`,
      process.stderr
    )
    return 2
  }
  if (!deleting && (process.stdin.isTTY !== true || process.stdout.isTTY !== true)) {
    yield* write(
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
  return yield* (
    deleting
      ? Effect.flatMap(workspaceLifecycle, lifecycle =>
          orb.deleteOrbById({ dataHome, orbId: rest[0] ?? '', lifecycle, print: printLine })
        )
      : orb.setupOrb({ dataHome, prompt: orb.terminalPrompt, print: printLine })
  ).pipe(
    Effect.provide(spawnerLayer),
    Effect.as(0),
    Effect.catch(error =>
      Effect.as(write(error.message, process.stderr), error.status === 130 ? 130 : 1)
    )
  )
})
