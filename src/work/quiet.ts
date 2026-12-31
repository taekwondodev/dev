import type { AttemptId } from './domain.ts'

export {
  QUIET_AFTER_MS,
  classifyQuietActivity,
  compactQuietStatus,
  extractRedirectTargets,
  formatQuietActivityLabel,
  makeActivityTracker,
  makeOutputFileTracker,
  quietMinuteBucket,
  readOutputFileTails,
  statRegularFile,
  watchQuiet,
  type FileStamp,
  type QuietActivity,
  type QuietClassification,
  type QuietCompactStatus,
  type QuietOutputFile,
  type QuietPollResult,
  type QuietSnapshot,
  type StaticCandidate,
  type StattedPath,
  type TrackedOutputFile,
} from '../core/quiet.ts'

const CACHE_WINDOW_MS = 5 * 60 * 1000

export type QuietChange =
  | {
      readonly kind: 'quiet'
      readonly id: AttemptId
      readonly taskId: string
      readonly since: number
    }
  | { readonly kind: 'resumed'; readonly id: AttemptId }

interface BranchEntry {
  readonly type: string
  readonly timestamp: string
  readonly message?: { readonly role: string }
}

const lastRequestAt = (branch: readonly BranchEntry[]): number | undefined => {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index]
    if (
      entry !== undefined &&
      (entry.type === 'usage' || (entry.type === 'message' && entry.message?.role === 'assistant'))
    ) {
      const at = Date.parse(entry.timestamp)
      if (!Number.isNaN(at)) return at
    }
  }
  return undefined
}

export const cacheWarm = (branch: readonly BranchEntry[], now: number): boolean => {
  const at = lastRequestAt(branch)
  return at !== undefined && now - at < CACHE_WINDOW_MS
}

export const cacheWarmFromSession = (
  sessions: {
    readonly getBranch: () => readonly BranchEntry[]
    readonly getLeafEntry?: () => (BranchEntry & { readonly parentId: string | null }) | undefined
    readonly getEntry?: (
      id: string
    ) => (BranchEntry & { readonly parentId: string | null }) | undefined
  },
  now: number
): boolean => {
  if (typeof sessions.getLeafEntry !== 'function' || typeof sessions.getEntry !== 'function')
    return cacheWarm(sessions.getBranch(), now)
  let entry = sessions.getLeafEntry()
  while (entry !== undefined) {
    if (
      entry.type === 'usage' ||
      (entry.type === 'message' && entry.message?.role === 'assistant')
    ) {
      const at = Date.parse(entry.timestamp)
      if (!Number.isNaN(at)) return now - at < CACHE_WINDOW_MS
    }
    entry = entry.parentId === null ? undefined : sessions.getEntry(entry.parentId)
  }
  return false
}

export const wakesForQuiet = (facts: {
  readonly streaming: boolean
  readonly idle: boolean
  readonly warm: boolean
  readonly canReactivate: boolean
}): boolean => !facts.streaming && facts.idle && facts.warm && facts.canReactivate

export interface QuietNotice {
  readonly taskId: string
  readonly since: number
  readonly reach: 'model' | 'user'
}

export type QuietEntry = readonly [AttemptId, QuietNotice]

export const makeQuietLedger = () => {
  const held = new Map<AttemptId, QuietNotice>()
  const reserved = new Map<AttemptId, QuietNotice>()
  const consumed = new Set<AttemptId>()
  const sending = new Set<AttemptId>()
  const isReserved = (id: AttemptId, notice: QuietNotice): boolean => reserved.get(id) === notice
  const restore = (id: AttemptId, notice: QuietNotice): void => {
    if (!isReserved(id, notice)) return
    reserved.delete(id)
    held.set(id, notice)
  }
  const acknowledge = (id: AttemptId, notice: QuietNotice, reached: boolean): void => {
    sending.delete(id)
    if (!reached) {
      restore(id, notice)
      return
    }
    if (isReserved(id, notice)) reserved.delete(id)
    consumed.add(id)
    const later = held.get(id)
    if (later?.reach === 'model') held.set(id, { ...later, reach: 'user' })
  }
  const reserve = (id: AttemptId, notice: QuietNotice): void => {
    if (held.get(id) === notice) held.delete(id)
    reserved.set(id, notice)
  }
  return {
    quiet: (id: AttemptId, taskId: string, since: number): QuietNotice => {
      const notice: QuietNotice = { taskId, since, reach: consumed.has(id) ? 'user' : 'model' }
      reserved.delete(id)
      held.set(id, notice)
      return notice
    },
    invalidate: (id: AttemptId): void => {
      held.delete(id)
      reserved.delete(id)
    },
    clear: (): void => {
      held.clear()
      reserved.clear()
      sending.clear()
    },
    reset: (): void => {
      held.clear()
      reserved.clear()
      consumed.clear()
      sending.clear()
    },
    held: (): readonly QuietEntry[] => [...held],
    forModel: (id: AttemptId): QuietNotice | undefined => {
      const notice = held.get(id)
      return notice?.reach === 'model' && !consumed.has(id) && !sending.has(id) ? notice : undefined
    },
    reserve,
    takeForRun: (): readonly QuietEntry[] => {
      const taken: QuietEntry[] = []
      for (const [id, notice] of held) {
        if (notice.reach === 'model' && sending.has(id)) continue
        held.delete(id)
        if (notice.reach === 'model' && !consumed.has(id)) taken.push([id, notice])
      }
      for (const [id, notice] of taken) reserve(id, notice)
      return taken
    },
    takeForBoundary: (): readonly QuietEntry[] => {
      const taken: QuietEntry[] = []
      for (const [id, notice] of held)
        if (notice.reach === 'model' && !consumed.has(id) && !sending.has(id))
          taken.push([id, notice])
      for (const [id, notice] of taken) reserve(id, notice)
      return taken
    },
    isReserved,
    include: (id: AttemptId, notice: QuietNotice): boolean => {
      if (!isReserved(id, notice)) return false
      reserved.delete(id)
      consumed.add(id)
      return true
    },
    begin: (id: AttemptId): void => {
      sending.add(id)
    },
    acknowledge,
    release: (id: AttemptId, notice: QuietNotice): void => {
      if (isReserved(id, notice)) reserved.delete(id)
    },
    restore,
  }
}

export type QuietLedger = ReturnType<typeof makeQuietLedger>
