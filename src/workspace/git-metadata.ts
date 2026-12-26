import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { gitdirPointer } from '../core/git-env.ts'

export const BRANCH_PREFIX = 'refs/heads/'
export const REMOTE_PREFIX = 'refs/remotes/'
export const MAX_PACKED_REFS_BYTES = 4 * 1024 * 1024

const COMMIT_HEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const REFTABLE_SENTINEL = 'refs/heads/.invalid'
const MAX_SMALL_GIT_FILE_BYTES = 64 * 1024
const SECTION_HEADER = /^\[([a-z0-9-]+)(?:\s+"(?:[^"\\]|\\.)*")?\](?:\s*(?:[#;].*)?)?$/i

const stripUnquotedComment = (value: string): string => {
  let inQuotes = false
  let escaped = false
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && inQuotes) {
      escaped = true
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
      continue
    }
    if (!inQuotes && (ch === '#' || ch === ';')) return value.slice(0, index)
  }
  return value
}

export const hasNonStandardGitConfig = (content: string): boolean => {
  const normalized = content.startsWith('\uFEFF') ? content.slice(1) : content
  let section = ''
  for (const rawLine of normalized.split(/\r?\n/)) {
    const line = rawLine.trimStart()
    if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      const match = SECTION_HEADER.exec(line)
      if (match === null) return true
      section = (match[1] ?? '').toLowerCase()
      if (section === 'include' || section === 'includeif') return true
      continue
    }
    if (section !== 'core' && section !== 'extensions') continue
    const eq = line.indexOf('=')
    const key = (eq === -1 ? stripUnquotedComment(line) : line.slice(0, eq)).trim().toLowerCase()
    if (section === 'core') {
      if (key === 'worktree') return true
      if (key === 'bare') {
        if (eq === -1) return true
        const cleaned = stripUnquotedComment(line.slice(eq + 1))
          .trim()
          .replace(/^"|"$/g, '')
          .toLowerCase()
        if (cleaned !== 'false') return true
      }
    } else if (key === 'objectformat' || key === 'refstorage' || key === 'worktreeconfig') {
      return true
    }
  }
  return false
}

export const readSmallRegularFile = (
  path: string,
  maxBytes = MAX_SMALL_GIT_FILE_BYTES
):
  | { readonly kind: 'ok'; readonly content: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unsafe' } => {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > maxBytes) return { kind: 'unsafe' }
    if (info.size === 0) return { kind: 'ok', content: '' }
    const buffer = Buffer.allocUnsafe(info.size)
    let offset = 0
    while (offset < info.size) {
      const count = readSync(fd, buffer, offset, info.size - offset, offset)
      if (count === 0) break
      offset += count
    }
    return { kind: 'ok', content: buffer.toString('utf8', 0, offset) }
  } catch (cause) {
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT')
      return { kind: 'missing' }
    return { kind: 'unsafe' }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

export const resolveGitDirs = (
  checkout: string
): { readonly gitAdminPath: string; readonly commonPath: string } | undefined => {
  const dotGit = join(checkout, '.git')
  try {
    const info = lstatSync(dotGit)
    if (info.isSymbolicLink()) return undefined
    if (info.isDirectory()) {
      const admin = realpathSync.native(dotGit)
      return { gitAdminPath: admin, commonPath: admin }
    }
    if (!info.isFile()) return undefined
  } catch {
    return undefined
  }
  const pointerFile = readSmallRegularFile(dotGit)
  if (pointerFile.kind !== 'ok') return undefined
  const rawAdmin = gitdirPointer(pointerFile.content)
  if (rawAdmin === undefined) return undefined
  let admin: string
  try {
    admin = realpathSync.native(isAbsolute(rawAdmin) ? rawAdmin : resolve(checkout, rawAdmin))
  } catch {
    return undefined
  }
  const commondirFile = readSmallRegularFile(join(admin, 'commondir'))
  if (commondirFile.kind === 'missing') return { gitAdminPath: admin, commonPath: admin }
  if (commondirFile.kind !== 'ok') return undefined
  const rawCommon = commondirFile.content.trim()
  if (rawCommon.length === 0 || rawCommon.includes('\n')) return undefined
  try {
    const common = realpathSync.native(
      isAbsolute(rawCommon) ? rawCommon : resolve(admin, rawCommon)
    )
    return { gitAdminPath: admin, commonPath: common }
  } catch {
    return undefined
  }
}

export type DirectHead =
  | { readonly kind: 'branch'; readonly ref: string; readonly name: string }
  | { readonly kind: 'detached'; readonly commit: string }

export const readDirectHead = (gitAdminPath: string): DirectHead | undefined => {
  const file = readSmallRegularFile(join(gitAdminPath, 'HEAD'), 4096)
  if (file.kind !== 'ok') return undefined
  const raw = file.content.trim()
  if (raw.startsWith('ref:')) {
    const ref = raw.slice('ref:'.length).trim()
    if (
      ref === REFTABLE_SENTINEL ||
      !ref.startsWith(BRANCH_PREFIX) ||
      ref.length <= BRANCH_PREFIX.length ||
      /[\r\n\0]/.test(ref)
    )
      return undefined
    return { kind: 'branch', ref, name: ref.slice(BRANCH_PREFIX.length) }
  }
  return COMMIT_HEX.test(raw) ? { kind: 'detached', commit: raw } : undefined
}

export const readDirectRemoteOriginHead = (
  commonPath: string
): { readonly kind: 'ok'; readonly ref: string } | { readonly kind: 'missing' } | undefined => {
  const file = readSmallRegularFile(join(commonPath, 'refs', 'remotes', 'origin', 'HEAD'), 4096)
  if (file.kind === 'missing') {
    try {
      lstatSync(join(commonPath, 'reftable'))
      return undefined
    } catch (cause) {
      if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT')
        return { kind: 'missing' }
      return undefined
    }
  }
  if (file.kind !== 'ok') return undefined
  const raw = file.content.trim()
  if (!raw.startsWith('ref:')) return undefined
  const ref = raw.slice('ref:'.length).trim()
  if (
    ref === REFTABLE_SENTINEL ||
    !ref.startsWith('refs/remotes/origin/') ||
    ref.length <= 'refs/remotes/origin/'.length ||
    /[\r\n\0\\]/.test(ref) ||
    ref.includes('..')
  )
    return undefined
  return { kind: 'ok', ref }
}

export const resolveDirectLocalRef = (commonPath: string, ref: string): string | undefined => {
  if (
    (!ref.startsWith(BRANCH_PREFIX) && !ref.startsWith(REMOTE_PREFIX)) ||
    ref.includes('\0') ||
    ref.includes('..') ||
    ref.includes('\\')
  )
    return undefined
  const loose = readSmallRegularFile(join(commonPath, ref), 4096)
  if (loose.kind === 'ok') {
    const value = loose.content.trim()
    return COMMIT_HEX.test(value) ? value : undefined
  }
  if (loose.kind !== 'missing') return undefined
  const packed = readSmallRegularFile(join(commonPath, 'packed-refs'), MAX_PACKED_REFS_BYTES)
  if (packed.kind !== 'ok') return undefined
  const suffix = ` ${ref}`
  for (const line of packed.content.split('\n')) {
    if (line.length === 0 || line.startsWith('#') || line.startsWith('^')) continue
    if (!line.endsWith(suffix)) continue
    const sha = line.slice(0, line.length - suffix.length)
    if (COMMIT_HEX.test(sha)) return sha
  }
  return undefined
}

export const resolveDirectBranchRef = (commonPath: string, ref: string): string | undefined =>
  ref.startsWith(BRANCH_PREFIX) ? resolveDirectLocalRef(commonPath, ref) : undefined

export const readDirectHeadCommit = (
  checkout: string,
  gitAdminPath?: string,
  commonPath?: string
): string | undefined => {
  const dirs =
    gitAdminPath !== undefined && commonPath !== undefined
      ? { gitAdminPath, commonPath }
      : resolveGitDirs(checkout)
  if (dirs === undefined) return undefined
  const head = readDirectHead(dirs.gitAdminPath)
  if (head === undefined) return undefined
  if (head.kind === 'detached') return head.commit
  return resolveDirectBranchRef(dirs.commonPath, head.ref)
}
