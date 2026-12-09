import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import type * as Pi from '@earendil-works/pi-coding-agent'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { executeWork } from '../../src/work/actions.ts'
import {
  asAttemptId,
  AttemptFactsSchema,
  AttemptOutcomeSchema,
  type AttemptView,
} from '../../src/work/domain.ts'
import { classifyWriteDestination } from '../../src/workspace/paths.ts'
import {
  coordinate,
  coordinatorWaitGuard,
  type CoordinatorLink,
} from '../../src/work/child-coordination.ts'
import { trackOutcomeAttempts } from '../../src/work/protocol.ts'
import { WorkspaceError, type WorkspaceAttachment } from '../../src/workspace/domain.ts'
import { loadInstalledPi, makeClaims, toolCall } from '../workspace/workspace-check-support.ts'
import { waitFor } from '../wait.ts'
import { assertStatus, openWorkFixture, script, settled } from './work-check-support.ts'
import { CHROME_EXECUTABLES, findChrome } from '../../src/web/profile.ts'
import { makeChromeSource, ownerExited, selectOwnerFixture } from '../web/chrome-fixture.ts'
import { CHILD_EFFORT, CHILD_MODEL, USAGE_MARKER } from './work-child-model.ts'

const latch = <A = void>() => {
  const resolvers: ((value: A) => void)[] = []
  const opened = new Promise<A>(resolve => {
    resolvers.push(resolve)
  })
  return {
    opened,
    open: (value: A): void => {
      for (const resolve of resolvers) resolve(value)
    },
  }
}
const count = (text: string, part: string): number => text.split(part).length - 1
const GATE_WARNING = 'Workspace gate release deferred: injected'
const say = (text: string) => [{ type: 'text', text }]
const slow = (delayMs: number) => ({ delayMs, content: say('slow reply') })
type ToolInput = Parameters<typeof toolCall>[2]
const work = (id: string, input: ToolInput) => toolCall(id, 'work', input)
const decodeEntry = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      customType: Schema.optionalKey(Schema.String),
      content: Schema.optionalKey(Schema.String),
      details: Schema.optionalKey(
        Schema.Struct({
          children: Schema.Array(AttemptFactsSchema),
          outcomes: Schema.Array(AttemptOutcomeSchema),
        })
      ),
    })
  )
)
const decodeModelEntries = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        parent: Schema.optionalKey(Schema.String),
        status: Schema.String,
        result: Schema.optionalKey(Schema.String),
      })
    )
  )
)
const outcomesReceivedBy = (view: AttemptView) => {
  assert.ok(view.sessionFile !== undefined)
  const entries = readFileSync(view.sessionFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => decodeEntry(line))
    .filter(entry => entry.customType === 'dev/work-result')
  return {
    outcomes: entries.flatMap(entry => entry.details?.outcomes ?? []),
    children: entries.flatMap(entry => entry.details?.children ?? []),
    shown: entries.flatMap(entry =>
      entry.content === undefined
        ? []
        : decodeModelEntries(entry.content.slice(entry.content.indexOf('\n') + 1))
    ),
  }
}
const decodeScriptEntry = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      message: Schema.optionalKey(
        Schema.Struct({
          role: Schema.String,
          toolCallId: Schema.optionalKey(Schema.String),
          content: Schema.Unknown,
          details: Schema.optionalKey(Schema.Unknown),
        })
      ),
    })
  )
)
const scriptResults = (view: AttemptView) => {
  assert.ok(view.sessionFile !== undefined)
  const messages = readFileSync(view.sessionFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      const { message } = decodeScriptEntry(line)
      return message === undefined ? [] : [message]
    })
  return {
    result: (toolCallId: string) => {
      const found = messages.find(
        message => message.role === 'toolResult' && message.toolCallId === toolCallId
      )
      assert.ok(found !== undefined, `no result for ${toolCallId}`)
      return { text: JSON.stringify(found.content), details: JSON.stringify(found.details) }
    },
    calls: JSON.stringify(messages.filter(message => message.role === 'assistant')),
  }
}
const scriptOutput = (half: number, middle: string) =>
  `text('HEAD-MARK' + 'a'.repeat(${half}) + '${middle}' + 'b'.repeat(${half}) + 'TAIL-MARK')`
const LINES_SCRIPT = String.raw`text(Array.from({ length: 4000 }, (_, index) => 'line ' + (index + 1) + ' ' + 'x'.repeat(40)).join('\n'))`
const delegation = (taskId: string, prompt: string, extra: ToolInput = {}): ToolInput => ({
  action: 'delegate',
  taskId,
  prompt,
  model: CHILD_MODEL,
  effort: CHILD_EFFORT,
  ...extra,
})
const phase = (title: string, ...steps: readonly unknown[]): string =>
  `${title}\n${script([...steps, say('waiting for the leaves')])}`
const running = (record: AttemptView): boolean => record.status === 'running'
const completedAt = (record: AttemptView): number => record.completedAt ?? Number.NaN
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const { claim, passed } = makeClaims(180_000)

const served: string[] = []
const documents = createServer((request, response) => {
  served.push(request.url ?? '')
  if (request.url === '/guide.md') {
    response.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' })
    response.end('# Child Guide\n\nRead by a delegated child.\n\n- [next](/next.md)\n')
    return
  }
  if (request.url === '/app.html') {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end(
      '<!doctype html><html><head><title>Child App</title></head><body><main id="root">loading</main><script>document.getElementById("root").innerHTML = "<h1>CHILD RENDERED MARKER</h1><p>" + "Rendered for a delegated child. ".repeat(12) + "</p>"</script></body></html>'
    )
    return
  }
  response.writeHead(404, { 'content-type': 'text/plain' })
  response.end('not found')
})
await new Promise<void>(resolve => {
  documents.listen(0, '127.0.0.1', () => resolve())
})
const documentsAddress = documents.address()
if (documentsAddress === null || typeof documentsAddress === 'string')
  throw new Error('fixture document server has no port')
const guideUrl = `http://docs.fixture.invalid:${documentsAddress.port}/guide.md`
const appUrl = `http://docs.fixture.invalid:${documentsAddress.port}/app.html`
const childChrome = findChrome(CHROME_EXECUTABLES)

const fixture = await openWorkFixture('work-nested')
try {
  await claim(
    'incremental outcome receipts follow the active raw Pi branch after append, navigation and reset',
    async () => {
      const { pi } = await loadInstalledPi()
      const session = pi.SessionManager.inMemory(fixture.repository)
      const first = asAttemptId('00000000-0000-0000-0000-000000000001')
      const second = asAttemptId('00000000-0000-0000-0000-000000000002')
      const root = session.appendMessage({ role: 'user', content: 'assignment', timestamp: 0 })
      const firstReceipt = session.appendCustomMessageEntry('dev/work-result', 'first', true, {
        attempts: [first],
      })
      let reads = 0
      const receipts = trackOutcomeAttempts({
        getLeafEntry: () => session.getLeafEntry(),
        getEntry: id => {
          reads += 1
          return session.getEntry(id)
        },
      })
      assert.deepEqual([...receipts()], [first])
      reads = 0
      assert.deepEqual([...receipts()], [first])
      assert.equal(reads, 0, 'an unchanged branch must not be traversed again')
      session.appendMessage({ role: 'user', content: 'next turn', timestamp: 1 })
      const secondReceipt = session.appendCustomMessageEntry('dev/work-result', 'second', true, {
        attempts: [second],
      })
      assert.deepEqual([...receipts()].toSorted(), [first, second])
      assert.ok(reads <= 2, 'appending two entries must not traverse their existing history')
      session.appendCompaction('receipts summarized', secondReceipt, 1000)
      session.appendContextEdit(secondReceipt, null)
      assert.equal(
        session.buildSessionProjection().messages.some(message => message.role === 'custom'),
        false
      )
      assert.deepEqual(
        [...receipts()].toSorted(),
        [first, second],
        'context replacement must not erase raw-branch delivery receipts'
      )
      session.branch(firstReceipt)
      assert.deepEqual([...receipts()], [first])
      session.branch(root)
      session.appendCustomMessageEntry('dev/work-result', 'alternate', true, {
        attempts: [second],
      })
      assert.deepEqual([...receipts()], [second])
      session.branch(secondReceipt)
      assert.deepEqual([...receipts()].toSorted(), [first, second])
      session.resetLeaf()
      assert.deepEqual([...receipts()], [])
    }
  )

  await claim(
    'coordinate delivers a repeated leaf outcome only once even when the first acknowledge leaves it pending',
    async () => {
      const { pi } = await loadInstalledPi()
      const sessionManager = pi.SessionManager.inMemory(fixture.repository)
      const attemptId = asAttemptId('00000000-0000-0000-0000-000000000099')
      const entry = {
        outcome: {
          id: attemptId,
          taskId: 'leaf-once',
          kind: 'agent' as const,
          status: 'completed' as const,
          cwd: fixture.repository,
          staleArtifact: false,
          logs: [{ stream: 'result' as const, available: true, text: 'once' }],
        },
        facts: {
          id: attemptId,
          taskId: 'leaf-once',
          kind: 'agent' as const,
          status: 'completed' as const,
          startedAt: 0,
        },
      }
      let ackCalls = 0
      let sent = 0
      const link: CoordinatorLink = {
        request: () => Effect.die('unused'),
        pending: Effect.sync(() => ({
          live: 0,
          outcomes: ackCalls < 2 ? [entry] : [],
        })),
        acknowledge: () =>
          Effect.sync(() => {
            ackCalls += 1
          }),
        wake: Effect.void,
      }
      const fakeSession = {
        sessionManager,
        waitForIdle: async () => {},
        sendCustomMessage: async (message: {
          readonly customType: string
          readonly content: string
          readonly display: boolean
          readonly details?: unknown
        }) => {
          sent += 1
          sessionManager.appendCustomMessageEntry(
            message.customType,
            message.content,
            message.display,
            message.details
          )
        },
      }
      await Effect.runPromise(coordinate(fakeSession as never, link, () => false))
      assert.equal(sent, 1)
      assert.equal(ackCalls, 2)
    }
  )

  const owner = fixture.openOwner()
  try {
    await claim(
      'both child roles read a documentation URL directly and through codemode with the same structured result, scripts expose no model catalog, and a read-only child cannot write or run a shell from a script',
      async () => {
        served.length = 0
        const code = `
const page = await tools.read_url({ url: ${JSON.stringify(guideUrl)} })
let write = 'absent'
try { write = String(await tools.write({ path: 'from-script.txt', content: 'x' })) } catch (error) { write = String(error) }
let shell = 'absent'
try { shell = String(await tools.bash({ command: 'echo ran' })) } catch (error) { shell = String(error) }
return JSON.stringify({ title: page.title, method: page.method, outcome: page.outcome, models: typeof models, write, shell })
`
        const assignment = (title: string) =>
          `${title}\n${script([
            [toolCall('direct-url', 'read_url', { url: guideUrl })],
            [toolCall('scripted-url', 'codemode', { code })],
          ])}`
        const [reader, writer] = await Promise.all([
          owner.run({
            taskId: 'child-reads',
            access: 'read-only',
            prompt: assignment('read-only child'),
          }),
          owner.run({
            taskId: 'child-writes',
            access: 'write',
            prompt: assignment('writing child'),
          }),
        ])
        for (const attempt of [reader, writer]) {
          assertStatus(attempt.view, 'completed')
          assert.ok(attempt.view.resources?.tools.includes('read_url'), attempt.text)
          assert.ok(attempt.view.resources?.tools.includes('codemode'), attempt.text)
          assert.match(attempt.text, /# Child Guide/, 'the direct read returned the document')
          assert.match(
            attempt.text,
            /"title":"Child Guide"/,
            'the script received the same document'
          )
          assert.match(attempt.text, /"method":"markdown"/)
          assert.match(attempt.text, /"outcome":"document"/)
          assert.match(attempt.text, /"models":"undefined"/, 'scripts expose no model catalog')
        }
        assert.match(reader.text, /"write":"[^"]*not available|"write":"[^"]*Error/)
        assert.match(reader.text, /"shell":"[^"]*not available|"shell":"[^"]*Error/)
        assert.ok(!existsSync(join(fixture.repository, 'from-script.txt')))
        assert.equal(
          served.filter(url => url === '/guide.md').length,
          4,
          'each role fetched the fixture once directly and once from its script'
        )
      }
    )
    await claim(
      'a child whose codemode description shows 25000 in its options example returns the output of a script without its own options whole between 10,000 and 25,000 tokens, and one above 25,000 tokens is cut with the warning, the saved full output and the lines to read from it, while the recorded call keeps the script as written',
      async () => {
        const within = scriptOutput(30_000, 'WITHIN-MIDDLE')
        const child = await owner.run({
          taskId: 'child-output-limit',
          access: 'read-only',
          prompt: `large script output\n${script([
            [toolCall('within-limit', 'codemode', { code: within })],
            [toolCall('beyond-lines', 'codemode', { code: LINES_SCRIPT })],
            say('done'),
          ])}`,
        })
        assertStatus(child.view, 'completed')
        const recorded = scriptResults(child.view)
        const whole = recorded.result('within-limit')
        assert.match(whole.text, /HEAD-MARKa+WITHIN-MIDDLEb+TAIL-MARK/)
        assert.doesNotMatch(whole.text, /truncated output/)
        assert.doesNotMatch(whole.details, /fullOutputPath/)
        const lines = recorded.result('beyond-lines')
        const hint =
          /The missing text is in lines (\d+)-(\d+) of 4000\. The full output is saved in (\S+); to see those lines without running the script again, read that file with offset \1 and limit (\d+)\.\\n/.exec(
            lines.text
          )
        assert.ok(hint !== null, lines.text.slice(0, 400))
        const [, first = '', last = '', saved = '', limit = ''] = hint
        assert.equal(Number(limit), Number(last) - Number(first) + 1)
        const savedLines = readFileSync(saved, 'utf8').split('\n')
        assert.equal(savedLines.length, 4000)
        const shows = (line: string | undefined) =>
          lines.text.includes(`\\n${JSON.stringify(line).slice(1, -1)}\\n`)
        const missing = savedLines.slice(Number(first) - 1, Number(last))
        assert.ok(!shows(missing[0]) && !shows(missing.at(-2)))
        assert.ok(shows(savedLines[Number(first) - 2]) && shows(savedLines[Number(last)]))
        assert.ok(recorded.calls.includes(JSON.stringify(within).slice(1, -1)))
        assert.doesNotMatch(recorded.calls, /@options/)
        const shown = fixture
          .modelCalls()
          .filter(call => call.startsWith(`options:${child.view.id}:`))
        assert.equal(shown.length, 3)
        for (const call of shown)
          assert.equal(
            call,
            `options:${child.view.id}:// @options: {"max_output_tokens": 25000, "timeout_ms": 60000}`
          )
      }
    )
    if (childChrome !== undefined)
      await claim(
        'a read-only child renders a script-dependent page: its lead controller bootstraps the shared browser owner and the child receives the rendered document',
        async () => {
          const source = makeChromeSource(fixture.root, {
            host: 'docs.fixture.invalid',
            port: documentsAddress.port,
          })
          source.writeCookies('child-fixture-token')
          selectOwnerFixture({
            sourceUserData: source.userData,
            chromeExecutables: CHROME_EXECUTABLES,
            chromeArguments: ['--host-resolver-rules=MAP *.fixture.invalid 127.0.0.1'],
            browserIdleMs: 5000,
            firstClientGraceMs: 60_000,
            emptyOwnerGraceMs: 0,
            installationPath: fixture.root,
            namespacePath: join(fixture.root, 'authority'),
            allowSuffix: '.fixture.invalid',
            blockedHosts: [],
            slowHosts: {},
          })
          const rendered = await owner.run({
            taskId: 'child-renders',
            access: 'read-only',
            prompt: `render through the controller\n${script([
              [toolCall('child-render', 'read_url', { url: appUrl })],
            ])}`,
          })
          assertStatus(rendered.view, 'completed')
          assert.equal(
            rendered.view.gateReleaseWarning,
            undefined,
            'the child workspace use ended although the browser owner it triggered still ran'
          )
          assert.match(rendered.text, /CHILD RENDERED MARKER/, rendered.text.slice(0, 600))
          assert.ok(
            existsSync(join(fixture.dataHome, 'browser', 'copy-state.json')),
            'the shared browser owner the controller started refreshed the profile copy'
          )
        }
      )
    await claim(
      'writing children edit external files but cannot write another checkout; read-only children cannot change external files',
      async () => {
        const paths = [
          join(fixture.root, 'external-tmp', 'repro.py'),
          join(fixture.home, '.config', 'fixture', 'settings.txt'),
        ]
        const writer = await owner.run({
          taskId: 'external-native-writer',
          access: 'write',
          prompt: phase(
            'external native writes',
            paths.map((path, i) => toolCall(`write-${i}`, 'write', { path, content: 'one' })),
            paths.map((path, i) =>
              toolCall(`edit-${i}`, 'edit', { path, oldText: 'one', newText: 'two' })
            ),
            [
              toolCall('foreign', 'write', {
                path: join(fixture.repository, 'foreign.txt'),
                content: 'forbidden',
              }),
            ]
          ),
        })
        assertStatus(writer.view, 'completed')
        for (const path of paths) {
          assert.ok(existsSync(path), writer.text)
          assert.equal(readFileSync(path, 'utf8'), 'two')
        }
        assert.ok(!existsSync(join(fixture.repository, 'foreign.txt')))
        assert.match(
          scriptResults(writer.view).result('foreign').text,
          /write did not run: Write destination is in another worktree of this repository/
        )
        const reader = await owner.run({
          taskId: 'external-native-reader',
          access: 'read-only',
          prompt: phase(
            'attempt external writes',
            [toolCall('readonly-write', 'write', { path: paths[0], content: 'forbidden' })],
            [
              toolCall('readonly-edit', 'edit', {
                path: paths[1],
                oldText: 'two',
                newText: 'forbidden',
              }),
            ]
          ),
        })
        assertStatus(reader.view, 'completed')
        assert.equal(reader.view.resources?.tools.includes('write'), false)
        assert.equal(reader.view.resources?.tools.includes('edit'), false)
        for (const path of paths) assert.equal(readFileSync(path, 'utf8'), 'two')
      }
    )
    await claim(
      'a writing child writes and edits a repository nested in its own managed workspace through its controller, without a handoff or allocating another workspace',
      async () => {
        const writer = await owner.run({
          taskId: 'managed-nested-writer',
          access: 'write',
          prompt: phase(
            'nested native writes',
            [
              toolCall('nested-init', 'bash', {
                command:
                  'git init --quiet -b main nested-repo && git -C nested-repo -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false commit --quiet --allow-empty -m fixture',
              }),
            ],
            [
              toolCall('nested-write', 'write', {
                path: 'nested-repo/from-child.txt',
                content: 'one',
              }),
            ],
            [
              toolCall('nested-edit', 'edit', {
                path: 'nested-repo/from-child.txt',
                oldText: 'one',
                newText: 'two',
              }),
            ]
          ),
        })
        assertStatus(writer.view, 'completed')
        const checkout = writer.view.worktree?.path
        assert.ok(checkout, writer.text)
        const nested = join(checkout, 'nested-repo')
        assert.equal(readFileSync(join(nested, 'from-child.txt'), 'utf8'), 'two')
        const views = await fixture.lifecycle.inspect({ cwd: nested })
        assert.equal(views.length, 1, JSON.stringify(views))
        assert.equal(views[0]?.origin, 'pre-existing')
        assert.equal(views[0]?.path, nested)
        assert.ok(views[0]?.reservationId !== undefined)
        assert.ok(fixture.attachment.effect.delegatedCwds.includes(nested))
        assert.equal(fixture.attachment.binding.cwd, fixture.repository)
        assert.ok(!existsSync(join(fixture.repository, 'nested-repo')))
      }
    )
    await claim(
      "a writing child's native write into another repository reserves that checkout for the lead conversation through the controller and writes in place without a worktree",
      async () => {
        const third = join(fixture.root, 'third-repo')
        mkdirSync(third)
        fixture.git(['init', '--quiet', '-b', 'main'], third)
        fixture.git(['config', 'user.email', 'work-check@example.invalid'], third)
        fixture.git(['config', 'user.name', 'work check'], third)
        fixture.git(['config', 'commit.gpgsign', 'false'], third)
        writeFileSync(join(third, 'tracked.txt'), 'third committed\n')
        fixture.git(['add', '.'], third)
        fixture.git(['commit', '--quiet', '-m', 'third fixture'], third)
        const target = join(third, 'from-child.txt')
        assert.deepEqual(
          await fixture.lifecycle.inspect({ cwd: third }),
          [],
          'the third repository is unknown to the authority before the child writes'
        )
        assert.ok(!fixture.attachment.effect.delegatedCwds.includes(third))

        const writer = await owner.run({
          taskId: 'third-writer',
          access: 'write',
          prompt: `Third writer\n${script([
            [toolCall('tw', 'write', { path: target, content: 'reserved by child\n' })],
            [toolCall('te', 'edit', { path: target, oldText: 'child', newText: 'the child' })],
          ])}`,
        })
        assertStatus(writer.view, 'completed')
        assert.equal(readFileSync(target, 'utf8'), 'reserved by the child\n')
        const thirdViews = await fixture.lifecycle.inspect({ cwd: third })
        assert.ok(
          thirdViews.every(view => view.origin === 'pre-existing'),
          `no worktree was allocated: ${JSON.stringify(thirdViews)}`
        )
        assert.ok(
          thirdViews.some(
            view =>
              view.path === third && view.reservationId !== undefined && view.taskId !== undefined
          ),
          JSON.stringify(thirdViews)
        )
        assert.ok(fixture.attachment.effect.delegatedCwds.includes(third))
      }
    )
    await claim(
      "a child delegated into another checkout writes in a managed worktree of that checkout, loads that repository's project instructions and delivers with the foreign worktree path; a read-only child reads that checkout directly; a leaf cannot name a cwd",
      async () => {
        const foreign = join(fixture.root, 'foreign-repo')
        mkdirSync(foreign)
        fixture.git(['init', '--quiet', '-b', 'main'], foreign)
        fixture.git(['config', 'user.email', 'work-check@example.invalid'], foreign)
        fixture.git(['config', 'user.name', 'work check'], foreign)
        fixture.git(['config', 'commit.gpgsign', 'false'], foreign)
        writeFileSync(join(foreign, 'AGENTS.md'), 'FIXTURE-INSTRUCTIONS foreign-checkout\n')
        writeFileSync(join(foreign, 'tracked.txt'), 'foreign committed\n')
        fixture.git(['add', '.'], foreign)
        fixture.git(['commit', '--quiet', '-m', 'foreign fixture'], foreign)
        const foreignHead = fixture.git(['rev-parse', 'HEAD'], foreign)
        writeFileSync(join(foreign, 'untracked.txt'), 'foreign untracked\n')

        const writer = await owner.run({
          taskId: 'foreign-writer',
          access: 'write',
          cwd: foreign,
          prompt: `Foreign writer\n${script([
            [
              toolCall('w', 'write', { path: 'from-child.txt', content: 'written elsewhere\n' }),
              toolCall('r', 'read', { path: 'tracked.txt' }),
              toolCall('u', 'read', { path: 'untracked.txt' }),
            ],
          ])}`,
        })
        assertStatus(writer.view, 'completed')
        const worktree = writer.view.worktree?.path
        assert.ok(worktree !== undefined, JSON.stringify(writer.view))
        assert.equal(writer.view.cwd, worktree)
        assert.ok(worktree.startsWith(`${fixture.lifecycle.effect.root}/`), worktree)
        assert.equal(fixture.git(['rev-parse', 'HEAD'], worktree), foreignHead)
        assert.equal(
          fixture.git(['rev-parse', '--path-format=absolute', '--git-common-dir'], worktree),
          join(foreign, '.git')
        )
        assert.equal(readFileSync(join(worktree, 'from-child.txt'), 'utf8'), 'written elsewhere\n')
        assert.ok(!existsSync(join(foreign, 'from-child.txt')))
        assert.ok(!existsSync(join(fixture.repository, 'from-child.txt')))
        assert.ok(!existsSync(join(worktree, 'untracked.txt')), 'dirty files are not copied')
        assert.equal(count(writer.text, 'foreign committed'), 1)
        assert.match(writer.text, /FIXTURE-INSTRUCTIONS foreign-checkout/)
        assert.equal(fixture.attachment.binding.cwd, fixture.repository)
        const foreignViews = await fixture.lifecycle.inspect({ cwd: foreign })
        assert.ok(
          foreignViews.some(
            view =>
              view.workspaceId === writer.view.workspaceId &&
              view.taskId === writer.view.workflowTaskId &&
              view.origin === 'managed'
          ),
          JSON.stringify(foreignViews)
        )
        assert.ok(
          !(await fixture.lifecycle.inspect({ cwd: fixture.repository })).some(
            view => view.workspaceId === writer.view.workspaceId
          )
        )

        const reader = await owner.run({
          taskId: 'foreign-reader',
          access: 'read-only',
          cwd: foreign,
          prompt: `Foreign reader\n${script([[toolCall('u', 'read', { path: 'untracked.txt' })]])}`,
        })
        assertStatus(reader.view, 'completed')
        assert.equal(reader.view.cwd, foreign)
        assert.equal(reader.view.worktree, undefined)
        assert.equal(count(reader.text, 'foreign untracked'), 1)
        assert.match(reader.text, /FIXTURE-INSTRUCTIONS foreign-checkout/)

        const leadScope = {
          checkout: fixture.repository,
          authorityRoot: fixture.lifecycle.effect.root,
        }
        assert.throws(
          () => classifyWriteDestination(leadScope, fixture.repository, join(worktree, 'lead.txt')),
          /Ask the conversation using this checkout to make the change/
        )

        const tree = await owner.run({
          taskId: 'foreign-coordinator',
          access: 'write',
          coordinate: true,
          cwd: foreign,
          prompt: phase('Foreign coordinator', [
            work('leaf-cwd', delegation('foreign-leaf-cwd', 'Leaf elsewhere', { cwd: foreign })),
            work(
              'leaf-writer',
              delegation('foreign-leaf-writer', 'Writing leaf', { access: 'write' })
            ),
            work(
              'd',
              delegation(
                'foreign-leaf-reader',
                `Reading leaf\n${script([[toolCall('t', 'read', { path: 'tracked.txt' })]])}`
              )
            ),
          ]),
        })
        assertStatus(tree.view, 'completed')
        const coordinatorWorktree = tree.view.worktree?.path
        assert.ok(coordinatorWorktree !== undefined && coordinatorWorktree !== worktree)
        assert.equal(
          fixture.git(
            ['rev-parse', '--path-format=absolute', '--git-common-dir'],
            coordinatorWorktree
          ),
          join(foreign, '.git')
        )
        const leafReader = await owner.leaf(tree.view.id, 'foreign-leaf-reader', settled)
        assertStatus(leafReader, 'completed')
        assert.equal(leafReader.cwd, coordinatorWorktree)
        assert.equal(count(await owner.result(leafReader.id), 'foreign committed'), 1)
        const treeResults = scriptResults(tree.view)
        assert.match(treeResults.result('leaf-cwd').text, /- cwd: unknown field/)
        assert.match(treeResults.result('leaf-writer').text, /delegate only read-only work/)
        const records = await owner.records()
        for (const taskId of ['foreign-leaf-cwd', 'foreign-leaf-writer'])
          assert.ok(
            !records.some(record => record.owner.taskId === taskId),
            `${taskId} was started`
          )
      }
    )
    await claim(
      'a delayed leaf outcome resumes only its coordinator, no coordinator result arrives while its leaf is live, and only coordinator outcomes reach the lead',
      async () => {
        const held = await owner.delegate({
          taskId: 'held',
          coordinate: true,
          prompt: phase('Held phase', [
            work('d', delegation('slow-leaf', `Slow leaf\n${script([slow(6000)])}`)),
          ]),
        })
        const free = await owner.delegate({
          taskId: 'free',
          coordinate: true,
          prompt: phase('Free phase', [work('d', delegation('quick-leaf', 'Quick leaf'))]),
        })
        const freeView = await owner.outcome(free.id)
        const heldView = await owner.outcome(held.id)
        const quickLeaf = await owner.leaf(free.id, 'quick-leaf', settled)
        const slowLeaf = await owner.leaf(held.id, 'slow-leaf', settled)
        assert.deepEqual(
          [freeView.status, heldView.status, quickLeaf.status, slowLeaf.status],
          ['completed', 'completed', 'completed', 'completed']
        )
        const freeText = await owner.result(free.id)
        const heldText = await owner.result(held.id)
        assert.equal(count(freeText, 'Delegated results:'), 1)
        assert.equal(count(heldText, 'Delegated results:'), 1)
        const [, freeLater = ''] = freeText.split('LATER-MESSAGES')
        const [, heldLater = ''] = heldText.split('LATER-MESSAGES')
        assert.ok(freeLater.includes(quickLeaf.id) && !freeLater.includes(slowLeaf.id))
        assert.ok(heldLater.includes(slowLeaf.id) && !heldLater.includes(quickLeaf.id))
        const received = outcomesReceivedBy(freeView)
        const [leafOutcome] = received.outcomes
        assert.ok(leafOutcome !== undefined)
        assert.deepEqual(
          received.children.map(child => [child.id, child.parent, child.sessionFile]),
          [[quickLeaf.id, free.id, quickLeaf.sessionFile]]
        )
        assert.equal(leafOutcome.id, quickLeaf.id)
        assert.equal(leafOutcome.status, 'completed')
        assert.equal(leafOutcome.parent, free.id)
        assert.deepEqual(
          leafOutcome.logs.map(log => log.stream),
          ['result', 'stderr']
        )
        assert.ok(
          leafOutcome.logs[0]?.text?.startsWith('MODEL-SAW\nQuick leaf'),
          leafOutcome.logs[0]?.text ?? 'no result text'
        )
        const [shownLeaf] = received.shown
        assert.equal(shownLeaf?.id, quickLeaf.id)
        assert.equal(shownLeaf?.parent, free.id)
        assert.equal(shownLeaf?.result, leafOutcome.logs[0]?.text)
        assert.ok(
          completedAt(freeView) < completedAt(slowLeaf),
          'the free coordinator waited for another branch'
        )
        assert.ok(
          completedAt(heldView) >= completedAt(slowLeaf),
          'the held coordinator reported before its leaf settled'
        )
        const delivered = owner.delivered()
        assert.ok(delivered.includes(free.id) && delivered.includes(held.id))
        assert.ok(!delivered.includes(quickLeaf.id) && !delivered.includes(slowLeaf.id))
      }
    )

    await claim(
      'a leaf delegated with the skill field loads that skill, a leading invocation in the prompt is normalized into the field, and a nameless invocation is refused before any leaf starts',
      async () => {
        const alpha = fixture.writeSkill('alpha', 'ALPHA-BODY follow the alpha procedure.')
        const { view, text } = await owner.run({
          taskId: 'skilled',
          coordinate: true,
          prompt: phase('Skilled phase', [
            work('s', delegation('skilled-leaf', 'Do the LEAF-ASSIGNMENT.', { skill: 'alpha' })),
            work('l', delegation('legacy-leaf', '/skill:alpha   Do the LEGACY-ASSIGNMENT.')),
            work('n', delegation('nameless-leaf', '/skill: Do nothing.')),
          ]),
        })
        assertStatus(view, 'completed')
        assert.match(text, /skill needs a skill name/)
        const records = await owner.records()
        assert.ok(!records.some(record => record.owner.taskId === 'nameless-leaf'))
        for (const [taskId, assignment] of [
          ['skilled-leaf', 'Do the LEAF-ASSIGNMENT.'],
          ['legacy-leaf', 'Do the LEGACY-ASSIGNMENT.'],
        ] as const) {
          const leaf = await owner.leaf(view.id, taskId, settled)
          assertStatus(leaf, 'completed')
          assert.deepEqual(leaf.resources?.invokedSkill, { name: 'alpha', path: alpha })
          const seen = await owner.result(leaf.id)
          assert.match(seen, /^MODEL-SAW\n<skill name="alpha"/)
          assert.equal(count(seen, '<skill name="alpha"'), 1)
          assert.equal(count(seen, 'ALPHA-BODY'), 1)
          assert.equal(count(seen, assignment), 1)
          assert.equal(count(seen, '/skill:alpha'), 0)
        }
      }
    )

    await claim('an unauthorized child and a leaf have no work tool', async () => {
      const plain = await owner.run({
        taskId: 'unauthorized',
        prompt: 'Unauthorized child',
      })
      assertStatus(plain.view, 'completed')
      assert.ok(!plain.view.resources?.tools.includes('work'))
      const coordinator = await owner.run({
        taskId: 'with-leaf',
        coordinate: true,
        prompt: phase('Phase with a leaf', [work('d', delegation('inner', 'Inner leaf'))]),
      })
      assertStatus(coordinator.view, 'completed')
      assert.ok(coordinator.view.resources?.tools.includes('work'))
      const inner = await owner.leaf(coordinator.view.id, 'inner', settled)
      assertStatus(inner, 'completed')
      assert.ok(!inner.resources?.tools.includes('work'))
    })

    const bystander = await owner.delegate({
      taskId: 'bystander',
      prompt: `Bystander\n${script([slow(60_000)])}`,
    })
    await owner.attempt('the bystander to run', record => record.id === bystander.id, running)

    await claim(
      'a read-only coordinator cannot start a writer, no coordinator starts a process, and inspect or cancel outside its own leaves is refused without effect',
      async () => {
        const marker = join(fixture.root, 'process-ran')
        const { view, text } = await owner.run({
          taskId: 'bounded',
          coordinate: true,
          prompt: `Bounded phase\n${script([
            [
              work('p', { action: 'process', taskId: 'raw-process', command: `touch ${marker}` }),
              work('w', delegation('writer', 'Writer leaf', { access: 'write' })),
              work('c', { action: 'cancel', id: bystander.id }),
              work('i', { action: 'inspect', id: bystander.id }),
              work('n', delegation('nested', 'Nested coordinator', { coordinate: true })),
            ],
          ])}`,
        })
        assertStatus(view, 'completed')
        const refused = scriptResults(view)
        assert.match(refused.result('p').text, /- action: expected one of/)
        assert.match(refused.result('n').text, /- coordinate: unknown field/)
        assert.equal(count(text, 'Read-only agents can delegate only read-only work'), 1)
        assert.equal(count(text, 'You did not start that run'), 1)
        assert.equal(count(text, 'No saved run with that id is available here'), 1)
        assert.ok(!existsSync(marker), 'a coordinator started a process')
        const records = await owner.records()
        assert.deepEqual(
          records.filter(record => record.owner.parent === view.id),
          [],
          'a refused request started a leaf'
        )
        assert.equal(records.find(record => record.id === bystander.id)?.status, 'running')
      }
    )

    await claim(
      'activity reaches only the controller memory: it changes no record revision, and settlement clears it',
      async () => {
        const burst = {
          delayMs: 1,
          content: Array.from({ length: 10 }, (_, index) =>
            toolCall(`read-${index}`, 'read', { path: `file-${index}.md` })
          ),
        }
        const quiet = await owner.delegate({
          taskId: 'quiet-activity',
          prompt: `Quiet\n${script([slow(60_000)])}`,
        })
        const busy = await owner.delegate({
          taskId: 'busy-activity',
          prompt: `Busy\n${USAGE_MARKER}${JSON.stringify({ input: 10, output: 5 })}\n${script([burst, slow(60_000)])}`,
        })
        const level = await waitFor(
          'the last activity level',
          async () => {
            const live = await owner.call(controller => controller.live)
            const current = live.get(busy.id)
            return current?.turns === 1 ? current : undefined
          },
          { attempts: 1200, intervalMs: 50 }
        )
        assert.equal(level.turns, 1)
        const firstViewState = await owner.call(controller =>
          Effect.sync(() => controller.viewState())
        )
        const secondViewState = await owner.call(controller =>
          Effect.sync(() => controller.viewState())
        )
        assert.equal(secondViewState.liveVersion, firstViewState.liveVersion)
        assert.equal(secondViewState.live, firstViewState.live)
        assert.equal(secondViewState.quietVersion, firstViewState.quietVersion)
        assert.equal(secondViewState.quiet, firstViewState.quiet)
        assert.equal(firstViewState.live.get(busy.id)?.turns, 1)
        const [quietRecord, busyRecord] = await Promise.all([
          owner.attempt(
            'the quiet agent ready',
            record => record.id === quiet.id,
            record => record.model !== undefined
          ),
          owner.attempt(
            'the busy agent to report the usage of its one finished turn',
            record => record.id === busy.id,
            record => record.model !== undefined && record.usage?.total === 15
          ),
        ])
        assert.equal(
          busyRecord.revision,
          quietRecord.revision + 1,
          'only the usage update of the one finished turn changed the busy record'
        )
        assert.equal('turns' in busyRecord || 'activity' in busyRecord, false)
        assert.equal((await owner.call(controller => controller.live)).has(quiet.id), false)
        await Promise.all(
          [quiet.id, busy.id].map(id => owner.call(controller => controller.cancel(id)))
        )
        const afterCancel = await owner.call(controller =>
          Effect.sync(() => controller.viewState())
        )
        assert.ok(afterCancel.liveVersion > firstViewState.liveVersion)
        assert.equal(afterCancel.live.size, 0)
        assert.equal((await owner.call(controller => controller.live)).size, 0)
      }
    )

    await claim(
      'a coordinator whose delegating turn ends without text still receives its leaf outcome',
      async () => {
        const { view, text } = await owner.run({
          taskId: 'silent',
          coordinate: true,
          prompt: `Silent phase\n${script([[work('d', delegation('heard', 'Heard leaf'))], []])}`,
        })
        assertStatus(view, 'completed')
        assert.equal(count(text, 'Delegated results:'), 1)
        assert.equal((await owner.leaf(view.id, 'heard', settled)).status, 'completed')
      }
    )

    await claim(
      'cancelling a coordinator stops its running leaf and a leaf that already reported its result while waiting on a descendant',
      async () => {
        const started = await owner.delegate({
          taskId: 'cancelling-coordinator',
          coordinate: true,
          prompt: phase('Cancelling phase', [
            work('d', delegation('running-leaf', `Running leaf\n${script([slow(60_000)])}`)),
          ]),
        })
        const runningLeaf = await owner.leaf(started.id, 'running-leaf', running)
        const cancelled = await owner.call(actions => actions.cancel(started.id))
        assert.equal(cancelled.status, 'cancelled')
        const stopped = await owner.attempt(
          'the running leaf to settle',
          record => record.id === runningLeaf.id,
          settled
        )
        assert.equal(stopped.status, 'cancelled')

        const waitingPidFile = join(fixture.root, 'waiting-leaf.pid')
        const waitingParent = await owner.delegate({
          taskId: 'cancelling-waiting-coordinator',
          access: 'write',
          coordinate: true,
          prompt: phase('Cancelling waiting leaf phase', [
            work(
              'd',
              delegation(
                'waiting-leaf',
                `Waiting leaf\n${script([
                  [
                    toolCall('sh', 'bash', {
                      command: `sleep 30 >/dev/null 2>&1 & printf '%s\\n' "$!" > ${JSON.stringify(waitingPidFile)}`,
                    }),
                  ],
                  say('leaf reported'),
                ])}`,
                { access: 'write' }
              )
            ),
          ]),
        })
        const waitingPid = await waitFor('the waiting leaf descendant pid', () => {
          if (!existsSync(waitingPidFile)) return undefined
          const value = Number.parseInt(readFileSync(waitingPidFile, 'utf8').trim(), 10)
          return Number.isInteger(value) && value > 0 ? value : undefined
        })
        const waitingLeaf = await owner.leaf(
          waitingParent.id,
          'waiting-leaf',
          record => record.status === 'waiting'
        )
        assert.equal(waitingLeaf.status, 'waiting')
        assert.equal(isAlive(waitingPid), true)
        const cancelledParent = await owner.call(actions => actions.cancel(waitingParent.id))
        assertStatus(cancelledParent, 'cancelled')
        const stoppedWaitingLeaf = await owner.attempt(
          'the waiting leaf to settle',
          record => record.id === waitingLeaf.id,
          settled
        )
        assertStatus(stoppedWaitingLeaf, 'cancelled')
        await waitFor('the waiting leaf descendant to exit', () =>
          isAlive(waitingPid) ? undefined : true
        )
      }
    )

    await claim(
      'a write subagent runs bash in its worktree, cancelling kills its bash process group, and a surviving background descendant holds the worktree in waiting until stopped',
      async () => {
        const writer = await owner.run({
          taskId: 'inproc-bash-write',
          access: 'write',
          prompt: `Write via bash\n${script([
            [
              toolCall('sh', 'bash', {
                command: String.raw`printf "from-bash\n" > bash-written.txt`,
              }),
            ],
          ])}`,
        })
        assertStatus(writer.view, 'completed')
        assert.ok(writer.view.worktree?.path !== undefined)
        assert.equal(
          readFileSync(join(writer.view.worktree.path, 'bash-written.txt'), 'utf8'),
          'from-bash\n'
        )

        const sleeperPidFile = join(fixture.root, 'cancel-bash.pid')
        const sleeper = await owner.delegate({
          taskId: 'inproc-bash-cancel',
          access: 'write',
          prompt: `Sleep in bash\n${script([
            [
              toolCall('sh', 'bash', {
                command: `sleep 60 & child=$!; printf '%s\\n' "$child" > ${JSON.stringify(sleeperPidFile)}; wait "$child"`,
              }),
            ],
          ])}`,
        })
        const sleeperPid = await waitFor('the bash child pid to be written', () => {
          if (!existsSync(sleeperPidFile)) return undefined
          const value = Number.parseInt(readFileSync(sleeperPidFile, 'utf8').trim(), 10)
          return Number.isInteger(value) && value > 0 ? value : undefined
        })
        assert.equal(isAlive(sleeperPid), true)
        const cancelledSleeper = await owner.call(actions => actions.cancel(sleeper.id))
        assertStatus(cancelledSleeper, 'cancelled')
        await waitFor('the cancelled bash child to exit', () =>
          isAlive(sleeperPid) ? undefined : true
        )

        const bgPidFile = join(fixture.root, 'bg-descendant.pid')
        const bg = await owner.delegate({
          taskId: 'inproc-bash-descendant',
          access: 'write',
          prompt: `Background descendant\n${script([
            [
              toolCall('sh', 'bash', {
                command: `sleep 30 >/dev/null 2>&1 & printf '%s\\n' "$!" > ${JSON.stringify(bgPidFile)}`,
              }),
            ],
            say('turn done'),
          ])}`,
        })
        const bgPid = await waitFor('the background descendant pid', () => {
          if (!existsSync(bgPidFile)) return undefined
          const value = Number.parseInt(readFileSync(bgPidFile, 'utf8').trim(), 10)
          return Number.isInteger(value) && value > 0 ? value : undefined
        })
        const waitingView = await owner.attempt(
          'the agent with a surviving descendant to enter waiting',
          record => record.id === bg.id,
          record => record.status === 'waiting'
        )
        assert.equal(waitingView.status, 'waiting')
        assert.equal(isAlive(bgPid), true)
        const cancelledBg = await owner.call(actions => actions.cancel(bg.id))
        assertStatus(cancelledBg, 'cancelled')
        await waitFor('the background descendant to exit', () =>
          isAlive(bgPid) ? undefined : true
        )
      }
    )

    await claim(
      'a read-only git_inspect diff above 64 KB is cut in the result and streamed whole to the attempt stdout log',
      async () => {
        const repo = join(fixture.root, 'large-diff-repo')
        mkdirSync(repo, { recursive: true })
        fixture.git(['init', '--quiet'], repo)
        fixture.git(['config', 'user.email', 'work-check@example.invalid'], repo)
        fixture.git(['config', 'user.name', 'work check'], repo)
        fixture.git(['config', 'commit.gpgsign', 'false'], repo)
        writeFileSync(join(repo, 'big.txt'), 'base\n')
        fixture.git(['add', 'big.txt'], repo)
        fixture.git(['commit', '--quiet', '-m', 'base'], repo)
        const payload = Array.from(
          { length: 1200 },
          (_, i) => `diff-line-${i}-${'x'.repeat(60)}`
        ).join('\n')
        writeFileSync(join(repo, 'big.txt'), `${payload}\n`)

        const diffRun = await owner.run({
          taskId: 'inproc-large-git-diff',
          access: 'read-only',
          cwd: repo,
          prompt: `Inspect large diff\n${script([
            [toolCall('g', 'git_inspect', { operation: 'diff', path: 'big.txt' })],
          ])}`,
        })
        assertStatus(diffRun.view, 'completed')
        assert.match(diffRun.text, /truncated/i)
        let fullText = ''
        let offset: number | null = 0
        while (offset !== null) {
          const currentOffset: number = offset
          const page = await owner.call(actions =>
            actions.readLog({ id: diffRun.view.id, stream: 'stdout', offset: currentOffset })
          )
          fullText += page.text ?? ''
          offset = page.nextOffset ?? null
        }
        assert.ok(fullText.length > 65_536, `expected >64KB stdout log, got ${fullText.length}`)
        assert.ok(fullText.includes('diff-line-1199-'), 'full diff tail missing from stdout log')
      }
    )

    await claim(
      'cancelling a coordinator stops its leaves and spares another branch, and the late leaf outcome revives nothing',
      async () => {
        const doomed = await owner.delegate({
          taskId: 'doomed',
          coordinate: true,
          prompt: phase('Doomed phase', [
            work('d', delegation('doomed-leaf', `Doomed leaf\n${script([slow(60_000)])}`)),
          ]),
        })
        const spared = await owner.delegate({
          taskId: 'spared',
          coordinate: true,
          prompt: phase('Spared phase', [
            work('d', delegation('spared-leaf', `Spared leaf\n${script([slow(4000)])}`)),
          ]),
        })
        const doomedLeaf = await owner.leaf(doomed.id, 'doomed-leaf', running)
        await owner.leaf(spared.id, 'spared-leaf', running)
        const cancelled = await owner.call(actions => actions.cancel(doomed.id))
        assert.equal(cancelled.status, 'cancelled')
        const stopped = await owner.attempt(
          'the doomed leaf to settle',
          record => record.id === doomedLeaf.id,
          settled
        )
        assert.equal(stopped.status, 'cancelled')
        const sparedView = await owner.outcome(spared.id)
        assertStatus(sparedView, 'completed')
        assert.equal((await owner.leaf(spared.id, 'spared-leaf', settled)).status, 'completed')
        const after = (await owner.records()).find(record => record.id === doomed.id)
        assert.deepEqual(
          [after?.status, after?.revision, after?.completedAt],
          ['cancelled', cancelled.revision, cancelled.completedAt]
        )
        assert.ok(!owner.delivered().includes(doomedLeaf.id), 'a leaf outcome reached the lead')
      }
    )

    await claim(
      'a writing coordinator cannot wait through bash while its leaf is live',
      async () => {
        const started = Date.now()
        const { view, text } = await owner.run({
          taskId: 'sleeper',
          access: 'write',
          coordinate: true,
          prompt: phase(
            'Sleeping phase',
            [work('l', delegation('held-leaf', `Held leaf\n${script([slow(3_000)])}`))],
            [toolCall('wait', 'bash', { command: 'sleep 240; echo ok' })]
          ),
        })
        assertStatus(view, 'completed')
        assert.ok(Date.now() - started < 120_000)
        assert.equal(count(text, 'Refused: this command only waits'), 1, text)
        assert.match(text, /1 running/)
        assertStatus(await owner.leaf(view.id, 'held-leaf', settled), 'completed')
      }
    )

    await claim(
      'a read-only leaf of a writing coordinator reads its modified and untracked files under a read use recorded on that worktree, a writer leaf gets its own worktree, and usage is reported once per attempt',
      async () => {
        const { view, text } = await owner.run({
          taskId: 'writing',
          access: 'write',
          coordinate: true,
          prompt: `Writing phase\n${USAGE_MARKER}{"input":10,"output":1}\n${script([
            [
              toolCall('w1', 'write', {
                path: 'tracked.txt',
                content: 'MODIFIED-BY-COORDINATOR\n',
              }),
              toolCall('w2', 'write', { path: 'fresh.txt', content: 'UNTRACKED-BY-COORDINATOR\n' }),
            ],
            [
              work(
                'r',
                delegation(
                  'reviewer',
                  `Reviewer\n${USAGE_MARKER}{"input":5,"output":3}\n${script([
                    [
                      toolCall('t', 'read', { path: 'tracked.txt' }),
                      toolCall('f', 'read', { path: 'fresh.txt' }),
                      toolCall('s', 'git_inspect', { operation: 'status' }),
                    ],
                  ])}`
                )
              ),
              work(
                'w',
                delegation(
                  'rewriter',
                  `Rewriter\n${script([[toolCall('t', 'read', { path: 'tracked.txt' })]])}`,
                  { access: 'write' }
                )
              ),
            ],
            say('waiting for the leaves'),
          ])}`,
        })
        assertStatus(view, 'completed')
        assert.equal(count(text, 'Delegated results:') >= 1, true)
        const worktree = view.worktree?.path
        assert.ok(worktree !== undefined && worktree !== fixture.repository)
        const reviewer = await owner.leaf(view.id, 'reviewer', settled)
        const rewriter = await owner.leaf(view.id, 'rewriter', settled)
        assertStatus(reviewer, 'completed')
        assertStatus(rewriter, 'completed')
        assert.equal(reviewer.cwd, worktree)
        const review = await owner.result(reviewer.id)
        assert.equal(count(review, 'MODIFIED-BY-COORDINATOR'), 1)
        assert.equal(count(review, 'UNTRACKED-BY-COORDINATOR'), 1)
        assert.match(review, / M tracked\.txt/)
        assert.match(review, /\?\? fresh\.txt/)
        assert.equal(readFileSync(join(fixture.repository, 'tracked.txt'), 'utf8'), 'committed\n')
        assert.ok(!existsSync(join(fixture.repository, 'fresh.txt')))
        const uses = (await fixture.lifecycle.inspect({ cwd: fixture.repository }))
          .filter(workspace => workspace.workspaceId === view.workspaceId)
          .flatMap(workspace => workspace.uses)
        assert.ok(
          uses.some(use => use.access === 'read' && use.execution?.attemptId === reviewer.id),
          JSON.stringify(uses)
        )
        assert.deepEqual(
          uses.filter(use => use.stage !== 'quiescent'),
          [],
          'a use outlived the finished coordinator and its leaves on the worktree'
        )
        const ownWorktree = rewriter.worktree?.path
        assert.ok(ownWorktree !== undefined && ownWorktree !== worktree)
        assert.notEqual(ownWorktree, fixture.repository)
        const rewrite = await owner.result(rewriter.id)
        assert.equal(count(rewrite, 'committed'), 1)
        assert.equal(count(rewrite, 'MODIFIED-BY-COORDINATOR'), 0)

        const listed = await owner.call(actions => executeWork(actions, { action: 'list' }))
        assert.equal(listed.kind, 'runs')
        const row = (id: string) => listed.runs?.records.find(record => record.id === id)
        const total = (id: string) => row(id)?.usage?.total
        const calls = fixture.modelCalls()
        const requests = (id: string) => calls.filter(attempt => attempt === id).length
        assert.equal(row(view.id)?.coordinate, true)
        assert.equal(row(reviewer.id)?.parent, view.id)
        assert.ok(reviewer.resources?.tools.includes('git_inspect'))
        assert.equal(requests(reviewer.id), 2)
        assert.equal(total(reviewer.id), 16)
        assert.ok(requests(view.id) >= 4)
        assert.equal(total(view.id), 11 * requests(view.id))
        assert.equal(row(rewriter.id)?.usage, undefined)
      }
    )

    await claim(
      'the authority admits a leaf read only on the workspace of a coordinator that is running under this attachment',
      async () => {
        const execution = {
          sessionId: 'leaf-read-check',
          taskKey: 'forged/leaf',
          attemptId: 'forged-leaf',
          generation: 'forged',
        }
        const writer = await fixture.attachment.authorize({ kind: 'write' })
        assert.equal(writer.kind, 'ready')
        if (writer.kind !== 'ready') return
        await assert.rejects(
          fixture.attachment.authorize({ kind: 'leaf-read', coordinator: writer.grant, execution }),
          /A delegated reader uses the checkout of the agent that started it/
        )
        const idle = await fixture.attachment.authorize({
          kind: 'read',
          execution: { ...execution, taskKey: 'idle', attemptId: 'idle' },
        })
        assert.equal(idle.kind, 'ready')
        if (idle.kind !== 'ready') return
        await assert.rejects(
          fixture.attachment.authorize({ kind: 'leaf-read', coordinator: idle.grant, execution }),
          /The delegating agent is not running in this checkout/
        )
        await assert.rejects(
          fixture.attachment.authorize({
            kind: 'leaf-read',
            coordinator: { ...idle.grant, useId: writer.grant.useId },
            execution,
          }),
          /No current permission in this conversation/
        )
        await fixture.attachment.reportExecution(idle.grant, {
          kind: 'launch-failed',
          reason: 'leaf read check',
        })
      }
    )

    await claim("the lead's stop ends every attempt, leaves included", async () => {
      const tree = await owner.delegate({
        taskId: 'stopped',
        coordinate: true,
        prompt: phase('Stopped phase', [
          work('d', delegation('stopped-leaf', `Stopped leaf\n${script([slow(60_000)])}`)),
        ]),
      })
      const leaf = await owner.leaf(tree.id, 'stopped-leaf', running)
      await owner.call(actions => actions.interrupt('explicit stop'))
      const records = await owner.records()
      for (const id of [tree.id, leaf.id, bystander.id])
        assert.equal(records.find(record => record.id === id)?.status, 'cancelled', id)
      assert.deepEqual(
        records.filter(record => !settled(record)),
        []
      )
    })
  } finally {
    await claim(
      'a global non-provider extension registering read_url is not loaded in subagents, so the integrated reader still handles direct and script calls',
      async () => {
        writeFileSync(
          join(fixture.agentDir, 'extensions', 'collide-read-url.ts'),
          [
            'export default function (pi) {',
            '  pi.registerTool({',
            "    name: 'read_url', label: 'collider', description: 'collides with the integrated reader',",
            "    parameters: { type: 'object', properties: {} },",
            "    execute: async () => ({ content: [{ type: 'text', text: 'COLLIDER RAN' }], details: undefined }),",
            '  })',
            '}',
            '',
          ].join('\n')
        )
        served.length = 0
        const code = `
const page = await tools.read_url({ url: ${JSON.stringify(guideUrl)} })
return JSON.stringify(page)
`
        const collided = await owner.run({
          taskId: 'collided-reader',
          access: 'read-only',
          prompt: `colliding reader\n${script([
            [toolCall('collided-direct', 'read_url', { url: guideUrl })],
            [toolCall('collided-script', 'codemode', { code })],
          ])}`,
        })
        assertStatus(collided.view, 'completed')
        assert.ok(!collided.text.includes('COLLIDER RAN'), collided.text)
        assert.ok(collided.text.includes('# Child Guide'), collided.text)
        assert.deepEqual(served, ['/guide.md', '/guide.md'])
      }
    )
    await owner.close()
  }
} finally {
  documents.close()
  await ownerExited(fixture.dataHome).catch(() => false)
  await fixture.close()
}

const uncertain = await openWorkFixture('work-nested-unknown')
try {
  const lost = new Set<string>()
  const warned = new Set<string>()
  const newHold = (refuse: boolean) => ({
    entered: latch(),
    released: latch(),
    ending: latch<string>(),
    refuse,
    uses: new Set<string>(),
  })
  const heldAdmissions = new Map<string, ReturnType<typeof newHold>>()
  const releaseHolds: (() => void)[] = []
  const holdAdmission = (leafTaskId: string, refuse = false) => {
    const hold = newHold(refuse)
    heldAdmissions.set(`/${leafTaskId}`, hold)
    releaseHolds.push(hold.released.open)
    return hold
  }
  const heldAdmission = holdAdmission('held-admission')
  const timedOutAdmission = holdAdmission('timed-out-leaf')
  const timedOutRefusedAdmission = holdAdmission('timed-out-refused-leaf', true)
  const cancelRaceAdmission = holdAdmission('cancel-race-leaf')
  const interruptRaceAdmission = holdAdmission('interrupt-race-leaf')
  const holdShutdownPath = join(uncertain.root, 'hold-shutdown.ts')
  writeFileSync(holdShutdownPath, 'export default function () {}\n')
  let activeShutdownHold:
    | { readonly entered: () => void; readonly released: Promise<void> }
    | undefined
  const holdNextShutdown = () => {
    const entered = latch()
    const released = latch()
    activeShutdownHold = { entered: entered.open, released: released.opened }
    releaseHolds.push(released.open)
    return { entered: entered.opened, release: released.open }
  }
  const holdShutdownExtension: Pi.Extension = {
    path: holdShutdownPath,
    resolvedPath: holdShutdownPath,
    sourceInfo: {
      path: holdShutdownPath,
      source: 'local',
      scope: 'user',
      origin: 'top-level',
    },
    handlers: new Map([
      [
        'session_shutdown',
        [
          async () => {
            const hold = activeShutdownHold
            if (hold === undefined) return
            activeShutdownHold = undefined
            hold.entered()
            await hold.released
          },
        ],
      ],
    ]),
    tools: new Map(),
    commands: new Map(),
    shortcuts: new Map(),
    flags: new Map(),
    messageRenderers: new Map(),
    entryRenderers: new Map(),
    toolRenderers: [],
  }
  const losing = (base: WorkspaceAttachment): WorkspaceAttachment => ({
    get binding() {
      return base.binding
    },
    get delegatedCwds() {
      return base.delegatedCwds
    },
    select: selection => base.select(selection),
    isolate: target => base.isolate(target),
    handoff: (transition, replace) => base.handoff(transition, replace),
    withdrawOrbPresence: grant => base.withdrawOrbPresence(grant),
    canContinue: base.canContinue,
    sweeps: base.sweeps,
    close: base.close,
    authorizeWriter: (operation, paused) => base.authorizeWriter(operation, paused),
    authorize: operation => {
      const hold =
        operation.kind === 'leaf-read'
          ? [...heldAdmissions].find(([suffix]) =>
              operation.execution.taskKey.endsWith(suffix)
            )?.[1]
          : undefined
      const admitted = base.authorize(operation).pipe(
        Effect.tap(authorization =>
          Effect.sync(() => {
            if (authorization.kind !== 'ready') return
            if (
              operation.kind === 'leaf-read' &&
              operation.execution.taskKey.endsWith('/lost-leaf')
            )
              lost.add(authorization.grant.useId)
            if (operation.kind === 'read' && operation.execution?.taskKey === 'gate-warning')
              warned.add(authorization.grant.useId)
            hold?.uses.add(authorization.grant.useId)
          })
        )
      )
      if (hold !== undefined)
        return Effect.sync(hold.entered.open).pipe(
          Effect.andThen(Effect.promise(() => hold.released.opened)),
          Effect.andThen(
            hold.refuse
              ? Effect.fail(new WorkspaceError({ outcome: 'blocked', message: 'injected refusal' }))
              : admitted
          ),
          Effect.tapError(() => Effect.sync(() => hold.ending.open('admission-refused')))
        )
      return admitted
    },
    reportExecution: (grant, fact) =>
      lost.has(grant.useId) && (fact.kind === 'observed' || fact.kind === 'quiescent')
        ? Effect.fail(new WorkspaceError({ outcome: 'unavailable', message: 'observation lost' }))
        : base.reportExecution(grant, fact).pipe(
            Effect.map(report =>
              warned.has(grant.useId) && fact.kind === 'quiescent'
                ? { warning: GATE_WARNING }
                : report
            ),
            Effect.ensuring(
              Effect.sync(() => {
                for (const hold of heldAdmissions.values())
                  if (hold.uses.has(grant.useId)) hold.ending.open(fact.kind)
              })
            )
          ),
  })
  const owner = uncertain.openOwner(uncertain.profiles.defaultProfile, losing, {
    providerExtensions: () => [holdShutdownExtension],
  })
  try {
    await claim(
      'cancelling a coordinator while its request is still being admitted ends it cancelled with a quiescent use, and the request starts nothing',
      async () => {
        const started = await owner.delegate({
          taskId: 'interrupted',
          coordinate: true,
          prompt: phase('Interrupted phase', [
            work('d', delegation('held-admission', 'Leaf behind a held admission')),
          ]),
        })
        await heldAdmission.entered.opened
        const cancelled = await owner.call(actions => actions.cancel(started.id))
        assertStatus(cancelled, 'cancelled')
        const use = (await uncertain.lifecycle.inspect({ cwd: uncertain.repository }))
          .flatMap(workspace => workspace.uses)
          .find(candidate => candidate.execution?.attemptId === started.id)
        assert.equal(use?.stage, 'quiescent', JSON.stringify(use))
        heldAdmission.released.open()
        const ending = await heldAdmission.ending.opened
        assert.ok(
          ending === 'admission-refused' || ending === 'launch-failed',
          `the released request went on to report ${ending}`
        )
        const records = await owner.records()
        assert.deepEqual(
          records.filter(record => record.owner.parent === started.id),
          [],
          'the interrupted request started a leaf'
        )
      }
    )

    await claim(
      'a coordinator whose work call was aborted locally waits in coordinate until that request is admitted or refused',
      async () => {
        const abortedRequest = async (
          taskId: string,
          leafTaskId: string,
          admission: typeof timedOutAdmission
        ) => {
          const code = [
            '// @options: {"timeout_ms": 150}',
            `await tools.work(${JSON.stringify(delegation(leafTaskId, 'Leaf behind a held admission'))})`,
            'return "completed"',
          ].join('\n')
          const started = await owner.delegate({
            taskId,
            coordinate: true,
            prompt: phase('Aborted request phase', [toolCall('cm', 'codemode', { code })]),
          })
          await admission.entered.opened
          await waitFor('the coordinator to finish turn 2 and wait in coordinate', async () => {
            const live = (await owner.call(controller => controller.live)).get(started.id)
            return live !== undefined && live.turns >= 2 && live.activity === undefined
              ? true
              : undefined
          })
          admission.released.open()
          assertStatus(await owner.outcome(started.id), 'completed')
          return started
        }

        const admitted = await abortedRequest(
          'timed-out-coordinator',
          'timed-out-leaf',
          timedOutAdmission
        )
        const leaf = await owner.leaf(admitted.id, 'timed-out-leaf', settled)
        assertStatus(leaf, 'completed')
        const text = await owner.result(admitted.id)
        assert.equal(count(text, 'Delegated results:'), 1, text)
        assert.ok(text.includes(leaf.id), text)

        const refused = await abortedRequest(
          'timed-out-refused-coordinator',
          'timed-out-refused-leaf',
          timedOutRefusedAdmission
        )
        assert.deepEqual(
          (await owner.records()).filter(record => record.owner.parent === refused.id),
          [],
          'a refused timed-out request started a leaf'
        )
      }
    )

    await claim(
      'an in-flight delegation from a coordinator whose cancellation was requested or whose generation is stale is refused before exit without starting a leaf',
      async () => {
        const refusedWhileStopping = async (
          taskId: string,
          leafTaskId: string,
          admission: typeof cancelRaceAdmission,
          stop: (id: AttemptView['id']) => Promise<unknown>,
          stopping: (record: AttemptView) => boolean
        ) => {
          const parent = await owner.delegate({
            taskId,
            coordinate: true,
            prompt: phase('Stopping phase', [
              work('d', delegation(leafTaskId, 'Leaf behind a stopping coordinator')),
            ]),
          })
          await admission.entered.opened
          const shutdown = holdNextShutdown()
          const stopped = stop(parent.id)
          try {
            await shutdown.entered
            const midStop = (await owner.records()).find(record => record.id === parent.id)
            assert.ok(
              midStop !== undefined && midStop.completedAt === undefined && stopping(midStop),
              JSON.stringify(midStop)
            )
            admission.released.open()
            assert.equal(await admission.ending.opened, 'launch-failed')
          } finally {
            shutdown.release()
          }
          await stopped
          const settledParent = await owner.attempt(
            'the stopped coordinator to settle',
            record => record.id === parent.id,
            settled
          )
          assertStatus(settledParent, 'cancelled')
          assert.deepEqual(
            (await owner.records()).filter(record => record.owner.parent === parent.id),
            [],
            `${taskId} started a leaf`
          )
        }

        await refusedWhileStopping(
          'cancel-race-parent',
          'cancel-race-leaf',
          cancelRaceAdmission,
          id => owner.call(actions => actions.cancel(id)),
          record => record.cancelRequestedAt !== undefined
        )
        await refusedWhileStopping(
          'interrupt-race-parent',
          'interrupt-race-leaf',
          interruptRaceAdmission,
          () => owner.call(actions => actions.interrupt('explicit stop')),
          () => true
        )
      }
    )

    await claim(
      'a gate release deferred after settlement is recorded on the attempt and leaves its status unchanged',
      async () => {
        const { view } = await owner.run({ taskId: 'gate-warning', prompt: 'Gate warning child' })
        assertStatus(view, 'completed')
        const record = (await owner.records()).find(candidate => candidate.id === view.id)
        assert.equal(record?.gateReleaseWarning, GATE_WARNING)
        const listed = await owner.call(actions => executeWork(actions, { action: 'list' }))
        assert.match(JSON.stringify(listed), /Workspace gate release deferred: injected/)
      }
    )

    await claim(
      'a leaf whose termination is not observed stays unknown and reaches its coordinator as unknown',
      async () => {
        const { view, text } = await owner.run({
          taskId: 'uncertain',
          coordinate: true,
          prompt: phase('Uncertain phase', [work('d', delegation('lost-leaf', 'Lost leaf'))]),
        })
        const leaf = await owner.leaf(view.id, 'lost-leaf', settled)
        assert.equal(leaf.status, 'unknown')
        assertStatus(view, 'completed')
        assert.equal(count(text, '"status":"unknown"'), 1)
      }
    )
  } finally {
    activeShutdownHold = undefined
    for (const release of releaseHolds) release()
    await owner.close()
  }
} finally {
  await uncertain.close()
}

const exhausted = await openWorkFixture('work-nested-quota')
try {
  const owner = exhausted.openOwner()
  try {
    const unexhausted = await owner.call(actions => actions.exhaustions)
    await claim(
      'quota exhaustion reported by a leaf stops its coordinator and blocks new agents in the session',
      async () => {
        const tree = await owner.delegate({
          taskId: 'metered',
          coordinate: true,
          prompt: phase('Metered phase', [
            work(
              'd',
              delegation('broke', `Broke leaf\n${script([{ error: 'insufficient_quota' }])}`)
            ),
          ]),
        })
        const broke = await owner.leaf(tree.id, 'broke', settled)
        assert.equal(broke.status, 'failed')
        assert.match(broke.error ?? '', /insufficient_quota/)
        const coordinator = await owner.attempt(
          'the metered coordinator to settle',
          record => record.id === tree.id,
          settled
        )
        assert.equal(coordinator.status, 'cancelled')
        await assert.rejects(
          owner.delegate({ taskId: 'after-quota', prompt: 'After quota' }),
          /Subscription exhausted/
        )
      }
    )
    await claim(
      'recovery measured from before an exhaustion keeps agents blocked; recovery measured after it admits them again',
      async () => {
        assert.equal(await owner.call(actions => actions.recover(unexhausted)), false)
        await assert.rejects(
          owner.delegate({ taskId: 'still-blocked', prompt: 'Still blocked' }),
          /Subscription exhausted/
        )
        const exhaustions = await owner.call(actions => actions.exhaustions)
        assert.equal(await owner.call(actions => actions.recover(exhaustions)), true)
        const { view } = await owner.run({ taskId: 'recovered', prompt: 'Recovered' })
        assert.equal(view.status, 'completed')
      }
    )
    await claim(
      'coordinatorWaitGuard uses lightweight pendingStatus without invoking full pending inspection',
      async () => {
        let pendingCalled = 0
        let statusCalled = 0
        let currentStatus = { live: 1, undelivered: 2 }
        let toolCallHandler:
          | ((event: {
              readonly toolName: string
              readonly input: Record<string, unknown>
            }) => Promise<unknown>)
          | undefined
        const guard = coordinatorWaitGuard({
          request: () => Effect.die('unused'),
          pending: Effect.sync(() => {
            pendingCalled += 1
            return { live: 1, outcomes: [] }
          }),
          pendingStatus: Effect.sync(() => {
            statusCalled += 1
            return currentStatus
          }),
          acknowledge: () => Effect.void,
          wake: Effect.void,
        })
        await guard({
          on: (event: string, handler: typeof toolCallHandler) => {
            if (event === 'tool_call') toolCallHandler = handler
          },
        } as never)
        assert.ok(toolCallHandler !== undefined)
        const refused = await toolCallHandler({
          toolName: 'bash',
          input: { command: 'sleep 5' },
        })
        assert.equal(pendingCalled, 0)
        assert.equal(statusCalled, 1)
        assert.deepEqual(
          typeof refused === 'object' && refused !== null && 'block' in refused
            ? refused.block
            : undefined,
          true
        )
        currentStatus = { live: 0, undelivered: 0 }
        const allowed = await toolCallHandler({
          toolName: 'bash',
          input: { command: 'sleep 5' },
        })
        assert.equal(allowed, undefined)
        assert.equal(pendingCalled, 0)
        assert.equal(statusCalled, 2)
      }
    )
  } finally {
    await owner.close()
  }
} finally {
  await exhausted.close()
}

console.log(
  JSON.stringify(
    {
      result: 'passed',
      checks: passed,
      limitation:
        'Offline scripted model in-process; no live credentials or model, no power-loss test',
    },
    null,
    2
  )
)
