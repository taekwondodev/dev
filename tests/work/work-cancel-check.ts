import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import { makeClaims } from '../workspace/workspace-check-support.ts'
import { waitFor } from '../wait.ts'
import { assertStatus, openWorkFixture, script, settled } from './work-check-support.ts'
import { cancelLog, HOLD_CANCEL } from './work-child-model.ts'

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
      'concurrent cancellations of one attempt send its child one cancel message and settle it as cancelled',
      async () => {
        const started = await owner.delegate({
          taskId: 'repeated-cancel',
          prompt: `Repeated cancel\n${HOLD_CANCEL}\n${script([{ delayMs: 60_000, content: [{ type: 'text', text: 'slow reply' }] }])}`,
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
        assert.equal(record.protocolError, undefined)
        const file = cancelLog(fixture.dataHome, started.id)
        const signals = existsSync(file)
          ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length
          : 0
        assert.equal(signals, 1)
      }
    )
  } finally {
    await owner.close()
  }
  await claim(
    'an explicit stop between process spawn and the start message settles the attempt as cancelled with the stop reason',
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
      limitation: 'Offline scripted model in a real child process; no live credentials or model',
    },
    null,
    2
  )
)
