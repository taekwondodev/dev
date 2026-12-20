import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { errorText, hasErrorCode } from '../../core/error-text.ts'
import {
  isAttemptId,
  WorkPersistenceError,
  type AttemptId,
  type LogPage,
  type LogRequest,
} from '../domain.ts'

const errorCode = (cause: unknown): string | undefined =>
  typeof cause === 'object' &&
  cause !== null &&
  'code' in cause &&
  typeof (cause as { readonly code?: unknown }).code === 'string'
    ? (cause as { readonly code: string }).code
    : undefined

export const DEFAULT_LOG_LIMIT = 16_384
const MAX_COMPACT = 6_000
const DIRECTORY_OPEN_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW

export const persistError = (
  code: string,
  message: string,
  cause?: unknown
): WorkPersistenceError => new WorkPersistenceError({ code, message, cause })

export const isRecordUnavailable = (error: WorkPersistenceError): boolean =>
  error.code === 'record-unavailable'

const verifyDirectory = (path: string, create: boolean): void => {
  if (create) {
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (cause) {
      if (!hasErrorCode(cause, 'EEXIST')) {
        throw persistError(errorCode(cause) ?? 'fs-error', 'Could not access saved runs', cause)
      }
    }
  }
  let fd: number | undefined
  try {
    fd = openSync(path, DIRECTORY_OPEN_FLAGS)
  } catch (cause) {
    const code = errorCode(cause)
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      throw persistError('unsafe-path', 'Unsafe path for saved runs', cause)
    }
    throw persistError(code ?? 'fs-error', 'Could not access saved runs', cause)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

export interface WorkStoragePaths {
  readonly dataHome: string
  readonly workDir: string
  readonly attemptsDir: string
  readonly databasePath: string
}

export const ensureWorkStorage = (dataHome: string): WorkStoragePaths => {
  const root = resolve(dataHome)
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
  } catch (cause) {
    if (!hasErrorCode(cause, 'EEXIST')) {
      const code = errorCode(cause)
      if (code === 'ELOOP' || code === 'ENOTDIR') {
        throw persistError('unsafe-path', 'Unsafe path for saved runs', cause)
      }
      throw persistError(code ?? 'fs-error', 'Could not access saved runs', cause)
    }
  }
  verifyDirectory(root, false)
  const workDir = join(root, 'work')
  verifyDirectory(workDir, true)
  const attemptsDir = join(workDir, 'attempts')
  verifyDirectory(attemptsDir, true)
  const databasePath = join(workDir, 'attempts.sqlite')
  try {
    const info = lstatSync(databasePath)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw persistError('unsafe-path', 'Unsafe path for saved runs')
    }
  } catch (cause) {
    if (cause instanceof WorkPersistenceError) throw cause
    if (!hasErrorCode(cause, 'ENOENT')) {
      throw persistError(errorCode(cause) ?? 'fs-error', 'Could not access saved runs', cause)
    }
  }
  return { dataHome: root, workDir, attemptsDir, databasePath }
}

export const attemptDirPath = (attemptsDir: string, id: AttemptId): string => join(attemptsDir, id)

export const streamFilePath = (
  attemptsDir: string,
  id: AttemptId,
  stream: LogRequest['stream']
): string => join(attemptsDir, id, stream === 'result' ? 'result.txt' : `${stream}.log`)

export const ensureAttemptDir = (attemptsDir: string, id: AttemptId): string => {
  const dir = attemptDirPath(attemptsDir, id)
  verifyDirectory(dir, true)
  return dir
}

export const listAttemptDirs = (attemptsDir: string): readonly string[] => {
  try {
    return readdirSync(attemptsDir)
  } catch {
    return []
  }
}

export const removeAttemptDirs = (attemptsDir: string, ids: readonly string[]): void => {
  for (const id of ids) {
    if (!isAttemptId(id)) continue
    try {
      rmSync(join(attemptsDir, id), { recursive: true, force: true })
    } catch {}
  }
}

export const removeOrphanAttemptDirs = (
  attemptsDir: string,
  entriesBeforeMaintain: readonly string[],
  knownIds: ReadonlySet<string>
): void => {
  for (const entry of entriesBeforeMaintain) {
    if (!isAttemptId(entry) || knownIds.has(entry)) continue
    try {
      rmSync(join(attemptsDir, entry), { recursive: true, force: true })
    } catch {}
  }
}

export const saveResultFile = (attemptsDir: string, id: AttemptId, text: string): void => {
  const dir = ensureAttemptDir(attemptsDir, id)
  const target = join(dir, 'result.txt')
  const temporary = join(dir, `.result.${randomUUID()}.tmp`)
  let fd: number | undefined
  let moved = false
  try {
    fd = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600
    )
    const buffer = Buffer.from(text, 'utf8')
    let written = 0
    while (written < buffer.length) {
      written += writeSync(fd, buffer, written, buffer.length - written)
    }
    closeSync(fd)
    fd = undefined
    renameSync(temporary, target)
    moved = true
  } catch (cause) {
    throw persistError(errorCode(cause) ?? 'fs-error', errorText(cause), cause)
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
    if (!moved) {
      try {
        rmSync(temporary, { force: true })
      } catch {}
    }
  }
}

const utf8CharLength = (lead: number): number => {
  if ((lead & 0x80) === 0) return 1
  if ((lead & 0xe0) === 0xc0) return 2
  if ((lead & 0xf0) === 0xe0) return 3
  if ((lead & 0xf8) === 0xf0) return 4
  return 1
}

const trimLeadingContinuation = (buffer: Buffer): number => {
  let start = 0
  while (start < buffer.length && start < 3 && ((buffer[start] ?? 0) & 0xc0) === 0x80) start += 1
  return start
}

const trimTrailingIncomplete = (buffer: Buffer): number => {
  let end = buffer.length
  let back = 0
  while (end > 0 && back < 3 && ((buffer[end - 1] ?? 0) & 0xc0) === 0x80) {
    end -= 1
    back += 1
  }
  if (end === 0) return buffer.length
  const leadIndex = end - 1
  const expected = utf8CharLength(buffer[leadIndex] ?? 0)
  return leadIndex + expected <= buffer.length ? buffer.length : leadIndex
}

export const readLogFile = (path: string, offset?: number, limit = DEFAULT_LOG_LIMIT): LogPage => {
  const safeLimit = Math.max(1, Math.floor(limit))
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile()) {
      return { available: false, path, reason: 'Log path is not a regular file' }
    }
    const { size } = info
    const tailMode = offset === undefined
    const requestedStart = tailMode
      ? Math.max(0, size - safeLimit)
      : Math.max(0, Math.floor(offset))
    if (requestedStart >= size) {
      return {
        available: true,
        path,
        offset: size,
        nextOffset: null,
        size,
        truncated: size > 0 && requestedStart > 0,
        text: '',
      }
    }
    const toRead = Math.min(safeLimit, size - requestedStart)
    const buffer = Buffer.allocUnsafe(toRead)
    let readTotal = 0
    while (readTotal < toRead) {
      const bytes = readSync(fd, buffer, readTotal, toRead - readTotal, requestedStart + readTotal)
      if (bytes === 0) break
      readTotal += bytes
    }
    const raw = buffer.subarray(0, readTotal)
    const startTrim = requestedStart > 0 ? trimLeadingContinuation(raw) : 0
    const afterStart = raw.subarray(startTrim)
    const hasMore = requestedStart + readTotal < size
    const endTrim = hasMore ? trimTrailingIncomplete(afterStart) : afterStart.length
    const fallback = raw.length > 0 && endTrim === 0
    const valid = fallback ? raw : afterStart.subarray(0, endTrim)
    const actualStart = fallback ? requestedStart : requestedStart + startTrim
    const actualEnd = actualStart + valid.length
    const truncated = actualStart > 0 || actualEnd < size
    return {
      available: true,
      path,
      offset: actualStart,
      nextOffset: actualEnd < size ? actualEnd : null,
      size,
      truncated,
      text: valid.toString('utf8'),
    }
  } catch (cause) {
    if (hasErrorCode(cause, 'ENOENT')) {
      return { available: false, path, reason: 'Log file not created yet' }
    }
    const code = errorCode(cause)
    if (code === 'ELOOP' || code === 'ENOTDIR') {
      return { available: false, path, reason: 'Unsafe log path' }
    }
    return { available: false, path, reason: errorText(cause) }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

export const compactText = (text: string): string => {
  const cleaned = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim()
  if (cleaned.length <= MAX_COMPACT) return cleaned
  return `…${cleaned.slice(cleaned.length - MAX_COMPACT)}`
}
