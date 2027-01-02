import { constants } from 'node:fs'
import { mkdir, open } from 'node:fs/promises'
import type { EditOperations, WriteOperations } from '@earendil-works/pi-coding-agent'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import type { WorkspaceAttachment, WorkspaceError, WorkspaceGrant } from './domain.ts'
import {
  assertDestinationUnchanged,
  isWithin,
  type WriteDestination,
  type WriteScope,
} from './paths.ts'
import { errorText, hasErrorCode } from '../core/error-text.ts'

export class NativeWriteRefused extends Schema.TaggedError<
  NativeWriteRefused,
  { readonly brand: unique symbol }
>()('NativeWriteRefused', { message: Schema.String }) {}

export interface NativeWriteAdmission {
  readonly toolCallId: string
  readonly scope: WriteScope
  readonly destination: WriteDestination
  readonly lifecycle:
    | {
        readonly kind: 'workspace'
        readonly attachment: WorkspaceAttachment
        readonly grant: WorkspaceGrant
      }
    | { readonly kind: 'local'; readonly validate: Effect.Effect<void, WorkspaceError> }
}

interface NativeWrite extends NativeWriteAdmission {
  readonly identity: string
  started?: Effect.Effect<void, WorkspaceError>
}

export interface NativeWrites {
  readonly writeOperations: WriteOperations
  readonly editOperations: EditOperations
  has(toolCallId: string): boolean
  admit(input: NativeWriteAdmission): Effect.Effect<void, NativeWriteRefused>
  finish(toolCallId: string): Effect.Effect<void>
  readonly settle: Effect.Effect<void>
}

const SETTLE_WAIT = Duration.seconds(2)

const destinationIdentity = (path: string): string =>
  path.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')

const NO_FOLLOW_WRITE =
  constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK
const NO_FOLLOW_READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const NO_FOLLOW_ACCESS = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK

export const makeNativeWrites = (options: {
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>
  readonly onError: (message: string) => void
  readonly onWriteComplete?: (path: string, checkout: string | undefined) => void
}): NativeWrites => {
  const { runPromise, onError, onWriteComplete } = options
  const writes = new Map<string, NativeWrite>()
  const inFlight = new Set<Deferred.Deferred<void>>()
  let closing = false

  const complete = (write: NativeWrite): Effect.Effect<void> =>
    Effect.suspend(() => {
      writes.delete(write.toolCallId)
      if (write.lifecycle.kind === 'local') return Effect.void
      return write.lifecycle.attachment
        .reportExecution(write.lifecycle.grant, { kind: 'operation-completed' })
        .pipe(
          Effect.catch(error =>
            Effect.sync(() =>
              onError(
                `Dev could not confirm file write ${write.toolCallId} ended: ${error.message}`
              )
            )
          )
        )
    })

  const matchAndStart = Effect.fnUntraced(function* (
    path: string,
    role: 'destination' | 'parent'
  ): Effect.fn.Return<readonly NativeWrite[], NativeWriteRefused | WorkspaceError> {
    const matched = [...writes.values()].filter(write =>
      role === 'destination'
        ? write.destination.operand === path
        : write.destination.operand !== path && isWithin(path, write.destination.operand)
    )
    if (matched.length === 0)
      return yield* new NativeWriteRefused({
        message: `No write permission for ${path}`,
      })
    for (const write of matched) {
      if (
        write.lifecycle.kind === 'local' ||
        write.started !== undefined ||
        write.destination.operand !== write.destination.path
      ) {
        yield* Effect.try({
          try: () => assertDestinationUnchanged(write.scope, write.destination),
          catch: cause => new NativeWriteRefused({ message: errorText(cause) }),
        })
      }
      if (write.lifecycle.kind === 'local') yield* write.lifecycle.validate
      else {
        write.started ??= yield* Effect.cached(
          write.lifecycle.attachment.reportExecution(write.lifecycle.grant, {
            kind: 'operation-started',
          })
        )
        yield* write.started
      }
    }
    return matched
  })

  const operate = <A>(
    path: string,
    role: 'destination' | 'parent',
    operation: (matched: readonly NativeWrite[]) => Promise<A>
  ): Promise<A> =>
    runPromise(
      Effect.suspend(() => {
        if (closing)
          return Effect.fail(
            new NativeWriteRefused({
              message: 'The session is closing; the file operation was not run',
            })
          )
        const done = Deferred.makeUnsafe<void>()
        inFlight.add(done)
        return matchAndStart(path, role).pipe(
          Effect.flatMap(matched => Effect.promise(() => operation(matched))),
          Effect.ensuring(
            Effect.sync(() => {
              inFlight.delete(done)
              Deferred.doneUnsafe(done, Exit.void)
            })
          )
        )
      })
    )

  const writeFileOperation = (path: string, content: string) =>
    operate(path, 'destination', async matched => {
      const handle = await open(path, NO_FOLLOW_WRITE)
      try {
        const info = await handle.stat()
        if (!info.isFile())
          throw new NativeWriteRefused({
            message: 'Write destination must be a regular file',
          })
        await handle.truncate(0)
        await handle.writeFile(content, { encoding: 'utf-8' })
        for (const write of matched) {
          const checkout =
            write.destination.kind === 'foreign' ? write.destination.checkout : write.scope.checkout
          onWriteComplete?.(path, checkout)
        }
      } finally {
        try {
          await handle.close()
        } catch {}
      }
    })

  return {
    writeOperations: {
      mkdir: dir =>
        operate(dir, 'parent', async () => {
          await mkdir(dir, { recursive: true })
        }),
      writeFile: writeFileOperation,
    },
    editOperations: {
      access: path =>
        operate(path, 'destination', async () => {
          let handle
          try {
            handle = await open(path, NO_FOLLOW_ACCESS)
          } catch (cause) {
            if (hasErrorCode(cause, 'ENOENT')) throw new Error(errorText(cause), { cause })
            throw cause
          }
          try {
            const info = await handle.stat()
            if (!info.isFile())
              throw new NativeWriteRefused({
                message: 'Write destination must be a regular file',
              })
          } finally {
            try {
              await handle.close()
            } catch {}
          }
        }),
      readFile: path =>
        operate(path, 'destination', async () => {
          const handle = await open(path, NO_FOLLOW_READ)
          try {
            const info = await handle.stat()
            if (!info.isFile())
              throw new NativeWriteRefused({
                message: 'Write destination must be a regular file',
              })
            return await handle.readFile()
          } finally {
            try {
              await handle.close()
            } catch {}
          }
        }),
      writeFile: writeFileOperation,
    },
    admit: input =>
      Effect.suspend(() => {
        if (closing)
          return Effect.fail(new NativeWriteRefused({ message: 'The session is closing' }))
        const destination = input.destination.path
        if (
          input.lifecycle.kind === 'workspace' &&
          (input.destination.kind !== 'workspace' || input.lifecycle.grant.path !== destination)
        )
          return Effect.fail(
            new NativeWriteRefused({
              message: 'The file path does not match the one dev checked',
            })
          )
        const identity = destinationIdentity(destination)
        if ([...writes.values()].some(write => write.identity === identity))
          return Effect.fail(
            new NativeWriteRefused({
              message: `Another write to ${destination} has not finished`,
            })
          )
        writes.set(input.toolCallId, { ...input, identity })
        return Effect.void
      }),
    has: toolCallId => writes.has(toolCallId),
    finish: toolCallId =>
      Effect.suspend(() => {
        const write = writes.get(toolCallId)
        return write === undefined ? Effect.void : complete(write)
      }),
    settle: Effect.gen(function* () {
      closing = true
      const drained = yield* Effect.forEach([...inFlight], Deferred.await, {
        discard: true,
        concurrency: 1,
      }).pipe(
        Effect.as(true),
        Effect.timeoutOrElse({ duration: SETTLE_WAIT, orElse: () => Effect.succeed(false) })
      )
      if (drained)
        yield* Effect.forEach([...writes.values()], complete, {
          concurrency: 'unbounded',
          discard: true,
        })
      else
        yield* Effect.sync(() => {
          writes.clear()
        })
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          closing = false
        })
      )
    ),
  }
}
