import * as Effect from 'effect/Effect'
import type * as Pi from '@earendil-works/pi-coding-agent'

import type { ChildMessage, ChildResultMessage } from './protocol.ts'
import { initialActivity, liveLevel, makeActivitySender, reduceActivity } from './child-activity.ts'
import { RUN_CANCELLED } from './model-text.ts'
import { ChildError, errorMessage, toChildError } from './pi-child/process-tracker.ts'
import {
  acquireSession,
  validateRequest,
  type ChildRequest,
  type ChildRunOptions,
  type ChildState,
  type SessionOutcome,
  type Telemetry,
} from './pi-child/session.ts'

export {
  ChildError,
  makeChildProcessTracker,
  type ChildLogSink,
  type ChildProcessSnapshot,
  type ChildProcessTracker,
} from './pi-child/process-tracker.ts'
export { createReviewGitTool } from './pi-child/git-inspect.ts'
export {
  childBrief,
  ChildRequestEnvelope,
  type AgentHost,
  type ChildRequest,
  type ChildRunOptions,
  type LoadedPiInfo,
} from './pi-child/session.ts'

const PROGRESS_INTERVAL_MS = 1000

type SessionMessage = Pi.AgentSession['messages'][number]
type AssistantMessage = Extract<SessionMessage, { role: 'assistant' }>
type ChildEmitter = (message: ChildMessage) => void

function telemetry(session: Pi.AgentSession): Telemetry {
  const stats = session.getSessionStats()
  const contextUsage = stats.contextUsage ?? session.getContextUsage()
  if (!Number.isFinite(stats.tokens.total) || stats.tokens.total <= 0)
    return contextUsage ? { context: contextUsage } : {}
  return {
    usage: {
      ...stats.tokens,
      cost: stats.cost,
      userMessages: stats.userMessages,
      assistantMessages: stats.assistantMessages,
      toolCalls: stats.toolCalls,
      toolResults: stats.toolResults,
    },
    ...(contextUsage ? { context: contextUsage } : {}),
  }
}

function finalAssistantOutcome(session: Pi.AgentSession): SessionOutcome {
  const assistant = session.messages.findLast(
    (message): message is AssistantMessage => message.role === 'assistant'
  )
  if (!assistant)
    return {
      text: '',
      error: 'No assistant response. Check saved history for tool results.',
    }
  if (assistant.stopReason === 'error')
    return {
      text: '',
      error: errorMessage(assistant.errorMessage ?? 'Model provider error.'),
    }
  if (assistant.stopReason === 'aborted') return { text: '', error: 'Run aborted.' }
  const text = assistant.content
    .filter(content => content.type === 'text')
    .map(content => content.text)
    .join('')
    .trim()
  if (!text)
    return {
      text: '',
      error: 'No written answer. Check saved history for tool results.',
    }
  return { text }
}

function syncEmitter(
  emit: ChildEmitter
): (message: ChildMessage) => Effect.Effect<void, ChildError> {
  return message =>
    Effect.try({
      try: () => {
        emit(message)
      },
      catch: toChildError,
    })
}

function abortSession(state: ChildState): Effect.Effect<void, ChildError> {
  const { session } = state
  if (!session) return Effect.void
  return Effect.tryPromise({
    try: () => {
      state.abortPromise ??= session.abort()
      return state.abortPromise
    },
    catch: toChildError,
  }).pipe(Effect.asVoid)
}

const releaseSession = Effect.fnUntraced(function* (
  state: ChildState,
  resource: { readonly runtime: Pi.AgentSessionRuntime },
  signal: AbortSignal | undefined
) {
  if (signal?.aborted) yield* abortSession(state).pipe(Effect.ignore)
  yield* Effect.tryPromise({
    try: () => resource.runtime.dispose(),
    catch: toChildError,
  }).pipe(
    Effect.catch(error =>
      Effect.sync(() => {
        state.shutdownError ??= error
      })
    )
  )
})

function disposeUnmanaged(state: ChildState): Effect.Effect<void, never> {
  if (state.managed) return Effect.void
  const { runtime, session } = state
  if (runtime !== undefined)
    return Effect.tryPromise({
      try: () => runtime.dispose(),
      catch: toChildError,
    }).pipe(
      Effect.catch(error =>
        Effect.sync(() => {
          state.shutdownError ??= error
        })
      ),
      Effect.asVoid
    )
  return Effect.sync(() => {
    try {
      session?.dispose()
    } catch (error) {
      state.shutdownError ??= toChildError(error)
    }
  })
}

function registerAbortSignal(
  state: ChildState,
  session: Pi.AgentSession,
  signal: AbortSignal | undefined
): Effect.Effect<void | (() => void), never> {
  if (!signal) return Effect.void
  const onAbort = () => {
    try {
      state.abortPromise ??= session.abort()
      void state.abortPromise.catch(() => {})
    } catch {}
  }
  return Effect.sync(() => {
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    return () => signal.removeEventListener('abort', onAbort)
  })
}

function skillExpanded(session: Pi.AgentSession, skill: Pi.Skill): boolean {
  const first = session.messages.find(message => message.role === 'user')
  if (first === undefined) return false
  const text =
    typeof first.content === 'string'
      ? first.content
      : first.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('')
  return text.startsWith(`<skill name="${skill.name}"`)
}

const runSession = Effect.fnUntraced(
  function* (
    state: ChildState,
    request: ChildRequest,
    send: (message: ChildMessage) => Effect.Effect<void, ChildError>,
    emit: ChildEmitter,
    options: ChildRunOptions
  ) {
    const { signal } = options
    const resource = yield* Effect.acquireRelease(
      acquireSession(state, request, options),
      acquired => releaseSession(state, acquired, signal)
    )
    state.managed = true
    yield* Effect.acquireRelease(registerAbortSignal(state, resource.session, signal), cleanup =>
      Effect.sync(() => cleanup?.())
    )
    if (signal?.aborted) return yield* new ChildError({ message: 'Run cancelled during startup' })
    yield* send({
      type: 'ready',
      model: resource.modelText,
      effort: resource.session.thinkingLevel,
      sessionFile: resource.sessionFile,
      resources: resource.resourceContext,
    })
    const safeEmit = (message: ChildMessage): void => {
      try {
        emit(message)
      } catch {}
    }
    let lastProgress = 0
    const activity = makeActivitySender(level => {
      safeEmit({ type: 'activity', ...level })
    })
    let observed = initialActivity
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        resource.session.subscribe(event => {
          if (event.type === 'turn_end') {
            const now = Date.now()
            if (now - lastProgress >= PROGRESS_INTERVAL_MS) {
              lastProgress = now
              try {
                const current = telemetry(resource.session)
                state.telemetry = current
                safeEmit({ type: 'progress', usage: current.usage, context: current.context })
              } catch {}
            }
          }
          const next = reduceActivity(observed, event)
          if (next !== observed) {
            observed = next
            activity.offer(liveLevel(next))
          }
        })
      ),
      cleanup =>
        Effect.sync(() => {
          cleanup()
          activity.stop()
        })
    )
    if (signal?.aborted)
      return yield* new ChildError({ message: 'Run cancelled before sending prompt' })
    const { initialPrompt } = resource
    yield* Effect.tryPromise({
      try: () =>
        resource.session.prompt(initialPrompt.text, {
          expandPromptTemplates: initialPrompt.skill !== undefined,
          source: 'rpc',
        }),
      catch: toChildError,
    })
    if (signal?.aborted) return yield* new ChildError({ message: RUN_CANCELLED })
    if (initialPrompt.skill !== undefined && !skillExpanded(resource.session, initialPrompt.skill))
      return yield* new ChildError({
        message: `Pi did not expand the invocation of skill "${initialPrompt.skill.name}"`,
      })
    const outcome = finalAssistantOutcome(resource.session)
    state.telemetry = telemetry(resource.session)
    return outcome
  },
  (effect, state) =>
    Effect.tapError(effect, () =>
      Effect.sync(() => {
        if (state.session) state.telemetry = telemetry(state.session)
      })
    ),
  Effect.scoped,
  (effect, state) => Effect.ensuring(effect, disposeUnmanaged(state))
)

function childResult(state: ChildState, text: string, error?: string): ChildResultMessage {
  return {
    type: 'result',
    text,
    ...(error === undefined ? {} : { error }),
    ...state.telemetry,
    ...(state.model === undefined ? {} : { model: state.model }),
    ...(state.effort === undefined ? {} : { effort: state.effort }),
    ...(state.sessionFile === undefined ? {} : { sessionFile: state.sessionFile }),
  }
}

export const runPiChild = Effect.fn('runPiChild')(function* (
  rawRequest: unknown,
  emit: ChildEmitter,
  options: ChildRunOptions
) {
  const send = syncEmitter(emit)
  const state: ChildState = { managed: false }
  const attempt = yield* Effect.result(
    Effect.gen(function* () {
      const request = yield* validateRequest(rawRequest, options.checkWorkspace, options.signal)
      state.request = request
      return yield* Effect.result(runSession(state, request, send, emit, options))
    })
  )

  let result: ChildResultMessage
  if (attempt._tag === 'Failure') {
    const cancelled = options.signal?.aborted === true
    result = childResult(state, '', cancelled ? RUN_CANCELLED : errorMessage(attempt.failure))
  } else if (attempt.success._tag === 'Failure') {
    const cancelled = options.signal?.aborted === true
    result = childResult(
      state,
      '',
      cancelled ? RUN_CANCELLED : errorMessage(attempt.success.failure)
    )
  } else {
    const outcome = attempt.success.success
    if (outcome.error !== undefined) {
      result = childResult(state, outcome.text, outcome.error)
    } else if (state.shutdownError) {
      result = childResult(
        state,
        outcome.text,
        `Agent did not shut down cleanly: ${errorMessage(state.shutdownError)}`
      )
    } else {
      result = childResult(state, outcome.text)
    }
  }
  yield* send(result)
})
