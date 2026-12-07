import {
  BACKGROUND_COMPACTION_USAGE,
  type CompactionObservation,
  type DiscardReason,
} from '../src/compaction-observation.ts'
import { type Period, within } from './usage-report.ts'
import type { Entry, SessionRecord, Tokens } from './usage-sessions.ts'

type Recorded = Extract<Entry, { kind: 'observation' | 'standalone' | 'compaction' }>
type CompactionEntry =
  | Recorded
  | (Pick<Entry, 'id' | 'at' | 'copied'> & {
      readonly kind: Exclude<Entry['kind'], Recorded['kind']>
    })

interface CompactionSession {
  readonly ref: string
  readonly scope: SessionRecord['scope']
  readonly entries: readonly CompactionEntry[]
}

export const compactionSession = (session: SessionRecord): CompactionSession => ({
  ref: session.ref,
  scope: session.scope,
  entries: session.entries.map((entry): CompactionEntry => {
    switch (entry.kind) {
      case 'observation':
      case 'standalone':
      case 'compaction':
        return entry
      default:
        return { kind: entry.kind, id: entry.id, at: entry.at, copied: entry.copied }
    }
  }),
})

type ObservationEntry = Extract<Entry, { kind: 'observation' }>
type BackgroundObservation = ObservationEntry & {
  readonly position: number
  readonly value: Extract<
    CompactionObservation,
    { kind: 'background-started' | 'background-ready' | 'background-ended' }
  >
}
type NativeObservation = ObservationEntry & {
  readonly position: number
  readonly value: Extract<CompactionObservation, { kind: 'native-started' | 'native-ended' }>
}
type BackgroundUsage = Extract<Entry, { kind: 'standalone' }>
const EMPTY_USAGES: readonly BackgroundUsage[] = []
const ACTIVITY: ReadonlySet<Entry['kind']> = new Set([
  'user',
  'request',
  'result',
  'standalone',
  'compaction',
  'branch-summary',
  'observation',
  'observation-invalid',
])
const isActivity = (entry: CompactionEntry) => ACTIVITY.has(entry.kind)
const totals = (entries: readonly BackgroundUsage[]) => {
  let unknown = 0
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  for (const { usage } of entries) {
    if (usage === 'unknown') unknown++
    else {
      input += usage.input
      output += usage.output
      cacheRead += usage.cacheRead
      cacheWrite += usage.cacheWrite
    }
  }
  return {
    entries: entries.length,
    unknown,
    tokens: { input, output, cacheRead, cacheWrite },
  }
}
interface NativeCounts {
  starts: number
  completed: number
  aborted: number
  failed: number
  incomplete: number
  crossPeriod: number
  durations: number[]
}
const nativeCounts = (): NativeCounts => ({
  starts: 0,
  completed: 0,
  aborted: 0,
  failed: 0,
  incomplete: 0,
  crossPeriod: 0,
  durations: [],
})
type NativeReason = Extract<CompactionObservation, { kind: 'native-started' }>['reason']

interface RunBounds {
  attachedCount: number
  attachedPos: number
  firstDetachedPos: number
}

export const compactionReport = (sessions: readonly CompactionSession[], period: Period) => {
  const inPeriod = within(period)
  let selectedSessions = 0
  let instrumentedSessions = 0
  let partiallyObservedSessions = 0
  let observationsCount = 0
  let openRuns = 0
  let starts = 0
  let readiness = 0
  let appliedIdle = 0
  let appliedBoundary = 0
  let discards = 0
  let failures = 0
  let incomplete = 0
  let crossPeriod = 0
  let malformed = 0
  let sessionsWithoutStarts = 0
  let unattributedApplications = 0
  let unattributedUsage = 0
  let preparationsWithoutUsage = 0
  const reasons: Partial<Record<DiscardReason, number>> = {}
  let separatelyRecordedApplications = 0
  const preparationMs: number[] = []
  const readyWaitMs: number[] = []
  const overlapMs: number[] = []
  const elapsedMs: number[] = []
  const native: Record<NativeReason, ReturnType<typeof nativeCounts>> = {
    manual: nativeCounts(),
    threshold: nativeCounts(),
    overflow: nativeCounts(),
  }
  const observedUsage: BackgroundUsage[] = []
  const drilldowns: {
    session: string
    scope: SessionRecord['scope']
    preparation: string
    outcome: string
    reason: string | null
    complete: boolean
    crossPeriod: boolean
    outcomeInPeriod: boolean
    usageEntries: number
    unknownUsage: number
    usageOutsidePeriod: number
    usageCoverage: 'observed' | 'unobserved'
    tokens: Tokens
    refs: string[]
  }[] = []

  for (const session of sessions) {
    let hasActivityInPeriod = false
    for (const entry of session.entries) {
      if (!entry.copied && isActivity(entry) && inPeriod(entry)) {
        hasActivityInPeriod = true
        break
      }
    }
    if (!hasActivityInPeriod) continue
    selectedSessions++
    const compactionPositions = new Map<string, number>()
    const runBounds = new Map<string, RunBounds>()
    const backgroundGroups = new Map<string, BackgroundObservation[]>()
    const nativeGroups = new Map<string, NativeObservation[]>()
    const usagesByNote = new Map<string, BackgroundUsage[]>()
    const periodUsages: BackgroundUsage[] = []
    const activeRuns = new Set<string>()
    let covered = false
    const uncoveredEntries = new Set<string>()
    for (let position = 0; position < session.entries.length; position++) {
      const entry = session.entries[position]!
      if (entry.kind === 'compaction') compactionPositions.set(entry.id, position)
      else if (compactionPositions.has(entry.id)) compactionPositions.delete(entry.id)
      if (entry.copied) continue
      const entryInPeriod = inPeriod(entry)
      if (entry.kind === 'observation') {
        const { value } = entry
        const { runId } = value
        if (value.kind === 'attached') {
          activeRuns.add(runId)
          const bounds = runBounds.get(runId)
          if (bounds === undefined)
            runBounds.set(runId, {
              attachedCount: 1,
              attachedPos: position,
              firstDetachedPos: Number.POSITIVE_INFINITY,
            })
          else {
            if (bounds.attachedCount === 0) bounds.attachedPos = position
            bounds.attachedCount++
          }
        } else if (value.kind === 'detached') {
          const bounds = runBounds.get(runId)
          if (bounds === undefined)
            runBounds.set(runId, {
              attachedCount: 0,
              attachedPos: -1,
              firstDetachedPos: position,
            })
          else if (position < bounds.firstDetachedPos) bounds.firstDetachedPos = position
        } else if (
          value.kind === 'background-started' ||
          value.kind === 'background-ready' ||
          value.kind === 'background-ended'
        ) {
          const obs: BackgroundObservation = { ...entry, position, value }
          const group = backgroundGroups.get(value.id)
          if (group === undefined) backgroundGroups.set(value.id, [obs])
          else group.push(obs)
        } else {
          const obs: NativeObservation = { ...entry, position, value }
          const group = nativeGroups.get(value.id)
          if (group === undefined) nativeGroups.set(value.id, [obs])
          else group.push(obs)
        }
        if (entryInPeriod) {
          observationsCount++
          if (activeRuns.has(runId)) covered = true
          else uncoveredEntries.add(entry.id)
        }
        if (value.kind === 'detached') activeRuns.delete(runId)
      } else {
        if (entry.kind === 'standalone' && entry.usageKind === BACKGROUND_COMPACTION_USAGE) {
          if (entryInPeriod) {
            observedUsage.push(entry)
            periodUsages.push(entry)
          }
          if (entry.usageNote !== undefined) {
            const list = usagesByNote.get(entry.usageNote)
            if (list === undefined) usagesByNote.set(entry.usageNote, [entry])
            else list.push(entry)
          }
        }
        if (entryInPeriod && isActivity(entry)) {
          if (entry.kind === 'observation-invalid') malformed++
          if (activeRuns.size > 0) covered = true
          else uncoveredEntries.add(entry.id)
        }
      }
    }
    openRuns += activeRuns.size
    const attached = (runId: string, position: number) => {
      const bounds = runBounds.get(runId)
      return (
        bounds !== undefined &&
        bounds.attachedCount === 1 &&
        bounds.attachedPos < position &&
        position <= bounds.firstDetachedPos
      )
    }
    const attributedUsage = new Set<string>()
    let sessionStarts = 0
    for (const [id, chain] of backgroundGroups) {
      const usage = usagesByNote.get(id) ?? EMPTY_USAGES
      let chainInPeriod = false
      let chainAllInPeriod = true
      let firstRunId: string | undefined
      let oneRun = true
      let firstBegan:
        | (BackgroundObservation & {
            readonly value: Extract<CompactionObservation, { kind: 'background-started' }>
          })
        | undefined
      let beganCount = 0
      let firstReady:
        | (BackgroundObservation & {
            readonly value: Extract<CompactionObservation, { kind: 'background-ready' }>
          })
        | undefined
      let readyCount = 0
      let firstEnded:
        | (BackgroundObservation & {
            readonly value: Extract<CompactionObservation, { kind: 'background-ended' }>
          })
        | undefined
      let endedCount = 0
      for (const item of chain) {
        if (inPeriod(item)) chainInPeriod = true
        else chainAllInPeriod = false
        if (firstRunId === undefined) firstRunId = item.value.runId
        else if (firstRunId !== item.value.runId) oneRun = false
        if (item.value.kind === 'background-started') {
          if (beganCount === 0) firstBegan = { ...item, value: item.value }
          beganCount++
        } else if (item.value.kind === 'background-ready') {
          if (readyCount === 0) firstReady = { ...item, value: item.value }
          readyCount++
        } else {
          if (endedCount === 0) firstEnded = { ...item, value: item.value }
          endedCount++
        }
      }
      const began = firstBegan
      const ready = firstReady
      const ended = firstEnded
      let usageInPeriod = false
      if (!chainInPeriod) {
        for (const item of usage) {
          if (inPeriod(item)) {
            usageInPeriod = true
            break
          }
        }
        if (!usageInPeriod) continue
      }
      const unique = oneRun && beganCount <= 1 && readyCount <= 1 && endedCount <= 1
      const knownEnd = unique && ended !== undefined
      const validStart =
        began !== undefined &&
        beganCount === 1 &&
        oneRun &&
        attached(began.value.runId, began.position)
      const validReady =
        validStart &&
        ready !== undefined &&
        readyCount === 1 &&
        ready.position > began.position &&
        ready.value.activeRunOverlapMs <= ready.value.preparationMs
      const validEnd =
        validStart &&
        ended !== undefined &&
        endedCount === 1 &&
        ended.position > began.position &&
        ended.value.activeRunOverlapMs <= ended.value.elapsedMs &&
        (ready === undefined ||
          (validReady &&
            ready.position < ended.position &&
            ready.value.preparationMs <= ended.value.elapsedMs &&
            ready.value.activeRunOverlapMs === ended.value.activeRunOverlapMs))
      const beganInPeriod = began !== undefined && inPeriod(began)
      const readyInPeriod = ready !== undefined && inPeriod(ready)
      const endedInPeriod = ended !== undefined && inPeriod(ended)
      if (began && beganCount === 1 && beganInPeriod) {
        starts++
        sessionStarts++
      }
      if (ready && readyCount === 1 && readyInPeriod) readiness++
      const crosses = !chainAllInPeriod
      if (crosses) crossPeriod++
      const claimed = ended?.value.outcome
      const commitPosition =
        claimed?.kind === 'applied' ? compactionPositions.get(claimed.entryId) : undefined
      const commit = commitPosition === undefined ? undefined : session.entries[commitPosition]
      const validCommit =
        knownEnd &&
        commit?.kind === 'compaction' &&
        !commit.copied &&
        commitPosition !== undefined &&
        commitPosition < ended.position &&
        (began === undefined || commitPosition > began.position) &&
        (ready === undefined || commitPosition > ready.position)
      const complete = validEnd && (claimed?.kind !== 'applied' || (validReady && validCommit))
      if (!complete) incomplete++
      if (unique)
        for (const entry of usage) {
          attributedUsage.add(entry.id)
          if (uncoveredEntries.delete(entry.id)) covered = true
        }
      if (usage.length === 0) preparationsWithoutUsage++
      if (validReady && beganInPeriod && readyInPeriod) {
        preparationMs.push(ready.value.preparationMs)
        overlapMs.push(ready.value.activeRunOverlapMs)
      }
      if (validEnd && beganInPeriod && endedInPeriod) {
        elapsedMs.push(ended.value.elapsedMs)
        if (ready === undefined) overlapMs.push(ended.value.activeRunOverlapMs)
      }
      let outcome = 'incomplete'
      const reason = claimed?.kind === 'discarded' ? claimed.reason : null
      if (knownEnd && claimed?.kind === 'discarded') {
        outcome = reason === 'failure' ? 'failed' : 'discarded'
        if (endedInPeriod) {
          reasons[claimed.reason] = (reasons[claimed.reason] ?? 0) + 1
          if (reason === 'failure') failures++
          else discards++
        }
      } else if (claimed?.kind === 'applied') {
        outcome = 'unattributed-application'
        if (validCommit) {
          outcome = claimed.placement
          const commitInPeriod = inPeriod(commit)
          if (commitInPeriod && commit.usage === 'unknown' && usage.length > 0)
            separatelyRecordedApplications++
          if (endedInPeriod) {
            if (claimed.placement === 'idle') appliedIdle++
            else appliedBoundary++
          }
          if (validEnd && validReady && readyInPeriod && endedInPeriod && commitInPeriod)
            readyWaitMs.push(ended.value.elapsedMs - ready.value.preparationMs)
        } else if (endedInPeriod) unattributedApplications++
      }
      const selectedUsage = usage.length === 0 ? EMPTY_USAGES : usage.filter(inPeriod)
      const total = totals(selectedUsage)
      const refs: string[] = []
      for (const item of chain) refs.push(`${session.ref}#${item.id}`)
      for (const item of usage) refs.push(`${session.ref}#${item.id}`)
      drilldowns.push({
        session: session.ref,
        scope: session.scope,
        preparation: id,
        outcome,
        reason,
        complete,
        crossPeriod: crosses,
        outcomeInPeriod: endedInPeriod,
        usageEntries: total.entries,
        unknownUsage: total.unknown,
        tokens: total.tokens,
        usageOutsidePeriod: usage.length - selectedUsage.length,
        usageCoverage: usage.length === 0 ? 'unobserved' : 'observed',
        refs,
      })
    }
    for (const item of periodUsages) {
      if (!attributedUsage.has(item.id)) unattributedUsage++
    }
    if (covered) instrumentedSessions++
    if (covered && uncoveredEntries.size > 0) partiallyObservedSessions++
    if (covered && uncoveredEntries.size === 0 && sessionStarts === 0) sessionsWithoutStarts++

    for (const chain of nativeGroups.values()) {
      let chainInPeriod = false
      let chainAllInPeriod = true
      let began:
        | (NativeObservation & {
            readonly value: Extract<CompactionObservation, { kind: 'native-started' }>
          })
        | undefined
      let beganCount = 0
      let ended:
        | (NativeObservation & {
            readonly value: Extract<CompactionObservation, { kind: 'native-ended' }>
          })
        | undefined
      let endedCount = 0
      for (const item of chain) {
        if (inPeriod(item)) chainInPeriod = true
        else chainAllInPeriod = false
        if (item.value.kind === 'native-started') {
          if (beganCount === 0) began = { ...item, value: item.value }
          beganCount++
        } else {
          if (endedCount === 0) ended = { ...item, value: item.value }
          endedCount++
        }
      }
      if (!chainInPeriod) continue
      const counts = began === undefined ? undefined : native[began.value.reason]
      if (counts && began && beganCount === 1 && inPeriod(began)) counts.starts++
      const crosses = !chainAllInPeriod
      if (crosses) {
        crossPeriod++
        if (counts) counts.crossPeriod++
      }
      if (
        began === undefined ||
        ended === undefined ||
        beganCount !== 1 ||
        endedCount !== 1 ||
        began.position >= ended.position ||
        began.value.runId !== ended.value.runId ||
        !attached(began.value.runId, began.position)
      ) {
        incomplete++
        if (counts) counts.incomplete++
        continue
      }
      const counted = native[began.value.reason]
      if (inPeriod(ended)) counted[ended.value.outcome]++
      if (!crosses) counted.durations.push(ended.value.elapsedMs)
    }
  }
  let coverage: 'available' | 'partial' | 'unavailable' = 'unavailable'
  if (
    instrumentedSessions === selectedSessions &&
    selectedSessions > 0 &&
    partiallyObservedSessions === 0
  )
    coverage = 'available'
  else if (instrumentedSessions > 0 || observationsCount > 0 || malformed > 0) coverage = 'partial'
  const count = (value: number) => (coverage === 'unavailable' ? null : value)
  return {
    coverage,
    selectedSessions,
    instrumentedSessions,
    partiallyObservedSessions,
    unobservedSessions: selectedSessions - instrumentedSessions,
    openRuns,
    observations: observationsCount,
    starts: count(starts),
    readiness: count(readiness),
    appliedIdle: count(appliedIdle),
    appliedBoundary: count(appliedBoundary),
    discards: count(discards),
    failures: count(failures),
    discardReasons: reasons,
    preparationMs,
    readyWaitMs,
    overlapMs,
    elapsedMs,
    native,
    observedUsage: totals(observedUsage),
    unattributedUsage,
    preparationsWithoutUsage,
    unattributedApplications,
    separatelyRecordedApplications,
    incomplete,
    crossPeriod,
    malformed,
    sessionsWithoutStarts,
    drilldowns,
  }
}
export type CompactionReport = ReturnType<typeof compactionReport>
