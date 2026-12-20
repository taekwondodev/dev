import { mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import {
  acquireExclusiveLock,
  CoordinationError,
  holdExistingInstallationForRemoval,
} from '../core/lock-file.ts'
import type { WorkspaceAuthority } from './authority.ts'
import { blocked, requireReview, WorkspaceError, type WorkspaceId } from './domain.ts'
import { acquireStructureGate, type GateRelease } from './runtime-coordination.ts'
import { canonicalGitWorkspace, gitResult, symbolicBranch, type GitWorkspace } from './git.ts'
import { canonicalPathSlot } from './paths.ts'
import { lstatIfExists } from './platform.ts'

export const upgradeBranch = /^chore\/upgrade-\d{4}-\d{2}-\d{2}(?:-\d+)?$/
export const UPGRADE_LOCK_NAME = 'upgrade.lock'

export const isUpgradeStagingWorktree = (git: Pick<GitWorkspace, 'path' | 'commonPath'>): boolean =>
  basename(git.commonPath) === '.git' &&
  git.path === join(dirname(git.commonPath), '.dev', 'upgrade', 'worktree')

const git = (checkout: string, args: readonly string[]): string => {
  const result = gitResult(checkout, args)
  if (result.status !== 0)
    blocked(`Upgrade cleanup Git ${args.join(' ')} failed: ${result.stderr.trim()}`)
  return result.stdout.trimEnd()
}

const removeStagingEntry = (path: string, label: string): boolean => {
  const info = lstatIfExists(path)
  if (info === undefined) return false
  if (info.isSymbolicLink()) requireReview(`${label} is a symbolic link: ${path}`)
  rmSync(path, { recursive: true, force: true })
  return true
}

const removeCandidate = (candidate: string): string =>
  removeStagingEntry(candidate, 'Prepared Pi path')
    ? 'Removed the Pi release prepared by npm run pi:update.\n'
    : ''

const removeDossierFiles = (upgradeDir: string): void => {
  const info = lstatIfExists(upgradeDir)
  if (info === undefined || !info.isDirectory() || info.isSymbolicLink()) return
  for (const entry of readdirSync(upgradeDir)) {
    if (entry === UPGRADE_LOCK_NAME || entry === 'worktree') continue
    removeStagingEntry(join(upgradeDir, entry), 'Upgrade staging path')
  }
}

export interface UpgradeWorktreeClaim {
  readonly installation: string
  readonly source: GitWorkspace
  readonly repo: WorkspaceId
  readonly upgradeDir: string
  readonly path: string
  readonly structure: () => GateRelease
  readonly release: GateRelease
}

const whenBusy = <A>(acquire: () => A, message: string): A => {
  try {
    return acquire()
  } catch (cause) {
    if (
      (cause instanceof WorkspaceError && cause.outcome === 'blocked') ||
      cause instanceof CoordinationError
    )
      blocked(message)
    throw cause
  }
}

export const claimUpgradeWorktree = (
  authority: WorkspaceAuthority,
  installation: string
): UpgradeWorktreeClaim => {
  const root = realpathSync.native(installation)
  const dotDev = join(root, '.dev')
  const upgradeDir = join(dotDev, 'upgrade')
  for (const directory of [dotDev, upgradeDir]) {
    const info = lstatIfExists(directory)
    if (info !== undefined && !info.isDirectory())
      requireReview(`Upgrade worktree path is not canonical: ${directory}`)
  }
  const path = join(upgradeDir, 'worktree')
  mkdirSync(upgradeDir, { recursive: true, mode: 0o700 })
  if (canonicalPathSlot(path) !== path)
    requireReview(`Upgrade worktree path is not canonical: ${path}`)
  const source = canonicalGitWorkspace(root)
  const repo = authority.registerRepository(source)
  const lockPath = join(upgradeDir, UPGRADE_LOCK_NAME)
  const release = whenBusy(
    () =>
      acquireExclusiveLock(
        lockPath,
        `The upgrade worktree ${path} is in use by npm run pi:update or npm run update. Let that command finish, then retry.`
      ),
    `The upgrade worktree ${path} is in use by npm run pi:update or npm run update. Let that command finish, then retry.`
  )
  return {
    installation: root,
    source,
    repo,
    upgradeDir,
    path,
    structure: () =>
      whenBusy(
        () => acquireStructureGate(authority.paths, source, repo),
        `Another dev operation is creating or removing a worktree of ${source.commonPath}. Retry in a moment.`
      ),
    release,
  }
}

export const cleanupUpgradeWorkspace = (
  claim: UpgradeWorktreeClaim,
  piCandidate: string
): string => {
  const { source } = claim
  if (
    source.path !== claim.installation ||
    source.gitAdminPath !== source.commonPath ||
    symbolicBranch(source.path) !== 'refs/heads/main'
  )
    return 'Upgrade cleanup skipped: run npm run update from the main installation checkout on main.\n'
  const removedWorktree = removeUpgradeWorktree(claim)
  const removedCandidate = removeCandidate(piCandidate)
  removeDossierFiles(claim.upgradeDir)
  return removedWorktree + removedCandidate
}

const removeUpgradeWorktree = ({
  source,
  path,
  structure: acquireStructure,
}: UpgradeWorktreeClaim): string => {
  const releaseInstallation = whenBusy(
    () => holdExistingInstallationForRemoval(path),
    `The upgrade worktree ${path} is in use by a dev session or maintenance process. Stop that process, then retry.`
  )
  try {
    const structure = acquireStructure()
    try {
      const entry = git(source.path, ['worktree', 'list', '--porcelain', '-z'])
        .split('\0\0')
        .map(value => value.split('\0'))
        .find(fields =>
          fields.some(field => {
            if (!field.startsWith('worktree ')) return false
            const listed = field.slice('worktree '.length)
            if (listed === path) return true
            try {
              return realpathSync.native(listed) === path
            } catch {
              return false
            }
          })
        )
      const branch = entry
        ?.find(field => field.startsWith('branch refs/heads/'))
        ?.slice('branch refs/heads/'.length)
      if (branch !== undefined && !upgradeBranch.test(branch))
        requireReview(`Upgrade worktree has an unexpected branch: ${branch}`)
      if (lstatIfExists(path) !== undefined) {
        const actual = canonicalGitWorkspace(path)
        if (actual.path !== path || actual.commonPath !== source.commonPath)
          requireReview(`Upgrade worktree identity changed: ${path}`)
        if (entry === undefined)
          requireReview(`Upgrade worktree is not registered with Git: ${path}`)
      }
      if (entry !== undefined) git(source.path, ['worktree', 'remove', '--force', '--', path])
      if (lstatIfExists(path) !== undefined)
        requireReview(`Upgrade worktree remains after removal: ${path}`)
      if (branch !== undefined) git(source.path, ['branch', '--delete', '--force', '--', branch])
      return entry === undefined
        ? ''
        : `Removed upgrade worktree${branch === undefined ? '' : ` and local branch ${branch}`}.\n`
    } finally {
      structure()
    }
  } finally {
    releaseInstallation()
  }
}
