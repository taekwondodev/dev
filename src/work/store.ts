import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  unlinkSync,
} from 'node:fs'
import { lstat, mkdir, open as openNative, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { systemErrorName } from '../core/error-text.ts'
import { native } from '../core/native.ts'
import { compareVersion, parseVersion, walResetSafe } from '../core/sqlite-version.ts'
import {
  OwnerIdentitySchema,
  WorkPersistenceError,
  asAttemptId,
  decodeAttemptRecord,
  isAttemptId,
  type AttemptId,
  type AttemptRecord,
  type OwnerIdentity,
  type SessionId,
} from './domain.ts'

export const WORK_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const WORK_RETENTION_COUNT = 64

export interface ProtectedReferences {
  readonly sessionIds: readonly SessionId[]
  readonly files: readonly string[]
}

const LOG_FILES = { stdout: 'stdout.log', stderr: 'stderr.log', result: 'result.txt' } as const
const BUSY_TIMEOUT_MS = 5000
const DEFAULT_LOG_READ_BYTES = 12000
const MAX_LOG_READ_BYTES = 64000

const CANONICAL_DDL = [
  {
    type: 'table',
    name: 'attempts',
    table: 'attempts',
    sql: `CREATE TABLE attempts(
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    generation TEXT NOT NULL,
    owner_attempt_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('process', 'agent')),
    controller_pid INTEGER NOT NULL,
    started_at REAL NOT NULL,
    completed_at REAL,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL,
    retention_blocked INTEGER NOT NULL DEFAULT 0 CHECK(retention_blocked IN (0, 1))
  ) STRICT`,
  },
  {
    type: 'index',
    name: 'attempts_by_session',
    table: 'attempts',
    sql: 'CREATE INDEX attempts_by_session ON attempts(session_id, started_at DESC, id ASC)',
  },
  {
    type: 'index',
    name: 'attempts_completed',
    table: 'attempts',
    sql: `CREATE INDEX attempts_completed ON attempts(completed_at DESC, id ASC)
    WHERE completed_at IS NOT NULL AND retention_blocked = 0`,
  },
  {
    type: 'trigger',
    name: 'attempts_reconsider_retention',
    table: 'attempts',
    sql: `CREATE TRIGGER attempts_reconsider_retention
    AFTER UPDATE OF id, session_id, task_id, generation, owner_attempt_id, kind,
      controller_pid, started_at, completed_at, revision, payload ON attempts
    WHEN OLD.retention_blocked = 1
    BEGIN
      UPDATE attempts SET retention_blocked = 0 WHERE id = NEW.id;
    END`,
  },
  {
    type: 'table',
    name: 'cleanup',
    table: 'cleanup',
    sql: 'CREATE TABLE cleanup(id TEXT PRIMARY KEY) STRICT',
  },
] as const

const CANONICAL_SCHEMA = CANONICAL_DDL.map(entry => `${entry.sql};`).join('\n')

const normalizeSql = (sql: string): string => sql.replace(/\s+/g, ' ').trim()

const compareCodePoint = (left: string, right: string): number => {
  if (left < right) return -1
  return left > right ? 1 : 0
}

const CANONICAL_CATALOG = JSON.stringify({
  objects: CANONICAL_DDL.map(entry => ({
    type: entry.type,
    name: entry.name,
    table: entry.table,
    sql: normalizeSql(entry.sql),
  })).toSorted(
    (left, right) =>
      compareCodePoint(left.type, right.type) ||
      compareCodePoint(left.name, right.name) ||
      compareCodePoint(left.table, right.table)
  ),
  tables: [
    { schema: 'main', name: 'attempts', type: 'table', columns: 12, withoutRowid: 0, strict: 1 },
    { schema: 'main', name: 'cleanup', type: 'table', columns: 1, withoutRowid: 0, strict: 1 },
  ],
})

type LogStream = keyof typeof LOG_FILES
type AttemptRecordCreateFields = Pick<AttemptRecord, 'kind' | 'cwd' | 'controllerPid'> &
  Partial<
    Pick<
      AttemptRecord,
      | 'completedAt'
      | 'pid'
      | 'access'
      | 'coordinator'
      | 'selection'
      | 'worktreePath'
      | 'workflowTaskId'
      | 'workspaceId'
      | 'workspaceUseId'
      | 'workspaceAcquisitionId'
      | 'artifactAtStart'
      | 'artifactAtCompletion'
      | 'changedDuringRun'
      | 'exitCode'
      | 'signal'
      | 'cancelRequestedAt'
      | 'cancelReason'
      | 'error'
      | 'observationError'
      | 'persistenceError'
      | 'cleanupError'
      | 'gateReleaseWarning'
      | 'deliveryError'
      | 'processObservation'
      | 'recovery'
      | 'model'
      | 'effort'
      | 'sessionFile'
      | 'resources'
      | 'context'
      | 'usage'
    >
  >

export const compactText = (text: string, limit = 6000): string =>
  text.length <= limit ? text : `${text.slice(0, limit)}\n[truncated; full output is retained]`

class StoreFault extends Schema.TaggedError<StoreFault, { readonly brand: unique symbol }>()(
  'StoreFault',
  { code: Schema.String }
) {}

const fail = (code: string): never => {
  throw new StoreFault({ code })
}

const codeOf = (cause: unknown): string | undefined => {
  if (!(cause instanceof Error) || !('code' in cause)) return undefined
  const { code } = cause
  return typeof code === 'string' && code !== '' ? code : undefined
}

const looksCorrupt = (cause: unknown): boolean =>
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

const persistenceError = (cause: unknown): WorkPersistenceError => {
  let code: string
  if (cause instanceof StoreFault) ({ code } = cause)
  else if (looksCorrupt(cause)) code = 'corrupt-database'
  else code = codeOf(cause) ?? 'persistence-failed'
  return new WorkPersistenceError({ code, message: persistenceMessage(code) })
}

const safeRecord = (value: unknown): AttemptRecord => {
  try {
    return decodeAttemptRecord(value)
  } catch {
    return fail('invalid-record')
  }
}

const UNSAFE_PATH_CODES = new Set(['ELOOP', 'ENOTDIR', 'EISDIR'])

const pathFailure = (cause: unknown): StoreFault => {
  if (cause instanceof StoreFault) return cause
  const code = codeOf(cause)
  if (code !== undefined && UNSAFE_PATH_CODES.has(code))
    return new StoreFault({ code: 'unsafe-path' })
  return new StoreFault({ code: code ?? 'persistence-failed' })
}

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

const openManagedPath = async (
  path: string,
  directory: boolean,
  optional = false
): Promise<
  | {
      readonly handle: Awaited<ReturnType<typeof openNative>>
      readonly mode: number
      readonly currentMode: number
    }
  | undefined
> => {
  let handle: Awaited<ReturnType<typeof openNative>> | undefined
  try {
    const flags =
      constants.O_RDONLY | constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0)
    handle = await openNative(path, flags)
    const info = await handle.stat()
    if ((directory && !info.isDirectory()) || (!directory && !info.isFile())) fail('unsafe-path')
    return { handle, mode: directory ? 0o700 : 0o600, currentMode: info.mode & 0o7777 }
  } catch (cause) {
    try {
      await handle?.close()
    } catch {}
    if (cause instanceof StoreFault) throw cause
    if (optional && codeOf(cause) === 'ENOENT') return undefined
    throw pathFailure(cause)
  }
}

const errnoCode = (err: number | undefined): string =>
  (err === undefined ? undefined : systemErrorName(err)) ?? 'persistence-failed'

const preparePersistence = (
  dataHome: string
): {
  readonly home: string
  readonly root: string
  readonly databasePath: string
  readonly work: string
  readonly databaseExists: boolean
} => {
  const home = resolve(dataHome)
  const work = join(home, 'work')
  const root = join(work, 'attempts')
  const databasePath = join(home, 'work', 'attempts.sqlite')
  const layout = native().inspectWorkStoreLayout(home, work, root, databasePath)
  if (!layout.ok) {
    if (layout.kind === 'unsafe-path') return fail('unsafe-path')
    if (layout.kind === 'unsupported-format') return fail('unsupported-format')
    return fail(errnoCode(layout.err))
  }
  return { home, root, databasePath, work, databaseExists: layout.databaseExists }
}

const utf8SequenceLength = (first: number): number => {
  if ((first & 128) === 0) return 1
  if ((first & 224) === 192) return 2
  if ((first & 240) === 224) return 3
  if ((first & 248) === 240) return 4
  return 1
}

const makeRecordDirectory = async (root: string, id: AttemptId): Promise<void> => {
  const path = join(root, id)
  const existing = await optionalLstat(path)
  if (existing !== undefined) fail('owner-conflict')
  try {
    await mkdir(path, { mode: 0o700 })
    const managed = await openManagedPath(path, true)
    if (managed === undefined) return fail('unsafe-path')
    try {
      if (managed.currentMode !== managed.mode) await managed.handle.chmod(managed.mode)
    } finally {
      await managed.handle.close()
    }
  } catch (cause) {
    throw pathFailure(cause)
  }
}

const removeDirectory = async (root: string, id: AttemptId): Promise<void> => {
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

type SqlRow = Record<string, unknown>

interface AttemptRow {
  readonly id: string
  readonly sessionId: string
  readonly taskId: string
  readonly generation: string
  readonly ownerAttemptId: string
  readonly kind: string
  readonly controllerPid: number
  readonly startedAt: number
  readonly completedAt: number | null
  readonly revision: number
  readonly payload: string
}

const nodeVersionIsSupported = (): boolean => {
  const version = parseVersion(process.versions.node)
  return version !== undefined && compareVersion(version, [26, 0, 0]) >= 0
}

const stringField = (row: SqlRow, key: string): string => {
  const value = row[key]
  return typeof value === 'string' ? value : fail('corrupt-database')
}

const numberField = (row: SqlRow, key: string): number => {
  const value = row[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : fail('corrupt-database')
}

const fieldText = (row: SqlRow | undefined, key: string): string =>
  row === undefined ? fail('corrupt-database') : stringField(row, key)

const isOwnerIdentity = Schema.is(OwnerIdentitySchema)

const AttemptRowSchema = Schema.Struct({
  id: Schema.String,
  session_id: Schema.String,
  task_id: Schema.String,
  generation: Schema.String,
  owner_attempt_id: Schema.String,
  kind: Schema.String,
  controller_pid: Schema.Int,
  started_at: Schema.Finite,
  completed_at: Schema.NullOr(Schema.Finite),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  payload: Schema.String,
}).check(
  Schema.makeFilter(row =>
    isOwnerIdentity({
      sessionId: row.session_id,
      taskId: row.task_id,
      attemptId: row.owner_attempt_id,
      generation: row.generation,
    })
  )
)
const decodeAttemptRow = Schema.decodeUnknownOption(AttemptRowSchema)

const attemptRow = (value: SqlRow): AttemptRow => {
  const decoded = decodeAttemptRow(value)
  if (Option.isNone(decoded)) return fail('corrupt-database')
  const row = decoded.value
  return {
    id: row.id,
    sessionId: row.session_id,
    taskId: row.task_id,
    generation: row.generation,
    ownerAttemptId: row.owner_attempt_id,
    kind: row.kind,
    controllerPid: row.controller_pid,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    revision: row.revision,
    payload: row.payload,
  }
}

const attemptRows = (rows: readonly SqlRow[]): AttemptRow[] => rows.map(attemptRow)

const payloadOf = (record: AttemptRecord): string => {
  try {
    const payload = JSON.stringify(record)
    return typeof payload === 'string' ? payload : fail('invalid-record')
  } catch {
    return fail('invalid-record')
  }
}

const safelyAttributable = (row: AttemptRow, sessionId: SessionId): boolean =>
  row.sessionId === sessionId && isAttemptId(row.id) && row.ownerAttemptId === row.id

const sameNullable = (left: number | undefined, right: number | null): boolean =>
  (left ?? null) === right

const agreement = (record: AttemptRecord, row: AttemptRow): boolean =>
  record.id === row.id &&
  record.owner.sessionId === row.sessionId &&
  record.owner.taskId === row.taskId &&
  record.owner.generation === row.generation &&
  record.owner.attemptId === row.ownerAttemptId &&
  record.kind === row.kind &&
  record.controllerPid === row.controllerPid &&
  record.startedAt === row.startedAt &&
  sameNullable(record.completedAt, row.completedAt) &&
  record.revision === row.revision

const decodePayload = (row: AttemptRow): AttemptRecord => {
  let value: unknown
  try {
    value = JSON.parse(row.payload)
  } catch {
    fail('corrupt-record')
  }
  let record: AttemptRecord
  try {
    record = decodeAttemptRecord(value)
  } catch {
    return fail('corrupt-record')
  }
  if (!agreement(record, row)) fail('owner-conflict')
  return record
}

const metadataOf = (record: AttemptRecord, payload: string) => ({
  id: record.id,
  sessionId: record.owner.sessionId,
  taskId: record.owner.taskId,
  generation: record.owner.generation,
  ownerAttemptId: record.owner.attemptId,
  kind: record.kind,
  controllerPid: record.controllerPid,
  startedAt: record.startedAt,
  completedAt: record.completedAt ?? null,
  revision: record.revision,
  payload,
})

const changed = (value: number | bigint): boolean => Number(value) === 1

const schemaCatalog = (db: DatabaseSync): string => {
  const objects = db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
    )
    .all()
    .map(row => ({
      type: stringField(row, 'type'),
      name: stringField(row, 'name'),
      table: stringField(row, 'tbl_name'),
      sql: normalizeSql(stringField(row, 'sql')),
    }))
  const tables = db
    .prepare('PRAGMA table_list')
    .all()
    .filter(row => {
      const name = stringField(row, 'name')
      return name !== 'sqlite_schema' && name !== 'sqlite_temp_schema'
    })
    .map(row => ({
      schema: stringField(row, 'schema'),
      name: stringField(row, 'name'),
      type: stringField(row, 'type'),
      columns: numberField(row, 'ncol'),
      withoutRowid: numberField(row, 'wr'),
      strict: numberField(row, 'strict'),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name))
  return JSON.stringify({ objects, tables })
}

const integrityIsGood = (db: DatabaseSync): boolean => {
  const row = db.prepare('PRAGMA quick_check(1)').get()
  return row !== undefined && row.quick_check === 'ok'
}

const chmodRegularFile = (path: string): void => {
  try {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink() || !stat.isFile()) fail('unsafe-path')
    if ((stat.mode & 0o7777) === 0o600) return
  } catch (cause) {
    if (cause instanceof StoreFault) throw cause
    if (codeOf(cause) === 'ENOENT') return
    throw pathFailure(cause)
  }
  let descriptor: number | undefined
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(descriptor)
    if (!info.isFile()) fail('unsafe-path')
    if ((info.mode & 0o7777) !== 0o600) fchmodSync(descriptor, 0o600)
  } catch (cause) {
    if (cause instanceof StoreFault) throw cause
    if (codeOf(cause) !== 'ENOENT') throw pathFailure(cause)
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch {}
    }
  }
}

const removeCandidate = (path: string): void => {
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

const publishCandidate = (databasePath: string): boolean => {
  const candidate = join(dirname(databasePath), `.attempts.sqlite.candidate.${randomUUID()}`)
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(candidate, { enableForeignKeyConstraints: true })
    database.exec(CANONICAL_SCHEMA)
    if (!integrityIsGood(database)) fail('corrupt-database')
    database.close()
    database = undefined
    chmodRegularFile(candidate)
    try {
      linkSync(candidate, databasePath)
      return true
    } catch (cause) {
      if (codeOf(cause) !== 'EEXIST') throw cause
      return false
    }
  } catch (cause) {
    if (cause instanceof StoreFault) throw cause
    if (looksCorrupt(cause)) return fail('corrupt-database')
    return fail('database-unavailable')
  } finally {
    try {
      database?.close()
    } finally {
      removeCandidate(candidate)
    }
  }
}

const toStoreFault = (cause: unknown): StoreFault => {
  if (cause instanceof StoreFault) return cause
  if (looksCorrupt(cause)) return new StoreFault({ code: 'corrupt-database' })
  return new StoreFault({ code: 'database-unavailable' })
}

const enableWal = Effect.fnUntraced(function* (db: DatabaseSync) {
  const deadline = performance.now() + BUSY_TIMEOUT_MS
  for (;;) {
    const attempt = yield* Effect.try({
      try: () => {
        const currentMode = fieldText(db.prepare('PRAGMA journal_mode').get(), 'journal_mode')
        if (currentMode === 'wal') return true
        const mode = fieldText(db.prepare('PRAGMA journal_mode = WAL').get(), 'journal_mode')
        if (mode !== 'wal') fail('unsafe-sqlite')
        return true
      },
      catch: (cause): 'retry' | StoreFault => {
        if (
          cause instanceof Error &&
          'errcode' in cause &&
          typeof cause.errcode === 'number' &&
          (cause.errcode & 255) === 5 &&
          performance.now() < deadline
        )
          return 'retry'
        return toStoreFault(cause)
      },
    }).pipe(
      Effect.catchIf(
        err => err === 'retry',
        () => Effect.succeed(false)
      )
    )
    if (attempt) return
    yield* Effect.sleep('10 millis')
  }
})

const prepareStatements = (db: DatabaseSync) => ({
  selectById: db.prepare('SELECT * FROM attempts WHERE id = ?'),
  selectMetaById: db.prepare(
    'SELECT id, session_id, task_id, generation, owner_attempt_id, kind, controller_pid, started_at, revision FROM attempts WHERE id = ?'
  ),
  selectPayloadById: db.prepare('SELECT payload FROM attempts WHERE id = ?'),
  activeReferences: db.prepare('SELECT * FROM attempts WHERE completed_at IS NULL'),
  retentionStats: db.prepare(
    'SELECT COUNT(*) AS count, MIN(completed_at) AS oldest FROM attempts WHERE completed_at IS NOT NULL AND retention_blocked = 0'
  ),
  retentionExpiredByAge: db.prepare(
    'SELECT * FROM attempts WHERE completed_at IS NOT NULL AND retention_blocked = 0 AND completed_at < ? ORDER BY completed_at DESC, id ASC'
  ),
  retentionCandidates: db.prepare(
    'SELECT * FROM attempts WHERE completed_at IS NOT NULL AND retention_blocked = 0 ORDER BY completed_at DESC, id ASC'
  ),
  blockRetention: db.prepare('UPDATE attempts SET retention_blocked = 1 WHERE id = ?'),
  deleteCompleted: db.prepare('DELETE FROM attempts WHERE id = ? AND completed_at = ?'),
  queueCleanup: db.prepare('INSERT OR IGNORE INTO cleanup(id) VALUES (?)'),
  cleanupIds: db.prepare('SELECT id FROM cleanup ORDER BY id ASC'),
  listBySession: db.prepare(
    'SELECT * FROM attempts WHERE session_id = ? ORDER BY started_at DESC, id ASC'
  ),
  insert: db.prepare(
    `INSERT INTO attempts(
      id, session_id, task_id, generation, owner_attempt_id, kind,
      controller_pid, started_at, completed_at, revision, payload
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ),
  update: db.prepare(
    `UPDATE attempts SET
      session_id = ?, task_id = ?, generation = ?, owner_attempt_id = ?, kind = ?,
      controller_pid = ?, started_at = ?, completed_at = ?, revision = ?, payload = ?
    WHERE id = ? AND session_id = ? AND revision = ?`
  ),
  acknowledge: db.prepare(
    'DELETE FROM cleanup WHERE id = ? AND NOT EXISTS (SELECT 1 FROM attempts WHERE id = ?)'
  ),
})

const openLocalDatabase = Effect.fnUntraced(function* (
  databasePath: string,
  databaseExists: boolean
): Effect.fn.Return<DatabaseSync, WorkPersistenceError> {
  const db = yield* Effect.try({
    try: () => {
      if (!nodeVersionIsSupported()) fail('unsafe-sqlite')
      const sqliteVersion = process.versions.sqlite
      if (sqliteVersion === undefined || !walResetSafe(sqliteVersion)) fail('unsafe-sqlite')
      const justPublished = !databaseExists && publishCandidate(databasePath)
      const opened = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true })
      try {
        opened.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`)
        if (!justPublished) {
          if (!integrityIsGood(opened)) fail('corrupt-database')
          if (schemaCatalog(opened) !== CANONICAL_CATALOG) fail('unsupported-format')
        }
        return opened
      } catch (cause) {
        try {
          opened.close()
        } catch {}
        throw cause
      }
    },
    catch: cause => persistenceError(toStoreFault(cause)),
  })
  return yield* Effect.gen(function* () {
    yield* enableWal(db).pipe(Effect.mapError(persistenceError))
    yield* Effect.try({
      try: () => {
        db.exec(
          'PRAGMA synchronous = NORMAL; PRAGMA fullfsync = OFF; PRAGMA wal_autocheckpoint = 1000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -8000;'
        )
        const journalMode = fieldText(db.prepare('PRAGMA journal_mode').get(), 'journal_mode')
        if (journalMode !== 'wal') fail('unsafe-sqlite')
        const synchronous = numberField(db.prepare('PRAGMA synchronous').get() ?? {}, 'synchronous')
        if (synchronous !== 1) fail('unsafe-sqlite')
        chmodRegularFile(databasePath)
        for (const sidecar of [
          `${databasePath}-wal`,
          `${databasePath}-shm`,
          `${databasePath}-journal`,
        ])
          chmodRegularFile(sidecar)
      },
      catch: cause => persistenceError(toStoreFault(cause)),
    })
    return db
  }).pipe(
    Effect.onError(() =>
      Effect.sync(() => {
        try {
          if (db.isOpen) db.close()
        } catch {}
      })
    )
  )
})

type AttemptRecordCreate = AttemptRecordCreateFields & {
  readonly owner: Omit<OwnerIdentity, 'attemptId'> & { readonly attemptId?: never }
}

interface LogRead {
  readonly available: boolean
  readonly path: string
  readonly reason?: string
  readonly offset?: number
  readonly nextOffset?: number | null
  readonly size?: number
  readonly truncated?: boolean
  readonly text?: string
}

const CHOOSE_VALID_RUN_AND_STREAM = 'Choose a valid run and stream'

export class WorkStore extends Context.Service<
  WorkStore,
  {
    readonly create: (
      id: AttemptId,
      fields: AttemptRecordCreate
    ) => Effect.Effect<AttemptRecord, WorkPersistenceError>
    readonly save: (record: AttemptRecord) => Effect.Effect<void, WorkPersistenceError>
    readonly read: (id: AttemptId) => Effect.Effect<AttemptRecord, WorkPersistenceError>
    readonly list: Effect.Effect<
      {
        readonly records: readonly AttemptRecord[]
        readonly unavailable: readonly { readonly id: string; readonly error: string }[]
      },
      WorkPersistenceError
    >
    readonly maintain: Effect.Effect<ProtectedReferences, WorkPersistenceError>
    readonly plannedLogPath: (id: AttemptId, stream: LogStream) => string
    readonly logPath: (id: AttemptId, stream: LogStream) => string
    readonly saveResult: (id: AttemptId, text: string) => Effect.Effect<void, WorkPersistenceError>
    readonly readLog: (
      id: AttemptId,
      stream: LogStream,
      offset?: number,
      limit?: number
    ) => Effect.Effect<LogRead, WorkPersistenceError>
    readonly prunedEpoch: () => number
    readonly readLogs: (
      id: AttemptId,
      requests: readonly {
        readonly stream: LogStream
        readonly offset?: number
        readonly limit?: number
      }[]
    ) => Effect.Effect<readonly LogRead[], WorkPersistenceError>
  }
>()('dev/work/WorkStore') {
  static readonly layer = (
    dataHome: string,
    sessionId: SessionId
  ): Layer.Layer<WorkStore, WorkPersistenceError, FileSystem.FileSystem> =>
    Layer.effect(
      WorkStore,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const paths = yield* Effect.try({
          try: () => preparePersistence(dataHome),
          catch: persistenceError,
        })
        let closed = false
        const db = yield* Effect.acquireRelease(
          openLocalDatabase(paths.databasePath, paths.databaseExists),
          connection =>
            Effect.sync(() => {
              if (closed) return
              closed = true
              try {
                if (connection.isOpen) connection.close()
              } catch {}
            })
        )
        const prepared = yield* Effect.try({
          try: () => prepareStatements(db),
          catch: persistenceError,
        })
        let cleanupMayRemain = true
        let sessionPruneEpoch = 0
        const validatedPayloads = new Map<string, string>()
        const authorized = new Set<AttemptId>()
        const { root } = paths

        const ensureOpen = (): void => {
          if (closed || !db.isOpen) fail('store-closed')
        }

        const isRowPayloadValid = (row: AttemptRow): boolean => {
          const key = `${row.revision}\0${row.payload}`
          if (validatedPayloads.get(row.id) === key) return true
          try {
            decodePayload(row)
            validatedPayloads.set(row.id, key)
            return true
          } catch {
            validatedPayloads.delete(row.id)
            return false
          }
        }

        const selectById = (id: AttemptId): AttemptRow | undefined => {
          const row = prepared.selectById.get(id)
          return row === undefined ? undefined : attemptRow(row)
        }

        const transaction = <A>(body: () => A): A => {
          db.exec('BEGIN IMMEDIATE')
          try {
            const value = body()
            db.exec('COMMIT')
            return value
          } catch (cause) {
            try {
              db.exec('ROLLBACK')
            } catch {
              throw new StoreFault({ code: 'database-unavailable' })
            }
            throw cause
          }
        }

        const readRetentionStats = (): {
          readonly count: number
          readonly oldest: number | null
        } => {
          const stats = prepared.retentionStats.get()
          const count = numberField(stats ?? {}, 'count')
          const oldestValue = stats?.oldest
          const oldest = oldestValue === null ? null : numberField(stats ?? {}, 'oldest')
          return { count, oldest }
        }

        const needsPrune = (now: number): boolean => {
          const { count, oldest } = readRetentionStats()
          return (
            count > WORK_RETENTION_COUNT || (oldest !== null && oldest < now - WORK_RETENTION_MS)
          )
        }

        const prune = (now: number): void => {
          const { count, oldest } = readRetentionStats()
          const cutoff = now - WORK_RETENTION_MS
          if (count <= WORK_RETENTION_COUNT && (oldest === null || oldest >= cutoff)) return
          if (count <= WORK_RETENTION_COUNT) {
            for (const row of attemptRows(prepared.retentionExpiredByAge.all(cutoff))) {
              if (!isRowPayloadValid(row)) {
                prepared.blockRetention.run(row.id)
                continue
              }
              const { completedAt, id } = row
              if (completedAt === null) continue
              const deleted = prepared.deleteCompleted.run(id, completedAt)
              if (changed(deleted.changes)) {
                validatedPayloads.delete(id)
                if (row.sessionId === sessionId) sessionPruneEpoch += 1
                prepared.queueCleanup.run(id)
                cleanupMayRemain = true
              }
            }
            return
          }
          const candidates = attemptRows(prepared.retentionCandidates.all())
          let validKept = 0
          for (const row of candidates) {
            if (!isRowPayloadValid(row)) {
              prepared.blockRetention.run(row.id)
              continue
            }
            const { completedAt, id } = row
            if (completedAt === null) continue
            if (validKept < WORK_RETENTION_COUNT && completedAt >= cutoff) {
              validKept += 1
              continue
            }
            const deleted = prepared.deleteCompleted.run(id, completedAt)
            if (changed(deleted.changes)) {
              validatedPayloads.delete(id)
              if (row.sessionId === sessionId) sessionPruneEpoch += 1
              prepared.queueCleanup.run(id)
              cleanupMayRemain = true
            }
          }
        }

        const readCleanupIds = (): AttemptId[] => {
          if (!cleanupMayRemain) return []
          const ids = prepared.cleanupIds.all().flatMap(row => {
            const { id } = row
            return typeof id === 'string' && isAttemptId(id)
              ? [asAttemptId(id)]
              : fail('corrupt-database')
          })
          cleanupMayRemain = ids.length > 0
          return ids
        }

        const removeRecordDirectory = (id: AttemptId): Effect.Effect<void, WorkPersistenceError> =>
          Effect.tryPromise({
            try: () => removeDirectory(root, id),
            catch: persistenceError,
          })

        const postCommitCleanup = Effect.fnUntraced(function* (
          ids: readonly AttemptId[]
        ): Effect.fn.Return<void, WorkPersistenceError> {
          if (ids.length === 0) return
          const acknowledged: AttemptId[] = []
          yield* Effect.forEach(
            ids,
            id =>
              removeRecordDirectory(id).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    authorized.delete(id)
                    acknowledged.push(id)
                  })
                )
              ),
            { concurrency: 4, discard: true }
          )
          yield* Effect.try({
            try: () => {
              ensureOpen()
              transaction(() => {
                for (const id of acknowledged) prepared.acknowledge.run(id, id)
              })
            },
            catch: persistenceError,
          })
        })

        const runDb = <A>(operation: () => A): Effect.Effect<A, WorkPersistenceError> =>
          Effect.try({
            try: () => {
              ensureOpen()
              const value = operation()
              const cleanup = readCleanupIds()
              return { value, cleanup }
            },
            catch: persistenceError,
          }).pipe(
            Effect.flatMap(({ value, cleanup }) =>
              postCommitCleanup(cleanup).pipe(Effect.as(value))
            )
          )

        const lstatPath = (
          path: string
        ): Effect.Effect<Awaited<ReturnType<typeof lstat>> | undefined, WorkPersistenceError> =>
          Effect.tryPromise({
            try: () => optionalLstat(path),
            catch: persistenceError,
          })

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
                    constants.O_WRONLY |
                      constants.O_CREAT |
                      constants.O_EXCL |
                      constants.O_NOFOLLOW,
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

        const removeLog = (path: string): Effect.Effect<void, WorkPersistenceError> =>
          fs.remove(path, { force: true }).pipe(
            Effect.asVoid,
            Effect.mapError(() => persistenceError(new StoreFault({ code: 'persistence-failed' })))
          )

        const create = (
          id: AttemptId,
          fields: AttemptRecordCreate
        ): Effect.Effect<AttemptRecord, WorkPersistenceError> => {
          return Effect.gen(function* () {
            if (fields.owner.sessionId !== sessionId)
              return yield* persistenceError(new StoreFault({ code: 'session-mismatch' }))
            const startedAt = yield* Clock.currentTimeMillis
            const record = yield* Effect.try({
              try: () =>
                safeRecord({
                  ...fields,
                  owner: { ...fields.owner, attemptId: id },
                  revision: 0,
                  id,
                  startedAt,
                  status: 'waiting',
                }),
              catch: persistenceError,
            })
            yield* Effect.tryPromise({
              try: () => makeRecordDirectory(root, id),
              catch: persistenceError,
            })
            yield* runDb(() =>
              transaction(() => {
                if (record.owner.sessionId !== sessionId) fail('record-unavailable')
                if (record.revision !== 0) fail('revision-conflict')
                const metadata = metadataOf(record, payloadOf(record))
                const inserted = prepared.insert.run(
                  metadata.id,
                  metadata.sessionId,
                  metadata.taskId,
                  metadata.generation,
                  metadata.ownerAttemptId,
                  metadata.kind,
                  metadata.controllerPid,
                  metadata.startedAt,
                  metadata.completedAt,
                  metadata.revision,
                  metadata.payload
                )
                if (!changed(inserted.changes)) fail('owner-conflict')
                validatedPayloads.set(metadata.id, `${metadata.revision}\0${metadata.payload}`)
                if (metadata.completedAt !== null) prune(startedAt)
              })
            ).pipe(
              Effect.tapError(() =>
                Effect.ignore(
                  Effect.tryPromise({
                    try: () => rm(join(root, id), { recursive: true, force: true }),
                    catch: () => undefined,
                  })
                )
              )
            )
            authorized.add(id)
            return record
          })
        }

        const save = (record: AttemptRecord): Effect.Effect<void, WorkPersistenceError> => {
          let snapshot: AttemptRecord
          try {
            snapshot = safeRecord(record)
          } catch (cause) {
            return Effect.fail(persistenceError(cause))
          }
          return Clock.currentTimeMillis.pipe(
            Effect.flatMap(now =>
              runDb(() =>
                transaction(() => {
                  if (snapshot.owner.sessionId !== sessionId) fail('record-unavailable')
                  const payload = payloadOf(snapshot)
                  const existingMeta = prepared.selectMetaById.get(snapshot.id)
                  if (existingMeta === undefined) return fail('record-unavailable')
                  if (
                    typeof existingMeta.id !== 'string' ||
                    typeof existingMeta.session_id !== 'string' ||
                    typeof existingMeta.task_id !== 'string' ||
                    typeof existingMeta.generation !== 'string' ||
                    typeof existingMeta.owner_attempt_id !== 'string' ||
                    (existingMeta.kind !== 'process' && existingMeta.kind !== 'agent') ||
                    typeof existingMeta.controller_pid !== 'number' ||
                    !Number.isSafeInteger(existingMeta.controller_pid) ||
                    existingMeta.controller_pid < 1 ||
                    typeof existingMeta.started_at !== 'number' ||
                    !Number.isFinite(existingMeta.started_at) ||
                    typeof existingMeta.revision !== 'number' ||
                    !Number.isSafeInteger(existingMeta.revision) ||
                    existingMeta.revision < 0
                  )
                    return fail('corrupt-database')
                  const existingSession = existingMeta.session_id
                  if (existingSession !== sessionId) return fail('record-unavailable')
                  const existingRevision = existingMeta.revision
                  if (
                    existingMeta.id !== snapshot.id ||
                    existingMeta.owner_attempt_id !== snapshot.owner.attemptId ||
                    existingMeta.task_id !== snapshot.owner.taskId ||
                    existingMeta.generation !== snapshot.owner.generation ||
                    existingMeta.kind !== snapshot.kind ||
                    existingMeta.controller_pid !== snapshot.controllerPid ||
                    existingMeta.started_at !== snapshot.startedAt
                  )
                    fail('owner-conflict')
                  if (snapshot.revision === existingRevision) {
                    const existingPayload = prepared.selectPayloadById.get(snapshot.id)?.payload
                    if (typeof existingPayload !== 'string') return fail('corrupt-database')
                    if (existingPayload === payload) return
                    fail('revision-conflict')
                  }
                  if (snapshot.revision < existingRevision) fail('revision-conflict')
                  const metadata = metadataOf(snapshot, payload)
                  const updated = prepared.update.run(
                    metadata.sessionId,
                    metadata.taskId,
                    metadata.generation,
                    metadata.ownerAttemptId,
                    metadata.kind,
                    metadata.controllerPid,
                    metadata.startedAt,
                    metadata.completedAt,
                    metadata.revision,
                    metadata.payload,
                    metadata.id,
                    existingSession,
                    existingRevision
                  )
                  if (!changed(updated.changes)) fail('revision-conflict')
                  validatedPayloads.set(metadata.id, `${metadata.revision}\0${metadata.payload}`)
                  if (metadata.completedAt !== null) prune(now)
                })
              )
            )
          )
        }

        const verifyValidOwned = (id: AttemptId): Effect.Effect<void, WorkPersistenceError> => {
          if (!isAttemptId(id))
            return Effect.fail(persistenceError(new StoreFault({ code: 'record-unavailable' })))
          return Clock.currentTimeMillis.pipe(
            Effect.flatMap(now =>
              runDb(() => {
                if (needsPrune(now)) transaction(() => prune(now))
                const row = selectById(id)
                if (row === undefined || row.sessionId !== sessionId)
                  return fail('record-unavailable')
                if (!isRowPayloadValid(row)) return fail('record-unavailable')
              })
            ),
            Effect.tap(() =>
              Effect.sync(() => {
                authorized.add(id)
              })
            )
          )
        }

        const read = (id: AttemptId): Effect.Effect<AttemptRecord, WorkPersistenceError> => {
          if (!isAttemptId(id))
            return Effect.fail(persistenceError(new StoreFault({ code: 'record-unavailable' })))
          return Clock.currentTimeMillis.pipe(
            Effect.flatMap(now =>
              runDb(() => {
                if (needsPrune(now)) transaction(() => prune(now))
                const row = selectById(id)
                if (row === undefined || row.sessionId !== sessionId)
                  return fail('record-unavailable')
                try {
                  const decoded = decodePayload(row)
                  validatedPayloads.set(row.id, `${row.revision}\0${row.payload}`)
                  return decoded
                } catch {
                  return fail('record-unavailable')
                }
              })
            ),
            Effect.tap(record =>
              Effect.sync(() => {
                authorized.add(record.id)
              })
            )
          )
        }

        const list = Clock.currentTimeMillis.pipe(
          Effect.flatMap(now =>
            runDb(() => {
              if (needsPrune(now)) transaction(() => prune(now))
              const records: AttemptRecord[] = []
              const unavailable: { readonly id: AttemptId; readonly error: string }[] = []
              for (const row of attemptRows(prepared.listBySession.all(sessionId))) {
                try {
                  records.push(decodePayload(row))
                } catch (cause) {
                  if (!(cause instanceof StoreFault) || cause.code !== 'corrupt-record') throw cause
                  if (!safelyAttributable(row, sessionId)) fail('corrupt-database')
                  unavailable.push({
                    id: asAttemptId(row.id),
                    error: 'Saved run data is unreadable',
                  })
                }
              }
              return { records, unavailable }
            })
          ),
          Effect.tap(listed =>
            Effect.sync(() => {
              for (const record of listed.records) authorized.add(record.id)
            })
          )
        )

        const maintain = Clock.currentTimeMillis.pipe(
          Effect.flatMap(now =>
            runDb(() =>
              transaction(() => {
                prune(now)
                const sessionIds = new Set<SessionId>()
                const files = new Set<string>()
                for (const row of attemptRows(prepared.activeReferences.all())) {
                  const record = decodePayload(row)
                  sessionIds.add(record.owner.sessionId)
                  if (record.sessionFile !== undefined) files.add(record.sessionFile)
                }
                return { sessionIds: [...sessionIds], files: [...files] }
              })
            )
          )
        )

        const plannedLogPath = (id: AttemptId, stream: LogStream): string => {
          if (!isAttemptId(id) || !Object.hasOwn(LOG_FILES, stream))
            throw new Error(CHOOSE_VALID_RUN_AND_STREAM)
          return join(root, id, LOG_FILES[stream])
        }

        const logPath = (id: AttemptId, stream: LogStream): string => {
          if (!authorized.has(id)) throw new Error(CHOOSE_VALID_RUN_AND_STREAM)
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
                    text: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString(
                      'utf8'
                    ),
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

        return WorkStore.of({
          create,
          save,
          read,
          list,
          maintain,
          plannedLogPath,
          logPath,
          saveResult,
          readLog,
          readLogs,
          prunedEpoch: () => sessionPruneEpoch,
        })
      }).pipe(Effect.uninterruptible)
    )
}
