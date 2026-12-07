import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { SessionEntry, SessionManager } from '@earendil-works/pi-coding-agent'
import {
  AttemptFactsSchema,
  AttemptId,
  AttemptOutcomeSchema,
  type ChildLive,
  type ChildResources,
  type ContextUsage,
  type OrbReturn,
  READ_ONLY_CHILD_CAPABILITIES,
  type Usage,
  WorkAccessSchema,
  WorkError,
} from './work-domain.ts'
import { outcomeText } from './work-model-text.ts'

export interface ChildTelemetryMessage {
  readonly model?: string
  readonly effort?: string
  readonly sessionFile?: string
  readonly resources?: ChildResources
  readonly context?: ContextUsage
  readonly usage?: Usage
}

export interface ChildReadyMessage extends ChildTelemetryMessage {
  readonly type: 'ready'
  readonly model: string
  readonly effort: string
  readonly sessionFile: string
  readonly resources: ChildResources
}

export interface ChildProgressMessage extends ChildTelemetryMessage {
  readonly type: 'progress'
}

export interface ChildResultMessage extends ChildTelemetryMessage {
  readonly type: 'result'
  readonly text: string
  readonly error?: string
  readonly quotaExhausted?: boolean
  readonly orbReturn?: OrbReturn
}

export interface ChildActivityMessage extends ChildLive {
  readonly type: 'activity'
}

export type ChildMessage =
  | ChildReadyMessage
  | ChildProgressMessage
  | ChildResultMessage
  | ChildActivityMessage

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

export const decodeWorkInput = <Input extends WorkInput>(
  schema: Schema.Codec<Input, unknown>
): ((input: unknown) => Effect.Effect<Input, WorkError>) => {
  const decode = Schema.decodeUnknownEffect(schema)
  return input =>
    decode(input, { onExcessProperty: 'error' }).pipe(
      Effect.mapError(cause => new WorkError({ message: cause.message, cause }))
    )
}

const LeafOutcomeSchema = Schema.Struct({
  outcome: AttemptOutcomeSchema,
  facts: AttemptFactsSchema,
})
export type OutcomeEntry = typeof LeafOutcomeSchema.Type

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
