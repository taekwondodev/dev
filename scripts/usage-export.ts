import * as Num from 'effect/Number'
import * as Schema from 'effect/Schema'

export const ROLES = ['lead', 'child', 'unattributed'] as const
export type Role = (typeof ROLES)[number]

export const USAGE_SOURCES = [
  'assistant',
  'tool',
  'standalone',
  'compaction',
  'branch-summary',
] as const

export const OUTCOMES = [
  'returned',
  'invocation',
  'execution',
  'blocked',
  'cancelled',
  'unclassified',
  'unmatched',
] as const
export type Outcome = (typeof OUTCOMES)[number]

export const ERROR_OUTCOMES = [
  'invocation',
  'execution',
  'blocked',
  'cancelled',
  'unclassified',
] as const
export type ErrorOutcome = (typeof ERROR_OUTCOMES)[number]

const FAILURE_OUTCOMES = ['invocation', 'execution', 'blocked', 'unclassified'] as const

export const EXPORTED_TOOLS = [
  'read',
  'bash',
  'edit',
  'write',
  'grep',
  'find',
  'ls',
  'work',
  'git_inspect',
  'workspace',
  'read_url',
] as const

export const EXPORTED_EFFORTS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const

export const EXPORTED_WORK_ACTIONS = [
  'process',
  'delegate',
  'dispatch',
  'list',
  'inspect',
  'cancel',
] as const

export const EXPORTED_WORK_ACCESS = ['read-only', 'write'] as const

export const EXPORTED_WORKSPACE_ACTIONS = ['status', 'resume', 'isolate', 'artifacts'] as const

export const EXPORTED_READ_URL_MODES = ['auto', 'browser', 'continuation'] as const

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const Share = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
const IsoDate = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))

export const TokenTotals = Schema.Struct({
  entries: Count,
  unknown: Count,
  input: Amount,
  output: Amount,
  reasoning: Amount,
  reasoningEntries: Count,
  cacheRead: Amount,
  cacheWrite: Amount,
  uncached: Amount,
  cacheReadShare: Schema.NullOr(Share),
})
export type TokenTotals = typeof TokenTotals.Type

export const OutcomeCounts = Schema.Record(Schema.Literals(OUTCOMES), Count)
export type OutcomeCounts = typeof OutcomeCounts.Type

export const ErrorOutcomeCounts = Schema.Record(Schema.Literals(ERROR_OUTCOMES), Count)
export type ErrorOutcomeCounts = typeof ErrorOutcomeCounts.Type

export const TotalsByRole = Schema.Record(Schema.Literals(ROLES), TokenTotals)
export const TotalsBySource = Schema.Record(Schema.Literals(USAGE_SOURCES), TokenTotals)

export const failureCount = (outcomes: OutcomeCounts): number =>
  Num.sumAll(FAILURE_OUTCOMES.map(outcome => outcomes[outcome]))

const ScopeScripts = Schema.Struct({
  results: Count,
  cut: Count,
  declaredLimit: Count,
})

export const Scripts = Schema.Struct({
  invocations: Count,
  matched: Count,
  unmatchedCalls: Count,
  interruptedUnmatched: Count,
  unmatchedResults: Count,
  outcomes: OutcomeCounts,
  output: Schema.Struct({
    bytes: Count,
    meanBytes: Schema.NullOr(Amount),
    medianBytes: Schema.NullOr(Count),
    p90Bytes: Schema.NullOr(Count),
    cut: Count,
    cutShare: Schema.NullOr(Share),
  }),
  byScope: Schema.Struct({
    lead: ScopeScripts,
    child: ScopeScripts,
  }),
  declaredLimits: Schema.Array(Schema.Struct({ limit: Count, results: Count })),
  nestedCoverage: Schema.Struct({
    results: Count,
    recorded: Count,
    missing: Count,
    malformed: Count,
    incomplete: Count,
    malformedCalls: Count,
    argumentsOmitted: Count,
  }),
  meanOpsPerRecordedScript: Schema.NullOr(Amount),
})
export type Scripts = typeof Scripts.Type

const DurationSummary = Schema.Struct({
  samples: Count,
  medianMs: Schema.NullOr(Amount),
  p90Ms: Schema.NullOr(Amount),
  maxMs: Schema.NullOr(Amount),
})

const operationRow = <Name extends Schema.Top>(tool: Name) =>
  Schema.Struct({
    tool,
    total: Count,
    nested: Count,
    direct: Count,
    ok: Count,
    error: Count,
    unfinished: Count,
    unmatched: Count,
    errorOutcomes: ErrorOutcomeCounts,
    share: Share,
    durations: DurationSummary,
  })

const actionRow = <Key extends Schema.Top>(key: Key) =>
  Schema.Struct({
    key,
    count: Count,
    errors: Count,
  })

const devTools = <
  WorkAction extends Schema.Top,
  WorkAccess extends Schema.Top,
  WorkspaceAction extends Schema.Top,
  ReadUrlMode extends Schema.Top,
>(
  workAction: WorkAction,
  workAccess: WorkAccess,
  workspaceAction: WorkspaceAction,
  readUrlMode: ReadUrlMode
) =>
  Schema.Struct({
    work: Schema.Array(actionRow(workAction)),
    workAccess: Schema.Array(Schema.Struct({ key: workAccess, count: Count })),
    workspace: Schema.Array(actionRow(workspaceAction)),
    readUrl: Schema.Array(actionRow(readUrlMode)),
  })

const operations = <
  ToolName extends Schema.Top,
  WorkAction extends Schema.Top,
  WorkAccess extends Schema.Top,
  WorkspaceAction extends Schema.Top,
  ReadUrlMode extends Schema.Top,
>(
  tool: ToolName,
  workAction: WorkAction,
  workAccess: WorkAccess,
  workspaceAction: WorkspaceAction,
  readUrlMode: ReadUrlMode
) =>
  Schema.Struct({
    total: Count,
    nested: Count,
    direct: Count,
    ok: Count,
    error: Count,
    unfinished: Count,
    unmatched: Count,
    errorOutcomes: ErrorOutcomeCounts,
    reads: Schema.Struct({
      requests: Count,
      repeated: Count,
      unknown: Count,
    }),
    devTools: devTools(workAction, workAccess, workspaceAction, readUrlMode),
    byTool: Schema.Array(operationRow(tool)),
  })

const Operations = operations(
  Schema.String,
  Schema.String,
  Schema.String,
  Schema.String,
  Schema.String
)
export type Operations = typeof Operations.Type

const Distribution = Schema.NullOr(Schema.Struct({ median: Amount, p90: Amount, max: Amount }))
export type Distribution = typeof Distribution.Type

export const Context = Schema.Struct({
  sessions: Count,
  initialTokens: Distribution,
  peakTokens: Distribution,
  growthTokens: Distribution,
  compactions: Count,
  tokensBefore: Schema.Struct({ recorded: Count, total: Amount, median: Schema.NullOr(Amount) }),
  summaryBytes: Schema.Struct({
    recorded: Count,
    median: Schema.NullOr(Amount),
    p90: Schema.NullOr(Amount),
    max: Schema.NullOr(Amount),
  }),
  archive: Schema.Struct({ hints: Count, queries: Count, sessions: Count }),
  synthesis: TokenTotals,
  afterCompaction: Schema.Struct({ requests: Count, withoutCacheRead: Count }),
})
export type Context = typeof Context.Type

export const BASH_QUIET_OUTCOMES = ['resumed', 'completed', 'cancelled', 'timeout'] as const

const QuietSourceSummary = Schema.Struct({
  episodes: Count,
  parked: Count,
  busy: Count,
  unknown: Count,
  parkedWithNetwork: Count,
})

export const QuietSummary = Schema.Struct({
  total: Count,
  bash: Schema.Struct({
    ...QuietSourceSummary.fields,
    outcomes: Schema.Record(Schema.Literals(BASH_QUIET_OUTCOMES), Count),
  }),
  work: QuietSourceSummary,
})
export type QuietSummary = typeof QuietSummary.Type

export const Lead = Schema.NullOr(
  Schema.Struct({
    sessions: Count,
    scriptCallsPerSession: Schema.Struct({ median: Count, minimum: Count, maximum: Count }),
    legacyDirectCalls: Count,
    scriptOutput: Schema.Struct({
      results: Count,
      bytes: Count,
      meanBytes: Schema.NullOr(Amount),
      medianBytes: Schema.NullOr(Count),
      p90Bytes: Schema.NullOr(Count),
      cut: Count,
    }),
    children: Schema.Struct({
      agentAttempts: Count,
      processAttempts: Count,
      meanPerSession: Amount,
      sessionShare: Share,
    }),
    latency: Schema.Struct({ requests: Count, p50Ms: Schema.Finite, p90Ms: Schema.Finite }),
    timeSplit: Schema.Struct({
      modelMs: Schema.Finite,
      toolMs: Schema.Finite,
      userMs: Schema.Finite,
    }),
  })
)
export type Lead = typeof Lead.Type

export const Attribution = Schema.Struct({
  entries: Count,
  modelUnrecorded: Count,
  effortUnrecorded: Count,
  childSessions: Count,
  unattributedChildSessions: Count,
})
export type Attribution = typeof Attribution.Type

export const Sample = Schema.Struct({
  leadSessions: Count,
  childSessions: Count,
  legacyDirectSessions: Count,
  requests: Count,
  scriptCalls: Count,
  legacyDirectCalls: Count,
  operations: Count,
  firstDate: IsoDate,
  lastDate: IsoDate,
})
export type Sample = typeof Sample.Type

const ExportedTool = Schema.Literals([...EXPORTED_TOOLS, 'other'])
const ExportedWorkAction = Schema.Literals([...EXPORTED_WORK_ACTIONS, 'other'])
const ExportedWorkAccess = Schema.Literals([...EXPORTED_WORK_ACCESS, 'other'])
const ExportedWorkspaceAction = Schema.Literals([...EXPORTED_WORKSPACE_ACTIONS, 'other'])
const ExportedReadUrlMode = Schema.Literals([...EXPORTED_READ_URL_MODES, 'other'])

export const UsageExport = Schema.Struct({
  period: Schema.Struct({ start: Schema.NullOr(IsoDate), end: Schema.NullOr(IsoDate) }),
  undecodableLinesInDataHome: Count,
  sample: Sample,
  usage: Schema.Struct({
    total: TokenTotals,
    bySource: TotalsBySource,
    requests: Schema.Struct({ first: TokenTotals, later: TokenTotals }),
    byRole: TotalsByRole,
    byEffort: Schema.Array(
      Schema.Struct({
        effort: Schema.Literals([...EXPORTED_EFFORTS, 'unrecorded', 'other']),
        tokens: TokenTotals,
      })
    ),
  }),
  attribution: Attribution,
  scripts: Scripts,
  operations: operations(
    ExportedTool,
    ExportedWorkAction,
    ExportedWorkAccess,
    ExportedWorkspaceAction,
    ExportedReadUrlMode
  ),
  context: Context,
  quiet: Schema.optionalKey(QuietSummary),
  lead: Lead,
})
export type UsageExport = typeof UsageExport.Type
