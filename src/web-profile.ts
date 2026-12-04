import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type * as WorkerThreads from 'node:worker_threads'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { runtimeEntryUrl } from './installation-root.ts'
import { errorText } from './error-text.ts'
import { native as nativeAddon } from './native.ts'
import { acquireExclusiveLock } from './runtime-coordination.ts'
import type { GateRelease } from './workspace-gates.ts'

export class BrowserProfileError extends Schema.TaggedError<
  BrowserProfileError,
  { readonly brand: unique symbol }
>()('BrowserProfileError', {
  reason: Schema.Literals(['chrome-missing', 'disabled', 'source', 'copy', 'in-use', 'storage']),
  message: Schema.String,
}) {}

const fail = (reason: BrowserProfileError['reason'], message: string) =>
  new BrowserProfileError({ reason, message })

export interface BrowserProfilePaths {
  readonly root: string
  readonly userDataDir: string
  readonly lock: string
  readonly gate: string
  readonly locator: string
  readonly disabled: string
  readonly state: string
}

export const browserProfilePaths = (dataHome: string): BrowserProfilePaths => {
  const root = join(dataHome, 'browser')
  return {
    root,
    userDataDir: join(root, 'user-data'),
    lock: join(root, 'profile.lock'),
    gate: join(root, 'owner.lock'),
    locator: join(root, 'owner.json'),
    disabled: join(root, 'disabled'),
    state: join(root, 'copy-state.json'),
  }
}

export const CHROME_EXECUTABLES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
]

const chromeUserData = (): string => join(homedir(), 'Library/Application Support/Google/Chrome')

export const findChrome = (
  candidates: readonly string[] = CHROME_EXECUTABLES
): string | undefined =>
  candidates.find(candidate => {
    try {
      return statSync(candidate).isFile()
    } catch {
      return false
    }
  })

const LocalState = Schema.Struct({
  profile: Schema.optional(
    Schema.Struct({
      last_used: Schema.optional(Schema.String),
    })
  ),
})
const decodeLocalState = Schema.decodeUnknownOption(Schema.fromJsonString(LocalState))

const activeProfileDirectory = (userData: string): string => {
  const localState = join(userData, 'Local State')
  if (!existsSync(localState)) return 'Default'
  const decoded = decodeLocalState(readFileSync(localState, 'utf8'))
  const lastUsed = Option.isSome(decoded) ? decoded.value.profile?.last_used : undefined
  return lastUsed === undefined ||
    lastUsed === '' ||
    lastUsed === '.' ||
    lastUsed.includes('/') ||
    lastUsed.includes('..') ||
    lastUsed.includes('\0')
    ? 'Default'
    : lastUsed
}

const FileStamp = Schema.Struct({
  ino: Schema.String,
  size: Schema.Finite,
  mtimeNs: Schema.String,
})
type FileStamp = typeof FileStamp.Type

const CookiesStamp = Schema.Struct({
  main: FileStamp,
  wal: Schema.optional(FileStamp),
  journal: Schema.optional(FileStamp),
})
type CookiesStamp = typeof CookiesStamp.Type

const DestinationCookiesStamp = Schema.Struct({
  root: FileStamp,
  network: FileStamp,
})
type DestinationCookiesStamp = typeof DestinationCookiesStamp.Type

const CopyState = Schema.Struct({
  complete: Schema.Boolean,
  source: Schema.String,
  profileDirectory: Schema.String,
  refreshedAt: Schema.Finite,
})
type CopyState = typeof CopyState.Type

const StoredCopyState = Schema.Struct({
  complete: Schema.Boolean,
  source: Schema.String,
  profileDirectory: Schema.String,
  refreshedAt: Schema.Finite,
  cookiesStamp: Schema.optional(CookiesStamp),
  destinationCookiesStamp: Schema.optional(DestinationCookiesStamp),
})
type StoredCopyState = typeof StoredCopyState.Type
const decodeStoredCopyState = Schema.decodeUnknownOption(Schema.fromJsonString(StoredCopyState))
const encodeStoredCopyState = Schema.encodeSync(Schema.fromJsonString(StoredCopyState))

const AUTHENTICATION_DATABASES = ['Network/Cookies', 'Cookies'] as const
export const COPIED_PROFILE_FILES = [
  'Preferences',
  'Secure Preferences',
  'Network/TransportSecurity',
] as const
export const COPIED_PROFILE_DIRECTORIES = ['Local Storage', 'IndexedDB'] as const
const LEVELDB_LOCK = 'LOCK'

export const privateBrowserDirectory = (path: string): void => {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const info = fstatSync(fd)
    if ((info.mode & 0o7777) !== 0o700) fchmodSync(fd, 0o700)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}
const privateDirectory = privateBrowserDirectory

const regularSource = (path: string): boolean => {
  try {
    const info = lstatSync(path)
    return info.isFile() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

const fileStamp = (path: string): FileStamp | undefined => {
  try {
    const info = lstatSync(path, { bigint: true })
    if (!info.isFile() || info.isSymbolicLink()) return undefined
    return {
      ino: String(info.ino),
      size: Number(info.size),
      mtimeNs: String(info.mtimeNs),
    }
  } catch (cause) {
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT')
      return undefined
    throw cause
  }
}

const stampsMatch = (left: FileStamp | undefined, right: FileStamp | undefined): boolean => {
  if (left === undefined || right === undefined) return left === right
  return left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs
}

const cookiesStampsMatch = (
  left: CookiesStamp | undefined,
  right: CookiesStamp | undefined
): boolean => {
  if (left === undefined || right === undefined) return false
  return (
    stampsMatch(left.main, right.main) &&
    stampsMatch(left.wal, right.wal) &&
    stampsMatch(left.journal, right.journal)
  )
}

const destinationCookiesStampsMatch = (
  left: DestinationCookiesStamp | undefined,
  right: DestinationCookiesStamp | undefined
): boolean => {
  if (left === undefined || right === undefined) return false
  return stampsMatch(left.root, right.root) && stampsMatch(left.network, right.network)
}

const readCookiesStamp = (cookieDatabase: string): CookiesStamp | undefined => {
  const main = fileStamp(cookieDatabase)
  if (main === undefined) return undefined
  const wal = fileStamp(`${cookieDatabase}-wal`)
  const journal = fileStamp(`${cookieDatabase}-journal`)
  return {
    main,
    ...(wal === undefined ? {} : { wal }),
    ...(journal === undefined ? {} : { journal }),
  }
}

const readDestinationCookiesStamp = (
  snapshot: string,
  networkSnapshot: string
): DestinationCookiesStamp | undefined => {
  const root = fileStamp(snapshot)
  const network = fileStamp(networkSnapshot)
  if (root === undefined || network === undefined) return undefined
  return { root, network }
}

const databaseDestinationIntact = (destination: string): boolean => {
  try {
    const info = lstatSync(destination)
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o600) return false
  } catch {
    return false
  }
  for (const sidecar of ['-journal', '-wal', '-shm'])
    if (existsSync(`${destination}${sidecar}`)) return false
  return true
}

const verifyDatabaseReadable = (source: string): void => {
  const db = new DatabaseSync(source, { readOnly: true, timeout: 2000 })
  try {
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()
  } finally {
    db.close()
  }
}

const removeDatabase = (destination: string): void => {
  for (const sidecar of ['', '-journal', '-wal', '-shm'])
    rmSync(`${destination}${sidecar}`, { force: true })
}

const snapshotDatabase = (source: string, destination: string): void => {
  removeDatabase(destination)
  const db = new DatabaseSync(source, { readOnly: true, timeout: 2000 })
  try {
    db.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`)
  } finally {
    db.close()
  }
  chmodSync(destination, 0o600)
}

const duplicateSnapshot = (snapshot: string, destination: string): void => {
  removeDatabase(destination)
  copyFileSync(snapshot, destination, constants.COPYFILE_FICLONE)
  chmodSync(destination, 0o600)
}

const syncFileCoW = (source: string, destination: string, allowReuse: boolean): void => {
  nativeAddon().syncFileCoW(source, destination, allowReuse)
}

const copyDirectorySnapshot = (source: string, destination: string, allowReuse: boolean): void => {
  nativeAddon().syncDirectoryCoW(source, destination, allowReuse, [LEVELDB_LOCK])
}

export interface ProfileCopy {
  readonly userDataDir: string
  readonly profileDirectory: string
  readonly source: string
  readonly refreshedAt: number
}

export interface AcquiredProfile {
  readonly copy: ProfileCopy
  readonly chrome: string
  readonly release: () => void
}

export interface BrowserProfileOwner {
  readonly paths: BrowserProfilePaths
  readonly status: Effect.Effect<BrowserProfileStatus, BrowserProfileError>
  readonly disabled: Effect.Effect<boolean, BrowserProfileError>
  readonly acquire: (now: number) => Effect.Effect<AcquiredProfile, BrowserProfileError>
  readonly disable: Effect.Effect<void, BrowserProfileError>
  readonly removeHeldCopy: Effect.Effect<RevocationOutcome, BrowserProfileError>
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

export const RevocationOutcomeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('removed'), path: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('already-absent') }),
  Schema.Struct({ kind: Schema.Literal('kept-live'), path: Schema.String }),
])
export type RevocationOutcome = typeof RevocationOutcomeSchema.Type

export interface BrowserProfileOptions {
  readonly dataHome: string
  readonly chromeExecutables?: readonly string[]
  readonly sourceUserData?: string
}

const lockConflict = 'Dev still has the Chrome profile copy locked.'
const LOCK_RETRY_INTERVAL = Duration.millis(250)

const withLock = <A>(paths: BrowserProfilePaths, run: (release: GateRelease) => A): A => {
  privateDirectory(paths.root)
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
    catch: cause =>
      cause instanceof BrowserProfileError
        ? cause
        : fail('storage', `Chrome profile copy failed: ${errorText(cause)}`),
  })

export const CHROME_READS_DISABLED =
  'Chrome reads are disabled. Run `dev browser enable` to allow them.'

export interface RefreshInput {
  readonly paths: BrowserProfilePaths
  readonly source: string
  readonly chromeExecutables: readonly string[] | undefined
  readonly now: number
}

export interface RefreshOutput {
  readonly copy: ProfileCopy
  readonly chrome: string
}

const readStoredCopyState = (statePath: string): StoredCopyState | undefined => {
  if (!regularSource(statePath)) return undefined
  return Option.getOrUndefined(decodeStoredCopyState(readFileSync(statePath, 'utf8')))
}

const writeStoredCopyState = (statePath: string, state: StoredCopyState): void => {
  const temporary = `${statePath}.${randomUUID()}.tmp`
  let fd: number | undefined
  let renamed = false
  try {
    fd = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600
    )
    writeFileSync(fd, `${encodeStoredCopyState(state)}\n`, 'utf8')
    closeSync(fd)
    fd = undefined
    renameSync(temporary, statePath)
    renamed = true
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
    if (!renamed) {
      try {
        rmSync(temporary, { force: true })
      } catch {}
    }
  }
}

export const refreshProfileCopySync = (input: RefreshInput): RefreshOutput => {
  const { paths, source, chromeExecutables, now } = input
  const chrome = findChrome(chromeExecutables)
  if (chrome === undefined)
    throw fail(
      'chrome-missing',
      'Google Chrome is not installed in /Applications or ~/Applications.'
    )
  if (regularSource(paths.disabled)) throw fail('disabled', CHROME_READS_DISABLED)
  if (!existsSync(join(source, 'Local State')))
    throw fail('source', `No Chrome profile found at ${source}. Sign in to Chrome first.`)
  const profileDirectory = activeProfileDirectory(source)
  const sourceProfile = join(source, profileDirectory)
  if (!existsSync(sourceProfile))
    throw fail('source', `Chrome's active profile directory is missing: ${sourceProfile}`)
  const cookieDatabase = AUTHENTICATION_DATABASES.map(name => join(sourceProfile, name)).find(
    regularSource
  )
  if (cookieDatabase === undefined)
    throw fail('source', `Chrome's active profile has no cookie database: ${sourceProfile}`)
  const previous = readStoredCopyState(paths.state)
  const currentStamp = readCookiesStamp(cookieDatabase)
  const allowReuse =
    previous !== undefined &&
    previous.complete &&
    previous.source === source &&
    previous.profileDirectory === profileDirectory
  writeStoredCopyState(paths.state, {
    complete: false,
    source,
    profileDirectory,
    refreshedAt: now,
  })
  privateDirectory(paths.userDataDir)
  const destinationProfile = join(paths.userDataDir, profileDirectory)
  privateDirectory(destinationProfile)
  for (const stale of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'DevToolsActivePort'])
    rmSync(join(paths.userDataDir, stale), { force: true })
  syncFileCoW(join(source, 'Local State'), join(paths.userDataDir, 'Local State'), allowReuse)
  const snapshot = join(destinationProfile, 'Cookies')
  const networkSnapshot = join(destinationProfile, 'Network', 'Cookies')
  try {
    privateDirectory(join(destinationProfile, 'Network'))
    const currentDestinationStamp = readDestinationCookiesStamp(snapshot, networkSnapshot)
    const canReuseCookies =
      allowReuse &&
      cookiesStampsMatch(previous.cookiesStamp, currentStamp) &&
      destinationCookiesStampsMatch(previous.destinationCookiesStamp, currentDestinationStamp) &&
      databaseDestinationIntact(snapshot) &&
      databaseDestinationIntact(networkSnapshot)
    if (canReuseCookies) verifyDatabaseReadable(cookieDatabase)
    else {
      snapshotDatabase(cookieDatabase, snapshot)
      duplicateSnapshot(snapshot, networkSnapshot)
    }
  } catch (cause) {
    throw fail(
      'copy',
      `Couldn't copy Chrome's cookie database. Close Chrome or retry shortly: ${errorText(cause)}`
    )
  }
  const destinationCookiesStamp = readDestinationCookiesStamp(snapshot, networkSnapshot)
  for (const name of COPIED_PROFILE_FILES) {
    const from = join(sourceProfile, name)
    const to = join(destinationProfile, name)
    if (!regularSource(from)) {
      rmSync(to, { force: true })
      continue
    }
    privateDirectory(dirname(to))
    syncFileCoW(from, to, allowReuse)
  }
  for (const name of COPIED_PROFILE_DIRECTORIES)
    copyDirectorySnapshot(join(sourceProfile, name), join(destinationProfile, name), allowReuse)
  writeStoredCopyState(paths.state, {
    complete: true,
    source,
    profileDirectory,
    refreshedAt: now,
    ...(currentStamp === undefined ? {} : { cookiesStamp: currentStamp }),
    ...(destinationCookiesStamp === undefined ? {} : { destinationCookiesStamp }),
  })
  return {
    chrome,
    copy: { userDataDir: paths.userDataDir, profileDirectory, source, refreshedAt: now },
  }
}

interface RefreshWorkerReply {
  readonly ok: boolean
  readonly result?: RefreshOutput
  readonly reason?: BrowserProfileError['reason']
  readonly message?: string
}

const refreshProfileCopyAsync = (
  input: RefreshInput
): Effect.Effect<RefreshOutput, BrowserProfileError> =>
  Effect.callback<RefreshOutput, BrowserProfileError>(resume => {
    const threads: typeof WorkerThreads = process.getBuiltinModule('node:worker_threads')
    let worker: WorkerThreads.Worker
    try {
      worker = new threads.Worker(runtimeEntryUrl('web-profile-worker'), {
        workerData: input,
      })
    } catch (cause) {
      resume(Effect.fail(fail('storage', `Chrome profile copy failed: ${errorText(cause)}`)))
      return
    }
    let settled = false
    const finish = (effect: Effect.Effect<RefreshOutput, BrowserProfileError>) => {
      if (settled) return
      settled = true
      resume(effect)
    }
    worker.once('message', (reply: RefreshWorkerReply) => {
      if (reply.ok && reply.result !== undefined) finish(Effect.succeed(reply.result))
      else
        finish(
          Effect.fail(
            fail(reply.reason ?? 'storage', reply.message ?? 'Chrome profile copy failed')
          )
        )
    })
    worker.once('error', cause => {
      finish(Effect.fail(fail('storage', `Chrome profile copy failed: ${errorText(cause)}`)))
    })
    worker.once('exit', code => {
      if (!settled)
        finish(
          Effect.fail(fail('storage', `Chrome profile copy helper exited unexpectedly (${code})`))
        )
    })
    return Effect.ignore(Effect.promise(() => worker.terminate()))
  })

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
    const info = lstatSync(paths.userDataDir, { throwIfNoEntry: false })
    let removed = false
    if (info !== undefined) {
      if (info.isSymbolicLink()) {
        rmSync(paths.userDataDir, { force: true })
        removed = true
      } else {
        const root = realpathSync.native(paths.root)
        const real = realpathSync.native(paths.userDataDir)
        if (real !== root && real.startsWith(`${root}/`)) {
          nativeAddon().removePathRecursive(real)
          removed = true
        }
      }
    }
    rmSync(paths.state, { force: true })
    return removed ? { kind: 'removed', path: paths.userDataDir } : { kind: 'already-absent' }
  }
  const writeDisabled = (): void => {
    privateDirectory(paths.root)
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
    removeHeldCopy: native(removeCopy),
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
    acquire: now =>
      Effect.uninterruptibleMask(restore =>
        Effect.gen(function* () {
          const release = yield* native(() => {
            privateDirectory(paths.root)
            try {
              return acquireExclusiveLock(paths.lock, lockConflict)
            } catch (cause) {
              throw fail('in-use', errorText(cause))
            }
          })
          return yield* restore(
            refreshProfileCopyAsync({
              paths,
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
