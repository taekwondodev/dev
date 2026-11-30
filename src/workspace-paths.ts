import { realpathSync, type Stats, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { getSystemErrorName } from 'node:util'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { blocked, invalid, requireReview } from './workspace-domain.ts'
import { lstatIfExists } from './workspace-platform.ts'
import { errorText } from './error-text.ts'
import { native } from './native.ts'
import { gitResult } from './workspace-git.ts'

export const isWithin = (root: string, path: string): boolean => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

const slotThrough =
  (realpath: (path: string) => string) =>
  (absolute: string, info: Stats | undefined): string =>
    info === undefined
      ? resolve(realpath(dirname(absolute)), basename(absolute))
      : realpath(absolute)
const canonicalSlot = slotThrough(realpathSync)

export const conversationFileSlot = slotThrough(realpathSync.native)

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
  return canonicalSlot(absolute, info)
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

const assertLiteralOperand = (requested: string): void => {
  if (requested.length === 0 || requested.includes('\0')) invalid('Invalid write path')
  if (requested.split(sep).includes('..'))
    invalid(`Write path must not traverse parent directories: ${requested}`)
  if (
    requested.startsWith('@') ||
    requested === '~' ||
    requested.startsWith('~/') ||
    requested.startsWith('file://') ||
    /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/.test(requested)
  )
    invalid(`Use a literal file path: ${requested}`)
}

export interface WriteScope {
  readonly checkout: string
  readonly authorityRoot: string
  readonly taskId?: string
}

export type WriteDestination =
  | {
      readonly kind: 'workspace' | 'external' | 'artifact'
      readonly operand: string
      readonly path: string
    }
  | {
      readonly kind: 'foreign'
      readonly operand: string
      readonly path: string
      readonly checkout: string
    }

const gitCommonIdentity = (checkout: string): { readonly dev: number; readonly ino: number } => {
  const git = gitResult(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (git.status !== 0) invalid(`Cannot inspect Git repository identity: ${checkout}`)
  const info = statSync(realpathSync.native(git.stdout.trim()))
  return { dev: info.dev, ino: info.ino }
}

const sameRepository = (checkout: string, other: string): boolean => {
  const bound = gitCommonIdentity(checkout)
  const foreign = gitCommonIdentity(other)
  return bound.dev === foreign.dev && bound.ino === foreign.ino
}

const refuseSameRepository = (checkout: string, foreignRoot: string, path: string): never => {
  if (isWithin(checkout, foreignRoot))
    return invalid(`Write destination is under an unrecognized .git entry: ${foreignRoot}`)
  const relativePath = relative(foreignRoot, path)
  const equivalent = join(checkout, relativePath)
  const existing = lstatIfExists(equivalent)
  return existing !== undefined && existing.isFile()
    ? invalid(
        `Write destination is in another worktree of this repository; write the same file in the current checkout instead: ${equivalent}`
      )
    : invalid(
        `Write destination is in another worktree of this repository, and ${relativePath} does not exist in the current checkout; to create it there, write ${equivalent}`
      )
}

const WRITE_DESTINATION_TARGETS_GIT_ADMIN_PATHS =
  'Write destination targets Git administrative paths; select a project file instead'

const DEV_PRIVATE_STORAGE_NOT_WRITABLE =
  'Dev private storage is not writable. Choose a project file'

export const assertNonAdministrativePath = (path: string): void => {
  const parts = path.split(sep).map(part => part.toLowerCase())
  if (parts.includes('.git')) invalid(WRITE_DESTINATION_TARGETS_GIT_ADMIN_PATHS)
  if (parts.some((part, index) => part === '.dev' && parts[index + 1] === 'coordination'))
    invalid(DEV_PRIVATE_STORAGE_NOT_WRITABLE)
}

const throwSystemError = (call: string, err: number): never => {
  let code = `ERRNO_${err}`
  try {
    code = getSystemErrorName(-err)
  } catch {}
  throw Object.assign(new Error(`${code}: ${call}`), { code, errno: -err, syscall: call })
}

export const classifyWriteDestination = (
  scope: WriteScope,
  cwd: string,
  requested: string
): WriteDestination => {
  assertLiteralOperand(requested)
  const absolute = resolve(cwd, requested)
  assertNonAdministrativePath(absolute)
  const inspected = native().inspectWriteDestination(
    absolute,
    resolve(scope.checkout),
    resolve(scope.authorityRoot),
    scope.taskId ?? null
  )
  switch (inspected.kind) {
    case 'os-error':
      return throwSystemError(inspected.call, inspected.err)
    case 'cannot-verify':
      return invalid(`Could not verify the write path: ${inspected.target ?? absolute}`)
    case 'git-admin':
      return invalid(WRITE_DESTINATION_TARGETS_GIT_ADMIN_PATHS)
    case 'private-storage':
      return invalid(DEV_PRIVATE_STORAGE_NOT_WRITABLE)
    case 'parent-not-dir':
      return invalid(`Write path parent is not a directory: ${inspected.target ?? absolute}`)
    case 'not-regular-file':
      return invalid('Write destination must be a regular file without hard links')
    case 'other-worktree':
      return invalid('Ask the conversation using this checkout to make the change')
    case 'mount-boundary':
      return invalid(`Write destination crosses an unsupported mount boundary: ${absolute}`)
    case 'artifact':
      return { kind: 'artifact', operand: absolute, path: inspected.path }
    case 'ok':
      break
  }
  if (inspected.gitDirCandidates !== undefined) {
    for (const directory of inspected.gitDirCandidates) {
      const git = gitResult(directory, ['rev-parse', '--is-inside-git-dir'])
      if (git.status !== 0) invalid(`Cannot inspect Git administrative identity: ${directory}`)
      if (git.stdout.trim() === 'true') invalid(WRITE_DESTINATION_TARGETS_GIT_ADMIN_PATHS)
    }
  }
  if (inspected.foreignCheckout !== undefined) {
    if (sameRepository(inspected.checkout, inspected.foreignCheckout))
      refuseSameRepository(inspected.checkout, inspected.foreignCheckout, inspected.path)
    return {
      kind: 'foreign',
      operand: absolute,
      path: inspected.path,
      checkout: inspected.foreignCheckout,
    }
  }
  return {
    kind: inspected.workspace ? 'workspace' : 'external',
    operand: absolute,
    path: inspected.path,
  }
}

export const assertDestinationUnchanged = (scope: WriteScope, recorded: WriteDestination): void => {
  let actual: WriteDestination
  try {
    actual = classifyWriteDestination(scope, scope.checkout, recorded.operand)
  } catch (cause) {
    return blocked(`Write destination changed after authorization: ${errorText(cause)}`)
  }
  if (
    actual.path !== recorded.path ||
    actual.kind !== recorded.kind ||
    (actual.kind === 'foreign' &&
      recorded.kind === 'foreign' &&
      actual.checkout !== recorded.checkout)
  )
    blocked(`Write destination now resolves elsewhere: ${recorded.path} -> ${actual.path}`)
}

const WriteOperand = Schema.Struct({ path: Schema.NonEmptyString })
const decodeOperand = Schema.decodeUnknownOption(WriteOperand)
export const decodeWriteOperand = (input: unknown): string => {
  const decoded = decodeOperand(input)
  if (Option.isNone(decoded)) return invalid('A file write needs a non-empty path')
  return decoded.value.path
}
