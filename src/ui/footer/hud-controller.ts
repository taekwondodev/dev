import { basename } from 'node:path'
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import type { TUI } from '@earendil-works/pi-tui'
import type { TerminalModule } from '../../core/terminal-module.ts'
import { isObject, number, shortPath } from '../shared.ts'
import {
  CACHE_EXPIRING_MS,
  type CacheClock,
  createHudRenderer,
  type Place,
  sanitizePlace,
} from './hud.ts'
import {
  invalidateRepoMeta,
  type PullRequest,
  readPullRequest,
  readRepoFacts,
  type RepoFacts,
} from './repo.ts'
import { cacheRemaining, type SessionStats, SessionStatsTracker, SPARK_RUNS } from './stats.ts'

const PULL_REQUEST_TTL_MS = 60_000
const REPO_COALESCE_MS = 2_000
const DIRECT_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'bash',
  'work',
  'workspace',
])

const sameFacts = (a: RepoFacts, b: RepoFacts): boolean =>
  a.url === b.url &&
  a.defaultBranch === b.defaultBranch &&
  a.worktrees === b.worktrees &&
  a.diff?.added === b.diff?.added &&
  a.diff?.removed === b.diff?.removed

interface PullRequestLookup {
  readonly cwd: string
  readonly branch: string
  readonly checkedAt: number
  readonly value?: PullRequest
}

export interface HudDeps {
  readonly readRepoFacts: (cwd: string) => Promise<RepoFacts>
  readonly readPullRequest: (cwd: string, branch: string) => Promise<PullRequest | undefined>
  readonly invalidateRepoMeta: (cwd?: string) => void
}

const DEFAULT_DEPS: HudDeps = {
  readRepoFacts,
  readPullRequest,
  invalidateRepoMeta,
}

export interface HudController {
  start(ctx: ExtensionContext, tuiModule: TerminalModule): void
  shutdown(): void
  onProviderResponse(): void
  onMessageUpdate(event: unknown, ctx: ExtensionContext): void
  onTurnEnd(event: unknown, ctx: ExtensionContext): void
  onAgentEnd(ctx: ExtensionContext): void
  onUserBashDone(ctx: ExtensionContext): void
  toggle(ctx: ExtensionContext, tuiModule: TerminalModule): boolean
  requestRedraw(): boolean
}

interface LiveUsage {
  readonly contextTokens: number
  readonly totalTokens: number
  readonly promptTokens: number
  readonly cacheRead: number
  readonly cost: number
}

const readLiveUsage = (event: unknown): LiveUsage | undefined => {
  if (!isObject(event) || !isObject(event.message) || event.message.role !== 'assistant')
    return undefined
  const { usage } = event.message
  if (!isObject(usage)) return undefined
  const input = number(usage.input) ?? 0
  const output = number(usage.output) ?? 0
  const cacheRead = number(usage.cacheRead) ?? 0
  const cacheWrite = number(usage.cacheWrite) ?? 0
  const contextTokens = input + output + cacheRead + cacheWrite
  const totalTokens = number(usage.totalTokens) ?? contextTokens
  if (contextTokens <= 0 && totalTokens <= 0) return undefined
  const costObj = isObject(usage.cost) ? usage.cost : undefined
  const cost = number(costObj?.total) ?? 0
  return {
    contextTokens,
    totalTokens,
    promptTokens: input + cacheRead + cacheWrite,
    cacheRead,
    cost,
  }
}

const mergeLiveRuns = (stats: SessionStats, live: LiveUsage): readonly number[] => {
  if (live.totalTokens <= 0) return stats.runs
  if (stats.activeRun && stats.runs.length > 0) {
    const last = stats.runs.at(-1) ?? 0
    return [...stats.runs.slice(0, -1), last + live.totalTokens]
  }
  return [...stats.runs, live.totalTokens].slice(-SPARK_RUNS)
}

const codemodeMutated = (nestedCalls: unknown): boolean => {
  if (nestedCalls === undefined) return false
  if (!isObject(nestedCalls) || nestedCalls.complete !== true || !Array.isArray(nestedCalls.calls))
    return true
  for (const call of nestedCalls.calls) {
    if (
      isObject(call) &&
      typeof call.name === 'string' &&
      (DIRECT_MUTATING_TOOLS.has(call.name) || call.name === 'codemode')
    )
      return true
  }
  return false
}

export const turnMutated = (event: unknown): boolean => {
  if (!isObject(event)) return false
  if (Array.isArray(event.toolResults) && event.toolResults.length > 0) {
    for (const result of event.toolResults) {
      if (!isObject(result) || typeof result.toolName !== 'string') continue
      if (DIRECT_MUTATING_TOOLS.has(result.toolName)) return true
      if (result.toolName === 'codemode' && codemodeMutated(result.nestedCalls)) return true
    }
    return false
  }
  if (
    isObject(event.message) &&
    event.message.role === 'assistant' &&
    Array.isArray(event.message.content)
  ) {
    for (const part of event.message.content) {
      if (
        isObject(part) &&
        part.type === 'toolCall' &&
        typeof part.name === 'string' &&
        (DIRECT_MUTATING_TOOLS.has(part.name) || part.name === 'codemode')
      )
        return true
    }
  }
  return false
}

type RefreshReason = 'force' | 'mutation' | 'agent_end'

const isNonGitSession = (ctx: ExtensionContext): boolean => {
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === 'custom' && entry.customType === 'dev/mode')
      return isObject(entry.data) && entry.data.mode === 'non-git'
  }
  return false
}

const folderLabel = (cwd: string, nonGit: boolean): string => {
  if (!nonGit) return basename(cwd)
  const shortened = shortPath(cwd)
  return shortened.startsWith('~') ? shortened : basename(cwd)
}

const noBranch = (): string | null => null

export const createHudController = (
  pi: ExtensionAPI,
  deps: HudDeps = DEFAULT_DEPS,
  sandboxMode?: 'teca' | 'no-sandbox' | 'broad-root'
): HudController => {
  const yolo = sandboxMode === 'no-sandbox'
  let enabled = true
  let nonGit = false
  let active: ExtensionContext | undefined
  let lastSessionCwd: string | undefined
  let respondedAt: number | undefined
  let repo: RepoFacts = { worktrees: 0 }
  let reading = false
  let stale = false
  let lastScanAt = Number.NEGATIVE_INFINITY
  let lastScanCwd: string | undefined
  let pullRequest: PullRequestLookup | undefined
  let lookingUp = false
  let currentBranch: () => string | null = noBranch
  let requestFooterRender: (() => void) | undefined

  const statsTracker = new SessionStatsTracker()
  let statsSessionId: string | undefined
  let statsLeafId: string | null | undefined
  let statsProvider: string | undefined
  let statsModelId: string | undefined
  let stats: SessionStats = { cost: 0, runs: [] }
  let statsVersion = 0
  let contextUsage: ReturnType<ExtensionContext['getContextUsage']>
  let liveUsage: LiveUsage | undefined
  let liveBaseLeafId: string | null | undefined
  let liveRuns: readonly number[] | undefined
  let liveDisplayKey = ''
  let liveVersion = 0

  const refreshPullRequest = (cwd: string): void => {
    const branch = currentBranch()
    if (
      repo.url === undefined ||
      branch === null ||
      branch === 'detached' ||
      branch === repo.defaultBranch
    )
      return
    const last = pullRequest
    if (
      lookingUp ||
      (last?.cwd === cwd &&
        last.branch === branch &&
        Date.now() - last.checkedAt < PULL_REQUEST_TTL_MS)
    )
      return
    lookingUp = true
    void deps
      .readPullRequest(cwd, branch)
      .then(value => {
        lookingUp = false
        if (!enabled || active === undefined) return
        const nowCwd = active.sessionManager.getCwd()
        if (nowCwd !== cwd) {
          refreshPullRequest(nowCwd)
          return
        }
        pullRequest = {
          cwd,
          branch,
          checkedAt: Date.now(),
          ...(value === undefined ? {} : { value }),
        }
        if (
          value?.number !== last?.value?.number ||
          value?.state !== last?.value?.state ||
          branch !== last?.branch
        )
          requestFooterRender?.()
        if (currentBranch() !== branch) refreshPullRequest(nowCwd)
      })
      .catch(() => {
        lookingUp = false
      })
  }

  const refreshRepo = (ctx: ExtensionContext, reason: RefreshReason): void => {
    if (!enabled || nonGit) return
    const cwd = ctx.sessionManager.getCwd()
    if (reason === 'agent_end') {
      if (reading) return
      if (lastScanCwd === cwd && Date.now() - lastScanAt < REPO_COALESCE_MS) return
    }
    if (reading) {
      stale = true
      return
    }
    reading = true
    lastScanAt = Date.now()
    lastScanCwd = cwd
    void deps
      .readRepoFacts(cwd)
      .then(facts => {
        reading = false
        if (!enabled || active === undefined) {
          stale = false
          return
        }
        const currentCwd = active.sessionManager.getCwd()
        if (currentCwd !== cwd) {
          if (stale) {
            stale = false
            refreshRepo(active, 'force')
          }
          return
        }
        if (stale) {
          stale = false
          refreshRepo(active, 'force')
          return
        }
        lastScanAt = Date.now()
        lastScanCwd = cwd
        if (!sameFacts(facts, repo)) {
          repo = facts
          requestFooterRender?.()
        }
        refreshPullRequest(cwd)
      })
      .catch(() => {
        reading = false
        if (stale && enabled && active !== undefined) {
          stale = false
          refreshRepo(active, 'force')
        } else {
          stale = false
        }
      })
  }

  const syncStats = (ctx: ExtensionContext): void => {
    const { sessionManager } = ctx
    const sessionId = sessionManager.getSessionId()
    const leafId = sessionManager.getLeafId()
    const provider = ctx.model?.provider
    const modelId = ctx.model?.id
    if (
      sessionId !== statsSessionId ||
      leafId !== statsLeafId ||
      provider !== statsProvider ||
      modelId !== statsModelId
    ) {
      statsSessionId = sessionId
      statsLeafId = leafId
      statsProvider = provider
      statsModelId = modelId
      const updated = statsTracker.update(
        sessionId,
        leafId,
        sessionManager.getEntries(),
        sessionManager.getBranch()
      )
      ;({ stats, version: statsVersion } = updated)
      contextUsage = ctx.getContextUsage()
    }
  }

  const installFooter = (ctx: ExtensionContext, tuiModule: TerminalModule): void => {
    if (!enabled) {
      ctx.ui.setFooter(undefined)
      return
    }
    ctx.ui.setFooter((tui: TUI, _theme, footerData) => {
      let tick: NodeJS.Timeout | undefined
      let last: readonly string[] = []
      const renderer = createHudRenderer(tuiModule)
      let valid = false
      let cWidth = -1
      let cTheme: Theme | undefined
      let cCwd: string | undefined
      let cFolder = ''
      let cRepo: RepoFacts | undefined
      let cBranch: string | null = null
      let cPr: PullRequest | undefined
      let cSession: string | undefined
      let cModelId: string | undefined
      let cThinking: string | undefined
      let cHasContext = false
      let cContextPercent: number | null | undefined
      let cStatsVersion = -1
      let cLiveVersion = -1
      let cClockTag = -2
      let cachedPlace: Place | undefined

      requestFooterRender = () => tui.requestRender()
      currentBranch = () => footerData.getGitBranch()
      const unsubscribe = footerData.onBranchChange(() => {
        if (active !== undefined && !nonGit) {
          deps.invalidateRepoMeta(active.sessionManager.getCwd())
          refreshRepo(active, 'force')
        }
        tui.requestRender()
      })
      const scheduleTick = (remainingMs: number): void => {
        if (tick !== undefined) return
        tick = setTimeout(
          () => {
            tick = undefined
            tui.requestRender()
          },
          (remainingMs % 1000) + 1
        )
        tick.unref()
      }
      return {
        invalidate() {
          valid = false
          renderer.invalidate()
        },
        dispose() {
          unsubscribe()
          if (tick !== undefined) clearTimeout(tick)
          tick = undefined
          requestFooterRender = undefined
          currentBranch = noBranch
          valid = false
          cTheme = undefined
          renderer.invalidate()
        },
        render(width: number): readonly string[] {
          const currentCtx = active
          if (currentCtx === undefined) return last
          const { theme } = currentCtx.ui
          syncStats(currentCtx)
          if (liveUsage !== undefined && currentCtx.sessionManager.getLeafId() !== liveBaseLeafId) {
            liveUsage = undefined
            liveBaseLeafId = undefined
            liveRuns = undefined
            liveDisplayKey = ''
            liveVersion += 1
          }
          const hasActivity = stats.lastRequestAt !== undefined || liveUsage !== undefined
          const lastRequestAt = hasActivity
            ? Math.max(
                stats.lastRequestAt ?? Number.NEGATIVE_INFINITY,
                respondedAt ?? Number.NEGATIVE_INFINITY
              )
            : Number.NEGATIVE_INFINITY
          const remaining = cacheRemaining(
            Number.isFinite(lastRequestAt) ? lastRequestAt : undefined,
            Date.now()
          )
          let clockTag: number
          if (remaining === undefined) {
            clockTag = -1
          } else if (remaining > 0) {
            scheduleTick(remaining)
            const seconds = Math.ceil(remaining / 1000)
            clockTag = remaining < CACHE_EXPIRING_MS ? -seconds - 2 : seconds
          } else {
            clockTag = 0
          }
          const cwd = currentCtx.sessionManager.getCwd()
          const branch = footerData.getGitBranch()
          const pr =
            pullRequest !== undefined && pullRequest.cwd === cwd && pullRequest.branch === branch
              ? pullRequest.value
              : undefined
          const session = currentCtx.sessionManager.getSessionName()
          const { model } = currentCtx
          const modelId = model?.id
          const thinking = model?.reasoning ? pi.getThinkingLevel() : undefined
          const contextWindow = contextUsage?.contextWindow ?? model?.contextWindow ?? 0
          const effectivePercent =
            liveUsage !== undefined && contextWindow > 0 && liveUsage.contextTokens > 0
              ? (liveUsage.contextTokens / contextWindow) * 100
              : contextUsage?.percent
          const hasContext = contextUsage !== undefined || effectivePercent !== undefined
          const contextPercent = effectivePercent

          const placeUnchanged =
            cachedPlace !== undefined &&
            cwd === cCwd &&
            repo === cRepo &&
            branch === cBranch &&
            pr === cPr &&
            session === cSession &&
            modelId === cModelId &&
            thinking === cThinking

          if (
            valid &&
            placeUnchanged &&
            width === cWidth &&
            theme === cTheme &&
            hasContext === cHasContext &&
            contextPercent === cContextPercent &&
            statsVersion === cStatsVersion &&
            liveVersion === cLiveVersion &&
            clockTag === cClockTag
          ) {
            return last
          }

          let clock: CacheClock
          if (remaining !== undefined && remaining > 0) clock = { remainingMs: remaining }
          else if (remaining !== undefined) clock = 'cold'

          if (!placeUnchanged) {
            if (cwd !== cCwd) {
              cCwd = cwd
              cFolder = folderLabel(cwd, nonGit)
            }
            cRepo = repo
            cBranch = branch
            cPr = pr
            cSession = session
            cModelId = modelId
            cThinking = thinking
            cachedPlace = sanitizePlace({
              folder: cFolder,
              worktrees: repo.worktrees,
              ...(branch === null ? {} : { branch }),
              ...(pr === undefined ? {} : { pullRequest: pr }),
              ...(repo.diff === undefined ? {} : { diff: repo.diff }),
              ...(session === undefined ? {} : { session }),
              ...(modelId === undefined ? {} : { model: modelId }),
              ...(thinking === undefined ? {} : { thinking }),
              ...(yolo ? { yolo: true } : {}),
            })
          }

          if (cachedPlace === undefined) return last
          const effectiveCost = stats.cost + (liveUsage?.cost ?? 0)
          const effectiveCacheHit =
            liveUsage !== undefined && liveUsage.promptTokens > 0
              ? (liveUsage.cacheRead / liveUsage.promptTokens) * 100
              : stats.cacheHit
          const effectiveRuns =
            liveUsage === undefined ? stats.runs : (liveRuns ?? mergeLiveRuns(stats, liveUsage))
          last = renderer.render(
            theme,
            cachedPlace,
            {
              ...(hasContext ? { context: { percent: contextPercent ?? null } } : {}),
              cost: effectiveCost,
              ...(effectiveCacheHit === undefined ? {} : { cacheHit: effectiveCacheHit }),
              clock,
              runs: effectiveRuns,
            },
            width
          )
          valid = true
          cWidth = width
          cTheme = theme
          cHasContext = hasContext
          cContextPercent = contextPercent
          cStatsVersion = statsVersion
          cLiveVersion = liveVersion
          cClockTag = clockTag
          return last
        },
      }
    })
  }

  return {
    start(ctx: ExtensionContext, tuiModule: TerminalModule): void {
      const cwd = ctx.sessionManager.getCwd()
      active = ctx
      respondedAt = undefined
      statsSessionId = undefined
      statsLeafId = undefined
      statsProvider = undefined
      statsModelId = undefined
      statsTracker.reset()
      contextUsage = undefined
      liveUsage = undefined
      liveBaseLeafId = undefined
      liveRuns = undefined
      liveDisplayKey = ''
      liveVersion += 1
      if (lastSessionCwd !== undefined && lastSessionCwd !== cwd) {
        repo = { worktrees: 0 }
        pullRequest = undefined
        lastScanAt = Number.NEGATIVE_INFINITY
        lastScanCwd = undefined
      }
      lastSessionCwd = cwd
      nonGit = isNonGitSession(ctx)
      if (!nonGit) deps.invalidateRepoMeta(cwd)
      installFooter(ctx, tuiModule)
      refreshRepo(ctx, 'force')
    },
    shutdown(): void {
      active = undefined
      stale = false
      liveUsage = undefined
      liveBaseLeafId = undefined
      liveRuns = undefined
      liveDisplayKey = ''
    },
    onProviderResponse(): void {
      respondedAt = Date.now()
    },
    onMessageUpdate(event: unknown, ctx: ExtensionContext): void {
      if (active === undefined) return
      const next = readLiveUsage(event)
      if (next === undefined) return
      syncStats(ctx)
      const baseLeafId = ctx.sessionManager.getLeafId()
      const nextRuns = mergeLiveRuns(stats, next)
      const contextWindow = contextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0
      const roundedPercent =
        contextWindow > 0 && next.contextTokens > 0
          ? Math.round((next.contextTokens / contextWindow) * 100)
          : -1
      const costCents = Math.round((stats.cost + next.cost) * 100)
      const cacheTenths =
        next.promptTokens > 0 ? Math.round((next.cacheRead / next.promptTokens) * 1000) : -1
      let peak = 0
      for (const run of nextRuns) if (run > peak) peak = run
      const tailBucket = peak === 0 ? 0 : Math.round(((nextRuns.at(-1) ?? 0) / peak) * 7)
      const nextKey = `${baseLeafId ?? ''}|${roundedPercent}|${costCents}|${cacheTenths}|${nextRuns.length}|${tailBucket}`
      const hadLive = liveUsage !== undefined
      liveUsage = next
      liveBaseLeafId = baseLeafId
      liveRuns = nextRuns
      if (!hadLive || nextKey !== liveDisplayKey) {
        liveDisplayKey = nextKey
        liveVersion += 1
        requestFooterRender?.()
      }
    },
    onTurnEnd(event: unknown, ctx: ExtensionContext): void {
      if (active === undefined) return
      if (liveUsage !== undefined) {
        liveUsage = undefined
        liveBaseLeafId = undefined
        liveRuns = undefined
        liveDisplayKey = ''
        liveVersion += 1
      }
      if (turnMutated(event)) refreshRepo(ctx, 'mutation')
      requestFooterRender?.()
    },
    onAgentEnd(ctx: ExtensionContext): void {
      if (active === undefined) return
      if (liveUsage !== undefined) {
        liveUsage = undefined
        liveBaseLeafId = undefined
        liveRuns = undefined
        liveDisplayKey = ''
        liveVersion += 1
      }
      refreshRepo(ctx, 'agent_end')
      requestFooterRender?.()
    },
    onUserBashDone(ctx: ExtensionContext): void {
      if (active !== undefined) refreshRepo(ctx, 'mutation')
    },
    toggle(ctx: ExtensionContext, tuiModule: TerminalModule): boolean {
      enabled = !enabled
      installFooter(ctx, tuiModule)
      refreshRepo(ctx, 'force')
      return enabled
    },
    requestRedraw(): boolean {
      if (requestFooterRender === undefined) return false
      requestFooterRender()
      return true
    },
  }
}
