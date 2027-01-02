import assert from 'node:assert/strict'
import {
  asAttemptId,
  type AttemptId,
  type AttemptView,
  type ChildLive,
  decodeAttemptRecord,
  type QuietStatus,
  type WorkSnapshot,
  type WorkViewState,
} from '../../src/work/domain.ts'
import {
  decodeWorkView,
  emptyWorkView,
  makeWorkViewEmitter,
  workView,
  type ViewClock,
  type WorkView,
} from '../../src/work/view.ts'
import { makeClaims } from '../workspace/workspace-check-support.ts'

const { claim, passed } = makeClaims()

const attemptId = (index: number) =>
  asAttemptId(`00000000-0000-0000-0000-${String(index).padStart(12, '0')}`)

interface Facts {
  readonly index: number
  readonly taskId?: string
  readonly kind?: 'agent' | 'process'
  readonly status?: AttemptView['status']
  readonly startedAt?: number
  readonly completedAt?: number
  readonly skill?: string
  readonly assistantMessages?: number
  readonly error?: string
  readonly previewUrls?: readonly string[]
}

const record = (facts: Facts): AttemptView => {
  const base = decodeAttemptRecord({
    revision: 1,
    id: attemptId(facts.index),
    startedAt: facts.startedAt ?? facts.index,
    kind: facts.kind ?? 'agent',
    cwd: '/repo',
    controllerPid: 1,
    owner: {
      sessionId: 'session',
      taskId: facts.taskId ?? `task-${facts.index}`,
      attemptId: attemptId(facts.index),
      generation: 'generation',
    },
    ...(facts.kind === 'process' ? {} : { access: 'read-only' }),
    status: facts.status ?? 'running',
    ...(facts.completedAt === undefined ? {} : { completedAt: facts.completedAt }),
    ...(facts.error === undefined ? {} : { error: facts.error }),
    ...(facts.assistantMessages === undefined
      ? {}
      : {
          usage: {
            input: 1,
            output: 1,
            cacheRead: 0,
            cacheWrite: 0,
            total: 2,
            cost: 0,
            userMessages: 1,
            assistantMessages: facts.assistantMessages,
            toolCalls: 3,
            toolResults: 3,
          },
        }),
    ...(facts.skill === undefined
      ? {}
      : {
          resources: {
            packageVersion: '1.5.0',
            cwd: '/repo',
            access: 'read-only',
            profile: 'fixture',
            resources: [],
            invokedSkill: { name: facts.skill, path: `/skills/${facts.skill}/SKILL.md` },
            tools: [],
          },
        }),
  })
  return facts.previewUrls === undefined ? base : { ...base, previewUrls: [...facts.previewUrls] }
}

const snapshot = (records: readonly AttemptView[], agentsBlocked = false): WorkSnapshot => ({
  records,
  unavailable: [],
  agentsBlocked,
})

const view = (
  records: readonly AttemptView[],
  options: {
    readonly batchStart?: number
    readonly live?: ReadonlyMap<AttemptId, ChildLive>
    readonly quiet?: ReadonlyMap<AttemptId, QuietStatus>
    readonly agentsBlocked?: boolean
    readonly reactivationSuspended?: boolean
  } = {}
) =>
  workView({
    sessionId: 'session',
    snapshot: snapshot(records, options.agentsBlocked),
    live: options.live ?? new Map(),
    quiet: options.quiet ?? new Map(),
    batchStart: options.batchStart ?? 0,
    reactivationSuspended: options.reactivationSuspended ?? false,
  })

const ids = (built: ReturnType<typeof view>) => built.children.map(child => child.taskId)

await claim(
  'the batch holds active children and children that finished at or after the owner input, not earlier ones',
  () => {
    const records = [
      record({ index: 1, taskId: 'old', status: 'completed', completedAt: 90 }),
      record({ index: 2, taskId: 'running', startedAt: 50 }),
      record({ index: 3, taskId: 'waiting', status: 'waiting', startedAt: 60 }),
      record({ index: 4, taskId: 'fresh', status: 'failed', startedAt: 95, completedAt: 120 }),
      record({ index: 5, taskId: 'boundary', status: 'cancelled', completedAt: 100 }),
      record({ index: 6, taskId: 'lost', status: 'unknown', startedAt: 10 }),
      record({ index: 7, taskId: 'lost-now', status: 'unknown', startedAt: 110 }),
    ]
    assert.deepEqual(ids(view(records, { batchStart: 100 })), [
      'boundary',
      'running',
      'waiting',
      'fresh',
      'lost-now',
    ])
    assert.deepEqual(ids(view(records, { batchStart: 200 })), ['running', 'waiting'])
  }
)

await claim('children are ordered by start time, then id, whatever the snapshot order', () => {
  const records = [
    record({ index: 3, startedAt: 20 }),
    record({ index: 2, startedAt: 10 }),
    record({ index: 1, startedAt: 20 }),
  ]
  assert.deepEqual(ids(view(records)), ['task-2', 'task-1', 'task-3'])
  assert.deepEqual(view(records), view(records.toReversed()))
})

await claim(
  'turns come from live state while running and from the recorded assistant messages once settled; activity only while running',
  () => {
    const running = record({ index: 1, assistantMessages: 2, skill: 'arena' })
    const waiting = record({ index: 2, status: 'waiting', assistantMessages: 4 })
    const done = record({ index: 3, status: 'completed', completedAt: 9, assistantMessages: 7 })
    const fresh = record({ index: 4 })
    const tool: ChildLive = { turns: 5, activity: { kind: 'tool', name: 'read', target: 'a.md' } }
    const built = view([running, waiting, done, fresh], {
      live: new Map([
        [running.id, tool],
        [waiting.id, { turns: 6, activity: { kind: 'thinking' } }],
      ]),
    })
    assert.deepEqual(
      built.children.map(child => [child.taskId, child.turns, child.activity]),
      [
        ['task-1', 5, tool.activity],
        ['task-2', 6, undefined],
        ['task-3', 7, undefined],
        ['task-4', 0, undefined],
      ]
    )
    assert.equal(built.children[0]?.skill, 'arena')
  }
)

await claim('a failed child carries its terminal error', () => {
  const failed = record({
    index: 1,
    status: 'failed',
    completedAt: 3,
    error: 'Subscription quota exhausted',
  })
  assert.equal(view([failed]).children[0]?.error, 'Subscription quota exhausted')
})

await claim(
  'local commands are counted while active and never listed; blocks are reported as facts',
  () => {
    const built = view(
      [
        record({ index: 1, kind: 'process' }),
        record({ index: 2, kind: 'process', status: 'waiting' }),
        record({ index: 3, kind: 'process', status: 'completed', completedAt: 9 }),
        record({ index: 4 }),
      ],
      { agentsBlocked: true, reactivationSuspended: true }
    )
    assert.deepEqual(ids(built), ['task-4'])
    assert.deepEqual(built.commands, { running: 2, quiet: [] })
    assert.deepEqual(built.blocks, { agentsBlocked: true, reactivationSuspended: true })
  }
)

await claim(
  'quiet commands list active commands in start order with task key and quiet-since time; settled ones drop out',
  () => {
    const first = record({ index: 1, kind: 'process', taskId: 'tests', startedAt: 20 })
    const second = record({ index: 2, kind: 'process', taskId: 'build', startedAt: 10 })
    const settled = record({
      index: 3,
      kind: 'process',
      taskId: 'done',
      status: 'completed',
      completedAt: 30,
    })
    const loud = record({ index: 4, kind: 'process', taskId: 'server', startedAt: 5 })
    const built = view([first, second, settled, loud], {
      quiet: new Map([
        [first.id, { since: 500, status: 'net' }],
        [second.id, { since: 400, status: 'idle' }],
        [settled.id, { since: 300, status: 'busy' }],
      ]),
    })
    assert.deepEqual(built.commands, {
      running: 3,
      quiet: [
        { id: second.id, taskId: 'build', since: 400, status: 'idle' },
        { id: first.id, taskId: 'tests', since: 500, status: 'net' },
      ],
    })
  }
)

await claim(
  'active commands with previewUrls project into commands.previews in start order; settled and empty ones are omitted',
  () => {
    const second = record({
      index: 1,
      kind: 'process',
      taskId: 'web',
      startedAt: 20,
      previewUrls: ['http://127.0.0.1:5173'],
    })
    const first = record({
      index: 2,
      kind: 'process',
      taskId: 'api',
      startedAt: 10,
      previewUrls: ['http://127.0.0.1:4000', 'http://127.0.0.1:4001'],
    })
    const done = record({
      index: 3,
      kind: 'process',
      taskId: 'stopped',
      status: 'completed',
      completedAt: 30,
      previewUrls: ['http://127.0.0.1:9999'],
    })
    const noPreview = record({
      index: 4,
      kind: 'process',
      taskId: 'worker',
      startedAt: 5,
      previewUrls: [],
    })
    const built = view([second, first, done, noPreview])
    assert.deepEqual(decodeWorkView(built), built)
    assert.deepEqual(built.commands.previews, [
      { id: first.id, taskId: 'api', urls: ['http://127.0.0.1:4000', 'http://127.0.0.1:4001'] },
      { id: second.id, taskId: 'web', urls: ['http://127.0.0.1:5173'] },
    ])
    assert.equal('previews' in view([done, noPreview]).commands, false)
  }
)

await claim(
  'WorkView carries structured facts with no ANSI escapes or Nerd Font private-use glyphs',
  () => {
    const built = view(
      [
        record({ index: 1, assistantMessages: 2, skill: 'arena' }),
        record({ index: 2, kind: 'process', taskId: 'tests', startedAt: 20 }),
        record({ index: 3, status: 'failed', completedAt: 5, error: 'Timed out' }),
        record({ index: 4 }),
        record({ index: 5 }),
        record({ index: 6 }),
        record({ index: 7 }),
      ],
      {
        live: new Map([
          [
            record({ index: 1 }).id,
            { turns: 3, activity: { kind: 'tool', name: 'read', target: 'a.md' } },
          ],
          [record({ index: 4 }).id, { turns: 1, activity: { kind: 'tool', name: 'ls' } }],
          [record({ index: 5 }).id, { turns: 1, activity: { kind: 'thinking' } }],
          [record({ index: 6 }).id, { turns: 1, activity: { kind: 'writing' } }],
          [
            record({ index: 7 }).id,
            { turns: 2, activity: { kind: 'retrying', message: 'rate limited' } },
          ],
        ]),
        quiet: new Map([
          [record({ index: 2, kind: 'process' }).id, { since: 500, status: 'idle' }],
        ]),
      }
    )
    assert.deepEqual(decodeWorkView(built), built)
    assert.deepEqual(decodeWorkView(emptyWorkView('session')), emptyWorkView('session'))
    assert.throws(
      () => decodeWorkView({ sessionId: 's', children: 'bad' }),
      /Expected array\s+at \["children"\]/
    )
    const serialized = JSON.stringify(built)
    assert.doesNotMatch(serialized, /\\u001b/)
    assert.doesNotMatch(serialized, /\p{Co}/u)
  }
)

await claim('the empty view has no children, no commands and no blocks', () => {
  assert.deepEqual(emptyWorkView('session'), view([]))
  assert.deepEqual(emptyWorkView('session'), {
    sessionId: 'session',
    children: [],
    commands: { running: 0, quiet: [] },
    blocks: { agentsBlocked: false, reactivationSuspended: false },
  })
})

const makeVirtualClock = () => {
  let current = 1000
  let nextId = 0
  const timers = new Map<number, { readonly at: number; readonly run: () => void }>()
  const clock: ViewClock = {
    now: () => current,
    schedule: (run, delayMs) => {
      const id = ++nextId
      timers.set(id, { at: current + Math.max(0, delayMs), run })
      return () => {
        timers.delete(id)
      }
    },
  }
  const advanceTo = (target: number): void => {
    for (;;) {
      let next: { readonly id: number; readonly at: number; readonly run: () => void } | undefined
      for (const [id, timer] of timers) {
        if (timer.at > target) continue
        if (next === undefined || timer.at < next.at || (timer.at === next.at && id < next.id))
          next = { id, ...timer }
      }
      if (next === undefined) break
      timers.delete(next.id)
      current = next.at
      next.run()
    }
    current = target
  }
  return { clock, now: () => current, pending: () => timers.size, advanceTo }
}

await claim(
  'synchronous view emitter deduplicates unchanged views, throttles bursts, handles hasUI/setBatchStart/close, and resets error notification after recovery',
  () => {
    const timer = makeVirtualClock()
    const worker = record({ index: 1, taskId: 'worker-1', startedAt: 10 })
    const oldDone = record({
      index: 3,
      taskId: 'old-done',
      status: 'completed',
      startedAt: 5,
      completedAt: 500,
    })
    const cmd = record({ index: 2, kind: 'process', taskId: 'build', startedAt: 20 })
    let currentSnapshot = snapshot([worker, cmd])
    let failRead = false
    let uiAvailable = true
    let state: WorkViewState = {
      live: new Map(),
      quiet: new Map(),
      liveVersion: 0,
      quietVersion: 0,
    }
    let suspended = false
    const emitted: { readonly at: number; readonly view: WorkView }[] = []
    const errors: unknown[] = []
    const emitter = makeWorkViewEmitter({
      sessionId: () => 'session',
      hasUI: () => uiAvailable,
      readSnapshot: () => {
        if (failRead) throw new Error('db busy')
        return currentSnapshot
      },
      readState: () => state,
      reactivationSuspended: () => suspended,
      emit: nextView => emitted.push({ at: timer.now(), view: nextView }),
      onError: cause => errors.push(cause),
      clock: timer.clock,
    })

    emitter.schedule()
    timer.advanceTo(1000)
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0]?.view.children[0]?.turns, 0)

    timer.advanceTo(1025)
    state = {
      ...state,
      live: new Map([
        [worker.id, { turns: 1, activity: { kind: 'tool', name: 'read', target: 'a.ts' } }],
      ]),
      liveVersion: 1,
    }
    emitter.schedule()
    timer.advanceTo(1060)
    emitter.schedule()
    assert.equal(emitted.length, 1)
    timer.advanceTo(1100)
    assert.equal(emitted.length, 2)
    assert.equal(emitted[1]?.at, 1100)
    assert.deepEqual(emitted[1]?.view.children[0]?.activity, {
      kind: 'tool',
      name: 'read',
      target: 'a.ts',
    })

    emitter.schedule()
    timer.advanceTo(1200)
    assert.equal(emitted.length, 2)

    state = {
      ...state,
      quiet: new Map([[cmd.id, { since: 1150, status: 'busy' }]]),
      quietVersion: 1,
    }
    suspended = true
    emitter.schedule()
    timer.advanceTo(1300)
    assert.equal(emitted.length, 3)
    assert.equal(emitted[2]?.view.commands.quiet.length, 1)
    assert.equal(emitted[2]?.view.blocks.reactivationSuspended, true)

    state = {
      ...state,
      quietVersion: 2,
    }
    emitter.schedule()
    timer.advanceTo(1400)
    assert.equal(emitted.length, 4)

    failRead = true
    emitter.schedule()
    timer.advanceTo(1500)
    emitter.schedule()
    timer.advanceTo(1600)
    assert.equal(errors.length, 1)

    failRead = false
    currentSnapshot = snapshot([worker, cmd])
    emitter.schedule()
    timer.advanceTo(1700)
    assert.equal(emitted.length, 4)

    failRead = true
    emitter.schedule()
    timer.advanceTo(1800)
    assert.equal(errors.length, 2, 'recovery resets failureNotified so subsequent errors report')

    failRead = false
    currentSnapshot = snapshot([oldDone, worker, cmd])
    emitter.setBatchStart(400)
    emitter.schedule()
    timer.advanceTo(1900)
    assert.equal(emitted.length, 5)
    assert.deepEqual(
      emitted[4]?.view.children.map(child => child.taskId),
      ['old-done', 'worker-1']
    )

    emitter.setBatchStart(600)
    emitter.schedule()
    timer.advanceTo(2000)
    assert.equal(emitted.length, 6)
    assert.deepEqual(
      emitted[5]?.view.children.map(child => child.taskId),
      ['worker-1']
    )

    emitter.schedule()
    assert.equal(timer.pending(), 1)
    emitter.close('session')
    assert.equal(timer.pending(), 0, 'close cancels pending timer')
    assert.equal(emitted.length, 7)
    assert.deepEqual(emitted[6]?.view, emptyWorkView('session'))

    emitter.schedule()
    timer.advanceTo(2100)
    assert.equal(emitted.length, 8, 'close clears dedup cache so identical views re-emit')

    uiAvailable = false
    emitter.schedule()
    assert.equal(timer.pending(), 0)
    emitter.close('session')
    assert.equal(emitted.length, 8, 'hasUI false suppresses both scheduled and close emissions')
  }
)

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
