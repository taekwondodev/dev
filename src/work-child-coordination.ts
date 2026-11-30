import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type * as Pi from '@earendil-works/pi-coding-agent'
import {
  WorkError,
  WorkResultSchema,
  workResultOutputSchema,
  type AttemptId,
} from './work-domain.ts'
import {
  CoordinatorWorkInputSchema,
  trackOutcomeAttempts,
  outcomeMessage,
  type OutcomeEntry,
} from './work-protocol.ts'
import { errorText } from './error-text.ts'
import { workResultText } from './work-model-text.ts'
import { waitOnlyCommand, waitRefusal } from './work-wait-guard.ts'

export interface CoordinatorPending {
  readonly live: number
  readonly outcomes: readonly OutcomeEntry[]
}

export interface CoordinatorLink {
  readonly request: (input: unknown) => Effect.Effect<unknown, WorkError>
  readonly pending: Effect.Effect<CoordinatorPending, WorkError>
  readonly acknowledge: (attempts: readonly AttemptId[]) => Effect.Effect<void, WorkError>
  readonly wake: Effect.Effect<void, WorkError>
}

export const LEAF_OUTCOME_GUIDANCE =
  'Delegated results: verify against files or test output before reporting your own result.'
export const COORDINATOR_TOOL_DESCRIPTION =
  'Start agents for subtasks with delegate. They cannot delegate further. Read-only agents see your checkout, including local changes. list, inspect and cancel cover only runs you started; omit id to stop them all. Do independent work or end your turn; results arrive after it ends. Do not sleep, loop or poll for them. Report only after all runs finish and you receive and verify their results.'

const decodeResult = Schema.decodeUnknownEffect(WorkResultSchema)
export const coordinatorWorkParameters = Schema.toJsonSchemaDocument(CoordinatorWorkInputSchema, {
  onExcessProperty: 'error',
}).schema

const unavailable = (message: string) => new WorkError({ message })

export const COORDINATOR_PROMPT_SNIPPET = 'Delegate subtasks and inspect results'

export const createCoordinatorWorkTool = (link: CoordinatorLink): Pi.ToolDefinition => ({
  name: 'work',
  label: 'Delegated work',
  description: COORDINATOR_TOOL_DESCRIPTION,
  promptSnippet: COORDINATOR_PROMPT_SNIPPET,
  parameters: coordinatorWorkParameters,
  outputSchema: workResultOutputSchema,
  execute: (_toolCallId, input, signal) =>
    Effect.runPromise(
      link.request(input).pipe(
        Effect.flatMap(raw =>
          decodeResult(raw, { onExcessProperty: 'error' }).pipe(
            Effect.mapError(cause =>
              unavailable(`Invalid work result from dev: ${errorText(cause)}`)
            )
          )
        ),
        Effect.map(result => ({
          content: [{ type: 'text' as const, text: workResultText(result) }],
          details: result,
          structuredContent: result,
        }))
      ),
      { signal }
    ),
})

export const coordinatorWaitGuard =
  (link: CoordinatorLink): Pi.ExtensionFactory =>
  pi => {
    pi.on('tool_call', async event => {
      const command = 'command' in event.input ? event.input.command : undefined
      if (event.toolName !== 'bash' || typeof command !== 'string' || !waitOnlyCommand(command))
        return undefined
      const pending = await Effect.runPromise(Effect.option(link.pending))
      if (pending._tag === 'None') return undefined
      const { live, outcomes } = pending.value
      if (live === 0 && outcomes.length === 0) return undefined
      return {
        block: true,
        reason: waitRefusal(`${live} running, ${outcomes.length} results pending`),
      }
    })
  }

export const coordinate = Effect.fn('coordinate')(function* (
  session: Pi.AgentSession,
  link: CoordinatorLink,
  stopped: () => boolean
) {
  const receipts = trackOutcomeAttempts(session.sessionManager)
  while (!stopped()) {
    const pending = yield* link.pending
    const delivered = receipts()
    const fresh = pending.outcomes.filter(entry => !delivered.has(entry.facts.id))
    if (fresh.length > 0)
      yield* Effect.tryPromise({
        try: async () => {
          await session.sendCustomMessage(outcomeMessage(fresh, LEAF_OUTCOME_GUIDANCE), {
            triggerTurn: true,
          })
          await session.waitForIdle()
        },
        catch: cause => unavailable(errorText(cause)),
      })
    if (pending.outcomes.length > 0) {
      const received = receipts()
      const acknowledged = pending.outcomes
        .map(entry => entry.facts.id)
        .filter(id => received.has(id))
      if (acknowledged.length < pending.outcomes.length)
        return yield* unavailable('Dev could not deliver a delegated result')
      yield* link.acknowledge(acknowledged)
    } else if (pending.live === 0) return
    else yield* link.wake
  }
})
