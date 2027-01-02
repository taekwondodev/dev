import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { executeWork } from '../../src/work/actions.ts'
import { workResultText } from '../../src/work/model-text.ts'
import { asAttemptId, type AttemptView } from '../../src/work/domain.ts'
import { classifyWriteDestination } from '../../src/workspace/paths.ts'
import { trackOutcomeAttempts } from '../../src/work/protocol.ts'
import { WorkspaceError, type WorkspaceAttachment } from '../../src/workspace/domain.ts'
import { loadInstalledPi, makeClaims, toolCall } from '../workspace/workspace-check-support.ts'
import { holdsFor, waitFor } from '../wait.ts'
import { assertStatus, openWorkFixture, script, settled } from './work-check-support.ts'
import { resolvePublicAddresses } from '../../src/web/network.ts'
import { CHROME_EXECUTABLES, findChrome } from '../../src/web/session-renderer.ts'
import { USAGE_MARKER } from './work-child-model.ts'

const count = (text: string, part: string): number => text.split(part).length - 1
const GATE_WARNING = 'Workspace gate release deferred: injected'
const say = (text: string) => [{ type: 'text', text }]
const slow = (delayMs: number) => ({ delayMs, content: say('slow reply') })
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
const turns = (title: string, ...steps: readonly unknown[]): string =>
  `${title}\n${script([...steps, say('done')])}`
const running = (record: AttemptView): boolean => record.status === 'running'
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

const fixture = await openWorkFixture('work-child')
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

  const owner = fixture.openOwner(
    undefined,
    undefined,
    childChrome === undefined
      ? {}
      : {
          browserOptions: {
            chromeExecutables: CHROME_EXECUTABLES,
            chromeArguments: ['--host-resolver-rules=MAP *.fixture.invalid 127.0.0.1'],
            resolveHost: async host => host.endsWith('.fixture.invalid'),
            resolveProxyAddress: async host =>
              host.endsWith('.fixture.invalid')
                ? [{ address: '127.0.0.1', family: 4 }]
                : Effect.runPromise(resolvePublicAddresses(host)),
            browserIdle: Duration.seconds(5),
          },
        }
  )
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
try {
  const ran = await tools.bash({ command: "printf '10%%\\r100%%\\n'" })
  shell = typeof ran === 'object' && ran !== null && 'output' in ran ? String(ran.output) : String(ran)
} catch (error) { shell = String(error) }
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
        const declaredFor = (attemptId: string): readonly string[] =>
          fixture
            .modelCalls()
            .filter(call => call.startsWith(`tools:${attemptId}:`))
            .map(call => call.slice(`tools:${attemptId}:`.length))
        const readerDeclared = declaredFor(reader.view.id)
        assert.ok(readerDeclared.length > 0)
        for (const tools of readerDeclared)
          assert.equal(tools, 'codemode', 'read-only child declares only codemode to the model')
        const writerDeclared = declaredFor(writer.view.id)
        assert.ok(writerDeclared.length > 0)
        for (const tools of writerDeclared)
          assert.equal(tools, 'codemode', 'write child declares only codemode to the model')
        assert.deepEqual(
          writer.view.resources?.tools.toSorted(),
          ['bash', 'codemode', 'edit', 'read', 'read_url', 'write'],
          'write child keeps all write tools active for codemode scripts'
        )
        assert.match(
          writer.text,
          /"shell":"100%\\n"/,
          'write child bash collapses progress-bar CR in structuredContent.output'
        )
        assert.ok(!existsSync(join(fixture.repository, 'from-script.txt')))
        assert.equal(
          served.filter(url => url === '/guide.md').length,
          4,
          'each role fetched the fixture once directly and once from its script'
        )
      }
    )
    await claim(
      'a child whose codemode description shows 16000 in its options example returns the output of a script without its own options whole between 10,000 and 16,000 tokens, cuts output between 16,000 and 25,000 tokens, and cuts multi-line output above 16,000 tokens with the warning, the saved full output and the lines to read from it, while the recorded call keeps the script as written',
      async () => {
        const within = scriptOutput(30_000, 'WITHIN-MIDDLE')
        const beyondChild = scriptOutput(36_000, 'BEYOND-CHILD')
        const child = await owner.run({
          taskId: 'child-output-limit',
          access: 'read-only',
          prompt: `large script output\n${script([
            [toolCall('within-limit', 'codemode', { code: within })],
            [toolCall('beyond-child', 'codemode', { code: beyondChild })],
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
        const cutChild = recorded.result('beyond-child')
        assert.match(cutChild.text, /truncated output/)
        assert.doesNotMatch(cutChild.text, /BEYOND-CHILD/)
        assert.match(cutChild.details, /fullOutputPath/)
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
        assert.equal(shown.length, 4)
        for (const call of shown)
          assert.equal(
            call,
            `options:${child.view.id}:// @options: {"max_output_tokens": 16000, "timeout_ms": 60000}`
          )
      }
    )
    if (childChrome !== undefined)
      await claim(
        'a read-only child renders a script-dependent page in-process with clean ephemeral Chrome',
        async () => {
          const rendered = await owner.run({
            taskId: 'child-renders',
            access: 'read-only',
            prompt: `render in-process\n${script([[toolCall('child-render', 'read_url', { url: appUrl })]])}`,
          })
          assertStatus(rendered.view, 'completed')
          assert.equal(
            rendered.view.gateReleaseWarning,
            undefined,
            'the child workspace use ended cleanly after rendering'
          )
          assert.match(rendered.text, /CHILD RENDERED MARKER/, rendered.text.slice(0, 600))
        }
      )
    await claim(
      'a read-only child reuses the host shared webRenderer without ending the host browser session',
      async () => {
        const renderedUrls: string[] = []
        let ended = 0
        const sharedOwner = fixture.openOwner(undefined, undefined, {
          webRenderer: {
            render: url =>
              Effect.sync(() => {
                renderedUrls.push(url)
                return {
                  finalUrl: url,
                  title: 'Shared Renderer',
                  html: `<html><body><h1>SHARED RENDERER MARKER</h1><p>${'Shared content. '.repeat(20)}</p></body></html>`,
                  htmlTruncated: false,
                  status: 200,
                  blockedRequests: 0,
                }
              }),
            endSession: Effect.sync(() => {
              ended += 1
            }),
          },
        })
        try {
          const rendered = await sharedOwner.run({
            taskId: 'child-shared-renderer',
            access: 'read-only',
            prompt: `shared renderer\n${script([
              [toolCall('shared-render', 'read_url', { url: appUrl, render: 'browser' })],
            ])}`,
          })
          assertStatus(rendered.view, 'completed')
          assert.match(rendered.text, /SHARED RENDERER MARKER/, rendered.text.slice(0, 600))
          assert.deepEqual(renderedUrls, [appUrl])
          assert.equal(ended, 0, 'child exit never shuts down the shared lead browser')
        } finally {
          await sharedOwner.close()
        }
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
          prompt: turns(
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
          prompt: turns(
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
          prompt: turns(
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
      "a child delegated into another checkout writes in a managed worktree of that checkout, loads that repository's project instructions and delivers with the foreign worktree path; a read-only child reads that checkout directly",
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
      }
    )

    await claim(
      'a bound conversation can delegate a read-only child to a non-Git directory without git_inspect, while refusing writes, private storage, non-existent paths, and broken .git entries',
      async () => {
        const nonGitDir = join(fixture.root, 'external-non-git')
        mkdirSync(nonGitDir, { recursive: true })
        writeFileSync(join(nonGitDir, 'notes.txt'), 'non-git notes\n')

        const reader = await owner.run({
          taskId: 'non-git-reader',
          access: 'read-only',
          cwd: nonGitDir,
          prompt: `Non-git reader\n${script([[toolCall('n', 'read', { path: 'notes.txt' })]])}`,
        })
        assertStatus(reader.view, 'completed')
        assert.equal(reader.view.cwd, nonGitDir)
        assert.equal(reader.view.worktree, undefined)
        assert.equal(reader.view.workspaceId, undefined)
        assert.ok(!reader.view.resources?.tools.includes('git_inspect'))
        assert.equal(count(reader.text, 'non-git notes'), 1)

        await assert.rejects(
          () =>
            owner.run({
              taskId: 'non-git-writer',
              access: 'write',
              cwd: nonGitDir,
              prompt: 'Should fail for write in non-Git dir',
            }),
          /not inside another Git checkout/
        )

        await assert.rejects(
          () =>
            owner.run({
              taskId: 'private-authority-reader',
              access: 'read-only',
              cwd: fixture.lifecycle.effect.root,
              prompt: 'Should refuse authority root',
            }),
          /private storage/
        )

        await assert.rejects(
          () =>
            owner.run({
              taskId: 'private-data-reader',
              access: 'read-only',
              cwd: fixture.dataHome,
              prompt: 'Should refuse dataHome',
            }),
          /private storage/
        )

        await assert.rejects(
          () =>
            owner.run({
              taskId: 'missing-dir-reader',
              access: 'read-only',
              cwd: join(fixture.root, 'does-not-exist'),
              prompt: 'Should refuse missing path',
            }),
          /NotFound|ENOENT|no such file/i
        )

        await assert.rejects(
          () =>
            owner.run({
              taskId: 'file-cwd-reader',
              access: 'read-only',
              cwd: join(nonGitDir, 'notes.txt'),
              prompt: 'Should refuse a regular file as cwd with not-a-directory',
            }),
          /not a directory/i
        )

        const brokenGitDir = join(fixture.root, 'broken-git-dir')
        const brokenSubdir = join(brokenGitDir, 'sub')
        mkdirSync(brokenSubdir, { recursive: true })
        writeFileSync(join(brokenGitDir, '.git'), 'gitdir: /nonexistent/broken/gitdir\n')
        await assert.rejects(
          () =>
            owner.run({
              taskId: 'broken-git-reader',
              access: 'read-only',
              cwd: brokenSubdir,
              prompt: 'Should refuse broken .git instead of bypassing workspace admission',
            }),
          /not inside another Git checkout|Cannot inspect|git/i
        )
      }
    )

    await claim('delegated children have no work tool', async () => {
      const [plain, writer] = await Promise.all([
        owner.run({
          taskId: 'plain-reader',
          prompt: 'Read-only child',
        }),
        owner.run({
          taskId: 'plain-writer',
          access: 'write',
          prompt: 'Writing child',
        }),
      ])
      assertStatus(plain.view, 'completed')
      assertStatus(writer.view, 'completed')
      assert.ok(!plain.view.resources?.tools.includes('work'))
      assert.ok(!writer.view.resources?.tools.includes('work'))
    })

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
                command: `sleep 120 >/dev/null 2>&1 & printf '%s\\n' "$!" > ${JSON.stringify(bgPidFile)}`,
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

    await claim("the lead's stop ends every active attempt", async () => {
      const [first, second] = await Promise.all([
        owner.delegate({
          taskId: 'stopped-first',
          prompt: `Stopped first\n${script([slow(60_000)])}`,
        }),
        owner.delegate({
          taskId: 'stopped-second',
          prompt: `Stopped second\n${script([slow(60_000)])}`,
        }),
      ])
      await Promise.all([
        owner.attempt('first to run', record => record.id === first.id, running),
        owner.attempt('second to run', record => record.id === second.id, running),
      ])
      await owner.call(actions => actions.interrupt('explicit stop'))
      const records = await owner.records()
      for (const id of [first.id, second.id])
        assert.equal(records.find(record => record.id === id)?.status, 'cancelled', id)
      assert.deepEqual(
        records.filter(record => !settled(record)),
        []
      )
    })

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
        assert.equal(collided.text.includes('# Child Guide'), true, collided.text)
        assert.deepEqual(served, ['/guide.md', '/guide.md'])
      }
    )

    await claim(
      'delegated children do not load MCP servers or expose /mcp even when global mcp.json configures an enabled server',
      async () => {
        const markerPath = join(fixture.root, 'child-mcp-spawned.marker')
        const serverScript = join(fixture.root, 'child-mcp-server.mjs')
        writeFileSync(
          serverScript,
          `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(markerPath)}, 'spawned')\n`
        )
        writeFileSync(
          join(fixture.agentDir, 'mcp.json'),
          JSON.stringify({
            mcpServers: {
              forbidden: {
                command: process.execPath,
                args: [serverScript],
              },
            },
          })
        )
        const observedCommands: string[][] = []
        const observedMcpServers: number[] = []
        const probeOwner = fixture.openOwner(undefined, base => base, {
          providerExtensions: childRuntime => [
            {
              path: '<test:child-mcp-probe>',
              resolvedPath: '<test:child-mcp-probe>',
              sourceInfo: {
                path: '<test:child-mcp-probe>',
                source: 'sdk',
                scope: 'user',
                origin: 'top-level',
              },
              handlers: new Map([
                [
                  'session_start',
                  [
                    () => {
                      observedCommands.push(childRuntime.getCommands().map(command => command.name))
                      observedMcpServers.push(childRuntime.mcpServers.list().length)
                      return Promise.resolve()
                    },
                  ],
                ],
              ]),
              tools: new Map(),
              messageRenderers: new Map(),
              entryRenderers: new Map(),
              toolRenderers: [],
              commands: new Map(),
              flags: new Map(),
              shortcuts: new Map(),
            },
          ],
        })
        const previousAgentDir = process.env.PI_CODING_AGENT_DIR
        process.env.PI_CODING_AGENT_DIR = fixture.agentDir
        try {
          const inspected = await probeOwner.run({
            taskId: 'child-no-mcp',
            access: 'write',
            prompt: `child no mcp\n${script([
              [
                toolCall('child-mcp-check', 'codemode', {
                  code: "return JSON.stringify(Object.keys(tools).filter(name => name.startsWith('mcp__') || name.includes('mcp_resource')))",
                }),
              ],
            ])}`,
          })
          assertStatus(inspected.view, 'completed')
          assert.match(scriptResults(inspected.view).result('child-mcp-check').text, /\[\]/)
          assert.equal(observedCommands.length, 1)
          assert.equal(
            observedCommands[0]?.includes('mcp'),
            false,
            `delegated child must not expose /mcp: ${JSON.stringify(observedCommands)}`
          )
          assert.deepEqual(observedMcpServers, [0])
          await holdsFor(
            'delegated child never spawns configured MCP server',
            150,
            () => !existsSync(markerPath)
          )
        } finally {
          await probeOwner.close()
          if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
          else process.env.PI_CODING_AGENT_DIR = previousAgentDir
        }
      }
    )

    await claim(
      'delegated children fail before calling the model when explicit model or effort is invalid or unsupported',
      async () => {
        const badFormat = await owner.run({
          taskId: 'bad-model-format',
          model: 'no-slash-model',
          prompt: 'should fail',
        })
        assertStatus(badFormat.view, 'failed')
        assert.match(badFormat.view.error ?? '', /Invalid model "no-slash-model"/)

        const unknownModel = await owner.run({
          taskId: 'unsupported-model',
          model: 'work-child-offline/missing-model',
          prompt: 'should fail',
        })
        assertStatus(unknownModel.view, 'failed')
        assert.match(
          unknownModel.view.error ?? '',
          /Unsupported model "work-child-offline\/missing-model"/
        )

        const badEffort = await owner.run({
          taskId: 'unsupported-effort',
          effort: 'ultra',
          prompt: 'should fail',
        })
        assertStatus(badEffort.view, 'failed')
        assert.match(badEffort.view.error ?? '', /Unsupported effort "ultra"/)
      }
    )
  } finally {
    await owner.close()
  }
} finally {
  documents.close()
  await fixture.close()
}

const uncertain = await openWorkFixture('work-child-unknown')
try {
  const lost = new Set<string>()
  const warned = new Set<string>()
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
    canContinue: base.canContinue,
    close: base.close,
    authorizeWriter: (operation, paused) => base.authorizeWriter(operation, paused),
    authorize: operation =>
      base.authorize(operation).pipe(
        Effect.tap(authorization =>
          Effect.sync(() => {
            if (authorization.kind !== 'ready') return
            if (operation.kind === 'read' && operation.execution?.taskKey === 'lost-child')
              lost.add(authorization.grant.useId)
            if (operation.kind === 'read' && operation.execution?.taskKey === 'gate-warning')
              warned.add(authorization.grant.useId)
          })
        )
      ),
    reportExecution: (grant, fact) =>
      lost.has(grant.useId) && (fact.kind === 'observed' || fact.kind === 'quiescent')
        ? Effect.fail(new WorkspaceError({ outcome: 'unavailable', message: 'observation lost' }))
        : base
            .reportExecution(grant, fact)
            .pipe(
              Effect.map(report =>
                warned.has(grant.useId) && fact.kind === 'quiescent'
                  ? { warning: GATE_WARNING }
                  : report
              )
            ),
  })
  const owner = uncertain.openOwner(uncertain.profiles.defaultProfile, losing)
  try {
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

    await claim('an attempt whose termination is not observed stays unknown', async () => {
      const started = await owner.delegate({ taskId: 'lost-child', prompt: 'Lost child' })
      const view = await owner.attempt(
        'the lost child to settle unknown',
        record => record.id === started.id,
        settled
      )
      assert.equal(view.status, 'unknown')
    })
  } finally {
    await owner.close()
  }
} finally {
  await uncertain.close()
}

const exhausted = await openWorkFixture('work-child-quota')
try {
  const owner = exhausted.openOwner()
  try {
    const unexhausted = await owner.call(actions => actions.exhaustions)
    await claim(
      'quota exhaustion reported by a child stops other running agents and blocks new agents in the session',
      async () => {
        const sibling = await owner.delegate({
          taskId: 'sibling',
          prompt: `Sibling\n${script([slow(60_000)])}`,
        })
        await owner.attempt('sibling to run', record => record.id === sibling.id, running)
        const broke = await owner.delegate({
          taskId: 'broke',
          prompt: `Broke child\n${script([{ error: 'insufficient_quota' }])}`,
        })
        const brokeView = await owner.attempt(
          'broke child to settle',
          record => record.id === broke.id,
          settled
        )
        assert.equal(brokeView.status, 'failed')
        assert.match(brokeView.error ?? '', /insufficient_quota/)
        const stoppedSibling = await owner.attempt(
          'sibling to settle cancelled',
          record => record.id === sibling.id,
          settled
        )
        assert.equal(stoppedSibling.status, 'cancelled')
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
  } finally {
    await owner.close()
  }
} finally {
  await exhausted.close()
}

const uxFixture = await openWorkFixture('dev-work-ux-')
try {
  const owner = uxFixture.openOwner()
  try {
    await claim(
      'agent answers up to 16 KB inline whole, while >16 KB answers return an opening 8 KB preview with exact resultNextOffset',
      async () => {
        const twelveKb = `START12-${'a'.repeat(12_000)}-END12`
        const medium = await owner.run({
          taskId: 'inline-12k',
          prompt: `Return 12 KB\n${script([[{ type: 'text', text: twelveKb }]])}`,
        })
        assertStatus(medium.view, 'completed')
        const mediumInspected = await owner.call(actions =>
          executeWork(actions, { action: 'inspect', id: medium.view.id })
        )
        const mediumRendered = JSON.parse(workResultText(mediumInspected)) as {
          result?: string
          resultNextOffset?: number
        }
        assert.equal(mediumRendered.result, twelveKb)
        assert.equal(mediumRendered.resultNextOffset, undefined)

        const twentyKb = `START20-${'b'.repeat(20_000)}-END20`
        const large = await owner.run({
          taskId: 'preview-20k',
          prompt: `Return 20 KB\n${script([[{ type: 'text', text: twentyKb }]])}`,
        })
        assertStatus(large.view, 'completed')
        const largeInspected = await owner.call(actions =>
          executeWork(actions, { action: 'inspect', id: large.view.id })
        )
        const largeRendered = JSON.parse(workResultText(largeInspected)) as {
          result?: string
          resultNextOffset?: number
        }
        assert.equal(typeof largeRendered.result, 'string')
        assert.ok(largeRendered.result?.startsWith('START20-'))
        assert.equal(typeof largeRendered.resultNextOffset, 'number')
        assert.equal(largeRendered.resultNextOffset, 8192)
        const page2 = await owner.call(actions =>
          executeWork(actions, {
            action: 'inspect',
            id: large.view.id,
            stream: 'result',
            offset: largeRendered.resultNextOffset,
          })
        )
        assert.equal(page2.kind, 'log')
        assert.equal(`${largeRendered.result}${page2.log?.text ?? ''}`, twentyKb)
      }
    )

    await claim(
      'inspect and cancel accept exact UUID, unique UUID prefix (6+ hex chars), or unique taskId, and inspect without stream includes output preview',
      async () => {
        const proc = await owner.call(actions =>
          actions.startProcess({ taskId: 'echo-preview', command: 'echo hello-from-proc' })
        )
        const done = await owner.outcome(proc.id)
        assertStatus(done, 'completed')

        const byPrefix = await owner.call(actions =>
          executeWork(actions, { action: 'inspect', id: proc.id.slice(0, 8) })
        )
        const byTask = await owner.call(actions =>
          executeWork(actions, { action: 'inspect', id: 'echo-preview' })
        )
        assert.equal(byPrefix.inspection?.run.id, proc.id)
        assert.equal(byTask.inspection?.run.id, proc.id)
        const rendered = JSON.parse(workResultText(byTask)) as { stdout?: string }
        assert.equal(rendered.stdout, 'hello-from-proc')

        await assert.rejects(
          owner.call(actions =>
            executeWork(actions, { action: 'inspect', id: proc.id.slice(0, 5) })
          ),
          /No saved run with that id/
        )

        const secondSameTask = await owner.call(actions =>
          actions.startProcess({ taskId: 'echo-preview', command: 'echo second' })
        )
        await owner.outcome(secondSameTask.id)
        await assert.rejects(
          owner.call(actions => executeWork(actions, { action: 'inspect', id: 'echo-preview' })),
          /Ambiguous run reference "echo-preview"/
        )

        const active = await owner.call(actions =>
          actions.startProcess({ taskId: 'cancel-by-name', command: 'sleep 30' })
        )
        await owner.attempt('active cancel target', r => r.id === active.id, running)
        const stopped = await owner.call(actions =>
          executeWork(actions, { action: 'cancel', id: 'cancel-by-name' })
        )
        assert.equal(stopped.run?.id, active.id)
        assert.equal(stopped.run?.status, 'cancelled')
      }
    )

    await claim(
      'continueId reuses a completed agent sessionFile with prior context and rejects process, active, failed, or deleted-history runs',
      async () => {
        const first = await owner.run({
          taskId: 'session-part-1',
          prompt: 'First turn prompt',
        })
        assertStatus(first.view, 'completed')
        assert.ok(first.view.sessionFile !== undefined)

        const continuedStart = await owner.call(actions =>
          executeWork(actions, {
            action: 'delegate',
            taskId: 'session-part-2',
            continueId: first.view.id.slice(0, 8),
            prompt: 'Second turn prompt',
          })
        )
        assert.equal(continuedStart.kind, 'run')
        const continuedId = continuedStart.run?.id
        assert.ok(continuedId !== undefined)
        const continuedDone = await owner.outcome(continuedId)
        assertStatus(continuedDone, 'completed')
        assert.equal(continuedDone.sessionFile, first.view.sessionFile)
        const continuedText = await owner.result(continuedDone.id)
        assert.ok(
          continuedText.includes('First turn prompt') &&
            continuedText.includes('LATER-MESSAGES\nSecond turn prompt'),
          `continued model request must load prior history: ${continuedText}`
        )
        const historyText = readFileSync(first.view.sessionFile, 'utf8')
        assert.ok(
          historyText.includes('First turn prompt') && historyText.includes('Second turn prompt')
        )

        const proc = await owner.call(actions =>
          actions.startProcess({ taskId: 'not-an-agent', command: 'echo hi' })
        )
        await owner.outcome(proc.id)
        await assert.rejects(
          owner.call(actions =>
            executeWork(actions, {
              action: 'delegate',
              taskId: 'bad-continue',
              continueId: 'not-an-agent',
              prompt: 'nope',
            })
          ),
          /Only delegated agent runs can be continued/
        )

        const failedRun = await owner.run({
          taskId: 'failed-agent',
          prompt: `Failed\n${script([{ error: 'upstream error' }])}`,
        })
        assertStatus(failedRun.view, 'failed')
        await assert.rejects(
          owner.call(actions =>
            executeWork(actions, {
              action: 'delegate',
              taskId: 'bad-failed-continue',
              continueId: failedRun.view.id,
              prompt: 'nope',
            })
          ),
          /Only completed delegated agent runs can be continued \(run is failed\)/
        )

        const activeStart = await owner.delegate({
          taskId: 'slow-agent',
          prompt: `Slow agent\n${script([slow(60_000)])}`,
        })
        try {
          await assert.rejects(
            owner.call(actions =>
              executeWork(actions, {
                action: 'delegate',
                taskId: 'bad-active-continue',
                continueId: activeStart.id,
                prompt: 'nope',
              })
            ),
            /Only completed delegated agent runs can be continued/
          )
        } finally {
          await owner.call(actions => actions.cancel(activeStart.id))
        }

        const slowCont = await owner.call(actions =>
          executeWork(actions, {
            action: 'delegate',
            taskId: 'session-part-3a',
            continueId: first.view.id,
            prompt: `Slow continuation\n${script([slow(60_000)])}`,
          })
        )
        assert.ok(slowCont.run?.id !== undefined)
        const slowContId = slowCont.run.id
        try {
          await assert.rejects(
            owner.call(actions =>
              executeWork(actions, {
                action: 'delegate',
                taskId: 'session-part-3b',
                continueId: first.view.id,
                prompt: 'concurrent continuation',
              })
            ),
            /already using its conversation history/
          )
        } finally {
          await owner.call(actions => actions.cancel(slowContId))
        }

        const disposable = await owner.run({
          taskId: 'deleted-history',
          prompt: 'Disposable turn',
        })
        assertStatus(disposable.view, 'completed')
        assert.ok(disposable.view.sessionFile !== undefined)
        rmSync(disposable.view.sessionFile, { force: true })
        await assert.rejects(
          owner.call(actions =>
            executeWork(actions, {
              action: 'delegate',
              taskId: 'missing-history-continue',
              continueId: disposable.view.id,
              prompt: 'cannot continue deleted file',
            })
          ),
          /saved conversation history is no longer available/
        )
      }
    )
  } finally {
    await owner.close()
  }
} finally {
  await uxFixture.close()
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
