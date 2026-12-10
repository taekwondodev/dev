import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { COMPACTION_OBSERVATION, CompactionObservation } from '../../src/compaction/observation.ts'
import type * as Pi from '@earendil-works/pi-coding-agent'
import { openWorkFixture } from '../work/work-check-support.ts'
import { loadInstalledPi, makeOfflineModel, openHostRuntime } from './workspace-check-support.ts'
import { holdsFor, waitFor } from '../wait.ts'

const { pi, packageInfo, importFromPi } = await loadInstalledPi()
const fixture = await openWorkFixture('compaction-pty')
const sessionDir = join(fixture.root, 'sessions')
mkdirSync(sessionDir)
process.env.PI_CODING_AGENT_DIR = fixture.agentDir
writeFileSync(
  join(fixture.agentDir, 'settings.json'),
  JSON.stringify({
    compaction: { reserveTokens: 16384, keepRecentTokens: 64 },
    cacheWarming: 'off',
    quietStartup: true,
    doubleEscapeAction: 'none',
    radiusIntroShown: true,
  })
)
const held: { readonly signal?: AbortSignal; finish(): void }[] = []
let ordinaryRequests = 0
let holdOrdinary = false
let escapes = 0
const offline = await makeOfflineModel({
  pi,
  importFromPi,
  fixture: fixture.root,
  id: 'compaction-pty',
  stream: parts => (_model, context, options) => {
    const stream = parts.eventStreams.createAssistantMessageEventStream()
    if (JSON.stringify(context).includes('You are a context summarization assistant.')) {
      held.push({
        signal: options?.signal,
        finish() {
          const message = parts.assistantMessage([{ type: 'text', text: 'LATE-SUMMARY' }], 'stop')
          stream.push({
            type: 'done',
            reason: 'stop',
            message: {
              ...message,
              usage: { ...message.usage, input: 3, output: 1, totalTokens: 4 },
            },
          })
          stream.end()
        },
      })
    } else {
      ordinaryRequests += 1
      if (holdOrdinary)
        options?.signal?.addEventListener(
          'abort',
          () => {
            stream.push({
              type: 'error',
              reason: 'aborted',
              error: parts.assistantMessage([], 'aborted'),
            })
            stream.end()
          },
          { once: true }
        )
      else {
        const message = parts.assistantMessage(
          [{ type: 'text', text: 'Ordinary review response' }],
          'stop'
        )
        stream.push({
          type: 'done',
          reason: 'stop',
          message: { ...message, usage: { ...message.usage, input: 98305, totalTokens: 98305 } },
        })
        stream.end()
      }
    }
    return stream
  },
})
offline.model.contextWindow = 131072
const seed = (manager: Pi.SessionManager) => {
  manager.appendMessage({
    role: 'user',
    content: 'Older review findings. '.repeat(100),
    timestamp: 1,
  })
  const message = offline.assistantMessage([{ type: 'text', text: 'old response' }], 'stop')
  manager.appendMessage({ ...message, usage: { ...message.usage, input: 1, totalTokens: 1 } })
}
const manager = pi.SessionManager.create(fixture.repository, sessionDir)
seed(manager)
const sessionFile = manager.getSessionFile()
assert.ok(sessionFile)
const attachment = await fixture.lifecycle.attach({
  cwd: fixture.repository,
  conversation: { sessionId: manager.getSessionId(), sessionFile, dataHome: fixture.dataHome },
})
const opened = await openHostRuntime({
  mode: 'tui',
  coordination: { installationPath: fixture.root, namespacePath: join(fixture.root, 'authority') },
  pi,
  packageRoot: packageInfo.root,
  lifecycle: fixture.lifecycle.effect,
  attachment: attachment.effect,
  dataHome: fixture.dataHome,
  sessionDir,
  agentDir: fixture.agentDir,
  manager,
  cwd: fixture.repository,
  repositoryRoot: () => Effect.succeed(fixture.repository),
  offline,
  extensions: dev => [
    ...dev,
    {
      name: 'probe:escape-observer',
      factory: api => {
        api.on('session_start', (_event, context) => {
          context.ui.onTerminalInput(data => {
            if (data === '\u001b') escapes += 1
          })
        })
      },
    },
  ],
})
const { runtime } = opened
const recent = 'RECENT review findings remain verbatim. '.repeat(20)
const mode = new pi.InteractiveMode(runtime, { initialMessage: recent, startupDiagnostics: [] })
let runFailure: unknown
void mode.run().catch((cause: unknown) => {
  runFailure = cause
})
const summary = (index: number) =>
  waitFor('held preparation', () => held[index], { intervalMs: 10 })
const compacted = (sessions: Pi.SessionManager) =>
  sessions.getEntries().some(entry => entry.type === 'compaction')
const noCompaction = (sessions: Pi.SessionManager) => assert.equal(compacted(sessions), false)
const noLateCompaction = (what: string, ...sessions: Pi.SessionManager[]) =>
  holdsFor(`${what} applies no compaction`, 80, () => !sessions.some(compacted))
const readyResults = (sessions: Pi.SessionManager) =>
  sessions
    .getEntries()
    .filter(
      entry =>
        entry.type === 'custom' &&
        entry.customType === COMPACTION_OBSERVATION &&
        Schema.decodeUnknownSync(CompactionObservation)(entry.data).kind === 'background-ready'
    ).length
let closed = false
try {
  const cancelRequests = (startIndex: number) => {
    const batch = held.slice(startIndex)
    assert.ok(batch.length >= 1 && batch.length <= 2)
    for (const item of batch) {
      assert.equal(item.signal, batch[0]?.signal)
      assert.equal(item.signal?.aborted, true)
      item.finish()
    }
    return held.length
  }
  const idle = await summary(0)
  await runtime.session.waitForIdle()
  assert.equal(runtime.session.isIdle, true)
  process.stdout.write('\nDEV_COMPACTION_IDLE_ESCAPE\n')
  await waitFor('real idle Escape', () => (escapes >= 1 ? true : undefined), { intervalMs: 10 })
  assert.equal(idle.signal?.aborted, true)
  const idleRequests = cancelRequests(0)
  await noLateCompaction('the escaped idle summary', manager)
  assert.equal(held.length, idleRequests)
  assert.equal(ordinaryRequests, 1)

  const readyStart = held.length
  await runtime.session.prompt(recent)
  const ready = await summary(readyStart)
  holdOrdinary = true
  const active = runtime.session.prompt('Continue while the summary is ready.')
  await waitFor('active streamed response', () => (ordinaryRequests === 3 ? true : undefined), {
    intervalMs: 10,
  })
  const readyBefore = readyResults(manager)
  const isReady = () => (readyResults(manager) > readyBefore ? true : undefined)
  ready.finish()
  const split = await waitFor(
    'the summary to be ready or to request its split turn',
    () => held[readyStart + 1] ?? (isReady() ? null : undefined),
    { intervalMs: 10 }
  )
  if (split !== null) {
    assert.equal(
      split.signal,
      ready.signal,
      'the second request belongs to the same split-turn preparation'
    )
    split.finish()
    await waitFor('the split summary to be ready', isReady, { intervalMs: 10 })
  }
  const readyRequests = held.length
  noCompaction(manager)
  process.stdout.write('\nDEV_COMPACTION_READY_ESCAPE\n')
  await waitFor('real streaming Escape', () => (escapes >= 2 ? true : undefined), {
    intervalMs: 10,
  })
  await active
  await runtime.session.waitForIdle()
  await noLateCompaction('the escaped ready summary', manager)
  assert.equal(held.length, readyRequests)
  assert.equal(ordinaryRequests, 3)

  holdOrdinary = false
  const reloadIndex = held.length
  await runtime.session.prompt(recent)
  await summary(reloadIndex)
  await runtime.session.reload()
  const reloadRequests = cancelRequests(reloadIndex)
  await noLateCompaction('the summary cancelled by reload', manager)
  assert.equal(held.length, reloadRequests)

  const replacementIndex = held.length
  await runtime.session.prompt(recent)
  await summary(replacementIndex)
  await runtime.newSession()
  const replacementRequests = cancelRequests(replacementIndex)
  await noLateCompaction(
    'the summary cancelled by a new session',
    manager,
    runtime.session.sessionManager
  )
  assert.equal(held.length, replacementRequests)

  const shutdownIndex = held.length
  seed(runtime.session.sessionManager)
  runtime.session.refreshContext()
  await runtime.session.prompt(recent)
  await summary(shutdownIndex)
  const finalManager = runtime.session.sessionManager
  mode.stop('transcript')
  await opened.close()
  closed = true
  const shutdownRequests = cancelRequests(shutdownIndex)
  await noLateCompaction('the summary cancelled by shutdown', finalManager)
  assert.equal(held.length, shutdownRequests)
  assert.equal(ordinaryRequests, 6)
  assert.equal(runFailure, undefined)
  const stored = [...manager.getEntries(), ...finalManager.getEntries()]
  const observations = stored.flatMap(entry =>
    entry.type === 'custom' && entry.customType === COMPACTION_OBSERVATION
      ? [Schema.decodeUnknownSync(CompactionObservation)(entry.data)]
      : []
  )
  const starts = observations.filter(event => event.kind === 'background-started')
  const ends = observations.filter(event => event.kind === 'background-ended')
  assert.equal(starts.length, 5)
  assert.equal(ends.length, 5)
  assert.deepEqual(
    ends.map(event => event.outcome),
    [
      { kind: 'discarded', reason: 'escape' },
      { kind: 'discarded', reason: 'escape' },
      { kind: 'discarded', reason: 'reload' },
      { kind: 'discarded', reason: 'abort' },
      { kind: 'discarded', reason: 'shutdown' },
    ]
  )
  assert.equal(observations.filter(event => event.kind === 'attached').length, 2)
  assert.equal(observations.filter(event => event.kind === 'detached').length, 2)
  const usage = stored.filter(entry => entry.type === 'usage')
  assert.equal(usage.length, held.length)
  assert.equal(
    usage.reduce((sum, entry) => sum + entry.usage.totalTokens, 0),
    held.length * 4
  )
  assert.ok(usage.every(entry => starts.some(start => start.id === entry.note)))
  process.stdout.write(
    `\nDEV_COMPACTION_PTY_PASSED ${JSON.stringify({ idleEscape: true, readyStreamingEscape: true, reload: true, replacement: true, shutdown: true, preparations: starts.length, profiledDiscards: ends.length, observedSummaryTokens: held.length * 4, summaryRequests: held.length, ordinaryRequests })}\n`
  )
} finally {
  if (!closed) {
    mode.stop('transcript')
    await opened.close()
  }
  await fixture.close()
}
