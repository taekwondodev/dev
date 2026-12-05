import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { execFile, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { errorText } from './error-text.ts'
import { native } from './native.ts'
import {
  invalid,
  WorkspaceError,
  type IsolateTarget,
  type WorkspaceHead,
} from './workspace-domain.ts'
import { assertCanonicalDirectory } from './workspace-platform.ts'
import { GIT_TIMEOUT_MS, gitArguments, gitEnvironment, gitdirPointer } from './workspace-git-env.ts'

export { GIT_TIMEOUT_MS, gitArguments, gitEnvironment } from './workspace-git-env.ts'

const GitWorkspaceSchema = Schema.Struct({
  path: Schema.NonEmptyString,
  commonPath: Schema.NonEmptyString,
  gitAdminPath: Schema.NonEmptyString,
  objectFormat: Schema.NonEmptyString,
  head: Schema.String,
})
export type GitWorkspace = typeof GitWorkspaceSchema.Type
const decodeGitWorkspace = Schema.decodeUnknownOption(GitWorkspaceSchema)

const gitBlocked = (message: string): WorkspaceError =>
  new WorkspaceError({ outcome: 'blocked', message })

export interface GitResult {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

const PATH_GIT = 'git'

export interface GitLauncher {
  readonly git: string
  readonly finder: string
}

const XCRUN_LAUNCHER: GitLauncher = { git: '/usr/bin/git', finder: '/usr/bin/xcrun' }

const runGit = (
  executable: string,
  cwd: string,
  args: readonly string[],
  input?: string
): SpawnSyncReturns<string> =>
  spawnSync(executable, gitArguments(args), {
    cwd,
    encoding: 'utf8',
    input,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    timeout: GIT_TIMEOUT_MS,
    env: gitEnvironment(),
  })

const completed = (cwd: string, result: SpawnSyncReturns<string>): GitResult => {
  if (result.error !== undefined)
    throw gitBlocked(
      existsSync(cwd)
        ? `Cannot run Git: ${result.error.message}`
        : `Directory does not exist: ${cwd}`
    )
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

let identityGit = PATH_GIT

export const gitResult = (cwd: string, args: readonly string[], input?: string): GitResult => {
  if (identityGit === PATH_GIT) return completed(cwd, runGit(PATH_GIT, cwd, args, input))
  const result = runGit(identityGit, cwd, args, input)
  if (result.error === undefined || existsSync(identityGit)) return completed(cwd, result)
  identityGit = PATH_GIT
  return completed(cwd, runGit(PATH_GIT, cwd, args, input))
}

const selectedInEveryDirectory = (name: string): string | undefined => {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) return undefined
    const candidate = join(directory, name)
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return undefined
}

export const resolveIdentityGit = (launcher: GitLauncher = XCRUN_LAUNCHER): void => {
  if (selectedInEveryDirectory(PATH_GIT) !== launcher.git) return
  execFile(
    launcher.finder,
    ['--find', PATH_GIT],
    { encoding: 'utf8', timeout: GIT_TIMEOUT_MS },
    (error, stdout) => {
      const found = stdout.trim()
      if (error === null && isAbsolute(found) && found !== launcher.git) identityGit = found
    }
  ).unref()
}

export const gitExecutable = (): string => {
  if (identityGit !== PATH_GIT && existsSync(identityGit)) return identityGit
  return PATH_GIT
}

const COMMIT_HEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const REFTABLE_SENTINEL = 'refs/heads/.invalid'
const MAX_SMALL_GIT_FILE_BYTES = 64 * 1024
const MAX_PACKED_REFS_BYTES = 4 * 1024 * 1024

const readSmallRegularFile = (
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

const resolveDirectBranchRef = (commonPath: string, ref: string): string | undefined => {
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

const fileHasAttributeRules = (path: string): boolean => {
  const file = readSmallRegularFile(path, MAX_PACKED_REFS_BYTES)
  if (file.kind === 'missing') return false
  if (file.kind === 'unsafe') return true
  for (const rawLine of file.content.split('\n')) {
    const line = rawLine.trim()
    if (line.length > 0 && !line.startsWith('#')) return true
  }
  return false
}

const fileHasNonDiffAttributeRules = (path: string): boolean => {
  const file = readSmallRegularFile(path, MAX_PACKED_REFS_BYTES)
  if (file.kind === 'missing') return false
  if (file.kind === 'unsafe') return true
  for (const rawLine of file.content.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    if (!/^\S+(?:\s+diff=\S+)+$/.test(line)) return true
  }
  return false
}

const configMayReferenceAttributes = (path: string): boolean => {
  const file = readSmallRegularFile(path, MAX_PACKED_REFS_BYTES)
  if (file.kind === 'missing') return false
  if (file.kind === 'unsafe') return true
  return /attributesfile|\[include|worktreeconfig/i.test(file.content)
}

const hasExternalGitAttributes = (commonPath: string): boolean => {
  if (
    process.env.GIT_CONFIG !== undefined ||
    process.env.GIT_CONFIG_GLOBAL !== undefined ||
    process.env.GIT_CONFIG_SYSTEM !== undefined
  )
    return true
  if (fileHasAttributeRules(join(commonPath, 'info', 'attributes'))) return true
  if (configMayReferenceAttributes(join(commonPath, 'config'))) return true
  const resolvedBin = identityGit === PATH_GIT ? selectedInEveryDirectory(PATH_GIT) : identityGit
  if (resolvedBin === undefined || resolvedBin === XCRUN_LAUNCHER.git) return true
  const prefixDir = resolve(dirname(resolvedBin), '..')
  const prefixEtc = join(prefixDir, 'etc')
  const prefixShare = join(prefixDir, 'share', 'git-core')
  const home = process.env.HOME || homedir()
  const rawXdg = process.env.XDG_CONFIG_HOME
  const xdgConfig = rawXdg !== undefined && isAbsolute(rawXdg) ? rawXdg : join(home, '.config')
  const attributeFiles = [
    join(xdgConfig, 'git', 'attributes'),
    '/etc/gitattributes',
    join(prefixEtc, 'gitattributes'),
  ]
  for (const path of attributeFiles) {
    if (fileHasAttributeRules(path)) return true
  }
  if (fileHasNonDiffAttributeRules(join(prefixShare, 'gitattributes'))) return true
  const configFiles = [
    join(home, '.gitconfig'),
    join(xdgConfig, 'git', 'config'),
    '/etc/gitconfig',
    join(prefixEtc, 'gitconfig'),
    join(prefixShare, 'gitconfig'),
  ]
  for (const path of configFiles) {
    if (configMayReferenceAttributes(path)) return true
  }
  return false
}

const identityResult = (cwd: string, args: readonly string[]): GitResult => gitResult(cwd, args)

const gitSubcommand = (args: readonly string[]): string => {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '-c' || arg === '-C') {
      index += 1
      continue
    }
    if (arg !== undefined && !arg.startsWith('-')) return arg
  }
  return args[0] ?? 'command'
}

const succeeded = (args: readonly string[], result: GitResult): string => {
  if (result.status !== 0)
    throw gitBlocked(
      `Git ${gitSubcommand(args)} failed${result.stderr.trim() ? `: ${result.stderr.trim()}` : ''}`
    )
  return result.stdout.replace(/\n$/, '')
}

const git = (cwd: string, args: readonly string[], input?: string): string =>
  succeeded(args, gitResult(cwd, args, input))

const DESCRIBE_CHECKOUT = [
  'rev-parse',
  '--show-toplevel',
  '--path-format=absolute',
  '--git-common-dir',
  '--git-dir',
  '--show-object-format',
] as const

const describeCheckout = (cwd: string): { readonly lines: string[]; readonly head: string } => {
  const described = identityResult(cwd, [...DESCRIBE_CHECKOUT, '--verify', 'HEAD^{commit}'])
  if (described.status !== 0)
    return {
      lines: succeeded(DESCRIBE_CHECKOUT, identityResult(cwd, DESCRIBE_CHECKOUT)).split('\n'),
      head: '',
    }
  const lines = described.stdout.replace(/\n$/, '').split('\n')
  return { lines: lines.slice(0, -1), head: lines.at(-1) ?? '' }
}

export const canonicalGitWorkspace = (cwd: string): GitWorkspace => {
  if (!isAbsolute(cwd)) throw gitBlocked(`Checkout cwd must be absolute: ${cwd}`)
  const { lines: described, head } = describeCheckout(cwd)
  const [toplevel, commonValue, adminValue, objectFormat] = described
  if (
    described.length !== 4 ||
    toplevel === undefined ||
    commonValue === undefined ||
    adminValue === undefined ||
    objectFormat === undefined
  )
    throw gitBlocked(`Git checkout paths containing a newline are not supported: ${cwd}`)
  let checkout: string
  let common: string
  let admin: string
  try {
    checkout = realpathSync.native(toplevel)
    common = realpathSync.native(commonValue)
    admin = realpathSync.native(isAbsolute(adminValue) ? adminValue : resolve(checkout, adminValue))
  } catch (cause) {
    throw gitBlocked(`Cannot resolve Git checkout at ${cwd}: ${errorText(cause)}`)
  }
  assertCanonicalDirectory(checkout)
  assertCanonicalDirectory(common)
  assertCanonicalDirectory(admin)
  const workspace = decodeGitWorkspace({
    path: checkout,
    commonPath: common,
    gitAdminPath: admin,
    objectFormat,
    head,
  })
  if (Option.isNone(workspace)) throw gitBlocked(`Git described an invalid checkout at ${checkout}`)
  return workspace.value
}

export const hasNoCommits = (workspace: GitWorkspace): boolean => workspace.head.length === 0

export const currentCommit = (workspace: GitWorkspace): string => {
  if (hasNoCommits(workspace))
    throw gitBlocked(
      `Checkout ${workspace.path} has no commits yet, so no worktree can start from it. Make a first commit there, then retry.`
    )
  return workspace.head
}

export const assertManagedCheckoutSupported = (source: GitWorkspace, commit: string): void => {
  const trackedPaths = git(source.path, ['ls-tree', '-r', '--name-only', '-z', commit])
  if (trackedPaths.length === 0) return
  const hasTreeAttributes =
    trackedPaths.startsWith('.gitattributes\0') ||
    trackedPaths.includes('\0.gitattributes\0') ||
    trackedPaths.includes('/.gitattributes\0')
  if (!hasTreeAttributes && !hasExternalGitAttributes(source.commonPath)) return
  const attributes = git(
    source.path,
    ['check-attr', `--source=${commit}`, '--stdin', '-z', 'filter'],
    trackedPaths
  ).split('\0')
  attributes.pop()
  if (
    attributes.some(
      (value, index) => index % 3 === 2 && value !== 'unspecified' && value !== 'unset'
    )
  )
    throw gitBlocked('Dev will not create a worktree that would run Git checkout filters')
}

const failureText = (result: Pick<GitResult, 'stderr' | 'status'>): string =>
  result.stderr.trim() || `exit ${result.status ?? 'signal'}`

const operands = (...values: readonly string[]): readonly string[] => ['--', ...values]

export interface TrackedChange {
  readonly path: string
  readonly kind: 'changed' | 'renamed' | 'conflict'
}
export const indexPaths = (checkout: string): readonly string[] => {
  const entries = git(checkout, ['ls-files', '--stage', '-z'])
    .split('\0')
    .filter(entry => entry.length > 0)
  const paths = new Set<string>()
  for (const entry of entries) {
    const separator = entry.indexOf('\t')
    if (separator === -1) throw gitBlocked('Git returned an invalid index entry')
    const path = entry.slice(separator + 1)
    paths.add(entry.startsWith('160000 ') ? `${path}/` : path)
  }
  return [...paths]
}

const uniqueAncestorDirectories = (
  paths: readonly string[],
  limit: number
): readonly string[] | undefined => {
  const dirs = new Set<string>([''])
  for (const rawPath of paths) {
    const path = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath
    let slash = path.lastIndexOf('/')
    while (slash !== -1) {
      const dir = path.slice(0, slash)
      if (dirs.has(dir)) break
      dirs.add(dir)
      if (dirs.size > limit) return undefined
      slash = dir.lastIndexOf('/')
    }
  }
  return [...dirs]
}

const MAX_FAST_ATTR_DIRS = 256

export const assertUnfilteredIndex = (
  checkout: string,
  paths: readonly string[],
  commonPath?: string
): void => {
  if (paths.length === 0) return
  const hasIndexedAttributes = paths.some(
    path => path === '.gitattributes' || path.endsWith('/.gitattributes')
  )
  const resolvedCommon = hasIndexedAttributes
    ? undefined
    : (commonPath ?? resolveGitDirs(checkout)?.commonPath)
  if (resolvedCommon !== undefined && !hasExternalGitAttributes(resolvedCommon)) {
    const dirs = uniqueAncestorDirectories(paths, MAX_FAST_ATTR_DIRS)
    if (dirs !== undefined) {
      let foundAttributesFile = false
      for (const dir of dirs) {
        const candidate =
          dir.length === 0
            ? join(checkout, '.gitattributes')
            : join(checkout, dir, '.gitattributes')
        try {
          lstatSync(candidate)
          foundAttributesFile = true
          break
        } catch (cause) {
          if (!(
            typeof cause === 'object' &&
            cause !== null &&
            'code' in cause &&
            cause.code === 'ENOENT'
          )) {
            foundAttributesFile = true
            break
          }
        }
      }
      if (!foundAttributesFile) return
    }
  }
  const attributes = git(
    checkout,
    ['check-attr', '--stdin', '-z', 'filter'],
    paths.map(path => `${path}\0`).join('')
  ).split('\0')
  if (
    attributes.some(
      (value, index) => index % 3 === 2 && value !== 'unspecified' && value !== 'unset'
    )
  )
    throw gitBlocked('Tracked files use Git checkout filters, which dev does not run')
}

export interface WorktreeStatus {
  readonly tracked: readonly TrackedChange[]
  readonly untracked: readonly string[]
  readonly ignored: readonly string[]
}

const parsePorcelainV2 = (
  output: string
): {
  readonly tracked: readonly TrackedChange[]
  readonly untracked: readonly string[]
  readonly ignored: readonly string[]
} => {
  const fields = output.split('\0')
  const tracked: TrackedChange[] = []
  const untracked: string[] = []
  const ignored: string[] = []
  for (let index = 0; index < fields.length; index += 1) {
    const line = fields[index] ?? ''
    if (line.length === 0) continue
    const [kind] = line
    if (kind === '1') tracked.push({ path: line.split(' ').slice(8).join(' '), kind: 'changed' })
    else if (kind === '2') {
      tracked.push({ path: line.split(' ').slice(9).join(' '), kind: 'renamed' })
      index += 1
    } else if (kind === 'u')
      tracked.push({ path: line.split(' ').slice(10).join(' '), kind: 'conflict' })
    else if (kind === '?') untracked.push(line.slice(2))
    else if (kind === '!') ignored.push(line.slice(2))
    else if (kind !== '#') throw gitBlocked(`Unrecognized Git status entry: ${line}`)
  }
  return { tracked, untracked, ignored }
}

export const worktreeStatus = (checkout: string): WorktreeStatus =>
  parsePorcelainV2(
    git(checkout, [
      'status',
      '--porcelain=v2',
      '-z',
      '--untracked-files=all',
      '--ignored=traditional',
      '--ignore-submodules=none',
    ])
  )

export const changedFileCount = (checkout: string): number => {
  const { tracked, untracked } = parsePorcelainV2(
    git(checkout, [
      'status',
      '--porcelain=v2',
      '-z',
      '--untracked-files=all',
      '--ignore-submodules=none',
    ])
  )
  return tracked.length + untracked.length
}

export const symbolicBranch = (checkout: string, gitAdminPath?: string): string | undefined => {
  const admin = gitAdminPath ?? resolveGitDirs(checkout)?.gitAdminPath
  if (admin !== undefined) {
    const direct = readDirectHead(admin)
    if (direct !== undefined) return direct.kind === 'branch' ? direct.ref : undefined
  }
  const result = gitResult(checkout, ['symbolic-ref', '--quiet', 'HEAD'])
  if (result.status === 0) return result.stdout.trim()
  if (result.status === 1) return undefined
  throw gitBlocked(`Cannot read the symbolic HEAD: ${failureText(result)}`)
}

export const remoteUrl = (checkout: string, remote: string): string | undefined => {
  const result = gitResult(checkout, ['config', '--get', `remote.${remote}.url`])
  if (result.status === 0) return result.stdout.trim()
  if (result.status === 1) return undefined
  throw gitBlocked(`Cannot read remote ${remote}: ${failureText(result)}`)
}

export const remoteNames = (checkout: string): readonly string[] =>
  git(checkout, ['remote']).split('\n').filter(Boolean)

export const remotePushUrls = (checkout: string, remote: string): readonly string[] =>
  git(checkout, ['remote', 'get-url', '--push', '--all', '--', remote]).split('\n').filter(Boolean)

export const branchPushRef = (checkout: string, branch: string): string | undefined => {
  const result = gitResult(checkout, [
    'rev-parse',
    '--verify',
    '--symbolic-full-name',
    '--end-of-options',
    `${branch}@{push}`,
  ])
  return result.status === 0 ? result.stdout.trim() : undefined
}

export type RemoteHead = { readonly ref: string } | 'missing' | { readonly error: string }
export const remoteHead = (checkout: string, remote: string): RemoteHead => {
  const result = gitResult(checkout, [
    'ls-remote',
    '--symref',
    '--exit-code',
    ...operands(remote, 'HEAD'),
  ])
  if (result.status === 2) return 'missing'
  if (result.status !== 0) return { error: failureText(result) }
  const ref = /^ref: (refs\/heads\/\S+)\tHEAD$/m.exec(result.stdout)?.[1]
  return ref === undefined ? 'missing' : { ref }
}

export const isShallowRepository = (checkout: string): boolean =>
  git(checkout, ['rev-parse', '--is-shallow-repository']) === 'true'

export const resolveLocalRef = (checkout: string, ref: string): string | undefined => {
  const result = gitResult(checkout, [
    'rev-parse',
    '--verify',
    '--quiet',
    '--end-of-options',
    `${ref}^{commit}`,
  ])
  if (result.status === 0) return result.stdout.trim()
  if (result.status === 1) return undefined
  throw gitBlocked(`Cannot resolve ${ref}: ${failureText(result)}`)
}
export const hasCommit = (checkout: string, sha: string): boolean =>
  gitResult(checkout, ['cat-file', '-e', ...operands(`${sha}^{commit}`)]).status === 0

export type Ancestry = 'ancestor' | 'not-ancestor' | { readonly error: string }
export const ancestry = (checkout: string, ancestor: string, descendant: string): Ancestry => {
  const result = gitResult(checkout, [
    'merge-base',
    '--is-ancestor',
    ...operands(ancestor, descendant),
  ])
  if (result.status === 0) return 'ancestor'
  if (result.status === 1) return 'not-ancestor'
  return { error: failureText(result) }
}

export type RemoteTip = { readonly sha: string } | 'missing' | { readonly error: string }
export const remoteTip = (checkout: string, remote: string, ref: string): RemoteTip => {
  const result = gitResult(checkout, ['ls-remote', '--exit-code', ...operands(remote, ref)])
  if (result.status === 2) return 'missing'
  if (result.status !== 0) return { error: failureText(result) }
  const line = result.stdout.split('\n').find(entry => entry.endsWith(`\t${ref}`))
  const sha = line?.split('\t')[0]
  return sha === undefined || sha.length === 0 ? 'missing' : { sha }
}

const listedWorktrees = (repositoryPath: string): string =>
  git(repositoryPath, ['worktree', 'list', '--porcelain', '-z'])

export const registeredWorktrees = (repositoryPath: string): readonly string[] =>
  listedWorktrees(repositoryPath)
    .split('\0')
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length))

const BRANCH_PREFIX = 'refs/heads/'

const listedHead = (fields: readonly string[]): WorkspaceHead | undefined => {
  const value = (name: string): string | undefined =>
    fields.find(field => field.startsWith(`${name} `))?.slice(name.length + 1)
  const branch = value('branch')
  if (branch !== undefined)
    return {
      kind: 'branch',
      name: branch.startsWith(BRANCH_PREFIX) ? branch.slice(BRANCH_PREFIX.length) : branch,
    }
  const commit = value('HEAD')
  return fields.includes('detached') && commit !== undefined
    ? { kind: 'detached', commit }
    : undefined
}

const commitSubjects = (
  repositoryPath: string,
  commits: readonly string[]
): ReadonlyMap<string, string> => {
  if (commits.length === 0) return new Map()
  const listed = gitResult(repositoryPath, [
    'rev-list',
    '--no-walk',
    '--format=%H%x00%s',
    ...new Set(commits),
  ])
  if (listed.status !== 0) return new Map()
  return new Map(
    listed.stdout.split('\n').flatMap((line): [string, string][] => {
      const [commit, subject] = line.split('\0')
      return commit === undefined || subject === undefined || subject.length === 0
        ? []
        : [[commit, subject]]
    })
  )
}

export const worktreeHeads = (repositoryPath: string): ReadonlyMap<string, WorkspaceHead> => {
  const listed: (readonly [path: string, head: WorkspaceHead])[] = []
  for (const entry of listedWorktrees(repositoryPath).split('\0\0')) {
    const fields = entry.split('\0')
    const path = fields.find(field => field.startsWith('worktree '))?.slice('worktree '.length)
    const head = listedHead(fields)
    if (path === undefined || head === undefined) continue
    try {
      listed.push([realpathSync(path), head])
    } catch {}
  }
  const subjects = commitSubjects(
    repositoryPath,
    listed.flatMap(([, head]) => (head.kind === 'detached' ? [head.commit] : []))
  )
  return new Map(
    listed.map(([path, head]): [string, WorkspaceHead] => {
      if (head.kind !== 'detached') return [path, head]
      const subject = subjects.get(head.commit)
      return [path, subject === undefined ? head : { ...head, subject }]
    })
  )
}

export const workspaceHeadsFor = (
  repositoryPath: string,
  targets: readonly { readonly path: string; readonly gitAdminPath: string }[]
): ReadonlyMap<string, WorkspaceHead> => {
  if (targets.length === 0) return new Map()
  const resolved = new Map<string, WorkspaceHead>()
  const detached: (readonly [path: string, commit: string])[] = []
  let needsFallback = false
  for (const target of targets) {
    try {
      if (!lstatSync(target.path).isDirectory()) continue
    } catch {
      continue
    }
    const direct = readDirectHead(target.gitAdminPath)
    if (direct === undefined) {
      needsFallback = true
      continue
    }
    if (direct.kind === 'branch') resolved.set(target.path, { kind: 'branch', name: direct.name })
    else detached.push([target.path, direct.commit])
  }
  if (needsFallback) {
    const fallback = worktreeHeads(repositoryPath)
    for (const target of targets) {
      if (resolved.has(target.path)) continue
      const head = fallback.get(target.path)
      if (head !== undefined) resolved.set(target.path, head)
    }
    return resolved
  }
  if (detached.length > 0) {
    const subjects = commitSubjects(
      repositoryPath,
      detached.map(([, commit]) => commit)
    )
    for (const [path, commit] of detached) {
      const subject = subjects.get(commit)
      resolved.set(
        path,
        subject === undefined ? { kind: 'detached', commit } : { kind: 'detached', commit, subject }
      )
    }
  }
  return resolved
}

export const removeWorktree = (repositoryPath: string, path: string): GitResult =>
  gitResult(repositoryPath, ['worktree', 'remove', '--force', '--', path])

export const checkoutHead = (
  checkoutPath: string,
  gitAdminPath?: string
): WorkspaceHead | undefined => {
  const admin = gitAdminPath ?? resolveGitDirs(checkoutPath)?.gitAdminPath
  if (admin !== undefined) {
    const direct = readDirectHead(admin)
    if (direct !== undefined) {
      if (direct.kind === 'branch') return { kind: 'branch', name: direct.name }
      const subject = commitSubjects(checkoutPath, [direct.commit]).get(direct.commit)
      return subject === undefined
        ? { kind: 'detached', commit: direct.commit }
        : { kind: 'detached', commit: direct.commit, subject }
    }
  }
  const branch = gitResult(checkoutPath, ['symbolic-ref', '--quiet', 'HEAD'])
  if (branch.status === 0) {
    const ref = branch.stdout.trim()
    if (ref.startsWith(BRANCH_PREFIX) && ref.length > BRANCH_PREFIX.length)
      return { kind: 'branch', name: ref.slice(BRANCH_PREFIX.length) }
  }
  const commit = gitResult(checkoutPath, ['rev-parse', '--verify', '--quiet', 'HEAD'])
  if (commit.status !== 0) return undefined
  const sha = commit.stdout.trim()
  if (sha.length === 0) return undefined
  const subject = commitSubjects(checkoutPath, [sha]).get(sha)
  return subject === undefined
    ? { kind: 'detached', commit: sha }
    : { kind: 'detached', commit: sha, subject }
}

export type ManagedWorktreePlan =
  | { readonly mode: 'detached'; readonly commit: string }
  | { readonly mode: 'branch'; readonly branch: string; readonly commit: string }
  | { readonly mode: 'new-branch'; readonly branch: string; readonly commit: string }

const SAFE_BRANCH_NAME =
  /^(?!\/)(?!.*\/\/)(?!.*\.\.)(?!.*\/\.)(?!.*\.$)[A-Za-z0-9][A-Za-z0-9._/-]*$/

const isSafeBranchName = (name: string): boolean =>
  SAFE_BRANCH_NAME.test(name) &&
  !name.endsWith('/') &&
  !name.split('/').some(part => part.endsWith('.lock'))

const assertValidBranchName = (repositoryPath: string, name: string, label: string): void => {
  if (name.length === 0 || name.includes('\0') || name.startsWith('-') || name === 'HEAD')
    invalid(`Invalid ${label} name: ${name}`)
  if (isSafeBranchName(name)) return
  const checked = gitResult(repositoryPath, ['check-ref-format', '--branch', name])
  if (checked.status !== 0 || checked.stdout.trim() !== name)
    invalid(`Invalid ${label} name: ${name}`)
  const refChecked = gitResult(repositoryPath, ['check-ref-format', `refs/heads/${name}`])
  if (refChecked.status !== 0) invalid(`Invalid ${label} name: ${name}`)
}

const checkedOutBranchPath = (repositoryPath: string, branch: string): string | undefined => {
  for (const entry of listedWorktrees(repositoryPath).split('\0\0')) {
    const fields = entry.split('\0')
    const rawPath = fields.find(field => field.startsWith('worktree '))?.slice('worktree '.length)
    const head = listedHead(fields)
    if (rawPath === undefined || head === undefined) continue
    if (head.kind !== 'branch' || head.name !== branch) continue
    try {
      return realpathSync(rawPath)
    } catch {
      return rawPath
    }
  }
  return undefined
}

const localBranchNames = (repositoryPath: string): readonly string[] => {
  const listed = gitResult(repositoryPath, [
    'for-each-ref',
    '--format=%(refname:lstrip=2)',
    'refs/heads',
  ])
  if (listed.status !== 0)
    throw gitBlocked(`Git could not list local branches: ${failureText(listed)}`)
  return listed.stdout.split('\n').filter(line => line.length > 0)
}

const resolveCommitRef = (repositoryPath: string, ref: string, label: string): string => {
  if (ref.length === 0 || ref.includes('\0') || ref.startsWith('-'))
    invalid(`Invalid ${label}: ${ref}`)
  const resolved = gitResult(repositoryPath, [
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${ref}^{commit}`,
  ])
  if (resolved.status !== 0) invalid(`Cannot resolve ${label}: ${ref}`)
  const sha = resolved.stdout.trim()
  if (sha.length === 0) invalid(`Cannot resolve ${label}: ${ref}`)
  return sha
}

export const resolveIsolatePlan = (
  source: GitWorkspace,
  target: IsolateTarget | undefined
): ManagedWorktreePlan => {
  if (target?.branch !== undefined && (target.newBranch !== undefined || target.from !== undefined))
    invalid('Cannot combine branch with newBranch or from')
  if (target?.branch !== undefined) {
    assertValidBranchName(source.path, target.branch, 'branch')
    const resolved = gitResult(source.path, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `refs/heads/${target.branch}^{commit}`,
    ])
    if (resolved.status !== 0)
      invalid(
        `Local branch does not exist: ${target.branch}. Use newBranch to create it, or pass from with a commit or remote ref.`
      )
    const commit = resolved.stdout.trim()
    if (commit.length === 0) invalid(`Cannot resolve local branch: ${target.branch}`)
    const checkedOutAt = checkedOutBranchPath(source.path, target.branch)
    if (checkedOutAt !== undefined)
      throw gitBlocked(
        `Branch ${target.branch} is already checked out at ${checkedOutAt}. Omit branch for a detached worktree, or pass newBranch with from.`
      )
    return { mode: 'branch', branch: target.branch, commit }
  }
  if (target?.newBranch !== undefined) {
    assertValidBranchName(source.path, target.newBranch, 'newBranch')
    for (const existing of localBranchNames(source.path)) {
      if (existing === target.newBranch)
        invalid(
          `Branch ${target.newBranch} already exists. Pass branch: "${target.newBranch}" to check it out, or choose another newBranch name.`
        )
      if (
        existing.startsWith(`${target.newBranch}/`) ||
        target.newBranch.startsWith(`${existing}/`)
      )
        invalid(
          `Branch name ${target.newBranch} conflicts with existing branch ${existing}. Choose another newBranch name.`
        )
    }
    const commit =
      target.from === undefined
        ? currentCommit(source)
        : resolveCommitRef(source.path, target.from, 'start ref')
    return { mode: 'new-branch', branch: target.newBranch, commit }
  }
  if (target?.from !== undefined)
    return { mode: 'detached', commit: resolveCommitRef(source.path, target.from, 'start ref') }
  return { mode: 'detached', commit: currentCommit(source) }
}

const verifyCreatedWorktreeFast = (
  source: GitWorkspace,
  destination: string,
  plan: ManagedWorktreePlan
): { readonly git: GitWorkspace; readonly head: WorkspaceHead } | undefined => {
  const resolvedDest = resolve(destination)
  const dirs = resolveGitDirs(resolvedDest)
  if (dirs === undefined || dirs.commonPath !== source.commonPath) return undefined
  if (native().verifyGitWorkspaceLinks(resolvedDest, source.commonPath, dirs.gitAdminPath) === null)
    return undefined
  const directHead = readDirectHead(dirs.gitAdminPath)
  if (directHead === undefined) return undefined
  const gitWorkspace: GitWorkspace = {
    path: resolvedDest,
    commonPath: source.commonPath,
    gitAdminPath: dirs.gitAdminPath,
    objectFormat: source.objectFormat,
    head: plan.commit,
  }
  if (plan.mode === 'detached') {
    if (directHead.kind !== 'detached' || directHead.commit !== plan.commit) return undefined
    return { git: gitWorkspace, head: { kind: 'detached', commit: plan.commit } }
  }
  const expectedRef = `${BRANCH_PREFIX}${plan.branch}`
  if (directHead.kind !== 'branch' || directHead.ref !== expectedRef) return undefined
  if (resolveDirectBranchRef(source.commonPath, expectedRef) !== plan.commit) return undefined
  return { git: gitWorkspace, head: { kind: 'branch', name: plan.branch } }
}

export const addManagedWorktree = (
  source: GitWorkspace,
  destination: string,
  plan: ManagedWorktreePlan
): { readonly git: GitWorkspace; readonly head: WorkspaceHead } => {
  if (!isAbsolute(destination) || basename(destination).length === 0)
    throw gitBlocked('Managed worktree destination must be an absolute path')
  switch (plan.mode) {
    case 'detached':
      git(source.path, [
        '-c',
        'checkout.workers=6',
        'worktree',
        'add',
        '--detach',
        destination,
        plan.commit,
      ])
      break
    case 'branch':
      git(source.path, ['-c', 'checkout.workers=6', 'worktree', 'add', destination, plan.branch])
      break
    case 'new-branch':
      git(source.path, [
        '-c',
        'checkout.workers=6',
        'worktree',
        'add',
        '-b',
        plan.branch,
        destination,
        plan.commit,
      ])
      break
  }
  const fast = verifyCreatedWorktreeFast(source, destination, plan)
  if (fast !== undefined) return fast
  const created = canonicalGitWorkspace(destination)
  if (
    created.path !== resolve(destination) ||
    created.commonPath !== source.commonPath ||
    created.objectFormat !== source.objectFormat ||
    created.head !== plan.commit
  )
    throw gitBlocked(`Git created a different worktree than requested: ${destination}`)
  if (plan.mode !== 'detached') {
    const actualRef = git(destination, ['symbolic-ref', 'HEAD']).trim()
    const expectedRef = `${BRANCH_PREFIX}${plan.branch}`
    if (actualRef !== expectedRef)
      throw gitBlocked(`Git checked out ${actualRef || 'detached HEAD'} instead of ${expectedRef}`)
    return { git: created, head: { kind: 'branch', name: plan.branch } }
  }
  return { git: created, head: { kind: 'detached', commit: plan.commit } }
}
