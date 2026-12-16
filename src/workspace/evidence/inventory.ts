import type { EvidenceVerdict } from '../domain.ts'
import {
  ancestry,
  ancestryAsync,
  hasCommit,
  hasCommits,
  isShallowRepository,
  remoteUrl,
  submodulePathsAsync,
  worktreeStatusAsync,
  type Ancestry,
  type TrackedChange,
} from '../git.ts'

export interface CheckoutResidue {
  readonly tracked: readonly TrackedChange[]
  readonly untracked: readonly string[]
}
export interface Inventory extends CheckoutResidue {
  readonly head: string | undefined
  readonly submodules: readonly string[]
}

export const readPreExistingResidueAsync = (checkout: string): Promise<CheckoutResidue> =>
  worktreeStatusAsync(checkout)

export const readInventoryAsync = async (
  checkout: string,
  head: string | undefined
): Promise<Inventory> => {
  const [status, submodules] = await Promise.all([
    worktreeStatusAsync(checkout),
    submodulePathsAsync(checkout),
  ])
  return {
    head,
    tracked: status.tracked,
    untracked: status.untracked,
    submodules,
  }
}

export interface GitObservationCache {
  readonly markCommitPresent: (commonPath: string, sha: string) => void
  readonly prefetchCommits: (commonPath: string, checkout: string, shas: readonly string[]) => void
  readonly hasCommit: (commonPath: string, checkout: string, sha: string) => boolean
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
  readonly remoteUrl: (commonPath: string, checkout: string, remote: string) => string | undefined
  readonly withoutRemotes: () => GitObservationCache
}

interface RepoObservationBucket {
  readonly commits: Map<string, boolean>
  readonly ancestry: Map<string, Ancestry>
  readonly remotes: Map<string, string | undefined>
  shallow: boolean | undefined
}

export const createGitObservationCache = (): GitObservationCache => {
  const repos = new Map<string, RepoObservationBucket>()
  const bucketOf = (commonPath: string): RepoObservationBucket => {
    let bucket = repos.get(commonPath)
    if (bucket === undefined) {
      bucket = {
        commits: new Map(),
        ancestry: new Map(),
        remotes: new Map(),
        shallow: undefined,
      }
      repos.set(commonPath, bucket)
    }
    return bucket
  }
  const baseCache = {
    markCommitPresent: (commonPath: string, sha: string) => {
      if (sha.length > 0) bucketOf(commonPath).commits.set(sha, true)
    },
    prefetchCommits: (commonPath: string, checkout: string, shas: readonly string[]) => {
      const bucket = bucketOf(commonPath)
      const missing = shas.filter(sha => sha.length > 0 && !bucket.commits.has(sha))
      if (missing.length === 0) return
      for (const [sha, present] of hasCommits(checkout, missing)) bucket.commits.set(sha, present)
    },
    hasCommit: (commonPath: string, checkout: string, sha: string) => {
      const bucket = bucketOf(commonPath)
      const known = bucket.commits.get(sha)
      if (known !== undefined) return known
      const present = hasCommit(checkout, sha)
      bucket.commits.set(sha, present)
      return present
    },
    ancestry: (commonPath: string, checkout: string, ancestor: string, descendant: string) => {
      if (ancestor === descendant) return 'ancestor' as const
      const bucket = bucketOf(commonPath)
      const key = `${ancestor}\0${descendant}`
      const known = bucket.ancestry.get(key)
      if (known !== undefined) return known
      const result = ancestry(checkout, ancestor, descendant)
      if (typeof result === 'string') bucket.ancestry.set(key, result)
      return result
    },
    ancestryAsync: async (
      commonPath: string,
      checkout: string,
      ancestor: string,
      descendant: string
    ) => {
      if (ancestor === descendant) return 'ancestor' as const
      const bucket = bucketOf(commonPath)
      const key = `${ancestor}\0${descendant}`
      const known = bucket.ancestry.get(key)
      if (known !== undefined) return known
      const result = await ancestryAsync(checkout, ancestor, descendant)
      if (typeof result === 'string') bucket.ancestry.set(key, result)
      return result
    },
    isShallow: (commonPath: string, checkout: string) => {
      const bucket = bucketOf(commonPath)
      bucket.shallow ??= isShallowRepository(checkout, commonPath)
      return bucket.shallow
    },
  }
  const cacheWithoutRemotes: GitObservationCache = {
    ...baseCache,
    remoteUrl: (commonPath, checkout, remote) => remoteUrl(checkout, remote, commonPath),
    withoutRemotes: () => cacheWithoutRemotes,
  }
  return {
    ...baseCache,
    remoteUrl: (commonPath, checkout, remote) => {
      const bucket = bucketOf(commonPath)
      const key = `${checkout}\0${remote}`
      if (bucket.remotes.has(key)) return bucket.remotes.get(key)
      const url = remoteUrl(checkout, remote, commonPath)
      bucket.remotes.set(key, url)
      return url
    },
    withoutRemotes: () => cacheWithoutRemotes,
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
      invalid.push(`Nested Git repository blocks cleanup: ${change.path}/`)
    }
  }
  for (const submodule of inventory.submodules) {
    if (reportedSubmodules.has(submodule)) continue
    blocking += 1
    invalid.push(`Nested Git repository blocks cleanup: ${submodule}/`)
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
