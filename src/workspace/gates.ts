import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import * as Schema from 'effect/Schema'
import type { AuthorityPaths } from './authority-root.ts'
import { blocked, requireReview, unavailable, WorkspaceError, WorkspaceId } from './domain.ts'
import type { GitWorkspace } from './git.ts'
import { errorText } from '../core/error-text.ts'
import { native } from '../core/native.ts'
import {
  canonicalPathSlot,
  conversationFileSlot,
  effectiveUid,
  fsyncParent,
  hash,
  lstatIfExists,
  newId,
  privateDirectory,
} from './platform.ts'

export const MOMENTARY_HOLD_WAIT_MS = 250

export type GateRelease = () => void

const heldPathGates = new Map<string, number>()
let activeSqlTransactions = 0

export const enterSqlTransaction = (): void => {
  activeSqlTransactions += 1
}

export const exitSqlTransaction = (): void => {
  activeSqlTransactions = Math.max(0, activeSqlTransactions - 1)
}

const holdsPathInRepository = (
  paths: AuthorityPaths,
  commonPath: string,
  repositoryId: WorkspaceId
): boolean => {
  const canonicalCommon = canonicalPathSlot(commonPath)
  const repoRoot = basename(canonicalCommon) === '.git' ? dirname(canonicalCommon) : undefined
  const upgradeWorktree =
    repoRoot === undefined ? undefined : join(repoRoot, '.dev', 'upgrade', 'worktree')
  const managedPrefix = `${join(canonicalPathSlot(paths.worktrees), repositoryId)}/`
  for (const [held, count] of heldPathGates) {
    if (count <= 0) continue
    if (held === repoRoot || held === upgradeWorktree || held.startsWith(managedPrefix)) return true
  }
  return false
}

const readMarkerFromFd = (fd: number): string => {
  const chunks: Buffer[] = []
  let position = 0
  for (;;) {
    const buffer = Buffer.allocUnsafe(4096)
    const bytes = readSync(fd, buffer, 0, buffer.length, position)
    if (bytes === 0) break
    chunks.push(bytes === buffer.length ? buffer : buffer.subarray(0, bytes))
    position += bytes
    if (bytes < buffer.length || position > 65536) break
  }
  return Buffer.concat(chunks).toString('utf8')
}

const publishMarkerFile = (path: string, content: string, durable: boolean): void => {
  privateDirectory(dirname(path), false)
  if (lstatIfExists(path) !== undefined) return
  const candidate = join(dirname(path), `.${basename(path)}.candidate.${randomUUID()}`)
  let fd: number | undefined
  let renamed = false
  try {
    fd = openSync(
      candidate,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600
    )
    writeFileSync(fd, content, 'utf8')
    if (durable) fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renamed = native().renameExclusive(candidate, path)
    if (durable) fsyncParent(path)
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause
    unavailable(`Cannot save lock file ${path}: ${errorText(cause)}`)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
    if (!renamed) {
      try {
        const candidateInfo = lstatIfExists(candidate)
        if (
          candidateInfo !== undefined &&
          candidateInfo.isFile() &&
          !candidateInfo.isSymbolicLink()
        )
          unlinkSync(candidate)
      } catch {}
    }
  }
}

const protocolMarkerText = (namespaceId: WorkspaceId): string => JSON.stringify({ namespaceId })
const decodeProtocolMarker = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ namespaceId: WorkspaceId }))
)

interface LockSpec {
  readonly path: string
  readonly name: 'Checkout lock'
  readonly waitMs: number
  readonly exclusive: boolean
  readonly busy: string
  readonly releaseFailure: string
}

const releaseLockedFd = (fd: number, releaseFailure: string): GateRelease => {
  let released = false
  return () => {
    if (released) return
    try {
      native().flockRelease(fd)
      released = true
    } catch (cause) {
      const detail = errorText(cause)
      if (
        detail.startsWith('close: ') ||
        detail === 'Lock file descriptor is not held by this runtime'
      )
        released = true
      unavailable(`${releaseFailure}: ${detail}`)
    }
  }
}

const tryHoldLock = (lock: LockSpec): GateRelease | 'missing' => {
  if (activeSqlTransactions > 0)
    unavailable(
      `Lock order violation: cannot acquire ${lock.name.toLowerCase()} inside an active SQLite transaction`
    )
  let fd: number | undefined
  try {
    const acquired = native().flockAcquire(lock.path, !lock.exclusive, lock.waitMs, false)
    if (!acquired.ok) {
      if (acquired.kind === 'busy') blocked(lock.busy)
      if (acquired.kind === 'missing') return 'missing'
      unavailable(`Unsafe ${lock.name.toLowerCase()}: ${lock.path}`)
    }
    ;({ fd } = acquired)
    if (acquired.nlink !== 1) unavailable(`Unsafe ${lock.name.toLowerCase()}: ${lock.path}`)
    if (acquired.uid !== effectiveUid() || (acquired.mode & 0o077) !== 0)
      unavailable(`${lock.name} is not private to this account: ${lock.path}`)
    const lockedFd = fd
    fd = undefined
    return releaseLockedFd(lockedFd, lock.releaseFailure)
  } catch (cause) {
    if (fd !== undefined) {
      try {
        native().flockRelease(fd)
      } catch {}
    }
    if (cause instanceof WorkspaceError) throw cause
    unavailable(`Cannot acquire ${lock.name.toLowerCase()} ${lock.path}: ${errorText(cause)}`)
  }
}

const holdLock = (lock: LockSpec): GateRelease => {
  const held = tryHoldLock(lock)
  if (held === 'missing')
    unavailable(`Cannot acquire ${lock.name.toLowerCase()} ${lock.path}: file is missing`)
  return held
}

export const createProtocolLock = (path: string, namespaceId: WorkspaceId): void =>
  publishMarkerFile(path, protocolMarkerText(namespaceId), true)

export const validateProtocol = (path: string): WorkspaceId => {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1) return unavailable(`Unsafe dev storage file: ${path}`)
    if (info.uid !== effectiveUid() || (info.mode & 0o077) !== 0)
      return unavailable(`Dev storage file is not private to this account: ${path}`)
    const raw = readMarkerFromFd(fd)
    try {
      return decodeProtocolMarker(raw).namespaceId
    } catch {
      return requireReview(`Dev storage lock does not match ${path}`)
    }
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause
    return unavailable(`Cannot verify dev storage lock ${path}: ${errorText(cause)}`)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

export const acquireProtocolGateWithId = (
  path: string,
  root: string
): { readonly id: WorkspaceId; readonly release: GateRelease } => {
  if (activeSqlTransactions > 0)
    unavailable(
      'Lock order violation: cannot acquire dev storage lock inside an active SQLite transaction'
    )
  let fd: number | undefined
  try {
    const acquired = native().flockAcquire(path, true, 0, false)
    if (!acquired.ok) {
      if (acquired.kind === 'busy') blocked(`Dev storage lock is busy: ${root}`)
      if (acquired.kind === 'missing')
        unavailable(`Cannot acquire dev storage lock ${path}: file is missing`)
      unavailable(`Unsafe dev storage file: ${path}`)
    }
    ;({ fd } = acquired)
    if (acquired.nlink !== 1) unavailable(`Unsafe dev storage file: ${path}`)
    if (acquired.uid !== effectiveUid() || (acquired.mode & 0o077) !== 0)
      unavailable(`Dev storage file is not private to this account: ${path}`)
    const raw = readMarkerFromFd(fd)
    let id: WorkspaceId
    try {
      id = decodeProtocolMarker(raw).namespaceId
    } catch {
      return requireReview(`Dev storage lock does not match ${path}`)
    }
    const lockedFd = fd
    fd = undefined
    return { id, release: releaseLockedFd(lockedFd, `Cannot close dev storage lock ${root}`) }
  } catch (cause) {
    if (fd !== undefined) {
      try {
        native().flockRelease(fd)
      } catch {}
    }
    if (cause instanceof WorkspaceError) throw cause
    unavailable(`Cannot acquire dev storage lock ${path}: ${errorText(cause)}`)
  }
}

const gateDirectory = (
  paths: AuthorityPaths,
  family: 'paths' | 'repos' | 'conversations' | 'incarnations',
  key: string
): string => {
  const directory = join(paths.gates, family, key)
  privateDirectory(join(paths.gates, family), true, false)
  privateDirectory(directory, true, false)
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

const gateMarkerText = (identity: GateIdentity): string =>
  JSON.stringify({ kind: identity.kind, path: identity.path, key: identity.key })

const acquireGate = (
  path: string,
  identity: GateIdentity,
  exclusive: boolean,
  waitMs = exclusive ? 0 : MOMENTARY_HOLD_WAIT_MS
): GateRelease => {
  const expectedMarker = gateMarkerText(identity)
  const lockSpec = {
    path,
    name: 'Checkout lock' as const,
    waitMs,
    exclusive,
    busy: `${LOCK_NAME[identity.kind]} lock is busy: ${identity.path}`,
    releaseFailure: `Cannot close checkout lock ${path}`,
  }
  const first = tryHoldLock(lockSpec)
  if (first !== 'missing') return first
  publishMarkerFile(path, expectedMarker, false)
  return holdLock(lockSpec)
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
  const rawPresence = acquireGate(
    join(directory, 'use.lock'),
    { kind: 'use', path: canonical, key },
    mode === 'removal'
  )
  heldPathGates.set(canonical, (heldPathGates.get(canonical) ?? 0) + 1)
  let presenceReleased = false
  const presence: GateRelease = () => {
    if (presenceReleased) return
    rawPresence()
    presenceReleased = true
    const next = (heldPathGates.get(canonical) ?? 1) - 1
    if (next <= 0) heldPathGates.delete(canonical)
    else heldPathGates.set(canonical, next)
  }
  try {
    if (mode === 'reader') return { use: presence }
    return {
      use: presence,
      writer: acquireGate(
        join(directory, 'writer.lock'),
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
  exclusive: boolean,
  alreadyCanonical = false
): GateRelease => {
  const canonical = alreadyCanonical
    ? path
    : (() => {
        const info = lstatIfExists(path)
        return conversationFileSlot(path, info?.isSymbolicLink() === true ? undefined : info)
      })()
  const key = hash(`conversation-file:${canonical}`)
  const directory = gateDirectory(paths, 'paths', key)
  return acquireGate(join(directory, 'use.lock'), { kind: 'use', path: canonical, key }, exclusive)
}

export const acquireStructureGate = (
  paths: AuthorityPaths,
  repository: Pick<GitWorkspace, 'commonPath'>,
  repositoryId: WorkspaceId,
  waitMs = 0
): GateRelease => {
  if (waitMs > 0 && holdsPathInRepository(paths, repository.commonPath, repositoryId))
    unavailable(
      `Lock order violation: cannot wait for repository lock while holding a checkout path lock (${repository.commonPath})`
    )
  const key = repositoryId
  const directory = gateDirectory(paths, 'repos', key)
  return acquireGate(
    join(directory, 'structure.lock'),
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
    path: join(paths.gates, 'conversations', key, 'conversation.lock'),
  }
}
const incarnationGate = (paths: AuthorityPaths, incarnation: WorkspaceId): string =>
  join(paths.gates, 'incarnations', incarnation, 'incarnation.lock')
const incarnationIdentity = (incarnation: WorkspaceId): GateIdentity => ({
  kind: 'incarnation',
  path: incarnation,
  key: incarnation,
})

export const acquireConversationGate = (
  paths: AuthorityPaths,
  identity: string,
  waitMs: number
): GateRelease => {
  const gate = conversationGate(paths, identity)
  gateDirectory(paths, 'conversations', gate.key)
  try {
    return acquireGate(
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
}

export interface ConversationPresence {
  readonly incarnation: WorkspaceId
  readonly release: GateRelease
}

export const acquireConversationPresence = (
  paths: AuthorityPaths,
  identity: string,
  waitMs: number
): ConversationPresence => {
  const releaseConversation = acquireConversationGate(paths, identity, waitMs)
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

const gateHeld = (path: string, identity: GateIdentity, shared = true): boolean => {
  let probe: 'held' | 'free' | 'missing' | 'unsafe' | 'mismatch'
  try {
    probe = native().flockProbe(path, shared, gateMarkerText(identity))
  } catch (cause) {
    try {
      if (lstatIfExists(path) === undefined) return false
    } catch {}
    return unavailable(`Cannot check checkout lock ${path}: ${errorText(cause)}`)
  }
  if (probe === 'missing') return false
  if (probe === 'held') return true
  if (probe === 'unsafe') return unavailable(`Unsafe checkout lock: ${path}`)
  if (probe === 'mismatch') return requireReview(`Lock no longer matches the real path: ${path}`)
  return false
}
export const conversationFileHeld = (
  paths: AuthorityPaths,
  canonicalSessionFile: string
): boolean => {
  const key = hash(`conversation-file:${canonicalSessionFile}`)
  return gateHeld(
    join(paths.gates, 'paths', key, 'use.lock'),
    { kind: 'use', path: canonicalSessionFile, key },
    false
  )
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
