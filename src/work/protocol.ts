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
  type Usage,
  WorkError,
} from './domain.ts'
import { outcomeText } from './model-text.ts'
import type { WorkInput } from './tool-schema.ts'

export { CoordinatorWorkInputSchema, LeadWorkInputSchema, type WorkInput } from './tool-schema.ts'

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
