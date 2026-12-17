import { createHash } from 'node:crypto'
import type * as Deferred from 'effect/Deferred'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type {
  AgentSession,
  BoundaryState,
  CompactionEntry,
  CompactionEntryDraft,
  ProjectedSessionEntry,
  SessionEntry,
} from '@earendil-works/pi-coding-agent'
import type { Api, Model as PiModel } from '@earendil-works/pi-ai'
import type {
  PiCompactionInternals,
  PiCompactionPreparation,
  PiCompactionResult,
} from '../../core/pi-internals.ts'
import type { PreparationId } from '../observation.ts'
import { compactionThreshold, isVirtualModel } from '../background.ts'

export const BACKGROUND_KEEP_RECENT_FLOOR = 8192

const entryDigests = new WeakMap<
  object,
  {
    readonly messages: readonly unknown[]
    readonly content?: unknown
    readonly digest: string
  }
>()

const FileLists = Schema.Struct({
  readFiles: Schema.Array(Schema.String),
  modifiedFiles: Schema.Array(Schema.String),
})
const decodeFileLists = Schema.decodeUnknownOption(FileLists)

export type Stream = AgentSession['agent']['streamFunction']
export type Model = PiModel<Api>

export interface Preparation {
  readonly id: typeof PreparationId.Type
  readonly startedAt: number
  observation:
    | { readonly phase: 'preparing'; overlapMs: number; activeSince: number | undefined }
    | { readonly phase: 'ready'; readonly overlapMs: number }
    | { readonly phase: 'ended' }
  readonly session: AgentSession
  readonly generation: number
  readonly branchIds: readonly string[]
  readonly projection: readonly string[]
  readonly controller: AbortController
  readonly settled: Deferred.Deferred<PiCompactionResult | undefined>
  readonly preparation: PiCompactionPreparation
  readonly model: Model
  readonly thinkingLevel: AgentSession['thinkingLevel']
  readonly thinkingBudgets: ReturnType<AgentSession['settingsManager']['getThinkingBudgets']>
  readonly sessionId: string
  readonly cacheWarmingOff: boolean
  readonly tokensBefore: number
  readonly contextWindow: number
  readonly messages: AgentSession['messages']
  readonly retry: ReturnType<AgentSession['settingsManager']['getRetrySettings']>
  readonly providerOptions: NonNullable<Parameters<Stream>[2]>
  readonly stream: Stream
}

export type State =
  | { readonly phase: 'dormant' | 'suspended' | 'closed' }
  | { readonly phase: 'preparing'; readonly job: Preparation }
  | { readonly phase: 'ready'; readonly job: Preparation; readonly result: PiCompactionResult }

export interface AttemptSignature {
  readonly provider: string
  readonly modelId: string
  readonly enabled: boolean
  readonly reserveTokens: number
  readonly keepRecentTokens: number
  readonly projected: readonly string[]
}

export type SessionProjection = ReturnType<AgentSession['sessionManager']['buildSessionProjection']>

export type ApplicationDecision =
  | { readonly kind: 'apply'; readonly tokensBefore: number }
  | { readonly kind: 'wait' }
  | { readonly kind: 'stale' }

export interface WaitCheckState {
  readonly job: Preparation
  readonly leafId: string | null
  readonly model: unknown
  readonly autoCompactionEnabled: boolean
  readonly enabled: boolean
  readonly reserveTokens: number
  readonly window: number
}

export interface PendingPublication {
  readonly entry: CompactionEntryDraft
  readonly job: Preparation
  readonly result: PiCompactionResult
  readonly validatedLeafId: string | null
  readonly validatedEntries: BoundaryState['entries']
}

export interface PendingCommit {
  readonly entry: CompactionEntryDraft
  readonly job: Preparation
  remaining: number
}

export interface PendingHandoff {
  readonly job: Preparation
  readonly result: PiCompactionResult
}

export const shallowPreparation = (
  preparation: PiCompactionPreparation
): PiCompactionPreparation => ({
  ...preparation,
  messagesToSummarize: [...preparation.messagesToSummarize],
  turnPrefixMessages: [...preparation.turnPrefixMessages],
  fileOps: {
    read: new Set(preparation.fileOps.read),
    written: new Set(preparation.fileOps.written),
    edited: new Set(preparation.fileOps.edited),
  },
  settings: { ...preparation.settings },
})

export const inheritFiles = (
  preparation: PiCompactionPreparation,
  branch: readonly SessionEntry[]
): void => {
  const previous = branch.findLast(entry => entry.type === 'compaction')
  if (!previous?.fromHook) return
  const files = decodeFileLists(previous.details)
  if (Option.isNone(files)) return
  for (const file of files.value.readFiles) preparation.fileOps.read.add(file)
  for (const file of files.value.modifiedFiles) preparation.fileOps.edited.add(file)
}

export const sameAttempt = (
  previous: AttemptSignature | undefined,
  next: AttemptSignature
): boolean =>
  previous !== undefined &&
  previous.provider === next.provider &&
  previous.modelId === next.modelId &&
  previous.enabled === next.enabled &&
  previous.reserveTokens === next.reserveTokens &&
  previous.keepRecentTokens === next.keepRecentTokens &&
  previous.projected.length === next.projected.length &&
  previous.projected.every((value, index) => value === next.projected[index])

const isUneditedProjectedEntry = (entry: ProjectedSessionEntry): boolean => {
  const { sourceEntry, messages } = entry
  switch (sourceEntry.type) {
    case 'message':
      return messages.length === 1 && messages[0] === sourceEntry.message
    case 'custom_message': {
      if (messages.length !== 1) return false
      const [message] = messages
      if (message?.role !== 'custom') return false
      return (
        message.customType === sourceEntry.customType &&
        message.display === sourceEntry.display &&
        message.details === sourceEntry.details &&
        (sourceEntry.content === null || sourceEntry.content === undefined
          ? Array.isArray(message.content) && message.content.length === 0
          : message.content === sourceEntry.content)
      )
    }
    case 'compaction': {
      if (sourceEntry.systemMessage) {
        if (messages.length !== 2) return false
        const [system, summary] = messages
        return (
          system === sourceEntry.systemMessage &&
          summary?.role === 'compactionSummary' &&
          summary.summary === sourceEntry.summary &&
          summary.tokensBefore === sourceEntry.tokensBefore
        )
      }
      if (messages.length !== 1) return false
      const [summary] = messages
      return (
        summary?.role === 'compactionSummary' &&
        summary.summary === sourceEntry.summary &&
        summary.tokensBefore === sourceEntry.tokensBefore
      )
    }
    case 'branch_summary': {
      if (messages.length !== 1) return false
      const [summary] = messages
      return (
        summary?.role === 'branchSummary' &&
        summary.summary === sourceEntry.summary &&
        summary.fromId === sourceEntry.fromId
      )
    }
    default:
      return false
  }
}

export const fingerprint = (
  entries: readonly ProjectedSessionEntry[],
  limit = Number.POSITIVE_INFINITY
): string[] => {
  const digests: string[] = []
  for (const entry of entries) {
    if (digests.length >= limit) break
    if (entry.messages.length === 0) continue
    if (isUneditedProjectedEntry(entry)) {
      digests.push(`u:${entry.sourceEntry.id}`)
      continue
    }
    const cached = entryDigests.get(entry.sourceEntry)
    const first = entry.messages[0]
    const singleContent =
      entry.messages.length === 1 && first !== undefined && 'content' in first
        ? first.content
        : undefined
    if (
      cached !== undefined &&
      cached.messages.length === entry.messages.length &&
      (cached.messages.every((message, index) => message === entry.messages[index]) ||
        (entry.messages.length === 1 &&
          singleContent !== undefined &&
          cached.content === singleContent &&
          cached.messages[0] !== undefined &&
          (cached.messages[0] as { readonly role?: unknown }).role === first?.role))
    ) {
      digests.push(cached.digest)
      continue
    }
    const digest = `e:${entry.sourceEntry.id}:${createHash('sha256')
      .update(JSON.stringify([entry.sourceEntry.id, entry.messages]))
      .digest('hex')}`
    entryDigests.set(entry.sourceEntry, {
      messages: [...entry.messages],
      content: singleContent,
      digest,
    })
    digests.push(digest)
  }
  return digests
}

export const updateActivity = (job: Preparation, active: boolean, now: number): void => {
  const timing = job.observation
  if (timing.phase !== 'preparing') return
  if (timing.activeSince !== undefined) timing.overlapMs += now - timing.activeSince
  timing.activeSince = active ? now : undefined
}

export const matchesCommit = (
  entry: SessionEntry,
  proposed: Pick<CompactionEntryDraft, 'summary' | 'firstKeptEntryId' | 'details'>
): entry is CompactionEntry =>
  entry.type === 'compaction' &&
  entry.fromHook === true &&
  entry.summary === proposed.summary &&
  entry.firstKeptEntryId === proposed.firstKeptEntryId &&
  entry.details === proposed.details

export const latestAssistantStopReason = (
  messages: readonly AgentSession['messages'][number][]
): string | undefined => {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role === 'compactionSummary') return undefined
    if (message?.role === 'assistant') return message.stopReason
  }
  return undefined
}

export const waitCheckState = (
  active: AgentSession,
  job: Preparation
): WaitCheckState | undefined => {
  const { model } = active
  if (!model) return undefined
  const settings = active.settingsManager.getCompactionSettings(model)
  const window = isVirtualModel(model)
    ? (active.getContextUsage()?.contextWindow ?? model.contextWindow)
    : model.contextWindow
  return {
    job,
    leafId: active.sessionManager.getLeafId(),
    model,
    autoCompactionEnabled: active.autoCompactionEnabled,
    enabled: settings.enabled,
    reserveTokens: settings.reserveTokens,
    window,
  }
}

export const sameWaitCheck = (
  previous: WaitCheckState | undefined,
  next: WaitCheckState | undefined
): boolean =>
  previous !== undefined &&
  next !== undefined &&
  previous.job === next.job &&
  previous.leafId === next.leafId &&
  previous.model === next.model &&
  previous.autoCompactionEnabled === next.autoCompactionEnabled &&
  previous.enabled === next.enabled &&
  previous.reserveTokens === next.reserveTokens &&
  previous.window === next.window

export const isPreparationValid = (
  job: Preparation,
  currentSession: AgentSession | undefined,
  currentGeneration: number,
  entries: readonly SessionProjection['entries'][number][] = job.session.sessionManager.buildSessionProjection()
    .entries,
  branch: readonly SessionEntry[] = job.session.sessionManager.getBranch(),
  allowCompacting = false
): boolean => {
  if (
    currentSession !== job.session ||
    currentGeneration !== job.generation ||
    job.controller.signal.aborted
  )
    return false
  if (!job.session.autoCompactionEnabled || (!allowCompacting && job.session.isCompacting))
    return false
  if (branch.length < job.branchIds.length) return false
  if (!job.branchIds.every((id, index) => branch[index]?.id === id)) return false
  for (let index = job.branchIds.length; index < branch.length; index++) {
    if (branch[index]?.type === 'compaction') return false
  }
  const current = fingerprint(entries, job.projection.length)
  return job.projection.every((value, index) => current[index] === value)
}

export const evaluateApplication = (
  native: PiCompactionInternals | undefined,
  active: AgentSession,
  result: PiCompactionResult,
  context?: {
    readonly boundary?: BoundaryState
    readonly branch?: readonly SessionEntry[]
    readonly projection?: SessionProjection
    readonly requireThreshold?: boolean
  }
): ApplicationDecision => {
  if (native === undefined) return { kind: 'stale' }
  const { model } = active
  if (!model) return { kind: 'stale' }
  const settings = active.settingsManager.getCompactionSettings(model)
  if (!settings.enabled) return { kind: 'stale' }
  const boundary = context?.boundary
  const projection: SessionProjection = boundary
    ? {
        entries: boundary.context.contextEntries,
        messages: boundary.context.contextMessages,
        thinkingLevel: 'off',
        model: null,
      }
    : (context?.projection ?? active.sessionManager.buildSessionProjection())
  let branch: SessionEntry[]
  if (boundary) {
    const baseBranch = context?.branch ?? active.sessionManager.getBranch()
    if (boundary.entries.length === 0) {
      branch = baseBranch as SessionEntry[]
    } else {
      const ids = new Set(baseBranch.map(entry => entry.id))
      branch = [...baseBranch]
      for (const entry of projection.entries) {
        if (!ids.has(entry.sourceEntry.id)) branch.push(entry.sourceEntry)
      }
    }
  } else {
    branch = (context?.branch ?? active.sessionManager.getBranch()) as SessionEntry[]
  }
  const stopReason = latestAssistantStopReason(projection.messages)
  if (stopReason === 'length' || stopReason === 'error') return { kind: 'stale' }
  const tokensBefore = native.estimateProjectedContextTokens(projection, branch).tokens
  const window = isVirtualModel(model)
    ? (active.getContextUsage()?.contextWindow ?? model.contextWindow)
    : model.contextWindow
  if (tokensBefore > window) return { kind: 'stale' }
  const keptIndex = projection.entries.findIndex(
    entry => entry.sourceEntry.id === result.firstKeptEntryId
  )
  if (keptIndex === -1) return { kind: 'stale' }
  const { effective: threshold } = compactionThreshold(window, settings.reserveTokens)
  if (tokensBefore <= threshold)
    return context?.requireThreshold === false ? { kind: 'apply', tokensBefore } : { kind: 'wait' }
  const postMessages: AgentSession['messages'][number][] = [
    ...projection.messages.filter(message => message.role === 'system'),
    {
      role: 'compactionSummary',
      summary: result.summary,
      tokensBefore,
      timestamp: 0,
    },
    ...projection.entries
      .slice(keptIndex)
      .flatMap(entry => entry.messages.filter(message => message.role !== 'system')),
  ]
  const keptTokens = native.estimateProjectedContextTokens(
    { ...projection, entries: [], messages: postMessages },
    []
  ).tokens
  return keptTokens <= threshold ? { kind: 'apply', tokensBefore } : { kind: 'stale' }
}
