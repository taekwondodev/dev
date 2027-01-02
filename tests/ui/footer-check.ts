import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import type * as Pi from '@earendil-works/pi-coding-agent'
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  Theme,
} from '@earendil-works/pi-coding-agent'
import type * as PiTui from '@earendil-works/pi-tui'
import { importPiModule, resolvePiPackage } from '../../src/core/pi-runtime.ts'
import type { TerminalModule } from '../../src/core/terminal-module.ts'
import { AttemptId } from '../../src/work/domain.ts'
import { WORK_VIEW_EVENT, type WorkView } from '../../src/work/view.ts'
import {
  createHudRenderer,
  formatClock,
  hudRows,
  ICON,
  sanitizePlace,
} from '../../src/ui/footer/hud.ts'
import { createHudController, turnMutated } from '../../src/ui/footer/hud-controller.ts'
import { createFooterExtension, LIST_WIDGET } from '../../src/ui/footer/index.ts'
import { createListRenderer, listRows, ordered } from '../../src/ui/footer/list.ts'
import { createListController } from '../../src/ui/footer/list-controller.ts'
import { readUrlRenderers } from '../../src/ui/footer/read-url-rows.ts'
import {
  githubUrl,
  invalidateRepoMeta,
  pullRequestState,
  readRepoFacts,
  restPullRequest,
  shortstat,
} from '../../src/ui/footer/repo.ts'
import {
  createOutcomeRenderer,
  createQuietRenderer,
  createRecoveryRenderer,
  forgetRuns,
  resultSummary,
  workRenderers,
} from '../../src/ui/footer/rows.ts'
import { parseSession, trailItem } from '../../src/ui/footer/session.ts'
import { cacheRemaining, sessionStats, SessionStatsTracker } from '../../src/ui/footer/stats.ts'
import {
  createHandoffRenderer,
  createRefusalEntryRenderer,
  workspaceRenderers,
} from '../../src/ui/footer/workspace-rows.ts'
import { makeClaims } from '../workspace/workspace-check-support.ts'

interface ThemeModule {
  readonly getThemeByName: (name: string) => Theme
}

const { claim, passed } = makeClaims()
const { root: piRoot } = await Effect.runPromise(resolvePiPackage)
const modulesRoot = join(piRoot, '..')
const [pi, { getThemeByName }, rawTui] = await Promise.all([
  importPiModule<typeof Pi>(join(piRoot, 'dist', 'index.js')),
  importPiModule<ThemeModule>(join(piRoot, 'dist', 'modes', 'interactive', 'theme', 'theme.js')),
  importPiModule<typeof PiTui>(join(modulesRoot, 'pi-tui', 'dist', 'index.js')),
])

pi.initTheme('dark', false)
const theme = getThemeByName('dark')
const tui = rawTui as unknown as TerminalModule

const stripAnsi = (value: string): string => {
  let out = ''
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 0x1b && value.charAt(index + 1) === '[') {
      let end = index + 2
      while (end < value.length && value.charAt(end) !== 'm') end += 1
      index = end
      continue
    }
    if (value.charCodeAt(index) === 0x1b && value.charAt(index + 1) === ']') {
      let end = index + 2
      while (end < value.length && value.charCodeAt(end) !== 0x07) end += 1
      index = end
      continue
    }
    out += value.charAt(index)
  }
  return out
}

const extractOsc8Urls = (value: string): string[] => {
  const prefix = `${String.fromCharCode(0x1b)}]8;;`
  const st = `${String.fromCharCode(0x1b)}\\`
  const urls: string[] = []
  let cursor = 0
  for (;;) {
    const start = value.indexOf(prefix, cursor)
    if (start === -1) return urls
    const urlStart = start + prefix.length
    const bel = value.indexOf(String.fromCharCode(0x07), urlStart)
    const esc = value.indexOf(st, urlStart)
    let end = bel
    if (end === -1 || (esc !== -1 && esc < end)) end = esc
    if (end === -1) return urls
    const url = value.slice(urlStart, end)
    if (url !== '') urls.push(url)
    cursor = end + (end === esc ? st.length : 1)
  }
}

const hints = { keyText: () => 'ctrl+o' }

await claim(
  'HUD renders responsive 2x2 grid, caches clock fast-path, and sanitizes untrusted strings',
  () => {
    assert.equal(formatClock(65_000), '1:05')
    const dirtyPlace = sanitizePlace({
      folder: 'dev\x1b[31m\nrepo',
      branch: 'feat\x07/ui',
      worktrees: 2,
      diff: { added: 12, removed: 4 },
      pullRequest: {
        number: 487,
        url: 'https://github.com/taekwondodev/dev/pull/487',
        state: 'open',
      },
      session: 'session\ttitle',
      model: 'claude-opus-5-5',
      thinking: 'high',
    })
    assert.equal(dirtyPlace.folder.includes('\n'), false)
    assert.equal(dirtyPlace.branch?.includes('\x07'), false)

    const telemetry = {
      context: { percent: 42 },
      cost: 1.25,
      cacheHit: 96.4,
      clock: { remainingMs: 120_000 },
      runs: [100, 300, 200],
    }
    const wide = hudRows(tui, theme, dirtyPlace, telemetry, 120, false, true)
    assert.equal(wide.length, 3)
    assert.equal(wide[0], '')
    assert.ok((wide[1] ?? '').startsWith(' '))
    assert.ok((wide[2] ?? '').startsWith(' '))
    assert.ok(tui.visibleWidth(wide[1] ?? '') <= 119)
    assert.ok(tui.visibleWidth(wide[2] ?? '') <= 119)
    assert.ok(stripAnsi(wide[1] ?? '').includes(`${ICON.folder} dev`))
    assert.ok(stripAnsi(wide[1] ?? '').includes('#487'))
    assert.ok(stripAnsi(wide[2] ?? '').includes(`${ICON.context} `))
    assert.ok(stripAnsi(wide[2] ?? '').includes('42%'))

    const idleStartup = hudRows(
      tui,
      theme,
      {
        folder: 'dev',
        branch: 'main',
        worktrees: 0,
        model: 'claude-opus-5-5',
        thinking: 'high',
      },
      { context: { percent: 0 }, cost: 0, clock: undefined, runs: [] },
      120,
      false,
      true
    )
    assert.equal(idleStartup.length, 3)
    assert.equal(idleStartup[0], '')
    assert.ok((idleStartup[1] ?? '').startsWith(' '))
    assert.ok((idleStartup[2] ?? '').startsWith(' '))
    assert.ok(stripAnsi(idleStartup[2] ?? '').includes(`${ICON.context} `))
    assert.ok(stripAnsi(idleStartup[2] ?? '').includes(' 0%'))

    const yoloRow = hudRows(
      tui,
      theme,
      {
        folder: 'dev',
        branch: 'main',
        worktrees: 0,
        model: 'claude-opus-5-5',
        thinking: 'high',
        yolo: true,
      },
      { context: { percent: 0 }, cost: 0, clock: undefined, runs: [] },
      120,
      false,
      true
    )
    assert.equal(yoloRow.length, 3)
    assert.ok((yoloRow[1] ?? '').includes(theme.bold(theme.fg('warning', 'yolo'))))
    assert.ok(stripAnsi(yoloRow[1] ?? '').includes(`${ICON.yolo} yolo`))

    const narrow = hudRows(tui, theme, dirtyPlace, telemetry, 50, false, true)
    assert.ok(tui.visibleWidth(narrow[1] ?? '') <= 50)
    assert.ok(tui.visibleWidth(narrow[2] ?? '') <= 50)

    const renderer = createHudRenderer(tui)
    const first = renderer.render(theme, dirtyPlace, telemetry, 120)
    const second = renderer.render(
      theme,
      dirtyPlace,
      { ...telemetry, clock: { remainingMs: 119_000 } },
      120
    )
    assert.equal(second[1], first[1])
    assert.notEqual(second[2], first[2])
    assert.ok((second[2] ?? '').startsWith(' '))

    const linkedWide = hudRows(tui, theme, dirtyPlace, telemetry, 120, true, true)
    assert.deepEqual(extractOsc8Urls(linkedWide[1] ?? ''), [
      'https://github.com/taekwondodev/dev/pull/487',
    ])
  }
)

await claim(
  'list renders ordered typed WorkView rows, commands, overflow, and block notices within width',
  () => {
    const now = 10_000
    const view: WorkView = {
      sessionId: 'sess-1',
      children: [
        {
          id: '11111111-1111-4111-8111-111111111111' as AttemptId,
          taskId: 'audit-ui',
          status: 'running',
          skill: 'code-review',
          access: 'read-only',
          model: 'anthropic/claude-opus-5-5',
          startedAt: 4_000,
          turns: 3,
          context: { tokens: 65_000, contextWindow: 100_000, percent: 65 },
          activity: { kind: 'retrying', message: 'rate limit' },
        },
        {
          id: '22222222-2222-4222-8222-222222222222' as AttemptId,
          taskId: 'check-build',
          status: 'completed',
          access: 'read-only',
          startedAt: 1_000,
          completedAt: 3_000,
          turns: 2,
        },
      ],
      commands: {
        running: 1,
        quiet: [
          {
            id: '33333333-3333-4333-8333-333333333333' as AttemptId,
            taskId: 'run-tests',
            since: 2_000,
          },
        ],
      },
      blocks: { agentsBlocked: true, reactivationSuspended: true },
    }
    const rows = ordered(view.children)
    assert.equal(rows[0]?.agent.taskId, 'audit-ui')
    assert.equal(rows[1]?.agent.taskId, 'check-build')

    const rendered = listRows(tui, theme, view, 110, now, 0, rows)
    assert.equal(rendered.length, 5)
    for (const line of rendered) {
      assert.ok(line.startsWith(' '))
      assert.ok(tui.visibleWidth(line) <= 109)
    }
    const plainLines = rendered.map(stripAnsi).join('\n')
    assert.ok(plainLines.includes('code-review'))
    assert.ok(plainLines.includes('1 command running · quiet: run tests (<1m)'))
    assert.ok(plainLines.includes('subscription exhausted'))
    assert.ok(plainLines.includes('automatic reactivation suspended'))

    const cached = createListRenderer(tui)
    const frame0 = cached.render(theme, view, 110, now, 0, 10, rows)
    const frame1 = cached.render(theme, view, 110, now, 1, 10, rows)
    assert.equal(frame0[1], frame1[1])
    assert.notEqual(frame0[0], frame1[0])
    assert.equal(cached.render(theme, view, 110, now, 1, 10, rows), frame1)
  }
)

await claim('list controller filters by sessionId and consumes typed WorkView directly', () => {
  const listeners = new Map<string, (data: unknown) => void>()
  let widgetFactory:
    | ((t: PiTui.TUI, th: Theme) => { render(w: number): readonly string[]; dispose(): void })
    | undefined
  let redraws = 0
  const fakePi = {
    events: {
      on: (channel: string, handler: (data: unknown) => void) => {
        listeners.set(channel, handler)
        return () => listeners.delete(channel)
      },
    },
  } as unknown as ExtensionAPI
  const controller = createListController(fakePi)
  controller.start(
    {
      mode: 'tui',
      sessionManager: { getSessionId: () => 'sess-1' },
      ui: {
        setWidget: (key: string, factory: typeof widgetFactory) => {
          assert.equal(key, LIST_WIDGET)
          widgetFactory = factory
        },
      },
    } as unknown as ExtensionContext,
    tui
  )
  assert.ok(widgetFactory !== undefined)
  const widget = widgetFactory(
    {
      requestRender: () => {
        redraws += 1
      },
    } as unknown as PiTui.TUI,
    theme
  )
  try {
    assert.deepEqual(widget.render(100), [])
    listeners.get(WORK_VIEW_EVENT)?.({
      sessionId: 'other-session',
      children: [],
      commands: { running: 1, quiet: [] },
      blocks: { agentsBlocked: false, reactivationSuspended: false },
    })
    assert.equal(redraws, 0)
    listeners.get(WORK_VIEW_EVENT)?.({
      sessionId: 'sess-1',
      children: [],
      commands: { running: 1, quiet: [] },
      blocks: { agentsBlocked: false, reactivationSuspended: false },
    })
    assert.equal(redraws, 1)
    assert.equal(widget.render(100).length, 1)
  } finally {
    widget.dispose()
    controller.shutdown()
  }
})

await claim(
  'repo helpers parse shortstat, GitHub URLs, PR states, and inspect live Git checkouts via core git-discovery',
  async () => {
    assert.deepEqual(shortstat(' 2 files changed, 15 insertions(+), 3 deletions(-)'), {
      added: 15,
      removed: 3,
    })
    assert.equal(
      githubUrl('[remote "origin"]\n\turl = git@github.com:taekwondodev/dev.git\n'),
      'https://github.com/taekwondodev/dev'
    )
    assert.equal(pullRequestState('OPEN', true), 'draft')
    assert.equal(pullRequestState('MERGED', false), 'merged')
    assert.deepEqual(
      restPullRequest({
        number: 12,
        html_url: 'https://github.com/a/b/pull/12',
        state: 'open',
        draft: false,
      }),
      { number: 12, url: 'https://github.com/a/b/pull/12', state: 'open' }
    )

    const fixture = mkdtempSync(join(tmpdir(), 'dev-ui-repo-'))
    try {
      execFileSync('git', ['init', fixture], { stdio: 'ignore' })
      execFileSync(
        'git',
        [
          '-C',
          fixture,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          '-c',
          'core.hooksPath=/dev/null',
          'commit',
          '--allow-empty',
          '-m',
          'init',
        ],
        { stdio: 'ignore' }
      )
      writeFileSync(join(fixture, 'notes.txt'), 'a\nb\nc\n')
      invalidateRepoMeta(fixture)
      const facts = await readRepoFacts(fixture)
      assert.equal(facts.worktrees, 0)
      assert.deepEqual(facts.diff, { added: 3, removed: 0 })
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  }
)

await claim(
  'session stats tracker, session trail parser, and turnMutated behave consistently',
  () => {
    assert.equal(turnMutated({ toolResults: [{ toolName: 'read' }] }), false)
    assert.equal(turnMutated({ toolResults: [{ toolName: 'edit' }] }), true)
    assert.equal(
      turnMutated({
        toolResults: [
          { toolName: 'codemode', nestedCalls: { complete: true, calls: [{ name: 'read' }] } },
        ],
      }),
      false
    )
    assert.equal(
      turnMutated({
        toolResults: [
          { toolName: 'codemode', nestedCalls: { complete: true, calls: [{ name: 'write' }] } },
        ],
      }),
      true
    )

    const entries = [
      {
        id: 'u1',
        type: 'message',
        timestamp: '2026-12-25T10:00:00.000Z',
        message: { role: 'user', content: 'hi' },
      },
      {
        id: 'a1',
        type: 'message',
        timestamp: '2026-12-25T10:00:05.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          usage: {
            input: 100,
            output: 50,
            cacheRead: 900,
            cacheWrite: 0,
            totalTokens: 1050,
            cost: { total: 0.42 },
          },
        },
      },
    ] as unknown as SessionEntry[]
    const direct = sessionStats(entries, entries)
    assert.equal(direct.cost, 0.42)
    assert.equal(direct.cacheHit, 90)
    assert.deepEqual(direct.runs, [1050])
    assert.equal(
      cacheRemaining(direct.lastRequestAt, (direct.lastRequestAt ?? 0) + 60_000),
      240_000
    )

    const tracker = new SessionStatsTracker()
    const first = tracker.update('s1', 'a1', entries, entries)
    assert.deepEqual(first.stats, direct)
    const repeat = tracker.update('s1', 'a1', entries, entries)
    assert.equal(repeat.version, first.version)

    assert.equal(
      trailItem('read_url', { url: 'https://example.com/hook/abc12345678901234567/data' }, '/repo'),
      'read_url https://example.com/hook/[redacted]/data'
    )
    assert.equal(
      trailItem('grep', { pattern: 'api_key=supersecret123456' }, '/repo'),
      'grep api_key=[redacted]'
    )
    const parsed = parseSession(
      [
        JSON.stringify({ type: 'session', cwd: '/repo' }),
        JSON.stringify({
          type: 'message',
          timestamp: '2026-12-25T10:00:01.000Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: '/repo/src/a.ts' } },
              { type: 'text', text: 'Done!' },
            ],
          },
        }),
      ].join('\n')
    )
    assert.deepEqual(parsed.trail, [['read src/a.ts']])
    assert.equal(parsed.answer, 'Done!')
  }
)

const agentOutcome = (id: string, taskId: string) => ({
  id,
  kind: 'agent',
  taskId,
  status: 'completed',
  logs: [{ stream: 'result', available: true, text: `${taskId} done.` }],
})

await claim(
  'work, workspace, and read_url renderers format collapsed and expanded rows safely',
  () => {
    forgetRuns()
    assert.equal(
      resultSummary('```json\n{"format":"review","status":"ok","findings":[1,2]}\n```'),
      'review · ok · 2 findings'
    )

    const work = workRenderers(tui)
    const state: Record<string, unknown> = {}
    const callComp = work.renderCall?.(
      { action: 'delegate', taskId: 'review-ui', access: 'read-only', skill: 'code-review' },
      theme,
      { args: {}, state, isPartial: false, isError: false, expanded: false, ...hints } as never
    )
    assert.ok(callComp !== undefined)
    const callLines = callComp.render(100)
    assert.ok(stripAnsi(callLines[0] ?? '').includes('code-review'))

    const outcome = createOutcomeRenderer(tui)(
      {
        role: 'custom',
        customType: 'dev/work-result',
        content: '',
        display: true,
        timestamp: 0,
        details: {
          outcomes: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              kind: 'agent',
              taskId: 'review-ui',
              status: 'completed',
              model: 'anthropic/claude-opus-5-5',
              logs: [{ stream: 'result', available: true, text: 'All checks passed.' }],
            },
          ],
          children: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              startedAt: 0,
              completedAt: 5000,
              turns: 2,
              toolUses: 4,
              effort: 'high',
            },
          ],
        },
      },
      { expanded: false, ...hints } as never,
      theme
    )
    assert.ok(outcome !== undefined)
    const outcomeText = outcome.render(100).map(stripAnsi).join('\n')
    assert.ok(outcomeText.includes('All checks passed.'))

    const paired = createOutcomeRenderer(tui)(
      {
        role: 'custom',
        customType: 'dev/work-result',
        content: '',
        display: true,
        timestamp: 0,
        details: {
          outcomes: [
            agentOutcome('22222222-2222-4222-8222-222222222222', 'first'),
            agentOutcome('33333333-3333-4333-8333-333333333333', 'second'),
          ],
          children: [
            { id: '33333333-3333-4333-8333-333333333333', turns: 7 },
            { id: '22222222-2222-4222-8222-222222222222', turns: 3 },
            { id: '22222222-2222-4222-8222-222222222222', turns: 9 },
          ],
        },
      },
      { expanded: false, ...hints } as never,
      theme
    )
    assert.ok(paired !== undefined)
    const pairedLines = paired.render(100).map(stripAnsi)
    const metaOf = (taskId: string) =>
      pairedLines[pairedLines.findIndex(line => line.includes(taskId)) + 1] ?? ''
    assert.ok(metaOf('first').includes('3 turns'), 'each outcome takes the first child with its id')
    assert.ok(metaOf('second').includes('7 turns'), 'children are matched by id, not position')
    assert.ok(!pairedLines.join('\n').includes('9 turns'), 'a later duplicate child is ignored')

    const quiet = createQuietRenderer(tui)(
      {
        role: 'custom',
        customType: 'dev/work-quiet',
        content: '',
        display: true,
        timestamp: 0,
        details: {
          quiet: [
            {
              taskId: 'long-test',
              command: 'npm run check --verbose\necho done',
              quietSeconds: 65,
              runningSeconds: 120,
            },
          ],
        },
      },
      { expanded: false, ...hints } as never,
      theme
    )
    assert.ok(quiet !== undefined)
    const quietRendered = quiet.render(100).map(stripAnsi).join('\n')
    assert.ok(quietRendered.includes('quiet 1m 05s'))
    assert.ok(
      quietRendered.includes('$ npm run check --verbose'),
      'dev/work-quiet shows the command even when workRenderers never ran (codemode-only)'
    )

    forgetRuns()
    const processOutcome = createOutcomeRenderer(tui)(
      {
        role: 'custom',
        customType: 'dev/work-result',
        content: '',
        display: true,
        timestamp: 0,
        details: {
          outcomes: [
            {
              id: '44444444-4444-4444-8444-444444444444',
              kind: 'process',
              taskId: 'build-step',
              command: 'npm run build --prod\necho ok',
              status: 'completed',
              exitCode: 0,
              logs: [],
            },
          ],
          children: [],
        },
      },
      { expanded: false, ...hints } as never,
      theme
    )
    assert.ok(processOutcome !== undefined)
    assert.ok(
      processOutcome.render(100).map(stripAnsi).join('\n').includes('$ npm run build --prod'),
      'dev/work-result shows the process command without prior workRenderers'
    )

    forgetRuns()
    const processRecovery = createRecoveryRenderer(tui)(
      {
        role: 'custom',
        customType: 'dev/work-recovery',
        content: '',
        display: true,
        timestamp: 0,
        details: {
          attempts: ['55555555-5555-4555-8555-555555555555'],
          runs: [
            {
              id: '55555555-5555-4555-8555-555555555555',
              kind: 'process',
              taskId: 'saved-build',
              command: 'npm run lint --all',
              status: 'unknown',
            },
          ],
          unavailable: [],
        },
      },
      { expanded: true, ...hints } as never,
      theme
    )
    assert.ok(processRecovery !== undefined)
    assert.ok(
      processRecovery.render(100).map(stripAnsi).join('\n').includes('$ npm run lint --all'),
      'expanded dev/work-recovery shows the process command without prior workRenderers'
    )

    const bashQuietLines = listRows(tui, theme, undefined, 100, 10_000, 0, undefined, [
      {
        id: 'b1',
        command: 'npm run build',
        since: 1000,
        classification: 'parked',
        activity: {
          processCount: 1,
          processes: ['node'],
          cpuSeconds: 0,
          readBytes: 0,
          writeBytes: 0,
          networkSockets: 0,
        },
      },
    ]).map(stripAnsi)
    assert.equal(bashQuietLines.length, 1)
    assert.ok(bashQuietLines[0]?.includes('quiet bash: npm run build (<1m · idle)'))

    const quietNow = 4_800_000
    const workQuietView: WorkView = {
      sessionId: 'session',
      children: [],
      commands: {
        running: 3,
        quiet: [
          {
            id: '11111111-1111-4111-8111-111111111111' as AttemptId,
            taskId: 'varco-daemon',
            since: quietNow - 22 * 60_000,
            status: 'net',
          },
          {
            id: '22222222-2222-4222-8222-222222222222' as AttemptId,
            taskId: 'swift-build',
            since: quietNow - 4 * 60_000,
            status: 'busy',
          },
          {
            id: '33333333-3333-4333-8333-333333333333' as AttemptId,
            taskId: 'bake-slice2',
            since: quietNow - 18 * 60_000,
            status: 'idle',
          },
          {
            id: '44444444-4444-4444-8444-444444444444' as AttemptId,
            taskId: 'bake-slice1',
            since: quietNow - 30 * 60_000,
            status: 'idle',
          },
        ],
      },
      blocks: { agentsBlocked: false, reactivationSuspended: false },
    }
    const wideWorkQuiet = listRows(tui, theme, workQuietView, 160, quietNow, 0).map(stripAnsi)[0]
    assert.equal(
      wideWorkQuiet,
      ' 3 commands running · quiet: bake slice1 (30m · idle), bake slice2 (18m · idle), swift build (4m · busy), varco daemon (22m · net)'
    )
    const narrowWorkQuiet = listRows(tui, theme, workQuietView, 62, quietNow, 0).map(stripAnsi)[0]
    assert.equal(narrowWorkQuiet, ' 3 commands running · quiet: bake slice1 (30m · idle) +3')

    const bashUnifiedItems = [
      {
        id: 'b-net',
        command: 'varco up',
        since: quietNow - 72 * 60_000,
        classification: 'parked' as const,
        activity: {
          processCount: 1,
          processes: ['varco'],
          cpuSeconds: 0,
          readBytes: 0,
          writeBytes: 0,
          networkSockets: 1,
        },
      },
      {
        id: 'b-idle',
        command: 'teca bake',
        since: quietNow - 18 * 60_000,
        classification: 'parked' as const,
        activity: {
          processCount: 1,
          processes: ['teca'],
          cpuSeconds: 0,
          readBytes: 0,
          writeBytes: 0,
          networkSockets: 0,
        },
      },
    ]
    const bashUnifiedWide = listRows(
      tui,
      theme,
      undefined,
      140,
      quietNow,
      0,
      undefined,
      bashUnifiedItems
    ).map(stripAnsi)[0]
    assert.equal(bashUnifiedWide, ' !  quiet bash: teca bake (18m · idle), varco up (1h12m · net)')
    const bashUnifiedNarrow = listRows(
      tui,
      theme,
      undefined,
      48,
      quietNow,
      0,
      undefined,
      bashUnifiedItems
    ).map(stripAnsi)[0]
    assert.equal(bashUnifiedNarrow, ' !  quiet bash: teca bake (18m · idle) +1')

    const recovery = createRecoveryRenderer(tui)(
      {
        role: 'custom',
        customType: 'dev/work-recovery',
        content: '',
        display: true,
        timestamp: 0,
        details: { attempts: ['11111111-1111-4111-8111-111111111111'], unavailable: [] },
      },
      { expanded: false, ...hints } as never,
      theme
    )
    assert.ok(recovery !== undefined)
    assert.ok(recovery.render(100).map(stripAnsi).join('\n').includes('1 saved run'))

    const ws = workspaceRenderers(tui)
    const wsCall = ws.renderCall?.({ action: 'isolate', branch: 'feat/ui' }, theme, {
      args: {},
      state: {},
      isPartial: false,
      isError: false,
      expanded: false,
      ...hints,
    } as never)
    assert.ok(wsCall !== undefined)
    assert.ok(stripAnsi(wsCall.render(100)[0] ?? '').includes('workspace isolate'))

    const handoff = createHandoffRenderer(tui)(
      {
        role: 'custom',
        customType: 'dev/workspace-switch',
        content: '',
        display: true,
        timestamp: 0,
        details: {
          kind: 'switch',
          workspaceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          cwd: '/tmp/worktrees/r/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          head: { kind: 'branch', name: 'feat/ui' },
          reason: 'isolated checkout',
        },
      },
      { expanded: false, ...hints } as never,
      theme
    )
    assert.ok(handoff !== undefined)
    assert.ok(handoff.render(100).map(stripAnsi).join('\n').includes('checkout switched'))

    const refusal = createRefusalEntryRenderer(tui)(
      {
        id: 'r1',
        parentId: null,
        timestamp: '2026-12-25T10:00:00.000Z',
        type: 'custom',
        customType: 'dev/workspace-refusal',
        data: {
          kind: 'refusal',
          reason: 'Denied: dirty checkout',
          endedTurn: true,
          next: 'Commit first.',
        },
      },
      { expanded: false, ...hints } as never,
      theme
    )
    assert.ok(refusal !== undefined)
    assert.ok(refusal.render(100).map(stripAnsi).join('\n').includes('checkout refusal'))

    const web = readUrlRenderers(tui)
    const webState: Record<string, unknown> = {}
    const webRes = web.renderResult?.(
      {
        content: [],
        details: {
          requestedUrl: 'https://example.com/a',
          finalUrl: 'https://example.com/a',
          title: 'Example Docs',
          method: 'http',
          status: 200,
          offset: 0,
          end: 1500,
          totalChars: 1500,
          complete: true,
        },
      },
      { expanded: false, isPartial: false },
      theme,
      {
        args: { url: 'https://example.com/a' },
        state: webState,
        isPartial: false,
        isError: false,
        expanded: false,
        ...hints,
      } as never
    )
    assert.ok(webRes !== undefined)
    assert.ok(stripAnsi(webRes.render(100)[0] ?? '').includes('Example Docs'))
  }
)

await claim(
  'footer extension registers /footer command, renderers, and HUD controller skips repo reads in non-git sessions',
  () => {
    const registeredMessages: string[] = []
    const registeredEntries: string[] = []
    const commands: string[] = []
    let toolRenderers = 0
    let repoReads = 0
    const fakePi = {
      registerToolRenderer: () => {
        toolRenderers += 1
      },
      registerMessageRenderer: (type: string) => {
        registeredMessages.push(type)
      },
      registerEntryRenderer: (type: string) => {
        registeredEntries.push(type)
      },
      registerCommand: (name: string) => {
        commands.push(name)
      },
      on: () => () => undefined,
      events: { on: () => () => undefined },
      getThinkingLevel: () => 'high',
    } as unknown as ExtensionAPI

    createFooterExtension(() => tui)(fakePi)
    assert.equal(toolRenderers, 1)
    assert.deepEqual(registeredMessages, [
      'dev/work-result',
      'dev/work-quiet',
      'dev/work-recovery',
      'dev/workspace-switch',
    ])
    assert.deepEqual(registeredEntries, ['dev/workspace-refusal', 'dev/teca-hint'])
    assert.deepEqual(commands, ['footer'])

    const hud = createHudController(fakePi, {
      readRepoFacts: async () => {
        repoReads += 1
        return { worktrees: 0 }
      },
      readPullRequest: async () => undefined,
      invalidateRepoMeta: () => undefined,
    })
    hud.start(
      {
        mode: 'tui',
        sessionManager: {
          getCwd: () => '/tmp/non-git',
          getEntries: () => [{ type: 'custom', customType: 'dev/mode', data: { mode: 'non-git' } }],
          getBranch: () => [],
          getSessionId: () => 's1',
          getLeafId: () => null,
          getSessionName: () => undefined,
        },
        ui: { setFooter: () => undefined, theme },
        getContextUsage: () => undefined,
      } as unknown as ExtensionContext,
      tui
    )
    assert.equal(repoReads, 0)
    hud.shutdown()
  }
)

await claim(
  'HUD keeps steady 2-row height from startup and updates context, cost, cache, and sparkline live during streaming without double-counting',
  () => {
    const fakePi = {
      getThinkingLevel: () => 'high',
    } as unknown as ExtensionAPI
    const hud = createHudController(fakePi, {
      readRepoFacts: async () => ({ worktrees: 0 }),
      readPullRequest: async () => undefined,
      invalidateRepoMeta: () => undefined,
    })
    let leafId: string | null = 'u1'
    let entries: SessionEntry[] = [
      {
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'hi', timestamp: 1 },
      } as unknown as SessionEntry,
    ]
    let contextPercent = 0
    let redraws = 0
    let footerFactory:
      | ((
          t: PiTui.TUI,
          th: Theme,
          data: {
            getGitBranch(): string | null
            onBranchChange(cb: () => void): () => void
          }
        ) => { render(w: number): readonly string[]; dispose(): void })
      | undefined

    const ctx = {
      mode: 'tui',
      model: { id: 'claude-opus-5-5', provider: 'anthropic', reasoning: true, contextWindow: 1000 },
      sessionManager: {
        getCwd: () => '/tmp/dev',
        getEntries: () => entries,
        getBranch: () => entries,
        getSessionId: () => 's-live',
        getLeafId: () => leafId,
        getSessionName: () => undefined,
      },
      ui: {
        setFooter: (factory: typeof footerFactory) => {
          footerFactory = factory
        },
        theme,
      },
      getContextUsage: () => ({
        tokens: Math.round((contextPercent / 100) * 1000),
        contextWindow: 1000,
        percent: contextPercent,
      }),
    } as unknown as ExtensionContext

    hud.start(ctx, tui)
    assert.ok(footerFactory !== undefined)
    const footer = footerFactory(
      {
        requestRender: () => {
          redraws += 1
        },
      } as unknown as PiTui.TUI,
      theme,
      { getGitBranch: () => 'main', onBranchChange: () => () => undefined }
    )
    try {
      const startup = footer.render(120)
      assert.equal(startup.length, 3)
      assert.ok(stripAnsi(startup[2] ?? '').includes(' 0%'))

      hud.onProviderResponse()
      const preUsage = footer.render(120)
      assert.equal(preUsage.length, 3)
      assert.equal(stripAnsi(preUsage[2] ?? '').includes('5:00'), false)

      const streamingEvent = {
        message: {
          role: 'assistant',
          usage: {
            input: 20,
            output: 30,
            cacheRead: 150,
            cacheWrite: 0,
            totalTokens: 200,
            cost: { total: 0.12 },
          },
        },
      }
      hud.onMessageUpdate(streamingEvent, ctx)
      const afterFirstChunk = redraws
      assert.ok(afterFirstChunk >= 1)
      const liveLines = footer.render(120)
      assert.equal(liveLines.length, 3)
      const liveRow2 = stripAnsi(liveLines[2] ?? '')
      assert.ok(liveRow2.includes('20%'))
      assert.ok(liveRow2.includes('$0.12'))
      assert.ok(liveRow2.includes('88.2%'))
      assert.ok(liveRow2.includes('⣿'))

      hud.onMessageUpdate(streamingEvent, ctx)
      assert.equal(redraws, afterFirstChunk)

      leafId = 'a1'
      contextPercent = 20
      entries = [
        ...entries,
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: new Date().toISOString(),
          message: {
            role: 'assistant',
            content: [],
            usage: {
              input: 20,
              output: 30,
              cacheRead: 150,
              cacheWrite: 0,
              totalTokens: 200,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.12 },
            },
          },
        } as unknown as SessionEntry,
      ]
      hud.onTurnEnd({}, ctx)
      const settledRow2 = stripAnsi(footer.render(120)[2] ?? '')
      assert.ok(settledRow2.includes('20%'))
      assert.ok(settledRow2.includes('$0.12'))
      assert.equal(settledRow2.includes('$0.24'), false)
    } finally {
      footer.dispose()
      hud.shutdown()
    }
  }
)

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
