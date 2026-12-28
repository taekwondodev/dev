import { randomUUID } from 'node:crypto'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type {
  AgentSession,
  AgentSessionRuntime,
  ExtensionFactory,
  SessionBeforeCompactResult,
  SessionEntry,
} from '@earendil-works/pi-coding-agent'
import type { Api, Model as PiModel } from '@earendil-works/pi-ai'
import { PI_VIRTUAL_MODEL_API } from '../core/pi-internals.ts'
import type { PiApi } from '../core/pi-runtime.ts'
import type { TerminalModule } from '../core/terminal-module.ts'
import type { CompactionEngine } from './engine.ts'
import {
  COMPACTION_OBSERVATION,
  CompactionRunId,
  decodeCompactionObservation,
  NativeSpanId,
  type CompactionObservation,
  type DiscardReason,
} from './observation.ts'

export const isVirtualModel = (model: { readonly api: string }): boolean =>
  model.api === PI_VIRTUAL_MODEL_API
const ADVANCE_TOKENS = 16384
const MAX_BACKGROUND_COMPACTION_WINDOW = 300_000
export const advanceWindow = (threshold: number): number =>
  Math.min(ADVANCE_TOKENS, Math.floor(threshold / 2))

export const compactionThreshold = (
  window: number,
  reserveTokens: number
): { readonly effective: number; readonly native: number } => {
  const native = window - reserveTokens
  const ceiling = MAX_BACKGROUND_COMPACTION_WINDOW - Math.min(reserveTokens, ADVANCE_TOKENS)
  return { effective: Math.min(native, ceiling), native }
}

const NON_PROJECTED_ENTRY_TYPES = new Set([
  'model_change',
  'thinking_level_change',
  'custom',
  'label',
  'session_info',
  'usage',
])

type Model = PiModel<Api>
type RequestUpdate = Exclude<
  Awaited<ReturnType<NonNullable<AgentSession['agent']['prepareRequest']>>>,
  void
>
type SystemMessage = Extract<AgentSession['messages'][number], { role: 'system' }>

export interface ModelCompat {
  readonly supportsMidConvoEffort?: boolean
  readonly supportsMidConvoSystemMessages?: boolean
  readonly supportsMidConvoToolChanges?: boolean
  readonly supportsAdditionalTools?: boolean
  readonly sendSessionAffinityHeaders?: boolean
}

export const modelCompat = (model: Model): ModelCompat | undefined =>
  'compat' in model && typeof model.compat === 'object' && model.compat !== null
    ? (model.compat as ModelCompat)
    : undefined

const supportsMidConvoSystem = (model: Model): boolean =>
  modelCompat(model)?.supportsMidConvoSystemMessages === true

const supportsMidConvoTools = (model: Model): boolean => {
  const compat = modelCompat(model)
  return (
    compat?.supportsMidConvoSystemMessages === true &&
    (compat.supportsMidConvoToolChanges === true || compat.supportsAdditionalTools === true)
  )
}

const systemText = (content: SystemMessage['content']): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .flatMap(part =>
      typeof part === 'object' &&
      part !== null &&
      part.type === 'text' &&
      typeof part.text === 'string'
        ? [part.text]
        : []
    )
    .join('\n')
}

const splitCompactedSystem = (
  model: Model,
  messages: readonly AgentSession['messages'][number][],
  branch: readonly SessionEntry[]
): AgentSession['messages'][number][] | undefined => {
  if (!supportsMidConvoSystem(model) || messages.length < 2) return undefined
  const [head, second] = messages
  if (head?.role !== 'system' || second?.role !== 'compactionSummary') return undefined
  let latestCompactionIndex = -1
  for (let index = branch.length - 1; index >= 0; index--) {
    if (branch[index]?.type === 'compaction') {
      latestCompactionIndex = index
      break
    }
  }
  if (latestCompactionIndex <= 0) return undefined
  let initial: SystemMessage | undefined
  for (let index = 0; index < latestCompactionIndex; index++) {
    const entry = branch[index]
    if (entry?.type === 'message' && entry.message.role === 'system') {
      initial = entry.message
      break
    }
  }
  if (initial === undefined) return undefined
  const initialContent = systemText(initial.content)
  const headContent = systemText(head.content)
  let deltaContent = ''
  if (headContent !== initialContent) {
    if (initialContent === '') deltaContent = headContent
    else if (headContent.startsWith(`${initialContent}\n\n`))
      deltaContent = headContent.slice(initialContent.length + 2)
    else return undefined
  }
  const initialSections = initial.sections ?? {}
  const headSections = head.sections ?? {}
  const deltaSections: Record<string, string | null> = {}
  let hasDeltaSections = false
  for (const [key, value] of Object.entries(headSections)) {
    if (initialSections[key] !== value) {
      deltaSections[key] = value
      hasDeltaSections = true
    }
  }
  for (const [key, value] of Object.entries(initialSections)) {
    if (!(key in headSections) && value !== null) {
      deltaSections[key] = null
      hasDeltaSections = true
    }
  }
  const initialTools = initial.toolsAdded ?? []
  const headTools = head.toolsAdded ?? []
  const initialToolsByName = new Map(initialTools.map(tool => [tool.name, JSON.stringify(tool)]))
  const headToolNames = new Set<string>()
  const toolsAdded: typeof headTools = []
  for (const tool of headTools) {
    headToolNames.add(tool.name)
    if (initialToolsByName.get(tool.name) !== JSON.stringify(tool)) toolsAdded.push(tool)
  }
  const toolsRemoved = initialTools
    .filter(tool => !headToolNames.has(tool.name))
    .map(tool => ({ name: tool.name }))
  const hasToolChanges = toolsAdded.length > 0 || toolsRemoved.length > 0
  if (hasToolChanges && (!supportsMidConvoTools(model) || initialTools.length === 0))
    return undefined
  if (deltaContent === '' && !hasDeltaSections && !hasToolChanges) return undefined
  const deltaSystem: SystemMessage = {
    role: 'system',
    content: deltaContent,
    ...(hasDeltaSections ? { sections: deltaSections } : {}),
    ...(toolsAdded.length > 0 ? { toolsAdded } : {}),
    ...(toolsRemoved.length > 0 ? { toolsRemoved } : {}),
    timestamp: head.timestamp,
  }
  return [{ ...initial }, second, deltaSystem, ...messages.slice(2)]
}

const closers = new WeakMap<AgentSession, () => void>()

export const fenceRuntimeDisposal = (runtime: AgentSessionRuntime): void => {
  const dispose = runtime.dispose.bind(runtime)
  runtime.dispose = () => {
    closers.get(runtime.session)?.()
    return dispose()
  }
}

export const fastProjectedTokens = (active: AgentSession, api: PiApi): number | undefined => {
  let id = active.sessionManager.getLeafId()
  let trailingTokens = 0
  while (id !== null) {
    const entry = active.sessionManager.getEntry(id)
    if (entry === undefined) return undefined
    if (entry.type === 'message') {
      const { message } = entry
      if (
        message.role === 'assistant' &&
        message.stopReason !== 'aborted' &&
        message.stopReason !== 'error'
      ) {
        const usageTokens = api.calculateContextTokens(message.usage)
        if (usageTokens > 0) return usageTokens + trailingTokens
      }
      if (
        (message.role === 'user' ||
          message.role === 'assistant' ||
          message.role === 'toolResult' ||
          message.role === 'system') &&
        (message.content === null || message.content === undefined)
      )
        return undefined
      trailingTokens += api.estimateTokens(message)
    } else if (entry.type === 'custom_message') {
      trailingTokens += api.estimateTokens({
        role: 'custom',
        customType: entry.customType,
        content: entry.content ?? [],
        display: entry.display,
        details: entry.details,
        timestamp: 0,
      })
    } else if (!NON_PROJECTED_ENTRY_TYPES.has(entry.type)) {
      return undefined
    }
    id = entry.parentId
  }
  return undefined
}

export type DormantPhase = 'dormant' | 'suspended' | 'closed'

export interface NativeSpanState {
  readonly id: typeof NativeSpanId.Type
  readonly startedAt: number
  readonly reason: Extract<CompactionObservation, { kind: 'native-started' }>['reason']
}

const shouldSchedule = (active: AgentSession, api: PiApi, phase: DormantPhase): boolean => {
  if (phase !== 'dormant' || active.isCompacting) return false
  const { model } = active
  if (!model) return false
  const settings = active.settingsManager.getCompactionSettings(model)
  if (!settings.enabled) return false
  const window = isVirtualModel(model)
    ? (active.getContextUsage()?.contextWindow ?? model.contextWindow)
    : model.contextWindow
  const { effective: threshold, native: nativeThreshold } = compactionThreshold(
    window,
    settings.reserveTokens
  )
  const quickTokens = fastProjectedTokens(active, api)
  return (
    quickTokens === undefined ||
    (quickTokens > threshold - advanceWindow(threshold) && quickTokens <= nativeThreshold)
  )
}

export const createBackgroundCompaction = Effect.fnUntraced(function* (
  api: PiApi,
  packageRoot: string,
  config?: {
    readonly interactive?: boolean
    readonly terminalModule?: () => Pick<TerminalModule, 'Key' | 'matchesKey'> | undefined
  }
) {
  const interactive = config?.interactive ?? true
  const terminalModule = config?.terminalModule
  const services = yield* Effect.context<never>()
  const runFork = Effect.runForkWith(services)
  const runSync = Effect.runSyncWith(services)
  const runId = yield* Schema.decodeEffect(CompactionRunId)(randomUUID()).pipe(Effect.orDie)
  let phase: DormantPhase = 'dormant'
  let session: AgentSession | undefined
  let nativeSpan: NativeSpanState | undefined
  let removeInput: (() => void) | undefined
  let unsubscribe: (() => void) | undefined
  let engine: CompactionEngine | undefined
  let enginePromise: Promise<CompactionEngine> | undefined
  const fencedRunners = new WeakSet<AgentSession['extensionRunner']>()

  const observe = (run: () => void) => runSync(Effect.sync(run).pipe(Effect.ignoreCause))
  const record = (active: AgentSession, event: CompactionObservation) =>
    observe(() => {
      const valid = decodeCompactionObservation(event)
      if (Option.isSome(valid))
        active.sessionManager.appendCustomEntry(COMPACTION_OBSERVATION, valid.value)
    })

  const ensureEngine = (): Promise<CompactionEngine> => {
    if (engine !== undefined) return Promise.resolve(engine)
    enginePromise ??= import('./engine.ts').then(({ createCompactionEngine }) => {
      const created = createCompactionEngine({
        api,
        packageRoot,
        services,
        runId,
        record,
        observe,
        getSession: () => session,
        initialPhase: phase,
        initialNativeSpan: nativeSpan,
      })
      engine = created
      return created
    })
    return enginePromise
  }

  const invalidate = (next: DormantPhase, reason: DiscardReason): void => {
    if (phase === 'closed') return
    phase = next
    if (engine !== undefined) {
      engine.invalidate(next, reason)
    } else if (next === 'closed' && session !== undefined) {
      record(session, { runId, kind: 'detached' })
    }
  }

  const fenceBoundary = (active: AgentSession) => {
    const runner = active.extensionRunner
    if (fencedRunners.has(runner)) return
    fencedRunners.add(runner)
    const emitEvent = runner.emit.bind(runner)
    runner.emit = (async event => {
      if (event.type === 'session_shutdown')
        invalidate(
          event.reason === 'reload' ? 'suspended' : 'closed',
          event.reason === 'reload' ? 'reload' : 'shutdown'
        )
      const result = await emitEvent(event)
      if (event.type === 'session_before_compact' && !event.signal.aborted) {
        const compactResult = result as SessionBeforeCompactResult | undefined
        if (compactResult === undefined || (!compactResult.cancel && !compactResult.compaction)) {
          const loaded = await ensureEngine()
          return loaded.compactSynchronously(event)
        }
      }
      return result
    }) as typeof runner.emit
    const emit = runner.emitBoundary.bind(runner)
    runner.emitBoundary = (event, buildContext) =>
      engine === undefined
        ? emit(event, buildContext)
        : engine.emitBoundary(active, emit, event, buildContext)
  }

  const factory: ExtensionFactory = pi => {
    pi.on('context_with_system', (event, ctx) => {
      const selected = ctx.model
      const model = selected && isVirtualModel(selected) ? session?.routedModel?.model : selected
      if (!model || !supportsMidConvoSystem(model) || event.messages.length < 2) return undefined
      const [head, second] = event.messages
      if (head?.role !== 'system' || second?.role !== 'compactionSummary') return undefined
      const messages = splitCompactedSystem(model, event.messages, ctx.sessionManager.getBranch())
      return messages === undefined ? undefined : { messages }
    })
    pi.on('input', () => {
      if (engine !== undefined) engine.onInput()
      else if (phase === 'suspended') phase = 'dormant'
    })
    pi.on('session_start', (_event, context) => {
      if (session) fenceBoundary(session)
      removeInput?.()
      if (interactive) {
        removeInput = context.ui.onTerminalInput(data => {
          const keys = terminalModule?.()
          if (data === '\u001b' || (keys !== undefined && keys.matchesKey(data, keys.Key.escape)))
            invalidate('suspended', 'escape')
        })
      }
    })
    pi.on('session_shutdown', event => {
      invalidate(
        event.reason === 'reload' ? 'suspended' : 'closed',
        event.reason === 'reload' ? 'reload' : 'shutdown'
      )
      removeInput?.()
      removeInput = undefined
    })
    pi.on('session_before_compact', async event => {
      const loaded = await ensureEngine()
      return loaded.onSessionBeforeCompact(event)
    })
    pi.on('session_compact', event => {
      engine?.onSessionCompact(event)
    })
    pi.on('turn_end', event => engine?.boundary(event))
    pi.on('agent_before_settle', event => engine?.boundary(event))
  }

  const bindSession = (active: AgentSession) => {
    if (session) throw new Error('Background compaction serves only one AgentSession')
    session = active
    record(active, { runId, kind: 'attached' })
    fenceBoundary(active)
    closers.set(active, () => invalidate('closed', 'shutdown'))
    const abort = active.abort.bind(active)
    active.abort = () => {
      invalidate('suspended', 'abort')
      return abort()
    }
    const dispose = active.dispose.bind(active)
    active.dispose = () => {
      invalidate('closed', 'shutdown')
      removeInput?.()
      unsubscribe?.()
      dispose()
    }
    const reload = active.reload.bind(active)
    active.reload = options => {
      invalidate('suspended', 'reload')
      return reload(options)
    }
    const prepareRequest = active.agent.prepareRequest?.bind(active.agent)
    active.agent.prepareRequest = async (request, signal): Promise<RequestUpdate | undefined> => {
      if (engine !== undefined) await engine.awaitAnnouncement()
      return (await prepareRequest?.(request, signal)) || undefined
    }
    const navigate = active.navigateTree.bind(active)
    active.navigateTree = (target, options) => {
      invalidate('suspended', 'navigation')
      return navigate(target, options)
    }
    unsubscribe = active.subscribe(event => {
      if (engine !== undefined) {
        engine.onSessionEvent(event)
        return
      }
      if (event.type === 'compaction_start') {
        if (event.reason !== 'threshold')
          invalidate(event.reason === 'manual' ? 'suspended' : 'dormant', 'superseded')
        nativeSpan = {
          id: Schema.decodeSync(NativeSpanId)(randomUUID()),
          startedAt: performance.now(),
          reason: event.reason,
        }
        record(active, { runId, kind: 'native-started', id: nativeSpan.id, reason: event.reason })
      } else if (event.type === 'compaction_end') {
        const span = nativeSpan
        nativeSpan = undefined
        const unsuccessful = event.aborted ? 'aborted' : 'failed'
        if (span && span.reason === event.reason)
          record(active, {
            runId,
            kind: 'native-ended',
            id: span.id,
            outcome: event.result ? 'completed' : unsuccessful,
            elapsedMs: performance.now() - span.startedAt,
          })
      } else if (event.type === 'turn_end') {
        if (event.message.role === 'assistant' && event.message.stopReason === 'aborted')
          invalidate('suspended', 'abort')
        else if (event.message.role === 'assistant' && event.message.stopReason === 'error')
          invalidate('suspended', 'failure')
        else if (event.message.role === 'assistant' && event.message.stopReason === 'length')
          invalidate('dormant', 'stale-context')
        else if (shouldSchedule(active, api, phase)) {
          runFork(
            Effect.promise(ensureEngine).pipe(
              Effect.tap(loaded => Effect.sync(() => observe(loaded.schedule))),
              Effect.ignoreCause
            )
          )
        }
      }
    })
  }
  return { factory, bindSession }
})
