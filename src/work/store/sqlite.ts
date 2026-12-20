import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { errorText } from '../../core/error-text.ts'
import {
  asSessionId,
  decodeAttemptRecord,
  WORK_RETENTION_COUNT,
  WORK_RETENTION_MS,
  WorkPersistenceError,
  type AttemptId,
  type AttemptRecord,
  type ProtectedReferences,
  type SessionId,
} from '../domain.ts'
import { persistError } from './fs.ts'

const EXPECTED_COLUMNS = [
  'id',
  'session_id',
  'started_at',
  'completed_at',
  'revision',
  'payload',
] as const

const CREATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS attempts(
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  started_at REAL NOT NULL,
  completed_at REAL,
  revision INTEGER NOT NULL,
  payload TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS attempts_by_session ON attempts(session_id, started_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS attempts_completed ON attempts(completed_at DESC, id ASC) WHERE completed_at IS NOT NULL;
`

const isCorruptError = (cause: unknown): boolean => {
  const text = errorText(cause).toLowerCase()
  return (
    text.includes('not a database') ||
    text.includes('database disk image is malformed') ||
    text.includes('corrupt') ||
    text.includes('malformed')
  )
}

function mapSqliteError(cause: unknown): never {
  if (isCorruptError(cause)) {
    throw persistError('corrupt-database', 'Saved runs database is corrupt', cause)
  }
  throw persistError('sqlite-error', errorText(cause), cause)
}

interface StoredRow {
  readonly id: string
  readonly session_id: string
  readonly started_at: number
  readonly completed_at: number | null
  readonly revision: number
  readonly payload: string
}

interface MetaRow {
  readonly id: string
  readonly session_id: string
  readonly revision: number
}

export interface ListedAttempts {
  readonly records: AttemptRecord[]
  readonly unavailable: { readonly id: string; readonly error: string }[]
}

export interface MaintenanceResult {
  readonly prunedIds: string[]
  readonly knownIds: Set<string>
  readonly references: ProtectedReferences
}

export interface WorkDatabase {
  readonly create: (record: AttemptRecord) => AttemptRecord
  readonly save: (record: AttemptRecord, now: number) => readonly string[]
  readonly read: (id: AttemptId) => AttemptRecord
  readonly list: () => ListedAttempts
  readonly maintain: (now: number) => MaintenanceResult
  readonly close: () => void
}

const parseRow = (row: StoredRow, expectedSession?: SessionId): AttemptRecord => {
  let parsed: unknown
  try {
    parsed = JSON.parse(row.payload)
  } catch (cause) {
    throw persistError('record-unavailable', `Saved run ${row.id} has invalid JSON`, cause)
  }
  let record: AttemptRecord
  try {
    record = decodeAttemptRecord(parsed)
  } catch (cause) {
    throw persistError('record-unavailable', `Saved run ${row.id} failed validation`, cause)
  }
  if (
    record.id !== row.id ||
    record.owner.sessionId !== row.session_id ||
    record.revision !== row.revision ||
    (expectedSession !== undefined && record.owner.sessionId !== expectedSession)
  ) {
    throw persistError('record-unavailable', `Saved run ${row.id} metadata does not match payload`)
  }
  return record
}

const validateRecord = (record: AttemptRecord): AttemptRecord => {
  try {
    return decodeAttemptRecord(record)
  } catch (cause) {
    throw persistError('invalid-record', errorText(cause), cause)
  }
}

const verifyTableSchema = (db: DatabaseSync): void => {
  const columns = db.prepare('PRAGMA table_info(attempts)').all() as { readonly name?: unknown }[]
  if (columns.length === 0) return
  const names = columns.map(column => column.name)
  const matches =
    names.length === EXPECTED_COLUMNS.length &&
    EXPECTED_COLUMNS.every((expected, index) => names[index] === expected)
  if (!matches) {
    throw persistError('corrupt-database', 'Saved runs database schema does not match this version')
  }
}

export const openWorkDatabase = (databasePath: string, ownerSessionId: SessionId): WorkDatabase => {
  let db: DatabaseSync
  try {
    db = new DatabaseSync(databasePath, { timeout: 5000, allowExtension: false })
  } catch (cause) {
    mapSqliteError(cause)
  }
  let initialized = false
  try {
    const check = db.prepare('PRAGMA quick_check(1)').get() as
      | { readonly quick_check?: unknown }
      | undefined
    if (check?.quick_check !== 'ok') {
      throw persistError('corrupt-database', 'Saved runs database is corrupt')
    }
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec('BEGIN IMMEDIATE')
    try {
      verifyTableSchema(db)
      db.exec(CREATE_SCHEMA_SQL)
      db.exec('COMMIT')
    } catch (cause) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw cause
    }
    initialized = true
  } catch (cause) {
    try {
      db.close()
    } catch {}
    if (cause instanceof WorkPersistenceError) throw cause
    mapSqliteError(cause)
  }
  if (!initialized) {
    throw persistError('sqlite-error', 'Could not initialize saved runs database')
  }

  const statements: {
    readonly insert: StatementSync
    readonly selectMeta: StatementSync
    readonly update: StatementSync
    readonly selectById: StatementSync
    readonly listBySession: StatementSync
    readonly selectExpired: StatementSync
    readonly selectOverflow: StatementSync
    readonly deleteById: StatementSync
    readonly selectActive: StatementSync
    readonly selectAllIds: StatementSync
  } = {
    insert: db.prepare(
      'INSERT INTO attempts(id, session_id, started_at, completed_at, revision, payload) VALUES (?, ?, ?, ?, ?, ?)'
    ),
    selectMeta: db.prepare('SELECT id, session_id, revision FROM attempts WHERE id = ?'),
    update: db.prepare(
      'UPDATE attempts SET started_at = ?, completed_at = ?, revision = ?, payload = ? WHERE id = ? AND session_id = ? AND revision = ?'
    ),
    selectById: db.prepare(
      'SELECT id, session_id, started_at, completed_at, revision, payload FROM attempts WHERE id = ? AND session_id = ?'
    ),
    listBySession: db.prepare(
      'SELECT id, session_id, started_at, completed_at, revision, payload FROM attempts WHERE session_id = ? ORDER BY started_at DESC, id ASC'
    ),
    selectExpired: db.prepare(
      'SELECT id FROM attempts WHERE completed_at IS NOT NULL AND completed_at < ?'
    ),
    selectOverflow: db.prepare(
      'SELECT id FROM attempts WHERE completed_at IS NOT NULL ORDER BY completed_at DESC, id ASC LIMIT -1 OFFSET ?'
    ),
    deleteById: db.prepare('DELETE FROM attempts WHERE id = ?'),
    selectActive: db.prepare(
      'SELECT id, session_id, started_at, completed_at, revision, payload FROM attempts WHERE completed_at IS NULL'
    ),
    selectAllIds: db.prepare('SELECT id FROM attempts'),
  }

  const withTransaction = <A>(run: () => A): A => {
    try {
      db.exec('BEGIN IMMEDIATE')
      const result = run()
      db.exec('COMMIT')
      return result
    } catch (cause) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      if (cause instanceof WorkPersistenceError) throw cause
      return mapSqliteError(cause)
    }
  }

  const pruneCompletedInTx = (now: number): string[] => {
    const cutoff = now - WORK_RETENTION_MS
    const expired = statements.selectExpired.all(cutoff) as { readonly id: string }[]
    const toDelete = new Set<string>()
    for (const row of expired) {
      statements.deleteById.run(row.id)
      toDelete.add(row.id)
    }
    const overflow = statements.selectOverflow.all(WORK_RETENTION_COUNT) as {
      readonly id: string
    }[]
    for (const row of overflow) {
      statements.deleteById.run(row.id)
      toDelete.add(row.id)
    }
    return [...toDelete]
  }

  return {
    create: candidate => {
      const record = validateRecord(candidate)
      if (record.owner.sessionId !== ownerSessionId) {
        throw persistError(
          'ownership-mismatch',
          'Saved run session does not match this conversation'
        )
      }
      if (record.revision !== 0) {
        throw persistError('revision-conflict', 'New saved run must start at revision 0')
      }
      const payload = JSON.stringify(record)
      withTransaction(() => {
        statements.insert.run(
          record.id,
          record.owner.sessionId,
          record.startedAt,
          record.completedAt ?? null,
          record.revision,
          payload
        )
      })
      return record
    },
    save: (candidate, now) => {
      const record = validateRecord(candidate)
      if (record.owner.sessionId !== ownerSessionId) {
        throw persistError(
          'ownership-mismatch',
          'Saved run session does not match this conversation'
        )
      }
      const payload = JSON.stringify(record)
      return withTransaction(() => {
        const meta = statements.selectMeta.get(record.id) as MetaRow | undefined
        if (meta === undefined || meta.session_id !== ownerSessionId) {
          throw persistError('record-unavailable', `Saved run ${record.id} is not available`)
        }
        if (!Number.isSafeInteger(meta.revision) || meta.revision < 0) {
          throw persistError('corrupt-database', 'Saved runs database has an invalid revision')
        }
        if (record.revision <= meta.revision) {
          throw persistError('revision-conflict', `Revision conflict saving run ${record.id}`)
        }
        const updated = statements.update.run(
          record.startedAt,
          record.completedAt ?? null,
          record.revision,
          payload,
          record.id,
          ownerSessionId,
          meta.revision
        )
        if (updated.changes !== 1) {
          throw persistError('revision-conflict', `Revision conflict saving run ${record.id}`)
        }
        return record.completedAt === undefined ? [] : pruneCompletedInTx(now)
      })
    },
    read: id => {
      let row: StoredRow | undefined
      try {
        row = statements.selectById.get(id, ownerSessionId) as StoredRow | undefined
      } catch (cause) {
        mapSqliteError(cause)
      }
      if (row === undefined) {
        throw persistError('record-unavailable', `Saved run ${id} is not available`)
      }
      return parseRow(row, ownerSessionId)
    },
    list: () => {
      let rows: StoredRow[]
      try {
        rows = statements.listBySession.all(ownerSessionId) as unknown as StoredRow[]
      } catch (cause) {
        return mapSqliteError(cause)
      }
      const records: AttemptRecord[] = []
      const unavailable: { readonly id: string; readonly error: string }[] = []
      for (const row of rows) {
        try {
          records.push(parseRow(row, ownerSessionId))
        } catch (cause) {
          unavailable.push({ id: row.id, error: errorText(cause) })
        }
      }
      return { records, unavailable }
    },
    maintain: now =>
      withTransaction(() => {
        const prunedIds = pruneCompletedInTx(now)
        const activeRows = statements.selectActive.all() as unknown as StoredRow[]
        const sessionIds = new Set<SessionId>()
        const files = new Set<string>()
        for (const row of activeRows) {
          try {
            const parsed = parseRow(row)
            sessionIds.add(parsed.owner.sessionId)
            if (parsed.sessionFile !== undefined) files.add(parsed.sessionFile)
          } catch {
            if (row.session_id.length > 0) sessionIds.add(asSessionId(row.session_id))
          }
        }
        const allIds = statements.selectAllIds.all() as { readonly id: string }[]
        const knownIds = new Set<string>(allIds.map(row => row.id))
        return {
          prunedIds,
          knownIds,
          references: { sessionIds: [...sessionIds], files: [...files] },
        }
      }),
    close: () => {
      try {
        db.close()
      } catch {}
    },
  }
}
