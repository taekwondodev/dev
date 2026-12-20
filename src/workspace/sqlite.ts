import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  openSync,
  unlinkSync,
} from 'node:fs'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { basename, dirname, join } from 'node:path'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { errorText } from '../core/error-text.ts'
import { native } from '../core/native.ts'
import { blocked, invalid, requireReview, unavailable, WorkspaceError } from './domain.ts'
import { fsyncParent, lstatIfExists, privateDirectory } from './platform.ts'
import { enterSqlTransaction, exitSqlTransaction } from './runtime-coordination.ts'

export const sqliteCode = (cause: unknown): number | undefined =>
  Predicate.hasProperty(cause, 'errcode') && Predicate.isNumber(cause.errcode)
    ? cause.errcode & 255
    : undefined

export const sqliteBusy = (cause: unknown): boolean => {
  const code = sqliteCode(cause)
  return code === 5 || code === 6
}

export const BUSY_TIMEOUT_MS = 5000

export type SqlRow = Record<string, unknown>

const AUTHORITY_SQL = [
  'CREATE TABLE authority_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;',
  `CREATE TABLE repositories(
    id TEXT PRIMARY KEY,
    common_path TEXT NOT NULL UNIQUE,
    object_format TEXT NOT NULL,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL
  ) STRICT;`,
  `CREATE TABLE tasks(
    id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY(id, repository_id)
  ) STRICT;`,
  `CREATE TABLE workspaces(
    id TEXT PRIMARY KEY,
    repository_id TEXT NOT NULL,
    path_key TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL,
    origin TEXT NOT NULL CHECK(origin IN ('pre-existing', 'managed')),
    status TEXT NOT NULL CHECK(status IN ('provisioning', 'ready', 'removed')),
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL
  ) STRICT;`,
  'CREATE INDEX workspaces_by_repo ON workspaces(repository_id, path);',
  `CREATE TABLE reservations(
    id TEXT PRIMARY KEY,
    repository_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL UNIQUE,
    task_id TEXT NOT NULL,
    acquisition_id TEXT,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL
  ) STRICT;`,
  'CREATE INDEX reservations_by_task ON reservations(task_id, id);',
  'CREATE INDEX reservations_by_repo ON reservations(repository_id, task_id);',
  `CREATE TABLE bindings(
    conversation_key TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    task_id TEXT,
    superseded INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY(conversation_key, repository_id)
  ) STRICT;`,
  'CREATE INDEX bindings_by_workspace ON bindings(workspace_id, conversation_key);',
  'CREATE INDEX bindings_by_active_key ON bindings(conversation_key) WHERE superseded = 0;',
  `CREATE TABLE uses(
    id TEXT PRIMARY KEY,
    repository_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    task_id TEXT,
    reservation_id TEXT,
    acquisition_id TEXT,
    access TEXT NOT NULL CHECK(access IN ('read', 'write')),
    stage TEXT NOT NULL,
    within_use_id TEXT,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL
  ) STRICT;`,
  'CREATE INDEX uses_by_workspace ON uses(workspace_id, stage, id);',
  'CREATE INDEX uses_by_within ON uses(within_use_id, stage);',
  'CREATE INDEX uses_by_reservation ON uses(reservation_id, stage);',
  `CREATE TABLE operations(
    id TEXT PRIMARY KEY,
    repository_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    phase TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created_at REAL NOT NULL,
    payload TEXT NOT NULL
  ) STRICT;`,
  "CREATE INDEX operations_open ON operations(phase, created_at) WHERE phase IN ('intent', 'started', 'unknown', 'review-required');",
  'CREATE INDEX operations_by_workspace ON operations(workspace_id, created_at, id);',
  'CREATE INDEX operations_by_task ON operations(task_id, kind, phase);',
].join('\n')

export const encode = (value: unknown): string => {
  const result = JSON.stringify(value)
  if (typeof result !== 'string') return invalid('Checkout record cannot be encoded')
  return result
}

const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
type RecordDecoder = (input: unknown) => Option.Option<unknown>
const recordDecoders = new WeakMap<object, RecordDecoder>()
const recordDecoder = (
  schema: Schema.Constraint & Schema.ConstraintDecoder<unknown>
): RecordDecoder => {
  const known = recordDecoders.get(schema)
  if (known !== undefined) return known
  const decoder = Schema.decodeUnknownOption(Schema.fromJsonString(schema))
  recordDecoders.set(schema, decoder)
  return decoder
}

export const parseRecord = <S extends Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
  schema: S,
  raw: unknown,
  label: string
): S['Type'] => {
  if (typeof raw !== 'string') return requireReview(`Corrupt ${label}: record is not text`)
  const decoded = recordDecoder(schema)(raw)
  if (Option.isSome(decoded)) return decoded.value
  return Option.isNone(decodeJsonText(raw))
    ? requireReview(`Corrupt ${label}: invalid JSON`)
    : requireReview(`Corrupt ${label}: invalid saved record`)
}

const syncNewFile = (path: string): void => {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile()) unavailable(`Unsafe new dev database: ${path}`)
    fchmodSync(fd, 0o600)
    fsyncSync(fd)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

type SqlParameter = string | number | null
const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>()
export const statement = (db: DatabaseSync, sql: string): StatementSync => {
  let prepared = statements.get(db)
  if (prepared === undefined) {
    prepared = new Map()
    statements.set(db, prepared)
  }
  let known = prepared.get(sql)
  if (known === undefined) {
    known = db.prepare(sql)
    prepared.set(sql, known)
  }
  return known
}

export const rows = (db: DatabaseSync, sql: string, ...params: SqlParameter[]): SqlRow[] =>
  statement(db, sql).all(...params) as SqlRow[]

export const first = (
  db: DatabaseSync,
  sql: string,
  ...params: SqlParameter[]
): SqlRow | undefined => statement(db, sql).get(...params) as SqlRow | undefined

const corruptDatabaseFieldText = (key: string): string => `Corrupt dev database field: ${key}`

export const textField = (row: SqlRow | undefined, key: string): string => {
  const value = row?.[key]
  if (typeof value !== 'string') return requireReview(corruptDatabaseFieldText(key))
  return value
}

export const numberField = (row: SqlRow | undefined, key: string): number => {
  const value = row?.[key]
  if (typeof value !== 'number' || !Number.isFinite(value))
    return requireReview(corruptDatabaseFieldText(key))
  return value
}

export const cannotEnableWalText = (path: string): string =>
  `Cannot enable WAL for dev's new checkout database: ${path}`

export const createAuthorityDatabase = (
  path: string,
  initialize: (db: DatabaseSync) => void
): void => {
  privateDirectory(dirname(path), false)
  if (lstatIfExists(path) !== undefined) return
  const candidate = join(dirname(path), `.${basename(path)}.candidate.${randomUUID()}`)
  let db: DatabaseSync | undefined
  let fd: number | undefined
  try {
    fd = openSync(
      candidate,
      constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
      0o600
    )
    closeSync(fd)
    fd = undefined
    const created = new DatabaseSync(candidate, {
      timeout: 0,
      allowExtension: false,
      enableForeignKeyConstraints: true,
    })
    db = created
    created.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA fullfsync = OFF;')
    transaction(created, () => {
      created.exec(AUTHORITY_SQL)
      initialize(created)
    })
    created.close()
    db = undefined
    syncNewFile(candidate)
    native().renameExclusive(candidate, path)
    fsyncParent(path)
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause
    unavailable(`Cannot save the dev checkout database ${path}: ${errorText(cause)}`)
  } finally {
    try {
      db?.close()
    } catch {}
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
    try {
      const candidateInfo = lstatIfExists(candidate)
      if (candidateInfo !== undefined && candidateInfo.isFile() && !candidateInfo.isSymbolicLink())
        unlinkSync(candidate)
    } catch {}
  }
}

const verifyDatabaseIdentity = (path: string, parentDir: string): string => {
  const parentInfo = lstatIfExists(parentDir)
  if (parentInfo === undefined) unavailable(`Dev storage directory is missing: ${parentDir}`)
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink())
    unavailable(`Unsafe dev storage directory: ${parentDir}`)
  const info = lstatIfExists(path)
  if (info === undefined || !info.isFile() || info.isSymbolicLink())
    unavailable(`Unsafe dev storage file: ${path}`)
  return `${path}\0${info.dev}:${info.ino}`
}

const readDataVersion = (db: DatabaseSync): number =>
  numberField(first(db, 'PRAGMA data_version'), 'data_version')

const requireWal = (db: DatabaseSync, path: string): void => {
  const journal = textField(first(db, 'PRAGMA journal_mode'), 'journal_mode')
  if (journal.toLowerCase() !== 'wal')
    unavailable(`Dev's checkout database is not in WAL mode: ${path}`)
}

const configureAuthorityDb = (db: DatabaseSync, path: string): void => {
  db.exec(
    'PRAGMA synchronous = NORMAL; PRAGMA fullfsync = OFF; PRAGMA wal_autocheckpoint = 1000; PRAGMA mmap_size = 67108864; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000; PRAGMA journal_size_limit = 67108864;'
  )
  const core = first(
    db,
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'authority_meta'"
  )
  if (core === undefined)
    unavailable(
      `Dev checkout database has the wrong schema: ${path}. Quit all dev sessions and ask the user to check the saved checkout data.`
    )
}

export interface RecordConnection {
  readonly db: DatabaseSync
  readonly identity: string
  dataVersion: number
}

export const openAuthorityConnection = (
  path: string,
  initialize?: (db: DatabaseSync) => void
): RecordConnection => {
  try {
    const existed = lstatIfExists(path) !== undefined
    if (!existed) {
      if (initialize === undefined) unavailable(`Dev checkout database is missing: ${path}`)
      createAuthorityDatabase(path, initialize)
    }
    const identity = verifyDatabaseIdentity(path, dirname(path))
    const db = new DatabaseSync(path, {
      timeout: BUSY_TIMEOUT_MS,
      allowExtension: false,
      enableForeignKeyConstraints: true,
    })
    try {
      const currentMode = textField(first(db, 'PRAGMA journal_mode'), 'journal_mode').toLowerCase()
      if (!existed || currentMode === 'delete') {
        const mode = textField(first(db, 'PRAGMA journal_mode = WAL'), 'journal_mode')
        if (mode.toLowerCase() !== 'wal') unavailable(cannotEnableWalText(path))
      } else if (currentMode !== 'wal') {
        unavailable(`Dev's checkout database is not in WAL mode: ${path}`)
      }
      configureAuthorityDb(db, path)
      return {
        db,
        identity,
        dataVersion: readDataVersion(db),
      }
    } catch (cause) {
      try {
        db.close()
      } catch {}
      throw cause
    }
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause
    if (sqliteBusy(cause)) blocked(`Dev checkout database is busy: ${path}`)
    unavailable(`Cannot open the dev checkout database ${path}: ${errorText(cause)}`)
  }
}

export interface RecordConnectionStatus {
  readonly current: boolean
  readonly changed: boolean
}

export const recordConnectionCurrent = (
  connection: RecordConnection,
  path: string
): RecordConnectionStatus => {
  try {
    const info = lstatIfExists(path)
    if (
      info === undefined ||
      info.isSymbolicLink() ||
      !info.isFile() ||
      `${path}\0${info.dev}:${info.ino}` !== connection.identity
    )
      return { current: false, changed: true }
    const version = readDataVersion(connection.db)
    if (version === connection.dataVersion) return { current: true, changed: false }
    requireWal(connection.db, path)
    connection.dataVersion = version
    return { current: true, changed: true }
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause
    if (sqliteBusy(cause)) blocked(`Dev checkout database is busy: ${path}`)
    return unavailable(`Cannot verify dev checkout database ${path}: ${errorText(cause)}`)
  }
}

export const transaction = <A>(db: DatabaseSync, operation: () => A): A => {
  db.exec('BEGIN IMMEDIATE')
  enterSqlTransaction()
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (cause) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw cause
  } finally {
    exitSqlTransaction()
  }
}
