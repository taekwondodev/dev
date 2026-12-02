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
import { blocked, invalid, requireReview, unavailable, WorkspaceError } from './workspace-domain.ts'
import { effectiveUid, fsyncParent, lstatIfExists, privateDirectory } from './workspace-platform.ts'
import { errorText } from './error-text.ts'
import { native, type SqliteVerificationResult } from './native.ts'

export const sqliteCode = (cause: unknown): number | undefined =>
  Predicate.hasProperty(cause, 'errcode') && Predicate.isNumber(cause.errcode)
    ? cause.errcode & 255
    : undefined
export const sqliteBusy = (cause: unknown): boolean => {
  const code = sqliteCode(cause)
  return code === 5 || code === 6
}

const BUSY_TIMEOUT_MS = 5000

export type SqlRow = Record<string, unknown>

interface SchemaObjectSpec {
  readonly type: 'table' | 'index'
  readonly name: string
  readonly table: string
  readonly sql: string
  readonly columns?: number
}

const CATALOG_DDL: readonly SchemaObjectSpec[] = [
  {
    type: 'table',
    name: 'catalog_meta',
    table: 'catalog_meta',
    columns: 2,
    sql: 'CREATE TABLE catalog_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT',
  },
  {
    type: 'table',
    name: 'repositories',
    table: 'repositories',
    columns: 9,
    sql: `CREATE TABLE repositories(
    id TEXT PRIMARY KEY,
    common_path TEXT NOT NULL UNIQUE,
    volume_uuid TEXT NOT NULL,
    inode TEXT NOT NULL,
    object_format TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('provisioning', 'ready')),
    provision_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL
  ) STRICT`,
  },
  {
    type: 'index',
    name: 'repositories_by_physical_identity',
    table: 'repositories',
    sql: 'CREATE UNIQUE INDEX repositories_by_physical_identity ON repositories(volume_uuid, inode)',
  },
  {
    type: 'table',
    name: 'workspace_repos',
    table: 'workspace_repos',
    columns: 2,
    sql: `CREATE TABLE workspace_repos(
    workspace_id TEXT PRIMARY KEY,
    repository_id TEXT NOT NULL
  ) STRICT`,
  },
  {
    type: 'table',
    name: 'binding_repos',
    table: 'binding_repos',
    columns: 2,
    sql: `CREATE TABLE binding_repos(
    conversation_key TEXT PRIMARY KEY,
    repository_id TEXT NOT NULL
  ) STRICT`,
  },
  {
    type: 'table',
    name: 'task_repos',
    table: 'task_repos',
    columns: 2,
    sql: `CREATE TABLE task_repos(
    task_id TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    PRIMARY KEY(task_id, repository_id)
  ) STRICT`,
  },
]

const SHARD_DDL: readonly SchemaObjectSpec[] = [
  {
    type: 'table',
    name: 'shard_meta',
    table: 'shard_meta',
    columns: 2,
    sql: 'CREATE TABLE shard_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT',
  },
  {
    type: 'table',
    name: 'tasks',
    table: 'tasks',
    columns: 3,
    sql: 'CREATE TABLE tasks(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL) STRICT',
  },
  {
    type: 'table',
    name: 'workspaces',
    table: 'workspaces',
    columns: 7,
    sql: `CREATE TABLE workspaces(
    id TEXT PRIMARY KEY,
    path_key TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL,
    origin TEXT NOT NULL CHECK(origin IN ('pre-existing', 'managed')),
    status TEXT NOT NULL CHECK(status IN ('provisioning', 'ready', 'removed')),
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL
  ) STRICT`,
  },
  {
    type: 'table',
    name: 'reservations',
    table: 'reservations',
    columns: 6,
    sql: `CREATE TABLE reservations(
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL UNIQUE,
    task_id TEXT NOT NULL,
    acquisition_id TEXT,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL
  ) STRICT`,
  },
  {
    type: 'index',
    name: 'reservations_by_task',
    table: 'reservations',
    sql: 'CREATE INDEX reservations_by_task ON reservations(task_id, id)',
  },
  {
    type: 'table',
    name: 'bindings',
    table: 'bindings',
    columns: 5,
    sql: `CREATE TABLE bindings(
    conversation_key TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    task_id TEXT,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL
  ) STRICT`,
  },
  {
    type: 'index',
    name: 'bindings_by_workspace',
    table: 'bindings',
    sql: 'CREATE INDEX bindings_by_workspace ON bindings(workspace_id, conversation_key)',
  },
  {
    type: 'table',
    name: 'uses',
    table: 'uses',
    columns: 10,
    sql: `CREATE TABLE uses(
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    task_id TEXT,
    reservation_id TEXT,
    acquisition_id TEXT,
    access TEXT NOT NULL CHECK(access IN ('read', 'write')),
    stage TEXT NOT NULL,
    within_use_id TEXT,
    revision INTEGER NOT NULL,
    payload TEXT NOT NULL
  ) STRICT`,
  },
  {
    type: 'index',
    name: 'uses_by_workspace',
    table: 'uses',
    sql: 'CREATE INDEX uses_by_workspace ON uses(workspace_id, stage, id)',
  },
  {
    type: 'index',
    name: 'uses_by_within',
    table: 'uses',
    sql: 'CREATE INDEX uses_by_within ON uses(within_use_id, stage)',
  },
  {
    type: 'index',
    name: 'uses_by_reservation',
    table: 'uses',
    sql: 'CREATE INDEX uses_by_reservation ON uses(reservation_id, stage)',
  },
  {
    type: 'table',
    name: 'operations',
    table: 'operations',
    columns: 8,
    sql: `CREATE TABLE operations(
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    phase TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created_at REAL NOT NULL,
    payload TEXT NOT NULL
  ) STRICT`,
  },
  {
    type: 'index',
    name: 'operations_open',
    table: 'operations',
    sql: "CREATE INDEX operations_open ON operations(phase, created_at) WHERE phase IN ('intent', 'started', 'unknown', 'review-required')",
  },
  {
    type: 'index',
    name: 'operations_by_workspace',
    table: 'operations',
    sql: 'CREATE INDEX operations_by_workspace ON operations(workspace_id, created_at, id)',
  },
  {
    type: 'index',
    name: 'operations_by_task',
    table: 'operations',
    sql: 'CREATE INDEX operations_by_task ON operations(task_id, kind, phase)',
  },
  {
    type: 'table',
    name: 'publications',
    table: 'publications',
    columns: 5,
    sql: `CREATE TABLE publications(
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    payload TEXT NOT NULL,
    UNIQUE(task_id, relative_path, sha256)
  ) STRICT`,
  },
]

const CATALOG_SQL = CATALOG_DDL.map(entry => `${entry.sql};`).join('\n')
const SHARD_SQL = SHARD_DDL.map(entry => `${entry.sql};`).join('\n')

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
    if (!info.isFile() || info.nlink !== 1 || info.uid !== effectiveUid())
      unavailable(`Unsafe new dev database: ${path}`)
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

const parseVersion = (text: string): readonly [number, number, number] | undefined => {
  const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(text)
  if (match === null) return undefined
  const value = [Number(match[1]), Number(match[2]), Number(match[3])] as const
  return value.every(Number.isSafeInteger) ? value : undefined
}
const compareVersion = (left: readonly number[], right: readonly number[]): number =>
  (left[0] ?? 0) - (right[0] ?? 0) ||
  (left[1] ?? 0) - (right[1] ?? 0) ||
  (left[2] ?? 0) - (right[2] ?? 0)
const walResetSafe = (text: string): boolean => {
  const version = parseVersion(text)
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
export const assertSqliteSafety = (): void => {
  const node = parseVersion(process.versions.node)
  const { sqlite } = process.versions
  if (
    node === undefined ||
    compareVersion(node, [26, 0, 0]) < 0 ||
    sqlite === undefined ||
    !walResetSafe(sqlite)
  )
    unavailable(
      `Dev needs newer Node/SQLite for reliable checkout storage (Node ${process.versions.node}, SQLite ${sqlite ?? 'unknown'})`
    )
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
const normalizeSql = (sql: string): string => sql.replace(/\s+/g, ' ').trim()
export const schemaCatalog = (db: DatabaseSync): string =>
  JSON.stringify({
    objects: rows(
      db,
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
    ).map(row => ({
      type: row.type,
      name: row.name,
      table: row.tbl_name,
      sql: normalizeSql(String(row.sql)),
    })),
    tables: rows(db, 'PRAGMA table_list')
      .filter(row => row.name !== 'sqlite_schema' && row.name !== 'sqlite_temp_schema')
      .map(row => ({
        schema: row.schema,
        name: row.name,
        type: row.type,
        columns: row.ncol,
        withoutRowid: row.wr,
        strict: row.strict,
      }))
      .toSorted((left, right) => String(left.name).localeCompare(String(right.name))),
  })
const compareCodePoint = (left: string, right: string): number => {
  if (left < right) return -1
  return left > right ? 1 : 0
}

const canonicalCatalog = (entries: readonly SchemaObjectSpec[]): string =>
  JSON.stringify({
    objects: entries
      .map(entry => ({
        type: entry.type,
        name: entry.name,
        table: entry.table,
        sql: normalizeSql(entry.sql),
      }))
      .toSorted(
        (left, right) =>
          compareCodePoint(left.type, right.type) || compareCodePoint(left.name, right.name)
      ),
    tables: entries
      .filter(entry => entry.type === 'table')
      .map(entry => ({
        schema: 'main',
        name: entry.name,
        type: 'table',
        columns: entry.columns ?? 0,
        withoutRowid: 0,
        strict: 1,
      }))
      .toSorted((left, right) => left.name.localeCompare(right.name)),
  })

const expectedCatalogs = new Map<string, string>()
export const expectedCatalog = (ddl: string): string => {
  const known = expectedCatalogs.get(ddl)
  if (known !== undefined) return known
  if (ddl === CATALOG_SQL) {
    const catalog = canonicalCatalog(CATALOG_DDL)
    expectedCatalogs.set(ddl, catalog)
    return catalog
  }
  if (ddl === SHARD_SQL) {
    const catalog = canonicalCatalog(SHARD_DDL)
    expectedCatalogs.set(ddl, catalog)
    return catalog
  }
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(ddl)
    const catalog = schemaCatalog(db)
    expectedCatalogs.set(ddl, catalog)
    return catalog
  } finally {
    db.close()
  }
}
const schemas = {
  catalog: CATALOG_SQL,
  shard: SHARD_SQL,
} as const

const schemaFor = (kind: keyof typeof schemas): string => schemas[kind]

export const createPublishedDatabase = (
  path: string,
  kind: 'catalog' | 'shard',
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
      created.exec(schemaFor(kind))
      initialize(created)
    })
    const check = first(created, 'PRAGMA quick_check(1)')
    if (textField(check, 'quick_check') !== 'ok')
      unavailable(`New dev database failed its integrity check: ${path}`)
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

const throwSqliteVerificationFailure = (
  result: Extract<SqliteVerificationResult, { readonly ok: false }>
): never => {
  switch (result.kind) {
    case 'dir-missing':
      return unavailable(`Dev storage directory is missing: ${result.target}`)
    case 'dir-unsafe':
      return unavailable(`Unsafe dev storage directory: ${result.target}`)
    case 'dir-not-private':
      return unavailable(`Dev storage directory is not private to this account: ${result.target}`)
    case 'missing':
    case 'file-unsafe':
      return unavailable(`Unsafe dev storage file: ${result.target}`)
    case 'file-not-private':
      return unavailable(`Dev storage file is not private to this account: ${result.target}`)
    case 'sidecar-unsafe':
      return unavailable(`Unsafe SQLite companion file: ${result.target}`)
  }
}

const verifyDatabaseIdentity = (path: string, parentDir?: string): string => {
  const result = native().verifySqliteFiles(path, effectiveUid(), parentDir)
  if (!result.ok) return throwSqliteVerificationFailure(result)
  return `${path}\0${result.identity}`
}

export const databaseFile = (path: string): void => {
  verifyDatabaseIdentity(path)
}
const validatedFiles = new Set<string>()
const readDataVersion = (db: DatabaseSync): number =>
  numberField(first(db, 'PRAGMA data_version'), 'data_version')
const requireWal = (db: DatabaseSync, path: string): void => {
  const journal = textField(first(db, 'PRAGMA journal_mode'), 'journal_mode')
  if (journal.toLowerCase() !== 'wal')
    unavailable(`Dev's checkout database is not in WAL mode: ${path}`)
}
const configureRecordDb = (db: DatabaseSync, path: string, kind: 'catalog' | 'shard'): string => {
  db.exec(
    `PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA fullfsync = OFF; PRAGMA wal_autocheckpoint = 1000; PRAGMA mmap_size = 67108864; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000; PRAGMA journal_size_limit = 67108864;`
  )
  requireWal(db, path)
  const synchronous = numberField(first(db, 'PRAGMA synchronous'), 'synchronous')
  if (synchronous !== 1) unavailable(`Dev's checkout database has unsafe save settings: ${path}`)
  const identity = verifyDatabaseIdentity(path)
  if (!validatedFiles.has(identity)) {
    if (schemaCatalog(db) !== expectedCatalog(schemaFor(kind)))
      unavailable(
        `Dev checkout database has the wrong schema: ${path}. Quit all dev sessions and ask the user to check the saved checkout data.`
      )
    if (textField(first(db, 'PRAGMA integrity_check'), 'integrity_check') !== 'ok')
      requireReview(`Dev's checkout database is corrupt: ${path}`)
  }
  validatedFiles.add(identity)
  return identity
}
export interface RecordConnection {
  readonly db: DatabaseSync
  readonly identity: string | undefined
  dataVersion: number
}
export const cannotEnableWalText = (path: string): string =>
  `Cannot enable WAL for dev's new checkout database: ${path}`

export const openRecordConnection = (
  path: string,
  kind: 'catalog' | 'shard',
  initialize?: (db: DatabaseSync) => void
): RecordConnection => {
  try {
    const existed = lstatIfExists(path) !== undefined
    if (!existed) {
      if (initialize === undefined) unavailable(`Dev checkout database is missing: ${path}`)
      createPublishedDatabase(path, kind, initialize)
    }
    const opening = verifyDatabaseIdentity(path)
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
      }
      const identity = configureRecordDb(db, path, kind)
      if (identity !== opening) unavailable(`Dev checkout database changed while opening: ${path}`)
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
  path: string,
  parentDir?: string,
  skipFileVerify = false
): RecordConnectionStatus => {
  if (connection.identity === undefined) return { current: false, changed: true }
  try {
    if (skipFileVerify) {
      const sidecarFailure = native().verifySqliteSidecars(path, effectiveUid())
      if (sidecarFailure !== null) return throwSqliteVerificationFailure(sidecarFailure)
    } else {
      const verified = native().verifySqliteFiles(path, effectiveUid(), parentDir)
      if (!verified.ok) {
        if (verified.kind === 'missing') return { current: false, changed: true }
        return throwSqliteVerificationFailure(verified)
      }
      if (`${path}\0${verified.identity}` !== connection.identity)
        return { current: false, changed: true }
    }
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
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (cause) {
    try {
      db.exec('ROLLBACK')
    } catch {}
    throw cause
  }
}
