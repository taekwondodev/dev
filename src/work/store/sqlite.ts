import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { randomUUID } from 'node:crypto'
import { chmodSync, linkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  OwnerIdentitySchema,
  WORK_RETENTION_COUNT,
  WORK_RETENTION_MS,
  asAttemptId,
  decodeAttemptRecord,
  isAttemptId,
  type AttemptId,
  type AttemptRecord,
  type SessionId,
  type WorkPersistenceError,
} from '../domain.ts'
import {
  StoreFault,
  codeOf,
  fail,
  looksCorrupt,
  persistenceError,
  removeCandidate,
  removeDirectory,
  toStoreFault,
  type PersistencePaths,
} from './fs.ts'

const BUSY_TIMEOUT_MS = 5000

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

export const attemptRows = (rows: readonly SqlRow[]): AttemptRow[] => rows.map(attemptRow)

export const payloadOf = (record: AttemptRecord): string => {
  try {
    const payload = JSON.stringify(record)
    return typeof payload === 'string' ? payload : fail('invalid-record')
  } catch {
    return fail('invalid-record')
  }
}

export const safelyAttributable = (row: AttemptRow, sessionId: SessionId): boolean =>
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

export const decodePayload = (row: AttemptRow): AttemptRecord => {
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

export const metadataOf = (record: AttemptRecord, payload: string) => ({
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

export const changed = (value: number | bigint): boolean => Number(value) === 1

const hasCoreSchema = (db: DatabaseSync): boolean => {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table' AND name IN ('attempts', 'cleanup')"
    )
    .get()
  return typeof row?.total === 'number' && row.total === 2
}

const publishCandidate = (databasePath: string): boolean => {
  const candidate = join(dirname(databasePath), `.attempts.sqlite.candidate.${randomUUID()}`)
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(candidate, { enableForeignKeyConstraints: true })
    database.exec(CANONICAL_SCHEMA)
    database.close()
    database = undefined
    chmodSync(candidate, 0o600)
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

type PreparedStatements = ReturnType<typeof prepareStatements>

const openLocalDatabase = Effect.fnUntraced(function* (
  databasePath: string,
  databaseExists: boolean
): Effect.fn.Return<DatabaseSync, WorkPersistenceError> {
  const db = yield* Effect.try({
    try: () => {
      const justPublished = !databaseExists && publishCandidate(databasePath)
      const opened = new DatabaseSync(databasePath, { enableForeignKeyConstraints: true })
      try {
        opened.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`)
        if (!justPublished && !hasCoreSchema(opened)) fail('unsupported-format')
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

export interface WorkDatabase {
  readonly prepared: PreparedStatements
  readonly validatedPayloads: Map<string, string>
  readonly authorized: Set<AttemptId>
  readonly isRowPayloadValid: (row: AttemptRow) => boolean
  readonly selectById: (id: AttemptId) => AttemptRow | undefined
  readonly transaction: <A>(body: () => A) => A
  readonly needsPrune: (now: number) => boolean
  readonly prune: (now: number) => void
  readonly runDb: <A>(operation: () => A) => Effect.Effect<A, WorkPersistenceError>
  readonly prunedEpoch: () => number
}

export const openWorkDatabase = Effect.fnUntraced(function* (
  paths: PersistencePaths,
  sessionId: SessionId
): Effect.fn.Return<WorkDatabase, WorkPersistenceError, Scope.Scope> {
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
    return count > WORK_RETENTION_COUNT || (oldest !== null && oldest < now - WORK_RETENTION_MS)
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
      Effect.flatMap(({ value, cleanup }) => postCommitCleanup(cleanup).pipe(Effect.as(value)))
    )

  return {
    prepared,
    validatedPayloads,
    authorized,
    isRowPayloadValid,
    selectById,
    transaction,
    needsPrune,
    prune,
    runDb,
    prunedEpoch: () => sessionPruneEpoch,
  }
})
