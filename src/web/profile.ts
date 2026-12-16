import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { join } from 'node:path'
import type * as WorkerThreads from 'node:worker_threads'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { runtimeEntryUrl } from '../core/installation-root.ts'
import { errorText } from '../core/error-text.ts'
import { native as nativeAddon } from '../core/native.ts'
import { acquireExclusiveLock, type GateRelease } from '../core/runtime-coordination.ts'
import {
  activeProfileDirectory,
  browserProfilePaths,
  chromeUserData,
  findChrome,
  privateBrowserDirectory,
  ProfileSyncError,
  readStoredCopyState,
  refreshProfileCopySync as refreshProfileCopyRaw,
  regularSource,
  type BrowserProfilePaths,
  type CopyState,
  type ProfileCopy,
  type RefreshInput,
  type RefreshOutput,
} from './profile-sync.ts'

export {
  browserProfilePaths,
  CHROME_EXECUTABLES,
  CHROME_READS_DISABLED,
  COPIED_PROFILE_DIRECTORIES,
  COPIED_PROFILE_FILES,
  findChrome,
  privateBrowserDirectory,
  type BrowserProfilePaths,
  type CopyState,
  type ProfileCopy,
  type RefreshInput,
  type RefreshOutput,
} from './profile-sync.ts'

export class BrowserProfileError extends Schema.TaggedError<
  BrowserProfileError,
  { readonly brand: unique symbol }
>()('BrowserProfileError', {
  reason: Schema.Literals(['chrome-missing', 'disabled', 'source', 'copy', 'in-use', 'storage']),
  message: Schema.String,
}) {}

export type RevocationOutcome =
  | { readonly kind: 'removed'; readonly path: string }
  | { readonly kind: 'already-absent' }
  | { readonly kind: 'kept-live'; readonly path: string }

const fail = (reason: BrowserProfileError['reason'], message: string) =>
  new BrowserProfileError({ reason, message })

export const refreshProfileCopySync = (input: RefreshInput): RefreshOutput => {
  try {
    return refreshProfileCopyRaw(input)
  } catch (cause) {
    if (cause instanceof ProfileSyncError) throw fail(cause.reason, cause.message)
    throw cause
  }
}

export interface AcquiredProfile {
  readonly copy: ProfileCopy
  readonly chrome: string
  readonly release: () => void
}

export interface AcquireProfileOptions {
  readonly allowEphemeral?: boolean
}

export interface BrowserProfileOwner {
  readonly paths: BrowserProfilePaths
  readonly status: Effect.Effect<BrowserProfileStatus, BrowserProfileError>
  readonly disabled: Effect.Effect<boolean, BrowserProfileError>
  readonly acquire: (
    now: number,
    options?: AcquireProfileOptions
  ) => Effect.Effect<AcquiredProfile, BrowserProfileError>
  readonly disable: Effect.Effect<void, BrowserProfileError>
  readonly revoke: (
    settleWithin: Duration.Duration
  ) => Effect.Effect<RevocationOutcome, BrowserProfileError>
  readonly enable: Effect.Effect<void, BrowserProfileError>
}

export interface BrowserProfileStatus {
  readonly chrome: string | undefined
  readonly source: string
  readonly profileDirectory: string
  readonly enabled: boolean
  readonly copy: CopyState | undefined
  readonly inUse: boolean
}

export interface BrowserProfileOptions {
  readonly dataHome: string
  readonly chromeExecutables?: readonly string[]
  readonly sourceUserData?: string
}

const lockConflict = 'Dev still has the Chrome profile copy locked.'
const LOCK_RETRY_INTERVAL = Duration.millis(250)
const EPHEMERAL_PREFIX = 'ephemeral-'

const withLock = <A>(paths: BrowserProfilePaths, run: (release: GateRelease) => A): A => {
  privateBrowserDirectory(paths.root)
  const release = (() => {
    try {
      return acquireExclusiveLock(paths.lock, lockConflict)
    } catch (cause) {
      throw fail('in-use', errorText(cause))
    }
  })()
  try {
    return run(release)
  } catch (cause) {
    release()
    throw cause
  }
}

const native = <A>(operation: () => A): Effect.Effect<A, BrowserProfileError> =>
  Effect.try({
    try: operation,
    catch: cause => {
      if (cause instanceof BrowserProfileError) return cause
      if (cause instanceof ProfileSyncError) return fail(cause.reason, cause.message)
      return fail('storage', `Chrome profile copy failed: ${errorText(cause)}`)
    },
  })

const PROFILE_WORKER_IDLE_MS = 30_000

interface RefreshWorkerReply {
  readonly id: number
  readonly ok: boolean
  readonly result?: RefreshOutput
  readonly reason?: BrowserProfileError['reason']
  readonly message?: string
}

interface PendingRefresh {
  readonly succeed: (result: RefreshOutput) => void
  readonly fail: (error: BrowserProfileError) => void
}

interface ProfileWorkerState {
  readonly worker: WorkerThreads.Worker
  readonly pending: Map<number, PendingRefresh>
}

let profileWorkerState: ProfileWorkerState | undefined
let profileWorkerIdle: ReturnType<typeof setTimeout> | undefined
let nextRefreshId = 0

const clearProfileWorkerIdle = (): void => {
  if (profileWorkerIdle !== undefined) {
    clearTimeout(profileWorkerIdle)
    profileWorkerIdle = undefined
  }
}

const scheduleProfileWorkerIdle = (state: ProfileWorkerState): void => {
  if (profileWorkerState !== state) return
  clearProfileWorkerIdle()
  if (state.pending.size > 0) return
  state.worker.unref()
  profileWorkerIdle = setTimeout(() => {
    profileWorkerIdle = undefined
    if (profileWorkerState !== state || state.pending.size > 0) return
    profileWorkerState = undefined
    void state.worker.terminate()
  }, PROFILE_WORKER_IDLE_MS)
  profileWorkerIdle.unref()
}

const dropProfileWorker = (state: ProfileWorkerState, error: BrowserProfileError): void => {
  if (profileWorkerState === state) {
    profileWorkerState = undefined
    clearProfileWorkerIdle()
  }
  for (const [id, waiter] of state.pending) {
    state.pending.delete(id)
    waiter.fail(error)
  }
}

const getProfileWorker = (): ProfileWorkerState => {
  if (profileWorkerState !== undefined) return profileWorkerState
  const threads: typeof WorkerThreads = process.getBuiltinModule('node:worker_threads')
  const worker = new threads.Worker(runtimeEntryUrl('web-profile-worker'))
  const state: ProfileWorkerState = { worker, pending: new Map() }
  worker.on('message', (reply: RefreshWorkerReply) => {
    const waiter = state.pending.get(reply.id)
    if (waiter === undefined) return
    state.pending.delete(reply.id)
    if (reply.ok && reply.result !== undefined) waiter.succeed(reply.result)
    else waiter.fail(fail(reply.reason ?? 'storage', reply.message ?? 'Chrome profile copy failed'))
    scheduleProfileWorkerIdle(state)
  })
  worker.on('error', cause => {
    dropProfileWorker(state, fail('storage', `Chrome profile copy failed: ${errorText(cause)}`))
  })
  worker.on('exit', code => {
    if (state.pending.size > 0)
      dropProfileWorker(
        state,
        fail('storage', `Chrome profile copy helper exited unexpectedly (${code})`)
      )
    else if (profileWorkerState === state) {
      profileWorkerState = undefined
      clearProfileWorkerIdle()
    }
  })
  worker.unref()
  profileWorkerState = state
  return state
}

const refreshProfileCopyAsync = (
  input: RefreshInput
): Effect.Effect<RefreshOutput, BrowserProfileError> =>
  Effect.callback<RefreshOutput, BrowserProfileError>(resume => {
    let state: ProfileWorkerState
    try {
      state = getProfileWorker()
    } catch (cause) {
      resume(Effect.fail(fail('storage', `Chrome profile copy failed: ${errorText(cause)}`)))
      return
    }
    clearProfileWorkerIdle()
    state.worker.ref()
    nextRefreshId += 1
    const id = nextRefreshId
    state.pending.set(id, {
      succeed: result => resume(Effect.succeed(result)),
      fail: error => resume(Effect.fail(error)),
    })
    try {
      state.worker.postMessage({ id, input }, [])
    } catch (cause) {
      state.pending.delete(id)
      scheduleProfileWorkerIdle(state)
      resume(Effect.fail(fail('storage', `Chrome profile copy failed: ${errorText(cause)}`)))
      return
    }
    return Effect.suspend(() => {
      if (!state.pending.delete(id)) return Effect.void
      dropProfileWorker(state, fail('storage', 'Chrome profile copy was cancelled'))
      return Effect.ignore(Effect.promise(() => state.worker.terminate()))
    })
  })

const removeDirectoryBelow = (root: string, target: string): boolean => {
  const info = lstatSync(target, { throwIfNoEntry: false })
  if (info === undefined) return false
  if (info.isSymbolicLink()) {
    rmSync(target, { force: true })
    return true
  }
  const realRoot = realpathSync.native(root)
  const realTarget = realpathSync.native(target)
  if (realTarget !== realRoot && realTarget.startsWith(`${realRoot}/`)) {
    nativeAddon().removePathRecursive(realTarget)
    return true
  }
  return false
}

const sweepIdleEphemeralCopies = (
  root: string
): { readonly removed: boolean; readonly live: boolean } => {
  if (!existsSync(root)) return { removed: false, live: false }
  let removed = false
  let live = false
  for (const name of readdirSync(root)) {
    if (!name.startsWith(EPHEMERAL_PREFIX)) continue
    const dir = join(root, name)
    const lockPath = join(dir, 'profile.lock')
    let release: GateRelease | undefined
    try {
      const info = lstatSync(dir, { throwIfNoEntry: false })
      if (info === undefined) continue
      if (info.isSymbolicLink() || !info.isDirectory()) {
        rmSync(dir, { force: true })
        removed = true
        continue
      }
      if (existsSync(lockPath)) release = acquireExclusiveLock(lockPath, lockConflict)
      if (removeDirectoryBelow(root, dir)) removed = true
    } catch (cause) {
      const message = errorText(cause)
      if (message.includes(lockConflict)) live = true
    } finally {
      release?.()
    }
  }
  return { removed, live }
}

export const makeBrowserProfileOwner = (options: BrowserProfileOptions): BrowserProfileOwner => {
  const paths = browserProfilePaths(options.dataHome)
  const source = options.sourceUserData ?? chromeUserData()
  const readCopyState = (): CopyState | undefined => {
    const stored = readStoredCopyState(paths.state)
    if (stored === undefined) return undefined
    return {
      complete: stored.complete,
      source: stored.source,
      profileDirectory: stored.profileDirectory,
      refreshedAt: stored.refreshedAt,
    }
  }
  const removeCopy = (): RevocationOutcome => {
    const ephemeral = sweepIdleEphemeralCopies(paths.root)
    const removedPrimary = removeDirectoryBelow(paths.root, paths.userDataDir)
    rmSync(paths.state, { force: true })
    if (ephemeral.live) return { kind: 'kept-live', path: paths.root }
    return removedPrimary || ephemeral.removed
      ? { kind: 'removed', path: paths.userDataDir }
      : { kind: 'already-absent' }
  }
  const writeDisabled = (): void => {
    privateBrowserDirectory(paths.root)
    const fd = openSync(
      paths.disabled,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_APPEND |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600
    )
    try {
      const info = fstatSync(fd)
      if (!info.isFile())
        throw new Error(`Disabled marker must be a regular file: ${paths.disabled}`)
      if ((info.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600)
    } finally {
      try {
        closeSync(fd)
      } catch {}
    }
  }
  return {
    paths,
    disabled: native(() => regularSource(paths.disabled)),
    disable: native(writeDisabled),
    status: native(() => {
      let inUse = false
      try {
        withLock(paths, release => release())
      } catch (cause) {
        if (cause instanceof BrowserProfileError && cause.reason === 'in-use') inUse = true
        else throw cause
      }
      return {
        chrome: findChrome(options.chromeExecutables),
        source,
        profileDirectory: existsSync(join(source, 'Local State'))
          ? activeProfileDirectory(source)
          : 'Default',
        enabled: !regularSource(paths.disabled),
        copy: readCopyState(),
        inUse,
      }
    }),
    acquire: (now, acquireOptions) =>
      Effect.uninterruptibleMask(restore =>
        Effect.gen(function* () {
          const lockAttempt = yield* Effect.exit(
            native(() => {
              privateBrowserDirectory(paths.root)
              try {
                return acquireExclusiveLock(paths.lock, lockConflict)
              } catch (cause) {
                throw fail('in-use', errorText(cause))
              }
            })
          )
          let targetPaths: BrowserProfilePaths = paths
          let release: () => void
          if (lockAttempt._tag === 'Success') {
            release = lockAttempt.value
          } else {
            const error = lockAttempt.cause.reasons[0]
            const isInUse =
              error?._tag === 'Fail' &&
              error.error instanceof BrowserProfileError &&
              error.error.reason === 'in-use'
            if (!isInUse || acquireOptions?.allowEphemeral !== true)
              return yield* Effect.failCause(lockAttempt.cause)
            const ephemeralRoot = join(paths.root, `${EPHEMERAL_PREFIX}${randomUUID()}`)
            const ephemeralLock = join(ephemeralRoot, 'profile.lock')
            const unlockEphemeral = yield* native(() => {
              privateBrowserDirectory(ephemeralRoot)
              return acquireExclusiveLock(ephemeralLock, lockConflict)
            })
            targetPaths = {
              root: ephemeralRoot,
              userDataDir: join(ephemeralRoot, 'user-data'),
              lock: ephemeralLock,
              disabled: paths.disabled,
              state: join(ephemeralRoot, 'copy-state.json'),
            }
            let cleaned = false
            release = () => {
              if (cleaned) return
              cleaned = true
              try {
                removeDirectoryBelow(paths.root, ephemeralRoot)
              } finally {
                unlockEphemeral()
              }
            }
          }
          return yield* restore(
            refreshProfileCopyAsync({
              paths: targetPaths,
              source,
              chromeExecutables: options.chromeExecutables,
              now,
            })
          ).pipe(
            Effect.map(refreshed => ({ ...refreshed, release })),
            Effect.onInterrupt(() => Effect.sync(release)),
            Effect.tapError(() => Effect.sync(release))
          )
        })
      ),
    revoke: Effect.fnUntraced(function* (settleWithin: Duration.Duration) {
      yield* native(writeDisabled)
      const keptLive: RevocationOutcome = { kind: 'kept-live', path: paths.userDataDir }
      const removeLockedCopy: Effect.Effect<RevocationOutcome, BrowserProfileError> = native(() =>
        withLock(paths, release => {
          try {
            return removeCopy()
          } finally {
            release()
          }
        })
      ).pipe(
        Effect.catchIf(
          error => error.reason === 'in-use',
          () => Effect.succeed(keptLive)
        )
      )
      return yield* Effect.repeat(removeLockedCopy, {
        schedule: Schedule.spaced(LOCK_RETRY_INTERVAL).pipe(
          Schedule.upTo({ duration: settleWithin })
        ),
        until: outcome => outcome.kind !== 'kept-live',
      })
    }),
    enable: native(() => {
      rmSync(paths.disabled, { force: true })
    }),
  }
}
