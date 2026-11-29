import { isAbsolute } from 'node:path'
import * as Schema from 'effect/Schema'
import type * as Effect from 'effect/Effect'
import { AbsolutePath } from './workspace-domain.ts'

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
export const SessionId = Schema.NonEmptyString.pipe(Schema.brand('dev/work/SessionId'))
export type SessionId = typeof SessionId.Type

export const TaskId = Schema.NonEmptyString.pipe(Schema.brand('dev/work/TaskId'))
export type TaskId = typeof TaskId.Type

export const GenerationId = Schema.NonEmptyString.pipe(Schema.brand('dev/work/GenerationId'))
export type GenerationId = typeof GenerationId.Type

export const AttemptId = Schema.String.pipe(
  Schema.check(Schema.isPattern(UUID)),
  Schema.brand('dev/work/AttemptId')
)
export type AttemptId = typeof AttemptId.Type

export const isAttemptId: (value: string) => value is AttemptId = Schema.is(AttemptId)
export const asAttemptId: (value: string) => AttemptId = Schema.decodeSync(AttemptId)
export const asSessionId: (value: string) => SessionId = Schema.decodeSync(SessionId)
export const asTaskId: (value: string) => TaskId = Schema.decodeSync(TaskId)
export const asGenerationId: (value: string) => GenerationId = Schema.decodeSync(GenerationId)

export const WorkKindSchema = Schema.Literals(['process', 'agent'] as const)
export type WorkKind = typeof WorkKindSchema.Type

export const WorkAccessSchema = Schema.Literals(['read-only', 'write'] as const)
export type WorkAccess = typeof WorkAccessSchema.Type

export const READ_ONLY_CHILD_TOOLS = ['read', 'grep', 'find', 'ls', 'git_inspect'] as const
export const INTEGRATED_CHILD_TOOLS = ['read_url', 'codemode'] as const
export const READ_ONLY_CHILD_CAPABILITIES = `Read-only tools: ${[...READ_ONLY_CHILD_TOOLS, ...INTEGRATED_CHILD_TOOLS].join(', ')}. No shell, edits or gh. Put issue, PR or other external text in the prompt or a checkout file.`

export const WorkStatusSchema = Schema.Literals([
  'provisioning',
  'running',
  'waiting',
  'completed',
  'failed',
  'cancelled',
  'unknown',
] as const)
export type WorkStatus = typeof WorkStatusSchema.Type

export const DispatchEffortSchema = Schema.Literals([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const)

export const DispatchProfileSchema = Schema.Struct({
  harness: Schema.Literal('pi'),
  model: Schema.optional(Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty())),
  effort: Schema.optional(DispatchEffortSchema),
})
export type DispatchProfile = typeof DispatchProfileSchema.Type

export const DispatchRulesSchema = Schema.Record(Schema.String, DispatchProfileSchema).check(
  Schema.makeFilter((rules: Readonly<Record<string, DispatchProfile>>) => {
    const names = Object.keys(rules)
    if (names.includes('default'))
      return 'Use the top-level "default" for fallback settings; do not put it in "rules"'
    const invalid = names.find(name => !/^\S+$/.test(name))
    return invalid === undefined
      ? undefined
      : `"${invalid}" must be a nonempty skill name without whitespace`
  })
)

export const DispatchConfigSchema = Schema.Struct({
  path: Schema.String,
  configured: Schema.Literal(true),
  rules: DispatchRulesSchema,
  default: DispatchProfileSchema,
})
export type DispatchConfig = typeof DispatchConfigSchema.Type

export interface DispatchInput {
  readonly skill?: string
  readonly model?: string
  readonly effort?: string
}

export const SKILL_COMMAND = '/skill:'

export interface SkillInvocation {
  readonly name: string
  readonly assignment: string
}

export const skillInvocation = (prompt: string): SkillInvocation | undefined => {
  const invocation = prompt.trimStart()
  if (!invocation.startsWith(SKILL_COMMAND)) return undefined
  const [, name = '', assignment = ''] =
    /^(\S*)\s*([\s\S]*)$/.exec(invocation.slice(SKILL_COMMAND.length)) ?? []
  return { name, assignment }
}

export const OwnerIdentitySchema = Schema.Struct({
  sessionId: SessionId,
  taskId: TaskId,
  attemptId: AttemptId,
  generation: GenerationId,
  parent: Schema.optional(AttemptId),
})
export type OwnerIdentity = typeof OwnerIdentitySchema.Type

export const ArtifactStateSchema = Schema.Struct({
  head: Schema.optional(Schema.String),
  trackedDigest: Schema.optional(Schema.String),
  untracked: Schema.optional(Schema.Boolean),
  unavailable: Schema.optional(Schema.Literal(true)),
})
export type ArtifactState = typeof ArtifactStateSchema.Type

export interface WorktreeReminder {
  readonly path: string
  readonly cleanup: 'blocked' | 'review-required'
  readonly guidance: string
}

export const UsageSchema = Schema.Struct({
  input: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  output: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  cacheRead: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  cacheWrite: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  total: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  cost: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  userMessages: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  assistantMessages: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  toolCalls: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  toolResults: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type Usage = typeof UsageSchema.Type

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const ACTIVITY_TEXT_LIMIT = 120
const ActivityText = Schema.String.check(Schema.isMaxLength(ACTIVITY_TEXT_LIMIT))

export const ChildActivitySchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('tool'),
    name: Schema.NonEmptyString.check(Schema.isMaxLength(ACTIVITY_TEXT_LIMIT)),
    target: Schema.optionalKey(ActivityText),
  }),
  Schema.Struct({ kind: Schema.Literal('thinking') }),
  Schema.Struct({ kind: Schema.Literal('writing') }),
  Schema.Struct({ kind: Schema.Literal('retrying'), message: ActivityText }),
]).pipe(Schema.toTaggedUnion('kind'))
export type ChildActivity = typeof ChildActivitySchema.Type

export const ChildLiveSchema = Schema.Struct({
  turns: Count,
  activity: Schema.optionalKey(ChildActivitySchema),
})
export type ChildLive = typeof ChildLiveSchema.Type

export const ContextUsageSchema = Schema.Struct({
  tokens: Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  contextWindow: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  percent: Schema.NullOr(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
})
export type ContextUsage = typeof ContextUsageSchema.Type

const InvokedSkillSchema = Schema.Struct({
  name: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
})

export const ChildResourcesSchema = Schema.Struct({
  packageVersion: Schema.NonEmptyString,
  cwd: Schema.NonEmptyString,
  access: WorkAccessSchema,
  profile: Schema.NonEmptyString,
  resources: Schema.Array(
    Schema.Struct({
      path: Schema.NonEmptyString,
      source: Schema.NonEmptyString,
      precedence: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    })
  ),
  invokedSkill: Schema.optional(InvokedSkillSchema),
  tools: Schema.Array(Schema.NonEmptyString),
})
export type ChildResources = typeof ChildResourcesSchema.Type

export const AttemptOrbSchema = Schema.Struct({
  record: Schema.optional(Schema.NonEmptyString),
  id: Schema.optional(Schema.NonEmptyString),
  status: Schema.NonEmptyString,
  report: Schema.optional(Schema.NonEmptyString),
})
export type AttemptOrb = typeof AttemptOrbSchema.Type

const SignalSchema = Schema.NullOr(Schema.String)
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const NoCompletionTime = Schema.optional(Schema.Never)
const AttemptRecordFactFields = {
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  id: AttemptId,
  startedAt: Schema.Finite,
  kind: WorkKindSchema,
  cwd: Schema.String,
  controllerPid: Schema.Int,
  pid: Schema.optional(PositiveInt),
  owner: OwnerIdentitySchema,
  access: Schema.optional(WorkAccessSchema),
  coordinator: Schema.optional(Schema.Boolean),
  selection: Schema.optional(DispatchProfileSchema),
  worktreePath: Schema.optional(Schema.String),
  workflowTaskId: Schema.optional(Schema.String),
  workspaceId: Schema.optional(Schema.String),
  workspaceUseId: Schema.optional(Schema.String),
  workspaceAcquisitionId: Schema.optional(Schema.String),
  artifactAtStart: Schema.optional(ArtifactStateSchema),
  artifactAtCompletion: Schema.optional(ArtifactStateSchema),
  changedDuringRun: Schema.optional(Schema.Union([Schema.Boolean, Schema.Literal('unknown')])),
  exitCode: Schema.optional(Schema.NullOr(Schema.Int)),
  signal: Schema.optional(SignalSchema),
  cancelRequestedAt: Schema.optional(Schema.Finite),
  cancelReason: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
  observationError: Schema.optional(Schema.String),
  persistenceError: Schema.optional(Schema.String),
  cleanupError: Schema.optional(Schema.String),
  gateReleaseWarning: Schema.optional(Schema.String),
  deliveryError: Schema.optional(Schema.String),
  protocolError: Schema.optional(Schema.String),
  processObservation: Schema.optional(Schema.String),
  recovery: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  effort: Schema.optional(Schema.String),
  sessionFile: Schema.optional(Schema.String),
  resources: Schema.optional(ChildResourcesSchema),
  context: Schema.optional(ContextUsageSchema),
  usage: Schema.optional(UsageSchema),
  orb: Schema.optional(AttemptOrbSchema),
} as const

const attemptRecordInvariants = Schema.makeFilter(
  (record: {
    readonly id: AttemptId
    readonly owner: OwnerIdentity
    readonly worktreePath?: string | undefined
    readonly workspaceId?: string | undefined
    readonly workspaceUseId?: string | undefined
  }) => {
    if (record.id !== record.owner.attemptId) return 'Saved run IDs do not match'
    if (record.worktreePath === undefined) return undefined
    if (!isAbsolute(record.worktreePath)) return 'Worktree path must be absolute'
    return record.workspaceId === undefined || record.workspaceUseId === undefined
      ? 'Saved worktree lacks checkout or process tracking'
      : undefined
  }
)

const attemptRecord = <
  const Status extends Schema.Schema<string>,
  const Completion extends Schema.Schema<number | undefined>,
>(
  status: Status,
  completedAt: Completion
) => Schema.Struct({ ...AttemptRecordFactFields, status, completedAt })

export const ATTEMPT_RECORD_KEYS: readonly string[] = [
  ...Object.keys(AttemptRecordFactFields),
  'status',
  'completedAt',
]

export const AttemptRecordSchema = Schema.Union([
  attemptRecord(Schema.Literal('provisioning'), NoCompletionTime),
  attemptRecord(Schema.Literal('running'), NoCompletionTime),
  attemptRecord(Schema.Literal('waiting'), NoCompletionTime),
  attemptRecord(Schema.Literal('completed'), Schema.Finite),
  attemptRecord(Schema.Literal('failed'), Schema.Finite),
  attemptRecord(Schema.Literal('cancelled'), Schema.Finite),
  attemptRecord(Schema.Literal('unknown'), NoCompletionTime),
])
  .check(attemptRecordInvariants)
  .pipe(Schema.toTaggedUnion('status'))

type Mutable<T> = T extends object ? { -readonly [K in keyof T]: T[K] } : T
export type AttemptRecord = Mutable<typeof AttemptRecordSchema.Type>

export const decodeAttemptRecord: (value: unknown) => AttemptRecord = Schema.decodeUnknownSync(
  AttemptRecordSchema,
  { onExcessProperty: 'error' }
)

export interface ActiveAttemptState {
  readonly _tag: 'active'
  readonly status: Extract<WorkStatus, 'provisioning' | 'running' | 'waiting'>
}

export interface TerminalAttemptState {
  readonly _tag: 'terminal'
  readonly status: Extract<WorkStatus, 'completed' | 'failed' | 'cancelled'>
  readonly completedAt: number
}

export interface UnknownAttemptState {
  readonly _tag: 'unknown'
  readonly status: 'unknown'
}

export type AttemptState = ActiveAttemptState | TerminalAttemptState | UnknownAttemptState

export interface AttemptLifecycleToken {
  readonly sessionId: SessionId
  readonly attemptId: AttemptId
  readonly generation: GenerationId
}

export const inProgress = (status: WorkStatus): status is ActiveAttemptState['status'] =>
  status === 'running' || status === 'waiting'

export const activeAttemptState = (status: ActiveAttemptState['status']): ActiveAttemptState => ({
  _tag: 'active',
  status,
})
export const terminalAttemptState = (
  status: TerminalAttemptState['status'],
  completedAt: number
): TerminalAttemptState => ({ _tag: 'terminal', status, completedAt })
export const unknownAttemptState: UnknownAttemptState = { _tag: 'unknown', status: 'unknown' }

export type AttemptView = Readonly<AttemptRecord> & { readonly worktree?: WorktreeReminder }

export interface WorkSnapshot {
  readonly records: readonly AttemptView[]
  readonly unavailable: readonly { readonly id: string; readonly error: string }[]
  readonly agentsBlocked: boolean
}

export interface WorkDeliveryStatus {
  readonly eligible: readonly AttemptId[]
  readonly agentsBlocked: boolean
  readonly outstanding: boolean
}

export interface LogRequest {
  readonly id: AttemptId
  readonly stream: 'stdout' | 'stderr' | 'result'
  readonly offset?: number
  readonly limit?: number
}

export interface LogPage {
  readonly available: boolean
  readonly path: string
  readonly reason?: string
  readonly offset?: number
  readonly nextOffset?: number | null
  readonly size?: number
  readonly truncated?: boolean
  readonly text?: string
}

export type AttemptDescription = AttemptView & {
  readonly staleArtifact: boolean | 'unknown'
  readonly logs: readonly (LogPage & { readonly stream: LogRequest['stream'] })[]
}

const OptionalText = Schema.optionalKey(Schema.String)
const optionalText = (description: string) =>
  Schema.optionalKey(Schema.String.annotate({ description }))

export const AttemptSummarySchema = Schema.Struct({
  id: AttemptId,
  taskId: Schema.String,
  parent: Schema.optionalKey(
    AttemptId.annotate({ description: 'ID of the run that started this one.' })
  ),
  coordinate: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Can delegate.' })),
  workflowTaskId: optionalText('taskId for `workspace` resume.'),
  workspaceId: OptionalText,
  cwd: Schema.String,
  kind: WorkKindSchema,
  status: WorkStatusSchema.annotate({
    description:
      'provisioning: its orb is being created; completed: any exit code; failed: could not run or report; unknown: exit not confirmed.',
  }),
  access: Schema.optionalKey(WorkAccessSchema),
  model: OptionalText,
  invokedSkill: OptionalText,
  worktree: Schema.optionalKey(
    Schema.Struct({
      path: Schema.String,
      cleanup: Schema.Literals(['blocked', 'review-required']),
    })
  ),
  exitCode: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  completedAt: Schema.optionalKey(Schema.Finite),
  error: OptionalText,
  context: Schema.optionalKey(ContextUsageSchema),
  usage: Schema.optionalKey(Schema.Struct({ total: Schema.Finite, cost: Schema.Finite })),
  requested: Schema.optionalKey(
    Schema.Struct({ model: OptionalText, effort: OptionalText }).annotate({
      description: 'Requested model and effort.',
    })
  ),
  deliveryError: OptionalText,
  cleanupError: OptionalText,
  lockWarning: OptionalText,
  processObservation: OptionalText,
  recovery: OptionalText,
  orb: Schema.optionalKey(
    Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      status: Schema.String.annotate({
        description: "orbit's state of the delegated agent's orb.",
      }),
      report: optionalText("Where the orb's work went, and whether the orb was deleted."),
    })
  ),
})
export type AttemptSummary = typeof AttemptSummarySchema.Type

export const AttemptFactsSchema = Schema.Struct({
  id: AttemptId,
  kind: WorkKindSchema,
  parent: Schema.optionalKey(AttemptId),
  coordinate: Schema.optionalKey(Schema.Boolean),
  sessionFile: OptionalText,
  effort: OptionalText,
  turns: Schema.optionalKey(Schema.Finite),
  toolUses: Schema.optionalKey(Schema.Finite),
  startedAt: Schema.Finite,
  completedAt: Schema.optionalKey(Schema.Finite),
})
export type AttemptFacts = typeof AttemptFactsSchema.Type

export const LogViewSchema = Schema.Struct({
  stream: Schema.Literals(['stdout', 'stderr', 'result']),
  available: Schema.Boolean,
  reason: OptionalText,
  text: OptionalText,
  truncated: Schema.optionalKey(
    Schema.Boolean.annotate({ description: 'The page is not the whole stream.' })
  ),
  nextOffset: Schema.optionalKey(
    Schema.NullOr(Schema.Int).annotate({
      description: 'Offset of the next page, or null at the end of the stream.',
    })
  ),
})
export type LogView = typeof LogViewSchema.Type

export const AttemptOutcomeSchema = Schema.Struct({
  ...AttemptSummarySchema.fields,
  staleArtifact: Schema.Union([Schema.Boolean, Schema.Literal('unknown')]).annotate({
    description: 'Whether tracked files changed after the run.',
  }),
  logs: Schema.Array(LogViewSchema),
})
export type AttemptOutcome = typeof AttemptOutcomeSchema.Type

export const AttemptInspectionSchema = Schema.Struct({
  run: AttemptSummarySchema,
  staleArtifact: Schema.optionalKey(AttemptOutcomeSchema.fields.staleArtifact),
  logs: AttemptOutcomeSchema.fields.logs,
  record: Schema.JsonObject.annotate({ description: 'Full saved run record.' }),
})
export type AttemptInspection = typeof AttemptInspectionSchema.Type

export const WorkSnapshotViewSchema = Schema.Struct({
  records: Schema.Array(AttemptSummarySchema),
  unavailable: Schema.Array(Schema.Struct({ id: Schema.String, error: Schema.String })),
  agentsBlocked: Schema.Boolean,
  total: Schema.Int,
  nextOffset: Schema.NullOr(Schema.Int),
  cancellationRequested: Schema.optionalKey(Schema.Boolean),
})
export type WorkSnapshotView = typeof WorkSnapshotViewSchema.Type

const WorkResultFields = Schema.Struct({
  kind: Schema.Literals(['run', 'runs', 'dispatch', 'inspection', 'log']).annotate({
    description:
      'run: one run (process, delegate, cancel id); runs: list or cancel all; inspection or log: inspect.',
  }),
  run: Schema.optionalKey(AttemptSummarySchema),
  runs: Schema.optionalKey(WorkSnapshotViewSchema),
  dispatch: Schema.optionalKey(DispatchConfigSchema),
  inspection: Schema.optionalKey(AttemptInspectionSchema),
  log: Schema.optionalKey(LogViewSchema),
})

export const WorkResultSchema = WorkResultFields.check(
  Schema.makeFilter((result: typeof WorkResultFields.Type) =>
    result[result.kind] === undefined
      ? `A ${result.kind} result carries no ${result.kind} field`
      : undefined
  )
)
export type WorkResult = typeof WorkResultSchema.Type

export const workResultOutputSchema = Schema.toJsonSchemaDocument(
  Schema.Struct({
    ...WorkResultFields.fields,
    runs: Schema.optionalKey(
      Schema.Struct({
        ...WorkSnapshotViewSchema.fields,
        records: Schema.Array(Schema.JsonObject).annotate({
          description: 'Each has the same fields as the top-level run.',
        }),
      })
    ),
    inspection: Schema.optionalKey(
      Schema.Struct({
        ...AttemptInspectionSchema.fields,
        run: Schema.JsonObject.annotate({ description: 'Same fields as the top-level run.' }),
      })
    ),
  }),
  { onExcessProperty: 'error' }
).schema

export interface ProcessStartRequest {
  readonly taskId: string
  readonly command: string
  readonly cwd?: string
}

export interface AgentStartRequest {
  readonly taskId: string
  readonly prompt: string
  readonly access: WorkAccess
  readonly coordinate?: boolean
  readonly cwd?: string
  readonly skill?: string
  readonly model?: string
  readonly effort?: string
}

export type StartRequest =
  | ({ readonly kind: 'process' } & ProcessStartRequest)
  | ({ readonly kind: 'agent' } & AgentStartRequest)

export class WorkError extends Schema.TaggedError<WorkError, { readonly brand: unique symbol }>()(
  'WorkError',
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {}

export class WorkSetupError extends Schema.TaggedError<
  WorkSetupError,
  { readonly brand: unique symbol }
>()('WorkSetupError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class WorkPersistenceError extends Schema.TaggedError<
  WorkPersistenceError,
  { readonly brand: unique symbol }
>()('WorkPersistenceError', {
  code: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class WorkProtocolError extends Schema.TaggedError<
  WorkProtocolError,
  { readonly brand: unique symbol }
>()('WorkProtocolError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class WorkDispatchError extends Schema.TaggedError<
  WorkDispatchError,
  { readonly brand: unique symbol }
>()('WorkDispatchError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class WorkHandoffRequired extends Schema.TaggedError<
  WorkHandoffRequired,
  { readonly brand: unique symbol }
>()('WorkHandoffRequired', { message: Schema.String }) {}

export type WorkFailure =
  | WorkError
  | WorkHandoffRequired
  | WorkSetupError
  | WorkPersistenceError
  | WorkProtocolError
  | WorkDispatchError

export const OrbReaderSchema = Schema.Struct({
  label: Schema.NonEmptyString,
  user: Schema.NonEmptyString,
  host: Schema.NonEmptyString,
  keyPath: AbsolutePath,
  knownHostsPath: AbsolutePath,
  controlPath: AbsolutePath,
  record: Schema.optional(Schema.NonEmptyString),
})
export type OrbReader = typeof OrbReaderSchema.Type

export const OrbReturnSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('unchanged') }),
  Schema.Struct({
    kind: Schema.Literal('returned'),
    commits: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    files: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({ kind: Schema.Literal('diverged'), reason: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal('failed'), reason: Schema.NonEmptyString }),
])
export type OrbReturn = typeof OrbReturnSchema.Type

export interface PinnedStart {
  readonly ref: string
  readonly commit: string
  readonly unpin: Effect.Effect<void>
}

export interface ChildOrb {
  readonly handle: OrbReader
  end(input: {
    readonly returned: OrbReturn | undefined
    readonly into: ChildOrb | undefined
  }): Effect.Effect<{ readonly status: string; readonly report: string }>
}

export interface ChildOrbs {
  fork(attempt: AttemptId): Effect.Effect<PinnedStart, Error>
  provision(input: {
    readonly attempt: AttemptId
    readonly worktree: string
    readonly report: (orb: AttemptOrb) => Effect.Effect<void>
    readonly adopt: (orb: ChildOrb) => void
  }): Effect.Effect<ChildOrb, Error>
}

export interface WorkRemote {
  readonly checkout: string
  readonly reader: OrbReader
  readonly children: ChildOrbs
  shellCommand(command: string, cwd: string): string
  wrap(
    file: string,
    args: readonly string[],
    cwd: string,
    env: Readonly<Record<string, string | undefined>>
  ): { readonly file: string; readonly args: readonly string[] }
}

export interface WorkOwnerService {
  readonly snapshot: Effect.Effect<WorkSnapshot, WorkFailure>
  readonly live: Effect.Effect<ReadonlyMap<AttemptId, ChildLive>>
  readonly quiet: Effect.Effect<ReadonlyMap<AttemptId, number>>
  readonly startProcess: (request: ProcessStartRequest) => Effect.Effect<AttemptView, WorkFailure>
  readonly startAgent: (request: AgentStartRequest) => Effect.Effect<AttemptView, WorkFailure>
  readonly cancel: (id: AttemptId, reason?: string) => Effect.Effect<AttemptView, WorkFailure>
  readonly inspect: (id: AttemptId) => Effect.Effect<AttemptDescription, WorkFailure>
  readonly readLog: (request: LogRequest) => Effect.Effect<LogPage, WorkFailure>
  readonly deliveryStatus: (
    attempts: readonly AttemptView[]
  ) => Effect.Effect<WorkDeliveryStatus, WorkFailure>
  readonly recordDeliveryFailure: (
    id: AttemptId,
    message: string
  ) => Effect.Effect<void, WorkFailure>
  readonly dispatch: Effect.Effect<DispatchConfig, WorkFailure>
  readonly interrupt: (reason?: string) => Effect.Effect<void, WorkFailure>
  readonly exhaust: (except?: AttemptId) => Effect.Effect<void, WorkFailure>
  readonly exhaustions: Effect.Effect<number>
  readonly recover: (exhaustions: number) => Effect.Effect<boolean>
  readonly close: (reason?: string) => Effect.Effect<void, WorkFailure>
}
