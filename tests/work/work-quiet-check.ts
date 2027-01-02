import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as TestClock from 'effect/testing/TestClock'
import { makeBashQuietMonitor } from '../../src/core/bash-quiet.ts'
import type { BashQuietCommand, BashQuietObservation } from '../../src/core/quiet.ts'
import type { ProcessFamilyInspection } from '../../src/core/process-family.ts'
import { makeLocalQuietShell } from '../../src/workspace/shell.ts'
import { asAttemptId } from '../../src/work/domain.ts'
import {
  cacheWarm,
  cacheWarmFromSession,
  classifyQuietActivity,
  extractRedirectTargets,
  formatQuietActivityLabel,
  makeActivityTracker,
  makeOutputFileTracker,
  makeQuietLedger,
  QUIET_AFTER_MS,
  readOutputFileTails,
  wakesForQuiet,
  watchQuiet,
} from '../../src/work/quiet.ts'
import { IN_MEMORY_POLL, waitUntil } from '../wait.ts'
import { makeClaims } from '../workspace/workspace-check-support.ts'

const { claim, passed } = makeClaims()

const T0 = Date.parse('2026-11-14T12:00:00.000Z')
const at = (ms: number) => new Date(T0 + ms).toISOString()
const assistant = (ms: number) => ({
  type: 'message',
  timestamp: at(ms),
  message: { role: 'assistant' },
})
const user = (ms: number) => ({ type: 'message', timestamp: at(ms), message: { role: 'user' } })
const usage = (ms: number) => ({ type: 'usage', timestamp: at(ms) })
const custom = (ms: number) => ({ type: 'custom_message', timestamp: at(ms) })

await claim(
  'the cache is warm until five minutes after the last assistant message or usage entry: 4:59 is warm, 5:00 is cold',
  () => {
    const branch = [user(-1000), assistant(0)]
    assert.equal(cacheWarm(branch, T0 + 299_000), true)
    assert.equal(cacheWarm(branch, T0 + 300_000), false)
    assert.equal(cacheWarm([], T0), false, 'no request means cold')
    assert.equal(
      cacheWarm([user(0), custom(10)], T0 + 20),
      false,
      'user and custom entries are not requests'
    )
    assert.equal(
      cacheWarm([assistant(0), user(250_000), custom(260_000)], T0 + 300_000),
      false,
      'a later user or custom entry does not refresh the cache'
    )
    const warmed = [assistant(0), usage(240_000)]
    assert.equal(cacheWarm(warmed, T0 + 400_000), true, 'a cache warming usage entry is a request')
    assert.equal(cacheWarm(warmed, T0 + 540_000), false)

    assert.equal(
      cacheWarmFromSession({ getBranch: () => warmed }, T0 + 400_000),
      true,
      'falls back to getBranch when leaf/entry accessors are absent'
    )
    const nodes = new Map<
      string,
      {
        readonly id: string
        readonly parentId: string | null
        readonly type: string
        readonly timestamp: string
        readonly message?: { readonly role: string }
      }
    >([
      ['n1', { id: 'n1', parentId: null, ...assistant(0) }],
      ['n2', { id: 'n2', parentId: 'n1', type: 'usage', timestamp: 'not-a-timestamp' }],
      ['n3', { id: 'n3', parentId: 'n2', ...user(100_000) }],
    ])
    const leafSession = {
      getBranch: () => {
        throw new Error('leaf walk must not call getBranch')
      },
      getLeafEntry: () => nodes.get('n3'),
      getEntry: (id: string) => nodes.get(id),
    }
    assert.equal(cacheWarmFromSession(leafSession, T0 + 299_000), true)
    assert.equal(cacheWarmFromSession(leafSession, T0 + 300_000), false)
  }
)

await claim('a resting lead wakes only when idle, warm and allowed to continue', () => {
  const base = { streaming: false, idle: true, warm: true, canReactivate: true }
  assert.equal(wakesForQuiet(base), true)
  assert.equal(wakesForQuiet({ ...base, streaming: true }), false)
  assert.equal(wakesForQuiet({ ...base, idle: false }), false)
  assert.equal(wakesForQuiet({ ...base, warm: false }), false)
  assert.equal(wakesForQuiet({ ...base, canReactivate: false }), false)
})

await claim(
  'extractRedirectTargets finds static stdout/stderr redirects, nested shell scripts and tee targets, and skips /dev, fd duplications, fd >= 3 and dynamic expansions',
  () => {
    const cwd = '/work/repo'
    assert.deepEqual(extractRedirectTargets('node script.ts > run.log 2>&1', cwd), [
      resolve(cwd, 'run.log'),
    ])
    assert.deepEqual(
      extractRedirectTargets(
        "sh -c 'while :; do date >> /tmp/quiet-probe.log; sleep 1; done'",
        cwd
      ),
      ['/tmp/quiet-probe.log']
    )
    assert.deepEqual(extractRedirectTargets(`bash -lc "make 1>'out dir/a.log' 2>>err.log"`, cwd), [
      resolve(cwd, 'out dir/a.log'),
      resolve(cwd, 'err.log'),
    ])
    assert.deepEqual(extractRedirectTargets('cmd >| forced.log && cmd2 &> both.log', cwd), [
      resolve(cwd, 'forced.log'),
      resolve(cwd, 'both.log'),
    ])
    assert.deepEqual(extractRedirectTargets('cmd | tee -a -- first.log second.log -', cwd), [
      resolve(cwd, 'first.log'),
      resolve(cwd, 'second.log'),
    ])
    assert.deepEqual(extractRedirectTargets('cd sub && make > build.log 2>&1', cwd), [
      resolve(cwd, 'sub/build.log'),
    ])
    assert.deepEqual(
      extractRedirectTargets(
        'cmd > /dev/null 2>&1; cmd2 3>fd3.log; cmd3 > "$LOG"; cmd4 > /tmp/*.log',
        cwd
      ),
      []
    )
    assert.deepEqual(extractRedirectTargets(`node -e 'const x = a > b ? 1 : 0'`, cwd), [])
  }
)

const familyOf = (
  processes: ProcessFamilyInspection['processes'],
  outputFiles: ProcessFamilyInspection['outputFiles'] = []
): ProcessFamilyInspection => ({ processes, outputFiles })

const SECOND_NS = 1_000_000_000

const proc = (
  pid: number,
  parent: number,
  name: string,
  cpuSeconds: number,
  io: { readonly readBytes?: number; readonly writeBytes?: number; readonly sockets?: number } = {}
): ProcessFamilyInspection['processes'][number] => ({
  pid,
  parent,
  group: 10,
  birth: `100.${String(pid).padStart(6, '0')}`,
  name,
  cpuNs: cpuSeconds * SECOND_NS,
  readBytes: io.readBytes ?? 0,
  writeBytes: io.writeBytes ?? 0,
  networkSockets: io.sockets ?? 0,
})

await claim(
  'makeActivityTracker accumulates quiet-window CPU and I/O deltas, does not double-count a child reaped by a live parent and keeps the quiet-window CPU of exited ancestors',
  () => {
    const tracker = makeActivityTracker()
    assert.equal(tracker.snapshot(), undefined)

    tracker.reset(
      familyOf([
        proc(10, 1, 'bash', 1, { readBytes: 100, writeBytes: 200 }),
        proc(20, 10, 'node', 5, { readBytes: 1000, writeBytes: 2000, sockets: 1 }),
      ])
    )
    assert.deepEqual(tracker.snapshot(), {
      processCount: 2,
      processes: ['bash', 'node'],
      cpuSeconds: 0,
      readBytes: 0,
      writeBytes: 0,
      networkSockets: 1,
    })

    tracker.record(
      familyOf([
        proc(10, 1, 'bash', 1.5, { readBytes: 150, writeBytes: 300 }),
        proc(20, 10, 'node', 7, { readBytes: 1500, writeBytes: 3500, sockets: 2 }),
      ])
    )
    assert.deepEqual(tracker.snapshot(), {
      processCount: 2,
      processes: ['bash', 'node'],
      cpuSeconds: 2.5,
      readBytes: 550,
      writeBytes: 1600,
      networkSockets: 2,
    })

    const bashSelfSeconds = 2.5
    const reapedNodeSeconds = 7
    tracker.record(
      familyOf([
        proc(10, 1, 'bash', bashSelfSeconds + reapedNodeSeconds, {
          readBytes: 150,
          writeBytes: 300,
        }),
      ])
    )
    assert.deepEqual(tracker.snapshot(), {
      processCount: 1,
      processes: ['bash'],
      cpuSeconds: 3.5,
      readBytes: 550,
      writeBytes: 1600,
      networkSockets: 0,
    })

    tracker.reset(
      familyOf([proc(100, 1, 'bash', 2), proc(101, 100, 'sub', 4), proc(102, 101, 'grandchild', 0)])
    )
    tracker.record(
      familyOf([
        proc(100, 1, 'bash', 2.5),
        proc(101, 100, 'sub', 5),
        proc(102, 101, 'grandchild', 1),
      ])
    )
    const launchd = 1
    tracker.record(familyOf([proc(102, launchd, 'grandchild', 2)]))
    assert.deepEqual(tracker.snapshot(), {
      processCount: 1,
      processes: ['grandchild'],
      cpuSeconds: 3.5,
      readBytes: 0,
      writeBytes: 0,
      networkSockets: 0,
    })
  }
)

await claim(
  'makeOutputFileTracker excludes dev logs, activates static candidates only on change, detects mtime-only overwrites and caps reported files at 4 newest',
  () => {
    const tracker = makeOutputFileTracker({
      excludedKeys: new Set(['1:100']),
      candidates: [
        {
          path: '/tmp/untouched.log',
          initial: { dev: '1', ino: '200', size: 10, mtimeNs: '1000' },
        },
        {
          path: '/tmp/overwrite.log',
          initial: { dev: '1', ino: '201', size: 29, mtimeNs: '1000' },
        },
      ],
    })
    assert.equal(
      tracker.update({
        liveFiles: [{ path: '/dev-log/stdout', dev: '1', ino: '100', size: 50, mtimeNs: '2000' }],
        stattedCandidates: [
          {
            path: '/tmp/untouched.log',
            stamp: { dev: '1', ino: '200', size: 10, mtimeNs: '1000' },
          },
          {
            path: '/tmp/overwrite.log',
            stamp: { dev: '1', ino: '201', size: 29, mtimeNs: '1000' },
          },
        ],
        stattedTracked: [],
        now: 100,
        baseline: false,
      }),
      false
    )
    assert.deepEqual(tracker.recentFiles(), [])

    assert.equal(
      tracker.update({
        liveFiles: [],
        stattedCandidates: [
          {
            path: '/tmp/untouched.log',
            stamp: { dev: '1', ino: '200', size: 10, mtimeNs: '1000' },
          },
          {
            path: '/tmp/overwrite.log',
            stamp: { dev: '1', ino: '201', size: 29, mtimeNs: '2000' },
          },
        ],
        stattedTracked: [],
        now: 200,
        baseline: false,
      }),
      true,
      'fixed-size overwrite with new mtimeNs counts as output'
    )
    assert.deepEqual(
      tracker.recentFiles().map(file => file.path),
      ['/tmp/overwrite.log']
    )

    for (let index = 1; index <= 5; index += 1) {
      tracker.update({
        liveFiles: [
          {
            path: `/tmp/f${index}.log`,
            dev: '1',
            ino: String(300 + index),
            size: index * 10,
            mtimeNs: String(3000 + index),
          },
        ],
        stattedCandidates: [],
        stattedTracked: [],
        now: 300 + index,
        baseline: false,
      })
    }
    assert.deepEqual(
      tracker.recentFiles().map(file => file.path),
      ['/tmp/f5.log', '/tmp/f4.log', '/tmp/f3.log', '/tmp/f2.log']
    )

    assert.equal(
      tracker.update({
        liveFiles: [{ path: '/tmp/f5.log', dev: '1', ino: '305', size: 50, mtimeNs: '3005' }],
        stattedCandidates: [],
        stattedTracked: [
          { path: '/tmp/f5.log', stamp: { dev: '1', ino: '305', size: 60, mtimeNs: '3010' } },
        ],
        now: 400,
        baseline: false,
      }),
      true
    )
    assert.equal(
      tracker.update({
        liveFiles: [{ path: '/tmp/f5.log', dev: '1', ino: '305', size: 60, mtimeNs: '3010' }],
        stattedCandidates: [],
        stattedTracked: [
          { path: '/tmp/f5.log', stamp: { dev: '1', ino: '305', size: 60, mtimeNs: '3010' } },
        ],
        now: 405,
        baseline: false,
      }),
      false,
      'newer stattedTracked stamp is not overwritten by older liveFiles from the same tick'
    )

    assert.equal(
      tracker.update({
        liveFiles: [],
        stattedCandidates: [],
        stattedTracked: [
          { path: '/tmp/f5.log', stamp: { dev: '1', ino: '999', size: 5, mtimeNs: '4000' } },
        ],
        now: 410,
        baseline: false,
      }),
      true,
      'inode replacement at an existing tracked path counts as output'
    )

    const evictTracker = makeOutputFileTracker({ excludedKeys: new Set(), candidates: [] })
    for (let index = 0; index < 70; index += 1) {
      evictTracker.update({
        liveFiles: [
          {
            path: `/tmp/evict-${index}.log`,
            dev: '2',
            ino: String(1000 + index),
            size: 10,
            mtimeNs: String(1000 + index),
          },
        ],
        stattedCandidates: [],
        stattedTracked: [],
        now: 1000 + index,
        baseline: false,
      })
    }
    assert.equal(evictTracker.pathsToStat().tracked.length, 64)
    assert.equal(evictTracker.pathsToStat().tracked.includes('/tmp/evict-0.log'), false)
    assert.equal(evictTracker.pathsToStat().tracked.includes('/tmp/evict-69.log'), true)
  }
)

await claim(
  'readOutputFileTails reads bounded redacted UTF-8 tails, omits binary or empty tails, never follows a symlink or blocks on a FIFO and handles missing files gracefully',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dev-quiet-tails-'))
    try {
      const secretPath = join(dir, 'secret.log')
      const binaryPath = join(dir, 'binary.bin')
      const emptyPath = join(dir, 'empty.log')
      const longPath = join(dir, 'long.log')
      const missingPath = join(dir, 'missing.log')
      writeFileSync(secretPath, 'token sk-abcdefghijklmnop\nstep 2\n')
      writeFileSync(binaryPath, Buffer.from([0x61, 0x00, 0x62]))
      writeFileSync(emptyPath, '')
      writeFileSync(longPath, `${'a'.repeat(10_000)}END`)
      const linkPath = join(dir, 'link.log')
      const fifoPath = join(dir, 'fifo.log')
      symlinkSync(secretPath, linkPath)
      execFileSync('mkfifo', [fifoPath])

      const tails = await Effect.runPromise(
        readOutputFileTails([
          { path: secretPath, dev: '1', ino: '1', size: 1, mtimeNs: '1', lastChangedAt: 5 },
          { path: binaryPath, dev: '1', ino: '2', size: 3, mtimeNs: '1', lastChangedAt: 4 },
          { path: emptyPath, dev: '1', ino: '3', size: 0, mtimeNs: '1', lastChangedAt: 3 },
          { path: longPath, dev: '1', ino: '4', size: 10_003, mtimeNs: '1', lastChangedAt: 2 },
          { path: missingPath, dev: '1', ino: '5', size: 42, mtimeNs: '1', lastChangedAt: 1 },
          { path: linkPath, dev: '1', ino: '6', size: 7, mtimeNs: '1', lastChangedAt: 0 },
          { path: fifoPath, dev: '1', ino: '7', size: 0, mtimeNs: '1', lastChangedAt: 0 },
        ])
      )
      assert.equal(tails[0]?.tail, 'token [redacted]\nstep 2\n')
      assert.equal(tails[0]?.truncated, undefined)
      assert.deepEqual(tails[1], { path: binaryPath, sizeBytes: 3 })
      assert.deepEqual(tails[2], { path: emptyPath, sizeBytes: 0 })
      assert.equal(tails[3]?.truncated, true)
      assert.ok(tails[3]?.tail?.endsWith('END'))
      assert.deepEqual(tails[4], { path: missingPath, sizeBytes: 42 })
      assert.deepEqual(tails[5], { path: linkPath, sizeBytes: 7 })
      assert.deepEqual(tails[6], { path: fifoPath, sizeBytes: 0 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

const advance = (seconds: number) => TestClock.adjust(`${seconds} seconds`)

const watched = Effect.gen(function* () {
  let size = 0
  let lastSize = 0
  let cpuSeconds = 0
  let familyAvailable = true
  let active = true
  const events: string[] = []
  const activity = makeActivityTracker()
  const fiber = yield* Effect.forkChild(
    watchQuiet({
      poll: baseline =>
        Effect.sync(() => {
          const outputChanged = !baseline && size !== lastSize
          lastSize = size
          return {
            outputChanged,
            ...(familyAvailable ? { family: familyOf([proc(42, 1, 'node', cpuSeconds)]) } : {}),
          }
        }),
      active: () => active,
      quietAfterMs: QUIET_AFTER_MS,
      activity,
      onQuiet: since =>
        events.push(`quiet since ${since / 1000}s cpu=${activity.snapshot()?.cpuSeconds}`),
      onResumed: () => events.push('resumed'),
    })
  )
  yield* Effect.yieldNow
  cpuSeconds = 60
  yield* advance(60)
  familyAvailable = false
  yield* advance(55)
  const beforeThreshold = [...events]
  familyAvailable = true
  cpuSeconds = 120
  yield* advance(5)
  const atThreshold = [...events]
  yield* advance(300)
  const stillQuiet = [...events]
  size = 10
  yield* advance(5)
  const resumed = [...events]
  yield* advance(115)
  const beforeSecond = [...events]
  yield* advance(5)
  const second = [...events]
  size = 20
  yield* advance(60)
  size = 30
  yield* advance(60)
  size = 40
  yield* advance(60)
  const busy = [...events]
  active = false
  yield* advance(5)
  yield* Fiber.join(fiber)
  return { beforeThreshold, atThreshold, stillQuiet, resumed, beforeSecond, second, busy }
}).pipe(Effect.provide(TestClock.layer()))

await claim(
  'detection on the test clock: nothing before two minutes, one event at the threshold with quiet-window CPU, output resets the episode and CPU baseline, a later silence raises a new one, and steady output never does',
  async () => {
    const seen = await Effect.runPromise(watched)
    assert.deepEqual(seen.beforeThreshold, [])
    assert.deepEqual(seen.atThreshold, ['quiet since 0s cpu=120'])
    assert.deepEqual(seen.stillQuiet, seen.atThreshold, 'one event per silence')
    assert.deepEqual(seen.resumed, ['quiet since 0s cpu=120', 'resumed'])
    assert.deepEqual(seen.beforeSecond, seen.resumed)
    assert.deepEqual(seen.second, ['quiet since 0s cpu=120', 'resumed', 'quiet since 425s cpu=0'])
    assert.deepEqual(seen.busy, [...seen.second, 'resumed'])
  }
)

const A = asAttemptId('00000000-0000-0000-0000-000000000001')
const B = asAttemptId('00000000-0000-0000-0000-000000000002')

await claim(
  'a notice invalidated while its message is built is omitted, for a run start and for a boundary, and spends no allowance',
  () => {
    const ledger = makeQuietLedger()
    const a = ledger.quiet(A, 'tests', 1)
    const b = ledger.quiet(B, 'build', 2)
    assert.deepEqual(ledger.takeForRun(), [
      [A, a],
      [B, b],
    ])
    ledger.invalidate(A)
    assert.equal(ledger.include(A, a), false)
    assert.equal(ledger.include(B, b), true)
    const again = ledger.quiet(A, 'tests', 9)
    assert.equal(again.reach, 'model', 'an omitted notice spends no allowance')
    assert.deepEqual(ledger.takeForBoundary(), [[A, again]])
    ledger.invalidate(A)
    assert.equal(ledger.include(A, again), false)
    assert.equal(ledger.quiet(A, 'tests', 20).reach, 'model')
  }
)

await claim(
  'a notice whose inspection fails is held again; an attempt with a send in flight is neither offered nor taken by a run',
  () => {
    const ledger = makeQuietLedger()
    const a = ledger.quiet(A, 'tests', 1)
    ledger.takeForRun()
    ledger.restore(A, a)
    assert.deepEqual(ledger.held(), [[A, a]])
    assert.equal(ledger.forModel(A), a)

    ledger.reserve(A, a)
    ledger.begin(A)
    ledger.invalidate(A)
    const newer = ledger.quiet(A, 'tests', 7)
    assert.equal(ledger.forModel(A), undefined)
    assert.deepEqual(ledger.takeForRun(), [])
    assert.deepEqual(ledger.held(), [[A, newer]], 'the run keeps it for after the send')
  }
)

await claim(
  'a run start drops notices meant only for the user while a boundary leaves them for the program status',
  () => {
    const ledger = makeQuietLedger()
    const a = ledger.quiet(A, 'tests', 1)
    ledger.takeForRun()
    assert.equal(ledger.include(A, a), true)
    const later = ledger.quiet(A, 'tests', 5)
    assert.equal(later.reach, 'user')
    const b = ledger.quiet(B, 'build', 6)
    assert.deepEqual(ledger.takeForBoundary(), [[B, b]])
    assert.deepEqual(ledger.held(), [[A, later]])
    assert.deepEqual(ledger.takeForRun(), [])
    assert.deepEqual(ledger.held(), [])
  }
)

await claim(
  'acknowledge restores on failed delivery and downgrades a newer held notice to user-only when delivery reached the model',
  () => {
    const ledger = makeQuietLedger()
    const first = ledger.quiet(A, 'tests', 1)
    ledger.reserve(A, first)
    ledger.begin(A)
    ledger.acknowledge(A, first, false)
    assert.deepEqual(ledger.held(), [[A, first]])
    assert.equal(ledger.forModel(A), first)

    ledger.reserve(A, first)
    ledger.begin(A)
    const newer = ledger.quiet(A, 'tests', 5)
    assert.equal(newer.reach, 'model')
    ledger.acknowledge(A, first, true)
    assert.deepEqual(ledger.held(), [[A, { taskId: 'tests', since: 5, reach: 'user' }]])
    assert.equal(ledger.forModel(A), undefined)
  }
)

await claim(
  'classifyQuietActivity and formatQuietActivityLabel distinguish parked, network-parked, busy, and unknown',
  () => {
    assert.equal(classifyQuietActivity(undefined), 'unknown')
    assert.equal(formatQuietActivityLabel(undefined), undefined)
    const parked = {
      processCount: 1,
      processes: ['sleep'],
      cpuSeconds: 0,
      readBytes: 0,
      writeBytes: 0,
      networkSockets: 0,
    }
    assert.equal(classifyQuietActivity(parked), 'parked')
    assert.equal(formatQuietActivityLabel(parked), 'idle')
    const netParked = { ...parked, networkSockets: 2 }
    assert.equal(classifyQuietActivity(netParked), 'parked')
    assert.equal(formatQuietActivityLabel(netParked), 'idle · net')
    const busy = { ...parked, cpuSeconds: 4.2, writeBytes: 8192 }
    assert.equal(classifyQuietActivity(busy), 'busy')
    assert.equal(formatQuietActivityLabel(busy), 'busy · cpu 4.2s · io 8KB')
  }
)

await claim(
  'makeBashQuietMonitor arms lazily, tracks concurrent commands independently, and records observations on resume and finish',
  async () => {
    const armed: string[] = []
    const views: (readonly BashQuietCommand[])[] = []
    const observations: BashQuietObservation[] = []
    const monitor = makeBashQuietMonitor({
      armAfterMs: 40,
      quietAfterMs: 120,
      onArm: id => armed.push(id),
      onChange: commands => views.push(commands),
      onObservation: obs => observations.push(obs),
    })
    try {
      const fast = monitor.observer.track({
        id: 'fast-1',
        command: 'echo ok',
        cwd: process.cwd(),
        pid: () => undefined,
      })
      fast.onData()
      fast.finish('completed')
      assert.deepEqual(armed, [], 'fast bash commands never arm quiet observation')
      assert.equal(observations.length, 0)

      const slowA = monitor.observer.track({
        id: 'slow-a',
        command: 'npm run check',
        cwd: process.cwd(),
        pid: () => undefined,
      })
      const slowB = monitor.observer.track({
        id: 'slow-b',
        command: 'sleep 10',
        cwd: process.cwd(),
        pid: () => undefined,
      })
      await waitUntil(
        'both slow commands arm and enter quiet',
        () => monitor.quietCommands().length,
        count => count === 2,
        IN_MEMORY_POLL
      )
      assert.deepEqual(armed.toSorted(), ['slow-a', 'slow-b'])
      assert.deepEqual(
        monitor
          .quietCommands()
          .map(item => item.id)
          .toSorted(),
        ['slow-a', 'slow-b']
      )

      slowA.onData()
      await waitUntil(
        'slow-a resumes on output while slow-b stays quiet',
        () => monitor.quietCommands().map(item => item.id),
        ids => ids.length === 1 && ids[0] === 'slow-b',
        IN_MEMORY_POLL
      )
      assert.equal(observations.length, 1)
      assert.equal(observations[0]?.outcome, 'resumed')

      slowB.finish('cancelled')
      assert.deepEqual(monitor.quietCommands(), [])
      assert.equal(observations.length, 2)
      assert.equal(observations[1]?.outcome, 'cancelled')
      assert.ok(views.length >= 2)
      slowA.finish('completed')

      monitor.reset()
      const afterReset = monitor.observer.track({
        id: 'after-reset',
        command: 'sleep 5',
        cwd: process.cwd(),
        pid: () => undefined,
      })
      await waitUntil(
        'monitor keeps working after reset (session switch / reload)',
        () => monitor.quietCommands().map(item => item.id),
        ids => ids.length === 1 && ids[0] === 'after-reset',
        IN_MEMORY_POLL
      )
      afterReset.finish('completed')
      assert.deepEqual(monitor.quietCommands(), [])
    } finally {
      monitor.close()
    }
  }
)

await claim(
  'makeLocalQuietShell tracks real-PID quiet commands and cleans up on abort and timeout',
  async () => {
    const observations: BashQuietObservation[] = []
    const monitor = makeBashQuietMonitor({
      armAfterMs: 60,
      quietAfterMs: 180,
      onObservation: obs => observations.push(obs),
    })
    const localShell = makeLocalQuietShell()
    localShell.setQuietObserver(monitor.observer)
    try {
      const ok = await localShell.operations.exec('echo hello', process.cwd(), {
        onData: () => undefined,
      })
      assert.equal(ok.exitCode, 0)
      assert.equal(observations.length, 0)

      const controller = new AbortController()
      const running = localShell.operations.exec('echo ready; exec sleep 10', process.cwd(), {
        onData: () => undefined,
        signal: controller.signal,
      })
      await waitUntil(
        'localShell sleep enters quiet with real PID activity',
        () => monitor.quietCommands().length,
        count => count === 1,
        IN_MEMORY_POLL
      )
      assert.equal(monitor.quietCommands()[0]?.classification, 'parked')
      controller.abort()
      await assert.rejects(running, /aborted/)
      assert.deepEqual(monitor.quietCommands(), [])
      assert.equal(observations.at(-1)?.outcome, 'cancelled')
      assert.equal(observations.at(-1)?.classification, 'parked')

      const timedOut = localShell.operations.exec('echo ready; exec sleep 10', process.cwd(), {
        onData: () => undefined,
        timeout: 0.4,
      })
      await waitUntil(
        'localShell timed-out command enters quiet before timeout',
        () => monitor.quietCommands().length,
        count => count === 1,
        IN_MEMORY_POLL
      )
      await assert.rejects(timedOut, /timeout/i)
      assert.deepEqual(monitor.quietCommands(), [])
      assert.equal(observations.at(-1)?.outcome, 'timeout')
    } finally {
      localShell.setQuietObserver(undefined)
      monitor.close()
    }
  }
)

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
