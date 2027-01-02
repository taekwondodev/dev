import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { runMaintenance } from '../scripts/maintain.ts'
import { UsageExport } from '../scripts/usage-export.ts'
import { ALL_TIME, parsePeriod, profileUsage, type Report } from '../scripts/usage-profile.ts'
import type { Period } from '../scripts/usage-report.ts'
import { loadInstalledPi, makeClaims } from './workspace/workspace-check-support.ts'

const checkout = join(import.meta.dirname, '..')
const root = mkdtempSync(join(tmpdir(), 'dev-usage-profile-'))
const { claim, passed } = makeClaims()

type Json = Record<string, unknown>
type Line = Json | string

const epochMillis = (instant: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(instant))
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))

const tokens = (
  input: number,
  output: number,
  cacheRead = 0,
  cacheWrite = 0,
  reasoning?: number
) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
  ...(reasoning === undefined ? {} : { reasoning }),
  totalTokens: input + output + cacheRead + cacheWrite,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
})

interface Call {
  readonly id: string
  readonly name: string
  readonly arguments: Json
}

interface AssistantOptions {
  readonly text?: string
  readonly calls?: readonly Call[]
  readonly usage?: unknown
  readonly latency?: number
  readonly model?: string
  readonly thinkingLevel?: string
  readonly stopReason?: string
}

interface ResultOptions {
  readonly text?: string
  readonly blocks?: readonly Json[]
  readonly isError?: boolean
  readonly details?: unknown
  readonly nestedCalls?: unknown
  readonly usage?: unknown
}

const conversation = (start: string) => {
  const base = epochMillis(start)
  const time = (second: number) => base + second * 1000
  const entry = (
    type: string,
    id: string,
    parentId: string | null,
    second: number,
    body: Json
  ) => ({
    type,
    id,
    parentId,
    timestamp: iso(time(second)),
    ...body,
  })
  const message = (id: string, parentId: string | null, second: number, body: Json) =>
    entry('message', id, parentId, second, { message: { timestamp: time(second), ...body } })
  return {
    header: (extra: Json = {}) => ({
      type: 'session',
      version: 3,
      id: 'fixture',
      timestamp: iso(base),
      cwd: '/fixture',
      ...extra,
    }),
    user: (id: string, parentId: string | null, second: number, content = 'go') =>
      message(id, parentId, second, { role: 'user', content }),
    system: (id: string, parentId: string | null, second: number, sections?: Json) =>
      message(id, parentId, second, {
        role: 'system',
        content: '',
        ...(sections === undefined ? {} : { sections }),
      }),
    thinking: (id: string, parentId: string, second: number, thinkingLevel: string) =>
      entry('thinking_level_change', id, parentId, second, { thinkingLevel }),
    assistant: (
      id: string,
      parentId: string | null,
      second: number,
      options: AssistantOptions = {}
    ) =>
      message(id, parentId, second, {
        role: 'assistant',
        content: [
          { type: 'text', text: options.text ?? 'ok' },
          ...(options.calls ?? []).map(call => ({
            type: 'toolCall',
            id: call.id,
            name: call.name,
            arguments: call.arguments,
          })),
        ],
        api: 'fixture',
        provider: 'fixture',
        model: options.model ?? 'alpha',
        ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
        usage: options.usage ?? tokens(10, 1),
        stopReason: options.stopReason ?? 'toolUse',
        timestamp: time(second - (options.latency ?? 1)),
      }),
    result: (
      id: string,
      parentId: string,
      second: number,
      call: Pick<Call, 'id' | 'name'>,
      options: ResultOptions = {}
    ) =>
      message(id, parentId, second, {
        role: 'toolResult',
        toolCallId: call.id,
        toolName: call.name,
        content: options.blocks ?? [{ type: 'text', text: options.text ?? 'ok' }],
        details: options.details ?? {},
        ...(options.nestedCalls === undefined ? {} : { nestedCalls: options.nestedCalls }),
        ...(options.usage === undefined ? {} : { usage: options.usage }),
        isError: options.isError ?? false,
      }),
    compaction: (id: string, parentId: string, second: number, extra: Json = {}) =>
      entry('compaction', id, parentId, second, {
        summary: 'summary',
        firstKeptEntryId: id,
        ...extra,
      }),
    branchSummary: (id: string, parentId: string, second: number, extra: Json = {}) =>
      entry('branch_summary', id, parentId, second, {
        fromId: parentId,
        summary: 'summary',
        ...extra,
      }),
    usage: (
      id: string,
      parentId: string,
      second: number,
      usage: unknown,
      kind = 'cache_warm',
      note?: string
    ) =>
      entry('usage', id, parentId, second, {
        kind,
        provider: 'fixture',
        model: 'alpha',
        usage,
        ...(note === undefined ? {} : { note }),
      }),
    observation: (id: string, parentId: string | null, second: number, data: unknown) =>
      entry('custom', id, parentId, second, { customType: 'dev:compaction-observation', data }),
    contextEdit: (id: string, parentId: string, second: number, targetId: string) =>
      entry('context_edit', id, parentId, second, { targetId, replacement: null }),
    custom: (
      id: string,
      parentId: string,
      second: number,
      customType: string,
      content: string,
      details: Json = {}
    ) =>
      entry('custom_message', id, parentId, second, {
        customType,
        content,
        display: true,
        details,
      }),
  }
}

const writeSession = (home: string, directory: string, name: string, lines: readonly Line[]) => {
  mkdirSync(join(home, directory), { recursive: true })
  writeFileSync(
    join(home, directory, `${name}.jsonl`),
    `${lines.map(line => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')}\n`
  )
}

const call = (id: string, name: string, args: Json = {}): Call => ({ id, name, arguments: args })

const scriptCall = (id: string, source?: string): Call =>
  call(id, 'codemode', source === undefined ? {} : { code: source })

const nestedRead = (status: string, args: Json) => ({
  id: 'nested',
  name: 'read',
  status,
  arguments: args,
})

const nestedResult = (...calls: readonly Json[]) => ({ nestedCalls: { complete: true, calls } })

const textBlock = (text: string) => ({ type: 'text', text })

const truncation = (by: 'lines' | 'bytes' | 'first-line', outputLines: number) => ({
  truncation: {
    content: '',
    truncated: by !== 'first-line',
    truncatedBy: by === 'first-line' ? 'bytes' : by,
    totalLines: 9,
    totalBytes: 99_999,
    outputLines,
    outputBytes: 10,
    lastLinePartial: false,
    firstLineExceedsLimit: by === 'first-line',
    maxLines: 2000,
    maxBytes: 51_200,
  },
})

const pick = (totals: Record<string, unknown>) => ({
  entries: totals.entries,
  unknown: totals.unknown,
  input: totals.input,
  output: totals.output,
  reasoning: totals.reasoning,
  cacheRead: totals.cacheRead,
  cacheWrite: totals.cacheWrite,
})

const rows = (list: readonly { key: string; tokens: { entries: number } }[]) =>
  Object.fromEntries(list.map(row => [row.key, row.tokens.entries]))

const profile = (home: string, periods: readonly [Period, ...Period[]] = [ALL_TIME]) =>
  Effect.runPromise(
    Effect.result(profileUsage({ dataHome: home, selection: { kind: 'report', periods } })).pipe(
      Effect.provide(NodeFileSystem.layer)
    )
  )

const period = (text: string) => Effect.runPromise(parsePeriod(text))

const parseReport = (text: string) => JSON.parse(text) as Report

const report = (home: string, name = 'all') =>
  parseReport(readFileSync(join(home, 'usage', `${name}.json`), 'utf8'))

const decodeUsageExport = Schema.decodeUnknownSync(Schema.fromJsonString(UsageExport))

const toolsHome = join(root, 'tools')
{
  const lead = conversation('2026-09-29T10:00:00Z')
  const read = call('c-read', 'read', { path: '/repo/a.ts' })
  const aborted = call('c-aborted', 'bash', { command: 'sleep 9' })
  const exit = call('c-exit', 'bash', { command: 'npm test' })
  const unknown = call('c-unknown', 'nope', {})
  const invalid = call('c-invalid', 'read', { path: 7 })
  const blocked = call('c-blocked', 'edit', { path: '/repo/a.ts' })
  const devBlocked = call('c-dev-blocked', 'write', { path: '/repo/b.ts' })
  const odd = call('c-odd', 'work', { action: 'list' })
  const scoped = call('c-scoped', 'work', { action: 'inspect' })
  const lost = call('c-lost', 'grep', { pattern: 'x' })
  const retry = call('c-retry', 'bash', { command: 'npm test' })
  const again = call('c-again', 'nope', {})
  const cut = call('c-cut', 'read', { path: '/repo/a.ts' })
  const failing = call('c-failing', 'bash', { command: 'npm test' })
  const passing = call('c-passing', 'bash', { command: 'true' })
  const missing = call('c-missing', 'bash', { command: 'cat x' })
  const firstRetry = call('c-x1', 'bash', { command: 'npm test' })
  const sibling = call('c-x2', 'bash', { command: 'npm run lint' })
  const third = call('c-x3', 'bash', { command: 'npm run build' })
  writeSession(toolsHome, 'sessions', 'tools', [
    lead.header(),
    lead.user('u1', null, 0),
    lead.assistant('a1', 'u1', 10, {
      calls: [read, aborted, exit, unknown, invalid, blocked, devBlocked, odd, scoped, lost],
    }),
    lead.result('r-read', 'a1', 11, read, { text: 'a' }),
    lead.result('r-aborted', 'r-read', 12, aborted, {
      text: 'partial\n\nCommand aborted',
      isError: true,
    }),
    lead.result('r-exit', 'r-aborted', 12, exit, {
      text: 'FAIL one test\n\nCommand exited with code 1',
      isError: true,
    }),
    lead.result('r-unknown', 'r-exit', 12, unknown, { text: 'Tool nope not found', isError: true }),
    lead.result('r-invalid', 'r-unknown', 12, invalid, {
      text: 'Validation failed for tool "read":\n  - path: Expected string',
      isError: true,
    }),
    lead.result('r-blocked', 'r-invalid', 12, blocked, {
      text: 'Tool execution was blocked',
      isError: true,
    }),
    lead.result('r-dev-blocked', 'r-blocked', 12, devBlocked, {
      text: 'This agent has read-only access',
      isError: true,
    }),
    lead.result('r-odd', 'r-dev-blocked', 12, odd, { text: 'Something unexpected', isError: true }),
    lead.result('r-scoped', 'r-odd', 12, scoped, {
      text: 'Found 2 occurrences of the attempt in the store',
      isError: true,
    }),
    lead.result('r-ghost', 'r-scoped', 13, call('c-ghost', 'ls'), { text: 'orphan' }),
    lead.assistant('a2', 'r-ghost', 20, { calls: [retry, again] }),
    lead.result('r-retry', 'a2', 21, retry, { text: 'ok' }),
    lead.result('r-again', 'r-retry', 21, again, { text: 'Tool nope not found', isError: true }),
    lead.assistant('a3', 'r-again', 30, { calls: [cut], stopReason: 'aborted' }),
    lead.assistant('a4', 'a3', 40, { calls: [failing, passing, missing] }),
    lead.result('r-failing', 'a4', 41, failing, {
      text: 'FAIL\n\nCommand exited with code 1',
      isError: true,
    }),
    lead.result('r-passing', 'r-failing', 41, passing, { text: 'ok' }),
    lead.result('r-missing', 'r-passing', 41, missing, {
      text: "ENOENT: no such file or directory, open 'x'\n\nCommand exited with code 2",
      isError: true,
    }),
    lead.assistant('a5', 'r-missing', 50, { calls: [firstRetry, sibling, third] }),
    lead.result('r-x1', 'a5', 51, firstRetry, { text: 'ok' }),
    lead.result('r-x2', 'r-x1', 51, sibling, {
      text: 'Validation failed for tool "read": lint output\n\nCommand exited with code 1',
      isError: true,
    }),
    lead.result('r-x3', 'r-x2', 51, third, { text: 'ok' }),
  ])
}

const usageHome = join(root, 'usage')
{
  const lead = conversation('2026-09-29T10:00:00Z')
  const work = call('t1', 'work', { action: 'list' })
  const shared = [
    lead.user('u1', null, 0),
    lead.assistant('a1', 'u1', 10, {
      calls: [work],
      usage: tokens(100, 20, 0, 400, 5),
      thinkingLevel: 'high',
    }),
    lead.result('res-t1', 'a1', 11, work, { usage: tokens(7, 3) }),
    lead.assistant('a2', 'res-t1', 20, { usage: tokens(50, 10, 400, 0) }),
  ]
  writeSession(usageHome, 'sessions', 'origin', [
    lead.header(),
    ...shared,
    lead.usage('st', 'a2', 21, tokens(0, 0, 1000, 0)),
    lead.compaction('cmp', 'st', 30, { tokensBefore: 5000, usage: tokens(300, 60) }),
    lead.compaction('cmp2', 'cmp', 31),
    lead.branchSummary('bs', 'u1', 40, { usage: tokens(40, 8) }),
    lead.branchSummary('bs2', 'bs', 41),
    lead.assistant('a3', 'bs2', 50, { usage: { input: 'broken' } }),
    lead.assistant('a4', 'u1', 60, { usage: tokens(9, 1), stopReason: 'aborted' }),
  ])
  const fork = conversation('2026-09-29T12:00:00Z')
  writeSession(usageHome, 'sessions', 'fork', [
    fork.header({ id: 'fork', parentSession: '/fixture/origin.jsonl' }),
    ...shared,
    fork.user('u2', 'a2', 10),
    fork.assistant('a5', 'u2', 20, { usage: tokens(20, 2, 100, 0) }),
    '{"type":"message","id":"broken"',
  ])
}

const compactionHome = join(root, 'compaction')
{
  const session = conversation('2026-09-29T10:00:00Z')
  const runId = '11111111-1111-4111-8111-111111111111'
  const preparation = '22222222-2222-4222-8222-222222222222'
  const nativeSpan = '33333333-3333-4333-8333-333333333333'
  const discarded = '44444444-4444-4444-8444-444444444444'
  const event = (kind: string, id: string, extra: Json = {}) => ({
    runId,
    kind,
    ...extra,
    ...(id ? { id } : {}),
  })
  writeSession(compactionHome, 'sessions', 'observed', [
    session.header(),
    session.observation('attached', null, 0, { runId, kind: 'attached' }),
    session.observation('started', 'attached', 0, event('background-started', preparation)),
    session.observation('ready', 'started', 0.11, {
      runId,
      kind: 'background-ready',
      id: preparation,
      preparationMs: 100,
      activeRunOverlapMs: 60,
    }),
    session.compaction('committed', 'ready', 0.14),
    session.observation('ended', 'committed', 0.14, {
      runId,
      kind: 'background-ended',
      id: preparation,
      outcome: { kind: 'applied', entryId: 'committed', placement: 'idle' },
      elapsedMs: 140,
      activeRunOverlapMs: 60,
    }),
    session.usage(
      'background-usage',
      'ended',
      0.16,
      tokens(10, 2),
      'background_compaction',
      preparation
    ),
    session.observation(
      'discard-start',
      'background-usage',
      0.2,
      event('background-started', discarded)
    ),
    session.observation(
      'discard-end',
      'discard-start',
      0.24,
      event('background-ended', discarded, {
        outcome: { kind: 'discarded', reason: 'abort' },
        elapsedMs: 40,
        activeRunOverlapMs: 10,
      })
    ),
    session.usage(
      'late-discard-usage',
      'discard-end',
      0.27,
      tokens(3, 1),
      'background_compaction',
      discarded
    ),
    session.observation('native-start', 'late-discard-usage', 1, {
      runId,
      kind: 'native-started',
      id: nativeSpan,
      reason: 'overflow',
    }),
    session.observation('native-end', 'native-start', 1.2, {
      runId,
      kind: 'native-ended',
      id: nativeSpan,
      outcome: 'completed',
      elapsedMs: 200,
    }),
    session.observation('bad', 'native-end', 2, {
      runId,
      kind: 'background-ended',
      id: preparation,
      outcome: { kind: 'applied', entryId: 'committed', placement: 'idle' },
      elapsedMs: -1,
      activeRunOverlapMs: 0,
      leak: 'PRIVATE-RAW-ERROR',
    }),
  ])
  const idle = conversation('2026-09-29T10:00:00Z')
  writeSession(compactionHome, 'child-sessions', 'idle', [
    idle.header(),
    idle.observation('attached', null, 0, { runId, kind: 'attached' }),
  ])
  writeSession(compactionHome, 'child-sessions', 'fork', [
    idle.header({ id: 'fork', parentSession: '/fixture/source.jsonl' }),
    idle.observation('copied-attached', null, -1, { runId, kind: 'attached' }),
    idle.observation(
      'copied-start',
      'copied-attached',
      -0.9,
      event('background-started', preparation)
    ),
  ])
}

const periodsHome = join(root, 'periods')
{
  const lead = conversation('2026-09-29T23:59:00Z')
  const delegate = call('d1', 'work', { action: 'delegate' })
  const children = [
    { id: 'child-1', kind: 'agent', sessionFile: '/data/child-sessions/child-1.jsonl' },
    { id: 'child-2', kind: 'agent', sessionFile: '/data/child-sessions/child-2.jsonl' },
  ]
  writeSession(periodsHome, 'sessions', 'lead', [
    lead.header(),
    lead.user(
      'u1',
      null,
      0,
      '<skill name="dev-cycle" location="/skills/dev-cycle/SKILL.md">\nbody\n</skill>'
    ),
    lead.assistant('a1', 'u1', 30, {
      calls: [delegate],
      thinkingLevel: 'ultra',
      usage: tokens(10, 1),
    }),
    lead.result('res-d1', 'a1', 40, delegate, {
      details: {
        kind: 'run',
        run: {
          id: 'child-1',
          taskId: 'review',
          kind: 'agent',
          status: 'running',
        },
      },
    }),
    lead.custom('oc', 'res-d1', 60, 'dev/work-result', 'Outcomes', {
      attempts: ['child-1', 'child-2'],
      children,
    }),
    lead.assistant('a2', 'oc', 60, { model: 'beta', usage: tokens(20, 2) }),
    lead.user('u2', 'a2', 60 + 12 * 3600, 'continue'),
    lead.assistant('a3', 'u2', 60 + 12 * 3600 + 10, {
      model: 'beta',
      thinkingLevel: 'low',
      usage: tokens(30, 3),
    }),
    lead.assistant('a4', 'a3', 60 + 24 * 3600, { model: 'beta', usage: tokens(40, 4) }),
  ])
  const firstChild = conversation('2026-09-30T06:00:00Z')
  writeSession(periodsHome, 'child-sessions', 'child-1', [
    firstChild.header(),
    firstChild.user(
      'u1',
      null,
      0,
      '<skill name="review" location="/skills/review/SKILL.md">\nbody\n</skill>'
    ),
    firstChild.assistant('a1', 'u1', 10, {
      model: 'gamma',
      thinkingLevel: 'medium',
      usage: tokens(5, 1),
    }),
  ])
  const secondChild = conversation('2026-09-30T07:00:00Z')
  writeSession(periodsHome, 'child-sessions', 'child-2', [
    secondChild.header(),
    secondChild.user('u1', null, 0),
    secondChild.thinking('t1', 'u1', 5, 'minimal'),
    secondChild.assistant('a1', 't1', 10, { model: 'gamma', usage: tokens(6, 1) }),
  ])
  const orphan = conversation('2026-10-02T09:00:00Z')
  writeSession(periodsHome, 'child-sessions', 'orphan', [
    orphan.header(),
    orphan.user('u1', null, 0),
    orphan.assistant('a1', 'u1', 10, {
      model: 'gamma',
      thinkingLevel: 'medium',
      usage: tokens(7, 1),
    }),
  ])
}

const SENTINELS = {
  prompt: 'SENTINEL-PROMPT-7f3a',
  content: 'SENTINEL-CONTENT-91c2',
  path: 'SENTINEL-PATH-5d0e',
  command: 'SENTINEL-COMMAND-2b8f',
  error: 'SENTINEL-ERROR-c41d',
  skill: 'sentinel-skill-e6a9',
  model: 'sentinel-model-0b57',
  tool: 'sentinel_tool_a1f4',
}
const entryHome = join(root, 'entry')
{
  const lead = conversation('2026-09-29T10:00:00Z')
  const path = `/repo/${SENTINELS.path}/a.ts`
  const cm1 = scriptCall('cm1', `return await tools.read({ path: "${path}" })`)
  const cm2 = scriptCall(
    'cm2',
    `return await tools.bash({ command: "npm test ${SENTINELS.command}" })`
  )
  const custom = call('e4', SENTINELS.tool, { value: SENTINELS.command })
  writeSession(entryHome, 'sessions', 'lead', [
    lead.header(),
    lead.user(
      'u1',
      null,
      0,
      `<skill name="${SENTINELS.skill}" location="/skills/x/SKILL.md">\n${SENTINELS.prompt}\n</skill>`
    ),
    lead.assistant('a1', 'u1', 10, {
      calls: [cm1],
      latency: 2,
      model: SENTINELS.model,
      usage: tokens(100, 10, 0, 300),
    }),
    lead.result('res-cm1', 'a1', 11, cm1, {
      text: `one ${SENTINELS.content}`,
      details: { fullOutputPath: `/tmp/${SENTINELS.path}.txt` },
      ...nestedResult(
        {
          id: 'cm1/1',
          name: 'read',
          status: 'ok',
          durationMs: 12,
          arguments: { path, offset: 1, limit: 2 },
        },
        {
          id: 'cm1/2',
          name: 'work',
          status: 'ok',
          durationMs: 30,
          arguments: { action: 'delegate', access: 'write' },
        },
        {
          id: 'cm1/3',
          name: 'workspace',
          status: 'ok',
          durationMs: 5,
          arguments: { action: 'status' },
        }
      ),
    }),
    lead.assistant('a2', 'res-cm1', 20, {
      calls: [cm2, custom],
      latency: 4,
      model: SENTINELS.model,
      usage: tokens(100, 10, 400, 0),
    }),
    lead.result('res-cm2', 'a2', 21, cm2, {
      text: `${SENTINELS.content}`,
      ...nestedResult(
        {
          id: 'cm2/1',
          name: 'bash',
          status: 'error',
          durationMs: 40,
          error: `${SENTINELS.error}\n\nCommand exited with code 1`,
          arguments: { command: `npm test ${SENTINELS.command}` },
        },
        {
          id: 'cm2/2',
          name: 'read_url',
          status: 'ok',
          durationMs: 25,
          arguments: { url: 'https://example.com', render: 'browser' },
        },
        {
          id: 'cm2/3',
          name: SENTINELS.tool,
          status: 'ok',
          durationMs: 8,
          arguments: { value: SENTINELS.command },
        }
      ),
    }),
    lead.result('res-e4', 'res-cm2', 21, custom, { text: SENTINELS.content }),
  ])
  const child = conversation('2026-09-30T10:00:00Z')
  writeSession(entryHome, 'child-sessions', 'child', [
    child.header(),
    child.user('u1', null, 0, SENTINELS.prompt),
    child.assistant('a1', 'u1', 5, { model: SENTINELS.model, usage: tokens(50, 5, 50, 0) }),
  ])
}

const edgesHome = join(root, 'edges')
{
  const lead = conversation('2026-09-29T10:00:00Z')
  writeSession(edgesHome, 'sessions', 'edges', [
    lead.header(),
    lead.user('u1', null, 0),
    lead.assistant('a1', 'u1', 10, { usage: tokens(10, 2) }),
    lead.assistant('a2', 'a1', 20, {
      usage: { input: -50, output: 1, cacheRead: 20, cacheWrite: 0 },
    }),
    lead.result('k1', 'k2', 60, call('none-1', 'codemode')),
    lead.result('k2', 'k1', 61, call('none-2', 'ls')),
  ])
}

const DEV_TEXTS = [
  ['src/workspace/host/admission.ts', ['`The call did not run: ', '`'], 'edit', 'blocked'],
  ['src/workspace/host/admission.ts', ['`', ' did not run: ', '`'], 'write', 'blocked'],
  [
    'src/workspace/host/admission.ts',
    ['`', ' did not run. Dev has not verified what this tool can do to project files.`'],
    'extension_tool',
    'blocked',
  ],
  ['src/work/child-workspace.ts', ["'This agent has read-only access'"], 'bash', 'blocked'],
  [
    'src/workspace/host/admission.ts',
    [
      "'The question about the paused task in this checkout was dismissed, so the operation was not executed and nothing changed. The next write asks again.'",
    ],
    'write',
    'blocked',
  ],
  [
    'src/workspace/host/admission.ts',
    ["'Dev must switch checkouts first; the command did not run.'"],
    'bash',
    'blocked',
  ],
  ['src/workspace/shell.ts', ["'the shell did not start'"], 'bash', 'execution'],
  [
    'src/workspace/shell.ts',
    ["'The shell exited before dev could identify it'"],
    'bash',
    'execution',
  ],
  ['src/workspace/shell.ts', ["'dev could not identify the new shell'"], 'bash', 'execution'],
  [
    'src/work/controller.ts',
    ['`Dev must switch checkouts first: ', '. No work started. '],
    'work',
    'blocked',
  ],
  [
    'src/workspace/admission/authorize.ts',
    [
      "`The working directory is outside this conversation's checkout: ",
      '. Nothing ran. If this call named the directory, name one inside the checkout; a shell command can change directory itself. Otherwise ask the user to quit and reopen this conversation.`',
    ],
    'work',
    'blocked',
  ],
  ['src/work/controller.ts', ['`', ' is required`'], 'work', 'invocation'],
  ['src/work/controller.ts', ["'prompt is required'"], 'work', 'invocation'],
  [
    'src/workspace/shell.ts',
    ["'The checkout changed before start. The command did not run.'"],
    'bash',
    'blocked',
  ],
  [
    'src/workspace/shell.ts',
    ["'The shell is stopping. The command did not run.'"],
    'bash',
    'blocked',
  ],
  ['src/workspace/shell.ts', ["'this conversation is stopping its commands'"], 'bash', 'blocked'],
] as const

const DEV_ANCHORS = [
  ['src/work/protocol.ts', ["const OUTCOME_MESSAGE = 'dev/work-result'"]],
  ['src/work/model-text.ts', ['`', String.raw`\n`, '`']],
  ['src/work/pi-child/git-inspect.ts', [String.raw`\n\n[git output truncated at `, ' bytes]']],
  ['src/work/pi-child/git-inspect.ts', ['`The patch is larger than ', ' KB. ']],
] as const

const escapeRegExp = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
const templateOf = (fragments: readonly string[]) =>
  new RegExp(fragments.map(escapeRegExp).join(String.raw`\$\{[^}]*\}`))

const devHome = join(root, 'dev-texts')
{
  const lead = conversation('2026-09-29T10:00:00Z')
  const cm = scriptCall('cm-dev', 'return 1')
  writeSession(devHome, 'sessions', 'dev', [
    lead.header(),
    lead.user('u1', null, 0),
    lead.assistant('a1', 'u1', 10, { calls: [cm] }),
    lead.result('res-cm', 'a1', 11, cm, {
      ...nestedResult(
        ...DEV_TEXTS.map(([, fragments, tool], index) => ({
          id: `cm-dev/${index + 1}`,
          name: tool,
          status: 'error',
          error: fragments.join('value').slice(1, -1),
          arguments: {},
        }))
      ),
    }),
  ])
}

const digestTree = (directory: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => {
        const path = join(entry.parentPath, entry.name)
        return [path, createHash('sha256').update(readFileSync(path)).digest('hex')] as const
      })
      .toSorted(([a], [b]) => (a ?? '').localeCompare(b ?? ''))
  )

const maintainSubprocess = (...args: string[]) =>
  spawnSync(process.execPath, ['scripts/maintain.ts', 'profile', ...args], {
    cwd: checkout,
    encoding: 'utf8',
  })

const maintenance = async (
  ...args: string[]
): Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }> => {
  let stdout = ''
  let stderr = ''
  const origStdout = process.stdout.write.bind(process.stdout)
  const origStderr = process.stderr.write.bind(process.stderr)
  const capture = (target: 'stdout' | 'stderr'): typeof process.stdout.write =>
    ((
      chunk: string | Uint8Array,
      encoding?: BufferEncoding | ((error?: Error | null) => void),
      callback?: (error?: Error | null) => void
    ): boolean => {
      const text =
        typeof chunk === 'string'
          ? chunk
          : Buffer.from(chunk).toString(typeof encoding === 'string' ? encoding : 'utf8')
      if (target === 'stdout') stdout += text
      else stderr += text
      if (typeof encoding === 'function') encoding()
      else callback?.()
      return true
    }) as typeof process.stdout.write
  const previousCode = process.exitCode
  process.exitCode = 0
  process.stdout.write = capture('stdout')
  process.stderr.write = capture('stderr')
  try {
    await Effect.runPromise(runMaintenance(args))
    const status = typeof process.exitCode === 'number' ? process.exitCode : 0
    return { status, stdout, stderr }
  } finally {
    process.stdout.write = origStdout
    process.stderr.write = origStderr
    process.exitCode = previousCode
  }
}
const maintain = (...args: string[]) => maintenance('profile', ...args)

const repositoryState = () => ({
  status: execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: checkout,
    encoding: 'utf8',
  }),
  performance: digestTree(join(checkout, 'docs', 'performance')),
})

try {
  await claim(
    'codemode scripts and nested operations are first-class in reports and exports, classifying nested errors, omitted arguments, dev tools, durations and metadata coverage without leaking private args or errors',
    async () => {
      const home = join(root, 'nested')
      const lead = conversation('2026-09-29T23:59:50Z')
      const codeCall = { id: 'code', name: 'codemode', arguments: {} }
      const nestedCalls = {
        complete: false,
        calls: [
          {
            id: 'a',
            name: 'read',
            status: 'ok',
            durationMs: 10,
            arguments: { path: 'PRIVATE-ARGS' },
          },
          {
            id: 'b',
            name: 'read',
            status: 'error',
            durationMs: 20,
            error: 'ENOENT: no such file PRIVATE-ERROR',
            argumentsBytes: 9000,
          },
          {
            id: 'b2',
            name: 'work',
            status: 'error',
            durationMs: 5,
            error: 'prompt is required',
            arguments: { action: 'delegate' },
          },
          {
            id: 'b3',
            name: 'workspace',
            status: 'ok',
            durationMs: 3,
            arguments: { action: 'isolate' },
          },
          {
            id: 'b4',
            name: 'read_url',
            status: 'ok',
            durationMs: 40,
            arguments: { continuation: 'tok-1' },
          },
          { id: 'c', name: 'bash', status: 'unfinished' },
          { id: 'd', name: 'read', status: 'invalid' },
        ],
      }
      const entries = [
        lead.header(),
        lead.user('u', null, 0),
        lead.assistant('a', 'u', 1, { calls: [codeCall] }),
        lead.result('r', 'a', 11, codeCall, { nestedCalls }),
        lead.result('missing', 'r', 12, codeCall),
        lead.result('malformed', 'missing', 13, codeCall, { nestedCalls: null }),
        lead.result('empty', 'malformed', 14, codeCall, {
          nestedCalls: { calls: [], complete: true },
        }),
      ]
      writeSession(home, 'sessions', 'nested', entries)
      writeSession(home, 'child-sessions', 'copied', [
        lead.header({ parentSession: '/source.jsonl', timestamp: '2026-10-01T00:00:00Z' }),
        ...entries.slice(1),
      ])
      const original = digestTree(join(home, 'sessions'))
      assert.equal((await profile(home))._tag, 'Success')
      const withNested = report(home)
      const [summary] = withNested.periods
      assert.deepEqual(summary.scripts.nestedCoverage, {
        results: 4,
        recorded: 2,
        missing: 1,
        malformed: 1,
        incomplete: 1,
        malformedCalls: 1,
        argumentsOmitted: 1,
      })
      assert.equal(summary.scripts.meanOpsPerRecordedScript, 3)
      assert.equal(summary.operations.total, 6)
      assert.equal(summary.operations.nested, 6)
      assert.equal(summary.operations.direct, 0)
      assert.equal(summary.operations.ok, 3)
      assert.equal(summary.operations.error, 2)
      assert.equal(summary.operations.unfinished, 1)
      assert.deepEqual(summary.operations.errorOutcomes, {
        invocation: 2,
        execution: 0,
        blocked: 0,
        cancelled: 0,
        unclassified: 0,
      })
      assert.deepEqual(summary.operations.devTools, {
        work: [{ key: 'delegate', count: 1, errors: 1 }],
        workAccess: [{ key: 'read-only', count: 1 }],
        workspace: [{ key: 'isolate', count: 1, errors: 0 }],
        readUrl: [{ key: 'continuation', count: 1, errors: 0 }],
      })
      const readRow = summary.operations.byTool.find(row => row.tool === 'read')
      assert.deepEqual(readRow?.durations, {
        samples: 2,
        medianMs: 10,
        p90Ms: 20,
        maxMs: 20,
      })
      assert.deepEqual(summary.drilldowns.operationErrors.invocation.refs, [
        'sessions/nested.jsonl#r',
        'sessions/nested.jsonl#r',
      ])
      assert.deepEqual(summary.drilldowns.unfinishedOperations.refs, ['sessions/nested.jsonl#r'])
      assert.doesNotMatch(JSON.stringify(withNested), /PRIVATE-ARGS|PRIVATE-ERROR/)
      assert.deepEqual(digestTree(join(home, 'sessions')), original)
      const before = await period('..2026-09-30')
      await profile(home, [before])
      assert.equal(report(home, before.label).periods[0].scripts.nestedCoverage.results, 0)
      const exportDir = join(root, 'nested-export')
      assert.equal((await maintain('--data-home', home, '--export', exportDir)).status, 0)
      assert.deepEqual(readdirSync(exportDir).toSorted(), ['usage-baseline.json', 'usage.svg'])
      const exported = decodeUsageExport(
        readFileSync(join(exportDir, 'usage-baseline.json'), 'utf8')
      )
      assert.equal(exported.scripts.meanOpsPerRecordedScript, 3)
      assert.equal(exported.operations.total, 6)
      assert.equal(exported.operations.errorOutcomes.invocation, 2)
    }
  )
  await claim(
    'internal read requests count by requested range against earlier requests for the same path on their own branch, whatever the read returned or the period of the earlier one and also when it is copied fork history; undecodable and empty requests, another branch and a direct read are not earlier requests, and no path is reported',
    async () => {
      const home = join(root, 'nested-reads')
      const lead = conversation('2026-09-29T23:59:50Z')
      const direct = call('direct', 'read', { path: 'PRIVATE-R.ts' })
      writeSession(home, 'sessions', 'reads', [
        lead.header(),
        lead.user('u', null, 0),
        lead.assistant('a0', 'u', 1, { calls: [direct] }),
        lead.result('r0', 'a0', 2, direct),
        lead.assistant('a1', 'r0', 3, { calls: [call('c1', 'codemode')] }),
        lead.result(
          'r1',
          'a1',
          5,
          call('c1', 'codemode'),
          nestedResult(
            nestedRead('ok', { path: 'PRIVATE-P.ts', offset: 1, limit: 100 }),
            nestedRead('ok', { path: 'PRIVATE-P.ts', offset: 50, limit: 11 }),
            nestedRead('ok', { path: 'PRIVATE-Q.ts' }),
            nestedRead('ok', { path: 'PRIVATE-E.ts', offset: 5, limit: 0 }),
            nestedRead('ok', { path: 'PRIVATE-E.ts', offset: 1e20, limit: 0 }),
            nestedRead('error', { path: 'PRIVATE-P.ts', offset: 1, limit: 100 }),
            nestedRead('ok', { offset: 1 }),
            nestedRead('ok', { path: 'PRIVATE-P.ts', offset: 1.5 })
          )
        ),
        lead.assistant('a2', 'r1', 19, { calls: [call('c2', 'codemode')] }),
        lead.result(
          'r2',
          'a2',
          20,
          call('c2', 'codemode'),
          nestedResult(
            nestedRead('ok', { path: 'PRIVATE-Q.ts', offset: 500, limit: 10 }),
            nestedRead('ok', { path: 'PRIVATE-P.ts', offset: 101, limit: 100 }),
            nestedRead('ok', { path: 'PRIVATE-E.ts', offset: 1, limit: 10 }),
            nestedRead('ok', { path: 'PRIVATE-E.ts', offset: 1e20, limit: 5 }),
            nestedRead('ok', { path: 'PRIVATE-P.ts', offset: 60, limit: 0 })
          )
        ),
        lead.assistant('a3', 'r1', 29, { calls: [call('c3', 'codemode')] }),
        lead.result(
          'r3',
          'a3',
          30,
          call('c3', 'codemode'),
          nestedResult(
            nestedRead('ok', { path: 'PRIVATE-P.ts', offset: 150, limit: 11 }),
            nestedRead('ok', { path: 'PRIVATE-R.ts' })
          )
        ),
      ])
      const fork = conversation('2026-09-29T23:59:50Z')
      writeSession(home, 'child-sessions', 'fork', [
        fork.header({ parentSession: '/source.jsonl', timestamp: '2026-09-30T00:00:35Z' }),
        fork.user('u', null, 0),
        fork.assistant('a1', 'u', 1, { calls: [call('c1', 'codemode')] }),
        fork.result(
          'r1',
          'a1',
          2,
          call('c1', 'codemode'),
          nestedResult(nestedRead('ok', { path: 'PRIVATE-F.ts', offset: 1, limit: 10 }))
        ),
        fork.assistant('a2', 'r1', 50, { calls: [call('c2', 'codemode')] }),
        fork.result(
          'r2',
          'a2',
          51,
          call('c2', 'codemode'),
          nestedResult(nestedRead('ok', { path: 'PRIVATE-F.ts', offset: 5, limit: 2 }))
        ),
      ])
      const printed = await maintain('--data-home', home)
      assert.equal(printed.status, 0, printed.stderr)
      assert.match(
        printed.stdout,
        /internal read requests: 14 with a recorded path and range, 4 overlapping an earlier request for the same path on their branch, 2 without usable arguments/
      )
      const whole = report(home)
      assert.deepEqual(whole.periods[0].operations.reads, { requests: 14, repeated: 4, unknown: 2 })
      assert.doesNotMatch(JSON.stringify(whole.periods[0].operations), /PRIVATE-/)
      const later = await period('2026-09-30..')
      await profile(home, [later])
      assert.deepEqual(report(home, later.label).periods[0].operations.reads, {
        requests: 8,
        repeated: 2,
        unknown: 0,
      })
    }
  )
  await claim(
    "a codemode result counts as cut when Pi recorded its saved full output, for leads and children in the result's period; warning text without that record, another tool's saved output and copied fork history do not count",
    async () => {
      const home = join(root, 'nested-cut')
      const warning =
        'Warning: truncated output (original token count: 900)\nTotal output lines: 40\n\nshown…800 tokens truncated…shown\n\n[Full output: /tmp/pi-codemode-fixture.txt (read with offset/limit)]'
      const saved = { fullOutputPath: '/tmp/pi-codemode-fixture.txt' }
      const lead = conversation('2026-09-29T23:59:50Z')
      const code = (id: string) => call(id, 'codemode')
      const entries = [
        lead.header(),
        lead.user('u', null, 0),
        lead.assistant('a1', 'u', 1, { calls: [code('c1'), code('c2'), call('c3', 'bash')] }),
        lead.result('r1', 'a1', 2, code('c1'), { text: warning, details: saved }),
        lead.result('r2', 'r1', 3, code('c2'), { text: `Script completed\n${warning}` }),
        lead.result('r3', 'r2', 4, call('c3', 'bash'), { text: warning, details: saved }),
        lead.assistant('a2', 'r3', 19, { calls: [code('c4')] }),
        lead.result('r4', 'a2', 20, code('c4'), { text: warning, details: saved }),
      ]
      writeSession(home, 'sessions', 'lead', entries)
      const child = conversation('2026-09-30T00:00:10Z')
      writeSession(home, 'child-sessions', 'child', [
        child.header(),
        child.user('u', null, 0),
        child.assistant('a1', 'u', 1, { calls: [code('k1'), code('k2')] }),
        child.result('r1', 'a1', 2, code('k1'), { text: warning, details: saved }),
        child.result('r2', 'r1', 3, code('k2'), { details: {} }),
      ])
      writeSession(home, 'child-sessions', 'copied', [
        lead.header({ parentSession: '/source.jsonl', timestamp: '2026-10-01T00:00:00Z' }),
        ...entries.slice(1),
      ])
      const printed = await maintain('--data-home', home)
      assert.equal(printed.status, 0, printed.stderr)
      assert.match(printed.stdout, /cut 3 \(60\.0%\): 2\/3 lead, 1\/2 child/)
      const [whole] = report(home).periods
      assert.deepEqual(whole.scripts.byScope, {
        lead: { results: 3, cut: 2, declaredLimit: 0 },
        child: { results: 2, cut: 1, declaredLimit: 0 },
      })
      assert.equal(whole.scripts.output.cut, 3)
      assert.equal(whole.scripts.output.cutShare, 0.6)
      assert.deepEqual(whole.drilldowns.cutScripts.refs, [
        'sessions/lead.jsonl#r1',
        'sessions/lead.jsonl#r4',
        'child-sessions/child.jsonl#r1',
      ])
      const before = await period('..2026-09-30')
      await profile(home, [before])
      assert.deepEqual(report(home, before.label).periods[0].scripts.byScope, {
        lead: { results: 2, cut: 1, declaredLimit: 0 },
        child: { results: 0, cut: 0, declaredLimit: 0 },
      })
    }
  )
  await claim(
    'a codemode result counts as declaring its own limit only when the installed Pi parser accepts its script options line with a max_output_tokens, for leads and children, and the report lists each declared value; a later or sibling call that reuses the ID and copied fork history do not count',
    async () => {
      const { importFromPi } = await loadInstalledPi()
      const { parseCodemodeSource } = await importFromPi<{
        parseCodemodeSource: (source: string) => { options: { maxOutputTokens?: number } }
      }>('../pi-codemode/dist/source.js')
      const pi = (source: string) => {
        try {
          return parseCodemodeSource(source).options.maxOutputTokens
        } catch {
          return undefined
        }
      }
      const home = join(root, 'declared-limit')
      const body = '\nreturn 1'
      const scripts = [
        `// @options: {"max_output_tokens": 2000}${body}`,
        `// @options: {"max_output_tokens": 0, "timeout_ms": 1}${body}`,
        `  // @options:{"timeout_ms":5,"max_output_tokens":10000}\r${body}`,
        `\u00a0// @options: {"max_output_tokens": 3000}${body}`,
        `\t// @options: {"max_output_tokens": 4000} ${body}`,
        `// @options: {"max_output_tokens": 5000, "budget": 1}${body}`,
        `// @options: {"max_output_tokens": 6000, "timeout_ms": 0}${body}`,
        `// @options: {"max_output_tokens": 7000, "timeout_ms": 2147483648}${body}`,
        `// @options: {"max_output_tokens": 8000}`,
        `// @options: {"max_output_tokens": 8500}\n  \n`,
        `// @options: {"max_output_tokens": 9000}${body}\n// @options: {"timeout_ms": 5}`,
        `// @options: {"max_output_tokens": 1.5}${body}`,
        `// @options: {"max_output_tokens": -1}${body}`,
        `// @options: {"max_output_tokens": 9007199254740992}${body}`,
        `// @options: {"max_output_tokens": null}${body}`,
        `// @options: {"max_output_tokens": "lots"}${body}`,
        `// @options: [1]${body}`,
        `// @options:${body}`,
        `// @options: {"timeout_ms": 5}${body}`,
        `return 1\n// @options: {"max_output_tokens": 9500}`,
        body,
        '',
      ]
      assert.deepEqual(
        scripts.map(source => pi(source)).filter(limit => limit !== undefined),
        [2000, 0, 10_000, 3000, 4000]
      )
      const lead = conversation('2026-09-29T23:59:50Z')
      const calls = [
        ...scripts.map((source, index) => scriptCall(`c${index}`, source)),
        scriptCall('c-none'),
      ]
      const entries = [
        lead.header(),
        lead.user('u', null, 0),
        lead.assistant('a1', 'u', 1, { calls }),
        ...calls.map((issued, index) =>
          lead.result(`r${index}`, index === 0 ? 'a1' : `r${index - 1}`, 2 + index, issued, {})
        ),
      ]
      writeSession(home, 'sessions', 'lead', entries)
      const child = conversation('2026-09-30T00:00:10Z')
      const childCall = scriptCall('k1', `// @options: {"max_output_tokens": 10000}${body}`)
      writeSession(home, 'child-sessions', 'child', [
        child.header(),
        child.user('u', null, 0),
        child.assistant('a1', 'u', 1, { calls: [childCall] }),
        child.result('r1', 'a1', 2, childCall, {}),
      ])
      writeSession(home, 'child-sessions', 'copied', [
        lead.header({ parentSession: '/source.jsonl', timestamp: '2026-10-01T00:00:00Z' }),
        ...entries.slice(1),
      ])
      const printed = await maintain('--data-home', home)
      assert.equal(printed.status, 0, printed.stderr)
      assert.match(
        printed.stdout,
        /declared max_output_tokens: 5\/23 lead, 1\/1 child \(0 in 1, 2000 in 1, 3000 in 1, 4000 in 1, 10000 in 2\)/
      )
      const [{ scripts: scriptSummary }] = report(home).periods
      assert.deepEqual(scriptSummary.byScope, {
        lead: { results: 23, cut: 0, declaredLimit: 5 },
        child: { results: 1, cut: 0, declaredLimit: 1 },
      })
      assert.deepEqual(scriptSummary.declaredLimits, [
        { limit: 0, results: 1 },
        { limit: 2000, results: 1 },
        { limit: 3000, results: 1 },
        { limit: 4000, results: 1 },
        { limit: 10000, results: 2 },
      ])
      const branched = join(root, 'declared-limit-branches')
      const forked = conversation('2026-09-29T23:59:50Z')
      const declaring = scriptCall('same', `// @options: {"max_output_tokens": 2000}${body}`)
      const plain = scriptCall('same', 'return 1')
      writeSession(branched, 'sessions', 'lead', [
        forked.header(),
        forked.user('u', null, 0),
        forked.assistant('a1', 'u', 1, { calls: [declaring] }),
        forked.result('r1', 'a1', 2, declaring, {}),
        forked.assistant('b1', 'u', 3, { calls: [plain] }),
        forked.result('s1', 'b1', 4, plain, {}),
        forked.assistant('a2', 'r1', 5, { calls: [scriptCall('same')] }),
        forked.result('r2', 'a2', 6, scriptCall('same'), {}),
      ])
      const branchedRun = await maintain('--data-home', branched)
      assert.equal(branchedRun.status, 0, branchedRun.stderr)
      assert.deepEqual(report(branched).periods[0].scripts.byScope.lead, {
        results: 3,
        cut: 0,
        declaredLimit: 1,
      })
    }
  )
  await claim(
    'a failed codemode script is an execution failure and an aborted one a cancellation, also when an image separates the ending from the output; output cut to the limit, or endings that disagree about an abort because a thrown error quotes one, leave the result unclassified; an error shaped exactly like an abort ending cannot be told from an abort; and a codemode error that is not a script failure classifies like any tool error',
    async () => {
      const home = join(root, 'script-failures')
      const lead = conversation('2026-09-29T10:00:00Z')
      const script = (id: string, isError: boolean, ...blocks: readonly Json[]) => ({
        id,
        call: call(`c-${id}`, 'codemode'),
        options: {
          isError,
          blocks: [
            {
              type: 'text',
              text: `Script ${isError ? 'failed' : 'completed'}\nWall time 0.1 seconds\nOutput:\n`,
            },
            ...blocks,
          ],
        },
      })
      const ABORTED = 'Script error:\nScript aborted: Execution aborted\n\nNo tool calls were made.'
      const results = [
        script(
          'thrown',
          true,
          textBlock(
            'Script error:\nReferenceError: URL is not defined\n    at <anonymous> (codemode.js:21:22)\n\nNo tool calls were made.'
          )
        ),
        script(
          'timed-out',
          true,
          textBlock(
            'shown\nScript error:\nScript timed out: Execution timed out after 10 ms\n\nNo tool calls were made.'
          )
        ),
        script('aborted', true, textBlock(`shown\n${ABORTED}`)),
        script(
          'aborted-after-image',
          true,
          textBlock('[image saved to /tmp/shown.png]'),
          { type: 'image', data: '', mimeType: 'image/png' },
          textBlock(ABORTED)
        ),
        script(
          'thrown-ending',
          true,
          textBlock(
            `Script error:\nError: the file holds\n${ABORTED}\n    at <anonymous> (codemode.js:1:1)\n\nNo tool calls were made.`
          )
        ),
        script(
          'cut-keeping-ending',
          true,
          textBlock(
            `Warning: truncated output (original token count: 900)\nTotal output lines: 40\n\nshown…800 tokens truncated…shown\n${ABORTED}\n\n[Full output: /tmp/pi-codemode-fixture.txt (read with offset/limit)]`
          )
        ),
        script(
          'shaped-like-abort',
          true,
          textBlock(
            'Script error:\nScript aborted: thrown by the script\n\nNo tool calls were made.'
          )
        ),
        script('completed', false, textBlock(ABORTED)),
      ]
      writeSession(home, 'sessions', 'scripts', [
        lead.header(),
        lead.user('u', null, 0),
        lead.assistant('a', 'u', 1, { calls: results.map(result => result.call) }),
        ...results.map((result, index) =>
          lead.result(
            `r-${result.id}`,
            index === 0 ? 'a' : `r-${results[index - 1]?.id}`,
            2 + index,
            result.call,
            result.options
          )
        ),
        lead.assistant('a2', 'r-completed', 19, { calls: [call('c-other', 'codemode')] }),
        lead.result('r-other', 'a2', 20, call('c-other', 'codemode'), {
          isError: true,
          text: 'Validation failed for tool "codemode":\n  - code: Expected string',
        }),
      ])
      const outcome = await profile(home)
      assert.equal(outcome._tag, 'Success')
      assert.match(
        String(outcome._tag === 'Success' && outcome.success),
        /does not establish task correctness/
      )
      const [summary] = report(home).periods
      const { scriptOutcomes } = summary.drilldowns
      assert.deepEqual(
        {
          invocation: scriptOutcomes.invocation.refs,
          execution: scriptOutcomes.execution.refs,
          cancelled: scriptOutcomes.cancelled.refs,
          unclassified: scriptOutcomes.unclassified.refs,
        },
        {
          invocation: ['sessions/scripts.jsonl#r-other'],
          execution: ['sessions/scripts.jsonl#r-thrown', 'sessions/scripts.jsonl#r-timed-out'],
          cancelled: [
            'sessions/scripts.jsonl#r-aborted',
            'sessions/scripts.jsonl#r-aborted-after-image',
            'sessions/scripts.jsonl#r-shaped-like-abort',
          ],
          unclassified: [
            'sessions/scripts.jsonl#r-thrown-ending',
            'sessions/scripts.jsonl#r-cut-keeping-ending',
          ],
        }
      )
      assert.equal(summary.scripts.outcomes.returned, 1)
    }
  )
  await claim(
    'legacy direct calls fold into operations with invocation, execution, blocked, cancelled, unclassified and unmatched outcomes kept distinct',
    async () => {
      const outcome = await profile(toolsHome)
      assert.equal(outcome._tag, 'Success')
      const [summary] = report(toolsHome).periods
      assert.equal(summary.sample?.legacyDirectCalls, 19)
      assert.equal(summary.sample?.legacyDirectSessions, 1)
      assert.equal(summary.sample?.scriptCalls, 0)
      assert.equal(summary.operations.total, 19)
      assert.equal(summary.operations.direct, 19)
      assert.equal(summary.operations.nested, 0)
      assert.equal(summary.operations.ok, 5)
      assert.equal(summary.operations.error, 12)
      assert.equal(summary.operations.unmatched, 2)
      assert.deepEqual(summary.operations.errorOutcomes, {
        invocation: 3,
        execution: 4,
        blocked: 2,
        cancelled: 1,
        unclassified: 2,
      })
      const byTool = Object.fromEntries(summary.operations.byTool.map(row => [row.tool, row]))
      assert.equal(byTool.read?.ok, 1)
      assert.equal(byTool.read?.errorOutcomes.invocation, 1)
      assert.equal(byTool.read?.unmatched, 1)
      assert.equal(byTool.bash?.ok, 4)
      assert.equal(byTool.bash?.errorOutcomes.execution, 4)
      assert.equal(byTool.bash?.errorOutcomes.cancelled, 1)
      const { operationErrors, unmatchedResults } = summary.drilldowns
      assert.deepEqual(operationErrors.execution.refs, [
        'sessions/tools.jsonl#r-exit',
        'sessions/tools.jsonl#r-failing',
        'sessions/tools.jsonl#r-missing',
        'sessions/tools.jsonl#r-x2',
      ])
      assert.deepEqual(operationErrors.invocation.refs, [
        'sessions/tools.jsonl#r-unknown',
        'sessions/tools.jsonl#r-invalid',
        'sessions/tools.jsonl#r-again',
      ])
      assert.deepEqual(unmatchedResults.refs, ['sessions/tools.jsonl#r-ghost'])
    }
  )

  await claim(
    'assistant, tool, standalone, compaction and branch-summary usage count once each; reasoning stays inside output; copied fork history is excluded while abandoned branches count; unknown usage is reported apart from zero',
    async () => {
      assert.equal((await profile(usageHome))._tag, 'Success')
      const { sources, periods } = report(usageHome)
      assert.deepEqual(sources, {
        leadFiles: 2,
        childFiles: 0,
        undecodableLines: 1,
        copiedEntries: 4,
      })
      const [{ usage, context, lead }] = periods
      assert.ok(lead !== null)
      assert.deepEqual(pick(usage.bySource.assistant), {
        entries: 4,
        unknown: 1,
        input: 179,
        output: 33,
        reasoning: 5,
        cacheRead: 500,
        cacheWrite: 400,
      })
      assert.deepEqual(pick(usage.bySource.tool), {
        entries: 1,
        unknown: 0,
        input: 7,
        output: 3,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
      })
      assert.deepEqual(pick(usage.bySource.standalone), {
        entries: 1,
        unknown: 0,
        input: 0,
        output: 0,
        reasoning: 0,
        cacheRead: 1000,
        cacheWrite: 0,
      })
      assert.deepEqual(
        [usage.bySource.compaction.entries, usage.bySource.compaction.unknown],
        [1, 1]
      )
      assert.deepEqual(
        [usage.bySource['branch-summary'].entries, usage.bySource['branch-summary'].unknown],
        [1, 1]
      )
      assert.deepEqual(pick(usage.total), {
        entries: 8,
        unknown: 3,
        input: 526,
        output: 104,
        reasoning: 5,
        cacheRead: 1500,
        cacheWrite: 400,
      })
      assert.equal(usage.total.uncached, 926)
      assert.equal(usage.total.cacheReadShare, 1500 / 2426)
      assert.deepEqual(pick(usage.requests.first), {
        entries: 2,
        unknown: 0,
        input: 120,
        output: 22,
        reasoning: 5,
        cacheRead: 100,
        cacheWrite: 400,
      })
      assert.deepEqual([usage.requests.later.entries, usage.requests.later.unknown], [2, 1])
      assert.deepEqual(context.tokensBefore, { recorded: 1, total: 5000, median: 5000 })
      assert.deepEqual(
        [context.compactions, context.synthesis.entries, context.synthesis.unknown],
        [2, 2, 2]
      )
      assert.deepEqual(context.afterCompaction, { requests: 0, withoutCacheRead: 0 })
      assert.deepEqual(context.initialTokens, { median: 120, p90: 500, max: 500 })
      assert.equal(lead.sessions, 2)
      assert.equal(lead.latency.requests, 5)
      assert.deepEqual(lead.timeSplit, { modelMs: 5000, toolMs: 1000, userMs: 0 })
    }
  )

  await claim(
    'private compaction reporting uses monotonic 100 ms preparation, 40 ms ready wait and 60 ms overlap, counts applied and discarded usage as 16 tokens once, keeps diagnostic detail private and reports malformed metadata without its contents',
    async () => {
      assert.equal((await profile(compactionHome))._tag, 'Success')
      const written = readFileSync(join(compactionHome, 'usage', 'all.json'), 'utf8')
      const [summary] = parseReport(written).periods
      assert.deepEqual(summary.compaction.preparationMs, [100])
      assert.deepEqual(summary.compaction.readyWaitMs, [40])
      assert.deepEqual(summary.compaction.overlapMs, [60, 10])
      assert.deepEqual(
        [summary.compaction.starts, summary.compaction.readiness, summary.compaction.appliedIdle],
        [2, 1, 1]
      )
      assert.deepEqual(
        [
          summary.compaction.observedUsage.entries,
          summary.compaction.observedUsage.tokens.input,
          summary.compaction.observedUsage.tokens.output,
        ],
        [2, 13, 3]
      )
      assert.equal(summary.compaction.discards, 1)
      assert.equal(summary.compaction.incomplete, 0)
      assert.equal(summary.compaction.separatelyRecordedApplications, 1)
      assert.equal(summary.compaction.native.overflow.completed, 1)
      assert.deepEqual(summary.compaction.native.overflow.durations, [200])
      assert.equal(summary.compaction.malformed, 1)
      assert.equal(summary.compaction.sessionsWithoutStarts, 1)
      assert.ok(!written.includes('PRIVATE-RAW-ERROR'))
      assert.equal(statSync(join(compactionHome, 'usage', 'all.json')).mode & 0o777, 0o600)
      assert.deepEqual(summary.usage.bySource.standalone.entries, 2)
      const partial = await profile(compactionHome, [
        {
          label: 'partial-span',
          start: epochMillis('2026-09-29T10:00:00.140Z'),
          end: epochMillis('2026-09-29T10:00:00.170Z'),
        },
      ])
      assert.equal(partial._tag, 'Success')
      const [partialSummary] = report(compactionHome, 'partial-span').periods
      assert.deepEqual(
        [partialSummary.compaction.starts, partialSummary.compaction.readiness],
        [0, 0]
      )
      assert.equal(partialSummary.compaction.observedUsage.entries, 1)
      assert.equal(partialSummary.compaction.crossPeriod, 1)
      assert.equal(partialSummary.compaction.appliedIdle, 1)
      assert.deepEqual(partialSummary.compaction.readyWaitMs, [])
      assert.deepEqual(partialSummary.compaction.preparationMs, [])
      assert.equal(partialSummary.compaction.malformed, 0)
      const late = await profile(compactionHome, [
        {
          label: 'late-only',
          start: epochMillis('2026-09-29T10:00:00.270Z'),
          end: epochMillis('2026-09-29T10:00:00.280Z'),
        },
      ])
      assert.equal(late._tag, 'Success')
      const lateSummary = report(compactionHome, 'late-only').periods[0].compaction
      assert.equal(lateSummary.starts, 0)
      assert.equal(lateSummary.discards, 0)
      assert.equal(lateSummary.observedUsage.entries, 1)
      assert.equal(lateSummary.unattributedUsage, 0)
      assert.equal(lateSummary.drilldowns[0].reason, 'abort')
      assert.equal(lateSummary.drilldowns[0].outcomeInPeriod, false)
      assert.deepEqual(lateSummary.elapsedMs, [])
      const directory = join(root, 'compaction-export')
      const exported = await maintain('--data-home', compactionHome, '--export', directory)
      assert.equal(exported.status, 0, exported.stderr)
      const aggregate = readFileSync(join(directory, 'usage-baseline.json'), 'utf8')
      assert.ok(!aggregate.includes('preparationMs'))
      assert.ok(!aggregate.includes('22222222-2222-4222-8222-222222222222'))
    }
  )

  await claim(
    'compaction coverage keeps absent, interrupted, rejected, malformed and failed observations distinct from zero or success',
    async () => {
      const runId = '11111111-1111-4111-8111-111111111111'
      const id = '22222222-2222-4222-8222-222222222222'
      const session = conversation('2026-09-29T10:00:00Z')
      const attached = session.observation('attached', null, 0, { runId, kind: 'attached' })
      const started = session.observation('start', 'attached', 0.01, {
        runId,
        id,
        kind: 'background-started',
      })
      const ready = session.observation('ready', 'start', 0.11, {
        runId,
        id,
        kind: 'background-ready',
        preparationMs: 100,
        activeRunOverlapMs: 60,
      })
      const cases = [
        {
          name: 'unobserved',
          entries: [session.assistant('request', null, 1)],
          expected: {
            coverage: 'unavailable',
            starts: null,
            incomplete: 0,
            unattributedApplications: 0,
          },
        },
        {
          name: 'no-starts',
          entries: [attached],
          expected: { coverage: 'available', starts: 0, incomplete: 0, sessionsWithoutStarts: 1 },
        },
        {
          name: 'interrupted',
          entries: [attached, started],
          expected: {
            coverage: 'available',
            starts: 1,
            incomplete: 1,
            preparationsWithoutUsage: 1,
          },
        },
        {
          name: 'orphan-end',
          entries: [
            attached,
            session.observation('end', 'attached', 0.14, {
              runId,
              id,
              kind: 'background-ended',
              outcome: { kind: 'applied', entryId: 'missing', placement: 'boundary' },
              elapsedMs: 140,
              activeRunOverlapMs: 60,
            }),
          ],
          expected: {
            coverage: 'available',
            starts: 0,
            incomplete: 1,
            unattributedApplications: 1,
          },
        },
        {
          name: 'offered-not-committed',
          entries: [
            attached,
            started,
            ready,
            session.observation('end', 'ready', 0.14, {
              runId,
              id,
              kind: 'background-ended',
              outcome: { kind: 'applied', entryId: 'missing', placement: 'boundary' },
              elapsedMs: 140,
              activeRunOverlapMs: 60,
            }),
          ],
          expected: {
            coverage: 'available',
            starts: 1,
            appliedBoundary: 0,
            incomplete: 1,
            unattributedApplications: 1,
          },
        },
        {
          name: 'missing-ready-but-committed',
          entries: [
            attached,
            started,
            session.compaction('known', 'start', 0.13),
            session.observation('end', 'known', 0.14, {
              runId,
              id,
              kind: 'background-ended',
              outcome: { kind: 'applied', entryId: 'known', placement: 'idle' },
              elapsedMs: 140,
              activeRunOverlapMs: 60,
            }),
            session.usage('usage', 'end', 0.15, tokens(10, 2), 'background_compaction', id),
          ],
          expected: {
            coverage: 'available',
            starts: 1,
            appliedIdle: 1,
            incomplete: 1,
            readyWaitMs: [],
            unattributedApplications: 0,
            unattributedUsage: 0,
          },
        },
        {
          name: 'invalid-overlap',
          entries: [
            attached,
            started,
            session.observation('ready', 'start', 0.11, {
              runId,
              id,
              kind: 'background-ready',
              preparationMs: 100,
              activeRunOverlapMs: 200,
            }),
          ],
          expected: {
            coverage: 'available',
            starts: 1,
            incomplete: 1,
            preparationMs: [],
            overlapMs: [],
          },
        },
        {
          name: 'missing-data',
          entries: [
            attached,
            {
              type: 'custom',
              id: 'broken',
              parentId: 'attached',
              timestamp: '2026-09-29T10:00:00.100Z',
              customType: 'dev:compaction-observation',
            },
          ],
          expected: { coverage: 'available', starts: 0, malformed: 1 },
        },
        {
          name: 'native-interrupted',
          entries: [
            attached,
            session.observation('native', 'attached', 1, {
              runId,
              id,
              kind: 'native-started',
              reason: 'threshold',
            }),
          ],
          expected: { coverage: 'available', starts: 0, incomplete: 1 },
        },
        {
          name: 'started-before-detached-then-attached',
          entries: [
            session.observation('early-start', null, 0.1, {
              runId,
              id,
              kind: 'background-started',
            }),
            session.observation('detached-first', 'early-start', 0.11, {
              runId,
              kind: 'detached',
            }),
            session.observation('attached-late', 'detached-first', 0.12, {
              runId,
              kind: 'attached',
            }),
            session.observation('late-end', 'attached-late', 0.13, {
              runId,
              id,
              kind: 'background-ended',
              outcome: { kind: 'discarded', reason: 'abort' },
              elapsedMs: 30,
              activeRunOverlapMs: 10,
            }),
          ],
          expected: {
            coverage: 'partial',
            starts: 1,
            discards: 1,
            incomplete: 1,
            elapsedMs: [],
            overlapMs: [],
          },
        },
      ]
      for (const test of cases) {
        const home = join(root, test.name)
        writeSession(home, 'sessions', 'case', [session.header(), ...test.entries])
        assert.equal((await profile(home))._tag, 'Success', test.name)
        const actual = report(home).periods[0].compaction
        assert.deepEqual(
          Object.fromEntries(Object.entries(actual).filter(([key]) => key in test.expected)),
          test.expected,
          test.name
        )
      }
      for (const [reason, outcome] of [
        ['manual', 'aborted'],
        ['threshold', 'failed'],
      ] as const) {
        const home = join(root, `native-${reason}`)
        writeSession(home, 'sessions', 'native', [
          session.header(),
          attached,
          session.observation('start', 'attached', 0.01, {
            runId,
            id,
            kind: 'native-started',
            reason,
          }),
          session.observation('end', 'start', 0.03, {
            runId,
            id,
            kind: 'native-ended',
            outcome,
            elapsedMs: 20,
          }),
        ])
        assert.equal((await profile(home))._tag, 'Success')
        const native = report(home).periods[0].compaction.native[reason]
        assert.equal(native[outcome], 1)
        assert.equal(native.completed, 0)
        assert.deepEqual(native.durations, [20])
      }
    }
  )

  await claim(
    'late usage after detachment keeps its historical instrumentation without hiding later uninstrumented activity',
    async () => {
      const session = conversation('2026-09-29T10:00:00Z')
      const runId = '11111111-1111-4111-8111-111111111111'
      const id = '22222222-2222-4222-8222-222222222222'
      for (const unknownActivity of [false, true]) {
        const home = join(root, unknownActivity ? 'late-with-gap' : 'late-detached')
        writeSession(home, 'sessions', 'late', [
          session.header(),
          session.observation('attached', null, 0, { runId, kind: 'attached' }),
          session.observation('start', 'attached', 0.001, {
            runId,
            id,
            kind: 'background-started',
          }),
          session.observation('end', 'start', 0.002, {
            runId,
            id,
            kind: 'background-ended',
            outcome: { kind: 'discarded', reason: 'shutdown' },
            elapsedMs: 1,
            activeRunOverlapMs: 0,
          }),
          session.observation('detached', 'end', 0.003, { runId, kind: 'detached' }),
          session.usage('late-usage', 'detached', 0.004, tokens(3, 1), 'background_compaction', id),
          ...(unknownActivity ? [session.assistant('unobserved', 'late-usage', 0.005)] : []),
        ])
        const result = await profile(home, [
          {
            label: 'late',
            start: epochMillis('2026-09-29T10:00:00.004Z'),
            end: epochMillis('2026-09-29T10:00:00.006Z'),
          },
        ])
        assert.equal(result._tag, 'Success')
        const actual = report(home, 'late').periods[0].compaction
        assert.equal(actual.coverage, unknownActivity ? 'partial' : 'available')
        assert.equal(actual.starts, 0)
        assert.equal(actual.discards, 0)
        assert.equal(actual.observedUsage.entries, 1)
        assert.equal(actual.unattributedUsage, 0)
        assert.equal(actual.crossPeriod, 1)
        assert.deepEqual(actual.elapsedMs, [])
        assert.equal(actual.drilldowns[0].reason, 'shutdown')
        if (result._tag === 'Success') assert.ok(result.success.includes(id))
      }
    }
  )

  await claim(
    'adding only diagnostic metadata leaves exported aggregates and charts byte-identical, including lead waiting and tool timing',
    async () => {
      const session = conversation('2026-09-29T10:00:00Z')
      const runId = '11111111-1111-4111-8111-111111111111'
      const id = '22222222-2222-4222-8222-222222222222'
      const outputs: string[][] = []
      for (const observed of [false, true]) {
        const home = join(root, observed ? 'export-with-diagnostics' : 'export-without-diagnostics')
        writeSession(home, 'sessions', 'session', [
          session.header(),
          session.user('user', null, 0),
          ...(observed
            ? [session.observation('attached', 'user', 0.5, { runId, kind: 'attached' })]
            : []),
          session.assistant('request', observed ? 'attached' : 'user', 1, {
            calls: [{ id: 'read', name: 'read', arguments: { path: 'file.ts' } }],
          }),
          ...(observed
            ? [
                session.observation('start', 'request', 1.5, {
                  runId,
                  id,
                  kind: 'background-started',
                }),
              ]
            : []),
          session.result('result', observed ? 'start' : 'request', 3, { id: 'read', name: 'read' }),
          ...(observed
            ? [
                session.observation('ready', 'result', 3.5, {
                  runId,
                  id,
                  kind: 'background-ready',
                  preparationMs: 100,
                  activeRunOverlapMs: 60,
                }),
              ]
            : []),
          session.user('next', observed ? 'ready' : 'result', 8),
          session.assistant('answer', 'next', 9),
        ])
        const directory = join(home, 'export')
        const result = await maintain('--data-home', home, '--export', directory)
        assert.equal(result.status, 0, result.stderr)
        outputs.push(
          ['usage-baseline.json', 'usage.svg'].map(file =>
            readFileSync(join(directory, file), 'utf8')
          )
        )
      }
      assert.deepEqual(outputs[0], outputs[1])
    }
  )

  await claim(
    'periods include their start and exclude their end; first and later requests, role, model, effort (including ultra, from response or branch thinking level) and skill groups and missing attribution follow the recorded entries; a child-only selection is measurable; an empty period becomes a stated comparison limitation',
    async () => {
      const selection = await Promise.all(
        ['2026-09-30..2026-10-01', '..2026-09-30', '2026-10-02..', '2026-09-01..2026-09-02'].map(
          period
        )
      )
      const outcome = await profile(periodsHome, selection as [Period, ...Period[]])
      assert.equal(outcome._tag, 'Success')
      const { periods, comparison } = report(
        periodsHome,
        '2026-09-30..2026-10-01+..2026-09-30+2026-10-02..+2026-09-01..2026-09-02'
      )
      const [day, before, childOnly, empty] = periods
      assert.deepEqual(day.sample, {
        leadSessions: 1,
        childSessions: 2,
        legacyDirectSessions: 0,
        requests: 4,
        scriptCalls: 0,
        legacyDirectCalls: 0,
        operations: 0,
        firstDate: '2026-09-30',
        lastDate: '2026-09-30',
      })
      assert.deepEqual([day.usage.requests.first.entries, day.usage.requests.first.input], [2, 11])
      assert.deepEqual([day.usage.requests.later.entries, day.usage.requests.later.input], [2, 50])
      assert.deepEqual(
        Object.fromEntries(
          Object.entries(day.usage.byRole as Record<string, { entries: number }>).map(
            ([role, totals]) => [role, totals.entries]
          )
        ),
        { lead: 2, child: 2, unattributed: 0 }
      )
      assert.deepEqual(rows(day.groups.model), { 'fixture/beta': 2, 'fixture/gamma': 2 })
      assert.deepEqual(
        Object.fromEntries(
          day.usage.byEffort.map((row: { effort: string; tokens: { entries: number } }) => [
            row.effort,
            row.tokens.entries,
          ])
        ),
        { unrecorded: 1, low: 1, medium: 1, minimal: 1 }
      )
      assert.deepEqual(rows(day.groups.skill), { 'dev-cycle': 2, review: 1, none: 1 })
      assert.deepEqual(day.attribution, {
        entries: 4,
        modelUnrecorded: 0,
        effortUnrecorded: 1,
        childSessions: 2,
        unattributedChildSessions: 0,
      })
      assert.ok(day.lead !== null && before.sample !== null && before.lead !== null)
      assert.equal(day.lead.sessions, 1)
      assert.deepEqual(
        [
          before.sample.requests,
          before.sample.legacyDirectCalls,
          before.usage.requests.first.entries,
        ],
        [1, 1, 1]
      )
      assert.equal(before.usage.byEffort[0]?.effort, 'ultra')
      assert.equal(before.lead.children.agentAttempts, 1)
      assert.equal(day.lead.children.agentAttempts, 1)
      assert.deepEqual(childOnly.sample, {
        leadSessions: 0,
        childSessions: 1,
        legacyDirectSessions: 0,
        requests: 1,
        scriptCalls: 0,
        legacyDirectCalls: 0,
        operations: 0,
        firstDate: '2026-10-02',
        lastDate: '2026-10-02',
      })
      assert.equal(childOnly.lead, null)
      assert.equal(childOnly.usage.byRole.unattributed.entries, 1)
      assert.equal(childOnly.attribution.unattributedChildSessions, 1)
      assert.equal(empty.sample, null)
      assert.ok(comparison !== null)
      assert.equal(comparison.baseline, '2026-09-30..2026-10-01')
      assert.ok(comparison.limitations.includes('2026-09-01..2026-09-02 has no measurable entries'))
      assert.ok(
        comparison.limitations.some((limitation: string) =>
          limitation.endsWith(
            'rows have no data in at least one period; their changes are not comparable'
          )
        )
      )
      const ultraExport = join(root, 'ultra-export')
      const exportedBefore = await maintain(
        '--data-home',
        periodsHome,
        '--period',
        '..2026-09-30',
        '--export',
        ultraExport
      )
      assert.equal(exportedBefore.status, 0, exportedBefore.stderr)
      const decodedBefore = decodeUsageExport(
        readFileSync(join(ultraExport, 'usage-baseline.json'), 'utf8')
      )
      assert.equal(decodedBefore.usage.byEffort[0]?.effort, 'ultra')

      for (const tool of ['codemode', 'unmatched']) {
        const home = join(root, `result-period-${tool}`)
        const child = conversation('2026-09-29T23:59:00Z')
        const pending = call('pending', 'codemode', { code: 'return 1' })
        writeSession(home, 'child-sessions', 'child', [
          child.header(),
          child.assistant('a', null, 59, { calls: tool === 'unmatched' ? [] : [pending] }),
          child.result('result', 'a', 60, pending, { text: 'a' }),
          child.result('outside', 'result', 60 + 24 * 3600, call('outside', 'ls')),
        ])
        const selected = await maintain('--data-home', home, '--period', '2026-09-30..2026-10-01')
        assert.equal(selected.status, 0, selected.stderr)
        const [resultOnly] = report(home, '2026-09-30..2026-10-01').periods
        assert.deepEqual(resultOnly.sample, {
          leadSessions: 0,
          childSessions: 1,
          legacyDirectSessions: 0,
          requests: 0,
          scriptCalls: 0,
          legacyDirectCalls: 0,
          operations: 0,
          firstDate: '2026-09-30',
          lastDate: '2026-09-30',
        })
        assert.equal(resultOnly.attribution.unattributedChildSessions, 1)
        assert.equal(resultOnly.usage.total.entries, 0)
        assert.equal(resultOnly.usage.total.unknown, 0)
        assert.equal(resultOnly.scripts.unmatchedResults, tool === 'unmatched' ? 1 : 0)
        assert.deepEqual(
          resultOnly.drilldowns.unmatchedResults.refs,
          tool === 'unmatched' ? ['child-sessions/child.jsonl#result'] : []
        )
      }
    }
  )

  await claim(
    'maintenance commands refuse an unknown option, a stray argument and a flag without its value before the command acts',
    async () => {
      const before = repositoryState()
      for (const [args, reason] of [
        [['update', '--bogus', 'x'], /^Unknown update option "--bogus"/],
        [['update', 'stray'], /^Unknown update option "stray"/],
        [['setup', '--data-home'], /^--data-home requires a value\n$/],
        [['upgrade', 'x'], /^Unknown maintenance command "upgrade"/],
        [['pi-update', 'x'], /^pi:update takes no arguments, got: x\n$/],
      ] as const) {
        const refused = await maintenance(...args)
        assert.equal(refused.status, 1, args.join(' '))
        assert.match(refused.stderr, reason)
        assert.equal(refused.stdout, '', args.join(' '))
      }
      assert.deepEqual(repositoryState(), before)
    }
  )

  await claim(
    'the maintenance entrypoint writes only a stable private report under the data home, keeps it on an empty selection, never touches transcripts or the repository, and exports only allowlisted aggregates and usage.svg without tools.svg',
    async () => {
      const before = repositoryState()
      const sessions = digestTree(join(entryHome, 'sessions'))
      const children = digestTree(join(entryHome, 'child-sessions'))

      const first = maintainSubprocess('--data-home', entryHome)
      assert.equal(first.status, 0, first.stderr)
      assert.match(first.stdout, /Wrote .*\/usage\/all\.json\n$/)
      assert.deepEqual(readdirSync(join(entryHome, 'usage')), ['all.json'])
      assert.equal(statSync(join(entryHome, 'usage', 'all.json')).mode & 0o777, 0o600)
      const written = readFileSync(join(entryHome, 'usage', 'all.json'), 'utf8')
      for (const name of ['prompt', 'content', 'command', 'error', 'path'] as const) {
        assert.ok(!written.includes(SENTINELS[name]), `private report contains the ${name}`)
        assert.ok(!first.stdout.includes(SENTINELS[name]), `terminal report contains the ${name}`)
      }

      chmodSync(join(entryHome, 'usage', 'all.json'), 0o644)
      const rerun = await maintain('--data-home', entryHome)
      assert.equal(rerun.status, 0, rerun.stderr)
      assert.equal(statSync(join(entryHome, 'usage', 'all.json')).mode & 0o777, 0o600)
      assert.equal(readFileSync(join(entryHome, 'usage', 'all.json'), 'utf8'), written)

      chmodSync(join(entryHome, 'usage', 'all.json'), 0o644)
      const empty = await maintain('--data-home', entryHome, '--period', '2020-01-01..2020-01-02')
      assert.equal(empty.status, 1)
      assert.match(empty.stderr, /Nothing measurable .* existing reports were not changed/)
      assert.equal(statSync(join(entryHome, 'usage', 'all.json')).mode & 0o777, 0o644)
      assert.deepEqual(readdirSync(join(entryHome, 'usage')), ['all.json'])
      assert.equal(readFileSync(join(entryHome, 'usage', 'all.json'), 'utf8'), written)

      for (const [refused, reason] of [
        [
          await maintain('--data-home', entryHome, '--period', '2026-09-30..2026-09-29'),
          /Empty period "2026-09-30\.\.2026-09-29"/,
        ],
        [
          await maintain('--data-home', entryHome, '--since', '2026-09-30'),
          /Unknown profile option "--since"/,
        ],
        [
          await maintain(
            '--data-home',
            entryHome,
            '--period',
            '..2026-09-30',
            '--period',
            '2026-09-30..',
            '--export',
            join(root, 'refused')
          ),
          /An export takes exactly one period; nothing was written/,
        ],
      ] as const) {
        assert.equal(refused.status, 1, refused.stdout)
        assert.match(refused.stderr, reason)
      }
      assert.throws(() => readdirSync(join(root, 'refused')), { code: 'ENOENT' })

      const exportDirectory = join(root, 'export')
      const exported = await maintain('--data-home', entryHome, '--export', exportDirectory)
      assert.equal(exported.status, 0, exported.stderr)
      assert.deepEqual(readdirSync(exportDirectory).toSorted(), [
        'usage-baseline.json',
        'usage.svg',
      ])
      const files = Object.fromEntries(
        readdirSync(exportDirectory).map(name => [
          name,
          readFileSync(join(exportDirectory, name), 'utf8'),
        ])
      )
      for (const [file, content] of Object.entries(files))
        for (const [name, sentinel] of Object.entries(SENTINELS))
          assert.ok(
            !content.toLowerCase().includes(sentinel.toLowerCase()),
            `${file} contains the ${name}`
          )
      assert.ok(!(files['usage-baseline.json'] ?? '').includes('sessions/'))
      const aggregate = decodeUsageExport(files['usage-baseline.json'] ?? '')
      assert.equal(aggregate.sample.scriptCalls, 2)
      assert.equal(aggregate.sample.legacyDirectCalls, 1)
      assert.equal(aggregate.sample.legacyDirectSessions, 1)
      assert.equal(aggregate.scripts.output.cut, 1)
      assert.equal(aggregate.scripts.output.cutShare, 0.5)
      assert.equal(aggregate.scripts.meanOpsPerRecordedScript, 3)
      assert.deepEqual(
        aggregate.operations.byTool.map(row => row.tool),
        ['other', 'bash', 'read', 'read_url', 'work', 'workspace']
      )
      assert.deepEqual(aggregate.operations.devTools, {
        work: [{ key: 'delegate', count: 1, errors: 0 }],
        workAccess: [{ key: 'write', count: 1 }],
        workspace: [{ key: 'status', count: 1, errors: 0 }],
        readUrl: [{ key: 'browser', count: 1, errors: 0 }],
      })
      assert.deepEqual(aggregate.usage.byEffort, [
        { effort: 'unrecorded', tokens: aggregate.usage.total },
      ])
      for (const value of [
        '44.4%',
        'Operation success',
        '>85.7%<',
        '14.3% with error',
        '0.00',
        '2.0 s',
        'Ops per script',
        '>3.0<',
        '50.0% output cut',
        '1 lead and 1 child sessions, 2026-09-29 to 2026-09-30',
      ])
        assert.ok(files['usage.svg']?.includes(value), `usage.svg lacks ${value}`)

      for (const [home, args, noError, caption] of [
        [toolsHome, [], '29.4%', '70.6% with error'],
        [periodsHome, ['--period', '2026-10-02..'], 'n/a', 'no completed ops'],
      ] as const) {
        const result = await maintain('--data-home', home, ...args, '--export', exportDirectory)
        assert.equal(result.status, 0, result.stderr)
        const chart = readFileSync(join(exportDirectory, 'usage.svg'), 'utf8')
        assert.match(
          chart,
          new RegExp(
            String.raw`>Operation success</text>\s*<text[^>]*>${escapeRegExp(noError)}</text>`
          )
        )
        assert.ok(chart.includes(`>${caption}<`), `usage.svg lacks caption ${caption}`)
      }
      assert.deepEqual(digestTree(join(entryHome, 'sessions')), sessions)
      assert.deepEqual(digestTree(join(entryHome, 'child-sessions')), children)
      assert.deepEqual(repositoryState(), before)
    }
  )
  await claim(
    'negative usage is treated as unknown, a parent cycle cannot hang branch traversal, and unmatched results stay visible',
    async () => {
      assert.equal((await profile(edgesHome))._tag, 'Success')
      const [summary] = report(edgesHome).periods
      assert.deepEqual(
        [summary.usage.bySource.assistant.entries, summary.usage.bySource.assistant.unknown],
        [1, 1]
      )
      assert.equal(summary.scripts.unmatchedResults, 1)
      assert.equal(summary.drilldowns.unmatchedResults.total, 2)
    }
  )

  const expected = (outcome: string) => DEV_TEXTS.filter(text => text[3] === outcome).length
  await claim(
    "dev's refusal, validation and notice texts still read as the profiler expects in their src/ owners, and each nested error classifies as its outcome",
    async () => {
      for (const [file, fragments] of [...DEV_TEXTS, ...DEV_ANCHORS])
        assert.match(readFileSync(join(checkout, file), 'utf8'), templateOf(fragments), file)
      assert.equal((await profile(devHome))._tag, 'Success')
      const [summary] = report(devHome).periods
      assert.deepEqual(summary.operations.errorOutcomes, {
        invocation: expected('invocation'),
        execution: expected('execution'),
        blocked: expected('blocked'),
        cancelled: 0,
        unclassified: 0,
      })
    }
  )

  const conversationsHome = join(root, 'conversations')
  const LEAD = '2026-10-01T10-00-00-000Z_lead-aaaaaaaaaaaa'
  const CHILD = '2026-10-01T11-00-00-000Z_child-bbbbbbbbbbbb'
  const RESULT = 'RESULT-SENTINEL'
  const IMAGE_DATA = Buffer.alloc(30, 7).toString('base64')
  {
    const lead = conversation('2026-10-01T10:00:00Z')
    const bash = call('bash', 'bash', {
      command: 'TOKEN=sk-abcdefghijklmnop12 npm test\nsecond line',
    })
    const read = call('read', 'read', { path: 'src/missing.ts' })
    const edit = call('edit', 'edit', { path: 'src/never.ts', oldText: 'x', newText: 'y' })
    const grep = call('grep', 'grep', { pattern: 'x', path: 'src' })
    const url = call('url', 'read_url', {
      url: 'https://user:PASSWORD-SENTINEL@example.com/docs/page?sig=QUERY-SENTINEL#frag',
    })
    const image = call('image', 'read', { path: 'assets/logo.png' })
    const matches = call('matches', 'grep', { pattern: 'y', path: 'lib' })
    const found = call('found', 'find', { pattern: '*.ts', path: 'src' })
    const listed = call('listed', 'ls', { path: 'docs' })
    const data = call('data', 'read_url', {
      url: 'data:text/plain,https://admin:DATA-SENTINEL@example.com',
    })
    const gitCut = call('git-cut', 'git_inspect', { operation: 'diff', path: 'src' })
    const code = call('code', 'codemode', { code: 'CODE-SENTINEL' })
    const work = call('work', 'work', {
      action: 'delegate',
      skill: 'code-review',
      prompt: 'PROMPT-SENTINEL',
    })
    writeSession(conversationsHome, 'sessions', LEAD, [
      lead.header({ cwd: '/fixture/lead-project' }),
      lead.user(
        'u',
        null,
        0,
        '<skill name="implement" location="/skills/implement/SKILL.md">\nSKILL-BODY-SENTINEL\n</skill>\n\n#350 please'
      ),
      lead.assistant('a1', 'u', 1, {
        calls: [bash, read, edit, grep, url, image, matches, found, listed, data, gitCut],
      }),
      lead.result('r1', 'a1', 2, bash, { text: RESULT, details: truncation('lines', 1) }),
      lead.result('r2', 'r1', 3, read, { text: RESULT, isError: true }),
      lead.result('rg', 'r2', 3, grep, { text: RESULT, details: { linesTruncated: true } }),
      lead.result('ru', 'rg', 3, url, { text: RESULT }),
      lead.result('ri', 'ru', 3, image, {
        blocks: [
          { type: 'text', text: RESULT },
          { type: 'image', data: IMAGE_DATA, mimeType: 'image/png' },
        ],
      }),
      lead.result('rm', 'ri', 3, matches, { text: RESULT, details: { matchLimitReached: 100 } }),
      lead.result('rf', 'rm', 3, found, { text: RESULT, details: { resultLimitReached: 1000 } }),
      lead.result('rl', 'rf', 3, listed, { text: RESULT, details: { entryLimitReached: 500 } }),
      lead.result('rd', 'rl', 3, data, { text: RESULT, isError: true }),
      lead.result('rgi', 'rd', 3, gitCut, {
        text: `${RESULT}\n\n[git output truncated at 65536 bytes]`,
      }),
      lead.assistant('a2', 'rgi', 4, { calls: [code] }),
      lead.result('r3', 'a2', 5, code, {
        text: RESULT,
        ...nestedResult(
          nestedRead('ok', { path: 'a' }),
          nestedRead('error', { path: 'b' }),
          {
            id: 'nested',
            name: 'bash',
            status: 'ok',
            arguments: { command: 'ls' },
          },
          {
            id: 'nested',
            name: 'token-refresh_session',
            status: 'error',
            arguments: {},
          },
          {
            id: 'nested',
            name: 'token-refresh_session',
            status: 'ok',
            arguments: {},
          }
        ),
      }),
      lead.assistant('a3', 'r3', 6, { calls: [work] }),
      lead.result('r4', 'a3', 7, work, {
        text: RESULT,
        details: { kind: 'run', run: { id: 'run-1', kind: 'agent' } },
      }),
      lead.custom('m', 'r4', 8, 'dev/work-result', RESULT, {
        children: [
          { id: 'run-1', kind: 'agent', sessionFile: `/data/child-sessions/${CHILD}.jsonl` },
        ],
      }),
      lead.compaction('c', 'm', 9, { tokensBefore: 1234 }),
      lead.user('u2', 'c', 3, `${'U'.repeat(200)}USER-SUFFIX-SENTINEL`),
      lead.assistant('a4', 'u2', 10, { text: '', stopReason: 'aborted' }),
      lead.assistant('a5', 'a4', 11, { text: `\u001B[31m${'A'.repeat(250)}`, stopReason: 'stop' }),
    ])
    const child = conversation('2026-10-01T11:00:00Z')
    writeSession(conversationsHome, 'child-sessions', CHILD, [
      child.header({ cwd: '/fixture/child\u001B[2Jproject' }),
      child.user('u', null, 0, 'Review the unit'),
      child.assistant('a', 'u', 1, { text: 'Reviewed', stopReason: 'stop' }),
    ])
  }
  const conversations = (...args: string[]) => maintain('--data-home', conversationsHome, ...args)

  await claim(
    '--conversations lists lead and child conversations newest first with their reference, project, counts and first request, and --timeline prints one line per event without result content',
    async () => {
      const before = digestTree(conversationsHome)
      const listed = await conversations('--conversations')
      assert.equal(listed.status, 0, listed.stderr)
      assert.deepEqual(listed.stdout.split('\n').slice(1), [
        '2026-10-01 11:00Z  delegated  bbbbbbbbbbbb  /fixture/child?[2Jproject  1 user, 0 tool calls  Review the unit',
        '2026-10-01 10:00Z  main       aaaaaaaaaaaa  /fixture/lead-project  2 user, 13 tool calls  [skill implement] #350 please',
        '',
      ])

      const timeline = await conversations('--timeline', 'aaaaaaaaaaaa')
      assert.equal(timeline.status, 0, timeline.stderr)
      const bytes = `${Buffer.byteLength(RESULT)} B`
      const [header, file, , ...events] = timeline.stdout.split('\n')
      assert.equal(
        header,
        'Conversation aaaaaaaaaaaa (main), started 2026-10-01 10:00Z in /fixture/lead-project'
      )
      assert.equal(file, `File: ${join(conversationsHome, 'sessions', `${LEAD}.jsonl`)}`)
      assert.deepEqual(events, [
        '2026-10-01 10:00:00 user: [skill implement] #350 please',
        `10:00:01 bash returned ${bytes}, cut: TOKEN=[redacted] npm test`,
        `10:00:01 read error ${bytes}: src/missing.ts`,
        '10:00:01 edit no result: src/never.ts',
        `10:00:01 grep returned ${bytes}, cut: src`,
        `10:00:01 read_url returned ${bytes}: https://example.com/docs/page`,
        `10:00:01 read returned ${Buffer.byteLength(RESULT) + 30} B: assets/logo.png`,
        `10:00:01 grep returned ${bytes}, cut: lib`,
        `10:00:01 find returned ${bytes}, cut: src`,
        `10:00:01 ls returned ${bytes}, cut: docs`,
        `10:00:01 read_url error ${bytes}: data: URL`,
        `10:00:01 git_inspect returned ${Buffer.byteLength(`${RESULT}\n\n[git output truncated at 65536 bytes]`)} B, cut: diff src`,
        `10:00:04 codemode returned ${bytes}: read 2 (1 error), bash 1, [redacted] 2 (1 error)`,
        `10:00:06 work returned ${bytes}: delegate (code-review) → conversation bbbbbbbbbbbb`,
        '10:00:09 compaction, 1,234 tokens before',
        `10:00:03 user: ${'U'.repeat(200)}…`,
        `10:00:11 answer: ?[31m${'A'.repeat(195)}…`,
        '',
      ])
      assert.equal((await conversations('--timeline', 'lead-aaaa')).stdout, timeline.stdout)
      assert.match(
        (await conversations('--timeline', `/elsewhere/child-sessions/${CHILD}.jsonl`)).stdout,
        /^Conversation bbbbbbbbbbbb \(delegated\)[^\n]*\n[^\n]*\n[^\n]*\n2026-10-01 11:00:00 user: Review the unit\n11:00:01 answer: Reviewed\n$/
      )
      assert.deepEqual(digestTree(conversationsHome), before)
    }
  )

  await claim(
    'an ambiguous reference lists its candidates and an unknown one names the list mode; both fail, as does combining the modes with each other, --period or --export, and none of them changes the data home',
    async () => {
      const before = digestTree(conversationsHome)
      const ambiguous = await conversations('--timeline', '2026-10-01')
      assert.equal(ambiguous.status, 1)
      assert.equal(ambiguous.stdout, '')
      assert.match(
        ambiguous.stderr,
        /"2026-10-01" matches 2 saved conversations; nothing was printed/
      )
      assert.match(ambiguous.stderr, /\n2026-10-01 11:00Z {2}delegated {2}bbbbbbbbbbbb {2}/)
      assert.match(ambiguous.stderr, /\n2026-10-01 10:00Z {2}main {7}aaaaaaaaaaaa {2}/)

      const unknown = await conversations('--timeline', 'zzzz')
      assert.equal(unknown.status, 1)
      assert.equal(unknown.stdout, '')
      assert.match(
        unknown.stderr,
        /No saved conversation in .* matches "zzzz"\. Run npm run profile -- --conversations/
      )
      const control = await conversations('--timeline', 'zz\u001B]0;title\u0007zz')
      assert.equal(control.status, 1)
      assert.match(control.stderr, /matches "zz\?\]0;title\?zz"/)
      assert.ok(!control.stderr.includes('\u001B'))

      for (const args of [
        ['--conversations', '--timeline', 'aaaa'],
        ['--conversations', '--period', '..2026-10-02'],
        ['--timeline', 'aaaa', '--export', join(root, 'conversations-export')],
      ]) {
        const refused = await conversations(...args)
        assert.equal(refused.status, 1, args.join(' '))
        assert.equal(refused.stdout, '', args.join(' '))
        assert.match(
          refused.stderr,
          /--conversations and --timeline take only --data-home and cannot be combined/
        )
      }
      assert.throws(() => readdirSync(join(root, 'conversations-export')), { code: 'ENOENT' })
      assert.deepEqual(digestTree(conversationsHome), before)
      assert.deepEqual(readdirSync(conversationsHome).toSorted(), ['child-sessions', 'sessions'])
    }
  )

  await claim(
    'lead sessions launching work through codemode attribute agent and process attempts from dev/work-result outcomes without cross-period double counting, and record dev-tool action breakdowns',
    async () => {
      const codemodeWorkHome = join(root, 'codemode-work')
      const cmOnly = conversation('2026-10-05T10:00:00Z')
      const cmCall = call('cm-work', 'codemode', {
        code: "await Promise.all([tools.work({ action: 'delegate' }), tools.work({ action: 'process' })])",
      })
      writeSession(codemodeWorkHome, 'sessions', 'cm-only', [
        cmOnly.header(),
        cmOnly.user('u1', null, 0, 'delegate and run process via codemode'),
        cmOnly.assistant('a1', 'u1', 1, { calls: [cmCall], usage: tokens(20, 4) }),
        cmOnly.result('r1', 'a1', 2, cmCall, {
          ...nestedResult(
            { id: 'cm-work/1', name: 'work', status: 'ok', arguments: { action: 'delegate' } },
            { id: 'cm-work/2', name: 'work', status: 'ok', arguments: { action: 'process' } }
          ),
        }),
        cmOnly.custom('oc1', 'r1', 3, 'dev/work-result', 'Outcomes', {
          children: [
            { id: 'cm-agent-1', kind: 'agent', sessionFile: '/data/child-sessions/cm-c1.jsonl' },
            { id: 'cm-proc-1', kind: 'process' },
          ],
        }),
        cmOnly.assistant('a2', 'oc1', 4, { usage: tokens(10, 2) }),
      ])
      const cross = conversation('2026-10-05T23:59:50Z')
      const directWork = call('dw-1', 'work', { action: 'delegate', access: 'write' })
      writeSession(codemodeWorkHome, 'sessions', 'cross-period', [
        cross.header(),
        cross.user('u1', null, 0, 'start before midnight'),
        cross.assistant('a1', 'u1', 2, { calls: [directWork], usage: tokens(10, 2) }),
        cross.result('r1', 'a1', 4, directWork, {
          details: { kind: 'run', run: { id: 'cross-agent-1', kind: 'agent' } },
        }),
        cross.custom('oc1', 'r1', 20, 'dev/work-result', 'Outcomes', {
          children: [{ id: 'cross-agent-1', kind: 'agent' }],
        }),
        cross.assistant('a2', 'oc1', 25, { usage: tokens(10, 2) }),
      ])
      const selection = await Promise.all(['..2026-10-06', '2026-10-06..'].map(period))
      const outcome = await profile(codemodeWorkHome, selection as [Period, ...Period[]])
      assert.equal(outcome._tag, 'Success')
      const { periods } = report(codemodeWorkHome, '..2026-10-06+2026-10-06..')
      const [day1, day2] = periods
      assert.ok(day1.lead !== null && day2.lead !== null)
      assert.equal(day1.lead.children.agentAttempts, 2)
      assert.equal(day1.lead.children.processAttempts, 1)
      assert.equal(day2.lead.children.agentAttempts, 0)
      assert.equal(day2.lead.children.processAttempts, 0)
      assert.deepEqual(day1.operations.devTools.work, [
        { key: 'delegate', count: 2, errors: 0 },
        { key: 'process', count: 1, errors: 0 },
      ])
      assert.deepEqual(day1.operations.devTools.workAccess, [
        { key: 'read-only', count: 1 },
        { key: 'write', count: 1 },
      ])
    }
  )

  await claim(
    'compaction summaryBytes distribution and post-compaction archive hint and query counts track direct and nested session-log lookups while ignoring pre-compaction and uncompacted branches',
    async () => {
      const archiveHome = join(root, 'compaction-archive')
      const s1 = conversation('2026-10-07T10:00:00Z')
      const sessionPath = '/data/sessions/s1.jsonl'
      const preRead = call('pre-read', 'read', { path: sessionPath })
      const siblingBash = call('sib-bash', 'bash', { command: `rg foo ${sessionPath}` })
      const postBash = call('post-bash', 'bash', { command: `rg -n foo ${sessionPath}` })
      const postOther = call('post-other', 'bash', { command: 'rg -n foo src/index.ts' })
      const postCm = call('post-cm', 'codemode', { code: 'return await grep()' })
      const smallSummary = 'short summary'
      const archiveSummary = `${'x'.repeat(200)}\n<compaction-archive>\n${sessionPath}\n</compaction-archive>`
      writeSession(archiveHome, 'sessions', 's1', [
        s1.header(),
        s1.user('u1', null, 0, 'start'),
        s1.assistant('a1', 'u1', 1, { calls: [preRead], usage: tokens(100, 10) }),
        s1.result('r1', 'a1', 2, preRead),
        s1.compaction('c1', 'r1', 3, { summary: smallSummary, tokensBefore: 4000 }),
        s1.compaction('c2', 'c1', 4, { summary: archiveSummary, tokensBefore: 6000 }),
        s1.assistant('a2', 'c2', 5, { calls: [postBash, postOther, postCm], usage: tokens(50, 5) }),
        s1.result('r2', 'a2', 6, postBash),
        s1.result('r3', 'a2', 7, postOther),
        s1.result('r4', 'a2', 8, postCm, {
          nestedCalls: {
            complete: true,
            calls: [
              { id: 'n1', name: 'grep', status: 'ok', arguments: { path: sessionPath } },
              { id: 'n2', name: 'read', status: 'ok', arguments: { path: sessionPath } },
              { id: 'n3', name: 'read', status: 'ok', arguments: { path: '/repo/other.ts' } },
            ],
          },
        }),
        s1.assistant('sib', 'r1', 9, { calls: [siblingBash], usage: tokens(20, 2) }),
        s1.result('sib-r', 'sib', 10, siblingBash),
      ])
      const s2 = conversation('2026-10-07T11:00:00Z')
      writeSession(archiveHome, 'sessions', 's2', [
        s2.header(),
        s2.user('u1', null, 0, 'second'),
        s2.compaction('c1', 'u1', 1, { summary: undefined, tokensBefore: 3000 }),
        s2.assistant('a1', 'c1', 2, { usage: tokens(40, 4) }),
      ])
      const exportDir = join(archiveHome, 'export')
      const exported = await Effect.runPromise(
        Effect.result(
          profileUsage({
            dataHome: archiveHome,
            selection: { kind: 'export', period: ALL_TIME, directory: exportDir },
          })
        ).pipe(Effect.provide(NodeFileSystem.layer))
      )
      assert.equal(exported._tag, 'Success')
      const summaryText = exported.success
      const smallBytes = Buffer.byteLength(smallSummary, 'utf8')
      const largeBytes = Buffer.byteLength(archiveSummary, 'utf8')
      const aggregate = decodeUsageExport(
        readFileSync(join(exportDir, 'usage-baseline.json'), 'utf8')
      )
      assert.deepEqual(aggregate.context.summaryBytes, {
        recorded: 2,
        median: smallBytes,
        p90: largeBytes,
        max: largeBytes,
      })
      assert.deepEqual(aggregate.context.archive, {
        hints: 1,
        queries: 3,
        sessions: 1,
      })
      assert.ok(
        summaryText.includes(
          'archive hint on 1/3 compactions, 3 post-compaction archive queries across 1 sessions'
        )
      )
    }
  )

  await claim(
    'profiler aggregates parked vs busy quiet episodes from dev/work-quiet and dev/bash-quiet',
    async () => {
      const quietHome = join(root, 'quiet-profile')
      const s = conversation('2026-10-08T10:00:00Z')
      writeSession(quietHome, 'sessions', 's1', [
        s.header(),
        s.user('u1', null, 0, 'check quiet'),
        s.assistant('a1', 'u1', 1, { usage: tokens(20, 2) }),
        s.custom('q-work', 'a1', 120, 'dev/work-quiet', 'Quiet', {
          attempts: ['att-1', 'att-2'],
          quiet: [
            {
              id: 'att-1',
              taskId: 'build',
              quietSeconds: 120,
              runningSeconds: 130,
              activity: {
                processCount: 1,
                processes: ['tsc'],
                cpuSeconds: 12.4,
                readBytes: 0,
                writeBytes: 4096,
                networkSockets: 0,
              },
            },
            {
              id: 'att-2',
              taskId: 'wait',
              quietSeconds: 120,
              runningSeconds: 125,
              activity: {
                processCount: 1,
                processes: ['curl'],
                cpuSeconds: 0,
                readBytes: 0,
                writeBytes: 0,
                networkSockets: 1,
              },
            },
          ],
        }),
        {
          type: 'custom',
          id: 'q-bash-1',
          parentId: 'q-work',
          timestamp: new Date(Date.parse('2026-10-08T10:00:00Z') + 240_000).toISOString(),
          customType: 'dev/bash-quiet',
          data: {
            source: 'bash',
            classification: 'parked',
            hasNetworkSockets: false,
            quietSeconds: 125,
            runningSeconds: 130,
            outcome: 'cancelled',
          },
        },
        {
          type: 'custom',
          id: 'q-bash-2',
          parentId: 'q-bash-1',
          timestamp: new Date(Date.parse('2026-10-08T10:00:00Z') + 360_000).toISOString(),
          customType: 'dev/bash-quiet',
          data: {
            source: 'bash',
            classification: 'busy',
            hasNetworkSockets: false,
            quietSeconds: 120,
            runningSeconds: 140,
            outcome: 'completed',
          },
        },
      ])
      const exportDir = join(quietHome, 'export')
      const exported = await Effect.runPromise(
        Effect.result(
          profileUsage({
            dataHome: quietHome,
            selection: { kind: 'export', period: ALL_TIME, directory: exportDir },
          })
        ).pipe(Effect.provide(NodeFileSystem.layer))
      )
      assert.equal(exported._tag, 'Success')
      const aggregate = decodeUsageExport(
        readFileSync(join(exportDir, 'usage-baseline.json'), 'utf8')
      )
      assert.deepEqual(aggregate.quiet, {
        total: 4,
        bash: {
          episodes: 2,
          parked: 1,
          busy: 1,
          unknown: 0,
          parkedWithNetwork: 0,
          outcomes: {
            resumed: 0,
            completed: 1,
            cancelled: 1,
            timeout: 0,
          },
        },
        work: {
          episodes: 2,
          parked: 1,
          busy: 1,
          unknown: 0,
          parkedWithNetwork: 1,
        },
      })
    }
  )

  console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
} finally {
  rmSync(root, { recursive: true, force: true })
}
