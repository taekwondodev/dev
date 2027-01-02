import assert from 'node:assert/strict'
import { loadInstalledPi, makeClaims, toolCall } from '../workspace/workspace-check-support.ts'
import { openWorkFixture } from './work-check-support.ts'
import { holdsFor } from '../wait.ts'
import {
  delivered,
  launch,
  makeExtensionHelpers,
  modelEntries,
  readOutcomes,
  seen,
  text,
  toolResults,
  userTurn,
  type Lead,
  type LeadRequest,
} from './work-extension-support.ts'

const QUIET = 'dev/work-quiet'

const installed = await loadInstalledPi()
const { claim, passed } = makeClaims()
const fixture = await openWorkFixture('work-extension-quiet')
process.env.PI_CODING_AGENT_DIR = fixture.agentDir
const { gate, withLead } = makeExtensionHelpers(installed, fixture)

const QUIET_AFTER_MS = 500
const TICKING_QUIET_AFTER_MS = 1000
const BUSY_QUIET_AFTER_MS = 1200
const sentQuiet = (lead: Lead) => lead.customMessages(QUIET)
const quietIn = (request: LeadRequest): boolean =>
  JSON.stringify(request.context.messages).includes('Still running with no output')
const quietView = (lead: Lead, quiet: boolean, from = 0) =>
  lead.viewAt(
    quiet ? 'a quiet command' : 'no quiet command',
    view => view.commands.quiet.length > 0 === quiet,
    from
  )
const noRequestBeyond = (lead: Lead, count: number): Promise<void> =>
  holdsFor(
    `no request beyond ${count}`,
    QUIET_AFTER_MS * 2,
    () => lead.requests.length === count,
    50
  )

try {
  await Promise.all([
    claim(
      'a silent command wakes a resting lead on a warm cache once, with its runtime, quiet time and latest output',
      () =>
        withLead({ quietAfterMs: QUIET_AFTER_MS }, async lead => {
          const held = gate()
          const { run, next, started } = await launch(lead, 0, [
            `echo before-silence; ${held.command}`,
          ])
          const [attempt] = started
          assert.ok(attempt)
          next.reply(text('launched'))
          await run
          await lead.idle()
          const woken = await lead.request(2)
          assert.ok(quietIn(woken), seen(woken))
          const [notice] = sentQuiet(lead)
          assert.ok(notice !== undefined)
          const [entry] = modelEntries(String(notice.content)) as {
            id: string
            taskId: string
            stdout?: string
            quietSeconds: number
            runningSeconds: number
          }[]
          assert.ok(entry !== undefined)
          assert.equal(entry.id, attempt.id)
          assert.equal(entry.taskId, 'task-0-0')
          assert.ok(entry.stdout?.includes('before-silence'))
          assert.ok(entry.runningSeconds >= entry.quietSeconds)
          const [facts] = (
            notice.details as {
              quiet: {
                id: string
                taskId: string
                kind: string
                status: string
                since: number
                quietSeconds: number
                runningSeconds: number
                logs: { stream: string; text?: string }[]
              }[]
            }
          ).quiet
          assert.ok(facts !== undefined)
          assert.deepEqual(
            { id: facts.id, taskId: facts.taskId, kind: facts.kind, status: facts.status },
            { id: attempt.id, taskId: 'task-0-0', kind: 'process', status: 'running' }
          )
          assert.equal(facts.quietSeconds, entry.quietSeconds)
          assert.equal(facts.runningSeconds, entry.runningSeconds)
          assert.ok(Number.isFinite(facts.since) && facts.since <= Date.now())
          assert.ok(
            facts.logs.find(page => page.stream === 'stdout')?.text?.includes('before-silence')
          )
          woken.reply(text('keep waiting'))
          await lead.idle()
          assert.deepEqual(lead.work.restingState(), { state: 'working' })
          await noRequestBeyond(lead, 3)
          held.open()
          await readOutcomes(lead, 3, 1)
          assert.equal(sentQuiet(lead).length, 1)
          assert.deepEqual(delivered(lead), [attempt.id])
        })
    ),

    claim('a command that goes quiet during a run reaches that run at its next step', () =>
      withLead({ quietAfterMs: QUIET_AFTER_MS }, async lead => {
        const held = gate()
        const { run, next, from } = await launch(lead, 0, [held.command])
        let settled = false
        void run.then(() => {
          settled = true
        })
        await quietView(lead, true, from)
        next.reply(text('still working'))
        const continued = await lead.request(2)
        assert.ok(quietIn(continued), seen(continued))
        assert.equal(settled, false, 'the notice continued the same run')
        continued.reply(text('keep waiting'))
        await run
        await lead.idle()
        await noRequestBeyond(lead, 3)
        held.open()
        await readOutcomes(lead, 3, 1)
        assert.equal(sentQuiet(lead).length, 1)
      })
    ),

    claim(
      'a notice waiting for the next step is dropped when its command prints again before it',
      () =>
        withLead({ quietAfterMs: TICKING_QUIET_AFTER_MS }, async lead => {
          const first = gate()
          const second = gate()
          const ticking = `while [ ! -e '${second.path}' ]; do echo tick; sleep 0.05; done`
          const { run, next, from } = await launch(lead, 0, [`${first.command}; ${ticking}`])
          const quieted = await quietView(lead, true, from)
          first.open()
          await quietView(lead, false, quieted.index + 1)
          next.reply(text('still working'))
          await run
          await lead.idle()
          await noRequestBeyond(lead, 2)
          second.open()
          await readOutcomes(lead, 2, 1)
          assert.deepEqual(sentQuiet(lead), [])
          assert.ok(!lead.requests.some(quietIn))
        })
    ),
  ])

  await Promise.all([
    claim(
      'on a cold cache a quiet command starts no model request, reports blocked over working, and joins the next user turn',
      () =>
        withLead(
          { quietAfterMs: QUIET_AFTER_MS, now: () => Date.now() + 10 * 60 * 1000 },
          async lead => {
            const held = gate()
            const { run, next, from } = await launch(lead, 0, [held.command])
            next.reply(text('launched'))
            await run
            await lead.idle()
            await quietView(lead, true, from)
            await noRequestBeyond(lead, 2)
            assert.equal(lead.work.willReactivate(), true)
            assert.deepEqual(lead.work.restingState(), {
              state: 'blocked',
              message: 'Quiet command: task-0-0',
            })
            const turn = lead.session.prompt('what is happening?')
            const request = await lead.request(2)
            const messages = JSON.stringify(request.context.messages)
            assert.ok(messages.includes('what is happening?'))
            assert.ok(quietIn(request), messages)
            request.reply(text('a command is quiet'))
            await turn
            await lead.idle()
            assert.deepEqual(lead.work.restingState(), { state: 'working' })
            held.open()
            await readOutcomes(lead, 3, 1)
            assert.equal(sentQuiet(lead).length, 1)
          }
        )
    ),

    claim(
      'a later silence of a command that already reached the model is reported only to the user',
      () =>
        withLead({ quietAfterMs: QUIET_AFTER_MS }, async lead => {
          const first = gate()
          const second = gate()
          const { run, next, from } = await launch(lead, 0, [
            `${first.command}; echo resumed; ${second.command}`,
          ])
          next.reply(text('launched'))
          await run
          await lead.idle()
          const woken = await lead.request(2)
          assert.ok(quietIn(woken))
          woken.reply(text('keep waiting'))
          await lead.idle()
          const resumedFrom = lead.views.length
          first.open()
          const resumed = await quietView(lead, false, resumedFrom)
          assert.deepEqual(lead.work.restingState(), { state: 'working' })
          await quietView(lead, true, resumed.index + 1)
          await noRequestBeyond(lead, 3)
          assert.deepEqual(lead.work.restingState(), {
            state: 'blocked',
            message: 'Quiet command: task-0-0',
          })
          assert.ok(from < resumedFrom)
          second.open()
          await readOutcomes(lead, 3, 1)
          assert.equal(sentQuiet(lead).length, 1)
          assert.deepEqual(lead.work.restingState(), { state: 'done' })
        })
    ),

    claim(
      'a refused quiet notice is held for the next run without spending the command allowance',
      async () => {
        let refusals = 1
        await withLead(
          {
            quietAfterMs: QUIET_AFTER_MS,
            send: deliver => (message, options) => {
              if (message.customType !== QUIET || refusals === 0) return deliver(message, options)
              refusals -= 1
              return Promise.reject(new Error('conversation transport down'))
            },
          },
          async lead => {
            const held = gate()
            const { run, next } = await launch(lead, 0, [held.command])
            next.reply(text('launched'))
            await run
            await lead.idle()
            await lead.wait('the refused notice to be reported', () => lead.notices[0])
            assert.deepEqual(lead.notices, [
              { message: 'Background work: conversation transport down', level: 'error' },
            ])
            assert.deepEqual(lead.work.restingState(), {
              state: 'blocked',
              message: 'Quiet command: task-0-0',
            })
            assert.equal(lead.requests.length, 2)
            const turn = lead.session.prompt('anything new?')
            const request = await lead.request(2)
            assert.ok(quietIn(request))
            request.reply(text('a command is quiet'))
            await turn
            await lead.idle()
            assert.equal(sentQuiet(lead).length, 1)
            held.open()
            await readOutcomes(lead, 3, 1)
          }
        )
      }
    ),
  ])

  await Promise.all([
    claim(
      'when a delayed send is refused after the command resumed and fell silent again, only the newer notice reaches the next run',
      async () => {
        let refuse: ((cause: Error) => void) | undefined
        await withLead(
          {
            quietAfterMs: QUIET_AFTER_MS,
            send: deliver => (message, options) => {
              if (message.customType !== QUIET || refuse !== undefined)
                return deliver(message, options)
              return new Promise<void>((_resolve, reject) => {
                refuse = reject
              })
            },
          },
          async lead => {
            const first = gate()
            const second = gate()
            const { run, next } = await launch(lead, 0, [
              `${first.command}; echo resumed; ${second.command}`,
            ])
            next.reply(text('launched'))
            await run
            await lead.idle()
            const pendingSend = await lead.wait('the first notice to be sent', () => refuse)
            const resumedFrom = lead.views.length
            first.open()
            const resumed = await quietView(lead, false, resumedFrom)
            await quietView(lead, true, resumed.index + 1)
            pendingSend(new Error('conversation transport down'))
            await lead.wait('the refused send to be reported', () => lead.notices[0])
            assert.equal(lead.requests.length, 2)
            assert.equal(lead.work.restingState().state, 'blocked')
            const turn = lead.session.prompt('anything new?')
            const request = await lead.request(2)
            assert.ok(quietIn(request))
            request.reply(text('a command is quiet'))
            await turn
            await lead.idle()
            const [notice] = sentQuiet(lead)
            assert.equal(sentQuiet(lead).length, 1)
            const [entry] = modelEntries(String(notice?.content)) as { stdout?: string }[]
            assert.ok(entry?.stdout?.includes('resumed'), 'the newer silence was delivered')
            second.open()
            await readOutcomes(lead, 3, 1)
          }
        )
      }
    ),

    claim(
      'a wake that fails after its notice reached the model still spends the command allowance',
      () =>
        withLead({ quietAfterMs: QUIET_AFTER_MS }, async lead => {
          const first = gate()
          const second = gate()
          const { run, next } = await launch(lead, 0, [
            `${first.command}; echo resumed; ${second.command}`,
          ])
          next.reply(text('launched'))
          await run
          await lead.idle()
          const woken = await lead.request(2)
          assert.ok(quietIn(woken))
          let armed = true
          const unsubscribe = lead.session.subscribe(event => {
            if (event.type !== 'agent_settled' || !armed) return
            armed = false
            throw new Error('settlement listener failed')
          })
          try {
            const resumedFrom = lead.views.length
            first.open()
            const resumed = await quietView(lead, false, resumedFrom)
            await quietView(lead, true, resumed.index + 1)
            woken.reply(text('keep waiting'))
            await lead.wait('the late rejection to be reported', () => lead.notices[0])
          } finally {
            unsubscribe()
          }
          await lead.idle()
          assert.deepEqual(lead.work.restingState(), {
            state: 'blocked',
            message: 'Quiet command: task-0-0',
          })
          await userTurn(lead, 3, 'anything new?')
          assert.equal(sentQuiet(lead).length, 1, 'the newer silence stayed with the user')
          second.open()
          await readOutcomes(lead, 4, 1)
        })
    ),

    claim(
      'a held notice is discarded when its command settles first, and its outcome carries no quiet notice',
      () =>
        withLead(
          { quietAfterMs: QUIET_AFTER_MS, now: () => Date.now() + 10 * 60 * 1000 },
          async lead => {
            const held = gate()
            const { run, next, started, from } = await launch(lead, 0, [held.command])
            const [attempt] = started
            assert.ok(attempt)
            next.reply(text('launched'))
            await run
            await lead.idle()
            await quietView(lead, true, from)
            assert.equal(lead.work.restingState().state, 'blocked')
            held.open()
            await readOutcomes(lead, 2, 1)
            assert.deepEqual(delivered(lead), [attempt.id])
            assert.deepEqual(sentQuiet(lead), [])
            assert.ok(!lead.requests.some(quietIn))
            assert.deepEqual(lead.work.restingState(), { state: 'done' })
          }
        )
    ),
  ])

  await claim(
    'a quiet notice distinguishes a parked command from a CPU-busy silent command via quiet-window activity',
    async () => {
      await withLead({ quietAfterMs: QUIET_AFTER_MS }, async lead => {
        const { run, next, started } = await launch(lead, 0, [
          `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('parked-ready'), 50); setInterval(() => {}, 1e9)"`,
        ])
        assert.ok(started[0])
        next.reply(text('launched'))
        await run
        await lead.idle()
        const woken = await lead.request(2)
        assert.ok(quietIn(woken), seen(woken))
        const [notice] = sentQuiet(lead)
        assert.ok(notice !== undefined)
        const [entry] = modelEntries(String(notice.content)) as {
          activity?: {
            processCount: number
            processes: string[]
            cpuSeconds: number
            readBytes: number
            writeBytes: number
            networkSockets: number
          }
        }[]
        assert.ok(entry?.activity !== undefined)
        assert.ok(entry.activity.processCount >= 1)
        assert.ok(entry.activity.processes.includes('node'))
        assert.ok(
          entry.activity.cpuSeconds <= 0.1,
          `expected parked CPU near 0, got ${entry.activity.cpuSeconds}`
        )
        assert.equal(entry.activity.networkSockets, 0)
        const [facts] = (notice.details as { quiet: { activity?: typeof entry.activity }[] }).quiet
        assert.deepEqual(facts?.activity, entry.activity)
        woken.reply(text('cancel'))
        await lead.idle()
      })

      await withLead({ quietAfterMs: BUSY_QUIET_AFTER_MS }, async lead => {
        const { run, next, started } = await launch(lead, 0, [
          `${JSON.stringify(process.execPath)} -e "console.log('busy-ready'); for (;;) {}"`,
        ])
        assert.ok(started[0])
        next.reply(text('launched'))
        await run
        await lead.idle()
        const woken = await lead.request(2)
        assert.ok(quietIn(woken), seen(woken))
        const [notice] = sentQuiet(lead)
        assert.ok(notice !== undefined)
        const [entry] = modelEntries(String(notice.content)) as {
          activity?: {
            processCount: number
            processes: string[]
            cpuSeconds: number
          }
        }[]
        assert.ok(entry?.activity !== undefined)
        assert.ok(entry.activity.processes.includes('node'))
        assert.ok(
          entry.activity.cpuSeconds > 0.1,
          `expected busy CPU above the parked ceiling of 0.1s, got ${entry.activity.cpuSeconds}`
        )
        const [facts] = (notice.details as { quiet: { activity?: typeof entry.activity }[] }).quiet
        assert.deepEqual(facts?.activity, entry.activity)
        woken.reply(text('cancel'))
        await lead.idle()
      })
    }
  )

  await claim(
    'a command looping output to a redirected file stays non-quiet; a stalled redirect reports its file path and redacted tail and resumes on further writes, while fd >= 3 writes do not suppress quiet detection',
    async () => {
      await withLead({ quietAfterMs: TICKING_QUIET_AFTER_MS }, async lead => {
        const { run, next, started } = await launch(lead, 0, [
          String.raw`sh -c 'while :; do printf "%s\n" tick >> quiet-probe.log; sleep 0.05; done'`,
        ])
        assert.ok(started[0])
        next.reply(text('launched'))
        await run
        await lead.idle()
        await noRequestBeyond(lead, 2)
        assert.deepEqual(sentQuiet(lead), [])
        assert.deepEqual(lead.work.restingState(), { state: 'working' })
      })

      await withLead({ quietAfterMs: QUIET_AFTER_MS }, async lead => {
        const resumeGate = gate()
        const { run, next, started } = await launch(lead, 0, [
          `{ ${JSON.stringify(process.execPath)} -e "console.log('claim API_KEY=topsecret123')"; ${resumeGate.command}; echo resumed-in-file; sleep 60; } > stalled.log 2>&1`,
        ])
        assert.ok(started[0])
        next.reply(text('launched'))
        await run
        await lead.idle()
        const woken = await lead.request(2)
        assert.ok(quietIn(woken), seen(woken))
        const [notice] = sentQuiet(lead)
        assert.ok(notice !== undefined)
        const content = String(notice.content)
        assert.ok(!content.includes('topsecret123'))
        const [entry] = modelEntries(content) as {
          outputFiles?: { path: string; sizeBytes: number; tail?: string }[]
        }[]
        assert.ok(entry?.outputFiles !== undefined && entry.outputFiles.length >= 1)
        const redirected = entry.outputFiles.find(file => file.path.endsWith('/stalled.log'))
        assert.ok(redirected !== undefined, JSON.stringify(entry.outputFiles))
        assert.ok(redirected.sizeBytes > 0)
        assert.ok(redirected.tail?.includes('claim API_KEY=[redacted]'))
        const [facts] = (
          notice.details as {
            quiet: { outputFiles?: { path: string; sizeBytes: number; tail?: string }[] }[]
          }
        ).quiet
        assert.ok(
          facts?.outputFiles?.some(
            file => file.path === redirected.path && file.tail?.includes('claim API_KEY=[redacted]')
          )
        )
        const resumedFrom = lead.views.length
        resumeGate.open()
        await quietView(lead, false, resumedFrom)
        woken.reply(text('noted'))
        await lead.idle()
      })

      await withLead({ quietAfterMs: QUIET_AFTER_MS }, async lead => {
        const { run, next, started } = await launch(lead, 0, [
          `${JSON.stringify(process.execPath)} -e "const fs = require('node:fs'); const fd = fs.openSync('internal.dat', 'a'); setInterval(() => fs.writeSync(fd, 'x'), 100)"`,
        ])
        assert.ok(started[0])
        next.reply(text('launched'))
        await run
        await lead.idle()
        const woken = await lead.request(2)
        assert.ok(quietIn(woken), seen(woken))
        const [notice] = sentQuiet(lead)
        const [entry] = modelEntries(String(notice?.content)) as {
          activity?: { processCount: number }
          outputFiles?: unknown[]
        }[]
        assert.ok(entry?.activity !== undefined)
        assert.equal(entry.outputFiles, undefined)
        woken.reply(text('noted'))
        await lead.idle()
      })
    }
  )

  await claim(
    'daemon: true disables quiet alerts and footer warnings while still delivering exit outcomes, and rejects non-process actions',
    () =>
      withLead({ quietAfterMs: QUIET_AFTER_MS }, async lead => {
        const held = gate()
        const run = lead.session.prompt('start daemon and check invalid daemon usage')
        const first = await lead.request(0)
        first.reply([
          toolCall('daemon-launch', 'work', {
            action: 'process',
            taskId: 'varco-daemon',
            command: `echo listening; ${held.command}`,
            daemon: true,
          }),
          toolCall('daemon-invalid', 'work', {
            action: 'list',
            daemon: true,
          }),
        ])
        const next = await lead.request(1)
        const results = toolResults(next).slice(-2)
        const started = JSON.parse(results[0] ?? '{}') as { id?: string }
        assert.ok(typeof started.id === 'string' && started.id.length > 0)
        assert.ok(
          (results[1] ?? '').includes('daemon is only valid with action: "process"'),
          `expected validation error, got: ${results[1]}`
        )
        next.reply(text('daemon launched'))
        await run
        await lead.idle()

        await noRequestBeyond(lead, 2)
        assert.equal(sentQuiet(lead).length, 0)
        assert.equal(lead.views.at(-1)?.commands.quiet.length ?? 0, 0)

        held.open()
        await readOutcomes(lead, 2, 1)
        assert.equal(sentQuiet(lead).length, 0)
        assert.deepEqual(delivered(lead), [started.id])
      })
  )
} finally {
  await fixture.close()
}

console.log(
  JSON.stringify(
    {
      result: 'passed',
      checks: passed,
      limitation:
        'Offline scripted lead in a real Pi session; background work is local commands, no live model',
    },
    null,
    2
  )
)
