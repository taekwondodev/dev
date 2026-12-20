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
  realpathSync,
  renameSync,
} from 'node:fs'
import { join } from 'node:path'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { errorText, hasErrorCode } from './error-text.ts'
import { INSTALLATION_ROOT } from './installation-root.ts'
import { native as nativeAddon, type FlockAcquireResult } from './native.ts'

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

export const RETIRED_CONVERSATION_LOCKS = /^conversations\.[0-9a-f-]{36}\.retired$/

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
    if (!info.isDirectory()) throw new Error(`Invalid lock directory: ${path}`)
    if ((info.mode & 0o7777) !== 0o700) fchmodSync(fd, 0o700)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

export const flockAcquireAsync = async (
  path: string,
  shared: boolean,
  waitMs: number,
  create: boolean
): Promise<FlockAcquireResult> => {
  const addon = nativeAddon()
  const first = addon.flockAcquire(path, shared, 0, create)
  if (first.ok || first.kind !== 'busy' || waitMs <= 0) return first
  const deadline = performance.now() + waitMs
  let backoffMs = 1
  for (;;) {
    const remaining = deadline - performance.now()
    if (remaining <= 0) return first
    const step = Math.min(remaining, backoffMs)
    await new Promise<void>(resolve => {
      setTimeout(resolve, step)
    })
    backoffMs = Math.min(8, backoffMs * 2)
    const next = addon.flockAcquire(path, shared, 0, create)
    if (next.ok || next.kind !== 'busy') return next
  }
}

export const lockFile = (
  path: string,
  shared: boolean,
  conflict: string,
  create = true,
  waitMs = 0
): GateRelease => {
  const addon = nativeAddon()
  const acquired = addon.flockAcquire(path, shared, waitMs, create)
  if (!acquired.ok) {
    if (acquired.kind === 'busy') throw new CoordinationError({ message: conflict })
    if (acquired.kind === 'missing') throw new Error(`Lock file does not exist: ${path}`)
    throw new Error(`Invalid lock file: ${path}`)
  }
  const { fd } = acquired
  let closed = false
  return () => {
    if (closed) return
    try {
      addon.flockRelease(fd)
    } finally {
      closed = true
    }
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
