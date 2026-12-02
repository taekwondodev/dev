import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { execFile, spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { errorText } from './error-text.ts'
import {
  invalid,
  WorkspaceError,
  type IsolateTarget,
  type WorkspaceHead,
} from './workspace-domain.ts'
import { FileIdentitySchema, observePhysicalIdentities } from './workspace-identity.ts'
import { GIT_TIMEOUT_MS, gitArguments, gitEnvironment } from './workspace-git-env.ts'

export { GIT_TIMEOUT_MS, gitArguments, gitEnvironment } from './workspace-git-env.ts'

const GitWorkspaceSchema = Schema.Struct({
  path: Schema.NonEmptyString,
  identity: FileIdentitySchema,
  identityDevice: Schema.NonEmptyString,
  commonPath: Schema.NonEmptyString,
  commonIdentity: FileIdentitySchema,
  commonDevice: Schema.NonEmptyString,
  gitAdminPath: Schema.NonEmptyString,
  gitAdminIdentity: FileIdentitySchema,
  gitAdminDevice: Schema.NonEmptyString,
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
  const [physical, commonPhysical, adminPhysical] = observePhysicalIdentities([
    checkout,
    common,
    admin,
  ])
  if (physical === undefined || commonPhysical === undefined || adminPhysical === undefined)
    throw gitBlocked(`Filesystem identity observation was incomplete for ${checkout}`)
  const workspace = decodeGitWorkspace({
    path: checkout,
    identity: physical.identity,
    identityDevice: physical.device,
    commonPath: common,
    commonIdentity: commonPhysical.identity,
    commonDevice: commonPhysical.device,
    gitAdminPath: admin,
    gitAdminIdentity: adminPhysical.identity,
    gitAdminDevice: adminPhysical.device,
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

export const assertUnfilteredIndex = (checkout: string, paths: readonly string[]): void => {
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

export const trackedChanges = (checkout: string): readonly TrackedChange[] => {
  const output = git(checkout, [
    'status',
    '--porcelain=v2',
    '-z',
    '--untracked-files=no',
    '--ignore-submodules=none',
  ])
  const fields = output.split('\0')
  const changes: TrackedChange[] = []
  for (let index = 0; index < fields.length; index += 1) {
    const line = fields[index] ?? ''
    if (line.length === 0) continue
    const [kind] = line
    if (kind === '1') changes.push({ path: line.split(' ').slice(8).join(' '), kind: 'changed' })
    else if (kind === '2') {
      changes.push({ path: line.split(' ').slice(9).join(' '), kind: 'renamed' })
      index += 1
    } else if (kind === 'u')
      changes.push({ path: line.split(' ').slice(10).join(' '), kind: 'conflict' })
    else if (kind !== '#') throw gitBlocked(`Unrecognized Git status entry: ${line}`)
  }
  return changes
}

const nulSeparated = (output: string): readonly string[] =>
  output.split('\0').filter(entry => entry.length > 0)

const untrackedFiles = (checkout: string): readonly string[] =>
  nulSeparated(git(checkout, ['ls-files', '--others', '--exclude-standard', '-z']))

export const untrackedPaths = (
  checkout: string
): { readonly untracked: readonly string[]; readonly ignored: readonly string[] } => ({
  untracked: untrackedFiles(checkout),
  ignored: nulSeparated(
    git(checkout, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'])
  ),
})

export const changedFileCount = (checkout: string): number =>
  trackedChanges(checkout).length + untrackedFiles(checkout).length

export const symbolicBranch = (checkout: string): string | undefined => {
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

export const removeWorktree = (repositoryPath: string, path: string): GitResult =>
  gitResult(repositoryPath, ['worktree', 'remove', '--force', '--', path])

export const checkoutHead = (checkoutPath: string): WorkspaceHead | undefined => {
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

const assertValidBranchName = (repositoryPath: string, name: string, label: string): void => {
  if (name.length === 0 || name.includes('\0') || name.startsWith('-') || name === 'HEAD')
    invalid(`Invalid ${label} name: ${name}`)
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
  const created = canonicalGitWorkspace(destination)
  if (
    created.path !== resolve(destination) ||
    created.commonPath !== source.commonPath ||
    created.commonDevice !== source.commonDevice ||
    created.commonIdentity.volumeUuid !== source.commonIdentity.volumeUuid ||
    created.commonIdentity.inode !== source.commonIdentity.inode ||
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

export const addDetachedWorktree = (
  source: GitWorkspace,
  destination: string,
  commit: string
): GitWorkspace => addManagedWorktree(source, destination, { mode: 'detached', commit }).git
