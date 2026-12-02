import { lstatSync, realpathSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  blocked,
  invalid,
  requireReview,
  unavailable,
  WorkspaceError,
  WorkspaceId,
  type WorkspaceGrant,
} from './workspace-domain.ts'
import {
  acquireProtocolGate,
  acquireStructureGate,
  createProtocolLock,
  MOMENTARY_HOLD_WAIT_MS,
  validateProtocol,
  type GateRelease,
} from './workspace-gates.ts'
import { authorityPaths, type AuthorityPaths } from './workspace-authority-root.ts'
import type { GitWorkspace } from './workspace-git.ts'
import { canonicalPath, isWithin } from './workspace-paths.ts'
import {
  RepositoryCatalogSchema,
  getWorkspace,
  getWorkspaceByPath,
  putWorkspace,
  makeWorkspaceRecord,
  matchesGitWorkspace,
  getReservationById,
  getBinding,
  validateWorkspacePath,
  validateWorkspacePathIdentity,
  type GitWorkspaceIdentity,
  type RepositoryCatalogRecord,
  type WorkspaceRecord,
  type ReservationRecord,
  type BindingRecord,
  type UseRecord,
  unfinishedWorktreeCreationText,
} from './workspace-records.ts'
import {
  encode,
  parseRecord,
  assertSqliteSafety,
  sqliteBusy,
  rows,
  first,
  statement,
  textField,
  numberField,
  createPublishedDatabase,
  databaseFile,
  openRecordConnection,
  recordConnectionCurrent,
  transaction,
  type RecordConnection,
  sqliteCode,
  type SqlRow,
  cannotEnableWalText,
} from './workspace-sqlite.ts'
import { errorText } from './error-text.ts'
import { native } from './native.ts'
import {
  effectiveUid,
  newId,
  fsyncPath,
  fsyncParent,
  hasErrorCode,
  lstatIfExists,
  privateDirectory,
  privateFile,
  ensureDirectoryPath,
} from './workspace-platform.ts'

const shellQuote = (value: string): string => `'${value.replaceAll("'", String.raw`'\''`)}'`

const missingStorageMessage = (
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

const canonicalRoot = (requested: string): string => {
  if (!isAbsolute(requested)) invalid('Dev storage needs an absolute path')
  const absolute = resolve(requested)
  if (lstatIfExists(absolute)?.isSymbolicLink())
    unavailable(`Dev storage cannot be a symlink: ${absolute}`)
  return canonicalPath(absolute).path
}

const SUPPORTED_FILESYSTEMS = new Set(['apfs', 'hfs'])
const SYNCHRONIZED_FOLDERS = [
  ['Library', 'Mobile Documents'],
  ['Library', 'CloudStorage'],
] as const
export interface AuthorityFilesystem {
  readonly type: string
  readonly local: boolean
  readonly mountPoint: string
}
export const unsupportedAuthorityStorage = (input: {
  readonly path: string
  readonly home: string
  readonly filesystem: AuthorityFilesystem
}): string | undefined => {
  for (const parts of SYNCHRONIZED_FOLDERS) {
    const folder = join(input.home, ...parts)
    if (isWithin(folder, input.path)) return `Dev storage cannot use a synced folder: ${folder}`
  }
  const { type, local, mountPoint } = input.filesystem
  if (!local) return `Dev needs local storage; ${mountPoint} is a ${type} mount`
  if (!SUPPORTED_FILESYSTEMS.has(type))
    return `Dev does not support ${type} storage at ${mountPoint}`
  return undefined
}
const assertSupportedStorage = (root: string): void => {
  if (process.platform !== 'darwin')
    unavailable(`Dev checkout support requires macOS, not ${process.platform}`)
  let filesystem: AuthorityFilesystem
  let home: string
  try {
    let existing = root
    while (lstatIfExists(existing) === undefined && dirname(existing) !== existing)
      existing = dirname(existing)
    const [type, local, mountPoint] = native().filesystem(existing)
    filesystem = { type, local, mountPoint }
    home = realpathSync.native(userInfo().homedir)
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause
    return unavailable(`Cannot inspect the storage holding ${root}: ${errorText(cause)}`)
  }
  const reason = unsupportedAuthorityStorage({
    path: root,
    home,
    filesystem,
  })
  if (reason !== undefined) unavailable(reason)
}

const catalogNamespace = (db: DatabaseSync): string =>
  textField(
    first(
      db,
      "SELECT value FROM catalog_meta WHERE key='namespace_id' AND (SELECT count(*) FROM catalog_meta)=1"
    ),
    'value'
  )
const createCatalogDatabase = (path: string, namespaceId: WorkspaceId): void => {
  createPublishedDatabase(path, 'catalog', db => {
    const insert = db.prepare('INSERT INTO catalog_meta(key, value) VALUES(?, ?)')
    insert.run('namespace_id', namespaceId)
  })

  let db: DatabaseSync | undefined
  try {
    databaseFile(path)
    db = new DatabaseSync(path, { timeout: 0, allowExtension: false })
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

const REPOSITORY_ROW =
  'SELECT id, common_path, volume_uuid, inode, object_format, state, provision_id, revision, payload FROM repositories'
const repositoryRow = (db: DatabaseSync, where: string, ...params: string[]): SqlRow | undefined =>
  first(db, `${REPOSITORY_ROW} WHERE ${where}`, ...params)
const registrationRows = (
  db: DatabaseSync,
  repository: GitWorkspace
): { readonly byPath: SqlRow | undefined; readonly byPhysical: SqlRow | undefined } => {
  const { volumeUuid, inode } = repository.commonIdentity
  const matches = rows(
    db,
    `${REPOSITORY_ROW} WHERE common_path=? OR (volume_uuid=? AND inode=?)`,
    repository.commonPath,
    volumeUuid,
    inode
  )
  return {
    byPath: matches.find(row => textField(row, 'common_path') === repository.commonPath),
    byPhysical: matches.find(
      row => textField(row, 'volume_uuid') === volumeUuid && textField(row, 'inode') === inode
    ),
  }
}

const parseRepositoryCatalogRow = (row: SqlRow): RepositoryCatalogRecord => {
  const value = parseRecord(
    RepositoryCatalogSchema,
    row.payload,
    `saved repository ${textField(row, 'id')}`
  )
  if (
    value.id !== textField(row, 'id') ||
    value.commonPath !== textField(row, 'common_path') ||
    value.volumeUuid !== textField(row, 'volume_uuid') ||
    value.inode !== textField(row, 'inode') ||
    value.objectFormat !== textField(row, 'object_format') ||
    value.state !== textField(row, 'state') ||
    value.provisionId !== textField(row, 'provision_id') ||
    value.revision !== numberField(row, 'revision')
  )
    requireReview(`Saved repository data is inconsistent: ${value.id}`)
  return value
}
const matchesRepository = (record: RepositoryCatalogRecord, repository: GitWorkspace): boolean =>
  record.commonPath === repository.commonPath &&
  record.volumeUuid === repository.commonIdentity.volumeUuid &&
  record.inode === repository.commonIdentity.inode &&
  record.objectFormat === repository.objectFormat
const validateRepositoryRecord = (
  repository: GitWorkspace,
  row: SqlRow
): RepositoryCatalogRecord => {
  const value = parseRepositoryCatalogRow(row)
  if (!matchesRepository(value, repository))
    requireReview(`The repository's Git directory changed: ${repository.commonPath}`)
  return value
}

const RETAINED_SHARDS = 64
const PROTOCOL_WATCH_KEY = 1
const CATALOG_WATCH_KEY = 2

const parentDirDevIno = (dir: string): string | undefined => {
  try {
    const stat = lstatIfExists(dir)
    return stat !== undefined && stat.isDirectory() && !stat.isSymbolicLink()
      ? `${stat.dev}:${stat.ino}`
      : undefined
  } catch {
    return undefined
  }
}

const protocolStamp = (path: string): string | undefined => {
  try {
    const stat = lstatIfExists(path)
    if (
      stat === undefined ||
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.uid !== effectiveUid() ||
      (stat.mode & 0o077) !== 0
    )
      return undefined
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.uid}:${stat.mode & 0o7777}:${stat.nlink}`
  } catch {
    return undefined
  }
}

interface SqliteWatch {
  readonly watched: boolean
  readonly parentDevIno: string | undefined
}

interface ShardConnection extends RecordConnection {
  readonly record: RepositoryCatalogRecord
}
interface HeldCatalog extends RecordConnection {
  region: number
  vnodeWatched: boolean
  vnodeClean: boolean
  parentDevIno: string | undefined
  readonly repositories: Map<WorkspaceId, RepositoryCatalogRecord>
}
interface HeldShard extends RecordConnection {
  record: RepositoryCatalogRecord
  region: number
  watchKey: number
  vnodeWatched: boolean
  vnodeClean: boolean
  parentDevIno: string | undefined
}
interface HeldHandles {
  catalog: HeldCatalog | undefined
  readonly shards: Map<WorkspaceId, HeldShard>
}

export const CHECKOUT_SERVICE_CLOSED = 'Dev checkout service is closed'

const checkoutRecordsMovedText = (path: string): string =>
  `Dev's checkout records were replaced or moved: ${path}`

const repositoryNotRecordedText = (repositoryId: WorkspaceId): string =>
  `Dev has no record for repository ${repositoryId}`

const savedRepositoryMismatchText = (repositoryId: WorkspaceId): string =>
  `Saved repository does not match Git: ${repositoryId}`

const repositoryDatabaseMissingText = (path: string): string =>
  `Repository database is missing: ${path}`

const repositoryRecordDisappearedText = (repositoryId: WorkspaceId): string =>
  `Dev's record of this repository disappeared: ${repositoryId}`

export class WorkspaceAuthority {
  readonly paths: AuthorityPaths
  readonly root: string
  private held: HeldHandles | undefined
  private readonly retained: HeldHandles = { catalog: undefined, shards: new Map() }
  private region = 0
  private namespaceId: WorkspaceId | undefined
  private protocolIdentity: string | undefined
  private protocolClean = false
  private protocolRelease: GateRelease | undefined
  private watcherId: number | undefined
  private nextWatchKey = 3
  private readonly watchKeyToRepo = new Map<number, WorkspaceId>()
  private initialized = false
  private storageChecked = false
  private closed = false

  constructor(root: string) {
    this.root = canonicalRoot(root)
    this.paths = authorityPaths(this.root)
  }

  private ensureWatcher(): number | undefined {
    if (this.watcherId !== undefined) return this.watcherId
    try {
      this.watcherId = native().vnodeWatcherCreate()
      return this.watcherId
    } catch {
      return undefined
    }
  }

  private unwatchKey(key: number): void {
    if (this.watcherId !== undefined) {
      try {
        native().vnodeWatcherUnwatch(this.watcherId, key)
      } catch {}
    }
    this.watchKeyToRepo.delete(key)
  }

  private pollVnodes(): void {
    if (this.watcherId === undefined) return
    let dirty: Int32Array | null
    try {
      dirty = native().vnodeWatcherPoll(this.watcherId)
    } catch {
      this.protocolClean = false
      if (this.retained.catalog !== undefined) this.retained.catalog.vnodeClean = false
      for (const shard of this.retained.shards.values()) shard.vnodeClean = false
      this.closeWatcher()
      return
    }
    if (dirty === null) return
    for (const key of dirty) {
      if (key === PROTOCOL_WATCH_KEY) this.protocolClean = false
      else if (key === CATALOG_WATCH_KEY) {
        if (this.retained.catalog !== undefined) this.retained.catalog.vnodeClean = false
      } else {
        const repoId = this.watchKeyToRepo.get(key)
        if (repoId !== undefined) {
          const shard = this.retained.shards.get(repoId)
          if (shard !== undefined) shard.vnodeClean = false
        }
      }
    }
  }

  private closeWatcher(): void {
    const watcher = this.watcherId
    this.watcherId = undefined
    this.protocolClean = false
    this.watchKeyToRepo.clear()
    if (watcher !== undefined) {
      try {
        native().vnodeWatcherClose(watcher)
      } catch {}
    }
  }

  private watchSqliteTarget(key: number, path: string, parentDir: string): SqliteWatch {
    const parentDevIno = parentDirDevIno(parentDir)
    if (parentDevIno === undefined) return { watched: false, parentDevIno: undefined }
    const watcher = this.ensureWatcher()
    if (watcher === undefined) return { watched: false, parentDevIno: undefined }
    try {
      const dirWatched = native().vnodeWatcherWatch(watcher, key, parentDir, true)
      const fileWatched = native().vnodeWatcherWatch(watcher, key, path, false)
      if (!dirWatched || !fileWatched) {
        this.unwatchKey(key)
        return { watched: false, parentDevIno: undefined }
      }
      return { watched: true, parentDevIno }
    } catch {
      this.unwatchKey(key)
      return { watched: false, parentDevIno: undefined }
    }
  }

  private watchProtocol(): void {
    if (this.protocolIdentity === undefined) {
      this.protocolClean = false
      return
    }
    const watcher = this.ensureWatcher()
    if (watcher === undefined) {
      this.protocolClean = false
      return
    }
    try {
      native().vnodeWatcherUnwatch(watcher, PROTOCOL_WATCH_KEY)
      const dirWatched = native().vnodeWatcherWatch(watcher, PROTOCOL_WATCH_KEY, this.root, true)
      const fileWatched = native().vnodeWatcherWatch(
        watcher,
        PROTOCOL_WATCH_KEY,
        this.paths.protocol,
        false
      )
      if (!dirWatched || !fileWatched) {
        this.unwatchKey(PROTOCOL_WATCH_KEY)
        this.protocolClean = false
        return
      }
      if (protocolStamp(this.paths.protocol) !== this.protocolIdentity) {
        this.unwatchKey(PROTOCOL_WATCH_KEY)
        this.protocolClean = false
        return
      }
      this.protocolClean = true
    } catch {
      this.unwatchKey(PROTOCOL_WATCH_KEY)
      this.protocolClean = false
    }
  }

  private checkStorage(): void {
    if (this.storageChecked) return
    assertSupportedStorage(this.root)
    this.storageChecked = true
  }

  private joinNamespace(retain = false): {
    readonly id: WorkspaceId
    readonly release: GateRelease
  } {
    const id = validateProtocol(this.paths.protocol)
    const release = acquireProtocolGate(this.paths.protocol, this.root, id)
    try {
      if (retain) {
        this.holding(held => {
          const catalog = this.currentCatalog(held, id)
          if (catalogNamespace(catalog) !== id)
            requireReview(`Checkout data does not match dev storage at ${this.root}`)
        })
      } else {
        const catalog = this.openCatalog(id)
        try {
          if (catalogNamespace(catalog) !== id)
            requireReview(`Checkout data does not match dev storage at ${this.root}`)
        } finally {
          catalog.close()
        }
      }
    } catch (cause) {
      release()
      throw cause
    }
    return { id, release }
  }

  initialize(): WorkspaceId {
    if (this.closed) unavailable(CHECKOUT_SERVICE_CLOSED)
    if (this.initialized) return this.namespaceId ?? requireReview('Dev storage ID is missing')
    this.checkStorage()
    assertSqliteSafety()
    const rootInfo = lstatIfExists(this.root)
    if (rootInfo === undefined) {
      ensureDirectoryPath(dirname(this.root))
      privateDirectory(this.root, true)
    } else privateDirectory(this.root, false)
    const protocolExists = lstatIfExists(this.paths.protocol) !== undefined
    const catalogExists = lstatIfExists(this.paths.catalog) !== undefined
    privateDirectory(this.paths.repos, true)
    privateDirectory(this.paths.gates, true)
    privateDirectory(this.paths.worktrees, true)
    if (!protocolExists && !catalogExists) {
      const children = [this.paths.repos, this.paths.gates, this.paths.worktrees]
      const hasEvidence = children.some(directory => {
        try {
          return lstatSync(directory).isDirectory() && entriesIfExists(directory).length > 0
        } catch {
          return true
        }
      })
      if (hasEvidence)
        requireReview(
          missingStorageMessage('Dev data exists but its storage ID is missing', this.root, [
            basename(this.paths.protocol),
            basename(this.paths.catalog),
          ])
        )
      createProtocolLock(this.paths.protocol, newId())
      createCatalogDatabase(this.paths.catalog, validateProtocol(this.paths.protocol))
    } else if (!protocolExists || !catalogExists) {
      requireReview(
        missingStorageMessage('Dev storage ID is incomplete', this.root, [
          basename(protocolExists ? this.paths.catalog : this.paths.protocol),
        ])
      )
    }
    const { id, release } = this.joinNamespace(true)
    this.protocolIdentity = protocolStamp(this.paths.protocol)
    this.namespaceId = id
    this.protocolRelease = release
    this.initialized = true
    this.watchProtocol()
    return id
  }

  existingNamespaceId(): WorkspaceId | undefined {
    if (this.closed) unavailable(CHECKOUT_SERVICE_CLOSED)
    this.pollVnodes()
    if (this.initialized && this.namespaceId !== undefined && this.protocolIdentity !== undefined) {
      if (this.protocolClean) {
        this.holding(held => {
          this.currentCatalog(held)
        })
        return this.namespaceId
      }
      if (protocolStamp(this.paths.protocol) === this.protocolIdentity) {
        privateDirectory(this.root, false)
        privateFile(this.paths.protocol)
        this.watchProtocol()
        this.holding(held => {
          this.currentCatalog(held)
        })
        return this.namespaceId
      }
    }
    return this.inspectExisting()
  }

  hasReadyRepository(repositoryId: WorkspaceId): boolean {
    return this.readRepository(repositoryId)?.state === 'ready'
  }

  inspectExisting(): WorkspaceId | undefined {
    if (this.closed) unavailable(CHECKOUT_SERVICE_CLOSED)
    this.checkStorage()
    const rootInfo = lstatIfExists(this.root)
    if (rootInfo === undefined) return undefined
    privateDirectory(this.root, false)
    const protocol = lstatIfExists(this.paths.protocol)
    const catalog = lstatIfExists(this.paths.catalog)
    if (protocol === undefined && catalog === undefined) {
      const entries = entriesIfExists(this.root)
      if (entries.length === 0) return undefined
      requireReview(
        missingStorageMessage('Dev files exist but the storage ID is invalid', this.root, [
          basename(this.paths.protocol),
          basename(this.paths.catalog),
        ])
      )
    }
    if (protocol === undefined || catalog === undefined)
      requireReview(
        missingStorageMessage('Dev storage ID is incomplete', this.root, [
          basename(protocol === undefined ? this.paths.protocol : this.paths.catalog),
        ])
      )
    const { id, release } = this.joinNamespace(false)
    release()
    return id
  }

  private holdDepth = 0

  withHandles<A>(work: () => A): A {
    return this.holding(work)
  }

  private holding<A>(work: (held: HeldHandles) => A): A {
    const held = this.retained
    if (this.holdDepth === 0) {
      this.held = held
      this.region += 1
      this.pollVnodes()
    }
    this.holdDepth += 1
    const release = (ok: boolean): void => {
      this.holdDepth = Math.max(0, this.holdDepth - 1)
      if (this.holdDepth === 0) {
        this.held = undefined
        this.releaseHandles(held, !ok || this.closed)
        if (this.closed) this.closeWatcher()
      }
    }
    let result: A
    try {
      result = work(held)
    } catch (cause) {
      release(false)
      throw cause
    }
    if (result instanceof Promise) {
      return result.then(
        (value: unknown) => {
          release(true)
          return value
        },
        (cause: unknown) => {
          release(false)
          throw cause
        }
      ) as A
    }
    release(true)
    return result
  }

  private releaseHandles(held: HeldHandles, all: boolean): void {
    for (const [id, shard] of held.shards)
      if (all || shard.db.isTransaction) {
        held.shards.delete(id)
        try {
          shard.db.close()
        } catch {}
        this.unwatchKey(shard.watchKey)
      }
    const leastRecent = [...held.shards]
      .toSorted(([, left], [, right]) => right.region - left.region)
      .slice(RETAINED_SHARDS)
    for (const [id, shard] of leastRecent) {
      held.shards.delete(id)
      try {
        shard.db.close()
      } catch {}
      this.unwatchKey(shard.watchKey)
    }
    if (held.catalog !== undefined && (all || held.catalog.db.isTransaction)) {
      const { db } = held.catalog
      held.catalog = undefined
      try {
        db.close()
      } catch {}
      this.unwatchKey(CATALOG_WATCH_KEY)
    }
  }

  private currentCatalog(held: HeldHandles, expectedId?: WorkspaceId): DatabaseSync {
    const known = held.catalog
    if (known !== undefined) {
      if (known.region === this.region || this.catalogCurrent(known)) {
        known.region = this.region
        return known.db
      }
      held.catalog = undefined
      try {
        known.db.close()
      } catch {}
      this.unwatchKey(CATALOG_WATCH_KEY)
    }
    const watch = this.watchSqliteTarget(CATALOG_WATCH_KEY, this.paths.catalog, this.root)
    let opened: RecordConnection
    try {
      opened = this.openCatalogConnection(expectedId)
    } catch (cause) {
      if (watch.watched) this.unwatchKey(CATALOG_WATCH_KEY)
      throw cause
    }
    const watchValid = watch.watched && opened.identity !== undefined
    held.catalog = {
      ...opened,
      region: this.region,
      vnodeWatched: watchValid,
      vnodeClean: watchValid,
      parentDevIno: watch.parentDevIno,
      repositories: new Map(),
    }
    return opened.db
  }

  private catalogCurrent(known: HeldCatalog): boolean {
    const wasClean = known.vnodeClean
    const status = recordConnectionCurrent(known, this.paths.catalog, this.root, wasClean)
    if (!status.current) return false
    if (!wasClean && known.vnodeWatched) {
      if (parentDirDevIno(this.root) !== known.parentDevIno) return false
      known.vnodeClean = true
    }
    if (status.changed) {
      if (catalogNamespace(known.db) !== this.expectedNamespace())
        requireReview(checkoutRecordsMovedText(this.paths.catalog))
      known.repositories.clear()
    }
    return true
  }

  private currentShard(held: HeldHandles, repositoryId: WorkspaceId): HeldShard | undefined {
    const known = held.shards.get(repositoryId)
    if (known === undefined) return undefined
    if (known.region === this.region || this.shardCurrent(known, repositoryId)) {
      known.region = this.region
      return known
    }
    held.shards.delete(repositoryId)
    known.db.close()
    this.unwatchKey(known.watchKey)
    return undefined
  }

  private shardCurrent(known: HeldShard, repositoryId: WorkspaceId): boolean {
    const path = this.shardPath(repositoryId)
    const record = this.readRepository(repositoryId)
    if (record === undefined) return unavailable(repositoryNotRecordedText(repositoryId))
    if (record.state !== 'ready') return false
    const wasClean = known.vnodeClean
    const status = recordConnectionCurrent(known, path, dirname(path), wasClean)
    if (!status.current) return false
    if (!wasClean && known.vnodeWatched) {
      if (parentDirDevIno(dirname(path)) !== known.parentDevIno) return false
      known.vnodeClean = true
    }
    if (status.changed || known.record !== record) {
      this.validateShardMeta(known.db, record)
      known.record = record
    }
    return true
  }

  private inCatalog<A>(work: (db: DatabaseSync) => A): A {
    return this.holding(held => {
      const catalog = this.currentCatalog(held)
      if (!catalog.isTransaction) return work(catalog)
      const db = this.openCatalog()
      try {
        return work(db)
      } finally {
        db.close()
      }
    })
  }

  inShard<A>(
    repositoryId: WorkspaceId,
    work: (db: DatabaseSync) => A,
    create = false,
    repository?: GitWorkspace
  ): A {
    return this.holding(held => {
      const shared = this.currentShard(held, repositoryId)
      if (shared !== undefined && !shared.db.isTransaction) {
        if (repository !== undefined && !matchesRepository(shared.record, repository))
          requireReview(savedRepositoryMismatchText(repositoryId))
        return work(shared.db)
      }
      if (shared === undefined) {
        const watchKey = this.nextWatchKey
        this.nextWatchKey += 1
        const path = this.shardPath(repositoryId)
        const watch = this.watchSqliteTarget(watchKey, path, dirname(path))
        let opened: ShardConnection
        try {
          opened = this.openShardRecord(repositoryId, create, repository)
        } catch (cause) {
          if (watch.watched) this.unwatchKey(watchKey)
          throw cause
        }
        const watchValid =
          watch.watched && opened.identity !== undefined && opened.record.state === 'ready'
        if (!watchValid) {
          try {
            return work(opened.db)
          } finally {
            opened.db.close()
            if (watch.watched) this.unwatchKey(watchKey)
          }
        }
        this.watchKeyToRepo.set(watchKey, repositoryId)
        held.shards.set(repositoryId, {
          ...opened,
          region: this.region,
          watchKey,
          vnodeWatched: true,
          vnodeClean: true,
          parentDevIno: watch.parentDevIno,
        })
        return work(opened.db)
      }
      const opened = this.openShardRecord(repositoryId, create, repository)
      try {
        return work(opened.db)
      } finally {
        opened.db.close()
      }
    })
  }

  private expectedNamespace(): WorkspaceId {
    return this.namespaceId ?? validateProtocol(this.paths.protocol)
  }

  private openCatalogConnection(expectedId?: WorkspaceId): RecordConnection {
    const namespaceId = expectedId ?? this.expectedNamespace()
    const connection = openRecordConnection(this.paths.catalog, 'catalog')
    try {
      if (catalogNamespace(connection.db) !== namespaceId)
        requireReview(checkoutRecordsMovedText(this.paths.catalog))
      return connection
    } catch (cause) {
      connection.db.close()
      throw cause
    }
  }

  private openCatalog(expectedId?: WorkspaceId): DatabaseSync {
    return this.openCatalogConnection(expectedId).db
  }

  private readRepository(repositoryId: WorkspaceId): RepositoryCatalogRecord | undefined {
    return this.holding(held => {
      const catalog = this.currentCatalog(held)
      const cached =
        !catalog.isTransaction && held.catalog?.db === catalog
          ? held.catalog.repositories.get(repositoryId)
          : undefined
      if (cached !== undefined) return cached
      const row = repositoryRow(catalog, 'id=?', repositoryId)
      if (row === undefined) return undefined
      const record = parseRepositoryCatalogRow(row)
      if (record.state === 'ready' && !catalog.isTransaction && held.catalog?.db === catalog)
        held.catalog.repositories.set(repositoryId, record)
      return record
    })
  }

  shardPath(repositoryId: WorkspaceId): string {
    return join(this.paths.repos, repositoryId, 'records.sqlite')
  }

  openShard(repositoryId: WorkspaceId, create = false, repository?: GitWorkspace): DatabaseSync {
    return this.openShardRecord(repositoryId, create, repository).db
  }

  private openShardRecord(
    repositoryId: WorkspaceId,
    create: boolean,
    repository: GitWorkspace | undefined
  ): ShardConnection {
    if (!this.initialized && create) this.initialize()
    const path = this.shardPath(repositoryId)
    const record = this.readRepository(repositoryId)
    if (record === undefined) return unavailable(repositoryNotRecordedText(repositoryId))
    const published = lstatIfExists(path) !== undefined
    if (record.state === 'ready' && !published) requireReview(repositoryDatabaseMissingText(path))
    if (record.state === 'provisioning' && !create && !published)
      requireReview(`Repository database setup did not finish: ${path}`)
    if (repository !== undefined && !matchesRepository(record, repository))
      requireReview(savedRepositoryMismatchText(repositoryId))
    const provision = create && record.state === 'provisioning'
    privateDirectory(dirname(path), provision)
    const { db, identity, dataVersion } = openRecordConnection(
      path,
      'shard',
      provision
        ? candidate => {
            if (repository === undefined)
              requireReview(
                `Cannot create repository database without Git identity: ${repositoryId}`
              )
            const values: readonly [string, string][] = [
              ['repository_id', repositoryId],
              ['common_path', repository.commonPath],
              ['common_volume_uuid', repository.commonIdentity.volumeUuid],
              ['common_inode', repository.commonIdentity.inode],
              ['object_format', repository.objectFormat],
            ]
            const insert = candidate.prepare('INSERT INTO shard_meta(key, value) VALUES(?, ?)')
            for (const [key, value] of values) insert.run(key, value)
          }
        : undefined
    )
    try {
      this.validateShardMeta(db, record)
      if (record.state === 'provisioning') this.markRepositoryReady(repositoryId)
      return { db, identity, dataVersion, record }
    } catch (cause) {
      db.close()
      throw cause
    }
  }

  private validateShardMeta(db: DatabaseSync, expected: RepositoryCatalogRecord): void {
    const values = new Map(
      rows(db, 'SELECT key, value FROM shard_meta').map(row => [
        textField(row, 'key'),
        textField(row, 'value'),
      ])
    )
    if (
      values.size !== 5 ||
      values.get('repository_id') !== expected.id ||
      values.get('common_path') !== expected.commonPath ||
      values.get('common_volume_uuid') !== expected.volumeUuid ||
      values.get('common_inode') !== expected.inode ||
      values.get('object_format') !== expected.objectFormat
    )
      requireReview(`Repository database has the wrong ID or schema: ${expected.id}`)
  }

  private markRepositoryReady(repositoryId: WorkspaceId): void {
    this.inCatalog(db => {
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
    })
    this.retained.catalog?.repositories.delete(repositoryId)
  }

  registerRepository(repository: GitWorkspace): WorkspaceId {
    this.initialize()
    let registered: RepositoryCatalogRecord | undefined
    let registrationConflict = false
    this.inCatalog(catalog => {
      try {
        const { byPath, byPhysical } = registrationRows(catalog, repository)
        if (byPath === undefined && byPhysical !== undefined)
          requireReview(
            `Repository common directory has an unrecognized path alias: ${repository.commonPath}`
          )
        if (byPath === undefined) {
          const provisioning: RepositoryCatalogRecord = {
            id: newId(),
            commonPath: repository.commonPath,
            volumeUuid: repository.commonIdentity.volumeUuid,
            inode: repository.commonIdentity.inode,
            objectFormat: repository.objectFormat,
            state: 'provisioning',
            provisionId: newId(),
            revision: 0,
          }
          transaction(catalog, () => {
            statement(
              catalog,
              `INSERT INTO repositories(id, common_path, volume_uuid, inode, object_format, state, provision_id, revision, payload)
              VALUES(?,?,?,?,?,'provisioning',?,0,?)`
            ).run(
              provisioning.id,
              provisioning.commonPath,
              provisioning.volumeUuid,
              provisioning.inode,
              provisioning.objectFormat,
              provisioning.provisionId,
              encode(provisioning)
            )
          })
          registered = provisioning
        } else {
          if (byPhysical === undefined || textField(byPath, 'id') !== textField(byPhysical, 'id'))
            requireReview(`Repository physical identity changed: ${repository.commonPath}`)
          registered = validateRepositoryRecord(repository, byPath)
        }
      } catch (cause) {
        if (cause instanceof WorkspaceError) throw cause
        if (sqliteCode(cause) === 19) registrationConflict = true
        else unavailable(`Cannot register repository ${repository.commonPath}: ${errorText(cause)}`)
      }
    })
    if (registrationConflict) {
      this.inCatalog(retry => {
        const { byPath, byPhysical } = registrationRows(retry, repository)
        if (
          byPath === undefined ||
          byPhysical === undefined ||
          textField(byPath, 'id') !== textField(byPhysical, 'id')
        )
          requireReview(
            `This repository does not match dev's saved record of it: ${repository.commonPath}`
          )
        registered = validateRepositoryRecord(repository, byPath)
      })
    }
    if (registered === undefined)
      requireReview(`Dev could not save repository data: ${repository.commonPath}`)
    const repositoryId = registered.id
    let structure: GateRelease | undefined
    try {
      if (registered.state === 'provisioning')
        structure = acquireStructureGate(
          this.paths,
          repository,
          repositoryId,
          MOMENTARY_HOLD_WAIT_MS
        )
      const current = this.readRepository(repositoryId)
      if (current === undefined) requireReview(repositoryRecordDisappearedText(repositoryId))
      if (current.state === 'ready') {
        const path = this.shardPath(repositoryId)
        if (lstatIfExists(path) === undefined) requireReview(repositoryDatabaseMissingText(path))
        this.inShard(repositoryId, () => undefined, false, repository)
      } else {
        privateDirectory(dirname(this.shardPath(repositoryId)), true)
        this.openShard(repositoryId, true, repository).close()
      }
    } finally {
      structure?.()
    }
    return repositoryId
  }

  findRepository(repository: GitWorkspace): WorkspaceId | undefined {
    return this.inCatalog(catalog => {
      const row = repositoryRow(catalog, 'common_path=?', repository.commonPath)
      return row === undefined ? undefined : validateRepositoryRecord(repository, row).id
    })
  }

  listRepositories(): readonly {
    readonly id: WorkspaceId
    readonly commonPath: string
  }[] {
    return this.inCatalog(db =>
      rows(db, `${REPOSITORY_ROW} ORDER BY id`).flatMap(row => {
        const record = parseRepositoryCatalogRow(row)
        return record.state === 'ready' ? [{ id: record.id, commonPath: record.commonPath }] : []
      })
    )
  }

  indexWorkspace(repositoryId: WorkspaceId, workspaceId: WorkspaceId): void {
    this.inCatalog(db => {
      statement(
        db,
        'INSERT OR REPLACE INTO workspace_repos(workspace_id, repository_id) VALUES(?, ?)'
      ).run(workspaceId, repositoryId)
    })
  }

  ensureWorkspaceIndexed(repositoryId: WorkspaceId, workspaceId: WorkspaceId): void {
    this.inCatalog(db => {
      const existing = first(
        db,
        'SELECT repository_id FROM workspace_repos WHERE workspace_id=?',
        workspaceId
      )
      if (existing !== undefined && textField(existing, 'repository_id') === repositoryId) return
      statement(
        db,
        'INSERT OR REPLACE INTO workspace_repos(workspace_id, repository_id) VALUES(?, ?)'
      ).run(workspaceId, repositoryId)
    })
  }

  indexBinding(repositoryId: WorkspaceId, conversationKey: string): void {
    this.inCatalog(db => {
      statement(
        db,
        'INSERT OR REPLACE INTO binding_repos(conversation_key, repository_id) VALUES(?, ?)'
      ).run(conversationKey, repositoryId)
    })
  }

  tryIndexBinding(repositoryId: WorkspaceId, conversationKey: string): void {
    try {
      this.indexBinding(repositoryId, conversationKey)
    } catch (cause) {
      if (sqliteBusy(cause) || (cause instanceof WorkspaceError && cause.outcome === 'blocked'))
        return
      throw cause
    }
  }

  tryIndexWorkspace(repositoryId: WorkspaceId, workspaceId: WorkspaceId): void {
    try {
      this.indexWorkspace(repositoryId, workspaceId)
    } catch (cause) {
      if (sqliteBusy(cause) || (cause instanceof WorkspaceError && cause.outcome === 'blocked'))
        return
      throw cause
    }
  }

  tryEnsureTaskIndexed(repositoryId: WorkspaceId, taskId: WorkspaceId): void {
    try {
      this.ensureTaskIndexed(repositoryId, taskId)
    } catch (cause) {
      if (sqliteBusy(cause) || (cause instanceof WorkspaceError && cause.outcome === 'blocked'))
        return
      throw cause
    }
  }

  ensureTaskIndexed(repositoryId: WorkspaceId, taskId: WorkspaceId): void {
    this.inCatalog(db => {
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
    })
  }

  repositoryForWorkspace(workspaceId: WorkspaceId): WorkspaceId | undefined {
    return this.inCatalog(db => {
      const row = first(
        db,
        'SELECT repository_id FROM workspace_repos WHERE workspace_id=?',
        workspaceId
      )
      return row === undefined ? undefined : WorkspaceId.make(textField(row, 'repository_id'))
    })
  }

  repositoryForBinding(conversationKey: string): WorkspaceId | undefined {
    return this.inCatalog(db => {
      const row = first(
        db,
        'SELECT repository_id FROM binding_repos WHERE conversation_key=?',
        conversationKey
      )
      return row === undefined ? undefined : WorkspaceId.make(textField(row, 'repository_id'))
    })
  }

  repositoriesForTask(taskId: WorkspaceId): readonly WorkspaceId[] {
    return this.inCatalog(db =>
      rows(
        db,
        'SELECT repository_id FROM task_repos WHERE task_id=? ORDER BY repository_id',
        taskId
      ).map(row => WorkspaceId.make(textField(row, 'repository_id')))
    )
  }

  close(): void {
    if (this.closed) return
    const releaseProtocol = this.protocolRelease
    this.protocolRelease = undefined
    this.closed = true
    try {
      if (this.held === undefined) {
        try {
          this.releaseHandles(this.retained, true)
        } finally {
          this.closeWatcher()
        }
      }
    } finally {
      releaseProtocol?.()
    }
  }
}

const entriesIfExists = (directory: string): string[] => {
  try {
    return readdirSync(directory)
  } catch (cause) {
    if (hasErrorCode(cause, 'ENOENT')) return []
    throw cause
  }
}

export const toGrant = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  workspace: WorkspaceRecord,
  use: UseRecord,
  cwd: string,
  access: WorkspaceGrant['access']
): WorkspaceGrant => ({
  namespaceId: authority.initialize(),
  repositoryId: repo,
  workspaceId: workspace.id,
  useId: use.id,
  ...(use.acquisitionId === undefined ? {} : { acquisitionId: use.acquisitionId }),
  ...(use.reservationId === undefined ? {} : { reservationId: use.reservationId }),
  ...(use.taskId === undefined ? {} : { taskId: use.taskId }),
  revision: use.bindingRevision,
  cwd,
  checkout: workspace.path,
  access,
  origin: workspace.origin,
  ...(use.operationPath === undefined ? {} : { path: use.operationPath }),
})
export const inDb = <A>(
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  callback: (db: DatabaseSync) => A,
  create = false,
  git?: GitWorkspace
): A => authority.inShard(repo, callback, create, git)
export const registerWorkspace = (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  git: GitWorkspace
): WorkspaceRecord => {
  const { record } = inDb(
    authority,
    repo,
    db =>
      transaction(db, () => {
        const existing = getWorkspaceByPath(db, git.path)
        if (existing !== undefined) {
          if (!matchesGitWorkspace(existing, git))
            requireReview(`Checkout path was replaced: ${existing.path}`)
          if (existing.status !== 'ready')
            requireReview(unfinishedWorktreeCreationText(existing.path))
          return { record: existing }
        }
        const fresh = makeWorkspaceRecord(repo, git, 'pre-existing')
        putWorkspace(db, fresh)
        return { record: fresh }
      }),
    true,
    git
  )
  authority.ensureWorkspaceIndexed(repo, record.id)
  return record
}
export const taskWorkspaces = (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId
): { repo: WorkspaceId; reservation: ReservationRecord; workspace: WorkspaceRecord }[] => {
  const result: {
    repo: WorkspaceId
    reservation: ReservationRecord
    workspace: WorkspaceRecord
  }[] = []
  const indexed = authority.repositoriesForTask(taskId)
  const candidates =
    indexed.length > 0 ? indexed : authority.listRepositories().map(repository => repository.id)
  for (const repo of candidates) {
    let found = false
    inDb(authority, repo, db => {
      for (const row of rows(
        db,
        'SELECT id FROM reservations WHERE task_id=? ORDER BY id',
        taskId
      )) {
        found = true
        const reservation = getReservationById(db, textField(row, 'id'))
        if (reservation === undefined || reservation.taskId !== taskId)
          requireReview(`Saved checkout disagrees with task: ${taskId}`)
        const workspace = getWorkspace(db, reservation.workspaceId)
        if (workspace === undefined)
          requireReview(`Checkout kept for task is missing: ${reservation.workspaceId}`)
        result.push({ repo, reservation, workspace })
      }
    })
    if (found && indexed.length === 0) authority.tryEnsureTaskIndexed(repo, taskId)
  }
  return result
}
export const findBinding = (
  authority: WorkspaceAuthority,
  key: string
): { repo: WorkspaceId; binding: BindingRecord } | undefined => {
  const indexed = authority.repositoryForBinding(key)
  if (indexed !== undefined) {
    const binding = inDb(authority, indexed, db => getBinding(db, key))
    if (binding !== undefined && binding.superseded !== true) return { repo: indexed, binding }
  }
  const matches: { repo: WorkspaceId; binding: BindingRecord }[] = []
  for (const repository of authority.listRepositories()) {
    const binding = inDb(authority, repository.id, db => getBinding(db, key))
    if (binding !== undefined && binding.superseded !== true)
      matches.push({ repo: repository.id, binding })
  }
  if (matches.length > 1) requireReview(`Conversation is active in multiple repositories: ${key}`)
  const [match] = matches
  if (match !== undefined) authority.tryIndexBinding(match.repo, key)
  return match
}

export const validateWorkspace = (
  authority: WorkspaceAuthority,
  workspace: WorkspaceRecord,
  observed?: GitWorkspace
): GitWorkspace => {
  const actual = validateWorkspacePath(workspace, observed)
  if (workspace.origin === 'managed') {
    const base = resolve(authority.paths.worktrees, workspace.repositoryId)
    if (!isWithin(base, workspace.path) || workspace.path === base)
      requireReview(`Dev-created worktree is outside dev storage: ${workspace.path}`)
  }
  return actual
}

export const validateWorkspaceIdentity = (
  authority: WorkspaceAuthority,
  workspace: WorkspaceRecord,
  observed?: GitWorkspaceIdentity
): GitWorkspaceIdentity => {
  const actual = validateWorkspacePathIdentity(workspace, observed)
  if (workspace.origin === 'managed') {
    const base = resolve(authority.paths.worktrees, workspace.repositoryId)
    if (!isWithin(base, workspace.path) || workspace.path === base)
      requireReview(`Dev-created worktree is outside dev storage: ${workspace.path}`)
  }
  return actual
}
