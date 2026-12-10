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
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type * as Sqlite from 'node:sqlite'
import { errorText } from '../core/error-text.ts'
import { native as nativeAddon } from '../core/native.ts'

export type BrowserProfileErrorReason =
  | 'chrome-missing'
  | 'disabled'
  | 'source'
  | 'copy'
  | 'in-use'
  | 'storage'

export class ProfileSyncError extends Error {
  readonly reason: BrowserProfileErrorReason
  constructor(reason: BrowserProfileErrorReason, message: string) {
    super(message)
    this.name = 'ProfileSyncError'
    this.reason = reason
  }
}

const fail = (reason: BrowserProfileErrorReason, message: string): ProfileSyncError =>
  new ProfileSyncError(reason, message)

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

export const chromeUserData = (): string =>
  join(homedir(), 'Library/Application Support/Google/Chrome')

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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const parseJsonObject = (text: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

const parseActiveProfile = (text: string): string => {
  const decoded = parseJsonObject(text)
  const profile = decoded !== undefined && isRecord(decoded.profile) ? decoded.profile : undefined
  const lastUsed =
    profile !== undefined && typeof profile.last_used === 'string' ? profile.last_used : undefined
  return lastUsed === undefined ||
    lastUsed === '' ||
    lastUsed === '.' ||
    lastUsed.includes('/') ||
    lastUsed.includes('..') ||
    lastUsed.includes('\0')
    ? 'Default'
    : lastUsed
}

const readLocalStateText = (userData: string): string | undefined => {
  try {
    return readFileSync(join(userData, 'Local State'), 'utf8')
  } catch (cause) {
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT')
      return undefined
    throw cause
  }
}

export const activeProfileDirectory = (userData: string): string => {
  const text = readLocalStateText(userData)
  return text === undefined ? 'Default' : parseActiveProfile(text)
}

export interface FileStamp {
  readonly ino: string
  readonly size: number
  readonly mtimeNs: string
}

export interface CookiesStamp {
  readonly main: FileStamp
  readonly wal?: FileStamp
  readonly journal?: FileStamp
}

export interface DestinationCookiesStamp {
  readonly root: FileStamp
  readonly network: FileStamp
}

export interface CopyState {
  readonly complete: boolean
  readonly source: string
  readonly profileDirectory: string
  readonly refreshedAt: number
}

export interface StoredCopyState extends CopyState {
  readonly cookiesStamp?: CookiesStamp
  readonly destinationCookiesStamp?: DestinationCookiesStamp
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const parseFileStamp = (value: unknown): FileStamp | undefined => {
  if (!isRecord(value)) return undefined
  if (
    typeof value.ino !== 'string' ||
    !isFiniteNumber(value.size) ||
    typeof value.mtimeNs !== 'string'
  )
    return undefined
  return { ino: value.ino, size: value.size, mtimeNs: value.mtimeNs }
}

const parseCookiesStamp = (value: unknown): CookiesStamp | undefined => {
  if (!isRecord(value)) return undefined
  const main = parseFileStamp(value.main)
  if (main === undefined) return undefined
  let wal: FileStamp | undefined
  if (value.wal !== undefined) {
    wal = parseFileStamp(value.wal)
    if (wal === undefined) return undefined
  }
  let journal: FileStamp | undefined
  if (value.journal !== undefined) {
    journal = parseFileStamp(value.journal)
    if (journal === undefined) return undefined
  }
  return {
    main,
    ...(wal === undefined ? {} : { wal }),
    ...(journal === undefined ? {} : { journal }),
  }
}

const parseDestinationCookiesStamp = (value: unknown): DestinationCookiesStamp | undefined => {
  if (!isRecord(value)) return undefined
  const root = parseFileStamp(value.root)
  const network = parseFileStamp(value.network)
  if (root === undefined || network === undefined) return undefined
  return { root, network }
}

const decodeStoredCopyState = (text: string): StoredCopyState | undefined => {
  const parsed = parseJsonObject(text)
  if (parsed === undefined) return undefined
  if (
    typeof parsed.complete !== 'boolean' ||
    typeof parsed.source !== 'string' ||
    typeof parsed.profileDirectory !== 'string' ||
    !isFiniteNumber(parsed.refreshedAt)
  )
    return undefined
  let cookiesStamp: CookiesStamp | undefined
  if (parsed.cookiesStamp !== undefined) {
    cookiesStamp = parseCookiesStamp(parsed.cookiesStamp)
    if (cookiesStamp === undefined) return undefined
  }
  let destinationCookiesStamp: DestinationCookiesStamp | undefined
  if (parsed.destinationCookiesStamp !== undefined) {
    destinationCookiesStamp = parseDestinationCookiesStamp(parsed.destinationCookiesStamp)
    if (destinationCookiesStamp === undefined) return undefined
  }
  return {
    complete: parsed.complete,
    source: parsed.source,
    profileDirectory: parsed.profileDirectory,
    refreshedAt: parsed.refreshedAt,
    ...(cookiesStamp === undefined ? {} : { cookiesStamp }),
    ...(destinationCookiesStamp === undefined ? {} : { destinationCookiesStamp }),
  }
}

const AUTHENTICATION_DATABASES = ['Network/Cookies', 'Cookies'] as const
export const COPIED_PROFILE_FILES = [
  'Preferences',
  'Secure Preferences',
  'Network/TransportSecurity',
] as const
export const COPIED_PROFILE_DIRECTORIES = ['Local Storage', 'IndexedDB'] as const
const LEVELDB_LOCK = 'LOCK'

export const CHROME_READS_DISABLED =
  'Chrome reads are disabled. Run `dev browser enable` to allow them.'

export const privateBrowserDirectory = (path: string): void => {
  let fd: number | undefined
  try {
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    } catch (cause) {
      if (
        typeof cause !== 'object' ||
        cause === null ||
        !('code' in cause) ||
        cause.code !== 'ENOENT'
      )
        throw cause
      mkdirSync(path, { recursive: true, mode: 0o700 })
      fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    }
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

export const regularSource = (path: string): boolean => {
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

const inspectDestinationDatabase = (
  destination: string
): { readonly stamp: FileStamp; readonly intact: boolean } | undefined => {
  let info: ReturnType<typeof lstatSync>
  try {
    info = lstatSync(destination, { bigint: true })
  } catch (cause) {
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT')
      return undefined
    throw cause
  }
  if (!info.isFile() || info.isSymbolicLink()) return undefined
  const stamp: FileStamp = {
    ino: String(info.ino),
    size: Number(info.size),
    mtimeNs: String(info.mtimeNs),
  }
  let intact = (Number(info.mode) & 0o777) === 0o600
  if (intact) {
    for (const sidecar of ['-journal', '-wal', '-shm'])
      if (existsSync(`${destination}${sidecar}`)) {
        intact = false
        break
      }
  }
  return { stamp, intact }
}

const sqliteModule = (): typeof Sqlite => process.getBuiltinModule('node:sqlite')

const verifyDatabaseReadable = (source: string): void => {
  const { DatabaseSync } = sqliteModule()
  const db = new DatabaseSync(source, { readOnly: true, timeout: 2000 })
  try {
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()
  } finally {
    db.close()
  }
}

const unlinkIfExists = (path: string): void => {
  try {
    unlinkSync(path)
  } catch (cause) {
    const code =
      typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
    if (code === 'ENOENT') return
    if (code === 'EISDIR' || code === 'EPERM') {
      rmSync(path, { recursive: true, force: true })
      return
    }
    throw cause
  }
}

const removeDatabase = (destination: string): void => {
  for (const sidecar of ['', '-journal', '-wal', '-shm']) unlinkIfExists(`${destination}${sidecar}`)
}

const snapshotDatabase = (source: string, destination: string): void => {
  removeDatabase(destination)
  const { DatabaseSync } = sqliteModule()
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

export const readStoredCopyState = (statePath: string): StoredCopyState | undefined => {
  let fd: number | undefined
  try {
    fd = openSync(statePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile()) return undefined
    return decodeStoredCopyState(readFileSync(fd, 'utf8'))
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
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
    writeFileSync(fd, `${JSON.stringify(state)}\n`, 'utf8')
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
  const localStateText = readLocalStateText(source)
  if (localStateText === undefined)
    throw fail('source', `No Chrome profile found at ${source}. Sign in to Chrome first.`)
  const profileDirectory = parseActiveProfile(localStateText)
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
  privateBrowserDirectory(paths.userDataDir)
  const destinationProfile = join(paths.userDataDir, profileDirectory)
  privateBrowserDirectory(destinationProfile)
  for (const stale of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'DevToolsActivePort'])
    unlinkIfExists(join(paths.userDataDir, stale))
  syncFileCoW(join(source, 'Local State'), join(paths.userDataDir, 'Local State'), allowReuse)
  const snapshot = join(destinationProfile, 'Cookies')
  const networkDirectory = join(destinationProfile, 'Network')
  const networkSnapshot = join(networkDirectory, 'Cookies')
  let destinationCookiesStamp: DestinationCookiesStamp | undefined
  try {
    privateBrowserDirectory(networkDirectory)
    const rootDestination = inspectDestinationDatabase(snapshot)
    const networkDestination = inspectDestinationDatabase(networkSnapshot)
    const currentDestinationStamp =
      rootDestination !== undefined && networkDestination !== undefined
        ? { root: rootDestination.stamp, network: networkDestination.stamp }
        : undefined
    const canReuseCookies =
      allowReuse &&
      cookiesStampsMatch(previous.cookiesStamp, currentStamp) &&
      destinationCookiesStampsMatch(previous.destinationCookiesStamp, currentDestinationStamp) &&
      rootDestination?.intact === true &&
      networkDestination?.intact === true
    if (canReuseCookies) {
      verifyDatabaseReadable(cookieDatabase)
      destinationCookiesStamp = currentDestinationStamp
    } else {
      snapshotDatabase(cookieDatabase, snapshot)
      duplicateSnapshot(snapshot, networkSnapshot)
      destinationCookiesStamp = readDestinationCookiesStamp(snapshot, networkSnapshot)
    }
  } catch (cause) {
    throw fail(
      'copy',
      `Couldn't copy Chrome's cookie database. Close Chrome or retry shortly: ${errorText(cause)}`
    )
  }
  const verifiedDirs = new Set<string>([paths.userDataDir, destinationProfile, networkDirectory])
  for (const name of COPIED_PROFILE_FILES) {
    const from = join(sourceProfile, name)
    const to = join(destinationProfile, name)
    if (!regularSource(from)) {
      rmSync(to, { force: true })
      continue
    }
    const targetDir = dirname(to)
    if (!verifiedDirs.has(targetDir)) {
      privateBrowserDirectory(targetDir)
      verifiedDirs.add(targetDir)
    }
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
