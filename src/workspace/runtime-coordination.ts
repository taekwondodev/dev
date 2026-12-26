import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'
import type * as Scope from 'effect/Scope'
import { errorText } from '../core/error-text.ts'
import { INSTALLATION_ROOT } from '../core/installation-root.ts'
import {
  CoordinationError,
  flockAcquireAsync,
  lockFile,
  prepareCoordination,
  privateLockDirectory,
  RETIRED_CONVERSATION_LOCKS,
  retireConversationLocks,
  toCoordinationError,
  type GateRelease,
} from '../core/lock-file.ts'
import { native as nativeAddon } from '../core/native.ts'
import { authorityPaths, defaultAuthorityRoot, type AuthorityPaths } from './authority-root.ts'
import { blocked, invalid, unavailable, WorkspaceError, WorkspaceId } from './domain.ts'
import type { GitWorkspace } from './git.ts'
import {
  assertCanonicalDirectory,
  assertPrivateDirectoryInfo,
  assertPrivateFileInfo,
  assertSupportedStorage,
  canonicalConversationFile,
  canonicalPath,
  canonicalPathSlot,
  conversationFileSlot,
  hash,
  isWithin,
  lstatIfExists,
  newId,
  privateDirectory,
} from './platform.ts'

export { CoordinationError, type GateRelease } from '../core/lock-file.ts'

export const MOMENTARY_HOLD_WAIT_MS = 250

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
  const managedPrefix = `${join(canonicalPathSlot(paths.worktrees), repositoryId)}/`
  for (const [held, count] of heldPathGates) {
    if (count <= 0) continue
    if (held === repoRoot || held.startsWith(managedPrefix)) return true
  }
  return false
}

const releaseLockedFd = (fd: number, releaseFailure: string): GateRelease => {
  let released = false
  return () => {
    if (released) return
    try {
      nativeAddon().flockRelease(fd)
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

interface LockSpec {
  readonly path: string
  readonly name: string
  readonly waitMs: number
  readonly exclusive: boolean
  readonly create: boolean
  readonly busy: string
  readonly releaseFailure: string
}

const holdLock = (lock: LockSpec): GateRelease => {
  if (activeSqlTransactions > 0)
    unavailable(
      `Lock order violation: cannot acquire ${lock.name.toLowerCase()} inside an active SQLite transaction`
    )
  let fd: number | undefined
  try {
    const acquired = nativeAddon().flockAcquire(
      lock.path,
      !lock.exclusive,
      lock.waitMs,
      lock.create
    )
    if (!acquired.ok) {
      if (acquired.kind === 'busy') blocked(lock.busy)
      if (acquired.kind === 'missing')
        unavailable(`Cannot acquire ${lock.name.toLowerCase()} ${lock.path}: file is missing`)
      unavailable(`Unsafe ${lock.name.toLowerCase()}: ${lock.path}`)
    }
    ;({ fd } = acquired)
    const lockedFd = fd
    fd = undefined
    return releaseLockedFd(lockedFd, lock.releaseFailure)
  } catch (cause) {
    if (fd !== undefined) {
      try {
        nativeAddon().flockRelease(fd)
      } catch {}
    }
    if (cause instanceof WorkspaceError) throw cause
    unavailable(`Cannot acquire ${lock.name.toLowerCase()} ${lock.path}: ${errorText(cause)}`)
  }
}

const holdLockAsync = async (lock: LockSpec): Promise<GateRelease> => {
  if (activeSqlTransactions > 0)
    unavailable(
      `Lock order violation: cannot acquire ${lock.name.toLowerCase()} inside an active SQLite transaction`
    )
  let fd: number | undefined
  try {
    const acquired = await flockAcquireAsync(lock.path, !lock.exclusive, lock.waitMs, lock.create)
    if (!acquired.ok) {
      if (acquired.kind === 'busy') blocked(lock.busy)
      if (acquired.kind === 'missing')
        unavailable(`Cannot acquire ${lock.name.toLowerCase()} ${lock.path}: file is missing`)
      unavailable(`Unsafe ${lock.name.toLowerCase()}: ${lock.path}`)
    }
    ;({ fd } = acquired)
    const lockedFd = fd
    fd = undefined
    return releaseLockedFd(lockedFd, lock.releaseFailure)
  } catch (cause) {
    if (fd !== undefined) {
      try {
        nativeAddon().flockRelease(fd)
      } catch {}
    }
    if (cause instanceof WorkspaceError) throw cause
    unavailable(`Cannot acquire ${lock.name.toLowerCase()} ${lock.path}: ${errorText(cause)}`)
  }
}

export const acquireProtocolGate = (
  path: string,
  root: string,
  create = false,
  exclusive = false
): GateRelease =>
  holdLock({
    path,
    name: 'Dev storage lock',
    waitMs: exclusive ? 0 : MOMENTARY_HOLD_WAIT_MS,
    exclusive,
    create,
    busy: `Dev storage lock is busy: ${root}`,
    releaseFailure: `Cannot close dev storage lock ${root}`,
  })

export const removeUnusedProtocolLock = (path: string): void => {
  try {
    rmSync(path, { force: true })
  } catch {}
}

export const pathWriterLockPath = (paths: AuthorityPaths, path: string): string =>
  join(paths.gates, 'paths', hash(canonicalPathSlot(path)), 'writer.lock')

export const pathWriterHeldAtLock = (writerLock: string): boolean => {
  try {
    return nativeAddon().flockProbe(writerLock, false) === 'held'
  } catch {
    return true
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

const gateLockSpec = (
  path: string,
  kind: GateKind,
  label: string,
  exclusive: boolean,
  waitMs = exclusive ? 0 : MOMENTARY_HOLD_WAIT_MS
): LockSpec => ({
  path,
  name: 'Checkout lock',
  waitMs,
  exclusive,
  create: true,
  busy: `${LOCK_NAME[kind]} lock is busy: ${label}`,
  releaseFailure: `Cannot close checkout lock ${path}`,
})

export interface PathGates {
  readonly use: GateRelease
  readonly writer?: GateRelease
}
export type PathGateMode = 'reader' | 'writer' | 'removal'

const wrapPresenceRelease = (canonical: string, rawPresence: GateRelease): GateRelease => {
  heldPathGates.set(canonical, (heldPathGates.get(canonical) ?? 0) + 1)
  let presenceReleased = false
  return () => {
    if (presenceReleased) return
    rawPresence()
    presenceReleased = true
    const next = (heldPathGates.get(canonical) ?? 1) - 1
    if (next <= 0) heldPathGates.delete(canonical)
    else heldPathGates.set(canonical, next)
  }
}

export const acquirePathGates = (
  paths: AuthorityPaths,
  path: string,
  mode: PathGateMode
): PathGates => {
  const canonical = canonicalPathSlot(path)
  const key = hash(canonical)
  const directory = gateDirectory(paths, 'paths', key)
  const rawPresence = holdLock(
    gateLockSpec(join(directory, 'use.lock'), 'use', canonical, mode === 'removal')
  )
  const presence = wrapPresenceRelease(canonical, rawPresence)
  try {
    if (mode === 'reader') return { use: presence }
    return {
      use: presence,
      writer: holdLock(gateLockSpec(join(directory, 'writer.lock'), 'writer', canonical, true)),
    }
  } catch (cause) {
    presence()
    throw cause
  }
}

export const acquirePathGatesAsync = async (
  paths: AuthorityPaths,
  path: string,
  mode: PathGateMode
): Promise<PathGates> => {
  const canonical = canonicalPathSlot(path)
  const key = hash(canonical)
  const directory = gateDirectory(paths, 'paths', key)
  const rawPresence = await holdLockAsync(
    gateLockSpec(join(directory, 'use.lock'), 'use', canonical, mode === 'removal')
  )
  const presence = wrapPresenceRelease(canonical, rawPresence)
  try {
    if (mode === 'reader') return { use: presence }
    return {
      use: presence,
      writer: await holdLockAsync(
        gateLockSpec(join(directory, 'writer.lock'), 'writer', canonical, true)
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
  return holdLock(gateLockSpec(join(directory, 'use.lock'), 'use', canonical, exclusive))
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
  const directory = gateDirectory(paths, 'repos', repositoryId)
  return holdLock(
    gateLockSpec(
      join(directory, 'structure.lock'),
      'structure',
      repository.commonPath,
      true,
      waitMs
    )
  )
}

export const acquireStructureGateAsync = async (
  paths: AuthorityPaths,
  repository: Pick<GitWorkspace, 'commonPath'>,
  repositoryId: WorkspaceId,
  waitMs = 0
): Promise<GateRelease> => {
  if (waitMs > 0 && holdsPathInRepository(paths, repository.commonPath, repositoryId))
    unavailable(
      `Lock order violation: cannot wait for repository lock while holding a checkout path lock (${repository.commonPath})`
    )
  const directory = gateDirectory(paths, 'repos', repositoryId)
  return holdLockAsync(
    gateLockSpec(
      join(directory, 'structure.lock'),
      'structure',
      repository.commonPath,
      true,
      waitMs
    )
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

export const acquireConversationGate = (
  paths: AuthorityPaths,
  identity: string,
  waitMs: number
): GateRelease => {
  const gate = conversationGate(paths, identity)
  gateDirectory(paths, 'conversations', gate.key)
  try {
    return holdLock(gateLockSpec(gate.path, 'conversation', identity, true, waitMs))
  } catch (cause) {
    if (cause instanceof WorkspaceError && cause.outcome === 'blocked')
      blocked('This conversation is open in another dev session; close it there first')
    throw cause
  }
}

export const acquireConversationGateAsync = async (
  paths: AuthorityPaths,
  identity: string,
  waitMs: number
): Promise<GateRelease> => {
  const gate = conversationGate(paths, identity)
  gateDirectory(paths, 'conversations', gate.key)
  try {
    return await holdLockAsync(gateLockSpec(gate.path, 'conversation', identity, true, waitMs))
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
    const releaseIncarnation = holdLock(
      gateLockSpec(incarnationGate(paths, incarnation), 'incarnation', incarnation, true)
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

export const acquireConversationPresenceAsync = async (
  paths: AuthorityPaths,
  identity: string,
  waitMs: number
): Promise<ConversationPresence> => {
  const releaseConversation = await acquireConversationGateAsync(paths, identity, waitMs)
  const incarnation = newId()
  const directory = gateDirectory(paths, 'incarnations', incarnation)
  try {
    const releaseIncarnation = await holdLockAsync(
      gateLockSpec(incarnationGate(paths, incarnation), 'incarnation', incarnation, true)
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

const gateHeld = (path: string, shared = true): boolean => {
  let probe: 'held' | 'free' | 'missing' | 'unsafe'
  try {
    probe = nativeAddon().flockProbe(path, shared)
  } catch (cause) {
    try {
      if (lstatIfExists(path) === undefined) return false
    } catch {}
    return unavailable(`Cannot check checkout lock ${path}: ${errorText(cause)}`)
  }
  if (probe === 'missing') return false
  if (probe === 'held') return true
  if (probe === 'unsafe') return unavailable(`Unsafe checkout lock: ${path}`)
  return false
}

export const conversationFileHeld = (
  paths: AuthorityPaths,
  canonicalSessionFile: string
): boolean => {
  const key = hash(`conversation-file:${canonicalSessionFile}`)
  return gateHeld(join(paths.gates, 'paths', key, 'use.lock'), false)
}

export const incarnationHeld = (paths: AuthorityPaths, incarnation: WorkspaceId): boolean =>
  gateHeld(incarnationGate(paths, incarnation))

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
  return gateHeld(gate.path)
}

export const releaseGates = (gates: PathGates): void => {
  try {
    gates.writer?.()
  } finally {
    gates.use()
  }
}

export interface ConversationClaim {
  readonly path: string
  readonly sessionId?: string
}

export interface RuntimeLease {
  readonly release: Effect.Effect<void, CoordinationError>
  readonly prepare: Effect.Effect<void, CoordinationError>
  readonly creating: <A, E, R>(
    operation: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | CoordinationError, R>
  readonly protect: (conversation: ConversationClaim) => Effect.Effect<void, CoordinationError>
  readonly navigate: <A, E, R>(
    operation: Effect.Effect<A, E, R>,
    current: () => ConversationClaim
  ) => Effect.Effect<A, E | CoordinationError, R>
}

export interface CoordinationOptions {
  readonly installationPath?: string
  readonly namespacePath?: string
}

const native = <A>(operation: () => A): Effect.Effect<A, CoordinationError> =>
  Effect.try({
    try: operation,
    catch: toCoordinationError,
  })

const canonicalAuthorityRoot = (requested: string): string => {
  if (!isAbsolute(requested)) invalid('Dev storage needs an absolute path')
  const absolute = resolve(requested)
  if (lstatIfExists(absolute)?.isSymbolicLink())
    unavailable(`Dev storage cannot be a symlink: ${absolute}`)
  return canonicalPath(absolute).path
}

const sourcePresence = Effect.fnUntraced(function* (
  options: CoordinationOptions
): Effect.fn.Return<GateRelease, CoordinationError> {
  const checked = yield* native(() => {
    const source = realpathSync.native(options.installationPath ?? INSTALLATION_ROOT)
    const namespaceRoot = canonicalAuthorityRoot(options.namespacePath ?? defaultAuthorityRoot())
    const paths = authorityPaths(namespaceRoot)
    return { source, namespaceRoot, paths, inside: isWithin(paths.worktrees, source) }
  })
  if (!checked.inside) return () => {}
  const { WorkspaceAuthority, getWorkspace } = yield* Effect.tryPromise({
    try: () => import('./authority.ts'),
    catch: toCoordinationError,
  })
  return yield* native(() => {
    const authority = new WorkspaceAuthority(checked.namespaceRoot)
    const { paths } = authority
    const [repository, workspace] = relative(paths.worktrees, checked.source).split(sep)
    if (!Schema.is(WorkspaceId)(repository) || !Schema.is(WorkspaceId)(workspace)) {
      authority.close()
      throw new CoordinationError({
        message: 'Dev cannot identify the worktree it is installed in',
      })
    }
    const root = join(paths.worktrees, repository, workspace)
    let release: GateRelease | undefined
    try {
      if (authority.inspectExisting() === undefined)
        throw new CoordinationError({ message: "Dev's checkout records are unavailable" })
      release = acquirePathGates(authority.paths, root, 'reader').use
      assertCanonicalDirectory(root)
      const recorded = authority.inDb(db => getWorkspace(db, workspace))
      if (
        recorded === undefined ||
        recorded.repositoryId !== repository ||
        recorded.status !== 'ready' ||
        recorded.origin !== 'managed' ||
        recorded.path !== root
      )
        throw new CoordinationError({
          message: "The worktree dev is installed in no longer matches dev's record",
        })
      const held = release
      return () => {
        try {
          held()
        } finally {
          authority.close()
        }
      }
    } catch (cause) {
      try {
        release?.()
      } finally {
        try {
          authority.close()
        } catch {}
      }
      throw cause
    }
  })
})

const canonicalConversation = (path: string): string => {
  const absolute = resolve(path)
  const direct = lstatIfExists(absolute)
  if (direct === undefined) return conversationFileSlot(absolute, undefined)
  if (direct.isSymbolicLink() || !direct.isFile())
    throw new Error(
      `Conversation file is not a regular file: ${path}. The session path is not a regular conversation file; its filesystem entry was not modified.`
    )
  const canonical = canonicalConversationFile(absolute)
  if (canonical !== absolute) {
    const info = lstatSync(canonical)
    if (info.isSymbolicLink() || !info.isFile())
      throw new Error(
        `Conversation file is not a regular file: ${path}. The session path is not a regular conversation file; its filesystem entry was not modified.`
      )
  }
  return canonical
}

export const purgeConversationLocks = (
  options: CoordinationOptions = {}
): Effect.Effect<void, CoordinationError> =>
  Effect.acquireUseRelease(
    sourcePresence(options),
    () =>
      native(() => {
        const root = prepareCoordination(options.installationPath)
        retireConversationLocks(root)
        for (const entry of readdirSync(root, { withFileTypes: true }))
          if (entry.isDirectory() && RETIRED_CONVERSATION_LOCKS.test(entry.name))
            rmSync(join(root, entry.name), { recursive: true, force: true })
      }),
    releaseSource => Effect.sync(releaseSource)
  )

const makeRuntimeLease = Effect.fnUntraced(function* (
  dataHome: string,
  options: CoordinationOptions
): Effect.fn.Return<RuntimeLease, CoordinationError> {
  const releaseSource = yield* sourcePresence(options)
  const { root, home, releaseInstallation } = yield* native(() => {
    try {
      const coordinationRoot = prepareCoordination(options.installationPath)
      mkdirSync(dataHome, { recursive: true, mode: 0o700 })
      const resolvedHome = realpathSync.native(dataHome)
      const installation = lockFile(
        join(coordinationRoot, 'installation.lock'),
        true,
        'Dev maintenance is active; retry after it finishes.',
        true,
        MOMENTARY_HOLD_WAIT_MS
      )
      return { root: coordinationRoot, home: resolvedHome, releaseInstallation: installation }
    } catch (cause) {
      releaseSource()
      throw cause
    }
  })
  let gateAuthority: { readonly paths: AuthorityPaths; readonly release: GateRelease } | undefined
  const claims = new Map<string, () => void>()
  const navigation = Semaphore.makeUnsafe(1)
  let admitted = true
  let closed = false
  const assertOpen = (): void => {
    if (closed || !admitted)
      throw new CoordinationError({ message: 'Dev runtime ownership has closed' })
  }
  const tryWarmGatePaths = (): AuthorityPaths | undefined => {
    if (gateAuthority !== undefined) return gateAuthority.paths
    const namespaceRoot = canonicalAuthorityRoot(options.namespacePath ?? defaultAuthorityRoot())
    const rootInfo = lstatIfExists(namespaceRoot)
    if (rootInfo === undefined) return undefined
    assertSupportedStorage(namespaceRoot)
    assertPrivateDirectoryInfo(namespaceRoot, rootInfo)
    const paths = authorityPaths(namespaceRoot)
    const gatesInfo = lstatIfExists(paths.gates)
    const worktreesInfo = lstatIfExists(paths.worktrees)
    const protocolInfo = lstatIfExists(paths.protocol)
    const databaseInfo = lstatIfExists(paths.database)
    if (
      gatesInfo === undefined ||
      worktreesInfo === undefined ||
      protocolInfo === undefined ||
      databaseInfo === undefined
    )
      return undefined
    assertPrivateDirectoryInfo(paths.gates, gatesInfo)
    assertPrivateDirectoryInfo(paths.worktrees, worktreesInfo)
    assertPrivateFileInfo(paths.database, databaseInfo)
    const release = acquireProtocolGate(paths.protocol, namespaceRoot)
    gateAuthority = { paths, release }
    return paths
  }
  const ensureGatePaths = Effect.gen(function* () {
    const warm = yield* native(() => {
      assertOpen()
      return tryWarmGatePaths()
    })
    if (warm !== undefined) return warm
    const { WorkspaceAuthority } = yield* Effect.tryPromise({
      try: () => import('./authority.ts'),
      catch: toCoordinationError,
    })
    return yield* native(() => {
      assertOpen()
      if (gateAuthority !== undefined) return gateAuthority.paths
      const authority = new WorkspaceAuthority(options.namespacePath ?? defaultAuthorityRoot())
      try {
        authority.initialize()
      } catch (cause) {
        try {
          authority.close()
        } catch {}
        throw cause
      }
      gateAuthority = { paths: authority.paths, release: () => authority.close() }
      return authority.paths
    })
  })
  const keys = (conversation: ConversationClaim): readonly string[] => [
    `file:${canonicalConversation(conversation.path)}`,
    ...(conversation.sessionId === undefined ? [] : [`session:${home}:${conversation.sessionId}`]),
  ]
  const releaseExcept = (retained: ReadonlySet<string>): void => {
    const failures: unknown[] = []
    for (const [key, release] of claims) {
      if (retained.has(key)) continue
      try {
        release()
        claims.delete(key)
      } catch (cause) {
        failures.push(cause)
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Cannot release conversation locks')
  }
  const creating = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.flatMap(ensureGatePaths, paths =>
        native(() => {
          assertOpen()
          const gates = acquirePathGates(paths, join(home, '.conversation-inventory'), 'reader')
          return () => {
            try {
              gates.writer?.()
            } finally {
              gates.use()
            }
          }
        })
      ),
      () => operation,
      release => Effect.sync(release)
    )
  const acquirePendingClaims = (
    paths: AuthorityPaths,
    canonical: string,
    pendingKeys: readonly string[],
    rawPath: string
  ): void => {
    privateLockDirectory(join(root, 'conversations'))
    const retained = new Set(claims.keys())
    try {
      for (const key of pendingKeys) {
        if (claims.has(key)) continue
        const name = createHash('sha256').update(key).digest('hex')
        const releaseLocal = lockFile(
          join(root, 'conversations', `${name}.lock`),
          false,
          `This conversation is already open in another dev session: ${rawPath}`
        )
        try {
          const releaseFile = key.startsWith('file:')
            ? acquireConversationFileGate(paths, canonical, false)
            : undefined
          claims.set(key, () => {
            try {
              releaseFile?.()
            } finally {
              releaseLocal()
            }
          })
        } catch (cause) {
          releaseLocal()
          throw cause
        }
      }
    } catch (cause) {
      releaseExcept(retained)
      throw cause
    }
  }
  const prepare = native(() => {
    assertOpen()
    tryWarmGatePaths()
  })
  return {
    prepare,
    creating,
    protect: conversation =>
      Effect.gen(function* () {
        const done = yield* native(() => {
          assertOpen()
          const canonical = canonicalConversation(conversation.path)
          const pendingKeys = [
            `file:${canonical}`,
            ...(conversation.sessionId === undefined
              ? []
              : [`session:${home}:${conversation.sessionId}`]),
          ].filter(key => !claims.has(key))
          if (pendingKeys.length === 0) return true
          const warm = tryWarmGatePaths()
          if (warm === undefined) return false
          acquirePendingClaims(warm, canonical, pendingKeys, conversation.path)
          return true
        })
        if (done) return
        const paths = yield* ensureGatePaths
        yield* native(() => {
          assertOpen()
          const canonical = canonicalConversation(conversation.path)
          const pendingKeys = [
            `file:${canonical}`,
            ...(conversation.sessionId === undefined
              ? []
              : [`session:${home}:${conversation.sessionId}`]),
          ].filter(key => !claims.has(key))
          if (pendingKeys.length === 0) return
          acquirePendingClaims(paths, canonical, pendingKeys, conversation.path)
        })
      }),
    navigate: (operation, current) =>
      navigation.withPermit(
        creating(
          operation.pipe(
            Effect.ensuring(
              native(() => releaseExcept(new Set(keys(current())))).pipe(Effect.orDie)
            )
          )
        )
      ),
    release: native(() => {
      if (closed) return
      closed = true
      admitted = false
      const failures: unknown[] = []
      const runStep = (step: () => void): void => {
        try {
          step()
        } catch (cause) {
          failures.push(cause)
        }
      }
      runStep(() => releaseExcept(new Set()))
      if (gateAuthority !== undefined) {
        const active = gateAuthority
        gateAuthority = undefined
        runStep(active.release)
      }
      runStep(releaseInstallation)
      runStep(releaseSource)
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'Cannot release runtime lease')
    }),
  }
})

export const acquireRuntime = (
  dataHome: string,
  options: CoordinationOptions = {}
): Effect.Effect<RuntimeLease, CoordinationError, Scope.Scope> =>
  Effect.acquireRelease(makeRuntimeLease(dataHome, options), lease =>
    lease.release.pipe(Effect.orDie)
  )

export const acquireCleanupRuntime = (
  dataHome: string,
  options: CoordinationOptions = {}
): Effect.Effect<void, CoordinationError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const releaseSource = yield* sourcePresence(options)
      const { WorkspaceAuthority } = yield* Effect.tryPromise({
        try: () => import('./authority.ts'),
        catch: toCoordinationError,
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            releaseSource()
          })
        )
      )
      return yield* native(() => {
        const authority = new WorkspaceAuthority(options.namespacePath ?? defaultAuthorityRoot())
        let releaseInstallation: GateRelease | undefined
        try {
          const root = prepareCoordination(options.installationPath)
          releaseInstallation = lockFile(
            join(root, 'installation.lock'),
            true,
            'Installation maintenance is active'
          )
          authority.initialize()
          const gates = acquirePathGates(
            authority.paths,
            join(realpathSync.native(dataHome), '.cleanup'),
            'removal'
          )
          const installation = releaseInstallation
          return () => {
            const failures: unknown[] = []
            for (const step of [
              () => gates.writer?.(),
              () => gates.use(),
              () => authority.close(),
              () => installation(),
              () => releaseSource(),
            ]) {
              try {
                step()
              } catch (cause) {
                failures.push(cause)
              }
            }
            if (failures.length === 1) throw failures[0]
            if (failures.length > 1)
              throw new AggregateError(failures, 'Cannot release cleanup runtime')
          }
        } catch (cause) {
          for (const step of [
            () => authority.close(),
            () => releaseInstallation?.(),
            () => releaseSource(),
          ]) {
            try {
              step()
            } catch {}
          }
          throw cause
        }
      })
    }),
    release => Effect.sync(release)
  ).pipe(Effect.asVoid)

export const acquireMaintenance = (
  options: CoordinationOptions = {}
): Effect.Effect<void, CoordinationError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const releaseSource = yield* sourcePresence(options)
      return yield* native(() => {
        try {
          const root = prepareCoordination(options.installationPath)
          const releaseDatabase = lockFile(
            join(root, 'installation.lock'),
            false,
            'Dev sessions or another maintenance operation are active; stop them before updating or rolling back.'
          )
          return () => {
            try {
              releaseDatabase()
            } finally {
              releaseSource()
            }
          }
        } catch (cause) {
          releaseSource()
          throw cause
        }
      })
    }),
    release => native(release).pipe(Effect.orDie)
  ).pipe(Effect.asVoid)
