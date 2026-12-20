import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { errorText } from '../core/error-text.ts'
import { acquireExclusiveLock, type GateRelease } from '../core/lock-file.ts'
import { native as nativeAddon } from '../core/native.ts'
import {
  activeProfileDirectory,
  browserProfilePaths,
  chromeUserData,
  findChrome,
  privateBrowserDirectory,
  ProfileSyncError,
  readStoredCopyState,
  refreshProfileCopySync as refreshProfileCopyRaw,
  type BrowserProfilePaths,
  type CopyState,
  type ProfileCopy,
} from './profile-sync.ts'

export {
  browserProfilePaths,
  CHROME_EXECUTABLES,
  COPIED_PROFILE_DIRECTORIES,
  COPIED_PROFILE_FILES,
  findChrome,
  privateBrowserDirectory,
  type BrowserProfilePaths,
  type CopyState,
  type ProfileCopy,
} from './profile-sync.ts'

export class BrowserProfileError extends Schema.TaggedError<
  BrowserProfileError,
  { readonly brand: unique symbol }
>()('BrowserProfileError', {
  reason: Schema.Literals(['chrome-missing', 'source', 'copy', 'in-use', 'storage']),
  message: Schema.String,
}) {}

const fail = (reason: BrowserProfileError['reason'], message: string) =>
  new BrowserProfileError({ reason, message })

export interface AcquiredProfile {
  readonly copy: ProfileCopy
  readonly chrome: string
  readonly release: () => void
}

export interface AcquireProfileOptions {
  readonly allowEphemeral?: boolean
}

export interface BrowserProfileStatus {
  readonly chrome: string | undefined
  readonly source: string
  readonly profileDirectory: string
  readonly copy: CopyState | undefined
  readonly inUse: boolean
}

export interface BrowserProfileOwner {
  readonly paths: BrowserProfilePaths
  readonly status: Effect.Effect<BrowserProfileStatus, BrowserProfileError>
  readonly acquire: (
    now: number,
    options?: AcquireProfileOptions
  ) => Effect.Effect<AcquiredProfile, BrowserProfileError>
}

export interface BrowserProfileOptions {
  readonly dataHome: string
  readonly chromeExecutables?: readonly string[]
  readonly sourceUserData?: string
}

const lockConflict = 'Dev still has the Chrome profile copy locked.'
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
  return {
    paths,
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
            native(() =>
              refreshProfileCopyRaw({
                paths: targetPaths,
                source,
                chromeExecutables: options.chromeExecutables,
                now,
              })
            )
          ).pipe(
            Effect.map(refreshed => ({ ...refreshed, release })),
            Effect.onInterrupt(() => Effect.sync(release)),
            Effect.tapError(() => Effect.sync(release))
          )
        })
      ),
  }
}
