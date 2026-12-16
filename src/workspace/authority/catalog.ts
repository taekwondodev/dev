import { readdirSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { errorText, hasErrorCode } from '../../core/error-text.ts'
import {
  blocked,
  invalid,
  requireReview,
  unavailable,
  WorkspaceError,
  WorkspaceId,
} from '../domain.ts'
import type { GitWorkspace } from '../git.ts'
import { canonicalPath } from '../paths.ts'
import { fsyncParent, fsyncPath, lstatIfExists, newId } from '../platform.ts'
import { RepositoryCatalogSchema, type RepositoryCatalogRecord } from '../records.ts'
import {
  BUSY_TIMEOUT_MS,
  cannotEnableWalText,
  createPublishedDatabase,
  databaseFile,
  encode,
  first,
  parseRecord,
  rows,
  sqliteBusy,
  statement,
  textField,
  transaction,
  type SqlRow,
} from '../sqlite.ts'

const shellQuote = (value: string): string => `'${value.replaceAll("'", String.raw`'\''`)}'`

export const missingStorageMessage = (
  summary: string,
  root: string,
  missing: readonly string[]
): string => {
  const missingList = missing.join(' and ')
  const verb = missing.length === 1 ? 'is' : 'are'
  return [
    `${summary} (${missingList} ${verb} missing): ${root}`,
    'If this storage was written by an older dev:',
    `1. Stop all dev sessions and maintenance, and back up anything needed in ${join(root, 'artifacts')}.`,
    `2. Run: rm -rf -- ${shellQuote(root)}`,
    '3. Run: git worktree prune (in each repository that had dev-managed worktrees)',
    '4. Retry.',
  ].join('\n')
}

export const canonicalRoot = (requested: string): string => {
  if (!isAbsolute(requested)) invalid('Dev storage needs an absolute path')
  const absolute = resolve(requested)
  if (lstatIfExists(absolute)?.isSymbolicLink())
    unavailable(`Dev storage cannot be a symlink: ${absolute}`)
  return canonicalPath(absolute).path
}

export const protocolStamp = (path: string): string | undefined => {
  try {
    const stat = lstatIfExists(path)
    if (stat === undefined || !stat.isFile() || stat.isSymbolicLink()) return undefined
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`
  } catch {
    return undefined
  }
}

export const entriesIfExists = (directory: string): string[] => {
  try {
    return readdirSync(directory)
  } catch (cause) {
    if (hasErrorCode(cause, 'ENOENT')) return []
    throw cause
  }
}

export const CHECKOUT_SERVICE_CLOSED = 'Dev checkout service is closed'

export const checkoutRecordsMovedText = (path: string): string =>
  `Dev's checkout records were replaced or moved: ${path}`

export const repositoryNotRecordedText = (repositoryId: WorkspaceId): string =>
  `Dev has no record for repository ${repositoryId}`

export const savedRepositoryMismatchText = (repositoryId: WorkspaceId): string =>
  `Saved repository does not match Git: ${repositoryId}`

export const repositoryDatabaseMissingText = (path: string): string =>
  `Repository database is missing: ${path}`

export const repositoryRecordDisappearedText = (repositoryId: WorkspaceId): string =>
  `Dev's record of this repository disappeared: ${repositoryId}`

export const catalogNamespace = (db: DatabaseSync): string =>
  textField(
    first(
      db,
      "SELECT value FROM catalog_meta WHERE key='namespace_id' AND (SELECT count(*) FROM catalog_meta)=1"
    ),
    'value'
  )

export const createCatalogDatabase = (path: string, namespaceId: WorkspaceId): void => {
  createPublishedDatabase(path, 'catalog', db => {
    const insert = db.prepare('INSERT INTO catalog_meta(key, value) VALUES(?, ?)')
    insert.run('namespace_id', namespaceId)
  })

  let db: DatabaseSync | undefined
  try {
    databaseFile(path)
    db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS, allowExtension: false })
    db.exec('PRAGMA synchronous = FULL; PRAGMA fullfsync = OFF;')
    const mode = textField(first(db, 'PRAGMA journal_mode = WAL'), 'journal_mode')
    if (mode.toLowerCase() !== 'wal') unavailable(cannotEnableWalText(path))
    db.exec('PRAGMA synchronous = FULL; PRAGMA fullfsync = OFF;')
    db.close()
    db = undefined
    fsyncPath(path, false)
    fsyncParent(path)
    databaseFile(path)
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause
    if (sqliteBusy(cause)) blocked(`Dev checkout database is busy: ${path}`)
    unavailable(
      `Cannot durably enable WAL for dev's checkout database ${path}: ${errorText(cause)}`
    )
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

const REPOSITORY_ROW = 'SELECT id, payload FROM repositories'

export const repositoryRow = (
  db: DatabaseSync,
  where: string,
  ...params: string[]
): SqlRow | undefined => first(db, `${REPOSITORY_ROW} WHERE ${where}`, ...params)

export const parseRepositoryCatalogRow = (row: SqlRow): RepositoryCatalogRecord =>
  parseRecord(RepositoryCatalogSchema, row.payload, `saved repository ${String(row.id ?? '')}`)

export const matchesRepository = (
  record: RepositoryCatalogRecord,
  repository: GitWorkspace
): boolean =>
  record.commonPath === repository.commonPath && record.objectFormat === repository.objectFormat

export const validateRepositoryRecord = (
  repository: GitWorkspace,
  row: SqlRow
): RepositoryCatalogRecord => {
  const value = parseRepositoryCatalogRow(row)
  if (!matchesRepository(value, repository))
    requireReview(`The repository's Git directory changed: ${repository.commonPath}`)
  return value
}

export const writeShardMeta = (
  db: DatabaseSync,
  repositoryId: WorkspaceId,
  repository: GitWorkspace
): void => {
  const values: readonly [string, string][] = [
    ['repository_id', repositoryId],
    ['common_path', repository.commonPath],
    ['object_format', repository.objectFormat],
  ]
  const insert = db.prepare('INSERT INTO shard_meta(key, value) VALUES(?, ?)')
  for (const [key, value] of values) insert.run(key, value)
}

export const validateShardMeta = (db: DatabaseSync, expected: RepositoryCatalogRecord): void => {
  const values = new Map(
    rows(db, 'SELECT key, value FROM shard_meta').map(row => [
      textField(row, 'key'),
      textField(row, 'value'),
    ])
  )
  if (
    values.size !== 3 ||
    values.get('repository_id') !== expected.id ||
    values.get('common_path') !== expected.commonPath ||
    values.get('object_format') !== expected.objectFormat
  )
    requireReview(`Repository database has the wrong ID or schema: ${expected.id}`)
}

export const markRepositoryReadyInDb = (db: DatabaseSync, repositoryId: WorkspaceId): void => {
  transaction(db, () => {
    const row = repositoryRow(db, 'id=?', repositoryId)
    if (row === undefined) requireReview(repositoryRecordDisappearedText(repositoryId))
    const current = parseRepositoryCatalogRow(row)
    if (current.state === 'ready') return
    const ready: RepositoryCatalogRecord = {
      ...current,
      state: 'ready',
      revision: current.revision + 1,
    }
    const result = statement(
      db,
      `UPDATE repositories SET state=?, revision=?, payload=?
      WHERE id=? AND state='provisioning' AND revision=?`
    ).run(ready.state, ready.revision, encode(ready), repositoryId, current.revision)
    if (Number(result.changes) !== 1)
      requireReview(`Could not save repository database: ${repositoryId}`)
  })
}

export const insertProvisioningRepository = (
  catalog: DatabaseSync,
  repository: GitWorkspace
): RepositoryCatalogRecord => {
  const provisioning: RepositoryCatalogRecord = {
    id: newId(),
    commonPath: repository.commonPath,
    objectFormat: repository.objectFormat,
    state: 'provisioning',
    provisionId: newId(),
    revision: 0,
  }
  transaction(catalog, () => {
    statement(
      catalog,
      `INSERT INTO repositories(id, common_path, object_format, state, provision_id, revision, payload)
      VALUES(?,?,?,'provisioning',?,0,?)`
    ).run(
      provisioning.id,
      provisioning.commonPath,
      provisioning.objectFormat,
      provisioning.provisionId,
      encode(provisioning)
    )
  })
  return provisioning
}

export const listReadyRepositories = (
  db: DatabaseSync
): readonly {
  readonly id: WorkspaceId
  readonly commonPath: string
}[] =>
  rows(db, `${REPOSITORY_ROW} ORDER BY id`).flatMap(row => {
    const record = parseRepositoryCatalogRow(row)
    return record.state === 'ready' ? [{ id: record.id, commonPath: record.commonPath }] : []
  })

export const indexWorkspaceInDb = (
  db: DatabaseSync,
  repositoryId: WorkspaceId,
  workspaceId: WorkspaceId
): void => {
  statement(
    db,
    'INSERT OR REPLACE INTO workspace_repos(workspace_id, repository_id) VALUES(?, ?)'
  ).run(workspaceId, repositoryId)
}

export const ensureWorkspaceIndexedInDb = (
  db: DatabaseSync,
  repositoryId: WorkspaceId,
  workspaceId: WorkspaceId
): void => {
  const existing = first(
    db,
    'SELECT repository_id FROM workspace_repos WHERE workspace_id=?',
    workspaceId
  )
  if (existing !== undefined && textField(existing, 'repository_id') === repositoryId) return
  indexWorkspaceInDb(db, repositoryId, workspaceId)
}

export const indexBindingInDb = (
  db: DatabaseSync,
  repositoryId: WorkspaceId,
  conversationKey: string
): void => {
  statement(
    db,
    'INSERT OR REPLACE INTO binding_repos(conversation_key, repository_id) VALUES(?, ?)'
  ).run(conversationKey, repositoryId)
}

export const ensureTaskIndexedInDb = (
  db: DatabaseSync,
  repositoryId: WorkspaceId,
  taskId: WorkspaceId
): void => {
  const existing = first(
    db,
    'SELECT 1 AS found FROM task_repos WHERE task_id=? AND repository_id=?',
    taskId,
    repositoryId
  )
  if (existing !== undefined) return
  statement(db, 'INSERT OR IGNORE INTO task_repos(task_id, repository_id) VALUES(?, ?)').run(
    taskId,
    repositoryId
  )
}

export const repositoryForWorkspaceInDb = (
  db: DatabaseSync,
  workspaceId: WorkspaceId
): WorkspaceId | undefined => {
  const row = first(
    db,
    'SELECT repository_id FROM workspace_repos WHERE workspace_id=?',
    workspaceId
  )
  return row === undefined ? undefined : WorkspaceId.make(textField(row, 'repository_id'))
}

export const repositoryForBindingInDb = (
  db: DatabaseSync,
  conversationKey: string
): WorkspaceId | undefined => {
  const row = first(
    db,
    'SELECT repository_id FROM binding_repos WHERE conversation_key=?',
    conversationKey
  )
  return row === undefined ? undefined : WorkspaceId.make(textField(row, 'repository_id'))
}

export const repositoriesForTaskInDb = (
  db: DatabaseSync,
  taskId: WorkspaceId
): readonly WorkspaceId[] =>
  rows(
    db,
    'SELECT repository_id FROM task_repos WHERE task_id=? ORDER BY repository_id',
    taskId
  ).map(row => WorkspaceId.make(textField(row, 'repository_id')))
