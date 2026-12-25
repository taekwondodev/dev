import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { errorText } from '../core/error-text.ts'
import { acquireExclusiveLock } from '../core/lock-file.ts'
import { normalizedHost } from './network.ts'

const AuthenticatedHostsRecord = Schema.fromJsonString(
  Schema.Struct({
    hosts: Schema.Array(Schema.String),
  })
)

const decodeHostsRecord = Schema.decodeOption(AuthenticatedHostsRecord)

export const canonicalAuthTarget = (url: URL): string => {
  const host = normalizedHost(url.hostname)
  return host === '' ? '' : `${url.protocol}//${host}`
}

export const urlMatchesApprovedTarget = (url: URL, approvedTarget: string): boolean => {
  const candidate = canonicalAuthTarget(url)
  return candidate !== '' && candidate === approvedTarget
}

export const hostMatchesApproved = (candidateHostname: string, approvedHost: string): boolean => {
  const candidate = normalizedHost(candidateHostname)
  const approved = normalizedHost(approvedHost)
  return candidate !== '' && candidate === approved
}

const privateDirectory = (path: string): void => {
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

const isEnoent = (cause: unknown): boolean =>
  typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT'

const readPersistedTargetsStrict = (filePath: string): readonly string[] => {
  let fd: number | undefined
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile())
      throw new Error(`Authenticated host file is not a regular file: ${filePath}`)
    const parsed = decodeHostsRecord(readFileSync(fd, 'utf8'))
    if (Option.isNone(parsed))
      throw new Error(`Authenticated host file is corrupt or invalid: ${filePath}`)
    return parsed.value.hosts.filter(entry => entry !== '')
  } catch (cause) {
    if (isEnoent(cause)) return []
    throw cause
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

const readPersistedTargetsBestEffort = (filePath: string): readonly string[] => {
  try {
    return readPersistedTargetsStrict(filePath)
  } catch {
    return []
  }
}

const writePersistedTargets = (filePath: string, hosts: readonly string[]): void => {
  const temporary = `${filePath}.${randomUUID()}.tmp`
  let fd: number | undefined
  let renamed = false
  try {
    fd = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600
    )
    writeFileSync(fd, `${JSON.stringify({ hosts })}\n`, 'utf8')
    closeSync(fd)
    fd = undefined
    renameSync(temporary, filePath)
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

export class AuthenticatedHostStoreError extends Schema.TaggedError<
  AuthenticatedHostStoreError,
  { readonly brand: unique symbol }
>()('AuthenticatedHostStoreError', {
  message: Schema.String,
}) {}

export interface AuthenticatedHostStore {
  readonly filePath: string
  readonly approvedTargetFor: (url: URL) => string | undefined
  readonly approveForSession: (url: URL) => string
  readonly approveAlways: (url: URL) => Effect.Effect<string, AuthenticatedHostStoreError>
}

export const makeAuthenticatedHostStore = (dataHome: string): AuthenticatedHostStore => {
  const browserRoot = join(dataHome, 'browser')
  const filePath = join(browserRoot, 'authenticated-hosts.json')
  const lockPath = join(browserRoot, 'authenticated-hosts.lock')
  const sessionTargets = new Set<string>()

  const findApproved = (url: URL): string | undefined => {
    const candidate = canonicalAuthTarget(url)
    if (candidate === '') return undefined
    if (sessionTargets.has(candidate)) return candidate
    for (const target of readPersistedTargetsBestEffort(filePath))
      if (target === candidate) return target
    return undefined
  }

  return {
    filePath,
    approvedTargetFor: findApproved,
    approveForSession: url => {
      const target = canonicalAuthTarget(url)
      sessionTargets.add(target)
      return target
    },
    approveAlways: url =>
      Effect.try({
        try: () => {
          const target = canonicalAuthTarget(url)
          privateDirectory(browserRoot)
          const release = acquireExclusiveLock(
            lockPath,
            'Authenticated host settings are busy',
            2000
          )
          try {
            const merged = new Set([...readPersistedTargetsStrict(filePath), target])
            writePersistedTargets(filePath, [...merged].toSorted())
          } finally {
            release()
          }
          sessionTargets.add(target)
          return target
        },
        catch: cause =>
          new AuthenticatedHostStoreError({
            message: `Could not save authenticated host approval for ${normalizedHost(url.hostname)}: ${errorText(cause)}`,
          }),
      }),
  }
}
