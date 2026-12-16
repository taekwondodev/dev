import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { errorText, hasErrorCode } from './error-text.ts'
import { INSTALLATION_ROOT } from './installation-root.ts'
import { native as nativeAddon } from './native.ts'

export type GateRelease = () => void

export class CoordinationError extends Schema.TaggedError<
  CoordinationError,
  { readonly brand: unique symbol }
>()('CoordinationError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const toCoordinationError = (cause: unknown): CoordinationError =>
  cause instanceof CoordinationError
    ? cause
    : new CoordinationError({
        message: errorText(cause),
        cause,
      })

const LOCK_MARKER = 'dev-lock\n'
const MAX_VALIDATED_COORDINATION_LOCKS = 512
const validatedCoordinationLocks = new Set<string>()
export const RETIRED_CONVERSATION_LOCKS = /^conversations\.[0-9a-f-]{36}\.retired$/

const lstatIfExists = (path: string) => {
  try {
    return lstatSync(path)
  } catch (cause) {
    if (hasErrorCode(cause, 'ENOENT')) return undefined
    throw cause
  }
}

export const privateLockDirectory = (path: string): void => {
  let fd: number | undefined
  try {
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    } catch (cause) {
      if (!hasErrorCode(cause, 'ENOENT')) throw cause
      mkdirSync(path, { recursive: true, mode: 0o700 })
      fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    }
    const info = fstatSync(fd)
    const uid = process.geteuid?.() ?? -1
    if (!info.isDirectory() || info.uid !== uid) throw new Error(`Invalid lock directory: ${path}`)
    if ((info.mode & 0o7777) !== 0o700) fchmodSync(fd, 0o700)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

const publishLockFile = (path: string): void => {
  if (lstatIfExists(path) !== undefined) return
  const candidate = `${path}.${randomUUID()}.tmp`
  let fd: number | undefined
  let renamed = false
  try {
    fd = openSync(
      candidate,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600
    )
    writeFileSync(fd, LOCK_MARKER, 'utf8')
    closeSync(fd)
    fd = undefined
    renamed = nativeAddon().renameExclusive(candidate, path)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
    if (!renamed) {
      try {
        rmSync(candidate, { force: true })
      } catch {}
    }
  }
}

const readLockMarker = (fd: number): string => {
  const buffer = Buffer.allocUnsafe(32)
  const bytes = readSync(fd, buffer, 0, buffer.length, 0)
  return buffer.toString('utf8', 0, bytes)
}

export const lockFile = (
  path: string,
  shared: boolean,
  conflict: string,
  create = true,
  waitMs = 0
): GateRelease => {
  const addon = nativeAddon()
  let acquired = addon.flockAcquire(path, shared, waitMs, false)
  if (!acquired.ok && acquired.kind === 'missing' && create) {
    publishLockFile(path)
    acquired = addon.flockAcquire(path, shared, waitMs, false)
  }
  if (!acquired.ok) {
    if (acquired.kind === 'busy') throw new CoordinationError({ message: conflict })
    if (acquired.kind === 'missing') throw new Error(`Lock file does not exist: ${path}`)
    throw new Error(`Invalid lock file: ${path}`)
  }
  const { fd } = acquired
  try {
    const uid = process.geteuid?.() ?? -1
    if (acquired.nlink !== 1 || acquired.uid !== uid || (acquired.mode & 0o077) !== 0)
      throw new Error(`Invalid lock file: ${path}`)
    const cacheKey = `${path}\0${acquired.dev}:${acquired.ino}`
    if (!validatedCoordinationLocks.has(cacheKey)) {
      if (readLockMarker(fd) !== LOCK_MARKER) throw new Error(`Unknown lock file format: ${path}`)
      if (validatedCoordinationLocks.size >= MAX_VALIDATED_COORDINATION_LOCKS)
        validatedCoordinationLocks.clear()
      validatedCoordinationLocks.add(cacheKey)
    }
    let closed = false
    return () => {
      if (closed) return
      addon.flockRelease(fd)
      closed = true
    }
  } catch (cause) {
    try {
      addon.flockRelease(fd)
    } catch {}
    throw cause
  }
}

export const acquireExclusiveLock = (path: string, conflict: string, waitMs = 0): GateRelease =>
  lockFile(path, false, conflict, true, waitMs)

export const holdExistingInstallationForRemoval = (checkout: string): GateRelease => {
  let directory = checkout
  for (const part of ['.dev', 'coordination']) {
    directory = join(directory, part)
    try {
      const info = lstatSync(directory)
      if (!info.isDirectory())
        throw new CoordinationError({ message: `Invalid lock directory: ${directory}` })
    } catch (cause) {
      if (Predicate.isObject(cause) && cause.code === 'ENOENT') return () => {}
      throw cause
    }
  }
  return lockFile(
    join(directory, 'installation.lock'),
    false,
    `Target installation is still in use: ${checkout}`,
    false
  )
}

export const prepareCoordination = (installationPath: string = INSTALLATION_ROOT): string => {
  const home = join(installationPath, '.dev')
  privateLockDirectory(home)
  const root = join(realpathSync.native(home), 'coordination')
  privateLockDirectory(root)
  return root
}

export const retireConversationLocks = (root: string): void => {
  let releaseInstallation: GateRelease
  try {
    releaseInstallation = lockFile(
      join(root, 'installation.lock'),
      false,
      'Dev runtimes or maintenance hold the installation'
    )
  } catch (cause) {
    if (cause instanceof CoordinationError) return
    throw cause
  }
  try {
    const current = join(root, 'conversations')
    if (existsSync(current))
      renameSync(current, join(root, `conversations.${randomUUID()}.retired`))
  } finally {
    releaseInstallation()
  }
}
