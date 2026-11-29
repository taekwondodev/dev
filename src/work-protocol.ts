import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { relative, isAbsolute } from 'node:path'
import type { SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent'
import { WorkspaceId } from './workspace-domain.ts'
import {
  AttemptFactsSchema,
  AttemptId,
  AttemptOutcomeSchema,
  ChildLiveSchema,
  ContextUsageSchema,
  ChildResourcesSchema,
  type ChildResources,
  OrbReturnSchema,
  READ_ONLY_CHILD_CAPABILITIES,
  UsageSchema,
  WorkAccessSchema,
  WorkError,
  WorkProtocolError,
} from './work-domain.ts'
import { errorText } from './error-text.ts'
import { outcomeText } from './work-model-text.ts'

const NonEmptyText = Schema.NonEmptyString

const readyKeys = [
  'type',
  'model',
  'effort',
  'sessionFile',
  'resources',
  'context',
  'usage',
] as const
const progressKeys = readyKeys
const resultKeys = [...readyKeys, 'text', 'error', 'quotaExhausted', 'orbReturn'] as const
const activityKeys = ['type', 'turns', 'activity'] as const

const noUnexpectedKeys = (keys: readonly string[]) =>
  Schema.makeFilter((value: unknown) => {
    if (!Predicate.isObject(value) || Array.isArray(value)) return 'Invalid agent message'
    return Object.keys(value).every(key => keys.includes(key))
      ? undefined
      : 'Unexpected agent message field'
  })

const strictMessage = <Fields extends Schema.Struct.Fields>(
  fields: Fields,
  keys: readonly string[]
) =>
  Schema.StructWithRest(Schema.Struct(fields), [Schema.Record(Schema.String, Schema.Unknown)]).pipe(
    Schema.check(noUnexpectedKeys(keys))
  )

const ReadyMessageSchema = strictMessage(
  {
    type: Schema.Literal('ready'),
    model: NonEmptyText,
    effort: NonEmptyText,
    sessionFile: NonEmptyText,
    resources: ChildResourcesSchema,
    context: Schema.optional(ContextUsageSchema),
    usage: Schema.optional(UsageSchema),
  },
  readyKeys
)

const ProgressMessageSchema = strictMessage(
  {
    type: Schema.Literal('progress'),
    model: Schema.optional(NonEmptyText),
    effort: Schema.optional(NonEmptyText),
    sessionFile: Schema.optional(NonEmptyText),
    resources: Schema.optional(ChildResourcesSchema),
    context: Schema.optional(ContextUsageSchema),
    usage: Schema.optional(UsageSchema),
  },
  progressKeys
)

const ResultMessageSchema = strictMessage(
  {
    type: Schema.Literal('result'),
    model: Schema.optional(NonEmptyText),
    effort: Schema.optional(NonEmptyText),
    sessionFile: Schema.optional(NonEmptyText),
    resources: Schema.optional(ChildResourcesSchema),
    context: Schema.optional(ContextUsageSchema),
    usage: Schema.optional(UsageSchema),
    text: Schema.String,
    error: Schema.optional(NonEmptyText),
    quotaExhausted: Schema.optional(Schema.Boolean),
    orbReturn: Schema.optional(OrbReturnSchema),
  },
  resultKeys
).pipe(
  Schema.check(
    Schema.makeFilter((value: unknown) => {
      if (!Predicate.isObject(value) || typeof value.text !== 'string')
        return 'Invalid agent result text'
      return value.text.trim() || value.error !== undefined
        ? undefined
        : 'Agent returned neither text nor an error'
    })
  )
)

const ActivityMessageSchema = strictMessage(
  { type: Schema.Literal('activity'), ...ChildLiveSchema.fields },
  activityKeys
)

const text = (description: string) => Schema.optionalKey(Schema.String.annotate({ description }))

const ONLY_WHEN_USER_REQUESTED = 'Only when the user asked for it.'

const sharedWorkInput = {
  taskId: text('Label you choose for process or delegate.'),
  prompt: text('Focused, self-contained assignment, never a transcript.'),
  skill: text(
    'Name the skill to load instead of asking in the prompt. It selects the configured model and effort.'
  ),
  id: text('Run ID for inspect or cancel.'),
  access: Schema.optionalKey(
    WorkAccessSchema.annotate({
      description: `read-only (default) or write. ${READ_ONLY_CHILD_CAPABILITIES} Writers get a separate worktree without local changes.`,
    })
  ),
  model: text(ONLY_WHEN_USER_REQUESTED),
  effort: text(ONLY_WHEN_USER_REQUESTED),
  stream: Schema.optionalKey(
    Schema.Literals(['stdout', 'stderr', 'result']).annotate({
      description: "For inspect; result is the agent's answer.",
    })
  ),
  offset: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description:
        'Byte offset for a stream or starting index for list. Continue with nextOffset until null.',
    })
  ),
}

export const LeadWorkInputSchema = Schema.Struct({
  action: Schema.Literals([
    'process',
    'delegate',
    'dispatch',
    'list',
    'inspect',
    'cancel',
  ]).annotate({
    description:
      'process: shell; delegate: agent; dispatch: configured model and effort; list; inspect; cancel (all if no id).',
  }),
  command: text('Shell command for process.'),
  cwd: text(
    'Working directory. With process, omit it or name a directory inside this checkout; the command can cd elsewhere itself. With delegate, another Git checkout uses its own instructions and delivery rules. Your write and edit calls cannot change a checkout dev keeps for another task.'
  ),
  coordinate: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Allow delegation within the agent's access; only its final report reaches you.",
    })
  ),
  ...sharedWorkInput,
})

export const CoordinatorWorkInputSchema = Schema.Struct({
  action: Schema.Literals(['delegate', 'dispatch', 'list', 'inspect', 'cancel']).annotate({
    description:
      'delegate: agent; dispatch: configured model and effort; list; inspect; cancel (all if no id).',
  }),
  ...sharedWorkInput,
})

export type WorkInput = typeof LeadWorkInputSchema.Type

export const decodeWorkInput =
  <Input extends WorkInput>(schema: Schema.Codec<Input, unknown>) =>
  (input: unknown): Effect.Effect<Input, WorkError> =>
    Schema.decodeUnknownEffect(schema)(input, { onExcessProperty: 'error' }).pipe(
      Effect.mapError(cause => new WorkError({ message: cause.message, cause }))
    )

const RequestId = Schema.NonEmptyString

export const ChildMessageSchema = Schema.Union([
  ReadyMessageSchema,
  ProgressMessageSchema,
  ResultMessageSchema,
  ActivityMessageSchema,
  Schema.Struct({
    type: Schema.Literal('workspace-check'),
    requestId: WorkspaceId,
    useId: WorkspaceId,
    operation: Schema.Literals(['read', 'write', 'foreign-write']),
    checkout: Schema.optional(Schema.NonEmptyString),
  }),
  strictMessage({ type: Schema.Literal('browser-ensure'), requestId: RequestId }, [
    'type',
    'requestId',
  ]),
  strictMessage(
    { type: Schema.Literal('work-request'), requestId: RequestId, input: Schema.Unknown },
    ['type', 'requestId', 'input']
  ),
  strictMessage({ type: Schema.Literal('work-idle'), requestId: RequestId }, ['type', 'requestId']),
  strictMessage({ type: Schema.Literal('work-outcomes-ack'), attempts: Schema.Array(AttemptId) }, [
    'type',
    'attempts',
  ]),
]).pipe(Schema.toTaggedUnion('type'))

export type ChildMessage = typeof ChildMessageSchema.Type
export type CoordinationMessage = Extract<
  ChildMessage,
  { readonly type: 'work-request' | 'work-idle' | 'work-outcomes-ack' }
>
export const isCoordinationMessage = (message: ChildMessage): message is CoordinationMessage =>
  message.type === 'work-request' ||
  message.type === 'work-idle' ||
  message.type === 'work-outcomes-ack'

const LeafOutcomeSchema = Schema.Struct({
  outcome: AttemptOutcomeSchema,
  facts: AttemptFactsSchema,
})
export type OutcomeEntry = typeof LeafOutcomeSchema.Type

export const ControllerWorkMessageSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('work-reply'),
    requestId: RequestId,
    ok: Schema.Literal(true),
    result: Schema.Unknown,
  }),
  Schema.Struct({
    type: Schema.Literal('work-reply'),
    requestId: RequestId,
    ok: Schema.Literal(false),
    error: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal('work-pending'),
    requestId: RequestId,
    live: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    outcomes: Schema.Array(LeafOutcomeSchema),
  }),
  Schema.Struct({ type: Schema.Literal('work-wake') }),
  Schema.Struct({
    type: Schema.Literal('browser-ready'),
    requestId: RequestId,
    ok: Schema.Boolean,
    reason: Schema.optional(Schema.String),
  }),
])
export type ControllerWorkMessage = typeof ControllerWorkMessageSchema.Type

const OUTCOME_MESSAGE = 'dev/work-result'

const decodeDeliveryDetails = Schema.decodeUnknownResult(
  Schema.Struct({ attempts: Schema.Array(AttemptId) })
)

export const outcomeMessage = (entries: readonly OutcomeEntry[], guidance: string) => ({
  customType: OUTCOME_MESSAGE,
  display: true,
  content: outcomeText(
    entries.map(entry => entry.outcome),
    guidance
  ),
  details: {
    attempts: entries.map(entry => entry.facts.id),
    children: entries.map(entry => entry.facts),
    outcomes: entries.map(entry => entry.outcome),
  },
})

export const outcomeAttempts = (
  entries: readonly {
    readonly type: string
    readonly customType?: string
    readonly details?: unknown
  }[]
): Set<AttemptId> => {
  const ids = new Set<AttemptId>()
  for (const entry of entries) {
    if (entry.type !== 'custom_message' || entry.customType !== OUTCOME_MESSAGE) continue
    const details = decodeDeliveryDetails(entry.details)
    if (details._tag === 'Success') for (const id of details.success.attempts) ids.add(id)
  }
  return ids
}

export const trackOutcomeAttempts = (
  session: Pick<SessionManager, 'getLeafEntry' | 'getEntry'>
): (() => ReadonlySet<AttemptId>) => {
  let previous: SessionEntry | undefined
  const received = new Set<AttemptId>()
  return () => {
    const leaf = session.getLeafEntry()
    if (leaf === previous) return received
    const appended: SessionEntry[] = []
    let entry = leaf
    while (entry !== undefined && entry !== previous) {
      appended.push(entry)
      entry = entry.parentId === null ? undefined : session.getEntry(entry.parentId)
    }
    if (entry !== previous) received.clear()
    for (const id of outcomeAttempts(appended)) received.add(id)
    previous = leaf
    return received
  }
}

export type ChildResultMessage = Extract<ChildMessage, { readonly type: 'result' }>

const validateSessionFile = (value: string, sessionDir: string): string => {
  const path = relative(sessionDir, value)
  if (!isAbsolute(value) || !path || path.startsWith('..') || isAbsolute(path)) {
    throw new Error('Agent history path is outside its directory')
  }
  return value
}

const validateResources = (value: ChildResources, cwd: string): ChildResources => {
  if (value.cwd !== cwd) throw new Error('Agent resources do not match its checkout')
  return value
}

const validateMessageContext = (
  message: ChildMessage,
  options: { readonly cwd: string; readonly sessionDir: string }
): ChildMessage => {
  if (
    message.type === 'workspace-check' ||
    message.type === 'browser-ensure' ||
    message.type === 'activity' ||
    isCoordinationMessage(message)
  )
    return message
  if (message.sessionFile !== undefined)
    validateSessionFile(message.sessionFile, options.sessionDir)
  if (message.resources !== undefined) validateResources(message.resources, options.cwd)
  return message
}

const toProtocolError = (cause: unknown): WorkProtocolError =>
  cause instanceof WorkProtocolError
    ? cause
    : new WorkProtocolError({
        message: errorText(cause),
        cause,
      })

export const parseChildMessage = (
  value: unknown,
  options: { readonly cwd: string; readonly sessionDir: string }
): Effect.Effect<ChildMessage, WorkProtocolError> =>
  Schema.decodeUnknownEffect(ChildMessageSchema)(value).pipe(
    Effect.flatMap(message =>
      Effect.try({
        try: () => validateMessageContext(message, options),
        catch: toProtocolError,
      })
    ),
    Effect.mapError(toProtocolError)
  )
