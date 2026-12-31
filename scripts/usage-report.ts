import * as Arr from 'effect/Array'
import * as DateTime from 'effect/DateTime'
import * as Num from 'effect/Number'
import * as Order from 'effect/Order'
import {
  attributed,
  type CallFact,
  effortOf,
  type Facts,
  modelOf,
  type OperationFact,
  recordedRoles,
  type ScriptFact,
  sessionFacts,
  type UsageFact,
} from './usage-facts.ts'
import {
  type Attribution,
  BASH_QUIET_OUTCOMES,
  type Context,
  type Distribution,
  ERROR_OUTCOMES,
  type ErrorOutcome,
  type ErrorOutcomeCounts,
  EXPORTED_EFFORTS,
  EXPORTED_READ_URL_MODES,
  EXPORTED_TOOLS,
  EXPORTED_WORK_ACCESS,
  EXPORTED_WORK_ACTIONS,
  EXPORTED_WORKSPACE_ACTIONS,
  failureCount,
  type Lead,
  type Operations,
  type Outcome,
  OUTCOMES,
  type OutcomeCounts,
  type QuietSummary,
  type Role,
  ROLES,
  type Sample,
  type Scripts,
  type TokenTotals,
  type TotalsByRole,
  type TotalsBySource,
  USAGE_SOURCES,
} from './usage-export.ts'
import type { SessionRecord, Tokens, Usage } from './usage-sessions.ts'

export interface Period {
  readonly label: string
  readonly start: number | undefined
  readonly end: number | undefined
}

export interface Analysis {
  readonly facts: Facts
  readonly leadFiles: number
  readonly childFiles: number
  readonly undecodableLines: number
  readonly copiedEntries: number
}

interface SessionAnalysis {
  readonly name: string
  readonly scope: SessionRecord['scope']
  readonly facts: Facts
  readonly recordedRoles: readonly (readonly [string, Role])[]
  readonly undecodable: number
  readonly copied: number
}

export const analyzeSession = (session: SessionRecord): SessionAnalysis => ({
  name: session.name,
  scope: session.scope,
  facts: sessionFacts(session, session.scope === 'lead' ? 'lead' : 'unattributed'),
  recordedRoles: recordedRoles(session),
  undecodable: session.undecodable,
  copied: Arr.countBy(session.entries, entry => entry.copied),
})

export const analyze = (sessions: readonly SessionAnalysis[]): Analysis => {
  const recorded = new Map(sessions.flatMap(session => session.recordedRoles))
  const all = sessions.map(session => {
    const role = session.scope === 'lead' ? undefined : recorded.get(session.name)
    return role === undefined ? session.facts : attributed(session.facts, role)
  })
  return {
    facts: {
      usage: all.flatMap(facts => facts.usage),
      calls: all.flatMap(facts => facts.calls),
      results: all.flatMap(facts => facts.results),
      scripts: all.flatMap(facts => facts.scripts),
      operations: all.flatMap(facts => facts.operations),
      compactions: all.flatMap(facts => facts.compactions),
      time: all.flatMap(facts => facts.time),
      attempts: all.flatMap(facts => facts.attempts),
      quiet: all.flatMap(facts => facts.quiet),
    },
    leadFiles: Arr.countBy(sessions, session => session.scope === 'lead'),
    childFiles: Arr.countBy(sessions, session => session.scope === 'child'),
    undecodableLines: Num.sumAll(sessions.map(session => session.undecodable)),
    copiedEntries: Num.sumAll(sessions.map(session => session.copied)),
  }
}

const isoDate = (epochMillis: number): string =>
  DateTime.formatIsoDateUtc(DateTime.makeUnsafe(epochMillis))

export const within =
  (period: Period) =>
  <A extends { readonly at: number }>(fact: A): boolean =>
    (period.start === undefined || fact.at >= period.start) &&
    (period.end === undefined || fact.at < period.end)

export const nearestRanks = (values: Arr.NonEmptyReadonlyArray<number>) => {
  const sorted = Arr.sort(values, Order.Number)
  return (percentile: number): number => sorted[Math.ceil((percentile * sorted.length) / 100) - 1]
}

const distribution = (values: readonly number[]): Distribution => {
  if (!Arr.isReadonlyArrayNonEmpty(values)) return null
  const rank = nearestRanks(values)
  return { median: rank(50), p90: rank(90), max: Arr.max(values, Order.Number) }
}

const isKnown = (usage: Usage): usage is Tokens => usage !== 'unknown'

const tokenTotals = (usages: readonly Usage[]): TokenTotals => {
  const known = usages.filter(isKnown)
  const sum = (field: (tokens: Tokens) => number) => Num.sumAll(known.map(field))
  const input = sum(tokens => tokens.input)
  const cacheRead = sum(tokens => tokens.cacheRead)
  const cacheWrite = sum(tokens => tokens.cacheWrite)
  const prompt = input + cacheRead + cacheWrite
  return {
    entries: known.length,
    unknown: usages.length - known.length,
    input,
    output: sum(tokens => tokens.output),
    reasoning: sum(tokens => tokens.reasoning ?? 0),
    reasoningEntries: Arr.countBy(known, tokens => tokens.reasoning !== undefined),
    cacheRead,
    cacheWrite,
    uncached: input + cacheWrite,
    cacheReadShare: prompt === 0 ? null : cacheRead / prompt,
  }
}

const contextTokens = (usage: Usage): number | undefined =>
  isKnown(usage) ? usage.input + usage.cacheRead + usage.cacheWrite : undefined

const recordOf = <K extends string, V>(
  keys: readonly K[],
  value: (key: K) => V
): Readonly<Record<K, V>> => Object.fromEntries(keys.map(key => [key, value(key)])) as Record<K, V>

const outcomeCounts = (outcomes: readonly Outcome[]): OutcomeCounts =>
  recordOf(OUTCOMES, outcome => Arr.countBy(outcomes, value => value === outcome))

const errorOutcomeCounts = (outcomes: readonly ErrorOutcome[]): ErrorOutcomeCounts =>
  recordOf(ERROR_OUTCOMES, outcome => Arr.countBy(outcomes, value => value === outcome))

interface Names {
  readonly tool: (name: string) => string
  readonly effort: (level: string | undefined) => string
  readonly workAction: (action: string | undefined) => string
  readonly workAccess: (access: string | undefined) => string
  readonly workspaceAction: (action: string | undefined) => string
  readonly readUrlMode: (mode: string) => string
}

export const privateNames: Names = {
  tool: name => name,
  effort: level => level ?? 'unrecorded',
  workAction: action => action ?? 'unrecorded',
  workAccess: access => access ?? 'unrecorded',
  workspaceAction: action => action ?? 'unrecorded',
  readUrlMode: mode => mode,
}

const allowed = (values: readonly string[]) => (value: string) =>
  values.includes(value) ? value : 'other'

export const exportNames: Names = {
  tool: allowed(EXPORTED_TOOLS),
  effort: level => (level === undefined ? 'unrecorded' : allowed(EXPORTED_EFFORTS)(level)),
  workAction: action => (action === undefined ? 'other' : allowed(EXPORTED_WORK_ACTIONS)(action)),
  workAccess: access => (access === undefined ? 'other' : allowed(EXPORTED_WORK_ACCESS)(access)),
  workspaceAction: action =>
    action === undefined ? 'other' : allowed(EXPORTED_WORKSPACE_ACTIONS)(action),
  readUrlMode: allowed(EXPORTED_READ_URL_MODES),
}

export interface GroupRow {
  readonly key: string
  readonly tokens: TokenTotals
}

const groupRows = (usage: readonly UsageFact[], keyOf: (fact: UsageFact) => string): GroupRow[] =>
  Object.entries(Arr.groupBy(usage, keyOf))
    .map(([key, facts]) => ({ key, tokens: tokenTotals(facts.map(fact => fact.usage)) }))
    .toSorted(
      (a, b) =>
        b.tokens.entries + b.tokens.unknown - (a.tokens.entries + a.tokens.unknown) ||
        a.key.localeCompare(b.key)
    )

const totalsOf = <A extends UsageFact>(usage: readonly A[], predicate: (fact: A) => boolean) =>
  tokenTotals(usage.filter(predicate).map(fact => fact.usage))

const scriptsSummary = (
  calls: readonly CallFact[],
  results: Facts['results'],
  scripts: readonly ScriptFact[]
): Scripts => {
  const scriptCalls = calls.filter(call => call.tool === 'codemode')
  const sizes = scripts.map(script => script.bytes)
  const bytes = Num.sumAll(sizes)
  const rank = Arr.isReadonlyArrayNonEmpty(sizes) ? nearestRanks(sizes) : () => null
  const cut = Arr.countBy(scripts, script => script.cut)
  const byScope = {
    lead: { results: 0, cut: 0, declaredLimit: 0 },
    child: { results: 0, cut: 0, declaredLimit: 0 },
  }
  const declaredLimits = new Map<number, number>()
  const nestedCoverage = {
    results: scripts.length,
    recorded: 0,
    missing: 0,
    malformed: 0,
    incomplete: 0,
    malformedCalls: 0,
    argumentsOmitted: 0,
  }
  let nestedOperations = 0
  for (const script of scripts) {
    byScope[script.scope].results++
    if (script.cut) byScope[script.scope].cut++
    if (script.declaredLimit !== undefined) {
      byScope[script.scope].declaredLimit++
      declaredLimits.set(script.declaredLimit, (declaredLimits.get(script.declaredLimit) ?? 0) + 1)
    }
    const { nested } = script
    if (nested.coverage === 'recorded') {
      nestedCoverage.recorded++
      if (!nested.complete) nestedCoverage.incomplete++
      nestedCoverage.malformedCalls += nested.malformedCalls
      nestedCoverage.argumentsOmitted += nested.argumentsOmitted
      nestedOperations += nested.operations
    } else {
      nestedCoverage[nested.coverage]++
    }
  }
  return {
    invocations: scriptCalls.length,
    matched: Arr.countBy(scriptCalls, call => call.outcome !== 'unmatched'),
    unmatchedCalls: Arr.countBy(scriptCalls, call => call.outcome === 'unmatched'),
    interruptedUnmatched: Arr.countBy(
      scriptCalls,
      call => call.outcome === 'unmatched' && call.interrupted
    ),
    unmatchedResults: Arr.countBy(results, result => result.tool === 'codemode' && !result.matched),
    outcomes: outcomeCounts(scriptCalls.map(call => call.outcome)),
    output: {
      bytes,
      meanBytes: sizes.length === 0 ? null : bytes / sizes.length,
      medianBytes: rank(50),
      p90Bytes: rank(90),
      cut,
      cutShare: scripts.length === 0 ? null : cut / scripts.length,
    },
    byScope,
    declaredLimits: [...declaredLimits]
      .toSorted(([a], [b]) => a - b)
      .map(([limit, count]) => ({ limit, results: count })),
    nestedCoverage,
    meanOpsPerRecordedScript:
      nestedCoverage.recorded === 0 ? null : nestedOperations / nestedCoverage.recorded,
  }
}

const actionRows = (
  items: readonly { readonly key: string; readonly isError: boolean }[]
): { readonly key: string; readonly count: number; readonly errors: number }[] =>
  Object.entries(Arr.groupBy(items, item => item.key))
    .map(([key, group]) => ({
      key,
      count: group.length,
      errors: Arr.countBy(group, item => item.isError),
    }))
    .toSorted((a, b) => b.count - a.count || a.key.localeCompare(b.key))

const operationsSummary = (
  operations: readonly OperationFact[],
  scripts: readonly ScriptFact[],
  names: Names
): Operations => {
  const total = operations.length
  const errorOutcomes = errorOutcomeCounts(
    operations.flatMap(op => (op.errorOutcome === undefined ? [] : [op.errorOutcome]))
  )
  const byTool = Object.entries(Arr.groupBy(operations, op => names.tool(op.tool)))
    .map(([tool, group]) => {
      const durations = group.flatMap(op => (op.durationMs === undefined ? [] : [op.durationMs]))
      const rank = Arr.isReadonlyArrayNonEmpty(durations) ? nearestRanks(durations) : () => null
      return {
        tool,
        total: group.length,
        nested: Arr.countBy(group, op => op.via === 'nested'),
        direct: Arr.countBy(group, op => op.via === 'direct'),
        ok: Arr.countBy(group, op => op.status === 'ok'),
        error: Arr.countBy(group, op => op.status === 'error'),
        unfinished: Arr.countBy(group, op => op.status === 'unfinished'),
        unmatched: Arr.countBy(group, op => op.status === 'unmatched'),
        errorOutcomes: errorOutcomeCounts(
          group.flatMap(op => (op.errorOutcome === undefined ? [] : [op.errorOutcome]))
        ),
        share: total === 0 ? 0 : group.length / total,
        durations: {
          samples: durations.length,
          medianMs: rank(50),
          p90Ms: rank(90),
          maxMs: rank(100),
        },
      }
    })
    .toSorted((a, b) => b.total - a.total || a.tool.localeCompare(b.tool))
  const workItems = operations.flatMap(op =>
    op.tool === 'work' && op.input.kind === 'work'
      ? [{ key: names.workAction(op.input.action), isError: op.status === 'error' }]
      : []
  )
  const workAccessCounts = Object.entries(
    Arr.groupBy(
      operations.flatMap(op => {
        if (op.tool !== 'work' || op.input.kind !== 'work') return []
        const raw = op.input.access ?? (op.input.action === 'delegate' ? 'read-only' : undefined)
        return raw === undefined ? [] : [names.workAccess(raw)]
      }),
      key => key
    )
  )
    .map(([key, group]) => ({ key, count: group.length }))
    .toSorted((a, b) => b.count - a.count || a.key.localeCompare(b.key))
  const workspaceItems = operations.flatMap(op =>
    op.tool === 'workspace' && op.input.kind === 'workspace'
      ? [{ key: names.workspaceAction(op.input.action), isError: op.status === 'error' }]
      : []
  )
  const readUrlItems = operations.flatMap(op =>
    op.tool === 'read_url' && op.input.kind === 'read-url'
      ? [{ key: names.readUrlMode(op.input.mode), isError: op.status === 'error' }]
      : []
  )
  return {
    total,
    nested: Arr.countBy(operations, op => op.via === 'nested'),
    direct: Arr.countBy(operations, op => op.via === 'direct'),
    ok: Arr.countBy(operations, op => op.status === 'ok'),
    error: Arr.countBy(operations, op => op.status === 'error'),
    unfinished: Arr.countBy(operations, op => op.status === 'unfinished'),
    unmatched: Arr.countBy(operations, op => op.status === 'unmatched'),
    errorOutcomes,
    reads: {
      requests: Num.sumAll(scripts.map(script => script.reads.requests)),
      repeated: Num.sumAll(scripts.map(script => script.reads.repeated)),
      unknown: Num.sumAll(scripts.map(script => script.reads.unknown)),
    },
    devTools: {
      work: actionRows(workItems),
      workAccess: workAccessCounts,
      workspace: actionRows(workspaceItems),
      readUrl: actionRows(readUrlItems),
    },
    byTool,
  }
}

type RequestFact = Extract<UsageFact, { source: 'assistant' }>

const isRequest = (fact: UsageFact): fact is RequestFact => fact.source === 'assistant'

const contextSummary = (
  usage: readonly UsageFact[],
  compactions: Facts['compactions'],
  operations: Facts['operations']
): Context => {
  const requests = usage.filter(isRequest)
  const sessions = Object.values(Arr.groupBy(requests, fact => fact.session)).flatMap(group => {
    const sizes = group.flatMap(fact => {
      const size = contextTokens(fact.usage)
      return size === undefined ? [] : [size]
    })
    const initial = group.find(fact => fact.first)
    return Arr.isReadonlyArrayNonEmpty(sizes)
      ? [
          {
            peak: Arr.max(sizes, Order.Number),
            initial: initial === undefined ? undefined : contextTokens(initial.usage),
          },
        ]
      : []
  })
  const started = sessions.flatMap(session =>
    session.initial === undefined ? [] : [{ initial: session.initial, peak: session.peak }]
  )
  const recorded = compactions.flatMap(fact =>
    fact.tokensBefore === undefined ? [] : [fact.tokensBefore]
  )
  const summarySizes = compactions.flatMap(fact =>
    fact.summaryBytes === undefined ? [] : [fact.summaryBytes]
  )
  const summaryDistribution = distribution(summarySizes)
  const archiveQueries = operations.filter(operation => operation.archiveQuery)
  const archiveSessions = Arr.dedupe(archiveQueries.map(operation => operation.session)).length
  const after = requests.filter(fact => fact.afterCompaction)
  return {
    sessions: started.length,
    initialTokens: distribution(started.map(session => session.initial)),
    peakTokens: distribution(sessions.map(session => session.peak)),
    growthTokens: distribution(started.map(session => session.peak - session.initial)),
    compactions: compactions.length,
    tokensBefore: {
      recorded: recorded.length,
      total: Num.sumAll(recorded),
      median: Arr.isReadonlyArrayNonEmpty(recorded) ? nearestRanks(recorded)(50) : null,
    },
    summaryBytes: {
      recorded: summarySizes.length,
      median: summaryDistribution?.median ?? null,
      p90: summaryDistribution?.p90 ?? null,
      max: summaryDistribution?.max ?? null,
    },
    archive: {
      hints: Arr.countBy(compactions, fact => fact.hasArchiveHint),
      queries: archiveQueries.length,
      sessions: archiveSessions,
    },
    synthesis: totalsOf(
      usage,
      fact => fact.source === 'compaction' || fact.source === 'branch-summary'
    ),
    afterCompaction: {
      requests: after.length,
      withoutCacheRead: Arr.countBy(
        after,
        fact => isKnown(fact.usage) && fact.usage.cacheRead === 0
      ),
    },
  }
}

const quietSourceCounts = (episodes: Facts['quiet']) => ({
  episodes: episodes.length,
  parked: Arr.countBy(episodes, item => item.classification === 'parked'),
  busy: Arr.countBy(episodes, item => item.classification === 'busy'),
  unknown: Arr.countBy(episodes, item => item.classification === 'unknown'),
  parkedWithNetwork: Arr.countBy(
    episodes,
    item => item.classification === 'parked' && item.hasNetworkSockets
  ),
})

const quietSummary = (episodes: Facts['quiet']): QuietSummary => {
  const bash = episodes.filter(item => item.source === 'bash')
  const work = episodes.filter(item => item.source === 'work')
  return {
    total: episodes.length,
    bash: {
      ...quietSourceCounts(bash),
      outcomes: recordOf(BASH_QUIET_OUTCOMES, outcome =>
        Arr.countBy(bash, item => item.outcome === outcome)
      ),
    },
    work: quietSourceCounts(work),
  }
}

const leadSummary = (facts: Facts, period: Period): Lead => {
  const inPeriod = within(period)
  const requests = facts.usage.filter(
    (fact): fact is RequestFact => isRequest(fact) && fact.role === 'lead' && inPeriod(fact)
  )
  if (!Arr.isReadonlyArrayNonEmpty(requests)) return null
  const sessions = Arr.dedupe(Arr.map(requests, fact => fact.session))
  const measured = new Set(sessions)
  const inSessions = <A extends { readonly session: string; readonly at: number }>(
    values: readonly A[]
  ) => values.filter(value => measured.has(value.session) && inPeriod(value))
  const calls = inSessions(facts.calls)
  const scriptCalls = calls.filter(call => call.tool === 'codemode')
  const legacyDirectCalls = calls.length - scriptCalls.length
  const scriptsBySession = Arr.groupBy(scriptCalls, call => call.session)
  const perSession = Arr.map(sessions, session => scriptsBySession[session]?.length ?? 0)
  const scripts = inSessions(facts.scripts)
  const scriptSizes = scripts.map(script => script.bytes)
  const scriptBytes = Num.sumAll(scriptSizes)
  const scriptRank = Arr.isReadonlyArrayNonEmpty(scriptSizes)
    ? nearestRanks(scriptSizes)
    : () => null
  const attemptsIn = Arr.groupBy(
    inSessions(facts.attempts),
    fact => `${fact.kind}\u0000${fact.session}`
  )
  const distinct = (session: string, kind: 'agent' | 'process') =>
    new Set(attemptsIn[`${kind}\u0000${session}`]?.map(fact => fact.attempt)).size
  const children = sessions.map(session => distinct(session, 'agent'))
  const agentAttempts = Num.sumAll(children)
  const latency = nearestRanks(Arr.map(requests, fact => fact.latencyMs))
  const time = inSessions(facts.time)
  const spent = (category: 'model' | 'tool' | 'user') =>
    Num.sumAll(time.filter(fact => fact.category === category).map(fact => fact.ms))
  return {
    sessions: sessions.length,
    scriptCallsPerSession: {
      median: nearestRanks(perSession)(50),
      minimum: Arr.min(perSession, Order.Number),
      maximum: Arr.max(perSession, Order.Number),
    },
    legacyDirectCalls,
    scriptOutput: {
      results: scripts.length,
      bytes: scriptBytes,
      meanBytes: scriptSizes.length === 0 ? null : scriptBytes / scriptSizes.length,
      medianBytes: scriptRank(50),
      p90Bytes: scriptRank(90),
      cut: Arr.countBy(scripts, script => script.cut),
    },
    children: {
      agentAttempts,
      processAttempts: Num.sumAll(sessions.map(session => distinct(session, 'process'))),
      meanPerSession: agentAttempts / sessions.length,
      sessionShare: Arr.countBy(children, value => value > 0) / sessions.length,
    },
    latency: {
      requests: requests.length,
      p50Ms: latency(50),
      p90Ms: latency(90),
    },
    timeSplit: { modelMs: spent('model'), toolMs: spent('tool'), userMs: spent('user') },
  }
}

export interface PeriodSummary {
  readonly period: {
    readonly label: string
    readonly start: string | null
    readonly end: string | null
  }
  readonly sample: Sample | null
  readonly usage: {
    readonly total: TokenTotals
    readonly bySource: typeof TotalsBySource.Type
    readonly requests: { readonly first: TokenTotals; readonly later: TokenTotals }
    readonly byRole: typeof TotalsByRole.Type
    readonly byEffort: readonly { readonly effort: string; readonly tokens: TokenTotals }[]
  }
  readonly groups: {
    readonly model: readonly GroupRow[]
    readonly skill: readonly GroupRow[]
  }
  readonly attribution: Attribution
  readonly scripts: Scripts
  readonly operations: Operations
  readonly context: Context
  readonly quiet: QuietSummary
  readonly lead: Lead
}

export const summarize = (facts: Facts, period: Period, names: Names): PeriodSummary => {
  const inPeriod = within(period)
  const usage = facts.usage.filter(inPeriod)
  const calls = facts.calls.filter(inPeriod)
  const results = facts.results.filter(inPeriod)
  const scripts = facts.scripts.filter(inPeriod)
  const operations = facts.operations.filter(inPeriod)
  const located = [...usage, ...calls, ...results]
  const sessionsOf = (role: (role: Role) => boolean) =>
    new Set(located.flatMap(fact => (role(fact.role) ? [fact.session] : [])))
  const childSessions = sessionsOf(role => role !== 'lead')
  const legacyDirect = calls.filter(call => call.tool !== 'codemode')
  const legacyDirectSessions = new Set(legacyDirect.map(call => call.session)).size
  const times = located.map(fact => fact.at)
  const requests = usage.filter(isRequest)
  return {
    period: {
      label: period.label,
      start: period.start === undefined ? null : isoDate(period.start),
      end: period.end === undefined ? null : isoDate(period.end),
    },
    sample: Arr.isReadonlyArrayNonEmpty(times)
      ? {
          leadSessions: sessionsOf(role => role === 'lead').size,
          childSessions: childSessions.size,
          legacyDirectSessions,
          requests: requests.length,
          scriptCalls: calls.length - legacyDirect.length,
          legacyDirectCalls: legacyDirect.length,
          operations: operations.length,
          firstDate: isoDate(Arr.min(times, Order.Number)),
          lastDate: isoDate(Arr.max(times, Order.Number)),
        }
      : null,
    usage: {
      total: tokenTotals(usage.map(fact => fact.usage)),
      bySource: recordOf(USAGE_SOURCES, source => totalsOf(usage, fact => fact.source === source)),
      requests: {
        first: totalsOf(requests, fact => fact.first),
        later: totalsOf(requests, fact => !fact.first),
      },
      byRole: recordOf(ROLES, role => totalsOf(usage, fact => fact.role === role)),
      byEffort: groupRows(usage, fact => names.effort(effortOf(fact))).map(row => ({
        effort: row.key,
        tokens: row.tokens,
      })),
    },
    groups: {
      model: groupRows(usage, fact => modelOf(fact) ?? 'unrecorded'),
      skill: groupRows(usage, fact => fact.skill ?? 'none'),
    },
    attribution: {
      entries: usage.length,
      modelUnrecorded: Arr.countBy(usage, fact => modelOf(fact) === undefined),
      effortUnrecorded: Arr.countBy(usage, fact => effortOf(fact) === undefined),
      childSessions: childSessions.size,
      unattributedChildSessions: sessionsOf(role => role === 'unattributed').size,
    },
    scripts: scriptsSummary(calls, results, scripts),
    operations: operationsSummary(operations, scripts, names),
    context: contextSummary(usage, facts.compactions.filter(inPeriod), operations),
    quiet: quietSummary(facts.quiet.filter(inPeriod)),
    lead: leadSummary(facts, period),
  }
}

const DRILLDOWN_ROWS = 10

interface Refs {
  readonly total: number
  readonly refs: readonly string[]
}

const capped = (refs: readonly string[]): Refs => ({
  total: refs.length,
  refs: refs.slice(0, DRILLDOWN_ROWS),
})

export interface Drilldowns {
  readonly scriptOutcomes: Record<Exclude<Outcome, 'returned'>, Refs>
  readonly cutScripts: Refs
  readonly operationErrors: Record<ErrorOutcome, Refs>
  readonly unfinishedOperations: Refs
  readonly unmatchedResults: Refs
}

export const drilldowns = (facts: Facts, period: Period): Drilldowns => {
  const inPeriod = within(period)
  const scriptCalls = facts.calls.filter(call => call.tool === 'codemode' && inPeriod(call))
  const scripts = facts.scripts.filter(inPeriod)
  const operations = facts.operations.filter(inPeriod)
  const scriptRef = (outcome: Exclude<Outcome, 'returned'>) =>
    capped(scriptCalls.filter(call => call.outcome === outcome).map(call => call.ref))
  const opErrorRef = (outcome: ErrorOutcome) =>
    capped(
      operations
        .filter(op => op.status === 'error' && op.errorOutcome === outcome)
        .map(op => op.ref)
    )
  return {
    scriptOutcomes: {
      invocation: scriptRef('invocation'),
      execution: scriptRef('execution'),
      blocked: scriptRef('blocked'),
      cancelled: scriptRef('cancelled'),
      unclassified: scriptRef('unclassified'),
      unmatched: scriptRef('unmatched'),
    },
    cutScripts: capped(scripts.filter(script => script.cut).map(script => script.ref)),
    operationErrors: {
      invocation: opErrorRef('invocation'),
      execution: opErrorRef('execution'),
      blocked: opErrorRef('blocked'),
      cancelled: opErrorRef('cancelled'),
      unclassified: opErrorRef('unclassified'),
    },
    unfinishedOperations: capped(
      operations.filter(op => op.status === 'unfinished').map(op => op.ref)
    ),
    unmatchedResults: capped(
      facts.results.filter(fact => inPeriod(fact) && !fact.matched).map(fact => fact.ref)
    ),
  }
}

interface UsageRow {
  readonly dimension: 'role' | 'model' | 'effort' | 'skill'
  readonly key: string
  readonly periods: readonly ({
    readonly entries: number
    readonly uncached: number
    readonly output: number
    readonly cacheReadShare: number | null
  } | null)[]
}

interface ScriptComparisonPoint {
  readonly invocations: number
  readonly failures: number
  readonly cut: number
  readonly bytes: number
  readonly meanOpsPerScript: number | null
}

interface OperationComparisonRow {
  readonly tool: string
  readonly periods: readonly ({
    readonly total: number
    readonly nested: number
    readonly direct: number
    readonly errors: number
    readonly medianMs: number | null
  } | null)[]
}

export interface Comparison {
  readonly baseline: string
  readonly usage: readonly UsageRow[]
  readonly scripts: readonly (ScriptComparisonPoint | null)[]
  readonly operations: readonly OperationComparisonRow[]
  readonly limitations: readonly string[]
}

const keysOf = <A>(lists: readonly (readonly A[])[], key: (value: A) => string): string[] =>
  [...new Set(lists.flatMap(list => list.map(key)))].toSorted()

export const compare = (summaries: readonly PeriodSummary[]): Comparison | null => {
  const [baseline] = summaries
  if (baseline === undefined || summaries.length < 2) return null
  const usageDimension = (
    dimension: UsageRow['dimension'],
    rowsOf: (summary: PeriodSummary) => readonly GroupRow[]
  ): UsageRow[] =>
    keysOf(summaries.map(rowsOf), row => row.key).map(key => ({
      dimension,
      key,
      periods: summaries.map(summary => {
        const tokens = rowsOf(summary).find(row => row.key === key)?.tokens
        return tokens === undefined || tokens.entries + tokens.unknown === 0
          ? null
          : {
              entries: tokens.entries + tokens.unknown,
              uncached: tokens.uncached,
              output: tokens.output,
              cacheReadShare: tokens.cacheReadShare,
            }
      }),
    }))
  const usage = [
    ...usageDimension('role', summary =>
      ROLES.map(role => ({ key: role, tokens: summary.usage.byRole[role] }))
    ),
    ...usageDimension('model', summary => summary.groups.model),
    ...usageDimension('effort', summary =>
      summary.usage.byEffort.map(row => ({ key: row.effort, tokens: row.tokens }))
    ),
    ...usageDimension('skill', summary => summary.groups.skill),
  ]
  const scripts = summaries.map(summary =>
    summary.scripts.invocations === 0 && summary.scripts.nestedCoverage.results === 0
      ? null
      : {
          invocations: summary.scripts.invocations,
          failures: failureCount(summary.scripts.outcomes),
          cut: summary.scripts.output.cut,
          bytes: summary.scripts.output.bytes,
          meanOpsPerScript: summary.scripts.meanOpsPerRecordedScript,
        }
  )
  const operations = keysOf(
    summaries.map(summary => summary.operations.byTool),
    row => row.tool
  ).map(tool => ({
    tool,
    periods: summaries.map(summary => {
      const row = summary.operations.byTool.find(candidate => candidate.tool === tool)
      return row === undefined
        ? null
        : {
            total: row.total,
            nested: row.nested,
            direct: row.direct,
            errors: row.error,
            medianMs: row.durations.medianMs,
          }
    }),
  }))
  const rows = [...usage, ...operations]
  const partial = Arr.countBy(rows, row => row.periods.includes(null))
  return {
    baseline: baseline.period.label,
    usage,
    scripts,
    operations,
    limitations: [
      ...summaries.flatMap(summary =>
        summary.sample === null ? [`${summary.period.label} has no measurable entries`] : []
      ),
      ...(partial === 0
        ? []
        : [
            `${partial} of ${rows.length} rows have no data in at least one period; their changes are not comparable`,
          ]),
    ],
  }
}
