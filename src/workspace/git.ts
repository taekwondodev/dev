import { existsSync, lstatSync, realpathSync, type BigIntStats } from 'node:fs'
import { execFile, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { errorText } from '../core/error-text.ts'
import { native } from '../core/native.ts'
import {
  invalid,
  requireReview,
  unavailable,
  WorkspaceError,
  type IsolateTarget,
  type WorkspaceHead,
} from './domain.ts'
import {
  GIT_TIMEOUT_MS,
  PATH_GIT,
  XCRUN_LAUNCHER,
  gitArguments,
  gitEnvironment,
  gitExecutable,
  resetIdentityGit,
  resolveDirectIdentityGit,
  selectedInEveryDirectory,
  setResolvedIdentityGit,
  type GitLauncher,
} from './git-env.ts'
import {
  BRANCH_PREFIX,
  MAX_PACKED_REFS_BYTES,
  readDirectHead,
  readDirectHeadCommit,
  readSmallRegularFile,
  resolveDirectBranchRef,
  resolveGitDirs,
} from './git-metadata.ts'

export {
  GIT_TIMEOUT_MS,
  gitArguments,
  gitEnvironment,
  gitExecutable,
  type GitLauncher,
} from './git-env.ts'
export {
  readDirectHead,
  readDirectHeadCommit,
  resolveGitDirs,
  type DirectHead,
} from './git-metadata.ts'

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

let fallbackFinderStarted = false
let fallbackFinderPath: string | undefined
let fallbackFinderDeveloperDir: string | undefined

export const resolveIdentityGit = (launcher: GitLauncher = XCRUN_LAUNCHER): void => {
  const currentPath = process.env.PATH
  const currentDeveloperDir = process.env.DEVELOPER_DIR
  if (launcher === XCRUN_LAUNCHER) {
    if (resolveDirectIdentityGit()) return
    if (
      fallbackFinderStarted &&
      fallbackFinderPath === currentPath &&
      fallbackFinderDeveloperDir === currentDeveloperDir
    )
      return
    fallbackFinderStarted = true
    fallbackFinderPath = currentPath
    fallbackFinderDeveloperDir = currentDeveloperDir
  }
  if (selectedInEveryDirectory(PATH_GIT) !== launcher.git) return
  execFile(
    launcher.finder,
    ['--find', PATH_GIT],
    { encoding: 'utf8', timeout: GIT_TIMEOUT_MS },
    (error, stdout) => {
      const found = stdout.trim()
      if (
        error === null &&
        isAbsolute(found) &&
        found !== launcher.git &&
        process.env.PATH === currentPath &&
        process.env.DEVELOPER_DIR === currentDeveloperDir
      ) {
        setResolvedIdentityGit(found, currentPath, currentDeveloperDir)
      }
    }
  ).unref()
}

export const gitResult = (cwd: string, args: readonly string[], input?: string): GitResult => {
  const executable = gitExecutable()
  if (executable === PATH_GIT) return completed(cwd, runGit(PATH_GIT, cwd, args, input))
  const result = runGit(executable, cwd, args, input)
  if (result.error === undefined || existsSync(executable)) return completed(cwd, result)
  resetIdentityGit()
  return completed(cwd, runGit(PATH_GIT, cwd, args, input))
}

const runGitAsync = (
  executable: string,
  cwd: string,
  args: readonly string[],
  input?: string
): Promise<
  | { readonly kind: 'ok'; readonly result: GitResult }
  | { readonly kind: 'error'; readonly error: Error }
> =>
  new Promise(resolveRun => {
    const child = execFile(
      executable,
      gitArguments(args),
      {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        timeout: GIT_TIMEOUT_MS,
        env: gitEnvironment(),
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolveRun({ kind: 'ok', result: { status: 0, stdout, stderr } })
          return
        }
        if (
          typeof error.code === 'number' &&
          !error.killed &&
          (error.signal === null || error.signal === undefined)
        ) {
          resolveRun({ kind: 'ok', result: { status: error.code, stdout, stderr } })
          return
        }
        if (error.signal !== null && error.signal !== undefined && !error.killed) {
          resolveRun({ kind: 'ok', result: { status: null, stdout, stderr } })
          return
        }
        resolveRun({ kind: 'error', error })
      }
    )
    if (input !== undefined) {
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(input)
    }
  })

export const gitResultAsync = async (
  cwd: string,
  args: readonly string[],
  input?: string
): Promise<GitResult> => {
  const executable = gitExecutable()
  const first = await runGitAsync(executable, cwd, args, input)
  if (first.kind === 'ok') return first.result
  if (executable !== PATH_GIT && !existsSync(executable)) {
    resetIdentityGit()
    const retry = await runGitAsync(PATH_GIT, cwd, args, input)
    if (retry.kind === 'ok') return retry.result
    throw gitBlocked(
      existsSync(cwd)
        ? `Cannot run Git: ${retry.error.message}`
        : `Directory does not exist: ${cwd}`
    )
  }
  throw gitBlocked(
    existsSync(cwd) ? `Cannot run Git: ${first.error.message}` : `Directory does not exist: ${cwd}`
  )
}

const gitAsync = async (cwd: string, args: readonly string[], input?: string): Promise<string> =>
  succeeded(args, await gitResultAsync(cwd, args, input))

interface StampedProbeEntry {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly result: boolean
}

const MAX_STAMPED_FILE_PROBES = 128
const stampedFileProbes = new Map<string, StampedProbeEntry>()

const probeRegularFileStamped = (
  kind: 'attr' | 'non-diff' | 'config',
  path: string,
  inspect: (content: string) => boolean
): boolean => {
  let info: BigIntStats
  try {
    info = lstatSync(path, { bigint: true })
  } catch (cause) {
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT')
      return false
    return true
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size > BigInt(MAX_PACKED_REFS_BYTES))
    return true
  const cacheKey = `${kind}\0${path}`
  const cached = stampedFileProbes.get(cacheKey)
  if (
    cached !== undefined &&
    cached.dev === info.dev &&
    cached.ino === info.ino &&
    cached.size === info.size &&
    cached.mtimeNs === info.mtimeNs &&
    cached.ctimeNs === info.ctimeNs
  )
    return cached.result
  const file = readSmallRegularFile(path, MAX_PACKED_REFS_BYTES)
  if (file.kind === 'missing') return false
  if (file.kind === 'unsafe') return true
  const result = inspect(file.content)
  if (stampedFileProbes.size >= MAX_STAMPED_FILE_PROBES) stampedFileProbes.clear()
  stampedFileProbes.set(cacheKey, {
    dev: info.dev,
    ino: info.ino,
    size: info.size,
    mtimeNs: info.mtimeNs,
    ctimeNs: info.ctimeNs,
    result,
  })
  return result
}

const fileHasAttributeRules = (path: string): boolean =>
  probeRegularFileStamped('attr', path, content => {
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim()
      if (line.length > 0 && !line.startsWith('#')) return true
    }
    return false
  })

const fileHasNonDiffAttributeRules = (path: string): boolean =>
  probeRegularFileStamped('non-diff', path, content => {
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim()
      if (line.length === 0 || line.startsWith('#')) continue
      if (!/^\S+(?:\s+diff=\S+)+$/.test(line)) return true
    }
    return false
  })

const configMayReferenceAttributes = (path: string): boolean =>
  probeRegularFileStamped('config', path, content =>
    /attributesfile|\[include|worktreeconfig/i.test(content)
  )

const hasExternalGitAttributes = (commonPath: string): boolean => {
  if (
    process.env.GIT_CONFIG !== undefined ||
    process.env.GIT_CONFIG_GLOBAL !== undefined ||
    process.env.GIT_CONFIG_SYSTEM !== undefined
  )
    return true
  if (fileHasAttributeRules(join(commonPath, 'info', 'attributes'))) return true
  if (configMayReferenceAttributes(join(commonPath, 'config'))) return true
  const executable = gitExecutable()
  const resolvedBin = executable === PATH_GIT ? selectedInEveryDirectory(PATH_GIT) : executable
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

const assertRealDirectory = (path: string): void => {
  let stat: BigIntStats
  try {
    stat = lstatSync(path, { bigint: true })
  } catch (cause) {
    return unavailable(`Cannot inspect directory ${path}: ${errorText(cause)}`)
  }
  if (!stat.isDirectory() || stat.isSymbolicLink())
    requireReview(`Checkout path is not a real directory: ${path}`)
}

const NON_STANDARD_GIT_CONFIG =
  /\b(?:include|includeif|objectformat|refstorage|worktree|worktreeconfig)\b|\bbare\b(?!\s*=\s*false\b)/i

const tryDescribeCheckoutDirect = (cwd: string): GitWorkspace | undefined => {
  let current: string
  try {
    current = realpathSync.native(cwd)
    if (!lstatSync(current).isDirectory()) return undefined
  } catch {
    return undefined
  }
  const segments = current.split('/')
  if (segments.includes('.git')) return undefined

  let dir = current
  for (;;) {
    const dotGit = join(dir, '.git')
    if (existsSync(dotGit)) {
      const dirs = resolveGitDirs(dir)
      if (dirs === undefined) return undefined
      const configFile = readSmallRegularFile(join(dirs.commonPath, 'config'))
      if (configFile.kind !== 'ok' || NON_STANDARD_GIT_CONFIG.test(configFile.content))
        return undefined
      const head = readDirectHeadCommit(dir, dirs.gitAdminPath, dirs.commonPath)
      if (head === undefined || head.length !== 40) return undefined
      if (dir.includes('\n') || dirs.commonPath.includes('\n') || dirs.gitAdminPath.includes('\n'))
        return undefined
      const workspace = decodeGitWorkspace({
        path: dir,
        commonPath: dirs.commonPath,
        gitAdminPath: dirs.gitAdminPath,
        objectFormat: 'sha1',
        head,
      })
      return Option.isSome(workspace) ? workspace.value : undefined
    }
    if (existsSync(join(dir, 'HEAD')) && existsSync(join(dir, 'objects'))) return undefined
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

export const canonicalGitWorkspace = (cwd: string): GitWorkspace => {
  if (!isAbsolute(cwd)) throw gitBlocked(`Checkout cwd must be absolute: ${cwd}`)
  const direct = tryDescribeCheckoutDirect(cwd)
  if (direct !== undefined) return direct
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
  assertRealDirectory(checkout)
  assertRealDirectory(common)
  if (admin !== common) assertRealDirectory(admin)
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

const MAX_CLEAN_COMMIT_TREES = 256
const cleanCommitTrees = new Set<string>()

export const assertManagedCheckoutSupported = (source: GitWorkspace, commit: string): void => {
  const treeKey = `${source.commonPath}\0${commit}`
  if (cleanCommitTrees.has(treeKey) && !hasExternalGitAttributes(source.commonPath)) return
  const trackedPaths = git(source.path, ['ls-tree', '-r', '--name-only', '-z', commit])
  if (trackedPaths.length === 0) return
  const hasTreeAttributes =
    trackedPaths.startsWith('.gitattributes\0') ||
    trackedPaths.includes('\0.gitattributes\0') ||
    trackedPaths.includes('/.gitattributes\0')
  if (!hasTreeAttributes) {
    if (cleanCommitTrees.size >= MAX_CLEAN_COMMIT_TREES) cleanCommitTrees.clear()
    cleanCommitTrees.add(treeKey)
    if (!hasExternalGitAttributes(source.commonPath)) return
  }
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
export interface IndexPathsOptions {
  readonly gitAdminPath?: string
  readonly commonPath?: string
  readonly objectFormat?: string
}

const inferIndexHashBytes = (commonPath: string, objectFormat?: string): number | undefined => {
  if (objectFormat === 'sha1') return 20
  if (objectFormat === 'sha256') return 32
  if (objectFormat !== undefined) return undefined
  const config = readSmallRegularFile(join(commonPath, 'config'), MAX_PACKED_REFS_BYTES)
  if (config.kind !== 'ok') return undefined
  if (!/objectformat/i.test(config.content)) return 20
  if (/^\s*objectformat\s*=\s*sha256\s*$/im.test(config.content)) return 32
  if (/^\s*objectformat\s*=\s*sha1\s*$/im.test(config.content)) return 20
  return undefined
}

export const indexPaths = (checkout: string, options?: IndexPathsOptions): readonly string[] => {
  const dirs =
    options?.gitAdminPath !== undefined && options?.commonPath !== undefined
      ? { gitAdminPath: options.gitAdminPath, commonPath: options.commonPath }
      : resolveGitDirs(checkout)
  if (dirs !== undefined) {
    const hashBytes = inferIndexHashBytes(dirs.commonPath, options?.objectFormat)
    if (hashBytes !== undefined) {
      const direct = native().readGitIndexPaths(join(dirs.gitAdminPath, 'index'), hashBytes)
      if (direct !== null) return direct
    }
  }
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

const worktreeStatusArgs = (options?: { readonly includeIgnored?: boolean }): readonly string[] => [
  'status',
  '--porcelain=v2',
  '-z',
  '--untracked-files=all',
  options?.includeIgnored === false ? '--ignored=no' : '--ignored=traditional',
  '--ignore-submodules=none',
]

export const worktreeStatus = (
  checkout: string,
  options?: { readonly includeIgnored?: boolean }
): WorktreeStatus => parsePorcelainV2(git(checkout, worktreeStatusArgs(options)))

export const worktreeStatusAsync = async (
  checkout: string,
  options?: { readonly includeIgnored?: boolean }
): Promise<WorktreeStatus> =>
  parsePorcelainV2(await gitAsync(checkout, worktreeStatusArgs(options)))

export const changedFileCount = (checkout: string): number => {
  const { tracked, untracked } = worktreeStatus(checkout, { includeIgnored: false })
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

const SECTION_HEADER = /^\[([^\]]+)\]$/
const REMOTE_SECTION = /^remote\s+"([^"\\]+)"$/i

const readDirectRemoteUrl = (
  commonPath: string,
  remote: string
): { readonly found: true; readonly url: string | undefined } | { readonly found: false } => {
  if (
    process.env.GIT_CONFIG !== undefined ||
    process.env.GIT_CONFIG_GLOBAL !== undefined ||
    process.env.GIT_CONFIG_SYSTEM !== undefined
  )
    return { found: false }
  const config = readSmallRegularFile(join(commonPath, 'config'), MAX_PACKED_REFS_BYTES)
  if (config.kind !== 'ok') return { found: false }
  if (/\[include|worktreeconfig|insteadof/i.test(config.content)) return { found: false }
  let inTarget = false
  let value: string | undefined
  for (const rawLine of config.content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) continue
    if (line.endsWith('\\')) return { found: false }
    if (line.startsWith('[')) {
      const section = SECTION_HEADER.exec(line)
      if (section === null) return { found: false }
      const header = section[1]?.trim() ?? ''
      if (/^remote(?:\s|\.)/i.test(header)) {
        const remoteMatch = REMOTE_SECTION.exec(header)
        if (remoteMatch === null) return { found: false }
        inTarget = remoteMatch[1] === remote
      } else {
        inTarget = false
      }
      continue
    }
    if (!inTarget) continue
    const eq = line.indexOf('=')
    if (eq === -1) return { found: false }
    const key = line.slice(0, eq).trim().toLowerCase()
    if (key !== 'url') continue
    if (value !== undefined) return { found: false }
    const rawValue = line.slice(eq + 1).trim()
    if (
      rawValue.length === 0 ||
      rawValue.includes('"') ||
      rawValue.includes('\\') ||
      rawValue.includes('#') ||
      rawValue.includes(';')
    )
      return { found: false }
    value = rawValue
  }
  return { found: true, url: value }
}

export const remoteUrl = (
  checkout: string,
  remote: string,
  commonPath?: string
): string | undefined => {
  const common = commonPath ?? resolveGitDirs(checkout)?.commonPath
  if (common !== undefined) {
    const direct = readDirectRemoteUrl(common, remote)
    if (direct.found) return direct.url
  }
  const result = gitResult(checkout, ['config', '--get', `remote.${remote}.url`])
  if (result.status === 0) return result.stdout.trim()
  if (result.status === 1) return undefined
  throw gitBlocked(`Cannot read remote ${remote}: ${failureText(result)}`)
}

export const remoteUrls = (checkout: string): readonly string[] => {
  const urls = new Set<string>()
  for (const line of git(checkout, ['remote', '-v']).split(/\r?\n/)) {
    const tab = line.indexOf('\t')
    if (tab === -1) continue
    const rest = line.slice(tab + 1)
    const suffix = rest.lastIndexOf(' (')
    const url = (suffix === -1 ? rest : rest.slice(0, suffix)).trim()
    if (url.length > 0) urls.add(url)
  }
  return [...urls]
}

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

export const isShallowRepository = (checkout: string, commonPath?: string): boolean => {
  const common = commonPath ?? resolveGitDirs(checkout)?.commonPath
  if (common !== undefined) {
    try {
      lstatSync(join(common, 'shallow'))
    } catch (cause) {
      if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT')
        return false
    }
  }
  return git(checkout, ['rev-parse', '--is-shallow-repository']) === 'true'
}

export const resolveLocalRef = (
  checkout: string,
  ref: string,
  commonPath?: string
): string | undefined => {
  if (ref.startsWith(BRANCH_PREFIX)) {
    const common = commonPath ?? resolveGitDirs(checkout)?.commonPath
    if (common !== undefined) {
      const direct = resolveDirectBranchRef(common, ref)
      if (direct !== undefined) return direct
    }
  }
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

export const hasCommits = (
  checkout: string,
  shas: readonly string[]
): ReadonlyMap<string, boolean> => {
  const unique = [...new Set(shas)]
  const map = new Map<string, boolean>()
  if (unique.length === 0) return map
  if (unique.length === 1) {
    const [only] = unique
    if (only !== undefined) map.set(only, hasCommit(checkout, only))
    return map
  }
  const result = gitResult(
    checkout,
    ['cat-file', '--batch-check=%(objecttype)'],
    unique.map(sha => `${sha}^{commit}\n`).join('')
  )
  if (result.status === 0) {
    const lines = result.stdout.replace(/\r?\n$/, '').split(/\r?\n/)
    if (lines.length === unique.length) {
      for (const [index, sha] of unique.entries()) {
        map.set(sha, lines[index] === 'commit')
      }
      return map
    }
  }
  for (const sha of unique) map.set(sha, hasCommit(checkout, sha))
  return map
}

export type Ancestry = 'ancestor' | 'not-ancestor' | { readonly error: string }
const interpretAncestry = (result: GitResult): Ancestry => {
  if (result.status === 0) return 'ancestor'
  if (result.status === 1) return 'not-ancestor'
  return { error: failureText(result) }
}

export const ancestry = (checkout: string, ancestor: string, descendant: string): Ancestry =>
  interpretAncestry(
    gitResult(checkout, ['merge-base', '--is-ancestor', ...operands(ancestor, descendant)])
  )

export const ancestryAsync = async (
  checkout: string,
  ancestor: string,
  descendant: string
): Promise<Ancestry> =>
  interpretAncestry(
    await gitResultAsync(checkout, [
      'merge-base',
      '--is-ancestor',
      ...operands(ancestor, descendant),
    ])
  )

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
      listed.push([realpathSync.native(path), head])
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
      return realpathSync.native(rawPath)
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
