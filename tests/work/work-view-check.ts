import assert from 'node:assert/strict'
import {
  asAttemptId,
  type AttemptId,
  type AttemptView,
  type ChildLive,
  decodeAttemptRecord,
  type WorkSnapshot,
  type WorkViewState,
} from '../../src/work-domain.ts'
import {
  decodeWorkView,
  emptyWorkView,
  makeWorkViewPublisher,
  VIEW_INTERVAL_MS,
  workView,
  type SnapshotFetchResult,
  type ViewClock,
  type WorkView,
} from '../../src/work-view.ts'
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
  readonly parent?: number
  readonly skill?: string
  readonly coordinator?: boolean
  readonly assistantMessages?: number
  readonly error?: string
}

const record = (facts: Facts): AttemptView =>
  decodeAttemptRecord({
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
      ...(facts.parent === undefined ? {} : { parent: attemptId(facts.parent) }),
    },
    ...(facts.kind === 'process' ? {} : { access: 'read-only' }),
    ...(facts.coordinator === true ? { coordinator: true } : {}),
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
    readonly quiet?: ReadonlyMap<AttemptId, number>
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
  'every parent in the view is itself in the view: a finished coordinator stays with its running leaf, and a missing parent is dropped',
  () => {
    const coordinator = record({
      index: 1,
      taskId: 'plan',
      coordinator: true,
      status: 'completed',
      completedAt: 5,
    })
    const leaf = record({ index: 2, taskId: 'leaf', parent: 1, startedAt: 6 })
    const orphan = record({ index: 3, taskId: 'orphan', parent: 9, startedAt: 7 })
    const built = view([coordinator, leaf, orphan], { batchStart: 100 })
    assert.deepEqual(
      built.children.map(child => [child.taskId, child.parent]),
      [
        ['plan', undefined],
        ['leaf', coordinator.id],
        ['orphan', undefined],
      ]
    )
    const present = new Set(built.children.map(child => child.id))
    for (const child of built.children)
      assert.ok(child.parent === undefined || present.has(child.parent))
    assert.equal(built.children[0]?.coordinator, true)
    assert.equal(built.children[1]?.coordinator, false)
  }
)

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
        [first.id, 500],
        [second.id, 400],
        [settled.id, 300],
      ]),
    })
    assert.deepEqual(built.commands, {
      running: 3,
      quiet: [
        { id: second.id, taskId: 'build', since: 400 },
        { id: first.id, taskId: 'tests', since: 500 },
      ],
    })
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
        quiet: new Map([[record({ index: 2, kind: 'process' }).id, 500]]),
      }
    )
    assert.deepEqual(decodeWorkView(built), built)
    assert.deepEqual(decodeWorkView(emptyWorkView('session')), emptyWorkView('session'))
    assert.throws(() => decodeWorkView({ sessionId: 's', children: 'bad' }))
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
  'warm live-only updates publish synchronously without redundant snapshot fetches, identical ticks emit nothing, and identical refreshed snapshots are deduplicated',
  () => {
    const timer = makeVirtualClock()
    const worker = record({ index: 1, taskId: 'worker-1', startedAt: 10 })
    const cmd = record({ index: 2, kind: 'process', taskId: 'build', startedAt: 20 })
    let currentSnapshot = snapshot([worker, cmd])
    let state: WorkViewState = {
      live: new Map(),
      quiet: new Map(),
      liveVersion: 0,
      quietVersion: 0,
    }
    let suspended = false
    let fetches = 0
    const emitted: WorkView[] = []
    const errors: unknown[] = []
    const publisher = makeWorkViewPublisher({
      sessionId: () => 'session',
      hasUI: () => true,
      readState: () => state,
      reactivationSuspended: () => suspended,
      fetchSnapshot: onDone => {
        fetches += 1
        onDone({ ok: true, snapshot: currentSnapshot })
      },
      emit: nextView => emitted.push(nextView),
      onError: cause => errors.push(cause),
      clock: timer.clock,
    })

    publisher.schedule(true)
    timer.advanceTo(1000)
    assert.equal(fetches, 1)
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0]?.children[0]?.turns, 0)

    state = {
      ...state,
      live: new Map([
        [worker.id, { turns: 1, activity: { kind: 'tool', name: 'read', target: 'a.ts' } }],
      ]),
      liveVersion: 1,
    }
    publisher.schedule(false)
    timer.advanceTo(1000 + VIEW_INTERVAL_MS)
    assert.equal(fetches, 1)
    assert.equal(emitted.length, 2)
    assert.deepEqual(emitted[1]?.children[0]?.activity, {
      kind: 'tool',
      name: 'read',
      target: 'a.ts',
    })

    publisher.schedule(false)
    timer.advanceTo(1000 + VIEW_INTERVAL_MS * 2)
    assert.equal(fetches, 1)
    assert.equal(emitted.length, 2)

    state = {
      ...state,
      quiet: new Map([[cmd.id, 1150]]),
      quietVersion: 1,
    }
    suspended = true
    publisher.schedule(false)
    timer.advanceTo(1000 + VIEW_INTERVAL_MS * 3)
    assert.equal(fetches, 1)
    assert.equal(emitted.length, 3)
    assert.equal(emitted[2]?.commands.quiet.length, 1)
    assert.equal(emitted[2]?.blocks.reactivationSuspended, true)

    currentSnapshot = snapshot([worker, cmd])
    publisher.schedule(true)
    timer.advanceTo(1000 + VIEW_INTERVAL_MS * 4)
    assert.equal(fetches, 2)
    assert.equal(emitted.length, 3)

    publisher.setBatchStart(1500)
    publisher.schedule(false)
    timer.advanceTo(1000 + VIEW_INTERVAL_MS * 5)
    assert.equal(fetches, 2)
    assert.equal(emitted.length, 3)
    assert.deepEqual(errors, [])
  }
)

await claim(
  'staggered bursts across multiple children coalesce onto the bounded view interval without back-to-back again publishes, and in-flight live updates are absorbed cleanly',
  () => {
    const timer = makeVirtualClock()
    const workers = [1, 2, 3, 4].map(index =>
      record({ index, taskId: `worker-${index}`, startedAt: index * 10 })
    )
    const currentSnapshot = snapshot(workers)
    let live = new Map<AttemptId, ChildLive>()
    let liveVersion = 0
    let fetches = 0
    const pendingFetches: ((result: SnapshotFetchResult) => void)[] = []
    const emitted: { readonly at: number; readonly view: WorkView }[] = []
    const errors: unknown[] = []
    const publisher = makeWorkViewPublisher({
      sessionId: () => 'session',
      hasUI: () => true,
      readState: () => ({ live, quiet: new Map(), liveVersion, quietVersion: 0 }),
      reactivationSuspended: () => false,
      fetchSnapshot: onDone => {
        fetches += 1
        pendingFetches.push(onDone)
      },
      emit: nextView => emitted.push({ at: timer.now(), view: nextView }),
      onError: cause => errors.push(cause),
      clock: timer.clock,
    })

    const updateChild = (index: number, turns: number, tool: string): void => {
      live = new Map(live)
      live.set(workers[index]!.id, { turns, activity: { kind: 'tool', name: tool } })
      liveVersion += 1
      publisher.schedule(false)
    }

    publisher.schedule(true)
    timer.advanceTo(1000)
    assert.equal(fetches, 1)
    const resolveInitial = pendingFetches.shift()
    assert.ok(resolveInitial !== undefined)
    updateChild(0, 1, 'read')
    resolveInitial({ ok: true, snapshot: currentSnapshot })
    assert.equal(
      timer.pending(),
      0,
      'in-flight live-only update should not schedule redundant tick'
    )
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0]?.view.children[0]?.turns, 1)

    timer.advanceTo(1025)
    updateChild(1, 1, 'grep')
    timer.advanceTo(1050)
    updateChild(2, 1, 'find')
    timer.advanceTo(1075)
    updateChild(3, 1, 'ls')
    assert.equal(emitted.length, 1)
    timer.advanceTo(1100)
    assert.equal(fetches, 1)
    assert.equal(emitted.length, 2)
    assert.equal(emitted[1]?.at, 1100)
    assert.deepEqual(
      emitted[1]?.view.children.map(child => child.turns),
      [1, 1, 1, 1]
    )

    timer.advanceTo(1120)
    updateChild(0, 2, 'edit')
    timer.advanceTo(1145)
    updateChild(1, 2, 'write')
    timer.advanceTo(1170)
    updateChild(2, 2, 'read')
    timer.advanceTo(1190)
    updateChild(3, 2, 'grep')
    timer.advanceTo(1200)
    assert.equal(fetches, 1)
    assert.equal(emitted.length, 3)
    assert.equal(emitted[2]?.at, 1200)
    assert.deepEqual(
      emitted[2]?.view.children.map(child => child.turns),
      [2, 2, 2, 2]
    )

    publisher.schedule(true)
    timer.advanceTo(1300)
    assert.equal(fetches, 2)
    const failFetch = pendingFetches.shift()
    assert.ok(failFetch !== undefined)
    failFetch({ ok: false, skipped: false, cause: new Error('db busy') })
    assert.equal(errors.length, 1)
    publisher.schedule(false)
    timer.advanceTo(1400)
    assert.equal(fetches, 3, 'failed refresh stays stale and retries snapshot fetch')
    const recoverFetch = pendingFetches.shift()
    assert.ok(recoverFetch !== undefined)
    recoverFetch({ ok: true, snapshot: currentSnapshot })
    assert.equal(emitted.length, 3, 'recovered identical snapshot emits no duplicate')

    publisher.schedule(true)
    timer.advanceTo(1500)
    assert.equal(fetches, 4)
    const skippedFetch = pendingFetches.shift()
    assert.ok(skippedFetch !== undefined)
    skippedFetch({ ok: false, skipped: true })
    assert.equal(errors.length, 1, 'skipped fetch does not notify an error')
    publisher.schedule(false)
    timer.advanceTo(1600)
    assert.equal(fetches, 5, 'skipped refresh stays stale and retries snapshot fetch')
    const afterSkipFetch = pendingFetches.shift()
    assert.ok(afterSkipFetch !== undefined)
    afterSkipFetch({ ok: true, snapshot: currentSnapshot })
    assert.equal(emitted.length, 3)
  }
)

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
