import { lstatSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { errorText } from '../../core/error-text.ts'
import { authorityPaths, type AuthorityPaths } from '../authority-root.ts'
import { requireReview, unavailable, WorkspaceError, type WorkspaceId } from '../domain.ts'
import {
  acquireProtocolGateWithId,
  acquireStructureGate,
  createProtocolLock,
  MOMENTARY_HOLD_WAIT_MS,
  validateProtocol,
  type GateRelease,
} from '../gates.ts'
import type { GitWorkspace } from '../git.ts'
import {
  assertSupportedStorage,
  ensureDirectoryPath,
  lstatIfExists,
  newId,
  privateDirectory,
} from '../platform.ts'
import type { RepositoryCatalogRecord } from '../records.ts'
import {
  openRecordConnection,
  recordConnectionCurrent,
  sqliteBusy,
  sqliteCode,
  type RecordConnection,
} from '../sqlite.ts'
import {
  canonicalRoot,
  catalogNamespace,
  CHECKOUT_SERVICE_CLOSED,
  checkoutRecordsMovedText,
  createCatalogDatabase,
  ensureTaskIndexedInDb,
  ensureWorkspaceIndexedInDb,
  entriesIfExists,
  indexBindingInDb,
  indexWorkspaceInDb,
  insertProvisioningRepository,
  listReadyRepositories,
  markRepositoryReadyInDb,
  matchesRepository,
  missingStorageMessage,
  parseRepositoryCatalogRow,
  protocolStamp,
  repositoriesForTaskInDb,
  repositoryDatabaseMissingText,
  repositoryForBindingInDb,
  repositoryForWorkspaceInDb,
  repositoryNotRecordedText,
  repositoryRecordDisappearedText,
  repositoryRow,
  savedRepositoryMismatchText,
  validateRepositoryRecord,
  validateShardMeta,
  writeShardMeta,
} from './catalog.ts'

const RETAINED_SHARDS = 64

interface ShardConnection extends RecordConnection {
  readonly record: RepositoryCatalogRecord
}
interface HeldCatalog extends RecordConnection {
  region: number
  readonly repositories: Map<WorkspaceId, RepositoryCatalogRecord>
}
interface HeldShard extends RecordConnection {
  record: RepositoryCatalogRecord
  region: number
}
interface HeldHandles {
  catalog: HeldCatalog | undefined
  readonly shards: Map<WorkspaceId, HeldShard>
}

export class WorkspaceAuthority {
  readonly paths: AuthorityPaths
  readonly root: string
  private held: HeldHandles | undefined
  private readonly retained: HeldHandles = { catalog: undefined, shards: new Map() }
  private region = 0
  private namespaceId: WorkspaceId | undefined
  private protocolIdentity: string | undefined
  private protocolRelease: GateRelease | undefined
  private initialized = false
  private storageChecked = false
  private closed = false

  constructor(root: string) {
    this.root = canonicalRoot(root)
    this.paths = authorityPaths(this.root)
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
    const { id, release } = acquireProtocolGateWithId(this.paths.protocol, this.root)
    try {
      if (retain) {
        this.holding(held => {
          this.currentCatalog(held, id)
        })
      } else {
        const catalog = this.openCatalog(id)
        catalog.close()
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
    return id
  }

  existingNamespaceId(): WorkspaceId | undefined {
    if (this.closed) unavailable(CHECKOUT_SERVICE_CLOSED)
    if (
      this.initialized &&
      this.namespaceId !== undefined &&
      this.protocolIdentity !== undefined &&
      protocolStamp(this.paths.protocol) === this.protocolIdentity
    ) {
      this.holding(held => {
        this.currentCatalog(held)
      })
      return this.namespaceId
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
    }
    this.holdDepth += 1
    const release = (ok: boolean): void => {
      this.holdDepth = Math.max(0, this.holdDepth - 1)
      if (this.holdDepth === 0) {
        this.held = undefined
        this.releaseHandles(held, !ok || this.closed)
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
      }
    if (held.shards.size > RETAINED_SHARDS) {
      const leastRecent = [...held.shards]
        .toSorted(([, left], [, right]) => right.region - left.region)
        .slice(RETAINED_SHARDS)
      for (const [id, shard] of leastRecent) {
        held.shards.delete(id)
        try {
          shard.db.close()
        } catch {}
      }
    }
    if (held.catalog !== undefined && (all || held.catalog.db.isTransaction)) {
      const { db } = held.catalog
      held.catalog = undefined
      try {
        db.close()
      } catch {}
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
    }
    const opened = this.openCatalogConnection(expectedId)
    held.catalog = {
      ...opened,
      region: this.region,
      repositories: new Map(),
    }
    return opened.db
  }

  private catalogCurrent(known: HeldCatalog): boolean {
    const status = recordConnectionCurrent(known, this.paths.catalog)
    if (!status.current) return false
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
    return undefined
  }

  private shardCurrent(known: HeldShard, repositoryId: WorkspaceId): boolean {
    const path = this.shardPath(repositoryId)
    const record = this.readRepository(repositoryId)
    if (record === undefined) return unavailable(repositoryNotRecordedText(repositoryId))
    if (record.state !== 'ready') return false
    const status = recordConnectionCurrent(known, path)
    if (!status.current) return false
    if (status.changed || known.record !== record) {
      validateShardMeta(known.db, record)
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
        const opened = this.openShardRecord(repositoryId, create, repository)
        if (opened.identity === undefined || opened.record.state !== 'ready') {
          try {
            return work(opened.db)
          } finally {
            opened.db.close()
          }
        }
        held.shards.set(repositoryId, {
          ...opened,
          region: this.region,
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
            writeShardMeta(candidate, repositoryId, repository)
          }
        : undefined
    )
    try {
      validateShardMeta(db, record)
      if (record.state === 'provisioning') this.markRepositoryReady(repositoryId)
      return { db, identity, dataVersion, record }
    } catch (cause) {
      db.close()
      throw cause
    }
  }

  private markRepositoryReady(repositoryId: WorkspaceId): void {
    this.inCatalog(db => {
      markRepositoryReadyInDb(db, repositoryId)
    })
    this.retained.catalog?.repositories.delete(repositoryId)
  }

  registerRepository(repository: GitWorkspace): WorkspaceId {
    this.initialize()
    let registered: RepositoryCatalogRecord | undefined
    let registrationConflict = false
    this.inCatalog(catalog => {
      try {
        const byPath = repositoryRow(catalog, 'common_path=?', repository.commonPath)
        registered =
          byPath === undefined
            ? insertProvisioningRepository(catalog, repository)
            : validateRepositoryRecord(repository, byPath)
      } catch (cause) {
        if (cause instanceof WorkspaceError) throw cause
        if (sqliteCode(cause) === 19) registrationConflict = true
        else unavailable(`Cannot register repository ${repository.commonPath}: ${errorText(cause)}`)
      }
    })
    if (registrationConflict) {
      this.inCatalog(retry => {
        const byPath = repositoryRow(retry, 'common_path=?', repository.commonPath)
        if (byPath === undefined)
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
    return this.inCatalog(db => listReadyRepositories(db))
  }

  indexWorkspace(repositoryId: WorkspaceId, workspaceId: WorkspaceId): void {
    this.inCatalog(db => {
      indexWorkspaceInDb(db, repositoryId, workspaceId)
    })
  }

  ensureWorkspaceIndexed(repositoryId: WorkspaceId, workspaceId: WorkspaceId): void {
    this.inCatalog(db => {
      ensureWorkspaceIndexedInDb(db, repositoryId, workspaceId)
    })
  }

  indexBinding(repositoryId: WorkspaceId, conversationKey: string): void {
    this.inCatalog(db => {
      indexBindingInDb(db, repositoryId, conversationKey)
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
      ensureTaskIndexedInDb(db, repositoryId, taskId)
    })
  }

  repositoryForWorkspace(workspaceId: WorkspaceId): WorkspaceId | undefined {
    return this.inCatalog(db => repositoryForWorkspaceInDb(db, workspaceId))
  }

  repositoryForBinding(conversationKey: string): WorkspaceId | undefined {
    return this.inCatalog(db => repositoryForBindingInDb(db, conversationKey))
  }

  repositoriesForTask(taskId: WorkspaceId): readonly WorkspaceId[] {
    return this.inCatalog(db => repositoriesForTaskInDb(db, taskId))
  }

  close(): void {
    if (this.closed) return
    const releaseProtocol = this.protocolRelease
    this.protocolRelease = undefined
    this.closed = true
    try {
      if (this.held === undefined) this.releaseHandles(this.retained, true)
    } finally {
      releaseProtocol?.()
    }
  }
}
