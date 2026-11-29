import './compile-cache-adoption.ts'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  unlinkSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { setTimeout as delay } from 'node:timers/promises'
import * as NodeWorkerRunner from '@effect/platform-node/NodeWorkerRunner'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as WorkerRunner from 'effect/workers/WorkerRunner'
import {
  OwnerIdentitySchema,
  asAttemptId,
  decodeAttemptRecord,
  isAttemptId,
  type AttemptId,
  type AttemptRecord,
} from './work-domain.ts'
import {
  decodeRpcEnvelope,
  decodeWorkerData,
  WORK_RETENTION_COUNT,
  WORK_RETENTION_MS,
  type ListValue,
  type RpcRequest,
  type RpcSuccess,
  type WorkerData,
} from './work-store-protocol.ts'

const RETENTION_MS = WORK_RETENTION_MS
const RETENTION_COUNT = WORK_RETENTION_COUNT
const BUSY_TIMEOUT_MS = 5000
const LOG_FILES = new Set(['stdout.log', 'stderr.log', 'result.txt'])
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

class StoreFault extends Error {
  readonly code: string

  constructor(code: string) {
    super()
    this.name = 'StoreFault'
    this.code = code
  }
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

const fail = (code: string): never => {
  throw new StoreFault(code)
}

const errorCode = (cause: unknown): string =>
  cause instanceof StoreFault ? cause.code : 'database-unavailable'

const looksCorrupt = (cause: unknown): boolean =>
  cause instanceof Error &&
  /not a database|malformed|file is encrypted|database disk image/i.test(cause.message)

const parseVersion = (value: string): readonly [number, number, number] | undefined => {
  const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(value)
  if (match === null) return undefined
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  return Number.isSafeInteger(major) && Number.isSafeInteger(minor) && Number.isSafeInteger(patch)
    ? [major, minor, patch]
    : undefined
}

const compareVersion = (
  left: readonly [number, number, number],
  right: readonly [number, number, number]
): number => left[0] - right[0] || left[1] - right[1] || left[2] - right[2]

const walResetSafe = (value: string): boolean => {
  const version = parseVersion(value)
  if (version === undefined) return false
  if (version[0] > 3) return true
  if (version[0] < 3) return false
  return (
    version[1] > 51 ||
    (version[1] === 51 && version[2] >= 3) ||
    (version[1] === 50 && version[2] >= 7) ||
    (version[1] === 44 && version[2] >= 6)
  )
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

const safelyAttributable = (row: AttemptRow, sessionId: WorkerData['sessionId']): boolean =>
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

const requireSession = (request: RpcRequest, sessionId: WorkerData['sessionId']): void => {
  if (request.sessionId !== sessionId) fail('session-mismatch')
}

const requireOwnedRecord = (
  record: AttemptRecord,
  sessionId: WorkerData['sessionId']
): AttemptRecord => {
  if (record.owner.sessionId !== sessionId) fail('record-unavailable')
  return record
}

const UNSAFE_PATH_CODES = new Set(['ELOOP', 'ENOTDIR', 'EISDIR'])

const errorCodeOf = (cause: unknown): string | undefined =>
  cause instanceof Error && 'code' in cause && typeof cause.code === 'string' && cause.code !== ''
    ? cause.code
    : undefined

const pathFailureCode = (cause: unknown): string => {
  const code = errorCodeOf(cause)
  if (code !== undefined && UNSAFE_PATH_CODES.has(code)) return 'unsafe-path'
  return code ?? 'persistence-failed'
}

const isMissingPath = (cause: unknown): boolean => errorCodeOf(cause) === 'ENOENT'

const assertRegularOrMissing = (path: string): boolean => {
  try {
    const info = lstatSync(path)
    if (info.isSymbolicLink() || !info.isFile()) fail('unsafe-path')
    return true
  } catch (cause) {
    if (isMissingPath(cause)) return false
    return fail(pathFailureCode(cause))
  }
}

const assertManagedLayout = (root: string, databasePath: string): boolean => {
  try {
    const rootInfo = lstatSync(root)
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) fail('unsafe-path')
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !isAttemptId(entry.name))
        fail('unsupported-format')
      const directory = join(root, entry.name)
      for (const child of readdirSync(directory, { withFileTypes: true })) {
        if (child.isSymbolicLink()) fail('unsafe-path')
        if (!child.isFile() || !LOG_FILES.has(child.name)) fail('unsupported-format')
      }
    }
  } catch (cause) {
    if (cause instanceof StoreFault) throw cause
    fail(pathFailureCode(cause))
  }
  const databaseExists = assertRegularOrMissing(databasePath)
  const sidecars = [
    assertRegularOrMissing(`${databasePath}-wal`),
    assertRegularOrMissing(`${databasePath}-shm`),
    assertRegularOrMissing(`${databasePath}-journal`),
  ]
  if (!databaseExists && sidecars.some(Boolean)) fail('unsafe-path')
  return databaseExists
}

const createSchema = (db: DatabaseSync): void => {
  db.exec(CANONICAL_SCHEMA)
}

const normalizeSql = (sql: string): string => sql.replace(/\s+/g, ' ').trim()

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

const validateExistingSchema = (db: DatabaseSync): void => {
  if (schemaCatalog(db) !== CANONICAL_CATALOG) fail('unsupported-format')
}

const integrityIsGood = (db: DatabaseSync): boolean => {
  const row = db.prepare('PRAGMA quick_check(1)').get()
  return row !== undefined && row.quick_check === 'ok'
}

const fieldText = (row: SqlRow | undefined, key: string): string =>
  row === undefined ? fail('corrupt-database') : stringField(row, key)

const hasCode = (cause: unknown, code: string): boolean =>
  cause instanceof Error && 'code' in cause && cause.code === code

const chmodRegularFile = (path: string): void => {
  let descriptor: number | undefined
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const info = fstatSync(descriptor)
    if (!info.isFile()) fail('unsafe-path')
    if ((info.mode & 0o7777) !== 0o600) fchmodSync(descriptor, 0o600)
  } catch (cause) {
    if (cause instanceof StoreFault) throw cause
    if (!hasCode(cause, 'ENOENT')) fail(pathFailureCode(cause))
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
    if (!hasCode(cause, 'ENOENT')) {
      if (cause instanceof StoreFault) throw cause
      fail('database-unavailable')
    }
  }
}

const publishCandidate = (data: WorkerData): void => {
  const candidate = join(dirname(data.databasePath), `.attempts.sqlite.candidate.${randomUUID()}`)
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(candidate, { enableForeignKeyConstraints: true })
    createSchema(database)
    if (!integrityIsGood(database)) fail('corrupt-database')
    database.close()
    database = undefined
    chmodRegularFile(candidate)
    try {
      linkSync(candidate, data.databasePath)
    } catch (cause) {
      if (!hasCode(cause, 'EEXIST')) throw cause
    }
  } catch (cause) {
    if (cause instanceof StoreFault) throw cause
    if (looksCorrupt(cause)) fail('corrupt-database')
    fail('database-unavailable')
  } finally {
    try {
      database?.close()
    } finally {
      removeCandidate(candidate)
    }
  }
}

const enableWal = async (db: DatabaseSync): Promise<void> => {
  const deadline = performance.now() + BUSY_TIMEOUT_MS
  for (;;) {
    try {
      const mode = fieldText(db.prepare('PRAGMA journal_mode = WAL').get(), 'journal_mode')
      if (mode !== 'wal') fail('unsafe-sqlite')
      return
    } catch (cause) {
      if (
        !(cause instanceof Error) ||
        !('errcode' in cause) ||
        cause.errcode !== 5 ||
        performance.now() >= deadline
      )
        throw cause
      await delay(10)
    }
  }
}

const initializeDatabase = async (
  data: WorkerData
): Promise<{
  readonly sqliteVersion: string
  readonly database: DatabaseSync
  readonly journalMode: string
  readonly synchronous: number
}> => {
  if (!nodeVersionIsSupported()) fail('unsafe-sqlite')
  const sqliteVersion = process.versions.sqlite
  if (sqliteVersion === undefined) return fail('unsafe-sqlite')
  if (!walResetSafe(sqliteVersion)) return fail('unsafe-sqlite')
  const databaseExists = assertManagedLayout(data.root, data.databasePath)
  if (!databaseExists) publishCandidate(data)
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(data.databasePath, { enableForeignKeyConstraints: true })
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`)
    if (!integrityIsGood(db)) fail('corrupt-database')
    validateExistingSchema(db)
    await enableWal(db)
    db.exec('PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 1000;')
    const journalMode = fieldText(db.prepare('PRAGMA journal_mode').get(), 'journal_mode')
    if (journalMode !== 'wal') fail('unsafe-sqlite')
    const synchronous = numberField(db.prepare('PRAGMA synchronous').get() ?? {}, 'synchronous')
    if (synchronous !== 1) fail('unsafe-sqlite')
    chmodRegularFile(data.databasePath)
    for (const sidecar of [
      `${data.databasePath}-wal`,
      `${data.databasePath}-shm`,
      `${data.databasePath}-journal`,
    ])
      chmodRegularFile(sidecar)
    return { sqliteVersion, database: db, journalMode, synchronous }
  } catch (cause) {
    try {
      db?.close()
    } catch {
      return fail('database-unavailable')
    }
    if (cause instanceof StoreFault) throw cause
    if (looksCorrupt(cause)) return fail('corrupt-database')
    return fail('database-unavailable')
  }
}

const prepareStatements = (db: DatabaseSync) => ({
  selectById: db.prepare('SELECT * FROM attempts WHERE id = ?'),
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

let dbConnection: DatabaseSync | undefined
let preparedStatements: ReturnType<typeof prepareStatements> | undefined
let cleanupMayRemain = true
const validatedPayloads = new Map<string, string>()

const payloadKey = (row: AttemptRow): string => `${row.revision}\0${row.payload}`

const isRowPayloadValid = (row: AttemptRow): boolean => {
  const key = payloadKey(row)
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

const connection = (): DatabaseSync => dbConnection ?? fail('worker-closed')
const statements = (): ReturnType<typeof prepareStatements> =>
  preparedStatements ?? fail('worker-closed')

const selectById = (id: AttemptId): AttemptRow | undefined => {
  const row = statements().selectById.get(id)
  return row === undefined ? undefined : attemptRow(row)
}

const transaction = <A>(body: () => A): A => {
  connection().exec('BEGIN IMMEDIATE')
  try {
    const value = body()
    connection().exec('COMMIT')
    return value
  } catch (cause) {
    try {
      connection().exec('ROLLBACK')
    } catch {
      throw new StoreFault('database-unavailable')
    }
    throw cause
  }
}

const prune = (now: number): void => {
  const prepared = statements()
  const stats = prepared.retentionStats.get()
  const count = numberField(stats ?? {}, 'count')
  const oldestValue = stats?.oldest
  const oldest = oldestValue === null ? null : numberField(stats ?? {}, 'oldest')
  const cutoff = now - RETENTION_MS
  if (count <= RETENTION_COUNT && (oldest === null || oldest >= cutoff)) return
  if (count <= RETENTION_COUNT) {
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
    if (validKept < RETENTION_COUNT && completedAt >= cutoff) {
      validKept += 1
      continue
    }
    const deleted = prepared.deleteCompleted.run(id, completedAt)
    if (changed(deleted.changes)) {
      validatedPayloads.delete(id)
      prepared.queueCleanup.run(id)
      cleanupMayRemain = true
    }
  }
}

const cleanupIds = (): AttemptId[] => {
  if (!cleanupMayRemain) return []
  const ids = statements()
    .cleanupIds.all()
    .flatMap(row => {
      const { id } = row
      return typeof id === 'string' && isAttemptId(id)
        ? [asAttemptId(id)]
        : fail('corrupt-database')
    })
  cleanupMayRemain = ids.length > 0
  return ids
}

const needsPrune = (now: number): boolean => {
  const stats = statements().retentionStats.get()
  const count = numberField(stats ?? {}, 'count')
  const oldestValue = stats?.oldest
  const oldest = oldestValue === null ? null : numberField(stats ?? {}, 'oldest')
  return count > RETENTION_COUNT || (oldest !== null && oldest < now - RETENTION_MS)
}

const list = (request: Extract<RpcRequest, { readonly op: 'list' }>): ListValue => {
  if (needsPrune(request.now)) transaction(() => prune(request.now))
  const records: AttemptRecord[] = []
  const unavailable: { id: AttemptId; error: string }[] = []
  const rows = attemptRows(statements().listBySession.all(request.sessionId))
  for (const row of rows) {
    try {
      records.push(decodePayload(row))
    } catch (cause) {
      if (!(cause instanceof StoreFault) || cause.code !== 'corrupt-record') throw cause
      if (!safelyAttributable(row, request.sessionId)) fail('corrupt-database')
      unavailable.push({ id: asAttemptId(row.id), error: 'Saved run data is unreadable' })
    }
  }
  return { records, unavailable }
}

const maintain = (request: Extract<RpcRequest, { readonly op: 'maintain' }>) =>
  transaction(() => {
    prune(request.now)
    const sessionIds = new Set<string>()
    const files = new Set<string>()
    for (const row of attemptRows(statements().activeReferences.all())) {
      const record = decodePayload(row)
      sessionIds.add(record.owner.sessionId)
      if (record.sessionFile !== undefined) files.add(record.sessionFile)
    }
    return { sessionIds: [...sessionIds], files: [...files] }
  })

const read = (request: Extract<RpcRequest, { readonly op: 'read' }>): AttemptRecord => {
  if (needsPrune(request.now)) transaction(() => prune(request.now))
  const row = selectById(request.attemptId)
  if (row === undefined || row.sessionId !== request.sessionId) return fail('record-unavailable')
  const ownedRow = row
  try {
    return decodePayload(ownedRow)
  } catch {
    return fail('record-unavailable')
  }
}

const create = (request: Extract<RpcRequest, { readonly op: 'create' }>): null =>
  transaction(() => {
    const record = requireOwnedRecord(request.record, request.sessionId)
    if (record.revision !== 0) fail('revision-conflict')
    const metadata = metadataOf(record, payloadOf(record))
    const inserted = statements().insert.run(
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
    if (metadata.completedAt !== null) prune(request.now)
    return null
  })

const save = (request: Extract<RpcRequest, { readonly op: 'save' }>): null =>
  transaction(() => {
    const record = requireOwnedRecord(request.record, request.sessionId)
    const payload = payloadOf(record)
    const row = selectById(record.id)
    if (row === undefined || row.sessionId !== request.sessionId) return fail('record-unavailable')
    const existingRow = row
    if (
      existingRow.id !== record.id ||
      existingRow.ownerAttemptId !== record.owner.attemptId ||
      existingRow.taskId !== record.owner.taskId ||
      existingRow.generation !== record.owner.generation ||
      existingRow.sessionId !== record.owner.sessionId ||
      existingRow.kind !== record.kind ||
      existingRow.controllerPid !== record.controllerPid ||
      existingRow.startedAt !== record.startedAt
    )
      fail('owner-conflict')
    if (record.revision === existingRow.revision) {
      if (payload === existingRow.payload) return null
      fail('revision-conflict')
    }

    if (record.revision < existingRow.revision) fail('revision-conflict')
    const metadata = metadataOf(record, payload)
    const updated = statements().update.run(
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
      existingRow.sessionId,
      existingRow.revision
    )
    if (!changed(updated.changes)) fail('revision-conflict')
    if (metadata.completedAt !== null) prune(request.now)
    return null
  })

const acknowledge = (request: Extract<RpcRequest, { readonly op: 'ack' }>): null =>
  transaction(() => {
    const statement = statements().acknowledge
    for (const id of request.attemptIds) statement.run(id, id)
    return null
  })

let worker: { readonly data: WorkerData } | undefined

const execute = (request: RpcRequest): unknown => {
  const state = worker
  if (state === undefined) return fail('worker-closed')
  requireSession(request, state.data.sessionId)
  if (request.op === 'create') return create(request)
  if (request.op === 'save') return save(request)
  if (request.op === 'list') return list(request)
  if (request.op === 'maintain') return maintain(request)
  if (request.op === 'read') return read(request)
  if (request.op === 'ack') return acknowledge(request)
  if (request.op === 'close') {
    connection().close()
    return null
  }
  return fail('invalid-request')
}

const closeConnection = (): void => {
  if (dbConnection?.isOpen === true) dbConnection.close()
}

const open = async (): Promise<unknown> => {
  const data = decodeWorkerData(workerData)
  const initialized = await initializeDatabase(data)
  worker = { data }
  dbConnection = initialized.database
  preparedStatements = prepareStatements(initialized.database)
  return {
    type: 'ready',
    sqliteVersion: initialized.sqliteVersion,
    journalMode: initialized.journalMode,
    synchronous: initialized.synchronous,
  }
}

const respond =
  (runner: WorkerRunner.WorkerRunner) =>
  (portId: number, raw: unknown): void => {
    let requestId = 0
    try {
      const envelope = decodeRpcEnvelope(raw)
      requestId = envelope.id
      const value = execute(envelope.request)
      const response: RpcSuccess = {
        id: envelope.id,
        ok: true,
        value,
        cleanup:
          envelope.request.op === 'ack' || envelope.request.op === 'close' ? [] : cleanupIds(),
      }
      runner.sendUnsafe(portId, response)
      if (envelope.request.op === 'close') parentPort?.close()
    } catch (cause) {
      runner.sendUnsafe(portId, { id: requestId, ok: false, code: errorCode(cause) })
    }
  }

const refuseStartup = (runner: WorkerRunner.WorkerRunner, code: string): void => {
  runner.sendUnsafe(0, { type: 'startup-error', code })
  try {
    closeConnection()
  } catch {
    process.exitCode = 1
  }
  parentPort?.close()
}

const serve = Effect.gen(function* () {
  const platform = yield* WorkerRunner.WorkerRunnerPlatform
  const runner = yield* platform.start()
  yield* Effect.tryPromise({ try: open, catch: errorCode }).pipe(
    Effect.matchEffect({
      onFailure: code => Effect.sync(() => refuseStartup(runner, code)),
      onSuccess: ready =>
        runner
          .send(0, ready)
          .pipe(
            Effect.andThen(runner.run<void, never, never>(respond(runner))),
            Effect.ensuring(Effect.sync(closeConnection))
          ),
    })
  )
})

Effect.runFork(serve.pipe(Effect.provide(NodeWorkerRunner.layer)))
