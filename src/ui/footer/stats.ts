import type { SessionEntry } from '@earendil-works/pi-coding-agent'

export const CACHE_WINDOW_MS = 5 * 60 * 1000
export const SPARK_RUNS = 8

export interface SessionStats {
  readonly cost: number
  readonly cacheHit?: number
  readonly runs: readonly number[]
  readonly activeRun?: boolean
  readonly lastRequestAt?: number
}

const entryCost = (entry: SessionEntry): number => {
  switch (entry.type) {
    case 'message':
      return entry.message.role === 'assistant' || entry.message.role === 'toolResult'
        ? (entry.message.usage?.cost.total ?? 0)
        : 0
    case 'usage':
      return entry.usage.cost.total
    case 'compaction':
    case 'branch_summary':
      return entry.usage?.cost.total ?? 0
    default:
      return 0
  }
}

interface BranchAccumulator {
  cacheHit: number | undefined
  lastRequestAt: number | undefined
  completedRuns: number[]
  inRun: boolean
  currentRun: number
}

const createBranchAccumulator = (): BranchAccumulator => ({
  cacheHit: undefined,
  lastRequestAt: undefined,
  completedRuns: [],
  inRun: false,
  currentRun: 0,
})

const foldBranchEntry = (acc: BranchAccumulator, entry: SessionEntry): void => {
  if (entry.type === 'usage') acc.lastRequestAt = Date.parse(entry.timestamp)
  if (entry.type !== 'message') return
  const { message } = entry
  if (message.role === 'user') {
    if (acc.inRun && acc.currentRun > 0) {
      acc.completedRuns.push(acc.currentRun)
      if (acc.completedRuns.length > SPARK_RUNS) acc.completedRuns.shift()
    }
    acc.inRun = false
    acc.currentRun = 0
  }
  if (message.role !== 'assistant') return
  acc.lastRequestAt = Date.parse(entry.timestamp)
  const { usage } = message
  if (usage === undefined) return
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite
  if (prompt > 0) acc.cacheHit = (usage.cacheRead / prompt) * 100
  if (!acc.inRun) {
    acc.inRun = true
    acc.currentRun = 0
  }
  acc.currentRun += usage.totalTokens
}

const buildSnapshot = (cost: number, acc: BranchAccumulator): SessionStats => {
  const activeRun = acc.inRun && acc.currentRun > 0
  const runs = activeRun
    ? [...acc.completedRuns, acc.currentRun].slice(-SPARK_RUNS)
    : [...acc.completedRuns]
  return {
    cost,
    ...(acc.cacheHit === undefined ? {} : { cacheHit: acc.cacheHit }),
    runs,
    ...(activeRun ? { activeRun: true } : {}),
    ...(acc.lastRequestAt === undefined || Number.isNaN(acc.lastRequestAt)
      ? {}
      : { lastRequestAt: acc.lastRequestAt }),
  }
}

const sameEntry = (left: SessionEntry | undefined, right: SessionEntry | undefined): boolean =>
  left === right ||
  (left !== undefined && right !== undefined && typeof left.id === 'string' && left.id === right.id)

export const sessionStats = (
  entries: readonly SessionEntry[],
  branch: readonly SessionEntry[]
): SessionStats => {
  let cost = 0
  for (const entry of entries) cost += entryCost(entry)
  const acc = createBranchAccumulator()
  for (const entry of branch) foldBranchEntry(acc, entry)
  return buildSnapshot(cost, acc)
}

export class SessionStatsTracker {
  private sessionId: string | undefined
  private leafId: string | null | undefined
  private entriesLen = 0
  private firstEntry: SessionEntry | undefined
  private lastEntry: SessionEntry | undefined
  private branchLen = 0
  private firstBranch: SessionEntry | undefined
  private lastBranch: SessionEntry | undefined
  private cost = 0
  private branch = createBranchAccumulator()
  private snapshot: SessionStats = { cost: 0, runs: [] }
  private rev = 0

  reset(): void {
    this.sessionId = undefined
    this.leafId = undefined
    this.entriesLen = 0
    this.firstEntry = undefined
    this.lastEntry = undefined
    this.branchLen = 0
    this.firstBranch = undefined
    this.lastBranch = undefined
    this.cost = 0
    this.branch = createBranchAccumulator()
    this.snapshot = { cost: 0, runs: [] }
    this.rev += 1
  }

  update(
    sessionId: string,
    leafId: string | null,
    entries: readonly SessionEntry[],
    branch: readonly SessionEntry[]
  ): { readonly stats: SessionStats; readonly version: number } {
    const sameSession = this.sessionId === sessionId
    const entriesPrefixOk =
      entries.length >= this.entriesLen &&
      (this.entriesLen === 0 ||
        (sameEntry(entries[0], this.firstEntry) &&
          sameEntry(entries[this.entriesLen - 1], this.lastEntry)))
    const branchPrefixOk =
      branch.length >= this.branchLen &&
      (this.branchLen === 0 ||
        (sameEntry(branch[0], this.firstBranch) &&
          sameEntry(branch[this.branchLen - 1], this.lastBranch)))

    if (
      sameSession &&
      this.leafId === leafId &&
      entries.length === this.entriesLen &&
      branch.length === this.branchLen &&
      entriesPrefixOk &&
      branchPrefixOk
    ) {
      return { stats: this.snapshot, version: this.rev }
    }

    if (sameSession && entriesPrefixOk && branchPrefixOk) {
      for (let index = this.entriesLen; index < entries.length; index += 1) {
        const entry = entries[index]
        if (entry !== undefined) this.cost += entryCost(entry)
      }
      for (let index = this.branchLen; index < branch.length; index += 1) {
        const entry = branch[index]
        if (entry !== undefined) foldBranchEntry(this.branch, entry)
      }
    } else {
      this.cost = 0
      this.branch = createBranchAccumulator()
      for (const entry of entries) this.cost += entryCost(entry)
      for (const entry of branch) foldBranchEntry(this.branch, entry)
    }

    this.sessionId = sessionId
    this.leafId = leafId
    this.entriesLen = entries.length
    this.firstEntry = entries[0]
    this.lastEntry = entries.at(-1)
    this.branchLen = branch.length
    this.firstBranch = branch[0]
    this.lastBranch = branch.at(-1)
    this.snapshot = buildSnapshot(this.cost, this.branch)
    this.rev += 1
    return { stats: this.snapshot, version: this.rev }
  }
}

export const cacheRemaining = (
  lastRequestAt: number | undefined,
  now: number
): number | undefined =>
  lastRequestAt === undefined ? undefined : CACHE_WINDOW_MS - (now - lastRequestAt)
