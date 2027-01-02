import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { loadInstalledPi, makeClaims, toolCall } from '../workspace/workspace-check-support.ts'
import {
  asAttemptId,
  asGenerationId,
  asSessionId,
  asTaskId,
  AttemptFactsSchema,
  AttemptOutcomeSchema,
  BACKGROUND_WORK_CLOSED,
  INTEGRATED_CHILD_TOOLS,
  READ_ONLY_CHILD_TOOLS,
  WorkOwner,
  WorkResultSchema,
  type WorkResult,
} from '../../src/work/domain.ts'
import {
  canDeferWorkStore,
  createWorkExtension,
  isFreshSession,
  LEAD_UNBOUND_TOOL_DESCRIPTION,
} from '../../src/work/extension.ts'
import { openWorkStore } from '../../src/work/store.ts'
import { workOwnerLayer } from '../../src/work/controller.ts'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { waitFor } from '../wait.ts'
import { workResultText } from '../../src/work/model-text.ts'
import { childBrief } from '../../src/work/pi-child.ts'
import { emptyWorkView, VIEW_INTERVAL_MS, type WorkView } from '../../src/work/view.ts'
import { leadingLongSleep, waitOnlyCommand } from '../../src/work/wait-guard.ts'
import { sessionFacts } from '../../scripts/usage-facts.ts'
import { readSessions } from '../../scripts/usage-sessions.ts'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { openWorkFixture, script } from './work-check-support.ts'
import {
  CHILD_EFFORT,
  CHILD_MODEL,
  makeScriptedAgentHost,
  USAGE_MARKER,
} from './work-child-model.ts'
import {
  decodeModelAttempt,
  delivered,
  launch,
  makeExtensionHelpers,
  modelEntries,
  openLead,
  OUTCOME,
  readOutcomes,
  seen,
  text,
  toolResults,
  userTurn,
  type Lead,
} from './work-extension-support.ts'

const makeBurst = (prefix: string, delayMs: number) => ({
  delayMs,
  content: Array.from({ length: 6 }, (_, index) =>
    toolCall(`${prefix}-${index}`, 'read', { path: `${prefix}-${index}.md` })
  ),
})

const keysOf = (value: unknown, keys: string[] = []): string[] => {
  if (typeof value !== 'object' || value === null) return keys
  for (const [key, item] of Object.entries(value)) {
    if (!Array.isArray(value)) keys.push(key)
    keysOf(item, keys)
  }
  return keys
}

const installed = await loadInstalledPi()
const { claim, passed } = makeClaims()
const fixture = await openWorkFixture('work-extension')
process.env.PI_CODING_AGENT_DIR = fixture.agentDir
const { gate, withLead } = makeExtensionHelpers(installed, fixture)

const strict = { onExcessProperty: 'error' } as const
const decodeStructured = Schema.decodeUnknownSync(WorkResultSchema, strict)
const decodeShown = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
)
const decodeShownRecords = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))
const decodeOutcomeDetails = Schema.decodeUnknownSync(
  Schema.Struct({
    attempts: Schema.Array(Schema.String),
    children: Schema.Array(AttemptFactsSchema),
    outcomes: Schema.Array(AttemptOutcomeSchema),
  }),
  strict
)
const decodeParameters = Schema.decodeUnknownSync(
  Schema.Struct({
    properties: Schema.Record(
      Schema.String,
      Schema.Struct({ description: Schema.optionalKey(Schema.String) })
    ),
  })
)
const decodeRecordPid = Schema.decodeUnknownSync(Schema.Struct({ pid: Schema.Int }))

const byKind = (items: readonly WorkResult[]) =>
  items.toSorted((left, right) => left.kind.localeCompare(right.kind))
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const runWork = async (lead: Lead, input: Record<string, unknown>) => {
  const tool = lead.session.extensionRunner
    .getAllRegisteredTools()
    .find(entry => entry.definition.name === 'work')
  assert.ok(tool !== undefined, 'work tool is registered')
  const outcome = await tool.definition.execute(
    'probe',
    input,
    undefined,
    undefined,
    lead.session.extensionRunner.createToolContext('probe', undefined)
  )
  const result = decodeStructured(outcome.details)
  const first = outcome.content[0]
  assert.equal(first?.type === 'text' ? first.text : undefined, workResultText(result))
  return result
}

const listing = async (lead: Lead) => {
  const { kind, runs } = await runWork(lead, { action: 'list' })
  assert.equal(kind, 'runs')
  assert.ok(runs !== undefined)
  return runs
}

const waitSettledView = async (
  lead: Lead,
  attemptId: string,
  expectedRunning: number
): Promise<void> => {
  await lead.wait(`attempt ${attemptId} to settle`, async () => {
    const found = (await listing(lead)).records.find(record => record.id === attemptId)
    return found !== undefined && found.status !== 'running' && found.status !== 'waiting'
      ? found
      : undefined
  })
  await lead.view(
    `commands.running === ${expectedRunning}`,
    view => view.commands.running === expectedRunning
  )
}

const pidOf = async (lead: Lead, id: string): Promise<number> => {
  const { kind, inspection } = await runWork(lead, { action: 'inspect', id })
  assert.equal(kind, 'inspection')
  assert.ok(inspection !== undefined)
  return decodeRecordPid(inspection.record).pid
}

const assertWorkGuidance = (
  tool: { readonly description?: string; readonly parameters?: unknown } | undefined,
  limit: number
): void => {
  assert.ok(tool?.description !== undefined)
  const { properties } = decodeParameters(tool.parameters)
  assert.ok(
    properties.skill?.description?.includes('configured model and effort'),
    'skill parameter'
  )
  assert.equal(properties.rule, undefined, 'rule parameter')
  assert.ok(!(properties.prompt?.description ?? '').includes('/skill:'), 'prompt description')
  const access = properties.access?.description ?? ''
  for (const name of [...READ_ONLY_CHILD_TOOLS, ...INTEGRATED_CHILD_TOOLS])
    assert.ok(access.includes(name), name)
  assert.ok(access.includes('No shell, edits or gh'))
  assert.ok(access.includes('in the prompt or a checkout file'))
  assert.match(tool.description, /Do independent work or end your turn.*results/)
  assert.match(tool.description, /Do not sleep, loop or poll for them\./)
  assert.ok(tool.description.length <= limit, `${tool.description.length} > ${limit}`)
}

try {
  await claim('a corrupt store shows a safe reset command without extension errors', async () => {
    const dataHome = join(fixture.root, "corrupt data's $home")
    const workRoot = join(dataHome, 'work')
    mkdirSync(workRoot, { recursive: true })
    const database = join(workRoot, 'attempts.sqlite')
    const garbage = Buffer.from('not a database '.repeat(512))
    writeFileSync(database, garbage)
    const lead = await openLead(installed, { ...fixture, dataHome })
    try {
      assert.deepEqual(lead.handlerErrors, [])
      assert.equal(lead.notices.length, 0)
      const run = lead.session.prompt('list background work')
      const request = await lead.request(0)
      request.reply([toolCall('unavailable-work', 'work', { action: 'list' })])
      const next = await lead.request(1)
      assert.equal(lead.notices.length, 1)
      const [notice] = lead.notices
      assert.equal(notice?.level, 'error')
      const message = notice?.message ?? ''
      assert.match(message, /^Saved runs database is corrupt\. Background work is unavailable\./)
      assert.match(message, /Stop all dev sessions and maintenance using this data directory/)
      assert.match(message, /Restart dev/)
      assert.match(message, /deletes saved runs, logs and results/)
      assert.doesNotMatch(message, /\n\s+at |file:\/\//)
      const command = message
        .split('\n')
        .find(line => line.startsWith('2. Run: '))
        ?.slice(8)
      assert.ok(command)
      const argumentsReadBack = execFileSync('bash', [
        '-c',
        `rm() { printf '%s\\0' "$@"; }; ${command}`,
      ])
        .toString()
        .split('\0')
        .slice(0, -1)
      assert.deepEqual(argumentsReadBack, [
        '-rf',
        '--',
        database,
        `${database}-wal`,
        `${database}-shm`,
        `${database}-journal`,
        join(workRoot, 'attempts'),
      ])
      assert.ok(toolResults(next).some(result => result.includes(message)))
      next.reply(text('work unavailable'))
      await run
      assert.deepEqual(lead.handlerErrors, [])
      assert.deepEqual(readFileSync(database), garbage)
    } finally {
      await lead.close()
    }
    assert.deepEqual(lead.handlerErrors, [])
  })
  await claim(
    'the lead work tool states access limits in the access parameter and non-polling wait guidance in a bounded description',
    () =>
      withLead({}, async lead => {
        const tool = lead.session.getAllTools().find(candidate => candidate.name === 'work')
        assertWorkGuidance(tool, 1500)
        const readOnly = childBrief({ access: 'read-only' })
        const writer = childBrief({ access: 'write' })
        assert.match(readOnly, /Read-only.*git_inspect/)
        assert.match(readOnly, /Do not delegate/)
        assert.match(writer, /You may edit files/)
        assert.match(writer, /Do not delegate/)
      })
  )

  await claim('the work extension registers no /work slash command', () =>
    withLead({}, async lead => {
      assert.equal(lead.session.extensionRunner.getCommand('work'), undefined)
    })
  )

  await claim(
    'a delegation carrying the removed rule field is refused as an unknown property before any attempt starts',
    () =>
      withLead({}, async lead => {
        const run = lead.session.prompt('delegate with a legacy field')
        const first = await lead.request(0)
        first.reply([
          toolCall('legacy', 'work', {
            action: 'delegate',
            taskId: 'legacy',
            prompt: 'Review nothing',
            rule: 'default',
          }),
        ])
        const after = await lead.request(1)
        const [refused] = toolResults(after).slice(-1)
        assert.match(refused ?? '', /- rule: unknown field/)
        after.reply(text('refused'))
        await run
        assert.deepEqual((await listing(lead)).records, [])
      })
  )

  await claim(
    'every work action returns a structured result that decodes strictly and keeps process and workspace facts, while the model reads its compact projection',
    async () => {
      const structured: unknown[] = []
      await withLead(
        {
          onToolResult: event => {
            if (event.toolName === 'work') structured.push(event.structuredContent)
          },
        },
        async lead => {
          const held = gate()
          const { run, next, started } = await launch(lead, 0, [held.command, 'true'])
          const [slow, quick] = started
          assert.ok(slow && quick)
          await waitSettledView(lead, quick.id, 1)
          next.reply([
            toolCall('dispatch', 'work', { action: 'dispatch' }),
            toolCall('list', 'work', { action: 'list' }),
            toolCall('inspect', 'work', { action: 'inspect', id: quick.id }),
            toolCall('page', 'work', {
              action: 'inspect',
              id: quick.id,
              stream: 'stdout',
              offset: 0,
            }),
            toolCall('cancel', 'work', { action: 'cancel', id: slow.id }),
          ])
          const after = await lead.request(2)
          const texts = toolResults(after).slice(-5)
          const results = byKind(structured.slice(-5).map(value => decodeStructured(value)))
          assert.deepEqual(
            results.map(result => result.kind),
            ['dispatch', 'inspection', 'log', 'run', 'runs']
          )
          assert.deepEqual(texts.toSorted(), results.map(workResultText).toSorted())
          const [dispatch, inspection, page, cancelled, snapshot] = results
          assert.equal(dispatch?.dispatch?.configured, true)
          assert.throws(
            () => decodeStructured({ kind: 'dispatch', dispatch: {} }),
            /Missing key\s+at \["dispatch"\]\["path"\]/
          )
          assert.throws(
            () =>
              decodeStructured({
                kind: 'dispatch',
                dispatch: { ...dispatch?.dispatch, default: { harness: 'pi', model: 42 } },
              }),
            /Expected string \| undefined\s+at \["dispatch"\]\["default"\]\["model"\]/
          )
          assert.deepEqual(
            snapshot?.runs?.records.map(record => record.id).toSorted(),
            [slow.id, quick.id].toSorted()
          )
          assert.equal(inspection?.inspection?.run.status, 'completed')
          assert.equal(inspection?.inspection?.run.exitCode, 0)
          assert.equal(typeof decodeRecordPid(inspection?.inspection?.record).pid, 'number')
          const recordKeys = keysOf(inspection?.inspection?.record)
          assert.ok(
            ['runId', 'startedBy', 'devPid'].every(key => recordKeys.includes(key)),
            `the inspected record uses outward keys: ${recordKeys.join(', ')}`
          )
          for (const saved of [
            'attemptId',
            'owner',
            'controllerPid',
            'gateReleaseWarning',
            'workspaceAcquisitionId',
          ])
            assert.ok(!recordKeys.includes(saved), `the inspected record hides ${saved}`)
          assert.deepEqual(
            inspection?.inspection?.logs.map(log => log.stream),
            ['stdout', 'stderr']
          )
          assert.deepEqual(page?.log, {
            stream: 'stdout',
            available: true,
            nextOffset: null,
            truncated: false,
            text: '',
          })
          assert.equal(cancelled?.run?.id, slow.id)
          assert.equal(cancelled?.run?.status, 'cancelled')
          const [shownCancel, shownDispatch, shownInspection, shownPage, shownList] = [
            cancelled,
            dispatch,
            inspection,
            page,
            snapshot,
          ].map(result => decodeShown(result === undefined ? '{}' : workResultText(result)))
          assert.deepEqual(Object.keys(shownDispatch), ['default', 'rules'])
          assert.deepEqual(shownPage, { text: '', nextOffset: null })
          assert.equal(shownCancel.id, slow.id)
          assert.equal(shownCancel.status, 'cancelled')
          assert.deepEqual(Object.keys(shownList), ['records', 'nextOffset'])
          for (const record of decodeShownRecords(shownList.records))
            decodeModelAttempt(JSON.stringify(record))
          assert.equal(shownInspection.workflowTaskId, inspection?.inspection?.run.workflowTaskId)
          assert.equal(shownInspection.cwd, inspection?.inspection?.run.cwd)
          for (const hidden of ['record', 'logs', 'completedAt', 'usage'])
            assert.equal(hidden in shownInspection, false, hidden)
          after.reply(text('inspected'))
          await readOutcomes(lead, 3, 2)
          await run
          await lead.idle()
          assert.deepEqual(delivered(lead).toSorted(), [slow.id, quick.id].toSorted())
        }
      )
    }
  )

  await claim(
    'a codemode script launches two attempts and receives typed summaries, the work declaration says what scripts receive, and describeTool returns the typed result',
    () =>
      withLead({ tools: ['work', 'codemode'], codemode: true }, async lead => {
        const run = lead.session.prompt('launch from a script')
        const first = await lead.request(0)
        const code = `
const results = await Promise.allSettled([
  tools.work({ action: 'process', taskId: 'script-a', command: 'true' }),
  tools.work({ action: 'process', taskId: 'script-b', command: 'true' }),
])
const declaration = String(await describeTool('work'))
const outputStart = declaration.indexOf('): Promise<{')
const outputDecl = outputStart === -1 ? '' : declaration.slice(outputStart)
return JSON.stringify({
  typed: outputDecl.startsWith('): Promise<{') && outputDecl.includes('kind: "run" | "runs"'),
  typedDispatch: declaration.includes('dispatch?: { configured: true; default: {') && declaration.includes('rules: { [key: string]: {'),
  runFields: declaration.split('workflowTaskId?:').length - 1,
  runReferences: declaration.split('ame fields as the top-level run.').length - 1,
  logFields: declaration.split('Offset of the next page, or null at the end of the stream.').length - 1,
  logReferences: declaration.split('same fields as the top-level log.').length - 1,
  hasSafeIntNoise: outputDecl.includes('9007199254740991'),
  hasDispatchPatternNoise: outputDecl.includes('@pattern'),
  outputDeclLength: outputDecl.length,
  launched: results.map(result => result.status === 'fulfilled'
    ? { kind: result.value.kind, id: result.value.run?.id, status: result.value.run?.status, shape: typeof result.value }
    : { error: String(result.reason) }),
})
`
        first.reply([toolCall('script', 'codemode', { code })])
        const after = await lead.request(1)
        const [scripted] = toolResults(after).slice(-1)
        assert.ok(scripted?.includes('Script completed'), scripted ?? 'no script result')
        const output = /\{"typed".*\}\]\}/s.exec(scripted ?? '')?.[0]
        assert.ok(output !== undefined, scripted ?? 'no script result')
        const {
          typed,
          typedDispatch,
          runFields,
          runReferences,
          logFields,
          logReferences,
          hasSafeIntNoise,
          hasDispatchPatternNoise,
          outputDeclLength,
          launched,
        } = Schema.decodeSync(
          Schema.fromJsonString(
            Schema.Struct({
              typed: Schema.Boolean,
              typedDispatch: Schema.Boolean,
              runFields: Schema.Int,
              runReferences: Schema.Int,
              logFields: Schema.Int,
              logReferences: Schema.Int,
              hasSafeIntNoise: Schema.Boolean,
              hasDispatchPatternNoise: Schema.Boolean,
              outputDeclLength: Schema.Int,
              launched: Schema.Array(
                Schema.Struct({
                  kind: Schema.String,
                  id: Schema.String,
                  status: Schema.String,
                  shape: Schema.String,
                })
              ),
            })
          )
        )(output)
        assert.equal(typed, true, 'describeTool shows the typed result')
        assert.equal(typedDispatch, true, 'describeTool shows the dispatch configuration fields')
        assert.deepEqual(
          { runFields, runReferences },
          { runFields: 1, runReferences: 2 },
          'describeTool spells the run fields once and points the inspection and the list at them'
        )
        assert.deepEqual(
          { logFields, logReferences },
          { logFields: 1, logReferences: 1 },
          'describeTool spells the log fields once and points inspection.logs at them'
        )
        assert.equal(hasSafeIntNoise, false, 'work output declaration omits safe-integer bounds')
        assert.equal(
          hasDispatchPatternNoise,
          false,
          'work output declaration omits duplicated dispatch regexes'
        )
        assert.ok(
          outputDeclLength > 0 && outputDeclLength < 2200,
          `work output declaration should stay non-empty and compact, got ${outputDeclLength} chars`
        )
        assert.equal(launched.length, 2)
        for (const item of launched) {
          assert.equal(item.kind, 'run')
          assert.equal(item.shape, 'object')
          assert.ok(['running', 'waiting', 'completed'].includes(item.status), item.status)
        }
        const declared = after.context.messages
          .flatMap(message => (message.role === 'system' ? (message.toolsAdded ?? []) : []))
          .findLast(tool => tool.name === 'work')
        assert.ok(declared !== undefined, 'no work tool in the model request')
        for (const fragment of [
          'Codemode: `tools.work(args)` resolves to `{ kind,',
          'run?',
          'runs?',
          'dispatch?',
          'inspection?',
          'log?',
        ])
          assert.ok(declared.description.includes(fragment), declared.description)
        after.reply(text('launched from a script'))
        await readOutcomes(lead, 2, 2)
        await run
        await lead.idle()
        assert.deepEqual(delivered(lead).toSorted(), launched.map(item => item.id).toSorted())
      })
  )

  await claim(
    'a shell command that only waits is refused while owned work runs and allowed otherwise, and a leading long sleep is refused even while idle',
    () =>
      withLead({ tools: ['work', 'bash'] }, async lead => {
        for (const command of ['sleep 240; echo ok', 'sleep 5', 'sleep 1 && sleep 2\n'])
          assert.ok(waitOnlyCommand(command), command)
        for (const command of [
          'sleep 1; ls',
          'echo ok',
          'sleep',
          'node app &',
          'while true; do sleep 1; done',
        ])
          assert.ok(!waitOnlyCommand(command), command)
        for (const command of [
          'sleep 240; /tmp/ds.sh',
          'sleep 30',
          'sleep 1m && ls',
          'sleep 20 15; ls',
          'sleep 29; sleep 29; sleep 29; sleep 29; ps',
          'sleep 15 && sleep 15; ls',
          'sleep 10\nsleep 20\nls',
          'sleep 15 || sleep 15; ls',
        ])
          assert.ok(leadingLongSleep(command), command)
        for (const command of [
          'sleep 29; curl https://example.test',
          'sleep 10; sleep 19; ls',
          'sleep 10; ls; sleep 30',
          'ls; sleep 240',
          'for i in 1 2; do sleep 30; done',
          'node app & pid=$!; sleep 8; kill $pid',
          'sleep 60 &',
          'sleep x; ls',
          'sleep x; sleep 30; ls',
        ])
          assert.ok(!leadingLongSleep(command), command)
        const held = gate()
        const { run, next } = await launch(lead, 0, [held.command])
        const started = Date.now()
        next.reply([toolCall('wait', 'bash', { command: 'sleep 240; echo ok' })])
        const refused = await lead.request(2)
        assert.ok(Date.now() - started < 30_000)
        assert.ok(seen(refused).includes('task-0-0 running'), seen(refused))
        assert.ok(seen(refused).includes('end your turn to receive results'), seen(refused))
        refused.reply([toolCall('mixed', 'bash', { command: 'sleep 0; echo waiting' })])
        const mixed = await lead.request(3)
        assert.ok(seen(mixed).includes('Refused'), seen(mixed))
        mixed.reply([toolCall('work', 'bash', { command: 'sleep 0; ls -d .' })])
        const allowed = await lead.request(4)
        assert.ok(!seen(allowed).includes('Refused'), seen(allowed))
        allowed.reply(text('waiting for outcomes'))
        await run
        await lead.idle()
        held.open()
        const continued = await lead.request(5)
        assert.ok(seen(continued).includes('completed'), seen(continued))
        continued.reply([toolCall('long', 'bash', { command: 'sleep 240; ls' })])
        const long = await lead.request(6)
        assert.ok(seen(long).includes('Refused'), seen(long))
        assert.ok(toolResults(long).at(-1)?.includes('work (action: "process")'), seen(long))
        assert.ok(seen(long).includes('until <check>; do sleep 30; done'), seen(long))
        assert.ok(!seen(long).includes('task-0-0'), seen(long))
        long.reply([
          toolCall('chained', 'bash', {
            command: 'sleep 29; sleep 29; sleep 29; sleep 29; ls',
          }),
        ])
        const chained = await lead.request(7)
        assert.ok(seen(chained).includes('Refused'), seen(chained))
        assert.ok(toolResults(chained).at(-1)?.includes('work (action: "process")'), seen(chained))
        chained.reply([toolCall('idle', 'bash', { command: 'sleep 0; echo idle-ok' })])
        const idle = await lead.request(8)
        assert.ok(seen(idle).includes('idle-ok'), seen(idle))
        idle.reply(text('done'))
        await lead.idle()
        const saved = join(fixture.root, 'wait-guard-history')
        mkdirSync(join(saved, 'sessions'), { recursive: true })
        const manager = lead.session.sessionManager
        writeFileSync(
          join(saved, 'sessions', 'wait-guard.jsonl'),
          [manager.getHeader(), ...manager.getEntries()]
            .map(entry => `${JSON.stringify(entry)}\n`)
            .join('')
        )
        const [facts] = await Effect.runPromise(
          readSessions(saved, 'sessions', 'lead', session => sessionFacts(session, 'lead')).pipe(
            Effect.provide(NodeServices.layer)
          )
        )
        assert.deepEqual(
          facts?.calls.filter(call => call.tool === 'bash').map(call => call.outcome),
          ['blocked', 'blocked', 'returned', 'blocked', 'blocked', 'returned'],
          'the usage profiler reads the saved wait refusals as blocked'
        )
      })
  )

  await claim('a codemode script cannot wait through nested bash while owned work runs', () =>
    withLead({ tools: ['work', 'bash', 'codemode'], codemode: true }, async lead => {
      const held = gate()
      const { run, next } = await launch(lead, 0, [held.command])
      const started = Date.now()
      const code = "return await tools.bash({ command: 'sleep 240; echo ok' })"
      next.reply([toolCall('script', 'codemode', { code })])
      const refused = await lead.request(2)
      assert.ok(Date.now() - started < 30_000)
      assert.ok(seen(refused).includes('Script failed'), seen(refused))
      assert.ok(seen(refused).includes('task-0-0 running'), seen(refused))
      refused.reply(text('waiting for outcomes'))
      await run
      await lead.idle()
      held.open()
      const continued = await lead.request(3)
      continued.reply([
        toolCall('long', 'codemode', {
          code: "return await tools.bash({ command: 'sleep 240; ls' })",
        }),
      ])
      const long = await lead.request(4)
      assert.ok(seen(long).includes('Script failed'), seen(long))
      assert.ok(toolResults(long).at(-1)?.includes('work (action: "process")'), seen(long))
      long.reply(text('done'))
      await lead.idle()
    })
  )

  await claim(
    'outcomes arrive when the current run settles and an eligible batch continues a successful lead run without another user message',
    () =>
      withLead({}, async lead => {
        const { run, next, started } = await launch(lead, 0, ['true'])
        const [attempt] = started
        assert.ok(attempt)
        await waitSettledView(lead, attempt.id, 0)
        for (const view of lead.views) {
          assert.equal(view.sessionId, lead.manager.getSessionId())
          assert.deepEqual(view.children, [])
        }
        assert.deepEqual(delivered(lead), [])
        next.reply(text('launched'))
        const continued = await lead.request(2)
        assert.ok(seen(continued).includes(attempt.id) && seen(continued).includes('completed'))
        assert.deepEqual(delivered(lead), [attempt.id])
        const [outcome] = lead.customMessages(OUTCOME)
        assert.ok(outcome !== undefined && typeof outcome.content === 'string')
        const details = decodeOutcomeDetails(outcome.details)
        const [item] = details.outcomes
        assert.ok(item !== undefined)
        assert.deepEqual(details.attempts, [attempt.id])
        assert.equal(item.id, attempt.id)
        assert.equal(item.status, 'completed')
        assert.equal(item.exitCode, 0)
        assert.deepEqual(
          item.logs.map(log => [log.stream, log.available, log.text]),
          [
            ['stdout', true, ''],
            ['stderr', true, ''],
          ]
        )
        const [facts] = details.children
        assert.equal(facts?.kind, 'process')
        assert.equal(typeof facts?.startedAt, 'number')
        assert.equal(typeof facts?.completedAt, 'number')
        assert.ok(outcome.content.startsWith('Work results: verify against files or test output.'))
        assert.deepEqual(modelEntries(outcome.content), [
          { id: attempt.id, taskId: 'task-0-0', kind: 'process', status: 'completed', exitCode: 0 },
        ])
        continued.reply(text('outcome read'))
        await run
        await lead.idle()
        await userTurn(lead, 3, 'unrelated question')
        assert.deepEqual(delivered(lead), [attempt.id])
        assert.equal(lead.requests.length, 4)
      })
  )

  await claim(
    'the live view shows a delegated child from launch through coalesced activity to settlement and keeps it until the next owner message, while requested selection stays out of model text',
    async () => {
      const launched: unknown[] = []
      await withLead(
        {
          children: true,
          onToolResult: event => {
            if (event.toolName === 'work') launched.push(event.structuredContent)
          },
        },
        async lead => {
          const burst = {
            delayMs: 1,
            content: Array.from({ length: 12 }, (_, index) =>
              toolCall(`read-${index}`, 'read', { path: `file-${index}.md` })
            ),
          }
          const startedAt = Date.now()
          const run = lead.session.prompt('delegate a look around')
          const first = await lead.request(0)
          first.reply([
            toolCall('look', 'work', {
              action: 'delegate',
              taskId: 'look-around',
              prompt: [
                'Look around',
                `${USAGE_MARKER}${JSON.stringify({ input: 10, output: 5 })}`,
                script([burst, { delayMs: 1500, content: [{ type: 'text', text: 'LOOKED' }] }]),
              ].join('\n'),
              model: CHILD_MODEL,
              effort: CHILD_EFFORT,
            }),
          ])
          const next = await lead.request(1)
          const [shown] = toolResults(next).slice(-1)
          const attempt = decodeModelAttempt(shown)
          assert.equal(attempt.status, 'running')
          assert.ok(!(shown ?? '').includes('requested') && !(shown ?? '').includes(CHILD_MODEL))
          const [result] = launched.map(value => decodeStructured(value))
          assert.equal(result?.run?.requested?.model, CHILD_MODEL)
          const child = (view: WorkView) => view.children.find(item => item.id === attempt.id)
          const active = await lead.view(
            'the last activity level',
            view => child(view)?.turns === 1
          )
          assert.equal(child(active)?.taskId, 'look-around')
          assert.equal(child(active)?.model, CHILD_MODEL)
          assert.equal(child(active)?.access, 'read-only')
          const ticks = lead.views.filter(view => child(view) !== undefined).length
          const maxTicks = Math.ceil((Date.now() - startedAt) / VIEW_INTERVAL_MS) + 6
          assert.ok(
            ticks <= maxTicks,
            `${ticks} views exceeded coalesced cap ${maxTicks} for a turn of 12 tool calls`
          )
          for (let index = 1; index < lead.views.length; index += 1) {
            assert.notEqual(
              JSON.stringify(lead.views[index]),
              JSON.stringify(lead.views[index - 1])
            )
          }
          next.reply(text('launched'))
          await run
          await lead.idle()
          const continued = await lead.request(2)
          assert.ok(seen(continued).includes('LOOKED'), seen(continued))
          continued.reply(text('outcome read'))
          await lead.idle()
          const settledView = await lead.view(
            'the child settled',
            view => child(view)?.status === 'completed'
          )
          const done = child(settledView)
          assert.equal(done?.activity, undefined)
          assert.equal(typeof done?.completedAt, 'number')
          const [outcome] = lead.customMessages(OUTCOME)
          assert.ok(outcome !== undefined && typeof outcome.content === 'string')
          const [facts] = decodeOutcomeDetails(outcome.details).children
          assert.equal(facts?.turns, 2)
          assert.equal(done?.turns, 2)
          assert.equal(facts?.toolUses, 12)
          assert.equal(typeof facts?.effort, 'string')
          assert.equal(facts?.completedAt, done?.completedAt)
          assert.deepEqual(modelEntries(outcome.content), [
            {
              id: attempt.id,
              taskId: 'look-around',
              kind: 'agent',
              status: 'completed',
              result: 'LOOKED',
            },
          ])
          assert.ok(child(lead.views.at(-1) ?? emptyWorkView('')) !== undefined)
          await userTurn(lead, 3, 'unrelated question')
          await lead.view('the batch closed', view => view.children.length === 0)
        }
      )
    }
  )

  await claim(
    'staggered live updates from multiple parallel children coalesce onto bounded view ticks without emitting duplicate payloads or losing transitions',
    () =>
      withLead({ children: true }, async lead => {
        const startedAt = Date.now()
        const run = lead.session.prompt('delegate three staggered children')
        const first = await lead.request(0)
        const usageLine = `${USAGE_MARKER}${JSON.stringify({ input: 10, output: 5 })}`
        first.reply([
          toolCall('w1', 'work', {
            action: 'delegate',
            taskId: 'worker-a',
            prompt: [
              'Worker A',
              usageLine,
              script([
                makeBurst('a', 10),
                { delayMs: 350, content: [{ type: 'text', text: 'DONE-A' }] },
              ]),
            ].join('\n'),
            model: CHILD_MODEL,
            effort: CHILD_EFFORT,
          }),
          toolCall('w2', 'work', {
            action: 'delegate',
            taskId: 'worker-b',
            prompt: [
              'Worker B',
              usageLine,
              script([
                makeBurst('b', 40),
                { delayMs: 350, content: [{ type: 'text', text: 'DONE-B' }] },
              ]),
            ].join('\n'),
            model: CHILD_MODEL,
            effort: CHILD_EFFORT,
          }),
          toolCall('w3', 'work', {
            action: 'delegate',
            taskId: 'worker-c',
            prompt: [
              'Worker C',
              usageLine,
              script([
                makeBurst('c', 70),
                { delayMs: 350, content: [{ type: 'text', text: 'DONE-C' }] },
              ]),
            ].join('\n'),
            model: CHILD_MODEL,
            effort: CHILD_EFFORT,
          }),
        ])
        const next = await lead.request(1)
        const started = toolResults(next)
          .slice(-3)
          .map(result => decodeModelAttempt(result))
        assert.equal(started.length, 3)
        next.reply(text('launched all three'))
        await run
        await lead.idle()
        await readOutcomes(lead, 2, 3)
        const settledView = await lead.view('all three children completed', view =>
          started.every(item => {
            const found = view.children.find(child => child.id === item.id)
            return (
              found?.status === 'completed' && found.turns === 2 && found.activity === undefined
            )
          })
        )
        assert.equal(settledView.children.length, 3)
        const elapsedMs = Date.now() - startedAt
        const maxCoalescedViews = Math.ceil(elapsedMs / VIEW_INTERVAL_MS) + 6
        assert.ok(
          lead.views.length <= maxCoalescedViews,
          `expected coalesced views <= ${maxCoalescedViews} over ${elapsedMs}ms across 3 children (18 tool calls), saw ${lead.views.length}`
        )
        const nextRequestIndex = lead.requests.length
        await userTurn(lead, nextRequestIndex, 'clear batch')
        await lead.view('batch cleared', view => view.children.length === 0)
        for (let index = 1; index < lead.views.length; index += 1) {
          assert.notEqual(
            JSON.stringify(lead.views[index]),
            JSON.stringify(lead.views[index - 1]),
            `duplicate WORK_VIEW_EVENT emitted at index ${index}`
          )
        }
      })
  )

  await claim(
    'a late outcome arrives at idle and continues the lead without another user message',
    () =>
      withLead({}, async lead => {
        const held = gate()
        const { run, next, started } = await launch(lead, 0, [held.command])
        const [attempt] = started
        assert.ok(attempt)
        next.reply(text('launched'))
        await run
        await lead.idle()
        assert.deepEqual(delivered(lead), [])
        held.open()
        const continued = await lead.request(2)
        assert.ok(seen(continued).includes(attempt.id) && seen(continued).includes('completed'))
        continued.reply(text('outcome read'))
        await lead.idle()
        await userTurn(lead, 3, 'unrelated question')
        assert.deepEqual(delivered(lead), [attempt.id])
        assert.equal(lead.requests.length, 4)
      })
  )

  await claim(
    'a completed turn that leaves a command running will be reactivated until the turn its outcome starts, and no longer once that turn settles',
    async () => {
      const samples: { readonly resting: boolean; readonly answer: boolean }[] = []
      let sampled: Lead | undefined
      const takeSample = (): void => {
        if (sampled !== undefined)
          samples.push({
            resting: sampled.session.isIdle,
            answer: sampled.work.willReactivate(),
          })
      }
      await withLead(
        {
          onReactivationChange: () => {
            takeSample()
            setImmediate(takeSample)
          },
        },
        async lead => {
          sampled = lead
          assert.equal(lead.work.willReactivate(), false)
          const held = gate()
          const { run, next } = await launch(lead, 0, [held.command])
          next.reply(text('launched'))
          await run
          await lead.idle()
          assert.equal(lead.work.willReactivate(), true)
          const opened = samples.length
          held.open()
          const continued = await lead.request(2)
          const untilContinuation = samples.slice(opened)
          assert.ok(untilContinuation.length > 0, 'the outcome notified no listener')
          assert.deepEqual(
            untilContinuation.filter(sample => sample.resting && !sample.answer),
            []
          )
          continued.reply(text('outcome read'))
          await lead.idle()
          assert.equal(lead.work.willReactivate(), false)
          sampled = undefined
        }
      )
    }
  )

  await claim('outcomes that complete together at idle each arrive once', () =>
    withLead({}, async lead => {
      const held = gate()
      const { run, next, started } = await launch(lead, 0, [
        held.command,
        held.command,
        held.command,
      ])
      next.reply(text('launched'))
      await run
      await lead.idle()
      held.open()
      const expected = started.map(attempt => attempt.id).toSorted()
      const allArrived = () => delivered(lead).length >= expected.length && lead.session.isIdle
      for (let index = 2; ; index += 1) {
        const request = await lead.wait(
          'a continuation or every outcome delivered',
          () => lead.requests[index] ?? (allArrived() ? null : undefined)
        )
        if (request === null) break
        request.reply(text('outcome read'))
      }
      await userTurn(lead, lead.requests.length, 'unrelated question')
      assert.deepEqual(delivered(lead).toSorted(), expected)
    })
  )

  await claim(
    'failed delivery remains visible in work list and its retry starts no model call',
    async () => {
      let failures = 1
      await withLead(
        {
          send: deliver => (message, options) => {
            if (failures === 0) return deliver(message, options)
            failures -= 1
            return Promise.reject(new Error('conversation transport down'))
          },
        },
        async lead => {
          const held = gate()
          const { run, next, started } = await launch(lead, 0, [held.command])
          const [attempt] = started
          assert.ok(attempt)
          next.reply(text('launched'))
          await run
          await lead.idle()
          held.open()
          await lead.wait('the delivery failure to be reported', () => lead.notices[0])
          assert.deepEqual(lead.notices, [
            { message: 'Background work: conversation transport down', level: 'error' },
          ])
          const shown = await lead.wait('the failure to be recorded on the attempt', async () =>
            (await listing(lead)).records.find(record => record.deliveryError !== undefined)
          )
          assert.equal(shown.id, attempt.id)
          assert.equal(shown.deliveryError, 'conversation transport down')
          await userTurn(lead, 2, 'what happened')
          assert.deepEqual(delivered(lead), [attempt.id])
          await userTurn(lead, 3, 'unrelated question')
          assert.deepEqual(delivered(lead), [attempt.id])
          assert.equal(lead.requests.length, 4)
          assert.equal(lead.notices.length, 1)
        }
      )
    }
  )

  await claim(
    'a send that throws is recorded as a failed delivery, and a notification that throws while reporting it does not stop idle delivery: a later outcome still arrives at idle',
    async () => {
      let sendFailures = 1
      let notifyFailures = 1
      let notifyAttempts = 0
      await withLead(
        {
          send: deliver => (message, options) => {
            if (sendFailures === 0) return deliver(message, options)
            sendFailures -= 1
            throw new Error('conversation transport down')
          },
          notify: () => {
            notifyAttempts += 1
            if (notifyFailures === 0) return
            notifyFailures -= 1
            throw new Error('stale extension context')
          },
        },
        async lead => {
          const first = gate()
          const second = gate()
          const { run, next, started } = await launch(lead, 0, [first.command, second.command])
          const [failed, later] = started
          assert.ok(failed)
          assert.ok(later)
          next.reply(text('launched'))
          await run
          await lead.idle()
          first.open()
          await lead.wait('the delivery failure report to be attempted', () =>
            notifyAttempts > 0 ? true : undefined
          )
          const shown = await lead.wait('the failure to be recorded on the attempt', async () =>
            (await listing(lead)).records.find(record => record.deliveryError !== undefined)
          )
          assert.equal(shown.id, failed.id)
          assert.equal(shown.deliveryError, 'conversation transport down')
          second.open()
          await lead.wait('the later outcome to arrive at idle', () =>
            delivered(lead).includes(later.id) ? true : undefined
          )
          assert.equal(lead.requests.length, 2)
        }
      )
    }
  )

  await claim(
    'subscription exhaustion blocks new agents until a lead run started after it completes, which then continues with pending outcomes and restores retries',
    () =>
      withLead({}, async lead => {
        const settings = lead.session.settingsManager
        settings.applyOverrides({ retry: { enabled: true } })
        const held = gate()
        const { run, next, started } = await launch(lead, 0, [held.command])
        const [attempt] = started
        assert.ok(attempt)
        next.fail('Claude quota exceeded: rate limit (five_hour), resets 22:00:00')
        await run
        await lead.idle()
        assert.equal(settings.getRetryEnabled(), false)
        const again = lead.session.prompt('try again')
        const retried = await lead.request(2)
        retried.reply([
          toolCall('blocked-agent', 'work', {
            action: 'delegate',
            taskId: 'blocked',
            prompt: 'never starts',
            access: 'read-only',
          }),
        ])
        const refused = await lead.request(3)
        assert.ok(seen(refused).includes('Subscription exhausted'), seen(refused))
        await lead.view('agents blocked', view => view.blocks.agentsBlocked)
        const opened = lead.views.length
        held.open()
        await lead.view('the process completed', view => view.commands.running === 0, opened)
        refused.reply(text('finished'))
        const continued = await lead.request(4)
        assert.ok(seen(continued).includes(attempt.id), seen(continued))
        continued.reply(text('outcome read'))
        await again
        await lead.idle()
        assert.equal(settings.getRetryEnabled(), true)
        assert.deepEqual(delivered(lead), [attempt.id])
      })
  )

  await claim('choosing another lead model lifts the exhaustion block and restores retries', () =>
    withLead({}, async lead => {
      const settings = lead.session.settingsManager
      settings.applyOverrides({ retry: { enabled: true } })
      const run = lead.session.prompt('start')
      const first = await lead.request(0)
      first.fail('Claude quota exceeded: rate limit (five_hour), resets 22:00:00')
      await run
      await lead.idle()
      await lead.view('agents blocked', view => view.blocks.agentsBlocked)
      assert.equal(settings.getRetryEnabled(), false)
      const { model } = lead.session
      assert.ok(model !== undefined)
      const from = lead.views.length
      await lead.session.setModel({ ...model, id: `${model.id}-other` })
      await lead.view('agents unblocked', view => !view.blocks.agentsBlocked, from)
      assert.equal(settings.getRetryEnabled(), true)
    })
  )

  await claim(
    'a final lead failure suspends automatic reactivation until the next user message',
    () =>
      withLead({}, async lead => {
        const first = gate()
        const second = gate()
        const { run, next, started } = await launch(lead, 0, [first.command, second.command])
        const [suspended, resumed] = started
        assert.ok(suspended && resumed)
        next.fail('upstream connection reset')
        await run
        await lead.idle()
        assert.equal(lead.work.willReactivate(), false)
        first.open()
        await lead.wait('the outcome to arrive without a model call', () =>
          delivered(lead).includes(suspended.id) ? true : undefined
        )
        assert.equal(lead.requests.length, 2)
        await userTurn(lead, 2, 'carry on')
        second.open()
        const continued = await lead.request(3)
        assert.ok(seen(continued).includes(resumed.id), seen(continued))
        continued.reply(text('outcome read'))
        await lead.idle()
        assert.deepEqual(delivered(lead), [suspended.id, resumed.id])
      })
  )

  await claim('compaction and context edits do not erase delivery acknowledgment', () =>
    withLead({}, async lead => {
      const { run, next, started } = await launch(lead, 0, ['true'])
      const [attempt] = started
      assert.ok(attempt)
      await waitSettledView(lead, attempt.id, 0)
      next.reply(text('launched'))
      const continued = await lead.request(2)
      const [outcome] = lead.customMessages(OUTCOME)
      assert.ok(outcome)
      lead.manager.appendContextEdit(outcome.id, { content: 'outcome elided by a context edit' })
      continued.reply([toolCall('list', 'work', { action: 'list' })])
      const listed = await lead.request(3)
      const kept = lead.manager.getBranch().at(-2)
      assert.ok(kept)
      lead.manager.appendCompaction('summary replacing the delivered outcome', kept.id, 1000)
      listed.reply(text('outcome read'))
      await run
      await lead.idle()
      await userTurn(lead, 4, 'unrelated question')
      assert.deepEqual(delivered(lead), [attempt.id])
      assert.deepEqual(
        (await listing(lead)).records.map(record => [record.id, record.status]),
        [[attempt.id, 'completed']]
      )
      assert.equal(lead.requests.length, 5)
    })
  )

  await claim(
    'the live view counts running local commands without rows and follows each change to the final state',
    () =>
      withLead({}, async lead => {
        const held = gate()
        const { run, next, started } = await launch(lead, 0, [held.command, 'true'])
        const [, quick] = started
        assert.ok(quick)
        await waitSettledView(lead, quick.id, 1)
        const opened = lead.views.length
        held.open()
        await lead.view('every command completed', view => view.commands.running === 0, opened)
        next.reply(text('launched'))
        ;(await lead.request(2)).reply(text('outcome read'))
        await run
        await lead.idle()
        await userTurn(lead, 3, 'unrelated question')
        assert.deepEqual(lead.views.at(-1), emptyWorkView(lead.manager.getSessionId()))
        assert.ok(lead.views.every(view => view.children.length === 0))
        assert.ok(lead.views.length < 40, `${lead.views.length} views`)
        for (let index = 1; index < lead.views.length; index += 1) {
          assert.notDeepEqual(lead.views[index], lead.views[index - 1])
        }
      })
  )

  await claim(
    'work cancel with an id cancels one attempt and without an id cancels all owned attempts',
    () =>
      withLead({}, async lead => {
        const held = gate()
        const { run, next, started } = await launch(lead, 0, [held.command, held.command])
        const [one, other] = started
        assert.ok(one && other)
        next.reply(text('launched'))
        await run
        await lead.idle()
        const [onePid, otherPid] = [await pidOf(lead, one.id), await pidOf(lead, other.id)]
        const { inspection: held1 } = await runWork(lead, { action: 'inspect', id: one.id })
        assert.equal(held1?.run.status, 'running')
        await runWork(lead, { action: 'cancel', id: one.id })
        const reported = await lead.request(2)
        assert.ok(seen(reported).includes(one.id) && seen(reported).includes('cancelled'))
        reported.reply(text('outcome read'))
        await lead.idle()
        assert.deepEqual(
          (await listing(lead)).records.map(record => [record.id, record.status]).toSorted(),
          [
            [one.id, 'cancelled'],
            [other.id, 'running'],
          ].toSorted()
        )
        assert.equal(alive(onePid), false)
        assert.equal(alive(otherPid), true)
        const stoppedResult = await runWork(lead, { action: 'cancel' })
        assert.equal(stoppedResult.kind, 'runs')
        assert.equal(stoppedResult.runs?.cancellationRequested, true)
        assert.deepEqual(
          stoppedResult.runs?.records.map(record => record.status),
          ['cancelled', 'cancelled']
        )
        assert.equal(alive(otherPid), false)
        assert.equal(lead.session.isIdle, true)
      })
  )

  await claim('Esc during a lead run stops owned work', () =>
    withLead({}, async lead => {
      const held = gate()
      const { run, next, started } = await launch(lead, 0, [held.command])
      const [attempt] = started
      assert.ok(attempt)
      assert.equal(lead.session.isStreaming, true)
      const typed = lead.views.length
      lead.typeTerminal('\u001b')
      await lead.view('the attempt cancelled', view => view.commands.running === 0, typed)
      next.reply(text('launched'))
      await run
      await lead.idle()
      const inspected = await runWork(lead, { action: 'inspect', id: attempt.id })
      assert.equal(inspected.inspection?.run.status, 'cancelled')
      assert.equal(alive(await pidOf(lead, attempt.id)), false)
      assert.deepEqual(lead.notices, [])
    })
  )

  await claim('ending the session stops owned work', async () => {
    const lead = await openLead(installed, fixture)
    const held = gate()
    const { run, next, started } = await launch(lead, 0, [held.command])
    const [attempt] = started
    assert.ok(attempt)
    next.reply(text('launched'))
    await run
    await lead.idle()
    const pid = await pidOf(lead, attempt.id)
    assert.equal(alive(pid), true)
    const sessionId = lead.manager.getSessionId()
    await lead.close()
    assert.equal(alive(pid), false)
    assert.deepEqual(lead.views.at(-1), emptyWorkView(sessionId))
    assert.deepEqual(lead.handlerErrors, [])
  })
  await claim(
    'reloading extensions publishes the work view and emits dev/work-recovery for saved runs',
    () =>
      withLead({}, async lead => {
        const held = gate()
        const { run, next, started } = await launch(lead, 0, [held.command])
        const [attempt] = started
        assert.ok(attempt)
        next.reply(text('launched'))
        await run
        await lead.idle()
        const sessionId = lead.manager.getSessionId()
        const before = lead.views.length
        await lead.session.reload()
        assert.deepEqual(lead.views[before], emptyWorkView(sessionId))
        const reloaded = await lead.view(
          'a view from the reloaded runtime',
          view => view.sessionId === sessionId,
          before + 1
        )
        assert.equal(reloaded.commands.running, 0)
        const recovery = lead.customMessages('dev/work-recovery')
        assert.equal(recovery.length, 1)
        assert.deepEqual(
          (recovery[0]?.details as { readonly attempts?: readonly string[] } | undefined)?.attempts,
          [attempt.id]
        )
        held.open()
        assert.deepEqual(lead.handlerErrors, [])
      })
  )

  await claim(
    'closing work extension while session_start is hydrating does not resurrect a closed runtime',
    async () => {
      const raceDataHome = join(fixture.root, 'close-race-data')
      mkdirSync(raceDataHome, { recursive: true, mode: 0o700 })
      const sessionId = asSessionId('close-race-session')
      const store = openWorkStore(raceDataHome, sessionId)
      try {
        await Effect.runPromise(
          store.create(asAttemptId('00000000-0000-0000-0000-000000000077'), {
            kind: 'process',
            cwd: fixture.root,
            controllerPid: process.pid,
            owner: {
              sessionId,
              taskId: asTaskId('prior-run'),
              generation: asGenerationId('prior-gen'),
            },
          })
        )
      } finally {
        store.close()
      }
      assert.equal(canDeferWorkStore(raceDataHome, sessionId, false), false)

      let startHandler: ((event: unknown, ctx: unknown) => Promise<void>) | undefined
      let workTool:
        | {
            readonly execute: (
              toolCallId: string,
              input: unknown,
              signal: AbortSignal | undefined,
              onUpdate: unknown,
              ctx: unknown
            ) => Promise<unknown>
          }
        | undefined
      const recoveryMessages: unknown[] = []
      const extension = createWorkExtension({
        dataHome: raceDataHome,
        profile: fixture.profiles.defaultProfile,
        workspace: { kind: 'unbound', authorityRoot: join(fixture.root, 'close-race-authority') },
        isWorkspaceParked: () => false,
        workspaceBlockedAccess: didNotRun => didNotRun,
      })
      extension.bindSession({
        sendCustomMessage: async message => {
          recoveryMessages.push(message)
        },
        settingsManager: {} as never,
        sessionManager: { getSessionId: () => sessionId } as never,
        subscribe: () => () => undefined,
        isIdle: true,
        isStreaming: false,
      })
      await extension.factory({
        events: { emit: () => undefined },
        on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => {
          if (event === 'session_start') startHandler = handler
        },
        registerTool: (tool: typeof workTool) => {
          workTool = tool
        },
        registerCommand: () => undefined,
      } as never)
      assert.ok(startHandler !== undefined && workTool !== undefined)
      const ctx = {
        cwd: fixture.root,
        hasUI: false,
        sessionManager: { getSessionId: () => sessionId },
      }
      const starting = startHandler({}, ctx)
      const closing = extension.close('shutdown')
      await closing
      await starting
      assert.equal(extension.willReactivate(), false)
      assert.deepEqual(extension.restingState(), { state: 'done' })
      assert.deepEqual(recoveryMessages, [])
      await assert.rejects(
        () => workTool!.execute('post-close', { action: 'list' }, undefined, undefined, ctx),
        new RegExp(BACKGROUND_WORK_CLOSED)
      )
    }
  )

  await claim(
    'deferred store hydration skips SQLite creation on fresh sessions, parked workspaces block new launches while keeping list/inspect/cancel usable, and handoff refusals mark isError and terminate',
    async () => {
      const freshDataHome = join(fixture.root, 'fresh-defer-data')
      mkdirSync(freshDataHome, { recursive: true, mode: 0o700 })
      assert.equal(isFreshSession({ getEntries: () => [] }), true)
      assert.equal(
        isFreshSession({ getEntries: () => [{ type: 'message', message: { role: 'user' } }] }),
        false
      )
      assert.equal(canDeferWorkStore(freshDataHome, 'fresh-session', false), true)
      const freshLead = await openLead(installed, { ...fixture, dataHome: freshDataHome })
      try {
        assert.equal(
          existsSync(join(freshDataHome, 'work', 'attempts.sqlite')),
          false,
          'fresh session defers SQLite creation until work is used'
        )
        await listing(freshLead)
        assert.equal(existsSync(join(freshDataHome, 'work', 'attempts.sqlite')), true)
      } finally {
        await freshLead.close()
      }

      let parked = false
      await withLead({ isWorkspaceParked: () => parked }, async lead => {
        const held = gate()
        const { run, next, started } = await launch(lead, 0, [held.command])
        const [attempt] = started
        assert.ok(attempt)
        next.reply(text('launched'))
        await run
        await lead.idle()
        assert.equal(lead.work.willReactivate(), true)

        parked = true
        assert.equal(lead.work.willReactivate(), false)
        await assert.rejects(
          () => runWork(lead, { action: 'process', taskId: 'parked-proc', command: 'true' }),
          /blocked; no background work started/
        )
        await assert.rejects(
          () =>
            runWork(lead, {
              action: 'delegate',
              taskId: 'parked-agent',
              prompt: 'blocked while parked',
            }),
          /blocked; no background work started/
        )
        assert.equal((await listing(lead)).records.length, 1)
        const inspected = await runWork(lead, { action: 'inspect', id: attempt.id })
        assert.equal(inspected.inspection?.run.id, attempt.id)
        const cancelled = await runWork(lead, { action: 'cancel', id: attempt.id })
        assert.equal(cancelled.run?.status, 'cancelled')
      })

      let handoffRequested = 0
      const toolResultErrors: boolean[] = []
      await withLead(
        {
          wrapAttachment: base => ({
            ...base,
            authorize: () =>
              Effect.succeed({
                kind: 'handoff' as const,
                handoff: {
                  operationId: base.binding.workspaceId,
                  from: base.binding,
                  target: {
                    workspaceId: base.binding.workspaceId,
                    checkout: base.binding.checkout,
                    cwd: base.binding.cwd,
                    origin: 'pre-existing',
                    access: 'read',
                    useId: 'handoff-use',
                    generation: 'handoff-gen',
                    issuedAt: 1,
                  } as never,
                  reason: 'switch checkout first',
                },
              }),
          }),
          requestHandoff: () => {
            handoffRequested += 1
            return 'requested'
          },
          onToolResult: event => {
            if (event.toolName === 'work') toolResultErrors.push(event.isError === true)
          },
        },
        async lead => {
          const run = lead.session.prompt('trigger handoff')
          const first = await lead.request(0)
          first.reply([
            toolCall('handoff-call', 'work', {
              action: 'process',
              taskId: 'needs-handoff',
              command: 'true',
            }),
          ])
          await run
          await lead.idle()
          assert.equal(handoffRequested, 1)
          assert.equal(lead.requests.length, 1, 'terminate: true stops the turn after handoff')
          assert.deepEqual(toolResultErrors, [true])
          const messages = lead.manager.getBranch()
          assert.ok(
            JSON.stringify(messages).includes(
              'Dev must switch checkouts first: switch checkout first'
            )
          )
        }
      )
    }
  )

  await claim(
    'session_tree navigation and aborted lead turns interrupt owned work; list paginates past 20 runs, duplicate active taskId is refused, and cancel prefers the active run',
    async () => {
      await withLead({}, async lead => {
        const held = gate()
        const { run, next, started } = await launch(lead, 0, [held.command])
        const [attempt] = started
        assert.ok(attempt)
        next.reply(text('launched'))
        await run
        await lead.idle()

        await lead.session.extensionRunner.emit({
          type: 'session_tree',
          newLeafId: null,
          oldLeafId: lead.manager.getLeafId(),
        })
        const afterTree = await runWork(lead, { action: 'inspect', id: attempt.id })
        assert.equal(afterTree.inspection?.run.status, 'cancelled')

        const held2 = gate()
        const abortRun = lead.session.prompt('will abort')
        const req = await lead.request(lead.requests.length)
        req.reply([
          toolCall('abort-proc', 'work', {
            action: 'process',
            taskId: 'aborted-turn-proc',
            command: held2.command,
          }),
        ])
        const afterLaunch = await lead.request(lead.requests.length)
        const [secondAttempt] = toolResults(afterLaunch)
          .slice(-1)
          .map(result => decodeModelAttempt(result))
        assert.ok(secondAttempt)
        await lead.session.abort()
        await abortRun
        await lead.idle()
        const afterAbort = await runWork(lead, { action: 'inspect', id: secondAttempt.id })
        assert.equal(afterAbort.inspection?.run.status, 'cancelled')
      })

      await withLead({}, async lead => {
        for (let index = 0; index < 21; index += 1) {
          const started = await runWork(lead, {
            action: 'process',
            taskId: `page-task-${index}`,
            command: 'true',
          })
          assert.ok(started.run?.id)
          await lead.wait(`page-task-${index} settled`, async () => {
            const inspected = await runWork(lead, { action: 'inspect', id: started.run!.id })
            return inspected.inspection?.run.status === 'completed' ? true : undefined
          })
        }
        const page1 = await runWork(lead, { action: 'list', offset: 0 })
        assert.equal(page1.runs?.records.length, 20)
        assert.equal(page1.runs?.total, 21)
        assert.equal(page1.runs?.nextOffset, 20)
        const page2 = await runWork(lead, { action: 'list', offset: 20 })
        assert.equal(page2.runs?.records.length, 1)
        assert.equal(page2.runs?.nextOffset, null)

        const held = gate()
        const firstActive = await runWork(lead, {
          action: 'process',
          taskId: 'page-task-0',
          command: held.command,
        })
        assert.ok(firstActive.run?.id)
        await assert.rejects(
          () => runWork(lead, { action: 'process', taskId: 'page-task-0', command: 'true' }),
          /A run with this taskId is already active/
        )
        const cancelledActive = await runWork(lead, { action: 'cancel', id: 'page-task-0' })
        assert.equal(cancelledActive.run?.id, firstActive.run.id)
        assert.equal(cancelledActive.run?.status, 'cancelled')
      })
    }
  )

  await claim(
    'unbound work mode runs background processes and read-only delegated agents outside Git, refuses delegated write agents and dev private storage, and uses the non-Git tool description',
    async () => {
      const nonGitDir = join(fixture.root, 'unbound-work')
      const unboundDataHome = join(fixture.root, 'unbound-work-data')
      const unboundAuthority = join(fixture.root, 'unbound-work-authority')
      mkdirSync(nonGitDir, { recursive: true })
      mkdirSync(unboundDataHome, { recursive: true, mode: 0o700 })
      mkdirSync(unboundAuthority, { recursive: true, mode: 0o700 })
      writeFileSync(join(nonGitDir, 'memo.txt'), 'outside git\n')

      let toolDescription: string | undefined
      const unboundExt = createWorkExtension({
        dataHome: unboundDataHome,
        profile: fixture.profiles.defaultProfile,
        workspace: { kind: 'unbound', authorityRoot: unboundAuthority },
        isWorkspaceParked: () => false,
        workspaceBlockedAccess: didNotRun => didNotRun,
      })
      await unboundExt.factory({
        events: { emit: () => undefined },
        on: () => undefined,
        registerTool: (tool: { readonly description: string }) => {
          toolDescription = tool.description
        },
        registerCommand: () => undefined,
      } as never)
      assert.equal(toolDescription, LEAD_UNBOUND_TOOL_DESCRIPTION)

      const layer = workOwnerLayer({
        dataHome: unboundDataHome,
        cwd: nonGitDir,
        sessionId: 'unbound-work-session',
        profile: fixture.profiles.defaultProfile,
        workspace: { kind: 'unbound', authorityRoot: unboundAuthority },
        host: makeScriptedAgentHost(),
      })
      const ownerRuntime = ManagedRuntime.make(layer)
      const waitOpts = { attempts: 600, intervalMs: 50 }
      try {
        const proc = await ownerRuntime.runPromise(
          Effect.flatMap(WorkOwner, owner =>
            owner.startProcess({ taskId: 'unbound-proc', command: 'cat memo.txt' })
          )
        )
        const procDone = await waitFor(
          'unbound process completion',
          async () => {
            const view = await ownerRuntime.runPromise(
              Effect.flatMap(WorkOwner, owner => owner.inspect(proc.id))
            )
            return view.status === 'completed' ? view : undefined
          },
          waitOpts
        )
        assert.equal(procDone.status, 'completed')
        assert.match(procDone.logs.find(log => log.stream === 'stdout')?.text ?? '', /outside git/)

        const roAgent = await ownerRuntime.runPromise(
          Effect.flatMap(WorkOwner, owner =>
            owner.startAgent({
              taskId: 'unbound-ro',
              access: 'read-only',
              prompt: script([
                { content: [toolCall('ro-read', 'read', { path: 'memo.txt' })] },
                { content: [{ type: 'text', text: 'read memo outside git' }] },
              ]),
            })
          )
        )
        const roDone = await waitFor(
          'unbound read-only agent completion',
          async () => {
            const view = await ownerRuntime.runPromise(
              Effect.flatMap(WorkOwner, owner => owner.inspect(roAgent.id))
            )
            return view.status === 'completed' || view.status === 'failed' ? view : undefined
          },
          waitOpts
        )
        assert.equal(roDone.status, 'completed', roDone.error)
        assert.ok(
          !roDone.resources?.tools.includes('git_inspect'),
          `expected git_inspect omitted outside Git: ${JSON.stringify(roDone.resources?.tools)}`
        )
        assert.ok(
          !childBrief({ access: 'read-only' }, false).includes('git_inspect'),
          'childBrief omits git_inspect when outside Git'
        )
        assert.ok(
          childBrief({ access: 'read-only' }, true).includes('git_inspect'),
          'childBrief keeps git_inspect inside Git'
        )
        assert.match(
          roDone.logs.find(log => log.stream === 'result')?.text ?? '',
          /read memo outside git/
        )

        await assert.rejects(
          () =>
            ownerRuntime.runPromise(
              Effect.flatMap(WorkOwner, owner =>
                owner.startAgent({
                  taskId: 'unbound-write',
                  access: 'write',
                  prompt: 'try write',
                })
              )
            ),
          /Delegated write agents require a Git repository/
        )

        await assert.rejects(
          () =>
            ownerRuntime.runPromise(
              Effect.flatMap(WorkOwner, owner =>
                owner.startProcess({
                  taskId: 'unbound-private',
                  cwd: unboundDataHome,
                  command: 'pwd',
                })
              )
            ),
          /dev private storage/
        )

        await assert.rejects(
          () =>
            ownerRuntime.runPromise(
              Effect.flatMap(WorkOwner, owner =>
                owner.startProcess({
                  taskId: 'unbound-authority',
                  cwd: unboundAuthority,
                  command: 'pwd',
                })
              )
            ),
          /dev private storage/
        )
      } finally {
        await ownerRuntime.dispose()
      }

      const realParent = join(fixture.root, 'deferred-authority-real')
      const symlinkParent = join(fixture.root, 'deferred-authority-link')
      mkdirSync(realParent, { recursive: true })
      symlinkSync(realParent, symlinkParent)
      const deferredAuthority = join(symlinkParent, 'authority')
      const deferredDataHome = join(fixture.root, 'deferred-data')
      mkdirSync(deferredDataHome, { recursive: true, mode: 0o700 })
      const deferredLayer = workOwnerLayer({
        dataHome: deferredDataHome,
        cwd: nonGitDir,
        sessionId: 'deferred-authority-session',
        profile: fixture.profiles.defaultProfile,
        workspace: { kind: 'unbound', authorityRoot: deferredAuthority },
      })
      const deferredRuntime = ManagedRuntime.make(deferredLayer)
      try {
        const first = await deferredRuntime.runPromise(
          Effect.flatMap(WorkOwner, owner =>
            owner.startProcess({
              taskId: 'unbound-before-authority-exists',
              command: 'printf ok',
            })
          )
        )
        await waitFor(
          'deferred authority first process',
          async () => {
            const view = await deferredRuntime.runPromise(
              Effect.flatMap(WorkOwner, owner => owner.inspect(first.id))
            )
            return view.status === 'completed' ? view : undefined
          },
          waitOpts
        )
        mkdirSync(join(realParent, 'authority', 'worktrees'), { recursive: true, mode: 0o700 })
        await assert.rejects(
          () =>
            deferredRuntime.runPromise(
              Effect.flatMap(WorkOwner, owner =>
                owner.startProcess({
                  taskId: 'unbound-after-authority-created',
                  cwd: join(realParent, 'authority', 'worktrees'),
                  command: 'pwd',
                })
              )
            ),
          /dev private storage/
        )
      } finally {
        await deferredRuntime.dispose()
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
      limitation:
        'Offline scripted lead in a real Pi session; background work is local commands and one scripted child, no live model',
    },
    null,
    2
  )
)
