import { join } from 'node:path'
import * as Arr from 'effect/Array'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { orUnavailable, percent, renderUsageChart, seconds, size } from './usage-charts.ts'
import { compactionReport, type CompactionReport, compactionSession } from './usage-compaction.ts'
import { ERROR_OUTCOMES, ROLES, type TokenTotals, USAGE_SOURCES } from './usage-export.ts'
import {
  type Analysis,
  analyze,
  analyzeSession,
  type Comparison,
  compare,
  type Drilldowns,
  drilldowns,
  exportNames,
  type GroupRow,
  nearestRanks,
  type Period,
  type PeriodSummary,
  privateNames,
  summarize,
} from './usage-report.ts'
import { readSessions, type SessionRecord } from './usage-sessions.ts'

export class UsageProfileError extends Schema.TaggedError<
  UsageProfileError,
  { readonly brand: unique symbol }
>()('UsageProfileError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const ALL_TIME: Period = { label: 'all', start: undefined, end: undefined }

const decodeDay = Schema.decodeUnknownOption(
  Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))
)
const decodeInstant = Schema.decodeUnknownOption(Schema.DateTimeUtcFromString)

const day = (text: string): Effect.Effect<number | undefined, UsageProfileError> => {
  if (text === '') return Effect.undefined
  const instant = Option.flatMap(decodeDay(text), valid => decodeInstant(`${valid}T00:00:00Z`))
  return Option.isSome(instant) && DateTime.formatIsoDateUtc(instant.value) === text
    ? Effect.succeed(DateTime.toEpochMillis(instant.value))
    : Effect.fail(
        new UsageProfileError({ message: `Invalid period date "${text}": use YYYY-MM-DD` })
      )
}

export const parsePeriod = Effect.fn('parsePeriod')(function* (text: string) {
  const parts = text.split('..')
  if (parts.length !== 2)
    return yield* new UsageProfileError({
      message: `Invalid period "${text}": use START..END, either side optional, START inclusive and END exclusive`,
    })
  const [from = '', to = ''] = parts
  const start = yield* day(from)
  const end = yield* day(to)
  if (start !== undefined && end !== undefined && start >= end)
    return yield* new UsageProfileError({
      message: `Empty period "${text}": START must precede END`,
    })
  return start === undefined && end === undefined
    ? ALL_TIME
    : { label: `${from}..${to}`, start, end }
})

type Selection =
  | { readonly kind: 'report'; readonly periods: readonly [Period, ...Period[]] }
  | { readonly kind: 'export'; readonly period: Period; readonly directory: string }

interface ProfileOptions {
  readonly dataHome: string
  readonly selection: Selection
}

type PrivatePeriod = PeriodSummary & {
  readonly compaction: CompactionReport
  readonly drilldowns: Drilldowns
}

export interface Report {
  readonly selection: readonly string[]
  readonly sources: {
    readonly leadFiles: number
    readonly childFiles: number
    readonly undecodableLines: number
    readonly copiedEntries: number
  }
  readonly periods: readonly PrivatePeriod[]
  readonly comparison: Comparison | null
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`

const exportFiles = Effect.fn('exportFiles')(function* (
  analysis: Analysis,
  period: Period,
  directory: string
) {
  const summary = summarize(analysis.facts, period, exportNames)
  const content = json({
    period: { start: summary.period.start, end: summary.period.end },
    undecodableLinesInDataHome: analysis.undecodableLines,
    sample: summary.sample,
    usage: summary.usage,
    attribution: summary.attribution,
    scripts: summary.scripts,
    operations: summary.operations,
    context: summary.context,
    quiet: summary.quiet,
    lead: summary.lead,
  })
  const chart = yield* renderUsageChart(content).pipe(
    Effect.mapError(
      cause => new UsageProfileError({ message: `Invalid usage export: ${cause.message}`, cause })
    )
  )
  return [
    [join(directory, 'usage-baseline.json'), content],
    [join(directory, 'usage.svg'), chart],
  ] as const
})

const measured = (session: SessionRecord) => ({
  analysis: analyzeSession(session),
  compaction: compactionSession(session),
})

export const profileUsage = Effect.fn('profileUsage')(function* ({
  dataHome,
  selection,
}: ProfileOptions) {
  const periods: readonly [Period, ...Period[]] =
    selection.kind === 'report' ? selection.periods : [selection.period]
  const [leadSessions, childSessions] = yield* Effect.all(
    [
      readSessions(dataHome, 'sessions', 'lead', measured),
      readSessions(dataHome, 'child-sessions', 'child', measured),
    ],
    { concurrency: 2 }
  )
  const sessions = [...leadSessions, ...childSessions]
  const analysis = analyze(sessions.map(session => session.analysis))
  const compactions = sessions.map(session => session.compaction)
  const reported = periods.map(period => ({
    ...summarize(analysis.facts, period, privateNames),
    compaction: compactionReport(compactions, period),
    drilldowns: drilldowns(analysis.facts, period),
  }))
  const labels = periods.map(period => period.label)
  if (
    reported.every(
      summary =>
        summary.sample === null &&
        (selection.kind === 'export' ||
          (summary.compaction.observations === 0 && summary.compaction.malformed === 0))
    )
  )
    return yield* new UsageProfileError({
      message: `Nothing measurable in ${dataHome} for ${labels.join(', ')} (${sessions.length} session files, ${analysis.undecodableLines} undecodable lines); existing reports were not changed`,
    })
  const report: Report = {
    selection: labels,
    sources: {
      leadFiles: analysis.leadFiles,
      childFiles: analysis.childFiles,
      undecodableLines: analysis.undecodableLines,
      copiedEntries: analysis.copiedEntries,
    },
    periods: reported,
    comparison: compare(reported),
  }
  const reports = join(dataHome, 'usage')
  const privateReport = join(reports, `${labels.join('+')}.json`)
  const exported =
    selection.kind === 'export'
      ? yield* exportFiles(analysis, selection.period, selection.directory)
      : []
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(reports, { recursive: true, mode: 0o700 })
  if (yield* fs.exists(privateReport)) yield* fs.chmod(privateReport, 0o600)
  yield* fs.writeFileString(privateReport, json(report), { mode: 0o600 })
  if (selection.kind === 'export') yield* fs.makeDirectory(selection.directory, { recursive: true })
  yield* Effect.forEach(exported, ([path, content]) => fs.writeFileString(path, content), {
    discard: true,
    concurrency: 'unbounded',
  })
  return formatReport(report, [privateReport, ...exported.map(([path]) => path)])
})

const tokens = (value: number): string => Math.round(value).toLocaleString('en-US')

const duration = (ms: number): string => {
  if (Math.abs(ms) < 60_000) return seconds(ms)
  if (Math.abs(ms) < 3_600_000) return `${(ms / 60_000).toFixed(1)} min`
  return `${(ms / 3_600_000).toFixed(1)} h`
}

const table = (headers: readonly string[], rows: readonly (readonly string[])[]): string[] => {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map(row => row[column]?.length ?? 0))
  )
  const line = (cells: readonly string[]) =>
    `  ${cells
      .map((cell, column) =>
        column === 0 ? cell.padEnd(widths[column] ?? 0) : cell.padStart(widths[column] ?? 0)
      )
      .join('  ')}`
  return [line(headers), ...rows.map(line)]
}

const tokenCells = (totals: TokenTotals, label: string): string[] => [
  label,
  String(totals.entries),
  String(totals.unknown),
  tokens(totals.input),
  tokens(totals.output),
  totals.reasoningEntries === 0 ? 'n/a' : tokens(totals.reasoning),
  tokens(totals.cacheRead),
  tokens(totals.cacheWrite),
  tokens(totals.uncached),
  orUnavailable(totals.cacheReadShare, percent),
]

const TOKEN_HEADERS = [
  'entries',
  'unknown',
  'input',
  'output',
  'reasoning',
  'cache read',
  'cache write',
  'uncached',
  'cache-read share',
]

const groupLines = (title: string, rows: readonly GroupRow[]): string[] =>
  rows.length === 0
    ? []
    : table(
        [title, ...TOKEN_HEADERS],
        rows.map(row => tokenCells(row.tokens, row.key))
      )

const usageLines = (summary: PeriodSummary): string[] => [
  'Usage tokens: cumulative consumption, not context occupancy; reasoning is part of output; unknown usage is not zero',
  ...table(
    ['source', ...TOKEN_HEADERS],
    [
      ...USAGE_SOURCES.map(source => tokenCells(summary.usage.bySource[source], source)),
      tokenCells(summary.usage.total, 'total'),
      tokenCells(summary.usage.requests.first, 'first requests'),
      tokenCells(summary.usage.requests.later, 'later requests'),
    ]
  ),
  ...groupLines(
    'role',
    ROLES.map(role => ({ key: role, tokens: summary.usage.byRole[role] })).filter(
      row => row.tokens.entries + row.tokens.unknown > 0
    )
  ),
  ...groupLines(
    'effort',
    summary.usage.byEffort.map(row => ({ key: row.effort, tokens: row.tokens }))
  ),
  ...groupLines('model', summary.groups.model),
  ...groupLines('skill', summary.groups.skill),
  `Attribution: model unrecorded on ${summary.attribution.modelUnrecorded} and effort on ${summary.attribution.effortUnrecorded} of ${summary.attribution.entries} usage entries; ${summary.attribution.unattributedChildSessions} of ${summary.attribution.childSessions} child sessions without a recorded role`,
]

const scriptLines = ({ scripts }: PeriodSummary): string[] => {
  const { byScope, declaredLimits, nestedCoverage: coverage, outcomes, output } = scripts
  if (scripts.invocations === 0 && coverage.results === 0)
    return ['Codemode scripts: none in this period']
  return [
    `Codemode scripts: ${scripts.invocations} invocations, ${scripts.matched} matched (${outcomes.returned} returned, ${outcomes.execution} execution, ${outcomes.cancelled} cancelled, ${outcomes.blocked} blocked, ${outcomes.invocation} invocation, ${outcomes.unclassified} unclassified), ${scripts.unmatchedCalls} unmatched (${scripts.interruptedUnmatched} interrupted), ${scripts.unmatchedResults} results without a call. A returned script does not establish task correctness.`,
    `  output: ${size(output.bytes)} total (mean ${orUnavailable(output.meanBytes, size)}, median ${orUnavailable(output.medianBytes, size)}, p90 ${orUnavailable(output.p90Bytes, size)}); cut ${output.cut} (${orUnavailable(output.cutShare, percent)}): ${byScope.lead.cut}/${byScope.lead.results} lead, ${byScope.child.cut}/${byScope.child.results} child`,
    `  declared max_output_tokens: ${byScope.lead.declaredLimit}/${byScope.lead.results} lead, ${byScope.child.declaredLimit}/${byScope.child.results} child${declaredLimits.length === 0 ? '' : ` (${declaredLimits.map(({ limit, results }) => `${limit} in ${results}`).join(', ')})`}`,
    `  nested metadata: ${coverage.recorded}/${coverage.results} recorded, ${coverage.missing} missing, ${coverage.malformed} malformed, ${coverage.incomplete} incomplete, ${coverage.malformedCalls} malformed calls, ${coverage.argumentsOmitted} with omitted arguments; mean ${orUnavailable(scripts.meanOpsPerRecordedScript, value => value.toFixed(1))} ops/recorded script`,
  ]
}

const formatActionBreakdown = (
  rows: readonly { readonly key: string; readonly count: number; readonly errors: number }[]
): string =>
  rows
    .map(row => `${row.key} ${row.count}${row.errors === 0 ? '' : ` (${row.errors} err)`}`)
    .join(', ')

const operationLines = ({ operations }: PeriodSummary): string[] => {
  const errorSummary = ERROR_OUTCOMES.filter(outcome => operations.errorOutcomes[outcome] > 0)
    .map(outcome => `${outcome} ${operations.errorOutcomes[outcome]}`)
    .join(', ')
  const { devTools, reads } = operations
  const devToolSummary = [
    devTools.work.length === 0
      ? ''
      : `work: ${formatActionBreakdown(devTools.work)}${devTools.workAccess.length === 0 ? '' : ` [access: ${devTools.workAccess.map(row => `${row.key} ${row.count}`).join(', ')}]`}`,
    devTools.workspace.length === 0
      ? ''
      : `workspace: ${formatActionBreakdown(devTools.workspace)}`,
    devTools.readUrl.length === 0 ? '' : `read_url: ${formatActionBreakdown(devTools.readUrl)}`,
  ].filter(part => part !== '')
  return [
    `Operations: ${operations.total} total (${operations.nested} inside codemode, ${operations.direct} legacy direct); ${operations.ok} ok, ${operations.error} error${errorSummary === '' ? '' : ` (${errorSummary})`}, ${operations.unfinished} unfinished, ${operations.unmatched} unmatched`,
    ...(operations.byTool.length === 0
      ? []
      : table(
          [
            'tool',
            'total',
            'nested',
            'direct',
            'ok',
            'error',
            'unfin',
            'timed',
            'p50 ms',
            'p90 ms',
            'max ms',
            'share',
          ],
          operations.byTool.map(row => [
            row.tool,
            String(row.total),
            String(row.nested),
            String(row.direct),
            String(row.ok),
            String(row.error),
            String(row.unfinished),
            String(row.durations.samples),
            orUnavailable(row.durations.medianMs, value => value.toFixed(1)),
            orUnavailable(row.durations.p90Ms, value => value.toFixed(1)),
            orUnavailable(row.durations.maxMs, value => value.toFixed(1)),
            percent(row.share),
          ])
        )),
    ...(devToolSummary.length === 0 ? [] : [`  dev tools: ${devToolSummary.join('; ')}`]),
    ...(reads.requests === 0 && reads.unknown === 0
      ? []
      : [
          `  internal read requests: ${reads.requests} with a recorded path and range, ${reads.repeated} overlapping an earlier request for the same path on their branch, ${reads.unknown} without usable arguments (requested ranges only; overlap is not proven waste)`,
        ]),
    '  Durations are per nested operation, not additive wall time. Nested return payloads are not recorded by Pi.',
  ]
}

const distributionText = (label: string, value: PeriodSummary['context']['initialTokens']) =>
  value === null
    ? `${label} n/a`
    : `${label} median ${tokens(value.median)}, p90 ${tokens(value.p90)}, max ${tokens(value.max)}`

const summarySizeText = ({
  recorded,
  median,
  p90,
  max,
}: PeriodSummary['context']['summaryBytes']) =>
  recorded === 0 || median === null || p90 === null || max === null
    ? 'summary size n/a'
    : `summary size (${recorded} recorded) median ${size(median)}, p90 ${size(p90)}, max ${size(max)}`

const contextLines = ({ context, compaction }: PrivatePeriod): string[] => [
  `Context per request (input, cache read and cache write tokens of one request): ${context.sessions} sessions started; ${distributionText('initial', context.initialTokens)}; ${distributionText('peak', context.peakTokens)}; ${distributionText('growth', context.growthTokens)}`,
  `  ${context.compactions} compactions, tokens before recorded on ${context.tokensBefore.recorded} (median ${orUnavailable(context.tokensBefore.median, tokens)}); inline synthesis ${tokens(context.synthesis.uncached + context.synthesis.cacheRead + context.synthesis.output)} tokens over ${context.synthesis.entries} entries, ${context.synthesis.unknown} without usable inline usage (${compaction.separatelyRecordedApplications} background applications carry separate usage below, not another missing charge); ${context.afterCompaction.requests} requests after a compaction, ${context.afterCompaction.withoutCacheRead} without cache read (an association, not proof of invalidation)`,
  `  ${summarySizeText(context.summaryBytes)}; archive hint on ${context.archive.hints}/${context.compactions} compactions, ${context.archive.queries} post-compaction archive queries across ${context.archive.sessions} sessions`,
]

const leadLines = ({ lead }: PeriodSummary): string[] => {
  if (lead === null) return ['Lead: no lead request in this period']
  const { scriptCallsPerSession: calls, scriptOutput, children, latency, timeSplit: split } = lead
  const measuredMs = split.modelMs + split.toolMs + split.userMs
  const part = (label: string, ms: number) =>
    `${label} ${duration(ms)}${measuredMs > 0 ? ` (${percent(ms / measuredMs)})` : ''}`
  const legacyNote =
    lead.legacyDirectCalls === 0 ? '' : `; ${lead.legacyDirectCalls} legacy direct calls`
  return [
    `Lead: ${lead.sessions} sessions; codemode scripts per session median ${calls.median}, minimum ${calls.minimum}, maximum ${calls.maximum}${legacyNote}; script output mean ${orUnavailable(scriptOutput.meanBytes, size)} (${scriptOutput.cut} cut of ${scriptOutput.results})`,
    `  children per session mean ${children.meanPerSession.toFixed(2)}, in ${percent(children.sessionShare)} of sessions (${children.agentAttempts} agent attempts), ${children.processAttempts} process attempts`,
    `  model latency p50 ${seconds(latency.p50Ms)}, p90 ${seconds(latency.p90Ms)} over ${latency.requests} requests; time ${[part('model', split.modelMs), part('tools', split.toolMs), part('waiting for you', split.userMs)].join(', ')}`,
  ]
}

const timings = (values: readonly number[]): string => {
  if (!Arr.isReadonlyArrayNonEmpty(values)) return 'n/a'
  const rank = nearestRanks(values)
  return `${values.length} samples, median ${rank(50).toFixed(1)} ms, max ${rank(100).toFixed(1)} ms`
}

const compactionLines = ({ compaction }: PrivatePeriod): string[] => {
  const usage = compaction.observedUsage
  const consumed =
    usage.tokens.input + usage.tokens.output + usage.tokens.cacheRead + usage.tokens.cacheWrite
  const accounting = `  observed background usage: ${tokens(consumed)} tokens in ${usage.entries} records (${usage.unknown} unknown), ${compaction.unattributedUsage} unattributed; ${compaction.preparationsWithoutUsage} preparations without recorded usage. Already in native totals, not another charge or complete provider billing.`
  if (compaction.coverage === 'unavailable')
    return [
      'Private compaction observations: unavailable; no instrumentation in the selected data.',
      accounting,
      '  Insufficient compaction observations for a usefulness assessment.',
    ]
  const nativeCompleted = Object.values(compaction.native).reduce(
    (sum, value) => sum + value.completed,
    0
  )
  const applications = (compaction.appliedIdle ?? 0) + (compaction.appliedBoundary ?? 0)
  return [
    `Private compaction observations: ${compaction.coverage}; ${compaction.instrumentedSessions}/${compaction.selectedSessions} sessions instrumented, ${compaction.partiallyObservedSessions} only partly covered, ${compaction.openRuns} runs without detachment.`,
    `  observed ${compaction.starts} starts, ${compaction.readiness} ready, ${compaction.appliedIdle} idle and ${compaction.appliedBoundary} boundary applications, ${compaction.discards} discards, ${compaction.failures} failures; ${compaction.incomplete} incomplete, ${compaction.crossPeriod} cross-period, ${compaction.malformed} malformed, ${compaction.unattributedApplications} unverified application claims; ${compaction.sessionsWithoutStarts} instrumented sessions without starts`,
    `  discard reasons: ${
      Object.entries(compaction.discardReasons)
        .map(([reason, count]) => `${reason} ${count}`)
        .join(', ') || 'none observed'
    }`,
    `  preparation ${timings(compaction.preparationMs)}; ready wait ${timings(compaction.readyWaitMs)}; start-to-outcome ${timings(compaction.elapsedMs)}; preparation/ordinary-run overlap ${timings(compaction.overlapMs)} (not saved time or useful work)`,
    ...Object.entries(compaction.native).map(
      ([reason, value]) =>
        `  native ${reason}: ${value.starts} starts, ${value.completed} completed, ${value.aborted} aborted, ${value.failed} failed, ${value.incomplete} incomplete, ${value.crossPeriod} cross-period; event spans ${timings(value.durations)} (not full perceived delay)`
    ),
    accounting,
    applications + nativeCompleted === 0
      ? '  Insufficient compaction observations for a usefulness assessment.'
      : '  Observational sample only: usefulness and information loss need user assessment; no causal speedup or quality equivalence is established.',
    ...(compaction.drilldowns.length === 0
      ? []
      : [
          `  Preparations: first ${Math.min(12, compaction.drilldowns.length)} of ${compaction.drilldowns.length}; complete drilldowns are in the private JSON report.`,
          ...table(
            ['session', 'preparation', 'outcome', 'reason', 'coverage', 'usage records', 'entries'],
            compaction.drilldowns
              .slice(0, 12)
              .map(row => [
                row.session,
                row.preparation,
                row.outcome,
                row.reason ?? '-',
                `${row.complete ? 'complete' : 'incomplete'}${row.crossPeriod ? ', cross-period' : ''}${row.outcomeInPeriod ? '' : ', outcome outside period/unrecorded'}`,
                `${row.usageEntries} (${row.unknownUsage} unknown, ${row.usageOutsidePeriod} outside period; ${row.usageCoverage})`,
                row.refs.join(' '),
              ])
          ),
        ]),
  ]
}

const periodLines = (summary: PrivatePeriod): string[] => {
  const { sample } = summary
  if (sample === null)
    return [
      `Period ${summary.period.label}: no requests or tool outcomes`,
      ...compactionLines(summary),
    ]
  const legacyNote =
    sample.legacyDirectCalls === 0
      ? ''
      : `, ${sample.legacyDirectCalls} legacy direct calls in ${sample.legacyDirectSessions} sessions`
  return [
    `Period ${summary.period.label}: ${sample.leadSessions} lead and ${sample.childSessions} child sessions, ${sample.firstDate} to ${sample.lastDate}; ${sample.requests} requests, ${sample.scriptCalls} codemode scripts${legacyNote}, ${sample.operations} operations`,
    ...usageLines(summary),
    '',
    ...scriptLines(summary),
    '',
    ...operationLines(summary),
    '',
    ...contextLines(summary),
    ...compactionLines(summary),
    ...leadLines(summary),
  ]
}

const cell = <A>(value: A | null, format: (value: A) => string) =>
  value === null ? '-' : format(value)

const comparisonLines = (comparison: Comparison | null, labels: readonly string[]): string[] => {
  if (comparison === null) return []
  return [
    `Comparison, inclusive start and exclusive end, against ${comparison.baseline}`,
    ...table(
      ['dimension', 'key', ...labels.map(label => `${label} entries/uncached/share`)],
      comparison.usage.map(row => [
        row.dimension,
        row.key,
        ...row.periods.map(value =>
          cell(
            value,
            present =>
              `${present.entries}/${tokens(present.uncached)}/${orUnavailable(present.cacheReadShare, percent)}`
          )
        ),
      ])
    ),
    ...table(
      ['scripts', ...labels.map(label => `${label} calls/fail/cut/ops`)],
      [
        [
          'codemode',
          ...comparison.scripts.map(value =>
            cell(
              value,
              present =>
                `${present.invocations}/${present.failures}/${present.cut}/${orUnavailable(present.meanOpsPerScript, mean => mean.toFixed(1))}`
            )
          ),
        ],
      ]
    ),
    ...table(
      ['operation', ...labels.map(label => `${label} total/err/p50`)],
      comparison.operations.map(row => [
        row.tool,
        ...row.periods.map(value =>
          cell(
            value,
            present =>
              `${present.total}/${present.errors}/${orUnavailable(present.medianMs, ms => `${ms.toFixed(0)}ms`)}`
          )
        ),
      ])
    ),
    ...comparison.limitations.map(limitation => `Limitation: ${limitation}`),
  ]
}

const formatReport = (report: Report, written: readonly string[]): string =>
  `${[
    `Data home: ${report.sources.leadFiles} lead and ${report.sources.childFiles} child session files; ${report.sources.undecodableLines} undecodable lines skipped; ${report.sources.copiedEntries} copied fork entries excluded`,
    '',
    ...report.periods.flatMap(summary => [...periodLines(summary), '']),
    ...comparisonLines(report.comparison, report.selection),
    `Wrote ${written.join(', ')}`,
  ].join('\n')}\n`
