import { lstatSync, readdirSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { errorText, hasErrorCode } from '../../core/error-text.ts'
import { authorityPaths, type AuthorityPaths } from '../authority-root.ts'
import { invalid, requireReview, unavailable, WorkspaceError, WorkspaceId } from '../domain.ts'
import type { GitWorkspace } from '../git.ts'
import { canonicalPath } from '../paths.ts'
import {
  assertSupportedStorage,
  ensureDirectoryPath,
  lstatIfExists,
  newId,
  privateDirectory,
} from '../platform.ts'
import {
  getRepository,
  getRepositoryByCommonPath,
  listAllRepositories,
  putRepository,
  repositoryForWorkspace,
  type RepositoryRecord,
} from '../records.ts'
import {
  acquireProtocolGate,
  removeUnusedProtocolLock,
  type GateRelease,
} from '../runtime-coordination.ts'
import {
  first,
  openAuthorityConnection,
  recordConnectionCurrent,
  sqliteCode,
  textField,
  transaction,
  type RecordConnection,
} from '../sqlite.ts'

export const CHECKOUT_SERVICE_CLOSED = 'Dev checkout service is closed'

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

const protocolStamp = (path: string): string | undefined => {
  try {
    const stat = lstatIfExists(path)
    if (stat === undefined || !stat.isFile() || stat.isSymbolicLink()) return undefined
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`
  } catch {
    return undefined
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

const readNamespaceId = (db: DatabaseSync): WorkspaceId =>
  WorkspaceId.make(
    textField(
      first(
        db,
        "SELECT value FROM authority_meta WHERE key='namespace_id' AND (SELECT count(*) FROM authority_meta)=1"
      ),
      'value'
    )
  )

const matchesRepository = (record: RepositoryRecord, repository: GitWorkspace): boolean =>
  record.commonPath === repository.commonPath && record.objectFormat === repository.objectFormat

interface HeldDatabase extends RecordConnection {
  region: number
  readonly repositories: Map<WorkspaceId, RepositoryRecord>
}

export class WorkspaceAuthority {
  readonly paths: AuthorityPaths
  readonly root: string
  private connection: HeldDatabase | undefined
  private holdDepth = 0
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

  private openDatabase(create = false): RecordConnection {
    return openAuthorityConnection(
      this.paths.database,
      create
        ? db => {
            db.prepare('INSERT INTO authority_meta(key, value) VALUES(?, ?)').run(
              'namespace_id',
              newId()
            )
          }
        : undefined
    )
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
    const dbExists = lstatIfExists(this.paths.database) !== undefined
    privateDirectory(this.paths.gates, true)
    privateDirectory(this.paths.worktrees, true)
    if (!protocolExists && !dbExists) {
      const hasEvidence = [this.paths.gates, this.paths.worktrees].some(directory => {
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
            basename(this.paths.database),
          ])
        )
      const exclusiveRelease = acquireProtocolGate(this.paths.protocol, this.root, true, true)
      let dbCreated = false
      try {
        const opened = this.openDatabase(true)
        dbCreated = true
        try {
          const id = readNamespaceId(opened.db)
          exclusiveRelease()
          const sharedRelease = acquireProtocolGate(this.paths.protocol, this.root, false, false)
          this.connection = { ...opened, region: this.region, repositories: new Map() }
          this.protocolIdentity = protocolStamp(this.paths.protocol)
          this.namespaceId = id
          this.protocolRelease = sharedRelease
          this.initialized = true
          return id
        } catch (cause) {
          try {
            opened.db.close()
          } catch {}
          throw cause
        }
      } catch (cause) {
        if (!dbCreated) removeUnusedProtocolLock(this.paths.protocol)
        try {
          exclusiveRelease()
        } catch {}
        throw cause
      }
    }
    if (!protocolExists) {
      requireReview(
        missingStorageMessage('Dev storage ID is incomplete', this.root, [
          basename(this.paths.protocol),
        ])
      )
    }
    const release = acquireProtocolGate(this.paths.protocol, this.root, false)
    if (!dbExists && lstatIfExists(this.paths.database) === undefined) {
      release()
      requireReview(
        missingStorageMessage('Dev storage ID is incomplete', this.root, [
          basename(this.paths.database),
        ])
      )
    }
    try {
      const opened = this.openDatabase(false)
      try {
        const id = readNamespaceId(opened.db)
        this.connection = { ...opened, region: this.region, repositories: new Map() }
        this.protocolIdentity = protocolStamp(this.paths.protocol)
        this.namespaceId = id
        this.protocolRelease = release
        this.initialized = true
        return id
      } catch (cause) {
        try {
          opened.db.close()
        } catch {}
        throw cause
      }
    } catch (cause) {
      release()
      throw cause
    }
  }

  existingNamespaceId(): WorkspaceId | undefined {
    if (this.closed) unavailable(CHECKOUT_SERVICE_CLOSED)
    if (
      this.initialized &&
      this.namespaceId !== undefined &&
      this.protocolIdentity !== undefined &&
      protocolStamp(this.paths.protocol) === this.protocolIdentity
    ) {
      this.withHandles(() => {
        this.currentDb()
      })
      return this.namespaceId
    }
    return this.inspectExisting()
  }

  inspectExisting(): WorkspaceId | undefined {
    if (this.closed) unavailable(CHECKOUT_SERVICE_CLOSED)
    this.checkStorage()
    const rootInfo = lstatIfExists(this.root)
    if (rootInfo === undefined) return undefined
    privateDirectory(this.root, false)
    const protocol = lstatIfExists(this.paths.protocol)
    const database = lstatIfExists(this.paths.database)
    if (protocol === undefined && database === undefined) {
      const entries = entriesIfExists(this.root)
      if (entries.length === 0) return undefined
      requireReview(
        missingStorageMessage('Dev files exist but the storage ID is invalid', this.root, [
          basename(this.paths.protocol),
          basename(this.paths.database),
        ])
      )
    }
    if (protocol === undefined || database === undefined)
      requireReview(
        missingStorageMessage('Dev storage ID is incomplete', this.root, [
          basename(protocol === undefined ? this.paths.protocol : this.paths.database),
        ])
      )
    const release = acquireProtocolGate(this.paths.protocol, this.root, false)
    try {
      const opened = this.openDatabase(false)
      try {
        return readNamespaceId(opened.db)
      } finally {
        opened.db.close()
      }
    } finally {
      release()
    }
  }

  withHandles<A>(work: () => A): A {
    if (this.holdDepth === 0) this.region += 1
    this.holdDepth += 1
    const release = (ok: boolean): void => {
      this.holdDepth = Math.max(0, this.holdDepth - 1)
      if (this.holdDepth === 0 && (!ok || this.closed || this.connection?.db.isTransaction)) {
        this.closeConnection()
      }
    }
    let result: A
    try {
      result = work()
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

  private closeConnection(): void {
    const active = this.connection
    this.connection = undefined
    if (active === undefined) return
    try {
      active.db.close()
    } catch {}
  }

  private currentDb(): DatabaseSync {
    if (this.closed) unavailable(CHECKOUT_SERVICE_CLOSED)
    const known = this.connection
    if (known !== undefined) {
      if (known.region === this.region) return known.db
      const status = recordConnectionCurrent(known, this.paths.database)
      if (status.current) {
        if (status.changed) {
          if (this.namespaceId !== undefined && readNamespaceId(known.db) !== this.namespaceId)
            requireReview(`Dev's checkout records were replaced or moved: ${this.paths.database}`)
          known.repositories.clear()
        }
        known.region = this.region
        return known.db
      }
      this.closeConnection()
    }
    const opened = this.openDatabase(false)
    try {
      const id = readNamespaceId(opened.db)
      if (this.namespaceId !== undefined && id !== this.namespaceId)
        requireReview(`Dev's checkout records were replaced or moved: ${this.paths.database}`)
      this.connection = { ...opened, region: this.region, repositories: new Map() }
      return opened.db
    } catch (cause) {
      try {
        opened.db.close()
      } catch {}
      throw cause
    }
  }

  inDb<A>(
    work: (db: DatabaseSync) => A,
    repoCheck?: { readonly id: WorkspaceId; readonly git?: GitWorkspace }
  ): A {
    return this.withHandles(() => {
      const db = this.currentDb()
      const run = (activeDb: DatabaseSync): A => {
        if (repoCheck !== undefined) {
          const cached =
            !activeDb.isTransaction && this.connection?.db === activeDb
              ? this.connection.repositories.get(repoCheck.id)
              : undefined
          const record = cached ?? getRepository(activeDb, repoCheck.id)
          if (record === undefined) unavailable(`Dev has no record for repository ${repoCheck.id}`)
          if (cached === undefined && !activeDb.isTransaction && this.connection?.db === activeDb)
            this.connection.repositories.set(repoCheck.id, record)
          if (repoCheck.git !== undefined && !matchesRepository(record, repoCheck.git))
            requireReview(`Saved repository does not match Git: ${repoCheck.id}`)
        }
        return work(activeDb)
      }
      if (!db.isTransaction) return run(db)
      return unavailable(
        'Nested database access inside an active SQLite transaction is not supported'
      )
    })
  }

  hasReadyRepository(repositoryId: WorkspaceId): boolean {
    return this.inDb(db => getRepository(db, repositoryId) !== undefined)
  }

  registerRepository(repository: GitWorkspace): WorkspaceId {
    this.initialize()
    return this.inDb(db => {
      const existing = getRepositoryByCommonPath(db, repository.commonPath)
      if (existing !== undefined) {
        if (!matchesRepository(existing, repository))
          requireReview(
            `This repository does not match dev's saved record of it: ${repository.commonPath}`
          )
        return existing.id
      }
      const fresh: RepositoryRecord = {
        id: newId(),
        commonPath: repository.commonPath,
        objectFormat: repository.objectFormat,
        revision: 0,
      }
      try {
        transaction(db, () => putRepository(db, fresh))
        return fresh.id
      } catch (cause) {
        if (cause instanceof WorkspaceError) throw cause
        if (sqliteCode(cause) === 19) {
          const raced = getRepositoryByCommonPath(db, repository.commonPath)
          if (raced === undefined || !matchesRepository(raced, repository))
            requireReview(
              `This repository does not match dev's saved record of it: ${repository.commonPath}`
            )
          return raced.id
        }
        return unavailable(
          `Cannot register repository ${repository.commonPath}: ${errorText(cause)}`
        )
      }
    })
  }

  findRepository(repository: GitWorkspace): WorkspaceId | undefined {
    return this.inDb(db => {
      const record = getRepositoryByCommonPath(db, repository.commonPath)
      if (record === undefined) return undefined
      if (!matchesRepository(record, repository))
        requireReview(
          `This repository does not match dev's saved record of it: ${repository.commonPath}`
        )
      return record.id
    })
  }

  listRepositories(): readonly {
    readonly id: WorkspaceId
    readonly commonPath: string
  }[] {
    return this.inDb(db =>
      listAllRepositories(db).map(record => ({ id: record.id, commonPath: record.commonPath }))
    )
  }

  repositoryForWorkspace(workspaceId: WorkspaceId): WorkspaceId | undefined {
    return this.inDb(db => repositoryForWorkspace(db, workspaceId))
  }

  cachedRepository(id: WorkspaceId): RepositoryRecord | undefined {
    return this.inDb(db => {
      const cached =
        !db.isTransaction && this.connection?.db === db
          ? this.connection.repositories.get(id)
          : undefined
      if (cached !== undefined) return cached
      const record = getRepository(db, id)
      if (record !== undefined && !db.isTransaction && this.connection?.db === db)
        this.connection.repositories.set(id, record)
      return record
    })
  }

  close(): void {
    if (this.closed) return
    const releaseProtocol = this.protocolRelease
    this.protocolRelease = undefined
    this.closed = true
    try {
      if (this.holdDepth === 0) this.closeConnection()
    } finally {
      releaseProtocol?.()
    }
  }
}
