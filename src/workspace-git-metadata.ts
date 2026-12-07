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
import { gitdirPointer } from './workspace-git-env.ts'

export const BRANCH_PREFIX = 'refs/heads/'
export const MAX_PACKED_REFS_BYTES = 4 * 1024 * 1024

const COMMIT_HEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const REFTABLE_SENTINEL = 'refs/heads/.invalid'
const MAX_SMALL_GIT_FILE_BYTES = 64 * 1024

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

export const resolveDirectBranchRef = (commonPath: string, ref: string): string | undefined => {
  if (!ref.startsWith(BRANCH_PREFIX) || ref.includes('\0') || ref.includes('..')) return undefined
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
