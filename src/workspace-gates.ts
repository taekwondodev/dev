import { lstatSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import * as Schema from 'effect/Schema'
import type { AuthorityPaths } from './workspace-authority-root.ts'
import {
  blocked,
  requireReview,
  unavailable,
  WorkspaceError,
  WorkspaceId,
} from './workspace-domain.ts'
import type { GitWorkspace } from './workspace-git.ts'
import { canonicalPathSlot, conversationFileSlot } from './workspace-paths.ts'
import {
  PROTOCOL_SQL,
  GATE_SQL,
  first,
  textField,
  schemaCatalog,
  expectedCatalog,
  createPublishedDatabase,
  sqliteBusy,
} from './workspace-sqlite.ts'
import { errorText } from './error-text.ts'
import { hash, lstatIfExists, newId, privateDirectory, privateFile } from './workspace-platform.ts'

export const MOMENTARY_HOLD_WAIT_MS = 250

export type GateRelease = () => void

const MAX_VALIDATED_LOCKS = 512
const validatedLockFiles = new Set<string>()

const cacheableLockPath = (path: string): boolean => !path.includes('/incarnations/')

const lockIdentity = (path: string, ddl: string): string | undefined => {
  if (!cacheableLockPath(path)) return undefined
  try {
    const info = lstatSync(path, { bigint: true })
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) return undefined
    return `${path}\0${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}\0${ddl}`
  } catch (cause) {
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT')
      return undefined
    throw cause
  }
}

const rememberValidatedLock = (identity: string): void => {
  if (validatedLockFiles.size >= MAX_VALIDATED_LOCKS) validatedLockFiles.clear()
  validatedLockFiles.add(identity)
}

const lockFormatSupported = (db: DatabaseSync, ddl: string): boolean =>
  textField(first(db, 'PRAGMA journal_mode'), 'journal_mode').toLowerCase() === 'delete' &&
  schemaCatalog(db) === expectedCatalog(ddl)

const openLock = (lock: {
  readonly path: string
  readonly name: 'Checkout lock' | 'Dev storage lock'
  readonly ddl: string
  readonly waitMs: number
  readonly readOnly?: boolean
}): DatabaseSync => {
  privateFile(lock.path)
  const identity = lockIdentity(lock.path, lock.ddl)
  const db = new DatabaseSync(lock.path, {
    readOnly: lock.readOnly === true,
    timeout: 0,
    allowExtension: false,
  })
  try {
    db.exec(`PRAGMA busy_timeout = ${lock.waitMs}; PRAGMA cache_size = 2;`)
    if (identity === undefined || !validatedLockFiles.has(identity)) {
      if (!lockFormatSupported(db, lock.ddl))
        unavailable(`${lock.name} has an unsupported format: ${lock.path}`)
      if (identity !== undefined) rememberValidatedLock(identity)
    }
    return db
  } catch (cause) {
    db.close()
    throw cause
  }
}

const holdLock = (lock: {
  readonly path: string
  readonly ddl: string
  readonly name: 'Checkout lock' | 'Dev storage lock'
  readonly waitMs: number
  readonly exclusive: boolean
  readonly verifyMarker: (db: DatabaseSync) => void
  readonly verifyHeld: (db: DatabaseSync) => void
  readonly busy: string
  readonly releaseFailure: string
}): GateRelease => {
  let db: DatabaseSync | undefined
  try {
    db = openLock(lock)
    lock.verifyMarker(db)
    db.exec(lock.exclusive ? 'BEGIN EXCLUSIVE' : 'BEGIN')
    lock.verifyHeld(db)
    const locked = db
    db = undefined
    let released = false
    return () => {
      if (released) return
      try {
        locked.close()
        released = true
      } catch (cause) {
        unavailable(`${lock.releaseFailure}: ${errorText(cause)}`)
      }
    }
  } catch (cause) {
    db?.close()
    if (cause instanceof WorkspaceError) throw cause
    if (sqliteBusy(cause)) blocked(lock.busy)
    unavailable(`Cannot acquire ${lock.name.toLowerCase()} ${lock.path}: ${errorText(cause)}`)
  }
}

export const createProtocolDatabase = (path: string, namespaceId: WorkspaceId): void =>
  createPublishedDatabase(path, 'protocol', db => {
    db.prepare('INSERT INTO protocol_marker(id, namespace_id) VALUES(1, ?)').run(namespaceId)
  })

export const validateProtocol = (path: string): WorkspaceId => {
  let db: DatabaseSync | undefined
  try {
    db = openLock({
      path,
      name: 'Dev storage lock',
      ddl: PROTOCOL_SQL,
      waitMs: 0,
    })
    const row = first(db, 'SELECT namespace_id FROM protocol_marker WHERE id = 1')
    const actual = textField(row, 'namespace_id')
    if (!Schema.is(WorkspaceId)(actual))
      return requireReview(`Dev storage lock does not match ${path}`)
    return actual
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause
    unavailable(`Cannot verify dev storage lock ${path}: ${errorText(cause)}`)
  } finally {
    db?.close()
  }
}

export const acquireProtocolGate = (
  path: string,
  root: string,
  namespaceId: WorkspaceId
): GateRelease =>
  holdLock({
    path,
    ddl: PROTOCOL_SQL,
    name: 'Dev storage lock',
    waitMs: 0,
    exclusive: false,
    verifyMarker: db => {
      const marker = first(db, 'SELECT namespace_id FROM protocol_marker WHERE id=1')
      if (textField(marker, 'namespace_id') !== namespaceId)
        requireReview(`Dev storage lock changed at ${path}`)
    },
    verifyHeld: db => {
      const marker = first(db, 'SELECT namespace_id FROM protocol_marker WHERE id=1')
      if (textField(marker, 'namespace_id') !== namespaceId)
        requireReview(`Dev storage lock changed while opening ${root}`)
    },
    busy: `Dev storage lock is busy: ${root}`,
    releaseFailure: `Cannot close dev storage lock ${root}`,
  })

const gateDirectory = (
  paths: AuthorityPaths,
  family: 'paths' | 'repos' | 'conversations' | 'incarnations',
  key: string
): string => {
  const directory = join(paths.gates, family, key)
  privateDirectory(join(paths.gates, family), true)
  privateDirectory(directory, true)
  return directory
}

type GateKind = 'use' | 'writer' | 'structure' | 'conversation' | 'incarnation'
const LOCK_NAME: Record<GateKind, string> = {
  use: 'Checkout',
  writer: 'Write',
  structure: 'Repository',
  conversation: 'Conversation',
  incarnation: 'Session',
}
interface GateIdentity {
  readonly kind: GateKind
  readonly path: string
  readonly key: string
}

const verifyGateMarker = (db: DatabaseSync, path: string, identity: GateIdentity): void => {
  const marker = first(db, 'SELECT kind, path, key FROM gate_marker WHERE id=1')
  if (
    textField(marker, 'kind') !== identity.kind ||
    textField(marker, 'path') !== identity.path ||
    textField(marker, 'key') !== identity.key
  )
    requireReview(`Lock no longer matches the real path: ${path}`)
}

const acquireGate = (
  path: string,
  identity: GateIdentity,
  exclusive: boolean,
  waitMs = exclusive ? 0 : MOMENTARY_HOLD_WAIT_MS
): GateRelease => {
  privateDirectory(dirname(path), false)
  if (lstatIfExists(path) === undefined)
    createPublishedDatabase(path, 'gate', db => {
      db.prepare('INSERT INTO gate_marker(id, kind, path, key) VALUES(1, ?, ?, ?)').run(
        identity.kind,
        identity.path,
        identity.key
      )
    })
  return holdLock({
    path,
    ddl: GATE_SQL,
    name: 'Checkout lock',
    waitMs,
    exclusive,
    verifyMarker: db => verifyGateMarker(db, path, identity),
    verifyHeld: db => {
      if (textField(first(db, 'SELECT kind FROM gate_marker WHERE id=1'), 'kind') !== identity.kind)
        requireReview(`Checkout lock changed while opening ${path}`)
    },
    busy: `${LOCK_NAME[identity.kind]} lock is busy: ${identity.path}`,
    releaseFailure: `Cannot close checkout lock ${path}`,
  })
}

export interface PathGates {
  readonly use: GateRelease
  readonly writer?: GateRelease
}
export type PathGateMode = 'reader' | 'writer' | 'removal'
export const acquirePathGates = (
  paths: AuthorityPaths,
  path: string,
  mode: PathGateMode
): PathGates => {
  const canonical = canonicalPathSlot(path)
  const key = hash(canonical)
  const directory = gateDirectory(paths, 'paths', key)
  const presence = acquireGate(
    join(directory, 'use.sqlite'),
    { kind: 'use', path: canonical, key },
    mode === 'removal'
  )
  try {
    if (mode === 'reader') return { use: presence }
    return {
      use: presence,
      writer: acquireGate(
        join(directory, 'writer.sqlite'),
        { kind: 'writer', path: canonical, key },
        true
      ),
    }
  } catch (cause) {
    presence()
    throw cause
  }
}
export const acquireConversationFileGate = (
  paths: AuthorityPaths,
  path: string,
  exclusive: boolean
): GateRelease => {
  const info = lstatIfExists(path)
  const canonical = conversationFileSlot(path, info?.isSymbolicLink() === true ? undefined : info)
  const key = hash(`conversation-file:${canonical}`)
  const directory = gateDirectory(paths, 'paths', key)
  return acquireGate(
    join(directory, 'use.sqlite'),
    { kind: 'use', path: canonical, key },
    exclusive
  )
}

export const acquireStructureGate = (
  paths: AuthorityPaths,
  repository: Pick<GitWorkspace, 'commonPath'>,
  repositoryId: WorkspaceId,
  waitMs = 0
): GateRelease => {
  const key = repositoryId
  const directory = gateDirectory(paths, 'repos', key)
  return acquireGate(
    join(directory, 'structure.sqlite'),
    { kind: 'structure', path: repository.commonPath, key },
    true,
    waitMs
  )
}
const conversationGate = (
  paths: AuthorityPaths,
  identity: string
): { readonly key: string; readonly path: string } => {
  const key = hash(identity)
  return {
    key,
    path: join(paths.gates, 'conversations', key, 'conversation.sqlite'),
  }
}
const incarnationGate = (paths: AuthorityPaths, incarnation: WorkspaceId): string =>
  join(paths.gates, 'incarnations', incarnation, 'incarnation.sqlite')
const incarnationIdentity = (incarnation: WorkspaceId): GateIdentity => ({
  kind: 'incarnation',
  path: incarnation,
  key: incarnation,
})

export interface ConversationPresence {
  readonly incarnation: WorkspaceId
  readonly release: GateRelease
}

export const acquireConversationPresence = (
  paths: AuthorityPaths,
  identity: string,
  waitMs: number
): ConversationPresence => {
  const gate = conversationGate(paths, identity)
  gateDirectory(paths, 'conversations', gate.key)
  let releaseConversation: GateRelease
  try {
    releaseConversation = acquireGate(
      gate.path,
      { kind: 'conversation', path: identity, key: gate.key },
      true,
      waitMs
    )
  } catch (cause) {
    if (cause instanceof WorkspaceError && cause.outcome === 'blocked')
      blocked('This conversation is open in another dev session; close it there first')
    throw cause
  }
  const incarnation = newId()
  const directory = gateDirectory(paths, 'incarnations', incarnation)
  try {
    const releaseIncarnation = acquireGate(
      incarnationGate(paths, incarnation),
      incarnationIdentity(incarnation),
      true
    )
    return {
      incarnation,
      release: () => {
        try {
          releaseIncarnation()
          try {
            rmSync(directory, { recursive: true, force: true })
          } catch {}
        } finally {
          releaseConversation()
        }
      },
    }
  } catch (cause) {
    releaseConversation()
    throw cause
  }
}

const gateHeld = (path: string, identity: GateIdentity): boolean => {
  const removed = () => lstatIfExists(path) === undefined
  if (removed()) return false
  let db: DatabaseSync | undefined
  try {
    db = openLock({
      path,
      name: 'Checkout lock',
      ddl: GATE_SQL,
      waitMs: 0,
      readOnly: true,
    })
    verifyGateMarker(db, path, identity)
    return false
  } catch (cause) {
    if (sqliteBusy(cause)) return true
    if (removed()) return false
    if (cause instanceof WorkspaceError) throw cause
    return unavailable(`Cannot check checkout lock ${path}: ${errorText(cause)}`)
  } finally {
    db?.close()
  }
}
export const incarnationHeld = (paths: AuthorityPaths, incarnation: WorkspaceId): boolean =>
  gateHeld(incarnationGate(paths, incarnation), incarnationIdentity(incarnation))
export const conversationIdentity = (conversation: {
  readonly sessionId: string
  readonly sessionFile: string
}): string =>
  hash(
    JSON.stringify({
      sessionId: conversation.sessionId,
      sessionFile: conversation.sessionFile,
    })
  )
export const conversationPresent = (paths: AuthorityPaths, identity: string): boolean => {
  const gate = conversationGate(paths, identity)
  return gateHeld(gate.path, {
    kind: 'conversation',
    path: identity,
    key: gate.key,
  })
}
export const releaseGates = (gates: PathGates): void => {
  try {
    gates.writer?.()
  } finally {
    gates.use()
  }
}
