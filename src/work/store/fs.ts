import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, lstatSync, mkdirSync, openSync, unlinkSync } from 'node:fs'
import { lstat, mkdir, open as openNative, rename, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  WorkPersistenceError,
  decodeAttemptRecord,
  isAttemptId,
  type AttemptId,
  type AttemptRecord,
} from '../domain.ts'

const LOG_FILES = { stdout: 'stdout.log', stderr: 'stderr.log', result: 'result.txt' } as const
const DEFAULT_LOG_READ_BYTES = 12000
const MAX_LOG_READ_BYTES = 64000
const CHOOSE_VALID_RUN_AND_STREAM = 'Choose a valid run and stream'
const UNSAFE_PATH_CODES = new Set(['ELOOP', 'ENOTDIR', 'EISDIR'])

export type LogStream = keyof typeof LOG_FILES

export interface LogRead {
  readonly available: boolean
  readonly path: string
  readonly reason?: string
  readonly offset?: number
  readonly nextOffset?: number | null
  readonly size?: number
  readonly truncated?: boolean
  readonly text?: string
}

export interface PersistencePaths {
  readonly home: string
  readonly root: string
  readonly databasePath: string
  readonly work: string
  readonly databaseExists: boolean
}

export class StoreFault extends Schema.TaggedError<StoreFault, { readonly brand: unique symbol }>()(
  'StoreFault',
  { code: Schema.String }
) {}

export const fail = (code: string): never => {
  throw new StoreFault({ code })
}

export const codeOf = (cause: unknown): string | undefined => {
  if (!(cause instanceof Error) || !('code' in cause)) return undefined
  const { code } = cause
  return typeof code === 'string' && code !== '' ? code : undefined
}

export const looksCorrupt = (cause: unknown): boolean =>
  cause instanceof Error &&
  /not a database|malformed|file is encrypted|database disk image/i.test(cause.message)

export const isRecordUnavailable = (error: WorkPersistenceError): boolean =>
  error.code === 'record-unavailable'

const persistenceMessage = (code: string): string => {
  if (code === 'unsupported-format') return 'Saved runs have an invalid layout'
  if (code === 'corrupt-database') return 'Saved runs database is corrupt'
  if (code === 'unsafe-path') return 'Unsafe path for saved runs'
  if (code === 'unsafe-sqlite') return 'Installed SQLite runtime is unsafe for WAL storage'
  if (code === 'revision-conflict') return 'Saved run changed during update'
  if (code === 'owner-conflict') return 'Saved run identity mismatch'
  if (code === 'record-unavailable') return 'Saved run unavailable'
  if (code === 'invalid-record') return 'Invalid saved run'
  if (code === 'session-mismatch') return 'Saved run belongs to another conversation'
  if (code === 'store-closed') return 'Storage for saved runs is closed'
  return 'Could not access saved runs'
}

export const persistenceError = (cause: unknown): WorkPersistenceError => {
  let code: string
  if (cause instanceof StoreFault) ({ code } = cause)
  else if (looksCorrupt(cause)) code = 'corrupt-database'
  else code = codeOf(cause) ?? 'persistence-failed'
  return new WorkPersistenceError({ code, message: persistenceMessage(code) })
}

export const toStoreFault = (cause: unknown): StoreFault => {
  if (cause instanceof StoreFault) return cause
  if (looksCorrupt(cause)) return new StoreFault({ code: 'corrupt-database' })
  return new StoreFault({ code: 'database-unavailable' })
}

const pathFailure = (cause: unknown): StoreFault => {
  if (cause instanceof StoreFault) return cause
  const code = codeOf(cause)
  if (code !== undefined && UNSAFE_PATH_CODES.has(code))
    return new StoreFault({ code: 'unsafe-path' })
  return new StoreFault({ code: code ?? 'persistence-failed' })
}

export const safeRecord = (value: unknown): AttemptRecord => {
  try {
    return decodeAttemptRecord(value)
  } catch {
    return fail('invalid-record')
  }
}

export const compactText = (text: string, limit = 6000): string =>
  text.length <= limit ? text : `${text.slice(0, limit)}\n[truncated; full output is retained]`

const optionalLstat = async (
  path: string
): Promise<Awaited<ReturnType<typeof lstat>> | undefined> => {
  try {
    return await lstat(path)
  } catch (cause) {
    if (codeOf(cause) === 'ENOENT') return undefined
    throw pathFailure(cause)
  }
}

const lstatPath = (
  path: string
): Effect.Effect<Awaited<ReturnType<typeof lstat>> | undefined, WorkPersistenceError> =>
  Effect.tryPromise({
    try: () => optionalLstat(path),
    catch: persistenceError,
  })

const ensureWorkDirectory = (path: string): void => {
  const openDir = (): void => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    closeSync(fd)
  }
  try {
    openDir()
    return
  } catch (cause) {
    if (codeOf(cause) !== 'ENOENT') throw pathFailure(cause)
  }
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    openDir()
  } catch (cause) {
    throw pathFailure(cause)
  }
}

export const preparePersistence = (dataHome: string): PersistencePaths => {
  const home = resolve(dataHome)
  const work = join(home, 'work')
  const root = join(work, 'attempts')
  const databasePath = join(work, 'attempts.sqlite')
  ensureWorkDirectory(home)
  ensureWorkDirectory(work)
  ensureWorkDirectory(root)
  let databaseExists = false
  try {
    const info = lstatSync(databasePath)
    if (info.isSymbolicLink() || !info.isFile()) fail('unsafe-path')
    databaseExists = true
  } catch (cause) {
    if (cause instanceof StoreFault) throw cause
    if (codeOf(cause) !== 'ENOENT') throw pathFailure(cause)
  }
  return { home, root, databasePath, work, databaseExists }
}

export const makeRecordDirectory = async (root: string, id: AttemptId): Promise<void> => {
  const path = join(root, id)
  try {
    await mkdir(path, { mode: 0o700 })
  } catch (cause) {
    if (codeOf(cause) === 'EEXIST') fail('owner-conflict')
    throw pathFailure(cause)
  }
}

export const removeDirectory = async (root: string, id: AttemptId): Promise<void> => {
  const path = join(root, id)
  const info = await optionalLstat(path)
  if (info === undefined) return
  if (info.isSymbolicLink() || !info.isDirectory()) fail('unsafe-path')
  try {
    await rm(path, { recursive: true, force: true })
  } catch (cause) {
    throw pathFailure(cause)
  }
  if ((await optionalLstat(path)) !== undefined) fail('persistence-failed')
}

export const discardRecordDirectory = (root: string, id: AttemptId): Promise<void> =>
  rm(join(root, id), { recursive: true, force: true })

export const removeCandidate = (path: string): void => {
  try {
    const info = lstatSync(path)
    if (info.isSymbolicLink() || !info.isFile()) fail('unsafe-path')
    unlinkSync(path)
  } catch (cause) {
    if (codeOf(cause) !== 'ENOENT') {
      if (cause instanceof StoreFault) throw cause
      fail('database-unavailable')
    }
  }
}

const utf8SequenceLength = (first: number): number => {
  if ((first & 128) === 0) return 1
  if ((first & 224) === 192) return 2
  if ((first & 240) === 224) return 3
  if ((first & 248) === 240) return 4
  return 1
}

const removeLog = (path: string): Effect.Effect<void, WorkPersistenceError> =>
  Effect.tryPromise({
    try: () => rm(path, { force: true }),
    catch: () => persistenceError(new StoreFault({ code: 'persistence-failed' })),
  })

export const makeLogStore = (options: {
  readonly root: string
  readonly isAuthorized: (id: AttemptId) => boolean
  readonly verifyValidOwned: (id: AttemptId) => Effect.Effect<void, WorkPersistenceError>
}) => {
  const { root, isAuthorized, verifyValidOwned } = options

  const writeLog = Effect.fnUntraced(
    function* (id: AttemptId, path: string, text: string) {
      const directory = yield* lstatPath(join(root, id))
      if (directory === undefined || directory.isSymbolicLink() || !directory.isDirectory())
        return yield* persistenceError(new StoreFault({ code: 'unsafe-path' }))
      const existing = yield* lstatPath(path)
      if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile()))
        return yield* persistenceError(new StoreFault({ code: 'unsafe-path' }))
      yield* Effect.tryPromise({
        try: async () => {
          const temporary = `${path}.${randomUUID()}.tmp`
          let handle: Awaited<ReturnType<typeof openNative>> | undefined
          let renamed = false
          try {
            handle = await openNative(
              temporary,
              constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
              0o600
            )
            await handle.writeFile(text, 'utf8')
            await handle.chmod(0o600)
            await handle.close()
            handle = undefined
            await rename(temporary, path)
            renamed = true
          } finally {
            if (handle !== undefined) {
              try {
                await handle.close()
              } catch {}
            }
            if (!renamed) {
              try {
                await rm(temporary, { force: true })
              } catch {}
            }
          }
        },
        catch: cause => persistenceError(pathFailure(cause)),
      })
    },
    Effect.mapError(cause =>
      cause instanceof WorkPersistenceError
        ? cause
        : persistenceError(new StoreFault({ code: 'persistence-failed' }))
    )
  )

  const plannedLogPath = (id: AttemptId, stream: LogStream): string => {
    if (!isAttemptId(id) || !Object.hasOwn(LOG_FILES, stream))
      throw new Error(CHOOSE_VALID_RUN_AND_STREAM)
    return join(root, id, LOG_FILES[stream])
  }

  const logPath = (id: AttemptId, stream: LogStream): string => {
    if (!isAuthorized(id)) throw new Error(CHOOSE_VALID_RUN_AND_STREAM)
    return plannedLogPath(id, stream)
  }

  const saveResult = Effect.fnUntraced(function* (
    id: AttemptId,
    text: string
  ): Effect.fn.Return<void, WorkPersistenceError> {
    yield* verifyValidOwned(id)
    const path = logPath(id, 'result')
    yield* writeLog(id, path, text)
    const checked = yield* Effect.exit(verifyValidOwned(id))
    if (Exit.isFailure(checked)) {
      yield* removeLog(path).pipe(Effect.ignore)
      return yield* Effect.failCause(checked.cause)
    }
  })

  const readLogFile = Effect.fnUntraced(
    function* (
      id: AttemptId,
      stream: LogStream,
      offset?: number,
      limit: number = DEFAULT_LOG_READ_BYTES
    ) {
      const path = logPath(id, stream)
      return yield* Effect.tryPromise({
        try: async () => {
          let handle: Awaited<ReturnType<typeof openNative>>
          try {
            handle = await openNative(
              path,
              constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
            )
          } catch (cause) {
            if (codeOf(cause) === 'ENOENT')
              return {
                available: false as const,
                path,
                reason: 'Log unavailable or expired',
              }
            throw pathFailure(cause)
          }
          try {
            const info = await handle.stat({ bigint: true })
            if (!info.isFile()) fail('unsafe-path')
            const size = Number(info.size)
            if (!Number.isSafeInteger(size)) fail('invalid-record')
            const start = offset ?? Math.max(0, size - limit)
            const want = Math.min(limit, Math.max(0, size - start))
            const buffer = new Uint8Array(want)
            let bytes = 0
            while (bytes < want) {
              const result = await handle.read(buffer, bytes, want - bytes, start + bytes)
              if (result.bytesRead === 0) break
              bytes += result.bytesRead
            }
            const raw = buffer.subarray(0, bytes)
            let trimStart = 0
            if (start > 0)
              while (trimStart < raw.byteLength && ((raw[trimStart] ?? 0) & 192) === 128)
                trimStart += 1
            let trimEnd = raw.byteLength
            if (start + raw.byteLength < size && trimEnd > trimStart) {
              let lead = trimEnd - 1
              while (lead > trimStart && ((raw[lead] ?? 0) & 192) === 128) lead -= 1
              const expected = utf8SequenceLength(raw[lead] ?? 0)
              if (trimEnd - lead < expected) trimEnd = lead
            }
            const alignedStart = trimStart < trimEnd ? start + trimStart : start
            const chunk = trimStart < trimEnd ? raw.subarray(trimStart, trimEnd) : raw
            const end = alignedStart + chunk.byteLength
            return {
              available: true as const,
              path,
              offset: alignedStart,
              nextOffset: end < size ? end : null,
              size,
              truncated: alignedStart > 0 || end < size,
              text: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('utf8'),
            }
          } finally {
            try {
              await handle.close()
            } catch {}
          }
        },
        catch: cause => persistenceError(cause),
      })
    },
    Effect.mapError(cause =>
      cause instanceof WorkPersistenceError
        ? cause
        : persistenceError(new StoreFault({ code: 'persistence-failed' }))
    )
  )

  const readLogs = Effect.fnUntraced(function* (
    id: AttemptId,
    requests: readonly {
      readonly stream: LogStream
      readonly offset?: number
      readonly limit?: number
    }[]
  ) {
    for (const request of requests) {
      const limit = request.limit ?? DEFAULT_LOG_READ_BYTES
      if (
        (request.offset !== undefined &&
          (!Number.isSafeInteger(request.offset) || request.offset < 0)) ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > MAX_LOG_READ_BYTES
      )
        return yield* persistenceError(new StoreFault({ code: 'invalid-record' }))
    }
    yield* verifyValidOwned(id)
    const directory = yield* lstatPath(join(root, id))
    if (directory === undefined || directory.isSymbolicLink() || !directory.isDirectory())
      return yield* persistenceError(new StoreFault({ code: 'unsafe-path' }))
    return yield* Effect.forEach(
      requests,
      request => readLogFile(id, request.stream, request.offset, request.limit),
      { concurrency: 'unbounded' }
    )
  })

  const readLog = (
    id: AttemptId,
    stream: LogStream = 'stdout',
    offset?: number,
    limit: number = DEFAULT_LOG_READ_BYTES
  ): Effect.Effect<LogRead, WorkPersistenceError> =>
    readLogs(id, [{ stream, ...(offset === undefined ? {} : { offset }), limit }]).pipe(
      Effect.flatMap(([first]) =>
        first === undefined
          ? persistenceError(new StoreFault({ code: 'persistence-failed' }))
          : Effect.succeed(first)
      )
    )

  return {
    plannedLogPath,
    logPath,
    saveResult,
    readLog,
    readLogs,
  }
}
