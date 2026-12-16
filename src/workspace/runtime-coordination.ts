import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'
import type * as Scope from 'effect/Scope'
import { INSTALLATION_ROOT } from '../core/installation-root.ts'
import {
  CoordinationError,
  lockFile,
  prepareCoordination,
  privateLockDirectory,
  RETIRED_CONVERSATION_LOCKS,
  retireConversationLocks,
  toCoordinationError,
  type GateRelease,
} from '../core/lock-file.ts'
import { authorityPaths, defaultAuthorityRoot, type AuthorityPaths } from './authority-root.ts'
import { invalid, unavailable, WorkspaceId } from './domain.ts'
import {
  acquireConversationFileGate,
  acquirePathGates,
  acquireProtocolGateWithId,
  MOMENTARY_HOLD_WAIT_MS,
} from './gates.ts'
import {
  assertCanonicalDirectory,
  assertPrivateDirectoryInfo,
  assertPrivateFileInfo,
  assertSupportedStorage,
  canonicalConversationFile,
  canonicalPath,
  conversationFileSlot,
  isWithin,
  lstatIfExists,
} from './platform.ts'

export { CoordinationError, type GateRelease } from '../core/lock-file.ts'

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
      const db = authority.openShard(repository)
      try {
        const recorded = getWorkspace(db, workspace)
        if (
          recorded === undefined ||
          recorded.status !== 'ready' ||
          recorded.origin !== 'managed' ||
          recorded.path !== root
        )
          throw new CoordinationError({
            message: "The worktree dev is installed in no longer matches dev's record",
          })
      } finally {
        db.close()
      }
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
  if (direct.isSymbolicLink() || !direct.isFile() || direct.nlink !== 1)
    throw new Error(
      `Conversation file is not a regular, uniquely linked file: ${path}. The session path is not a regular conversation file; its filesystem entry was not modified.`
    )
  const canonical = canonicalConversationFile(absolute)
  if (canonical !== absolute) {
    const info = lstatSync(canonical)
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1)
      throw new Error(
        `Conversation file is not a regular, uniquely linked file: ${path}. The session path is not a regular conversation file; its filesystem entry was not modified.`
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
    const reposInfo = lstatIfExists(paths.repos)
    const gatesInfo = lstatIfExists(paths.gates)
    const worktreesInfo = lstatIfExists(paths.worktrees)
    const protocolInfo = lstatIfExists(paths.protocol)
    const catalogInfo = lstatIfExists(paths.catalog)
    if (
      reposInfo === undefined ||
      gatesInfo === undefined ||
      worktreesInfo === undefined ||
      protocolInfo === undefined ||
      catalogInfo === undefined
    )
      return undefined
    assertPrivateDirectoryInfo(paths.repos, reposInfo)
    assertPrivateDirectoryInfo(paths.gates, gatesInfo)
    assertPrivateDirectoryInfo(paths.worktrees, worktreesInfo)
    assertPrivateFileInfo(paths.catalog, catalogInfo)
    const { release } = acquireProtocolGateWithId(paths.protocol, namespaceRoot)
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
