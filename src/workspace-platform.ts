import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  type BigIntStats,
  type Stats,
} from 'node:fs'
import { userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import * as Predicate from 'effect/Predicate'
import { errorText } from './error-text.ts'
import { native } from './native.ts'
import {
  invalid,
  requireReview,
  unavailable,
  WorkspaceError,
  WorkspaceId,
} from './workspace-domain.ts'

export const hasErrorCode = (cause: unknown, code: string): boolean =>
  Predicate.hasProperty(cause, 'code') && cause.code === code

export const lstatIfExists = (path: string) => {
  try {
    return lstatSync(path)
  } catch (cause) {
    if (hasErrorCode(cause, 'ENOENT')) return undefined
    throw cause
  }
}

export const newId = (): WorkspaceId => WorkspaceId.make(randomUUID())
export const now = (): number => Date.now()
export const hash = (text: string): string => createHash('sha256').update(text).digest('hex')
export const sha256Hex = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex')

export const isWithin = (root: string, path: string): boolean => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export const conversationFileSlot = (absolute: string, info: Stats | undefined): string =>
  info === undefined
    ? resolve(realpathSync.native(dirname(absolute)), basename(absolute))
    : realpathSync.native(absolute)

export const canonicalConversationFile = (file: string): string => {
  const absolute = resolve(file)
  return conversationFileSlot(absolute, lstatIfExists(absolute))
}

export const canonicalPathSlot = (path: string): string => {
  const absolute = resolve(path)
  const info = lstatIfExists(absolute)
  if (info !== undefined && (info.isSymbolicLink() || !info.isDirectory()))
    requireReview(`Checkout path is not a physical directory: ${absolute}`)
  if (info === undefined && lstatIfExists(dirname(absolute)) === undefined)
    return canonicalPath(absolute).path
  return info === undefined
    ? resolve(realpathSync.native(dirname(absolute)), basename(absolute))
    : realpathSync.native(absolute)
}

export const canonicalPath = (
  absolute: string
): { readonly path: string; readonly ancestor: string; readonly missing: readonly string[] } => {
  let ancestor = absolute
  const missing: string[] = []
  while (lstatIfExists(ancestor) === undefined) {
    const parent = dirname(ancestor)
    if (parent === ancestor) invalid(`Could not verify the write path: ${absolute}`)
    missing.unshift(basename(ancestor))
    ancestor = parent
  }
  const canonicalAncestor = realpathSync.native(ancestor)
  return { path: resolve(canonicalAncestor, ...missing), ancestor: canonicalAncestor, missing }
}

const canonicalDirectoryStat = (path: string): BigIntStats => {
  let stat: BigIntStats
  try {
    stat = lstatSync(path, { bigint: true })
  } catch (cause) {
    return unavailable(`Cannot inspect directory ${path}: ${errorText(cause)}`)
  }
  if (!stat.isDirectory() || stat.isSymbolicLink())
    requireReview(`Checkout path is not a real directory: ${path}`)
  let resolved: string
  try {
    resolved = realpathSync.native(path)
  } catch (cause) {
    return unavailable(`Cannot resolve directory ${path}: ${errorText(cause)}`)
  }
  if (resolved !== path) requireReview(`Checkout path is no longer canonical: ${path}`)
  return stat
}

export const assertCanonicalDirectory = (path: string): void => {
  canonicalDirectoryStat(path)
}

export const observeDevice = (path: string): string =>
  String(BigInt.asUintN(32, canonicalDirectoryStat(path).dev))

const SENSITIVE_NAMES = new Set([
  '.env',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  'auth.json',
  'credentials',
  'credentials.json',
  'secrets.json',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
])
const SENSITIVE_SUFFIXES = [
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.keychain',
  '.keychain-db',
  '.gpg',
  '.asc',
  '.kdbx',
  '.mobileprovision',
  '.p8',
]
const SENSITIVE_PARTS = [
  'secret',
  'password',
  'passwd',
  'token',
  'credential',
  'private_key',
  'privatekey',
]

export const sensitiveName = (relativePath: string): boolean => {
  const name = basename(relativePath).toLowerCase()
  if (SENSITIVE_NAMES.has(name) || name.startsWith('.env.') || name.startsWith('id_rsa'))
    return true
  if (SENSITIVE_SUFFIXES.some(suffix => name.endsWith(suffix))) return true
  if (relativePath.split('/').some(part => part === '.ssh' || part === '.aws' || part === '.gnupg'))
    return true
  return SENSITIVE_PARTS.some(part => name.includes(part))
}

export const regularFileDigest = (path: string): string => {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) return unavailable(`Not a regular file: ${path}`)
    const digest = createHash('sha256')
    const bytes = Buffer.allocUnsafe(64 * 1024)
    let position = 0
    for (;;) {
      const count = readSync(fd, bytes, 0, bytes.length, position)
      if (count === 0) break
      digest.update(bytes.subarray(0, count))
      position += count
    }
    if (position < info.size) return unavailable(`File was truncated while reading: ${path}`)
    return digest.digest('hex')
  } finally {
    closeSync(fd)
  }
}

export const fsyncPath = (path: string, directory = false): void => {
  const flags =
    constants.O_RDONLY |
    constants.O_NOFOLLOW |
    (directory ? constants.O_DIRECTORY : constants.O_NONBLOCK)
  const fd = openSync(path, flags)
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
export const fsyncParent = (path: string): void => fsyncPath(dirname(path), true)
export const effectiveUid = (): number =>
  process.geteuid?.() ?? process.getuid?.() ?? userInfo().uid

export const assertPrivateDirectoryInfo = (path: string, info: Stats): void => {
  if (!info.isDirectory() || info.isSymbolicLink())
    return unavailable(`Unsafe dev storage directory: ${path}`)
  if (info.uid !== effectiveUid() || (info.mode & 0o077) !== 0)
    return unavailable(`Dev storage directory is not private to this account: ${path}`)
}

export const privateDirectory = (path: string, create: boolean, durable = true): void => {
  let info: Stats | undefined
  try {
    info = lstatIfExists(path)
    if (info === undefined && create) {
      try {
        mkdirSync(path, { mode: 0o700 })
        if (durable) {
          fsyncParent(path)
          fsyncPath(path, true)
        }
      } catch (cause) {
        if (!hasErrorCode(cause, 'EEXIST')) throw cause
      }
      info = lstatIfExists(path)
    }
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause
    return unavailable(`Cannot verify dev storage directory ${path}: ${errorText(cause)}`)
  }
  if (info === undefined) return unavailable(`Dev storage directory is missing: ${path}`)
  assertPrivateDirectoryInfo(path, info)
}

export const ensureDirectoryPath = (path: string): void => {
  let info: Stats | undefined
  try {
    info = lstatIfExists(path)
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause
    unavailable(`Cannot verify parent of dev storage ${path}: ${errorText(cause)}`)
  }
  if (info !== undefined) {
    if (!info.isDirectory() || info.isSymbolicLink())
      unavailable(`Unsafe parent of dev storage: ${path}`)
    return
  }
  ensureDirectoryPath(dirname(path))
  let created: Stats | undefined
  try {
    try {
      mkdirSync(path, { mode: 0o700 })
      fsyncParent(path)
      fsyncPath(path, true)
    } catch (cause) {
      if (!hasErrorCode(cause, 'EEXIST')) throw cause
    }
    created = lstatIfExists(path)
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause
    unavailable(`Cannot create dev storage directory ${path}: ${errorText(cause)}`)
  }
  if (created === undefined || !created.isDirectory() || created.isSymbolicLink())
    unavailable(`Cannot create dev storage directory: ${path}`)
}

export const assertPrivateFileInfo = (path: string, info: Stats): void => {
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)
    return unavailable(`Unsafe dev storage file: ${path}`)
  if (info.uid !== effectiveUid() || (info.mode & 0o077) !== 0)
    return unavailable(`Dev storage file is not private to this account: ${path}`)
}

export const privateFile = (path: string): void => {
  let info: Stats | undefined
  try {
    info = lstatIfExists(path)
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause
    return unavailable(`Cannot verify dev storage file ${path}: ${errorText(cause)}`)
  }
  if (info === undefined) return unavailable(`Unsafe dev storage file: ${path}`)
  assertPrivateFileInfo(path, info)
}

const SUPPORTED_FILESYSTEMS = new Set(['apfs', 'hfs'])
const SYNCHRONIZED_FOLDERS = [
  ['Library', 'Mobile Documents'],
  ['Library', 'CloudStorage'],
] as const

export interface AuthorityFilesystem {
  readonly type: string
  readonly local: boolean
  readonly mountPoint: string
}

export const unsupportedAuthorityStorage = (input: {
  readonly path: string
  readonly home: string
  readonly filesystem: AuthorityFilesystem
}): string | undefined => {
  for (const parts of SYNCHRONIZED_FOLDERS) {
    const folder = join(input.home, ...parts)
    if (isWithin(folder.toLowerCase(), input.path.toLowerCase()))
      return `Dev storage cannot use a synced folder: ${folder}`
  }
  const { type, local, mountPoint } = input.filesystem
  if (!local) return `Dev needs local storage; ${mountPoint} is a ${type} mount`
  if (!SUPPORTED_FILESYSTEMS.has(type))
    return `Dev does not support ${type} storage at ${mountPoint}`
  return undefined
}

export const assertSupportedStorage = (root: string): void => {
  if (process.platform !== 'darwin')
    unavailable(`Dev checkout support requires macOS, not ${process.platform}`)
  let filesystem: AuthorityFilesystem
  let home: string
  try {
    let existing = root
    while (lstatIfExists(existing) === undefined && dirname(existing) !== existing)
      existing = dirname(existing)
    const [type, local, mountPoint] = native().filesystem(existing)
    filesystem = { type, local, mountPoint }
    home = realpathSync.native(userInfo().homedir)
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause
    return unavailable(`Cannot inspect the storage holding ${root}: ${errorText(cause)}`)
  }
  const reason = unsupportedAuthorityStorage({
    path: root,
    home,
    filesystem,
  })
  if (reason !== undefined) unavailable(reason)
}
