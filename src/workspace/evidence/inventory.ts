import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { hasErrorCode } from '../../core/error-text.ts'
import type { EvidenceVerdict } from '../domain.ts'
import {
  ancestry,
  ancestryAsync,
  isShallowRepository,
  localOriginHead,
  resolveLocalRef,
  submodulePathsAsync,
  worktreeStatusAsync,
  type Ancestry,
  type TrackedChange,
} from '../git.ts'

export interface CheckoutResidue {
  readonly tracked: readonly TrackedChange[]
  readonly untracked: readonly string[]
}

export type SubmoduleMount = 'absent' | 'empty' | 'occupied' | 'unreadable'

export interface TrackedSubmodule {
  readonly path: string
  readonly mount: SubmoduleMount
}

export interface Inventory extends CheckoutResidue {
  readonly head: string | undefined
  readonly submodules: readonly TrackedSubmodule[]
  readonly submoduleRepositories: 'absent' | 'present' | 'unreadable'
}

const submoduleRepositoriesIn = async (
  gitAdminPath: string
): Promise<Inventory['submoduleRepositories']> => {
  try {
    await lstat(join(gitAdminPath, 'modules'))
    return 'present'
  } catch (cause) {
    return hasErrorCode(cause, 'ENOENT') ? 'absent' : 'unreadable'
  }
}

const submoduleMount = async (checkout: string, path: string): Promise<SubmoduleMount> => {
  const mountpoint = join(checkout, path)
  try {
    const info = await lstat(mountpoint)
    if (!info.isDirectory()) return 'occupied'
    return (await readdir(mountpoint)).length === 0 ? 'empty' : 'occupied'
  } catch (cause) {
    return hasErrorCode(cause, 'ENOENT') ? 'absent' : 'unreadable'
  }
}

export const readPreExistingResidueAsync = (checkout: string): Promise<CheckoutResidue> =>
  worktreeStatusAsync(checkout)

export const readInventoryAsync = async (
  checkout: string,
  gitAdminPath: string,
  head: string | undefined
): Promise<Inventory> => {
  const [status, paths, submoduleRepositories] = await Promise.all([
    worktreeStatusAsync(checkout),
    submodulePathsAsync(checkout),
    submoduleRepositoriesIn(gitAdminPath),
  ])
  const submodules = await Promise.all(
    paths.map(async path => ({ path, mount: await submoduleMount(checkout, path) }))
  )
  return {
    head,
    tracked: status.tracked,
    untracked: status.untracked,
    submodules,
    submoduleRepositories,
  }
}

export interface GitObservationCache {
  readonly ancestry: (
    commonPath: string,
    checkout: string,
    ancestor: string,
    descendant: string
  ) => Ancestry
  readonly ancestryAsync: (
    commonPath: string,
    checkout: string,
    ancestor: string,
    descendant: string
  ) => Promise<Ancestry>
  readonly isShallow: (commonPath: string, checkout: string) => boolean
  readonly originHead: (commonPath: string, checkout: string) => string | undefined
  readonly localRef: (commonPath: string, checkout: string, ref: string) => string | undefined
}

interface RepoObservationBucket {
  readonly ancestry: Map<string, Ancestry>
  readonly refs: Map<string, string | null>
  shallow: boolean | undefined
  originHead: string | null | undefined
}

export const createGitObservationCache = (): GitObservationCache => {
  const repos = new Map<string, RepoObservationBucket>()
  const bucketOf = (commonPath: string): RepoObservationBucket => {
    let bucket = repos.get(commonPath)
    if (bucket === undefined) {
      bucket = { ancestry: new Map(), refs: new Map(), shallow: undefined, originHead: undefined }
      repos.set(commonPath, bucket)
    }
    return bucket
  }
  return {
    ancestry: (commonPath, checkout, ancestor, descendant) => {
      if (ancestor === descendant) return 'ancestor'
      const bucket = bucketOf(commonPath)
      const key = `${ancestor}\0${descendant}`
      const known = bucket.ancestry.get(key)
      if (known !== undefined) return known
      const result = ancestry(checkout, ancestor, descendant)
      if (typeof result === 'string') bucket.ancestry.set(key, result)
      return result
    },
    ancestryAsync: async (commonPath, checkout, ancestor, descendant) => {
      if (ancestor === descendant) return 'ancestor'
      const bucket = bucketOf(commonPath)
      const key = `${ancestor}\0${descendant}`
      const known = bucket.ancestry.get(key)
      if (known !== undefined) return known
      const result = await ancestryAsync(checkout, ancestor, descendant)
      if (typeof result === 'string') bucket.ancestry.set(key, result)
      return result
    },
    isShallow: (commonPath, checkout) => {
      const bucket = bucketOf(commonPath)
      bucket.shallow ??= isShallowRepository(checkout, commonPath)
      return bucket.shallow
    },
    originHead: (commonPath, checkout) => {
      const bucket = bucketOf(commonPath)
      if (bucket.originHead === undefined)
        bucket.originHead = localOriginHead(checkout, commonPath) ?? null
      return bucket.originHead ?? undefined
    },
    localRef: (commonPath, checkout, ref) => {
      const bucket = bucketOf(commonPath)
      const known = bucket.refs.get(ref)
      if (known !== undefined) return known ?? undefined
      let resolved: string | undefined
      try {
        resolved = resolveLocalRef(checkout, ref, commonPath)
      } catch {
        return undefined
      }
      bucket.refs.set(ref, resolved ?? null)
      return resolved
    },
  }
}

export interface InventoryVerdict {
  readonly verdict: EvidenceVerdict
  readonly reasons: readonly string[]
  readonly inventory: Inventory
  readonly counts: {
    readonly trackedChanges: number
    readonly files: number
    readonly disposable: number
    readonly blocking: number
  }
}

export const verifyInventory = (inventory: Inventory): InventoryVerdict => {
  const invalid: string[] = []
  let blocking = 0
  const reportedSubmodules = new Set<string>()
  for (const change of inventory.tracked) {
    if (change.kind === 'conflict') {
      blocking += 1
      invalid.push(`Unresolved conflict: ${change.path}`)
    } else if (change.kind === 'submodule') {
      reportedSubmodules.add(change.path)
      blocking += 1
      invalid.push(`Submodule change blocks cleanup: ${change.path}/`)
    }
  }
  for (const { path, mount } of inventory.submodules) {
    if (reportedSubmodules.has(path) || mount === 'absent' || mount === 'empty') continue
    blocking += 1
    invalid.push(
      mount === 'unreadable'
        ? `Unreadable submodule path blocks cleanup: ${path}/`
        : `Initialized or non-empty submodule blocks cleanup: ${path}/`
    )
  }
  if (inventory.submoduleRepositories !== 'absent') {
    blocking += 1
    invalid.push(
      inventory.submoduleRepositories === 'present'
        ? 'Submodule repositories kept in the worktree Git directory block cleanup: modules/'
        : 'Unreadable worktree Git directory blocks cleanup: modules/'
    )
  }
  let disposable = 0
  for (const entry of inventory.untracked) {
    if (entry.endsWith('/')) {
      blocking += 1
      invalid.push(`Nested Git repository blocks cleanup: ${entry}`)
      continue
    }
    disposable += 1
  }
  return {
    verdict: invalid.length > 0 ? 'invalid' : 'valid',
    reasons: invalid,
    inventory,
    counts: {
      trackedChanges: inventory.tracked.length,
      files: inventory.untracked.length,
      disposable,
      blocking,
    },
  }
}
