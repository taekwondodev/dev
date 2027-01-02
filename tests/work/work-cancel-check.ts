import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import { makeChildProcessTracker } from '../../src/work/pi-child.ts'
import { makeClaims } from '../workspace/workspace-check-support.ts'
import { waitFor } from '../wait.ts'
import { assertStatus, openWorkFixture, script, settled } from './work-check-support.ts'
import { cancelLog } from './work-child-model.ts'

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const { claim, passed } = makeClaims()
const fixture = await openWorkFixture('work-cancel')
try {
  const owner = fixture.openOwner()
  try {
    await claim(
      'normally exited commands complete regardless of exit code and retain their code in inspection and delivery',
      async () => {
        for (const exitCode of [0, 1, 7]) {
          const started = await owner.call(actions =>
            actions.startProcess({ taskId: `exit-${exitCode}`, command: `exit ${exitCode}` })
          )
          const outcome = await owner.outcome(started.id)
          assertStatus(outcome, 'completed')
          assert.equal(outcome.exitCode, exitCode)
          const inspected = await owner.call(actions => actions.inspect(started.id))
          assertStatus(inspected, 'completed')
          assert.equal(inspected.exitCode, exitCode)
          assert.equal(inspected.signal, null)
        }
      }
    )
    await claim('an unexpected signal termination remains failed', async () => {
      const started = await owner.call(actions =>
        actions.startProcess({ taskId: 'unexpected-signal', command: 'kill -TERM $$' })
      )
      const outcome = await owner.outcome(started.id)
      assertStatus(outcome, 'failed')
      assert.equal(outcome.exitCode, null)
      assert.equal(outcome.signal, 'SIGTERM')
    })
    await claim(
      'concurrent cancellations of one attempt both report it cancelled, abort its model request and settle it as cancelled without a protocol error',
      async () => {
        const started = await owner.delegate({
          taskId: 'repeated-cancel',
          prompt: `Repeated cancel\n${script([{ delayMs: 60_000, content: [{ type: 'text', text: 'slow reply' }] }])}`,
        })
        await waitFor('the child to request its model', () =>
          fixture.modelCalls().includes(started.id) ? true : undefined
        )
        const views = await owner.call(actions =>
          Effect.all([actions.cancel(started.id), actions.cancel(started.id)], {
            concurrency: 'unbounded',
          })
        )
        assert.deepEqual(
          views.map(view => view.status),
          ['cancelled', 'cancelled']
        )
        const record = await owner.attempt(
          'the cancelled child to settle',
          candidate => candidate.id === started.id,
          settled
        )
        assertStatus(record, 'cancelled')
        const file = cancelLog(fixture.dataHome, started.id)
        const signals = existsSync(file)
          ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length
          : 0
        assert.equal(signals, 1)
      }
    )
    await claim(
      'cancelling a process that ignores SIGTERM escalates to SIGKILL and settles as cancelled',
      async () => {
        const started = await owner.call(actions =>
          actions.startProcess({
            taskId: 'ignore-sigterm',
            command: String.raw`trap '' TERM; printf 'armed\n'; while :; do sleep 0.2; done`,
          })
        )
        await waitFor('the SIGTERM-ignoring process to arm its trap', async () => {
          const log = await owner.call(actions =>
            actions.readLog({ id: started.id, stream: 'stdout', offset: 0 })
          )
          return log.text?.includes('armed') ? true : undefined
        })
        const { pid } = await owner.call(actions => actions.inspect(started.id))
        assert.ok(pid !== undefined && isAlive(pid))
        const cancelled = await owner.call(actions => actions.cancel(started.id))
        assertStatus(cancelled, 'cancelled')
        assert.equal(isAlive(pid), false)
      }
    )
    await claim(
      'makeChildProcessTracker rejects invalid timeouts, enforces timeout and mid-flight abort, tracks multiple concurrent families, signals all, and refuses commands after stopNew',
      async () => {
        const tracker = makeChildProcessTracker()
        for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
          await assert.rejects(
            () =>
              tracker.operations.exec('true', fixture.repository, {
                onData: () => {},
                timeout: bad,
              }),
            /Invalid timeout/
          )
        }

        await assert.rejects(
          () =>
            tracker.operations.exec('sleep 10', fixture.repository, {
              onData: () => {},
              timeout: 0.2,
            }),
          /timeout:0\.2/
        )
        assert.deepEqual(await Effect.runPromise(tracker.snapshot), {
          processes: [],
          identityReused: false,
        })

        const abortController = new AbortController()
        const aborting = tracker.operations.exec('sleep 10', fixture.repository, {
          onData: () => {},
          signal: abortController.signal,
        })
        await waitFor('abort target tracked in snapshot', async () => {
          const snap = await Effect.runPromise(tracker.snapshot)
          return snap.processes.length > 0 ? snap : undefined
        })
        abortController.abort()
        await assert.rejects(aborting, /aborted/)
        assert.deepEqual(await Effect.runPromise(tracker.snapshot), {
          processes: [],
          identityReused: false,
        })

        const first = tracker.operations.exec('sleep 10', fixture.repository, { onData: () => {} })
        const second = tracker.operations.exec('sleep 10', fixture.repository, { onData: () => {} })
        const multiSnap = await waitFor('two concurrent families tracked in snapshot', async () => {
          const snap = await Effect.runPromise(tracker.snapshot)
          return snap.processes.length >= 2 ? snap : undefined
        })
        assert.equal(multiSnap.identityReused, false)
        const signalFailure = await Effect.runPromise(tracker.signalAll('SIGKILL'))
        assert.equal(signalFailure, undefined)
        const [firstExit, secondExit] = await Promise.all([first, second])
        assert.notEqual(firstExit.exitCode, 0)
        assert.notEqual(secondExit.exitCode, 0)
        assert.deepEqual(await Effect.runPromise(tracker.snapshot), {
          processes: [],
          identityReused: false,
        })

        tracker.stopNew()
        await assert.rejects(
          () => tracker.operations.exec('true', fixture.repository, { onData: () => {} }),
          /The shell is stopping/
        )
        const refusedGit = await Effect.runPromise(
          tracker.runGit(fixture.repository, ['status'], undefined)
        )
        assert.match(String(refusedGit.error), /The shell is stopping/)
      }
    )
  } finally {
    await owner.close()
  }
  await claim(
    'an explicit stop between agent start reporting and execution release settles the attempt as cancelled with the stop reason',
    async () => {
      const startedReached = await Effect.runPromise(Deferred.make<void>())
      const allowStarted = await Effect.runPromise(Deferred.make<void>())
      const pausedOwner = fixture.openOwner(undefined, base => ({
        ...base,
        reportExecution(grant, fact) {
          if (fact.kind !== 'started') return base.reportExecution(grant, fact)
          return base
            .reportExecution(grant, fact)
            .pipe(
              Effect.tap(() =>
                Deferred.succeed(startedReached, undefined).pipe(
                  Effect.andThen(Deferred.await(allowStarted))
                )
              )
            )
        },
      }))
      try {
        const launching = pausedOwner.delegate({
          taskId: 'stopped-mid-launch',
          prompt: `Stopped mid launch\n${script([{ delayMs: 60_000, content: [{ type: 'text', text: 'never' }] }])}`,
        })
        await Effect.runPromise(Deferred.await(startedReached))
        const interrupted = pausedOwner.call(actions => actions.interrupt('explicit stop'))
        await Effect.runPromise(Deferred.succeed(allowStarted, undefined))
        await assert.rejects(launching, /Launch no longer allowed/)
        await interrupted
        const record = await pausedOwner.attempt(
          'the mid-launch cancelled child to settle',
          candidate => candidate.owner.taskId === 'stopped-mid-launch',
          settled
        )
        assertStatus(record, 'cancelled')
        assert.equal(record.cancelReason, 'explicit stop')
        assert.equal(record.error, undefined)
        assert.ok(!fixture.modelCalls().includes(record.id), 'the child never reached the model')
      } finally {
        await Effect.runPromise(Deferred.succeed(allowStarted, undefined))
        await pausedOwner.close()
      }
    }
  )
} finally {
  await fixture.close()
}

console.log(
  JSON.stringify(
    {
      result: 'passed',
      checks: passed,
      limitation: 'Offline scripted model in-process; no live credentials or model',
    },
    null,
    2
  )
)
