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
