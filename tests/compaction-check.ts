import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type * as Pi from '@earendil-works/pi-coding-agent'
import { createBackgroundCompaction, fenceRuntimeDisposal } from '../src/compaction/background.ts'
import type { TerminalModule } from '../src/core/terminal-module.ts'
import { COMPACTION_OBSERVATION, CompactionObservation } from '../src/compaction/observation.ts'

import {
  loadInstalledPi,
  deferred,
  makeClaims,
  makeOfflineModel,
  type ScriptedStreamParts,
  type StreamSimple,
} from './workspace/workspace-check-support.ts'
import { holdsFor, waitFor, waitUntil } from './wait.ts'

const decodeObservation = Schema.decodeUnknownSync(CompactionObservation)
const { pi, packageInfo, importFromPi } = await loadInstalledPi()
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'dev-compaction-')))
const agentDir = join(fixture, 'agent')
mkdirSync(agentDir)
process.env.PI_CODING_AGENT_DIR = agentDir
process.env.PI_OFFLINE = '1'
process.env.PI_TELEMETRY_DISABLED = '1'
const { claim, passed } = makeClaims()
type Message = ReturnType<ScriptedStreamParts['assistantMessage']>
type RequestContext = Parameters<StreamSimple>[1]
type RequestOptions = Parameters<StreamSimple>[2]
interface HeldRequest {
  readonly context: RequestContext
  readonly options: RequestOptions
  finish(input?: number, output?: number, text?: string, error?: string, cost?: number): void
  finishLength(input?: number, output?: number, text?: string): void
  callTool(input?: number): void
}
interface Announcement {
  readonly entryId: string
  readonly reason: string
  readonly fromExtension: boolean
  readonly willRetry: boolean
  readonly committed: boolean
  readonly refreshed: boolean
}
const usage = (message: Message, input: number, output = 0): Message => ({
  ...message,
  usage: { ...message.usage, input, output, totalTokens: input + output },
})
const textOf = (context: RequestContext) => JSON.stringify(context)
const isSummary = (context: RequestContext) =>
  textOf(context).includes('You are a context summarization assistant.')
const messageText = (
  content: Extract<Pi.AgentSession['messages'][number], { role: 'user' }>['content']
) =>
  typeof content === 'string'
    ? content
    : content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('')
const recent = 'RECENT-MUST-STAY '.repeat(40)
const appendTrailingCustom: Pi.ExtensionFactory = api => {
  api.on('turn_end', event => ({
    entries: [
      ...event.entries,
      {
        type: 'custom_message',
        customType: 'dev/work-result',
        content: [{ type: 'text', text: 'A'.repeat(200) }],
        display: false,
      },
    ],
  }))
}
const holdAnnouncement = () => {
  let held = false
  const release = deferred<void>()
  const before: Pi.ExtensionFactory = api => {
    api.on('session_compact', async () => {
      held = true
      await release.promise
    })
  }
  const entered = () =>
    waitFor('held session_compact handler', () => (held ? true : undefined), { intervalMs: 5 })
  return { entered, release, before }
}
const announced = (entryId: string): Announcement[] => [
  {
    entryId,
    reason: 'threshold',
    fromExtension: true,
    willRetry: false,
    committed: true,
    refreshed: true,
  },
]
let sequence = 0

const open = async (
  options: {
    readonly tokens?: number
    readonly contextWindow?: number
    readonly reasoning?: boolean
    readonly thinkingLevel?: Pi.AgentSession['thinkingLevel']
    readonly enabled?: boolean
    readonly retry?: {
      enabled: boolean
      maxRetries: number
      baseDelayMs: number
      maxAgentDelayMs: number
    }
    readonly keepRecentTokens?: number
    readonly extensions?: readonly Pi.ExtensionFactory[]
    readonly before?: Pi.ExtensionFactory
    readonly files?: boolean
    readonly tool?: boolean
    readonly toolResultText?: string
    readonly modelBudgets?: { readonly reserveTokens: number; readonly keepRecentTokens: number }
    readonly compat?: Record<string, unknown>
    readonly thinkingLevelMap?: Record<string, unknown>
    readonly api?: Pi.AgentSession['model'] extends infer M
      ? M extends { readonly api: infer A }
        ? A
        : never
      : never
    readonly provider?: string
    readonly baseUrl?: string
    readonly usingOAuth?: boolean
    readonly cacheWarming?: 'off' | 'streaming' | 'idle'
    readonly blockImages?: boolean
    readonly thinkingBudgets?: {
      readonly minimal?: number
      readonly low?: number
      readonly medium?: number
      readonly high?: number
    }
    readonly promptCache?: { readonly short?: number; readonly long?: number }
    readonly cost?: {
      readonly input: number
      readonly output: number
      readonly cacheRead: number
      readonly cacheWrite: number
    }
    readonly extraTool?: boolean
    readonly persistedSession?: boolean
    readonly activeTools?: readonly string[]
    readonly packageRoot?: string
    readonly interactive?: boolean
    readonly captureTerminal?: boolean
    readonly terminalModule?: () => Pick<TerminalModule, 'Key' | 'matchesKey'> | undefined
  } = {}
) => {
  const summaries: HeldRequest[] = []
  const ordinary: HeldRequest[] = []
  const timeline: string[] = []
  const announcements: Announcement[] = []
  let bound: Pi.AgentSession | undefined
  let holdOrdinary = false
  let tokens = options.tokens ?? 98305
  let capturedStream: StreamSimple | undefined
  const offline = await makeOfflineModel({
    pi,
    importFromPi,
    fixture,
    id: `compaction-${++sequence}`,
    contextWindow: options.contextWindow ?? 131072,
    stream: parts => {
      const fn: StreamSimple = (_model, context, requestOptions) => {
        const stream = parts.eventStreams.createAssistantMessageEventStream()
        const request: HeldRequest = {
          context,
          options: requestOptions,
          finish(input = 10, output = 2, text = 'NATIVE-SUMMARY', error, cost = 0) {
            const metered = usage(
              parts.assistantMessage([{ type: 'text', text }], error ? 'error' : 'stop'),
              input,
              output
            )
            const message = {
              ...metered,
              usage: { ...metered.usage, cost: { ...metered.usage.cost, total: cost } },
            }
            if (error)
              stream.push({
                type: 'error',
                reason: 'error',
                error: { ...message, errorMessage: error },
              })
            else stream.push({ type: 'done', reason: 'stop', message })
            stream.end()
          },
          finishLength(input = 100000, output = 10, text = 'TRUNCATED-PARTIAL') {
            const message = usage(
              parts.assistantMessage([{ type: 'text', text }], 'length'),
              input,
              output
            )
            stream.push({ type: 'done', reason: 'length', message })
            stream.end()
          },
          callTool(input = 100) {
            const message = usage(
              parts.assistantMessage(
                [
                  {
                    type: 'toolCall',
                    id: `probe-${ordinary.length}`,
                    name: 'probe_tool',
                    arguments: {},
                  },
                ],
                'toolUse'
              ),
              input
            )
            stream.push({ type: 'done', reason: 'toolUse', message })
            stream.end()
          },
        }
        if (isSummary(context)) summaries.push(request)
        else {
          timeline.push('request')
          ordinary.push(request)
          if (!holdOrdinary) request.finish(tokens, 0, `ordinary-${ordinary.length}`)
        }
        return stream
      }
      capturedStream = fn
      return fn
    },
  })
  if (options.reasoning) offline.model.reasoning = true
  if (options.compat) (offline.model as unknown as Record<string, unknown>).compat = options.compat
  if (options.thinkingLevelMap)
    (offline.model as unknown as Record<string, unknown>).thinkingLevelMap =
      options.thinkingLevelMap
  if (options.api) (offline.model as unknown as Record<string, unknown>).api = options.api
  if (options.provider) offline.model.provider = options.provider
  if (options.baseUrl) offline.model.baseUrl = options.baseUrl
  if (options.promptCache)
    (offline.model as unknown as Record<string, unknown>).promptCache = options.promptCache
  if (options.cost) offline.model.cost = options.cost
  if (options.api || options.provider || options.baseUrl || options.promptCache || options.cost) {
    offline.modelRuntime.registerProvider(offline.model.provider, {
      name: offline.model.name,
      api: offline.model.api,
      baseUrl: offline.model.baseUrl,
      apiKey: 'offline',
      authHeader: false,
      models: [{ ...offline.model }],
      ...(capturedStream ? { streamSimple: capturedStream } : {}),
    })
  }
  if (options.usingOAuth) {
    offline.modelRuntime.isUsingOAuth = providerId => providerId === offline.model.provider
  }
  const manager = options.persistedSession
    ? pi.SessionManager.create(fixture, join(fixture, `sessions-${sequence}`))
    : pi.SessionManager.inMemory(fixture)
  const oldId = manager.appendMessage({
    role: 'user',
    content: 'OLD-PREFIX '.repeat(300),
    timestamp: 1,
  })
  manager.appendMessage(
    usage(offline.assistantMessage([{ type: 'text', text: 'old answer' }], 'stop'), 1)
  )
  if (options.files) {
    manager.appendMessage(
      offline.assistantMessage(
        [{ type: 'toolCall', id: 'old-read', name: 'read', arguments: { path: 'tracked.ts' } }],
        'toolUse'
      )
    )
    manager.appendMessage({
      role: 'toolResult',
      toolCallId: 'old-read',
      toolName: 'read',
      content: [{ type: 'text', text: 'file content' }],
      isError: false,
      timestamp: 2,
    })
  }
  const settingsManager = pi.SettingsManager.inMemory({
    compaction: {
      enabled: options.enabled ?? true,
      reserveTokens: 16384,
      keepRecentTokens: options.keepRecentTokens ?? 64,
      ...(options.modelBudgets
        ? {
            modelOverrides: {
              [`${offline.model.provider}/${offline.model.id}`]: options.modelBudgets,
            },
          }
        : {}),
    },
    retry: { enabled: false, maxRetries: 0, ...options.retry, provider: { maxRetries: 0 } },
    cacheWarming: options.cacheWarming ?? 'off',
    ...(options.blockImages ? { images: { blockImages: true } } : {}),
    ...(options.thinkingBudgets ? { thinkingBudgets: options.thinkingBudgets } : {}),
  })
  const background = await Effect.runPromise(
    createBackgroundCompaction(pi, options.packageRoot ?? packageInfo.root, {
      interactive: options.interactive ?? true,
      ...(options.terminalModule === undefined ? {} : { terminalModule: options.terminalModule }),
    })
  )
  const reasons: string[] = []
  const services = await pi.createAgentSessionServices({
    cwd: fixture,
    agentDir,
    modelRuntime: offline.modelRuntime,
    settingsManager,
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [
        ...(options.before ? [options.before] : []),
        background.factory,
        api => {
          api.on('session_before_compact', event => {
            reasons.push(event.reason)
          })
          api.on('session_compact', (event, context) => {
            const { id, summary } = event.compactionEntry
            timeline.push(`compact:${id}`)
            announcements.push({
              entryId: id,
              reason: event.reason,
              fromExtension: event.fromExtension,
              willRetry: event.willRetry,
              committed: context.sessionManager.getBranch().some(entry => entry.id === id),
              refreshed:
                bound?.messages.some(
                  message => message.role === 'compactionSummary' && message.summary === summary
                ) ?? false,
            })
          })
          if (options.tool)
            api.registerTool({
              name: 'probe_tool',
              label: 'Probe tool',
              description: 'Returns a fixed result.',
              parameters: { type: 'object', properties: {} },
              execute: async () => ({
                content: [{ type: 'text', text: options.toolResultText ?? 'PROBE-TOOL-RESULT' }],
                details: undefined,
              }),
            })
          if (options.extraTool)
            api.registerTool({
              name: 'extra_tool',
              label: 'Extra tool',
              description: 'Returns an extra fixed result.',
              parameters: { type: 'object', properties: {} },
              execute: async () => ({
                content: [{ type: 'text', text: 'EXTRA-TOOL-RESULT' }],
                details: undefined,
              }),
            })
        },
        ...(options.extensions ?? []),
      ],
    },
  })
  const { session } = await pi.createAgentSessionFromServices({
    services,
    sessionManager: manager,
    model: offline.model,
    thinkingLevel: options.thinkingLevel,
    tools: [
      ...(options.activeTools ?? []),
      ...(options.tool ? ['probe_tool'] : []),
      ...(options.extraTool ? ['extra_tool'] : []),
    ],
  })
  bound = session
  session.subscribe(event => {
    if (event.type === 'entry_appended' && event.entry.type === 'compaction')
      timeline.push(`appended:${event.entry.id}`)
  })
  const terminalHandlers: Pi.TerminalInputHandler[] = []
  background.bindSession(session)
  await session.bindExtensions({
    mode: 'json',
    ...(options.captureTerminal
      ? {
          uiContext: {
            ...session.extensionRunner.getUIContext(),
            onTerminalInput: handler => {
              terminalHandlers.push(handler)
              return () => {
                const index = terminalHandlers.indexOf(handler)
                if (index !== -1) terminalHandlers.splice(index, 1)
              }
            },
          },
        }
      : {}),
  })
  const runtime = new pi.AgentSessionRuntime(session, services, async () => {
    throw new Error('This native-session fixture does not replace sessions')
  })
  fenceRuntimeDisposal(runtime)
  const summary = (index = 0) =>
    waitFor('summary request', () => summaries[index], { intervalMs: 5 })
  const compactions = () => manager.getEntries().filter(entry => entry.type === 'compaction')
  const applied = () => waitFor('applied compaction', () => compactions().at(-1), { intervalMs: 5 })
  const observations = () =>
    manager
      .getEntries()
      .flatMap(entry =>
        entry.type === 'custom' && entry.customType === COMPACTION_OBSERVATION
          ? [decodeObservation(entry.data)]
          : []
      )
  const ready = () =>
    waitFor(
      'ready observation',
      () => observations().find(event => event.kind === 'background-ready'),
      { intervalMs: 5 }
    )
  const ended = () =>
    waitFor(
      'background end observation',
      () => observations().find(event => event.kind === 'background-ended'),
      { intervalMs: 5 }
    )
  const usageTotal = () =>
    manager
      .getEntries()
      .filter(entry => entry.type === 'usage')
      .reduce((sum, entry) => sum + entry.usage.totalTokens, 0)
  const usageReaches = (total: number) =>
    waitUntil(`background usage totalling ${total}`, usageTotal, value => value === total, {
      intervalMs: 5,
    })
  const start = () => session.prompt(recent)
  return {
    ...offline,
    session,
    runtime,
    manager,
    settingsManager,
    summaries,
    ordinary,
    reasons,
    timeline,
    announcements,
    oldId,
    summary,
    compactions,
    observations,
    ready,
    ended,
    usageReaches,
    applied,
    start,
    hold: () => {
      holdOrdinary = true
    },
    tokens: (value: number) => {
      tokens = value
    },
    sendTerminalInput: (data: string) => {
      for (const handler of terminalHandlers) handler(data)
    },
    async close() {
      await runtime.dispose()
    },
  }
}

try {
  await claim(
    'advance eligibility is strict and respects disabled compaction, small-window clamping and a missing cut',
    async () => {
      for (const options of [
        { tokens: 98304 },
        { contextWindow: 32768, tokens: 8192 },
        { enabled: false },
        { keepRecentTokens: 1000000 },
      ]) {
        const rig = await open(options)
        try {
          await rig.start()
          assert.equal(rig.summaries.length, 0)
          assert.equal(rig.compactions().length, 0)
          assert.deepEqual(rig.announcements, [])
          assert.equal(rig.observations().filter(event => event.kind === 'attached').length, 1)
          assert.equal(
            rig.observations().filter(event => event.kind === 'background-started').length,
            0
          )
        } finally {
          await rig.close()
        }
      }
      const small = await open({ contextWindow: 32768, tokens: 8193 })
      try {
        await small.start()
        const request = await small.summary()
        request.finish()
        await small.ready()
        assert.equal(small.compactions().length, 0)
        small.tokens(16385)
        await small.session.prompt('cross small-window threshold')
        await small.applied()
        assert.equal(small.compactions().length, 1)
      } finally {
        await small.close()
      }
    }
  )

  await claim(
    'idle completion applies once above threshold without another request, preserves the recent and concurrent suffix and raw history, and counts usage once',
    async () => {
      const rig = await open()
      try {
        await rig.start()
        const request = await rig.summary()
        assert.equal(rig.session.isIdle, true)
        const recentEntry = rig.manager
          .getBranch()
          .find(
            entry =>
              entry.type === 'message' &&
              entry.message.role === 'user' &&
              messageText(entry.message.content) === recent
          )
        assert.ok(recentEntry)
        const concurrent = {
          role: 'user' as const,
          content: `ARRIVED-DURING-PREPARATION ${'Z'.repeat(66000)}`,
          timestamp: 2,
        }
        rig.manager.appendMessage(concurrent)
        rig.session.refreshContext()
        const before = rig.session.getSessionStats().tokens.total
        request.finish()
        const compacted = await rig.applied()
        assert.equal(compacted.firstKeptEntryId, recentEntry.id)
        const observations = rig.observations()
        const started = observations.find(event => event.kind === 'background-started')
        const ready = observations.find(event => event.kind === 'background-ready')
        const ended = observations.filter(event => event.kind === 'background-ended')
        assert.ok(started && ready)
        assert.equal(ended.length, 1)
        assert.deepEqual(ended[0]?.outcome, {
          kind: 'applied',
          placement: 'idle',
          entryId: compacted.id,
        })
        assert.equal(ready.id, started.id)
        assert.equal(ended[0]?.id, started.id)
        assert.ok(ready.preparationMs >= ready.activeRunOverlapMs)
        assert.equal(ended[0]?.activeRunOverlapMs, ready.activeRunOverlapMs)
        assert.ok(!textOf(request.context).includes(COMPACTION_OBSERVATION))
        assert.ok(!JSON.stringify(rig.session.messages).includes(started.id))
        assert.equal(
          rig.manager.getEntries().find(entry => entry.type === 'usage')?.note,
          started.id
        )
        assert.equal(
          rig.manager
            .getEntries()
            .filter(entry => entry.type === 'usage')
            .reduce((sum, entry) => sum + entry.usage.totalTokens, 0),
          12
        )
        assert.equal(rig.session.getSessionStats().tokens.total - before, 12)
        assert.deepEqual(
          rig.session.messages
            .filter(message => message.role === 'user')
            .map(message => messageText(message.content)),
          [recent, concurrent.content]
        )
        assert.deepEqual(rig.manager.getEntry(rig.oldId)?.type, 'message')
        assert.equal(rig.ordinary.length, 1)
        assert.equal(rig.summaries.length, 1)
        assert.equal(rig.session.isIdle, true)
      } finally {
        await rig.close()
      }
    }
  )

  await claim(
    'a ready result waits during streaming, applies at the first threshold turn boundary and recomputes tokensBefore',
    async () => {
      const boundaries: string[] = []
      const rig = await open({
        before: api => {
          api.on('turn_end', event => ({
            entries: [
              ...event.entries,
              { type: 'custom', customType: 'other-boundary', data: { preserved: true } },
            ],
          }))
        },
        extensions: [
          api => {
            api.on('turn_end', event => {
              if (event.entries.some(entry => entry.type === 'compaction'))
                boundaries.push('turn_end')
            })
            api.on('agent_before_settle', event => {
              if (event.entries.some(entry => entry.type === 'compaction'))
                boundaries.push('settle')
            })
          },
        ],
      })
      try {
        await rig.start()
        const request = await rig.summary()
        rig.hold()
        const prompt = rig.session.prompt('CONCURRENT-TURN')
        const active = await waitFor('streaming request', () => rig.ordinary[1], { intervalMs: 5 })
        request.finish()
        await rig.ready()
        assert.equal(rig.compactions().length, 0)
        assert.deepEqual(rig.announcements, [])
        active.finish(116000, 0, 'concurrent-result')
        await prompt
        const compacted = await rig.applied()
        assert.equal(compacted.tokensBefore, 116000)
        assert.deepEqual(boundaries, ['turn_end'])
        const outcome = rig.observations().find(event => event.kind === 'background-ended')
        assert.deepEqual(outcome?.outcome, {
          kind: 'applied',
          placement: 'boundary',
          entryId: compacted.id,
        })
        const ready = rig.observations().find(event => event.kind === 'background-ready')
        assert.ok(ready && outcome && outcome.elapsedMs >= ready.preparationMs)
        assert.ok(ready.activeRunOverlapMs > 0)
        assert.equal(outcome.activeRunOverlapMs, ready.activeRunOverlapMs)
        assert.equal(
          rig.manager
            .getEntries()
            .filter(entry => entry.type === 'custom' && entry.customType === 'other-boundary')
            .length,
          2
        )
        assert.equal(rig.ordinary.length, 2)
        assert.equal(rig.summaries.length, 1)
        assert.ok(
          rig.session.messages.some(
            message =>
              message.role === 'assistant' &&
              JSON.stringify(message.content).includes('concurrent-result')
          )
        )
        const next = rig.session.prompt('Use the compacted context')
        const final = await waitFor('post-compaction request', () => rig.ordinary[2], {
          intervalMs: 5,
        })
        assert.ok(textOf(final.context).includes('concurrent-result'))
        assert.ok(textOf(final.context).includes('NATIVE-SUMMARY'))
        assert.ok(!textOf(final.context).includes('OLD-PREFIX'))
        final.finish(100, 0)
        await next
        assert.equal(rig.ordinary.length, 3)
        assert.equal(rig.compactions().length, 1)
      } finally {
        await rig.close()
      }
    }
  )

  await claim(
    'idle application announces session_compact once after commit and refresh, and the next prompt waits for every handler',
    async () => {
      const held = holdAnnouncement()
      const rig = await open({ before: held.before })
      try {
        await rig.start()
        const request = await rig.summary()
        rig.manager.appendMessage({
          role: 'user',
          content: `PUSH-OVER-THRESHOLD ${'Y'.repeat(66000)}`,
          timestamp: Date.now(),
        })
        rig.session.refreshContext()
        request.finish()
        const compacted = await rig.applied()
        await held.entered()
        rig.tokens(100)
        rig.hold()
        const prompt = rig.session.prompt('AFTER-IDLE-COMPACTION')
        await holdsFor(
          'the next prompt waits for every session_compact handler',
          20,
          () => rig.ordinary.length === 1 && rig.announcements.length === 0
        )
        held.release.resolve()
        const next = await waitFor('request after announcement', () => rig.ordinary[1], {
          intervalMs: 5,
        })
        assert.deepEqual(rig.announcements, announced(compacted.id))
        assert.deepEqual(rig.timeline, ['request', `compact:${compacted.id}`, 'request'])
        assert.ok(textOf(next.context).includes('NATIVE-SUMMARY'))
        assert.ok(textOf(next.context).includes('RECENT-MUST-STAY'))
        assert.ok(textOf(next.context).includes('AFTER-IDLE-COMPACTION'))
        assert.ok(!textOf(next.context).includes('OLD-PREFIX'))
        next.finish(100, 0)
        await prompt
        assert.equal(rig.announcements.length, 1)
      } finally {
        held.release.resolve()
        await rig.close()
      }
    }
  )

  await claim(
    'boundary application announces after the committed entry, and a tool-result continuation or new prompt waits for every handler',
    async () => {
      for (const next of ['tool-result', 'prompt'] as const) {
        const held = holdAnnouncement()
        const rig = await open({ before: held.before, tool: true })
        try {
          await rig.start()
          const summary = await rig.summary()
          rig.hold()
          const working = rig.session.prompt('WORK-AT-BOUNDARY')
          const active = await waitFor('ordinary turn at boundary', () => rig.ordinary[1], {
            intervalMs: 5,
          })
          summary.finish()
          await waitFor(
            'ready observation',
            () => rig.observations().find(event => event.kind === 'background-ready'),
            { intervalMs: 5 }
          )
          if (next === 'tool-result') active.callTool(116000)
          else {
            active.finish(116000, 0, 'BOUNDARY-REACHED')
            await working
          }
          await held.entered()
          const compacted = await rig.applied()
          const prompt = next === 'prompt' ? rig.session.prompt('AFTER-BOUNDARY') : working
          await holdsFor(
            'the continuation waits for every session_compact handler',
            20,
            () => rig.ordinary.length === 2 && rig.announcements.length === 0
          )
          held.release.resolve()
          const continued = await waitFor('request after announcement', () => rig.ordinary[2], {
            intervalMs: 5,
          })
          assert.deepEqual(rig.announcements, announced(compacted.id))
          assert.deepEqual(rig.timeline.slice(-3), [
            `appended:${compacted.id}`,
            `compact:${compacted.id}`,
            'request',
          ])
          const text = textOf(continued.context)
          assert.ok(text.includes('NATIVE-SUMMARY'))
          assert.ok(text.includes(next === 'tool-result' ? 'PROBE-TOOL-RESULT' : 'AFTER-BOUNDARY'))
          assert.ok(!text.includes('OLD-PREFIX'))
          continued.finish(100, 0)
          await prompt
          assert.deepEqual(
            rig.observations().find(event => event.kind === 'background-ended')?.outcome,
            { kind: 'applied', placement: 'boundary', entryId: compacted.id }
          )
          assert.equal(rig.announcements.length, 1)
        } finally {
          held.release.resolve()
          await rig.close()
        }
      }
    }
  )

  await claim(
    'abort discards running and ready results without late application or restart, retaining observed discarded usage',
    async () => {
      for (const ready of [false, true]) {
        const rig = await open()
        try {
          await rig.start()
          const request = await rig.summary()
          let prompt: Promise<void> | undefined
          let active: HeldRequest | undefined
          if (ready) {
            rig.hold()
            prompt = rig.session.prompt('still-working')
            active = await waitFor('held ordinary turn', () => rig.ordinary[1], { intervalMs: 5 })
            request.finish(3, 1)
            await rig.ready()
          }
          const before = rig.session.getSessionStats().tokens.total
          const abort = rig.session.abort()
          active?.finish(0, 0, 'late ordinary')
          await abort
          await prompt
          if (!ready) request.finish(3, 1)
          await rig.usageReaches(4)
          assert.equal(rig.compactions().length, 0)
          assert.deepEqual(rig.announcements, [])
          assert.equal(rig.summaries.length, 1)
          const discarded = rig.manager.getEntries().filter(entry => entry.type === 'usage')
          assert.equal(
            discarded.reduce((sum, entry) => sum + entry.usage.totalTokens, 0),
            4
          )
          if (!ready) assert.equal(rig.session.getSessionStats().tokens.total - before, 4)
          const outcomes = rig.observations().filter(event => event.kind === 'background-ended')
          assert.equal(outcomes.length, 1)
          assert.deepEqual(outcomes[0]?.outcome, { kind: 'discarded', reason: 'abort' })
          assert.equal(discarded[0]?.note, outcomes[0]?.id)
        } finally {
          await rig.close()
        }
      }
    }
  )

  await claim(
    'branch changes, prefix edits and newer compactions invalidate in-flight summaries without resurrecting old context',
    async () => {
      for (const change of ['branch', 'edit', 'compaction'] as const) {
        const rig = await open()
        try {
          await rig.start()
          const request = await rig.summary()
          if (change === 'branch') rig.manager.branch(rig.oldId)
          else if (change === 'edit') rig.manager.appendContextEdit(rig.oldId, null)
          else {
            const kept = rig.manager.getLeafId()
            assert.ok(kept)
            rig.manager.appendCompaction('NEWER', kept, 81921)
          }
          rig.session.refreshContext()
          request.finish(3, 1, 'STALE-SUMMARY')
          await rig.ended()
          await rig.usageReaches(4)
          assert.equal(
            rig.compactions().some(entry => entry.summary.includes('STALE-SUMMARY')),
            false
          )
          assert.equal(rig.summaries.length, 1)
          assert.deepEqual(rig.announcements, [])
          if (change === 'edit')
            assert.equal(JSON.stringify(rig.session.messages).includes('OLD-PREFIX'), false)
          if (change === 'compaction')
            assert.ok(
              rig.session.messages.some(
                message => message.role === 'compactionSummary' && message.summary === 'NEWER'
              )
            )
          assert.equal(
            rig.manager
              .getEntries()
              .filter(entry => entry.type === 'usage')
              .reduce((sum, entry) => sum + entry.usage.totalTokens, 0),
            4
          )
        } finally {
          await rig.close()
        }
      }
    }
  )

  await claim(
    'native threshold takes precedence and manual compaction retains custom instructions',
    async () => {
      for (const manual of [false, true]) {
        const rig = await open({ tokens: manual ? 98305 : 114689 })
        try {
          const started = rig.start()
          if (manual) await started
          const pending = manual ? await rig.summary() : undefined
          const operation = manual ? rig.session.compact('PRESERVE-THIS-INSTRUCTION') : started
          const native = await rig.summary(manual ? 1 : 0)
          assert.deepEqual(rig.reasons, [manual ? 'manual' : 'threshold'])
          assert.deepEqual(
            rig
              .observations()
              .filter(event => event.kind === 'native-started')
              .map(event => event.reason),
            [manual ? 'manual' : 'threshold']
          )
          if (manual) {
            assert.ok(textOf(native.context).includes('PRESERVE-THIS-INSTRUCTION'))
            assert.equal(pending?.options?.signal?.aborted, true)
          }
          assert.ok(!textOf(native.context).includes('PRESERVE all existing information'))
          assert.ok(textOf(native.context).includes('hard cap 1,600 tokens'))
          native.finish(10, 2, 'NATIVE-FALLBACK')
          await operation
          const span = rig.observations().find(event => event.kind === 'native-ended')
          assert.equal(span?.outcome, 'completed')
          assert.ok(span && span.elapsedMs >= 0)
          if (pending) {
            pending.finish(3, 1, 'SUPERSEDED')
            await rig.usageReaches(4)
          }
          assert.equal(
            rig.compactions().filter(entry => entry.summary.includes('NATIVE-FALLBACK')).length,
            1
          )
          assert.equal(
            rig.compactions().some(entry => entry.summary.includes('SUPERSEDED')),
            false
          )
          assert.deepEqual(
            rig.announcements.map(event => [event.reason, event.fromExtension, event.entryId]),
            [[manual ? 'manual' : 'threshold', true, rig.compactions()[0]?.id]]
          )
        } finally {
          await rig.close()
        }
      }
    }
  )

  await claim(
    'native overflow recovery supersedes preparation, keeps its omission edits and retries the ordinary request',
    async () => {
      const rig = await open()
      try {
        await rig.start()
        const background = await rig.summary()
        rig.hold()
        const prompt = rig.session.prompt('overflow attempt')
        const failing = await waitFor('ordinary overflow request', () => rig.ordinary[1], {
          intervalMs: 5,
        })
        failing.finish(0, 0, '', 'maximum context length is 131072 tokens')
        const native = await rig.summary(1)
        assert.deepEqual(rig.reasons, ['overflow'])
        assert.equal(background.options?.signal?.aborted, true)
        native.finish(10, 2, 'OVERFLOW-RECOVERY')
        const retry = await waitFor('native recovery retry', () => rig.ordinary[2], {
          intervalMs: 5,
        })
        retry.finish(100, 0, 'recovered')
        await prompt
        background.finish(3, 1, 'OBSOLETE')
        await rig.usageReaches(4)
        assert.ok(rig.manager.getEntries().some(entry => entry.type === 'context_edit'))
        assert.equal(rig.compactions().length, 1)
        assert.ok(rig.compactions()[0]?.summary.includes('OVERFLOW-RECOVERY'))
        assert.deepEqual(
          rig.announcements.map(event => [event.reason, event.fromExtension]),
          [['overflow', true]]
        )
        assert.equal(rig.ordinary.length, 3)
        assert.equal(
          rig.observations().find(event => event.kind === 'native-started')?.reason,
          'overflow'
        )
        assert.equal(
          rig.observations().find(event => event.kind === 'native-ended')?.outcome,
          'completed'
        )
      } finally {
        await rig.close()
      }
    }
  )

  await claim(
    'resolved native retry policy applies to preparation and observed retry usage totals 16 exactly once',
    async () => {
      const rig = await open({
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 1 },
      })
      try {
        await rig.start()
        const failed = await rig.summary()
        failed.finish(3, 1, '', 'terminated')
        const retry = await rig.summary(1)
        retry.finish(10, 2)
        await rig.ready()
        rig.tokens(116000)
        await rig.session.prompt('cross threshold after retry')
        await rig.applied()
        assert.equal(rig.summaries.length, 2)
        assert.equal(rig.compactions().length, 1)
        const started = rig.observations().filter(event => event.kind === 'background-started')
        assert.equal(started.length, 1)
        assert.equal(
          rig.observations().filter(event => event.kind === 'background-ended').length,
          1
        )
        const observedUsage = rig.manager.getEntries().filter(entry => entry.type === 'usage')
        assert.equal(observedUsage.length, 2)
        assert.deepEqual(
          observedUsage.map(entry => entry.note),
          [started[0]?.id, started[0]?.id]
        )
        assert.equal(
          rig.manager
            .getEntries()
            .filter(entry => entry.type === 'usage')
            .reduce((sum, entry) => sum + entry.usage.totalTokens, 0),
          16
        )
      } finally {
        await rig.close()
      }
    }
  )

  await claim(
    'background failure leaves ordinary work and native manual recovery usable',
    async () => {
      const rig = await open()
      try {
        await rig.start()
        const background = await rig.summary()
        background.finish(0, 0, '', 'summary provider unavailable')
        await rig.ended()
        assert.equal(rig.compactions().length, 0)
        assert.deepEqual(rig.announcements, [])
        assert.ok(JSON.stringify(rig.session.messages).includes('OLD-PREFIX'))
        assert.deepEqual(
          rig.observations().find(event => event.kind === 'background-ended')?.outcome,
          { kind: 'discarded', reason: 'failure' }
        )
        assert.ok(!JSON.stringify(rig.observations()).includes('summary provider unavailable'))
        rig.tokens(100)
        await rig.session.prompt('ordinary after failed summary')
        const operation = rig.session.compact()
        const native = await rig.summary(1)
        native.finish()
        await operation
        assert.equal(rig.compactions().length, 1)
        assert.equal(rig.ordinary.length, 2)
      } finally {
        await rig.close()
      }
    }
  )

  await claim(
    'a preceding boundary context edit invalidates a ready result while preserving the other extension draft',
    async () => {
      let edit = false
      const rig = await open({
        before: api => {
          api.on('turn_end', (event, context) => {
            if (!edit) return
            const target = context.sessionManager
              .getBranch()
              .find(entry => entry.type === 'message' && entry.message.role === 'user')
            assert.ok(target)
            return {
              entries: [
                ...event.entries,
                { type: 'context_edit', targetId: target.id, replacement: null },
              ],
            }
          })
        },
      })
      try {
        await rig.start()
        const summary = await rig.summary()
        rig.hold()
        const prompt = rig.session.prompt('concurrent turn with an edit')
        const active = await waitFor('ordinary turn before edit', () => rig.ordinary[1], {
          intervalMs: 5,
        })
        summary.finish(3, 1)
        await rig.ready()
        edit = true
        active.finish(100, 0, 'finished')
        await prompt
        assert.equal(rig.compactions().length, 0)
        assert.deepEqual(rig.announcements, [])
        assert.ok(
          rig.manager
            .getEntries()
            .some(entry => entry.type === 'context_edit' && entry.targetId === rig.oldId)
        )
        assert.equal(JSON.stringify(rig.session.messages).includes('OLD-PREFIX'), false)
      } finally {
        await rig.close()
      }
    }
  )

  await claim(
    'effective per-model budgets determine eligibility and the retained cut',
    async () => {
      const rig = await open({
        tokens: 98688,
        keepRecentTokens: 1000000,
        modelBudgets: { reserveTokens: 16000, keepRecentTokens: 64 },
      })
      try {
        await rig.start()
        assert.equal(rig.summaries.length, 0)
        rig.tokens(98689)
        await rig.session.prompt(recent)
        assert.equal(rig.session.model?.contextWindow, 131072)
        assert.equal(
          rig.settingsManager.getCompactionSettings(rig.session.model).keepRecentTokens,
          64
        )
        const request = await rig.summary()
        request.finish()
        await rig.ready()
        rig.tokens(116000)
        await rig.session.prompt('cross per-model threshold')
        await rig.applied()
        assert.equal(rig.compactions().length, 1)
      } finally {
        await rig.close()
      }
    }
  )

  await claim(
    'subsequent compactions do not inherit prior file lists and cap current-segment read and modified files',
    async () => {
      const rig = await open({ files: true })
      try {
        await rig.start()
        const background = await rig.summary()
        assert.ok(textOf(background.context).includes('tracked.ts'))
        rig.manager.appendMessage({
          role: 'user',
          content: `PUSH-FILES-OVER-THRESHOLD ${'F'.repeat(66000)}`,
          timestamp: Date.now(),
        })
        rig.session.refreshContext()
        background.finish()
        const first = await rig.applied()
        assert.deepEqual(first.details, { readFiles: ['tracked.ts'], modifiedFiles: [] })
        const readCalls = Array.from({ length: 17 }, (_, index) => ({
          type: 'toolCall' as const,
          id: `r-${index}`,
          name: 'read',
          arguments: { path: `src/r-${String(index).padStart(2, '0')}.ts` },
        }))
        const editCalls = Array.from({ length: 28 }, (_, index) => ({
          type: 'toolCall' as const,
          id: `e-${index}`,
          name: 'edit',
          arguments: { path: `src/e-${String(index).padStart(2, '0')}.ts` },
        }))
        rig.manager.appendMessage({
          role: 'assistant',
          content: [...readCalls, ...editCalls],
          api: 'openai-completions',
          provider: 'test',
          model: 'test',
          usage: {
            input: 10,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 12,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'toolUse',
          timestamp: Date.now(),
        })
        for (const call of [...readCalls, ...editCalls]) {
          rig.manager.appendMessage({
            role: 'toolResult',
            toolCallId: call.id,
            toolName: call.name,
            content: [{ type: 'text', text: 'ok' }],
            isError: false,
            timestamp: Date.now(),
          })
        }
        rig.manager.appendMessage({ role: 'user', content: recent, timestamp: Date.now() })
        rig.session.refreshContext()
        const manual = rig.session.compact()
        const request = await rig.summary(1)
        assert.ok(textOf(request.context).includes('MUST NOT grow monotonically'))
        assert.ok(!textOf(request.context).includes('PRESERVE all existing information'))
        request.finish(10, 2, 'SECOND-SUMMARY')
        const split = await waitFor(
          'second summary completion or split turn',
          () => rig.summaries[2] ?? (rig.compactions().length >= 2 ? null : undefined),
          { intervalMs: 5 }
        )
        split?.finish(10, 2, 'SPLIT-TAIL')
        await manual
        const second = rig.compactions().at(-1)
        assert.ok(second)
        const details = second.details as {
          readonly readFiles: readonly string[]
          readonly modifiedFiles: readonly string[]
        }
        assert.equal(details.readFiles.length, 15)
        assert.equal(details.modifiedFiles.length, 25)
        assert.ok(!details.readFiles.includes('tracked.ts'))
        assert.ok(!second.summary.includes('tracked.ts'))
        const readBlock = second.summary.match(/<read-files>([\s\S]*?)<\/read-files>/)?.[1] ?? ''
        const modBlock =
          second.summary.match(/<modified-files>([\s\S]*?)<\/modified-files>/)?.[1] ?? ''
        assert.ok(readBlock.includes('... (+2 more)'))
        assert.ok(modBlock.includes('... (+3 more)'))
      } finally {
        await rig.close()
      }
    }
  )

  await claim(
    'abort while another boundary handler waits cannot commit an already proposed summary',
    async () => {
      const offered = deferred<void>()
      const release = deferred<void>()
      const rig = await open({
        extensions: [
          api => {
            api.on('turn_end', async event => {
              if (!event.entries.some(entry => entry.type === 'compaction')) return
              offered.resolve()
              await release.promise
            })
          },
        ],
      })
      try {
        await rig.start()
        const summary = await rig.summary()
        rig.hold()
        const prompt = rig.session.prompt('work until the boundary')
        const active = await waitFor('ordinary held response', () => rig.ordinary[1], {
          intervalMs: 5,
        })
        summary.finish()
        await rig.ready()
        active.finish(116000, 0, 'boundary reached')
        await offered.promise
        assert.equal(
          rig.observations().filter(event => event.kind === 'background-ended').length,
          0
        )
        const abort = rig.session.abort()
        release.resolve()
        await abort
        await prompt
        assert.equal(rig.compactions().length, 0)
        assert.deepEqual(rig.announcements, [])
        const outcomes = rig.observations().filter(event => event.kind === 'background-ended')
        assert.equal(outcomes.length, 1)
        assert.deepEqual(outcomes[0]?.outcome, { kind: 'discarded', reason: 'abort' })
      } finally {
        release.resolve()
        await rig.close()
      }
    }
  )

  await claim(
    'shutdown fences preparation before an earlier extension can wait during teardown',
    async () => {
      const entered = deferred<void>()
      const release = deferred<void>()
      const rig = await open({
        before: api => {
          api.on('session_shutdown', async () => {
            entered.resolve()
            await release.promise
          })
        },
      })
      try {
        await rig.start()
        const pending = await rig.summary()
        const shutdown = rig.runtime.dispose()
        await entered.promise
        assert.equal(pending.options?.signal?.aborted, true)
        pending.finish()
        await rig.usageReaches(12)
        assert.equal(rig.compactions().length, 0)
        assert.deepEqual(rig.announcements, [])
        release.resolve()
        await shutdown
        assert.deepEqual(
          rig.observations().find(event => event.kind === 'background-ended')?.outcome,
          { kind: 'discarded', reason: 'shutdown' }
        )
        assert.equal(rig.observations().filter(event => event.kind === 'detached').length, 1)
      } finally {
        release.resolve()
        await rig.close()
      }
    }
  )

  await claim(
    'a boundary draft removed by another handler is recorded as rejected, never applied',
    async () => {
      const rig = await open({
        extensions: [
          api => {
            api.on('turn_end', event => ({
              entries: event.entries.filter(entry => entry.type !== 'compaction'),
            }))
            api.on('session_before_compact', () => ({ cancel: true }))
          },
        ],
      })
      try {
        await rig.start()
        const summary = await rig.summary()
        rig.hold()
        const prompt = rig.session.prompt('finish without the proposed summary')
        const active = await waitFor('ordinary turn for rejected draft', () => rig.ordinary[1], {
          intervalMs: 5,
        })
        summary.finish()
        await waitFor(
          'ready observation',
          () => rig.observations().find(event => event.kind === 'background-ready'),
          { intervalMs: 5 }
        )
        active.finish(116000, 0)
        await prompt
        assert.equal(rig.compactions().length, 0)
        assert.deepEqual(rig.announcements, [])
        const outcomes = rig.observations().filter(event => event.kind === 'background-ended')
        assert.equal(outcomes.length, 1)
        assert.deepEqual(outcomes[0]?.outcome, { kind: 'discarded', reason: 'boundary-rejected' })
      } finally {
        await rig.close()
      }
    }
  )

  await claim(
    'failed diagnostic persistence does not prevent preparation, usage accounting or application',
    async () => {
      const rig = await open()
      try {
        const append = rig.manager.appendCustomEntry.bind(rig.manager)
        rig.manager.appendCustomEntry = (type, data) => {
          if (type === COMPACTION_OBSERVATION) throw new Error('PRIVATE-DIAGNOSTIC-WRITE-FAILURE')
          return append(type, data)
        }
        await rig.start()
        const summary = await rig.summary()
        rig.manager.appendMessage({
          role: 'user',
          content: `PUSH-DIAG-FAILURE ${'D'.repeat(66000)}`,
          timestamp: Date.now(),
        })
        rig.session.refreshContext()
        summary.finish()
        await rig.applied()
        assert.equal(rig.compactions().length, 1)
        assert.equal(rig.summaries.length, 1)
        assert.equal(rig.ordinary.length, 1)
        assert.equal(rig.observations().length, 1)
        assert.equal(
          rig.manager
            .getEntries()
            .filter(entry => entry.type === 'usage')
            .reduce((sum, entry) => sum + entry.usage.totalTokens, 0),
          12
        )
        assert.ok(
          !JSON.stringify(rig.manager.getEntries()).includes('PRIVATE-DIAGNOSTIC-WRITE-FAILURE')
        )
      } finally {
        await rig.close()
      }
    }
  )

  await claim(
    'observations failing the contract are never written and do not prevent application',
    async () => {
      const rig = await open()
      const now = performance.now.bind(performance)
      try {
        performance.now = () => Number.NaN
        await rig.start()
        const summary = await rig.summary()
        rig.manager.appendMessage({
          role: 'user',
          content: `PUSH-INVALID-OBS ${'W'.repeat(66000)}`,
          timestamp: Date.now(),
        })
        rig.session.refreshContext()
        summary.finish()
        const compacted = await rig.applied()
        assert.equal(rig.compactions().length, 1)
        assert.ok(compacted.id)
        const kinds = rig.manager
          .getEntries()
          .flatMap(entry =>
            entry.type === 'custom' && entry.customType === COMPACTION_OBSERVATION
              ? [(entry.data as { readonly kind: string }).kind]
              : []
          )
        assert.ok(kinds.includes('background-started'))
        assert.ok(!kinds.includes('background-ready'))
        assert.ok(!kinds.includes('background-ended'))
        assert.equal(rig.observations().length, kinds.length)
      } finally {
        performance.now = now
        await rig.close()
      }
    }
  )

  await claim(
    'an observed cost is retained even when the provider supplies no positive token counts',
    async () => {
      const rig = await open()
      try {
        await rig.start()
        const summary = await rig.summary()
        const before = rig.session.getSessionStats().cost
        summary.finish(0, 0, 'SUMMARY-WITH-KNOWN-COST', undefined, 0.01)
        await rig.ready()
        rig.tokens(116000)
        await rig.session.prompt('cross threshold with cost-only summary')
        await rig.applied()
        assert.equal(rig.manager.getEntries().filter(entry => entry.type === 'usage').length, 1)
        assert.equal(rig.session.getSessionStats().cost - before, 0.01)
      } finally {
        await rig.close()
      }
    }
  )

  await claim(
    'native failed and aborted spans preserve outcomes without raw error text',
    async () => {
      for (const aborted of [false, true]) {
        const rig = await open({ tokens: 100 })
        try {
          await rig.start()
          const operation = assert.rejects(
            rig.session.compact(),
            aborted ? /Compaction cancelled/ : /PRIVATE-NATIVE-FAILURE/
          )
          const summary = await rig.summary()
          if (aborted) rig.session.abortCompaction()
          summary.finish(0, 0, '', 'PRIVATE-NATIVE-FAILURE')
          await operation
          const starts = rig.observations().filter(event => event.kind === 'native-started')
          const ends = rig.observations().filter(event => event.kind === 'native-ended')
          assert.equal(starts.length, 1)
          assert.equal(ends.length, 1)
          assert.equal(ends[0]?.id, starts[0]?.id)
          assert.equal(ends[0]?.outcome, aborted ? 'aborted' : 'failed')
          assert.ok(!JSON.stringify(rig.observations()).includes('PRIVATE-NATIVE-FAILURE'))
        } finally {
          await rig.close()
        }
      }
    }
  )

  await claim(
    'a preparing summary that finishes while an earlier extension awaits a turn_end boundary is fenced, committed and announced',
    async () => {
      let blockBoundary = false
      const entered = deferred<void>()
      const release = deferred<void>()
      const rig = await open({
        before: api => {
          api.on('turn_end', async () => {
            if (!blockBoundary) return
            entered.resolve()
            await release.promise
          })
        },
      })
      try {
        await rig.start()
        const summary = await rig.summary()
        rig.hold()
        const prompt = rig.session.prompt('turn that completes while summary is still preparing')
        const active = await waitFor('ordinary held turn', () => rig.ordinary[1], {
          intervalMs: 5,
        })
        blockBoundary = true
        active.finish(116000, 0, 'waiting in earlier turn_end')
        await entered.promise
        summary.finish(3, 1, 'READY-DURING-BOUNDARY')
        await rig.ready()
        release.resolve()
        await prompt
        assert.equal(rig.compactions().length, 1)
        assert.ok(rig.compactions()[0]?.summary.includes('READY-DURING-BOUNDARY'))
        assert.equal(rig.announcements.length, 1)
        const ended = rig.observations().filter(event => event.kind === 'background-ended')
        assert.equal(ended.length, 1)
        assert.equal(ended[0]?.outcome.kind, 'applied')
        if (ended[0]?.outcome.kind === 'applied')
          assert.equal(ended[0].outcome.placement, 'boundary')
      } finally {
        release.resolve()
        await rig.close()
      }
    }
  )

  await claim(
    'background compaction chooses cache-compatible reasoning without changing session effort',
    async () => {
      const fixed = await open({
        reasoning: true,
        thinkingLevel: 'high',
        thinkingBudgets: { high: 4096 },
      })
      try {
        assert.equal(fixed.session.thinkingLevel, 'high')
        await fixed.start()
        const request = await fixed.summary()
        assert.equal(fixed.ordinary[0]?.options?.reasoning, 'high')
        assert.equal(request.options?.reasoning, 'high')
        assert.deepEqual(request.options?.thinkingBudgets, { high: 4096 })
        assert.equal(fixed.session.thinkingLevel, 'high')
        request.finish()
        await fixed.ready()
        fixed.tokens(116000)
        await fixed.session.prompt('ordinary crossing threshold')
        await fixed.applied()
        fixed.tokens(100)
        await fixed.session.prompt('ordinary after compaction')
        assert.equal(fixed.ordinary[2]?.options?.reasoning, 'high')
        assert.equal(fixed.session.thinkingLevel, 'high')
      } finally {
        await fixed.close()
      }

      const managed = await open({
        reasoning: true,
        thinkingLevel: 'high',
        compat: { forceAdaptiveThinking: true, supportsMidConvoEffort: true },
        thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', off: null },
      })
      try {
        await managed.start()
        const request = await managed.summary()
        assert.equal(managed.ordinary[0]?.options?.reasoning, 'high')
        assert.equal(request.options?.reasoning, 'low')
        assert.equal(managed.session.thinkingLevel, 'high')
        request.finish()
        await managed.ready()
      } finally {
        await managed.close()
      }

      const offNull = await open({
        reasoning: true,
        thinkingLevel: 'off',
        compat: { forceAdaptiveThinking: true, supportsMidConvoEffort: true },
        thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', off: null },
      })
      try {
        await offNull.start()
        const request = await offNull.summary()
        assert.equal(request.options?.reasoning, 'low')
        request.finish()
        await offNull.ready()
      } finally {
        await offNull.close()
      }

      for (const usingOAuth of [true, false]) {
        const openai = await open({
          reasoning: true,
          thinkingLevel: 'high',
          api: 'openai-responses',
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          usingOAuth,
          compat: { supportsMidConvoEffort: true },
        })
        try {
          await openai.start()
          const request = await openai.summary()
          assert.equal(openai.ordinary[0]?.options?.reasoning, 'high')
          assert.equal(request.options?.reasoning, usingOAuth ? 'high' : 'low')
          request.finish()
          await openai.ready()
        } finally {
          await openai.close()
        }
      }

      const disabled = await open({ reasoning: true, thinkingLevel: 'off' })
      try {
        await disabled.start()
        const request = await disabled.summary()
        assert.equal(disabled.ordinary[0]?.options?.reasoning, undefined)
        assert.equal(request.options?.reasoning, undefined)
        request.finish()
        await disabled.ready()
      } finally {
        await disabled.close()
      }
    }
  )

  await claim(
    'split-turn background compaction summarizes in one cache-sharing call and falls back to concurrent native split-turn compaction when needed',
    async () => {
      const rig = await open({ files: true, tool: true, keepRecentTokens: 64 })
      try {
        rig.hold()
        const prompt = rig.session.prompt('SPLIT-TURN-USER '.repeat(60))
        const firstTurn = await waitFor('split-turn tool request', () => rig.ordinary[0], {
          intervalMs: 5,
        })
        firstTurn.callTool(100)
        const secondTurn = await waitFor('split-turn continuation', () => rig.ordinary[1], {
          intervalMs: 5,
        })
        secondTurn.finish(98305, 0, 'RECENT-ASSISTANT '.repeat(60))
        await prompt
        const forked = await rig.summary(0)
        assert.equal(rig.summaries.length, 1)
        forked.finish(10, 4, 'FORKED-SPLIT-SUMMARY')
        await rig.ready()
        rig.hold()
        const crossing = rig.session.prompt('cross threshold after split turn')
        const active = await waitFor('split-turn crossing request', () => rig.ordinary[2], {
          intervalMs: 5,
        })
        active.finish(116000, 0, 'crossed')
        await crossing
        const compacted = await rig.applied()
        assert.equal(
          compacted.summary,
          'FORKED-SPLIT-SUMMARY\n\n<read-files>\ntracked.ts\n</read-files>'
        )
        assert.deepEqual(compacted.details, { readFiles: ['tracked.ts'], modifiedFiles: [] })
        await rig.usageReaches(14)
      } finally {
        await rig.close()
      }

      const fallback = await open({ files: true, tool: true, keepRecentTokens: 64 })
      try {
        fallback.hold()
        const prompt = fallback.session.prompt('SPLIT-FALLBACK-USER '.repeat(60))
        const firstTurn = await waitFor('split-fallback tool request', () => fallback.ordinary[0], {
          intervalMs: 5,
        })
        firstTurn.callTool(100)
        const secondTurn = await waitFor(
          'split-fallback continuation',
          () => fallback.ordinary[1],
          {
            intervalMs: 5,
          }
        )
        secondTurn.finish(98305, 0, 'RECENT-FALLBACK-ASSISTANT '.repeat(60))
        await prompt
        const forked = await fallback.summary(0)
        forked.callTool(4)
        const firstFallback = await fallback.summary(1)
        const secondFallback = await fallback.summary(2)
        assert.equal(firstFallback.options?.signal, secondFallback.options?.signal)
        const isTurnPrefix = (request: HeldRequest) =>
          textOf(request.context).includes('Original Request')
        const [historyReq, turnReq] = isTurnPrefix(firstFallback)
          ? [secondFallback, firstFallback]
          : [firstFallback, secondFallback]
        assert.equal(isTurnPrefix(historyReq), false)
        assert.equal(isTurnPrefix(turnReq), true)
        turnReq.finish(6, 2, 'TURN-PREFIX-SUMMARY')
        historyReq.finish(10, 4, 'HISTORY-SUMMARY')
        await fallback.ready()
        const crossing = fallback.session.prompt('cross threshold after split fallback')
        const active = await waitFor('split-fallback crossing', () => fallback.ordinary[2], {
          intervalMs: 5,
        })
        active.finish(116000, 0, 'crossed')
        await crossing
        const compacted = await fallback.applied()
        assert.equal(
          compacted.summary,
          'HISTORY-SUMMARY\n\n---\n\n**Turn Context (split turn):**\n\nTURN-PREFIX-SUMMARY\n\n<read-files>\ntracked.ts\n</read-files>'
        )
        assert.deepEqual(compacted.details, { readFiles: ['tracked.ts'], modifiedFiles: [] })
        await fallback.usageReaches(26)
      } finally {
        await fallback.close()
      }

      const failing = await open({ tool: true, keepRecentTokens: 64 })
      try {
        failing.hold()
        const prompt = failing.session.prompt('SPLIT-FAIL-USER '.repeat(60))
        const firstTurn = await waitFor('split-fail tool request', () => failing.ordinary[0], {
          intervalMs: 5,
        })
        firstTurn.callTool(100)
        const secondTurn = await waitFor('split-fail continuation', () => failing.ordinary[1], {
          intervalMs: 5,
        })
        secondTurn.finish(98305, 0, 'RECENT-FAIL-ASSISTANT '.repeat(60))
        await prompt
        const forked = await failing.summary(0)
        forked.callTool(4)
        const firstSummary = await failing.summary(1)
        const secondSummary = await failing.summary(2)
        firstSummary.finish(0, 0, '', 'split branch failed')
        assert.deepEqual((await failing.ended()).outcome, { kind: 'discarded', reason: 'failure' })
        assert.equal(secondSummary.options?.signal?.aborted, true)
        assert.equal(failing.compactions().length, 0)
      } finally {
        await failing.close()
      }
    }
  )

  await claim(
    'a valid ready summary applies across a native threshold crossing without triggering native compaction, while overflow and unrelieved suffixes still defer',
    async () => {
      const rig = await open({ tool: true })
      try {
        await rig.start()
        const summary = await rig.summary()
        rig.hold()
        const prompt = rig.session.prompt('cross threshold while ready')
        const active = await waitFor('concurrent tool turn', () => rig.ordinary[1], {
          intervalMs: 5,
        })
        summary.finish(10, 2, 'READY-ACROSS-THRESHOLD')
        await rig.ready()
        active.callTool(116000)
        const continued = await waitFor('post-compaction continuation', () => rig.ordinary[2], {
          intervalMs: 5,
        })
        assert.ok(textOf(continued.context).includes('READY-ACROSS-THRESHOLD'))
        assert.equal(rig.summaries.length, 1)
        assert.deepEqual(rig.reasons, [])
        assert.equal(rig.observations().filter(event => event.kind === 'native-started').length, 0)
        continued.finish(100, 0, 'done')
        await prompt
        const ended = rig.observations().filter(event => event.kind === 'background-ended')
        assert.equal(ended.length, 1)
        assert.equal(ended[0]?.outcome.kind, 'applied')
      } finally {
        await rig.close()
      }

      const overflow = await open({ tool: true })
      try {
        await overflow.start()
        const summary = await overflow.summary()
        overflow.hold()
        const prompt = overflow.session.prompt('overflow while ready')
        const active = await waitFor('overflowing turn', () => overflow.ordinary[1], {
          intervalMs: 5,
        })
        summary.finish(10, 2, 'READY-BEFORE-OVERFLOW')
        await overflow.ready()
        active.finish(131073, 0, 'exceeded context window')
        const native = await overflow.summary(1)
        assert.deepEqual(overflow.reasons, ['overflow'])
        native.finish(10, 2, 'NATIVE-OVERFLOW')
        await prompt
        assert.deepEqual(
          overflow.observations().find(event => event.kind === 'background-ended')?.outcome,
          { kind: 'discarded', reason: 'stale-context' }
        )
        assert.equal(
          overflow.compactions().some(entry => entry.summary.includes('READY-BEFORE-OVERFLOW')),
          false
        )
      } finally {
        await overflow.close()
      }

      const truncated = await open()
      try {
        await truncated.start()
        const summary = await truncated.summary()
        truncated.hold()
        const prompt = truncated.session.prompt('length stop while ready')
        const active = await waitFor('length-stopped turn', () => truncated.ordinary[1], {
          intervalMs: 5,
        })
        summary.finish(10, 2, 'READY-BEFORE-LENGTH')
        await truncated.ready()
        active.finishLength(100000, 10, 'TRUNCATED-PARTIAL')
        const native = await truncated.summary(1)
        assert.deepEqual(truncated.reasons, ['overflow'])
        native.finish(10, 2, 'NATIVE-LENGTH-RECOVERY')
        const retry = await waitFor('length recovery retry', () => truncated.ordinary[2], {
          intervalMs: 5,
        })
        retry.finish(100, 0, 'recovered after length')
        await prompt
        assert.deepEqual(
          truncated.observations().find(event => event.kind === 'background-ended')?.outcome,
          { kind: 'discarded', reason: 'stale-context' }
        )
        assert.ok(truncated.manager.getEntries().some(entry => entry.type === 'context_edit'))
        assert.equal(
          truncated.compactions().some(entry => entry.summary.includes('READY-BEFORE-LENGTH')),
          false
        )
        assert.ok(truncated.compactions()[0]?.summary.includes('NATIVE-LENGTH-RECOVERY'))
      } finally {
        await truncated.close()
      }

      const hugeSuffix = await open({ tool: true, toolResultText: 'X'.repeat(470000) })
      try {
        await hugeSuffix.start()
        const summary = await hugeSuffix.summary()
        hugeSuffix.hold()
        const prompt = hugeSuffix.session.prompt('huge suffix crosses threshold')
        const active = await waitFor('huge suffix turn', () => hugeSuffix.ordinary[1], {
          intervalMs: 5,
        })
        summary.finish(10, 2, 'UNRELIEVED-SUMMARY')
        await hugeSuffix.ready()
        active.callTool(100)
        const nativeHistory = await hugeSuffix.summary(1)
        assert.deepEqual(hugeSuffix.reasons, ['threshold'])
        nativeHistory.finish(10, 2, 'NATIVE-AFTER-HUGE-SUFFIX')
        const nativeTurn = await hugeSuffix.summary(2)
        nativeTurn.finish(6, 2, 'NATIVE-TURN-PREFIX')
        const continued = await waitFor('post-native continuation', () => hugeSuffix.ordinary[2], {
          intervalMs: 5,
        })
        continued.finish(100, 0, 'done')
        await prompt
        assert.deepEqual(
          hugeSuffix.observations().find(event => event.kind === 'background-ended')?.outcome,
          { kind: 'discarded', reason: 'stale-context' }
        )
        assert.equal(
          hugeSuffix.compactions().some(entry => entry.summary.includes('UNRELIEVED-SUMMARY')),
          false
        )
      } finally {
        await hugeSuffix.close()
      }
    }
  )

  await claim(
    'native threshold compaction hands off an in-flight background preparation, supports abort and falls back cleanly on failure',
    async () => {
      const rig = await open({ tool: true })
      try {
        await rig.start()
        const background = await rig.summary()
        rig.hold()
        const prompt = rig.session.prompt('cross threshold while preparing')
        const active = await waitFor('threshold crossing turn', () => rig.ordinary[1], {
          intervalMs: 5,
        })
        active.callTool(116000)
        await waitFor(
          'native threshold started',
          () => rig.observations().find(event => event.kind === 'native-started'),
          { intervalMs: 5 }
        )
        assert.equal(background.options?.signal?.aborted, false)
        assert.equal(rig.summaries.length, 1)
        background.finish(10, 2, 'HANDOFF-SUMMARY')
        const continued = await waitFor('continuation after handoff', () => rig.ordinary[2], {
          intervalMs: 5,
        })
        assert.ok(textOf(continued.context).includes('HANDOFF-SUMMARY'))
        continued.finish(100, 0, 'done')
        await prompt
        assert.equal(rig.summaries.length, 1)
        assert.equal(rig.compactions().length, 1)
        const [compacted] = rig.compactions()
        assert.ok(compacted && compacted.summary.includes('HANDOFF-SUMMARY'))
        assert.equal(compacted.fromHook, true)
        assert.equal(compacted.usage, undefined)
        await rig.usageReaches(12)
        const ended = rig.observations().filter(event => event.kind === 'background-ended')
        assert.equal(ended.length, 1)
        assert.deepEqual(ended[0]?.outcome, {
          kind: 'applied',
          placement: 'boundary',
          entryId: compacted.id,
        })
        assert.equal(
          rig.observations().find(event => event.kind === 'native-ended')?.outcome,
          'completed'
        )
      } finally {
        await rig.close()
      }

      const aborted = await open({ tool: true })
      try {
        await aborted.start()
        const background = await aborted.summary()
        aborted.hold()
        const prompt = aborted.session.prompt('abort during handoff')
        const active = await waitFor('abort handoff turn', () => aborted.ordinary[1], {
          intervalMs: 5,
        })
        active.callTool(116000)
        await waitFor(
          'native threshold started for abort',
          () => aborted.observations().find(event => event.kind === 'native-started'),
          { intervalMs: 5 }
        )
        aborted.session.abortCompaction()
        await waitFor(
          'handoff aborted',
          () => (background.options?.signal?.aborted ? true : undefined),
          { intervalMs: 5 }
        )
        background.finish(0, 0, '', 'aborted')
        const continued = await waitFor(
          'continuation after aborted handoff',
          () => aborted.ordinary[2],
          {
            intervalMs: 5,
          }
        )
        continued.finish(100, 0, 'done')
        await prompt
        assert.equal(aborted.compactions().length, 0)
        assert.equal(
          aborted.observations().find(event => event.kind === 'native-ended')?.outcome,
          'aborted'
        )
        assert.deepEqual(
          aborted.observations().find(event => event.kind === 'background-ended')?.outcome,
          { kind: 'discarded', reason: 'abort' }
        )
      } finally {
        await aborted.close()
      }

      const fallback = await open({ tool: true })
      try {
        await fallback.start()
        const background = await fallback.summary()
        fallback.hold()
        const prompt = fallback.session.prompt('fallback when handoff fails')
        const active = await waitFor('fallback handoff turn', () => fallback.ordinary[1], {
          intervalMs: 5,
        })
        active.callTool(116000)
        await waitFor(
          'native threshold started for fallback',
          () => fallback.observations().find(event => event.kind === 'native-started'),
          { intervalMs: 5 }
        )
        background.finish(0, 0, '', 'background failed mid-handoff')
        const native = await fallback.summary(1)
        native.finish(10, 2, 'NATIVE-FALLBACK-AFTER-HANDOFF')
        const continued = await waitFor('continuation after fallback', () => fallback.ordinary[2], {
          intervalMs: 5,
        })
        continued.finish(100, 0, 'done')
        await prompt
        assert.equal(fallback.compactions().length, 1)
        assert.ok(fallback.compactions()[0]?.summary.includes('NATIVE-FALLBACK-AFTER-HANDOFF'))
        assert.deepEqual(
          fallback.observations().find(event => event.kind === 'background-ended')?.outcome,
          { kind: 'discarded', reason: 'failure' }
        )
      } finally {
        await fallback.close()
      }

      const beforeEntered = deferred<void>()
      const beforeRelease = deferred<void>()
      const racedBefore = await open({
        tool: true,
        before: api => {
          api.on('session_before_compact', async () => {
            beforeEntered.resolve()
            await beforeRelease.promise
          })
        },
      })
      try {
        await racedBefore.start()
        const background = await racedBefore.summary()
        racedBefore.hold()
        const prompt = racedBefore.session.prompt('ready during earlier session_before_compact')
        const active = await waitFor('raced before turn', () => racedBefore.ordinary[1], {
          intervalMs: 5,
        })
        active.callTool(116000)
        await beforeEntered.promise
        background.finish(10, 2, 'READY-DURING-BEFORE-COMPACT')
        await racedBefore.ready()
        beforeRelease.resolve()
        const continued = await waitFor(
          'raced before continuation',
          () => racedBefore.ordinary[2],
          {
            intervalMs: 5,
          }
        )
        assert.ok(textOf(continued.context).includes('READY-DURING-BEFORE-COMPACT'))
        continued.finish(100, 0, 'done')
        await prompt
        assert.equal(racedBefore.summaries.length, 1)
        const [compacted] = racedBefore.compactions()
        assert.ok(compacted && compacted.summary.includes('READY-DURING-BEFORE-COMPACT'))
        assert.deepEqual(
          racedBefore.observations().find(event => event.kind === 'background-ended')?.outcome,
          { kind: 'applied', placement: 'boundary', entryId: compacted.id }
        )
      } finally {
        beforeRelease.resolve()
        await racedBefore.close()
      }

      const compactEntered = deferred<void>()
      const compactRelease = deferred<void>()
      const racedCompact = await open({
        tool: true,
        before: api => {
          api.on('session_compact', async () => {
            compactEntered.resolve()
            await compactRelease.promise
          })
        },
      })
      try {
        await racedCompact.start()
        const background = await racedCompact.summary()
        racedCompact.hold()
        const prompt = racedCompact.session.prompt('abort during earlier session_compact')
        const active = await waitFor('raced compact turn', () => racedCompact.ordinary[1], {
          intervalMs: 5,
        })
        active.callTool(116000)
        await waitFor(
          'native threshold started for raced compact',
          () => racedCompact.observations().find(event => event.kind === 'native-started'),
          { intervalMs: 5 }
        )
        background.finish(10, 2, 'COMMITTED-BEFORE-ABORT')
        await compactEntered.promise
        const aborting = racedCompact.session.abort()
        compactRelease.resolve()
        await aborting
        await prompt
        const [compacted] = racedCompact.compactions()
        assert.ok(compacted && compacted.summary.includes('COMMITTED-BEFORE-ABORT'))
        const ended = racedCompact.observations().filter(event => event.kind === 'background-ended')
        assert.equal(ended.length, 1)
        assert.deepEqual(ended[0]?.outcome, {
          kind: 'applied',
          placement: 'boundary',
          entryId: compacted.id,
        })
      } finally {
        compactRelease.resolve()
        await racedCompact.close()
      }
    }
  )

  await claim(
    'trailing custom messages stay on the fast token path below the boundary and trigger compaction once past it',
    async () => {
      const isolatedBase = join(fixture, 'isolated-fast-path')
      const isolatedRoot = join(isolatedBase, 'pi-coding-agent')
      const importedMarker = join(isolatedBase, 'compaction-imported')
      mkdirSync(join(isolatedRoot, 'dist', 'core', 'compaction'), { recursive: true })
      writeFileSync(
        join(isolatedRoot, 'dist', 'core', 'compaction', 'compaction.js'),
        `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(importedMarker)}, 'imported')\nthrow new Error('compaction.js should stay unloaded below the advance window')\n`
      )
      const below = await open({
        tokens: 98254,
        before: appendTrailingCustom,
        packageRoot: isolatedRoot,
        interactive: false,
      })
      try {
        await below.start()
        await holdsFor(
          'compaction.js stays unloaded when trailing custom_message remains below advance boundary',
          30,
          () => !existsSync(importedMarker)
        )
        assert.equal(existsSync(importedMarker), false)
        assert.equal(below.summaries.length, 0)
        assert.equal(below.compactions().length, 0)
      } finally {
        await below.close()
      }
      const above = await open({ tokens: 98255, before: appendTrailingCustom })
      try {
        await above.start()
        const request = await above.summary()
        request.finish()
        await above.ready()
        above.tokens(116000)
        await above.session.prompt('cross threshold after custom message')
        await above.applied()
        assert.equal(above.compactions().length, 1)
      } finally {
        await above.close()
      }
    }
  )

  await claim(
    'raw Escape cancels without importing pi-tui/dist/keys.js and Kitty Escape uses shared TerminalModule',
    async () => {
      const isolatedBase = join(fixture, 'isolated-escape')
      const isolatedRoot = join(isolatedBase, 'pi-coding-agent')
      const isolatedTui = join(isolatedBase, 'pi-tui', 'dist')
      const keysMarker = join(isolatedBase, 'keys-imported')
      mkdirSync(join(isolatedRoot, 'dist', 'dev-bundle'), { recursive: true })
      mkdirSync(isolatedTui, { recursive: true })
      const realCompactionUrl = pathToFileURL(
        join(packageInfo.root, 'dist', 'dev-bundle', 'compaction.js')
      ).href
      writeFileSync(
        join(isolatedRoot, 'dist', 'dev-bundle', 'compaction.js'),
        `export * from ${JSON.stringify(realCompactionUrl)}\n`
      )
      writeFileSync(
        join(isolatedTui, 'keys.js'),
        `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(keysMarker)}, 'imported')\nthrow new Error('pi-tui/dist/keys.js must not be imported')\n`
      )
      const rawRig = await open({
        packageRoot: isolatedRoot,
        interactive: true,
        captureTerminal: true,
      })
      try {
        await rawRig.start()
        const request = await rawRig.summary()
        rawRig.sendTerminalInput('\u001b')
        assert.equal(request.options?.signal?.aborted, true)
        assert.equal(existsSync(keysMarker), false)
        request.finish(3, 1, 'ESCAPED-RAW')
        const outcome = await rawRig.ended()
        assert.deepEqual(outcome.outcome, { kind: 'discarded', reason: 'escape' })
        assert.equal(rawRig.compactions().length, 0)
        assert.deepEqual(rawRig.announcements, [])
      } finally {
        await rawRig.close()
      }

      const realTui =
        await importFromPi<Pick<TerminalModule, 'Key' | 'matchesKey'>>('../pi-tui/dist/index.js')
      const kittyRig = await open({
        packageRoot: isolatedRoot,
        interactive: true,
        captureTerminal: true,
        terminalModule: () => realTui,
      })
      try {
        await kittyRig.start()
        const request = await kittyRig.summary()
        kittyRig.sendTerminalInput('\x1b[27u')
        assert.equal(request.options?.signal?.aborted, true)
        assert.equal(existsSync(keysMarker), false)
        request.finish(3, 1, 'ESCAPED-KITTY')
        const outcome = await kittyRig.ended()
        assert.deepEqual(outcome.outcome, { kind: 'discarded', reason: 'escape' })
        assert.equal(kittyRig.compactions().length, 0)
      } finally {
        await kittyRig.close()
      }
    }
  )

  await claim(
    'context_edit replacements on message and custom_message entries invalidate in-flight preparations',
    async () => {
      for (const targetKind of ['message', 'custom_message'] as const) {
        const rig = await open()
        try {
          const customId = rig.manager.appendCustomMessageEntry(
            'dev/work-result',
            [{ type: 'text', text: 'ORIGINAL-CUSTOM-MESSAGE' }],
            false,
            { attemptId: 'att-1' }
          )
          rig.session.refreshContext()
          await rig.start()
          const request = await rig.summary()
          const targetId = targetKind === 'message' ? rig.oldId : customId
          rig.manager.appendContextEdit(targetId, { content: 'REPLACED-PREFIX-CONTENT' })
          rig.session.refreshContext()
          request.finish(3, 1, 'STALE-AFTER-REPLACEMENT')
          const outcome = await rig.ended()
          assert.deepEqual(outcome.outcome, { kind: 'discarded', reason: 'stale-context' })
          assert.equal(rig.compactions().length, 0)
          assert.deepEqual(rig.announcements, [])
        } finally {
          await rig.close()
        }
      }
    }
  )

  await claim(
    'a later boundary handler that appends a context_edit draft or mutates the session invalidates a proposed summary',
    async () => {
      for (const mode of ['draft', 'session'] as const) {
        let mutate = false
        let manager: Pi.SessionManager | undefined
        const rig = await open({
          extensions: [
            api => {
              api.on('turn_end', (event, context) => {
                if (!mutate || !event.entries.some(entry => entry.type === 'compaction')) return
                const target = context.sessionManager
                  .getBranch()
                  .find(entry => entry.type === 'message' && entry.message.role === 'user')
                assert.ok(target)
                if (mode === 'draft')
                  return {
                    entries: [
                      ...event.entries,
                      {
                        type: 'context_edit',
                        targetId: target.id,
                        replacement: { content: 'LATER-BOUNDARY-EDIT' },
                      },
                    ],
                  }
                assert.ok(manager)
                manager.appendContextEdit(target.id, null)
                return undefined
              })
            },
          ],
        })
        ;({ manager } = rig)
        try {
          await rig.start()
          const summary = await rig.summary()
          rig.hold()
          const prompt = rig.session.prompt('turn with later handler mutation')
          const active = await waitFor('ordinary turn for later handler', () => rig.ordinary[1], {
            intervalMs: 5,
          })
          summary.finish(3, 1, 'INVALIDATED-BY-LATER-HANDLER')
          await rig.ready()
          mutate = true
          active.finish(116000, 0, 'finished')
          await prompt
          assert.equal(rig.compactions().length, 0)
          assert.deepEqual(rig.announcements, [])
          assert.deepEqual(
            rig.observations().find(event => event.kind === 'background-ended')?.outcome,
            { kind: 'discarded', reason: 'stale-context' }
          )
          assert.ok(
            rig.manager
              .getEntries()
              .some(entry => entry.type === 'context_edit' && entry.targetId === rig.oldId)
          )
        } finally {
          await rig.close()
        }
      }
    }
  )

  await claim(
    'forked-prefix summarization reuses the live request prefix with blockImages, preserves CacheWarmer and Codex transport, and falls back on overflow, length and 400 rejections',
    async () => {
      let contextCalls = 0
      const allowFork = deferred<void>()
      const rig = await open({
        tool: true,
        blockImages: true,
        api: 'openai-codex-responses',
        cacheWarming: 'idle',
        promptCache: { short: 300, long: 3600 },
        cost: { input: 10, output: 50, cacheRead: 0.5, cacheWrite: 12.5 },
        compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
        before: api => {
          api.on('context', async () => {
            contextCalls += 1
            if (contextCalls === 2) await allowFork.promise
          })
        },
      })
      try {
        rig.manager.appendMessage({
          role: 'user',
          content: [
            { type: 'text', text: 'image turn' },
            { type: 'image', data: 'AAAA', mimeType: 'image/png' },
          ],
          timestamp: 5,
        })
        rig.session.refreshContext()
        await rig.start()
        assert.equal(rig.summaries.length, 0)
        const warmerBefore = rig.session.cacheWarmingStatus
        assert.equal(warmerBefore?.state, 'scheduled')
        assert.equal(warmerBefore?.decision?.phase, 'idle')
        const liveContext = rig.ordinary[0]?.context
        const liveMessages = liveContext?.messages
        assert.ok(liveContext && liveMessages && liveMessages.length > 0)
        assert.ok(textOf(liveContext).includes('Image reading is disabled.'))
        allowFork.resolve()
        const forked = await rig.summary(0)
        assert.deepEqual(forked.context.messages.slice(0, liveMessages.length), liveMessages)
        assert.equal(forked.context.messages.at(-1)?.role, 'user')
        assert.ok(!textOf(forked.context).includes('"type":"image"'))
        assert.notEqual(forked.options?.cacheRetention, 'none')
        assert.equal(forked.options?.disableContinuation, true)
        assert.equal(forked.options?.transport, 'sse')
        assert.equal(forked.options?.sessionId, rig.session.sessionId)
        assert.equal(rig.session.cacheWarmingStatus?.state, 'scheduled')
        assert.equal(rig.session.cacheWarmingStatus?.decision?.phase, 'idle')
        assert.equal(rig.session.cacheWarmingStatus?.nextWarmAt, warmerBefore?.nextWarmAt)
        forked.finish(0, 0, '', '413 {"error":{"type":"request_too_large","message":"too big"}}')
        const fallback = await rig.summary(1)
        assert.equal(fallback.options?.cacheRetention, 'none')
        fallback.finish(10, 2, 'FALLBACK-AFTER-413')
        await rig.ready()
        rig.tokens(116000)
        await rig.session.prompt('cross threshold after 413 fallback')
        const compacted = await rig.applied()
        assert.ok(compacted.summary.includes('FALLBACK-AFTER-413'))
      } finally {
        allowFork.resolve()
        await rig.close()
      }

      for (const mode of ['length', 'bad-request'] as const) {
        const fb = await open()
        try {
          await fb.start()
          const forked = await fb.summary(0)
          if (mode === 'length') forked.finishLength(1000, 10, 'PARTIAL-FORK')
          else forked.finish(0, 0, '', '400 invalid_request_error: messages must alternate roles')
          const nativeFallback = await fb.summary(1)
          assert.equal(nativeFallback.options?.cacheRetention, 'none')
          nativeFallback.finish(10, 2, `FALLBACK-${mode.toUpperCase()}`)
          await fb.ready()
          fb.tokens(116000)
          await fb.session.prompt(`cross threshold after ${mode}`)
          const compacted = await fb.applied()
          assert.ok(compacted.summary.includes(`FALLBACK-${mode.toUpperCase()}`))
        } finally {
          await fb.close()
        }
      }
      const interactions = await open({
        api: 'google-interactions',
        provider: 'google-ai-ultra',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      })
      try {
        await interactions.start()
        const liveMessages = interactions.ordinary.at(-1)?.context.messages ?? []
        const forked = await interactions.summary(0)
        assert.deepEqual(forked.context.messages.slice(0, liveMessages.length), liveMessages)
        assert.equal(forked.context.messages.at(-1)?.role, 'user')
        assert.notEqual(forked.options?.cacheRetention, 'none')
        assert.equal(forked.options?.disableContinuation, true)
        assert.equal(forked.options?.sessionId, interactions.session.sessionId)
        forked.finish(10, 2, 'INTERACTIONS-FORKED-SUMMARY')
        await interactions.ready()
        interactions.tokens(116000)
        await interactions.session.prompt('cross threshold on google-interactions')
        const compacted = await interactions.applied()
        assert.ok(compacted.summary.includes('INTERACTIONS-FORKED-SUMMARY'))
      } finally {
        await interactions.close()
      }
      const bridge = await open({
        api: 'claude-bridge',
        provider: 'claude-bridge',
        baseUrl: 'claude-bridge',
      })
      try {
        await bridge.start()
        const isolated = await bridge.summary(0)
        assert.equal(isolated.options?.cacheRetention, 'none')
        assert.notEqual(isolated.options?.sessionId, bridge.session.sessionId)
        isolated.finish(10, 2, 'BRIDGE-ISOLATED-SUMMARY')
        await bridge.ready()
        bridge.tokens(116000)
        await bridge.session.prompt('cross threshold on claude-bridge')
        const compacted = await bridge.applied()
        assert.ok(compacted.summary.includes('BRIDGE-ISOLATED-SUMMARY'))
      } finally {
        await bridge.close()
      }
    }
  )

  await claim(
    'compacted sessions preserve the initial leading system and tools prefix via context_with_system while delivering mid-conversation updates',
    async () => {
      let handoff = false
      const rig = await open({
        tool: true,
        extraTool: true,
        compat: {
          supportsMidConvoSystemMessages: true,
          supportsMidConvoToolChanges: true,
        },
        before: api => {
          api.on('before_agent_start', event => {
            if (handoff) event.systemPromptOptions.cwd = '/tmp/handoff-worktree'
          })
        },
      })
      try {
        rig.session.setActiveToolsByName(['probe_tool'])
        rig.tokens(50000)
        await rig.session.prompt('initial turn before handoff')
        const initialSystem = rig.ordinary[0]?.context.messages.find(
          message => message.role === 'system'
        )
        assert.ok(initialSystem && initialSystem.role === 'system')
        assert.deepEqual(
          initialSystem.toolsAdded?.map(tool => tool.name),
          ['probe_tool']
        )
        handoff = true
        rig.session.setActiveToolsByName(['extra_tool'])
        rig.tokens(98305)
        await rig.session.prompt('turn after workspace handoff and tool swap')
        const summary = await rig.summary()
        summary.finish(10, 2, 'HANDOFF-SUMMARY')
        await rig.ready()
        rig.tokens(116000)
        await rig.session.prompt('turn crossing threshold')
        await rig.applied()
        rig.tokens(30000)
        await rig.session.prompt('first turn after compaction')
        await rig.session.prompt('second turn after compaction')
        const next0 = rig.ordinary[3]
        const next1 = rig.ordinary[4]
        assert.ok(next0 && next1)
        assert.deepEqual(next0.context.messages[0], initialSystem)
        assert.deepEqual(next1.context.messages[0], initialSystem)
        const next0Updates = next0.context.messages
          .slice(1)
          .filter(message => message.role === 'system')
        assert.equal(next0Updates.length, 1)
        const [delta] = next0Updates
        assert.ok(delta && delta.role === 'system')
        assert.ok(JSON.stringify(delta).includes('/tmp/handoff-worktree'))
        assert.deepEqual(
          delta.toolsAdded?.map(tool => tool.name),
          ['extra_tool']
        )
        assert.deepEqual(
          delta.toolsRemoved?.map(tool => tool.name),
          ['probe_tool']
        )
        assert.deepEqual(
          next1.context.messages.slice(0, next0.context.messages.length),
          next0.context.messages
        )
      } finally {
        await rig.close()
      }

      let handoffNoMidTools = false
      const noMidTools = await open({
        tool: true,
        extraTool: true,
        compat: {
          supportsMidConvoSystemMessages: true,
          supportsMidConvoToolChanges: false,
        },
        before: api => {
          api.on('before_agent_start', event => {
            if (handoffNoMidTools) event.systemPromptOptions.cwd = '/tmp/handoff-worktree'
          })
        },
      })
      try {
        noMidTools.session.setActiveToolsByName(['probe_tool'])
        noMidTools.tokens(50000)
        await noMidTools.session.prompt('initial turn no mid tools')
        handoffNoMidTools = true
        noMidTools.session.setActiveToolsByName(['extra_tool'])
        noMidTools.tokens(98305)
        await noMidTools.session.prompt('handoff turn with tool swap')
        const summary = await noMidTools.summary()
        summary.finish(10, 2, 'NO-MID-TOOLS-SUMMARY')
        await noMidTools.ready()
        noMidTools.tokens(116000)
        await noMidTools.session.prompt('cross threshold no mid tools')
        await noMidTools.applied()
        noMidTools.tokens(30000)
        await noMidTools.session.prompt('after compaction no mid tools')
        const next0 = noMidTools.ordinary[3]
        assert.ok(next0)
        const head = next0.context.messages[0]
        assert.ok(head && head.role === 'system')
        assert.deepEqual(
          head.toolsAdded?.map(tool => tool.name),
          ['extra_tool']
        )
      } finally {
        await noMidTools.close()
      }

      let handoffUnsupported = false
      const unsupported = await open({
        tool: true,
        before: api => {
          api.on('before_agent_start', event => {
            if (handoffUnsupported) event.systemPromptOptions.cwd = '/tmp/handoff-worktree'
          })
        },
      })
      try {
        unsupported.tokens(50000)
        await unsupported.session.prompt('initial turn unsupported model')
        handoffUnsupported = true
        unsupported.tokens(98305)
        await unsupported.session.prompt('handoff turn unsupported model')
        const summary = await unsupported.summary()
        summary.finish(10, 2, 'UNSUPPORTED-SUMMARY')
        await unsupported.ready()
        unsupported.tokens(116000)
        await unsupported.session.prompt('cross threshold unsupported')
        await unsupported.applied()
        unsupported.tokens(30000)
        await unsupported.session.prompt('after compaction unsupported')
        const next0 = unsupported.ordinary[3]
        assert.ok(next0)
        assert.equal(next0.context.messages[0]?.role, 'system')
        assert.ok(JSON.stringify(next0.context.messages[0]).includes('/tmp/handoff-worktree'))
        assert.equal(
          next0.context.messages.slice(1).filter(message => message.role === 'system').length,
          0
        )
      } finally {
        await unsupported.close()
      }
    }
  )

  await claim(
    'ready summaries wait below threshold without breaking cache and cap pre-prep kept tokens to bound post-compaction rewrites',
    async () => {
      const rig = await open({ keepRecentTokens: 20000 })
      try {
        for (let index = 0; index < 14; index++) {
          rig.manager.appendMessage({
            role: 'user',
            content: `HISTORY-USER-${index} ${'H'.repeat(3200)}`,
            timestamp: 100 + index * 2,
          })
          rig.manager.appendMessage(
            usage(
              rig.assistantMessage(
                [{ type: 'text', text: `HISTORY-ASST-${index} ${'J'.repeat(3200)}` }],
                'stop'
              ),
              50000
            )
          )
        }
        rig.session.refreshContext()
        await rig.start()
        const summary = await rig.summary()
        summary.finish(10, 2, 'CAPPED-TAIL-SUMMARY')
        await rig.ready()
        assert.equal(rig.compactions().length, 0)
        rig.tokens(105000)
        await rig.session.prompt('still below threshold')
        assert.equal(rig.compactions().length, 0)
        assert.ok(textOf(rig.ordinary[1]?.context).includes('HISTORY-USER-0'))
        rig.tokens(116000)
        await rig.session.prompt('now crosses threshold')
        const compacted = await rig.applied()
        const branch = rig.manager.getBranch()
        const keptIdx = branch.findIndex(entry => entry.id === compacted.firstKeptEntryId)
        assert.ok(keptIdx > 0)
        const keptChars = branch
          .slice(keptIdx)
          .filter(entry => entry.type === 'message')
          .reduce((sum, entry) => sum + JSON.stringify(entry.message).length, 0)
        assert.ok(keptChars < 55000, `expected bounded kept tail, got ${keptChars} chars`)
      } finally {
        await rig.close()
      }
    }
  )

  await claim(
    'mid-boundary lazy hydration never proposes an unvalidated compaction draft outside emitBoundary',
    async () => {
      let releaseBefore: (() => void) | undefined
      let beforeEntered = false
      const rig = await open({
        before: api => {
          api.on('agent_before_settle', async event => {
            if (beforeEntered) return undefined
            beforeEntered = true
            await new Promise<void>(resolve => {
              releaseBefore = resolve
            })
            return {
              entries: [
                ...event.entries,
                {
                  type: 'custom_message',
                  customType: 'probe-boundary',
                  content: 'X'.repeat(5000),
                  display: false,
                },
              ],
            }
          })
        },
      })
      try {
        rig.tokens(114688)
        const prompt = rig.session.prompt('cross advance window during unwrapped boundary')
        const summary = await rig.summary()
        summary.finish(10, 2, 'MID-BOUNDARY-SUMMARY')
        await rig.ready()
        assert.ok(releaseBefore !== undefined)
        releaseBefore()
        await prompt
        const applied = await rig.applied()
        assert.ok(applied.summary.includes('MID-BOUNDARY-SUMMARY'))
        assert.equal(
          rig.announcements.some(item => item.entryId === applied.id),
          true,
          'applied compaction must be announced through session_compact'
        )
        const ended = rig.observations().filter(event => event.kind === 'background-ended')
        assert.equal(
          ended.some(event => event.outcome.kind === 'discarded'),
          false,
          'committed compaction must never be falsely recorded as discarded'
        )
      } finally {
        await rig.close()
      }
    }
  )

  await claim(
    'large-window models cap background compaction at a 300,000-token effective window, catch single-turn jumps above that ceiling before native threshold, and still honor tighter per-model reserveTokens overrides',
    async () => {
      const capped = await open({
        contextWindow: 1_000_000,
        api: 'google-interactions',
        provider: 'google-ai-ultra',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      })
      try {
        capped.tokens(267_232)
        await capped.session.prompt('still at ceiling advance boundary')
        assert.equal(capped.summaries.length, 0)
        capped.tokens(267_233)
        await capped.session.prompt('enter 300k-capped advance window')
        const summary = await capped.summary(0)
        summary.finish(10, 2, 'CAPPED-1M-SUMMARY')
        await capped.ready()
        assert.equal(capped.compactions().length, 0)
        capped.tokens(284_000)
        await capped.session.prompt('cross 300k-capped threshold well below 1M')
        const applied = await capped.applied()
        assert.ok(applied.summary.includes('CAPPED-1M-SUMMARY'))
        assert.deepEqual(capped.reasons, [])
      } finally {
        await capped.close()
      }

      const jumped = await open({
        contextWindow: 1_000_000,
        api: 'google-interactions',
        provider: 'google-ai-ultra',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      })
      try {
        jumped.tokens(295_000)
        await jumped.session.prompt('single turn jumps past capped threshold but below native')
        const summary = await jumped.summary(0)
        summary.finish(10, 2, 'JUMPED-1M-SUMMARY')
        const applied = await jumped.applied()
        assert.ok(applied.summary.includes('JUMPED-1M-SUMMARY'))
        assert.deepEqual(jumped.reasons, [])
      } finally {
        await jumped.close()
      }

      const tighter = await open({
        contextWindow: 1_000_000,
        modelBudgets: { reserveTokens: 750_000, keepRecentTokens: 64 },
      })
      try {
        tighter.tokens(233_617)
        await tighter.session.prompt('enter user-tightened 250k advance window')
        const summary = await tighter.summary(0)
        summary.finish(10, 2, 'TIGHTER-OVERRIDE-SUMMARY')
        await tighter.ready()
        assert.equal(tighter.compactions().length, 0)
        tighter.tokens(250_001)
        await tighter.session.prompt('cross user-tightened 250k threshold')
        const applied = await tighter.applied()
        assert.ok(applied.summary.includes('TIGHTER-OVERRIDE-SUMMARY'))
      } finally {
        await tighter.close()
      }
    }
  )

  await claim(
    'persisted sessions append tool-aware compaction-archive pointers and deduplicate echoed blocks across iterative compactions',
    async () => {
      const withBash = await open({
        persistedSession: true,
        activeTools: ['read', 'bash', 'edit', 'write'],
      })
      try {
        const sessionFile = withBash.manager.getSessionFile()
        assert.ok(sessionFile)
        await withBash.start()
        const firstReq = await withBash.summary(0)
        assert.ok(textOf(firstReq.context).includes('hard cap 1,600 tokens'))
        firstReq.finish(
          10,
          2,
          `FIRST-BODY\n\n<compaction-archive>\nDUPLICATE-ECHO\n</compaction-archive>`
        )
        await withBash.ready()
        withBash.tokens(116000)
        await withBash.session.prompt('cross threshold with persisted bash session')
        const first = await withBash.applied()
        assert.equal(first.summary.match(/<compaction-archive>/g)?.length, 1)
        assert.ok(!first.summary.includes('DUPLICATE-ECHO'))
        assert.ok(first.summary.includes(sessionFile))
        assert.ok(first.summary.includes('rg -n --max-columns 250'))

        withBash.manager.appendMessage({
          role: 'user',
          content: `SECOND-TURN-PREFIX ${'S'.repeat(800)}`,
          timestamp: Date.now(),
        })
        withBash.manager.appendMessage({ role: 'user', content: recent, timestamp: Date.now() })
        withBash.session.refreshContext()
        const manual = withBash.session.compact()
        const secondReq = await withBash.summary(1)
        assert.ok(!textOf(secondReq.context).includes('DUPLICATE-ECHO'))
        assert.ok(!textOf(secondReq.context).includes(sessionFile))
        assert.ok(textOf(secondReq.context).includes('MUST NOT grow monotonically'))
        secondReq.finish(
          10,
          2,
          `SECOND-BODY\n\n<compaction-archive>\nECHO-AGAIN\n</compaction-archive>`
        )
        const split = await waitFor(
          'persisted manual split or completion',
          () => withBash.summaries[2] ?? (withBash.compactions().length >= 2 ? null : undefined),
          { intervalMs: 5 }
        )
        split?.finish(10, 2, 'SECOND-SPLIT')
        await manual
        const second = withBash.compactions().at(-1)
        assert.ok(second)
        assert.equal(second.summary.match(/<compaction-archive>/g)?.length, 1)
        assert.ok(!second.summary.includes('ECHO-AGAIN'))
        assert.ok(second.summary.includes(sessionFile))
      } finally {
        await withBash.close()
      }

      const readOnly = await open({
        persistedSession: true,
        activeTools: ['read', 'grep'],
      })
      try {
        const sessionFile = readOnly.manager.getSessionFile()
        assert.ok(sessionFile)
        await readOnly.start()
        const req = await readOnly.summary(0)
        req.finish(10, 2, 'READONLY-SUMMARY')
        await readOnly.ready()
        readOnly.tokens(116000)
        await readOnly.session.prompt('cross threshold read-only')
        const applied = await readOnly.applied()
        assert.equal(applied.summary.match(/<compaction-archive>/g)?.length, 1)
        assert.ok(applied.summary.includes(sessionFile))
        assert.ok(applied.summary.includes('Use `grep` on this file'))
        assert.ok(!applied.summary.includes('python3'))
      } finally {
        await readOnly.close()
      }

      const noSearchTools = await open({
        persistedSession: true,
        activeTools: ['read'],
      })
      try {
        await noSearchTools.start()
        const req = await noSearchTools.summary(0)
        req.finish(10, 2, 'NO-SEARCH-SUMMARY')
        await noSearchTools.ready()
        noSearchTools.tokens(116000)
        await noSearchTools.session.prompt('cross threshold without bash or grep')
        const applied = await noSearchTools.applied()
        assert.ok(!applied.summary.includes('<compaction-archive>'))
      } finally {
        await noSearchTools.close()
      }
    }
  )

  await claim(
    'synchronous compaction still intercepts when another session_before_compact handler returns empty object, and post-compaction split-turn strips prior file trailers',
    async () => {
      const emptyHandler = await open({
        tokens: 100,
        extensions: [
          api => {
            api.on('session_before_compact', () => ({}))
          },
        ],
      })
      try {
        await emptyHandler.start()
        const op = emptyHandler.session.compact('KEEP-FOCUS')
        const req = await emptyHandler.summary(0)
        assert.ok(textOf(req.context).includes('hard cap 1,600 tokens'))
        assert.ok(!textOf(req.context).includes('PRESERVE all existing information'))
        assert.ok(textOf(req.context).includes('KEEP-FOCUS'))
        req.finish(10, 2, 'BOUNDED-AFTER-EMPTY-HANDLER')
        await op
        assert.ok(emptyHandler.compactions()[0]?.summary.includes('BOUNDED-AFTER-EMPTY-HANDLER'))
      } finally {
        await emptyHandler.close()
      }

      const splitAfter = await open({
        files: true,
        tokens: 100,
        keepRecentTokens: 64,
        persistedSession: true,
        activeTools: ['read', 'bash'],
      })
      try {
        const sessionFile = splitAfter.manager.getSessionFile()
        assert.ok(sessionFile)
        splitAfter.manager.appendMessage({
          role: 'user',
          content: 'SINGLE-POST-COMPACT-SPLIT '.repeat(40),
          timestamp: Date.now(),
        })
        splitAfter.session.refreshContext()
        const firstOp = splitAfter.session.compact()
        const firstReq = await splitAfter.summary(0)
        firstReq.finish(10, 2, 'FIRST-COMPACTION-BODY')
        await firstOp
        const first = splitAfter.compactions()[0]
        assert.ok(first)
        assert.ok(first.summary.includes('<read-files>\ntracked.ts\n</read-files>'))
        assert.equal(first.summary.match(/<compaction-archive>/g)?.length, 1)

        splitAfter.manager.appendMessage({
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'split-after-tool',
              name: 'read',
              arguments: { path: 'src/new-split.ts' },
            },
          ],
          api: 'openai-completions',
          provider: 'test',
          model: 'test',
          usage: {
            input: 10,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 12,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'toolUse',
          timestamp: Date.now(),
        })
        splitAfter.manager.appendMessage({
          role: 'toolResult',
          toolCallId: 'split-after-tool',
          toolName: 'read',
          content: [{ type: 'text', text: 'new split content' }],
          isError: false,
          timestamp: Date.now(),
        })
        splitAfter.manager.appendMessage({
          role: 'assistant',
          content: [{ type: 'text', text: 'SPLIT-AFTER-RECENT '.repeat(60) }],
          api: 'openai-completions',
          provider: 'test',
          model: 'test',
          usage: {
            input: 20,
            output: 4,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 24,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          timestamp: Date.now(),
        })
        splitAfter.session.refreshContext()
        const manual = splitAfter.session.compact()
        const turnPrefixReq = await splitAfter.summary(1)
        assert.ok(textOf(turnPrefixReq.context).includes('Original Request'))
        turnPrefixReq.finish(10, 2, 'POST-COMPACT-TURN-PREFIX')
        await manual
        assert.equal(splitAfter.summaries.length, 2)
        const second = splitAfter.compactions().at(-1)
        assert.ok(second)
        assert.ok(second.summary.includes('FIRST-COMPACTION-BODY'))
        assert.ok(second.summary.includes('POST-COMPACT-TURN-PREFIX'))
        assert.ok(!second.summary.includes('tracked.ts'))
        assert.ok(second.summary.includes('<read-files>\nsrc/new-split.ts\n</read-files>'))
        assert.equal(second.summary.match(/<read-files>/g)?.length, 1)
        assert.equal(second.summary.match(/<compaction-archive>/g)?.length, 1)
        assert.ok(second.summary.includes(sessionFile))
      } finally {
        await splitAfter.close()
      }
    }
  )

  console.log(JSON.stringify({ checks: passed.length, claims: passed }))
} finally {
  rmSync(fixture, { recursive: true, force: true })
}
