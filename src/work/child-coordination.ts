import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type * as Pi from '@earendil-works/pi-coding-agent'
import { WorkError, type AttemptId, type WorkResult } from './domain.ts'
import {
  CoordinatorWorkInputSchema,
  trackOutcomeAttempts,
  outcomeMessage,
  type OutcomeEntry,
} from './protocol.ts'
import { workResultOutputSchema } from './tool-schema.ts'
import { errorText } from '../core/error-text.ts'
import { workResultText } from './model-text.ts'
import { waitOnlyCommand, waitRefusal } from './wait-guard.ts'

export interface CoordinatorPending {
  readonly live: number
  readonly outcomes: readonly OutcomeEntry[]
  readonly alreadyDelivered?: readonly AttemptId[]
}

export interface CoordinatorPendingStatus {
  readonly live: number
  readonly undelivered: number
}

export interface CoordinatorLink {
  readonly request: (input: unknown) => Effect.Effect<WorkResult, WorkError>
  readonly pending: Effect.Effect<CoordinatorPending, WorkError>
  readonly pendingFor?: (
    delivered: ReadonlySet<AttemptId>
  ) => Effect.Effect<CoordinatorPending, WorkError>
  readonly pendingStatus?: Effect.Effect<CoordinatorPendingStatus, WorkError>
  readonly acknowledge: (attempts: readonly AttemptId[]) => Effect.Effect<void, WorkError>
  readonly wake: Effect.Effect<void, WorkError>
}

export const LEAF_OUTCOME_GUIDANCE =
  'Delegated results: verify against files or test output before reporting your own result.'
export const COORDINATOR_TOOL_DESCRIPTION =
  'Start agents for subtasks with delegate. They cannot delegate further. Read-only agents see your checkout, including local changes. list, inspect and cancel cover only runs you started; omit id to stop them all. Do independent work or end your turn; results arrive after it ends. Do not sleep, loop or poll for them. Report only after all runs finish and you receive and verify their results.'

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
      if (link.pendingStatus !== undefined) {
        const status = await Effect.runPromise(Effect.option(link.pendingStatus))
        if (status._tag === 'None') return undefined
        const { live, undelivered } = status.value
        if (live === 0 && undelivered === 0) return undefined
        return {
          block: true,
          reason: waitRefusal(`${live} running, ${undelivered} results pending`),
        }
      }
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
    const delivered = receipts()
    const pending =
      link.pendingFor === undefined ? yield* link.pending : yield* link.pendingFor(delivered)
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
    const alreadyDelivered = pending.alreadyDelivered ?? []
    const totalPending = pending.outcomes.length + alreadyDelivered.length
    if (totalPending > 0) {
      const received = receipts()
      const acknowledged = [
        ...alreadyDelivered.filter(id => received.has(id)),
        ...pending.outcomes.map(entry => entry.facts.id).filter(id => received.has(id)),
      ]
      if (acknowledged.length < totalPending)
        return yield* unavailable('Dev could not deliver a delegated result')
      yield* link.acknowledge(acknowledged)
    } else if (pending.live === 0) return
    else yield* link.wake
  }
})
