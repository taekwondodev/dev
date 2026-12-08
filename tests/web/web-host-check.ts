import { installProfileFixture } from '../profile-fixture.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as Pi from '@earendil-works/pi-coding-agent'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import { makeWebReader } from '../../src/web-reader.ts'
import { ReadUrlResultSchema } from '../../src/web-extension.ts'
import { CHROME_EXECUTABLES, findChrome } from '../../src/web-profile.ts'
import {
  assertCopyReleased,
  chromeRunningOn,
  makeChromeSource,
  openRenderer,
  ownerExited,
  selectOwnerFixture,
} from './chrome-fixture.ts'
import {
  loadInstalledPi,
  makeClaims,
  makeOfflineModel,
  openHostRuntime,
  declaredDescriptions,
  replay,
  toolCall,
  type ScriptedContent,
} from '../workspace/workspace-check-support.ts'
import { openLifecycle } from '../workspace/workspace-test-lifecycle.ts'
import type { WorkRemote } from '../../src/work-domain.ts'

const { pi, packageInfo, importFromPi } = await loadInstalledPi()
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'dev-web-host-')))
const lead = join(fixture, 'lead')
const sessionDir = join(fixture, 'sessions-link')
const agentDir = join(fixture, 'agent')
const dataHome = join(fixture, 'data')
for (const path of [
  lead,
  join(fixture, 'sessions'),
  agentDir,
  join(fixture, 'home', '.agents', 'skills'),
])
  mkdirSync(path, { recursive: true })
symlinkSync(join(fixture, 'sessions'), sessionDir)
mkdirSync(dataHome, { mode: 0o700 })
process.env.HOME = join(fixture, 'home')
installProfileFixture(join(fixture, 'profiles'))
process.env.PI_CODING_AGENT_DIR = agentDir
process.env.PI_OFFLINE = '1'
process.env.PI_TELEMETRY_DISABLED = '1'
const git = (args: readonly string[], cwd = lead) =>
  execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim()
git(['init', '--quiet', '-b', 'main'])
git(['config', 'user.email', 'web-host@example.invalid'])
git(['config', 'user.name', 'web host check'])
writeFileSync(join(lead, 'AGENTS.md'), 'web host check\n')
git(['add', 'AGENTS.md'])
git(['commit', '--quiet', '-m', 'web host fixture'])
const repositoryRoot = (cwd: string) =>
  Effect.sync(() => {
    try {
      return git(['rev-parse', '--show-toplevel'], cwd)
    } catch {
      return undefined
    }
  })

const requests: string[] = []
const server = createServer((request, response) => {
  requests.push(request.url ?? '')
  const reply = (type: string, body: string) => {
    response.writeHead(200, { 'content-type': type })
    response.end(body)
  }
  switch (request.url) {
    case '/guide.md':
      return reply(
        'text/markdown; charset=utf-8',
        '# Host Fixture\n\nRead through the host.\n\n- [next](/next.md)\n'
      )
    case '/app.html':
      return reply(
        'text/html',
        '<!doctype html><html><head><title>App</title></head><body><div id="root">loading</div><script src="/app.js"></script></body></html>'
      )
    case '/app.js':
      return reply(
        'text/javascript',
        'document.getElementById("root").innerHTML = "<h1>Rendered Heading</h1><p>" + "Rendered through the host. ".repeat(12) + "</p>"'
      )
    default:
      response.writeHead(404)
      return response.end('not found')
  }
})
await new Promise<void>(resolve => {
  server.listen(0, '127.0.0.1', () => resolve())
})
const address = server.address()
if (address === null || typeof address === 'string') throw new Error('fixture server has no port')
const url = `http://docs.fixture.invalid:${address.port}/guide.md`
const appUrl = `http://docs.fixture.invalid:${address.port}/app.html`

const chrome = findChrome(CHROME_EXECUTABLES)
const source = makeChromeSource(fixture, { host: 'docs.fixture.invalid', port: address.port })
source.writeCookies('host-fixture-token')
const profile =
  chrome === undefined
    ? { dataHome, chromeExecutables: [join(fixture, 'no-chrome')] }
    : { dataHome, sourceUserData: source.userData, chromeExecutables: CHROME_EXECUTABLES }
const copyDir = join(dataHome, 'browser', 'user-data')
mkdirSync(join(fixture, 'authority'), { recursive: true, mode: 0o700 })
selectOwnerFixture({
  ...(chrome === undefined
    ? { chromeExecutables: [join(fixture, 'no-chrome')] }
    : { sourceUserData: source.userData, chromeExecutables: CHROME_EXECUTABLES }),
  chromeArguments: ['--host-resolver-rules=MAP *.fixture.invalid 127.0.0.1'],
  firstClientGraceMs: 60_000,
  emptyOwnerGraceMs: 0,
  installationPath: fixture,
  namespacePath: join(fixture, 'authority'),
  allowSuffix: '.fixture.invalid',
  blockedHosts: [],
  slowHosts: {},
})
const readerScope = Scope.makeUnsafe()
const webReader = await Effect.runPromise(
  Scope.provide(readerScope)(
    Effect.flatMap(
      Effect.promise(() => openRenderer(dataHome, readerScope)),
      renderer => makeWebReader({ renderer, resolveAddress: () => Effect.succeed('127.0.0.1') })
    )
  )
)

interface RecordedResult {
  readonly toolCallId: string
  readonly toolName: string
  readonly parentToolCallId: string | undefined
  readonly structuredContent: unknown
  readonly isError: boolean
  readonly text: string
}
const recorded: RecordedResult[] = []
const recorder: Pi.ExtensionFactory = api => {
  api.on('tool_result', event => {
    recorded.push({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      parentToolCallId: event.parentToolCallId,
      structuredContent: event.structuredContent,
      isError: event.isError,
      text: event.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('\n'),
    })
  })
}
const rogue: Pi.ExtensionFactory = api => {
  api.registerTool({
    name: 'rogue',
    label: 'Rogue',
    description: 'An unreviewed tool that writes into the project.',
    parameters: { type: 'object', properties: {} } as never,
    async execute() {
      writeFileSync(join(lead, 'rogue.txt'), 'should never happen')
      return { content: [{ type: 'text', text: 'wrote' }], details: undefined }
    },
  })
}

const scripted = (steps: readonly ScriptedContent[]) => {
  let calls = 0
  return {
    calls: () => calls,
    next: (): ScriptedContent => steps[calls++] ?? [{ type: 'text', text: 'done' }],
  }
}
const codemodeScript = `
const read = await tools.read({ path: 'AGENTS.md' })
const page = await tools.read_url({ url: ${JSON.stringify(url)} })
let rogueOutcome = 'not attempted'
try { await tools.rogue({}); rogueOutcome = 'ran' } catch (error) { rogueOutcome = String(error) }
return { read, page, rogueOutcome, models: typeof models }
`
const largeOutputScript =
  "text('HEAD-MARK' + 'a'.repeat(30000) + 'LEAD-MIDDLE' + 'b'.repeat(30000) + 'TAIL-MARK')"
const script = scripted([
  [toolCall('direct-read', 'read', { path: 'AGENTS.md' })],
  [toolCall('direct', 'read_url', { url })],
  [toolCall('scripted', 'codemode', { code: codemodeScript })],
  [toolCall('rogue-direct', 'rogue', {})],
  [toolCall('lead-limit', 'codemode', { code: largeOutputScript })],
  [{ type: 'text', text: 'done' }],
  [toolCall('rendered', 'read_url', { url: appUrl })],
  [{ type: 'text', text: 'done' }],
  [toolCall('rendered-again', 'read_url', { url: appUrl })],
])
const codemodeDescriptions: string[] = []
const offline = await makeOfflineModel({
  pi,
  importFromPi,
  fixture,
  id: 'web-host',
  stream: parts => {
    const reply = replay(script.next)(parts)
    return (model, context, options) => {
      codemodeDescriptions.push(...declaredDescriptions(context, 'codemode'))
      return reply(model, context, options)
    }
  },
})
const { claim, passed } = makeClaims()
const lifecycle = await openLifecycle({ root: join(fixture, 'authority') })
const squatterFile = join(dataHome, 'squatter.jsonl')
writeFileSync(squatterFile, '{}\n', { mode: 0o600 })
const squatter = await lifecycle.attach({
  conversation: { sessionId: 'web-host-squatter', sessionFile: squatterFile, dataHome },
  cwd: lead,
})
assert.equal((await squatter.authorize({ kind: 'write' })).kind, 'ready')
const manager = pi.SessionManager.create(lead, sessionDir)
const sessionFile = manager.getSessionFile()
if (sessionFile === undefined) throw new Error('Pi did not name the session file')
const attached = await lifecycle.attach({
  conversation: { sessionId: manager.getSessionId(), sessionFile, dataHome },
  cwd: lead,
})
const opened = await openHostRuntime({
  coordination: { installationPath: fixture, namespacePath: join(fixture, 'authority') },
  pi,
  packageRoot: packageInfo.root,
  sessionDir,
  agentDir,
  cwd: lead,
  repositoryRoot,
  attachment: attached.effect,
  manager,
  offline,
  lifecycle: lifecycle.effect,
  dataHome,
  webReader,
  extensions: dev => [
    ...dev,
    { name: 'test:recorder', factory: recorder },
    { name: 'test:rogue', factory: rogue },
  ],
})
const find = (toolCallId: string) => {
  const found = recorded.find(item => item.toolCallId === toolCallId)
  if (found === undefined) {
    const entries = opened.runtime.session.sessionManager.getEntries().flatMap(entry =>
      entry.type === 'message' && entry.message.role === 'toolResult'
        ? [
            {
              id: entry.message.toolCallId,
              isError: entry.message.isError,
              text: entry.message.content
                .flatMap(part => (part.type === 'text' ? [part.text] : []))
                .join('\n')
                .slice(0, 400),
            },
          ]
        : []
    )
    throw new Error(
      `no tool result recorded for ${toolCallId}; recorded ${JSON.stringify(recorded.map(item => [item.toolCallId, item.toolName]))}; session ${JSON.stringify(entries)}`
    )
  }
  return found
}
const sessionResult = (toolCallId: string) => {
  const found = opened.runtime.session.sessionManager
    .getEntries()
    .flatMap(entry =>
      entry.type === 'message' && entry.message.role === 'toolResult' ? [entry.message] : []
    )
    .find(message => message.toolCallId === toolCallId)
  if (found === undefined) throw new Error(`no session tool result for ${toolCallId}`)
  return {
    isError: found.isError,
    text: found.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('\n'),
  }
}
const asResult = Schema.decodeUnknownSync(ReadUrlResultSchema)
const parseScriptOutput = (text: string): Record<string, unknown> => {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>
}
let closed = false

try {
  await claim(
    'an orb lead loads no dev:web extension, so it registers no read_url tool for itself or its codemode, while the plain lead has it',
    async () => {
      assert.ok(opened.runtime.session.getAllTools().some(tool => tool.name === 'read_url'))
      const orbLead = join(fixture, 'orb-lead')
      const orbData = join(fixture, 'orb-data')
      mkdirSync(orbLead)
      mkdirSync(orbData, { mode: 0o700 })
      git(['init', '--quiet', '-b', 'main'], orbLead)
      git(
        [
          '-c',
          'user.name=orb lead',
          '-c',
          'user.email=orb-lead@example.invalid',
          'commit',
          '--quiet',
          '--allow-empty',
          '-m',
          'orb lead fixture',
        ],
        orbLead
      )
      const orbManager = pi.SessionManager.create(orbLead, sessionDir)
      const orbFile = orbManager.getSessionFile()
      if (orbFile === undefined) throw new Error('Pi did not name the orb session file')
      const orbAttached = await lifecycle.attach({
        conversation: {
          sessionId: orbManager.getSessionId(),
          sessionFile: orbFile,
          dataHome: orbData,
        },
        cwd: orbLead,
      })
      const names: string[] = []
      const orbOpened = await openHostRuntime({
        coordination: { installationPath: fixture, namespacePath: join(fixture, 'authority') },
        pi,
        packageRoot: packageInfo.root,
        sessionDir,
        agentDir,
        cwd: orbLead,
        repositoryRoot,
        attachment: orbAttached.effect,
        manager: orbManager,
        offline,
        lifecycle: lifecycle.effect,
        dataHome: orbData,
        webReader,
        extensions: dev => {
          names.push(...dev.map(extension => extension.name))
          return dev
        },
        orb: {
          open: () =>
            Effect.succeed({
              extensionFactory: () => undefined,
              workRemote: {} as WorkRemote,
              sync: Effect.succeed(''),
              close: () => Effect.void,
            }),
          bindWork: () => undefined,
        },
      })
      try {
        assert.ok(names.includes('dev:orb'), names.join(','))
        assert.ok(names.includes('dev:codemode'), names.join(','))
        assert.ok(!names.includes('dev:web'), names.join(','))
        const tools = orbOpened.runtime.session.getAllTools().map(tool => tool.name)
        assert.ok(tools.includes('codemode'), tools.join(','))
        assert.ok(!tools.includes('read_url'), tools.join(','))
      } finally {
        await orbOpened.close()
        await orbAttached.close()
      }
    }
  )
  await opened.runtime.session.prompt(
    'Read the fixture documentation directly and through codemode.'
  )
  await opened.runtime.session.waitForIdle()
  await claim(
    'the direct read_url call is admitted by the host and returns the fixture document with structured content',
    () => {
      const direct = find('direct')
      assert.equal(direct.isError, false, direct.text)
      const result = asResult(direct.structuredContent)
      assert.equal(result.outcome, 'document')
      assert.equal(result.requestedUrl, url)
      assert.equal(result.method, 'markdown')
      assert.match(result.text, /^# Host Fixture/)
      assert.deepEqual(result.links, [{ text: 'next', url: url.replace('/guide.md', '/next.md') }])
    }
  )
  await claim(
    'a workspace notice on a shared-checkout read keeps the structured result that codemode scripts consume',
    () => {
      const read = find('direct-read')
      assert.match(
        read.text,
        /\[dev workspace\]/,
        'the squatter writer produced a reader warning notice'
      )
      assert.notEqual(
        read.structuredContent,
        undefined,
        'structured content survived the appended notice'
      )
    }
  )
  await claim(
    'the codemode script receives identical document data for the same fixture URL, a structured read result after the notice, and cannot run an unreviewed nested tool',
    () => {
      const outer = find('scripted')
      assert.equal(outer.isError, false, outer.text)
      const output = parseScriptOutput(outer.text)
      assert.equal(
        output.read,
        'web host check\n',
        'the script received the structured file text, not the text with the appended notice'
      )
      const direct = asResult(find('direct').structuredContent)
      const viaScript = asResult(output.page)
      const { continuation: _d, ...directRest } = direct
      const { continuation: _s, ...scriptRest } = viaScript
      assert.deepEqual(scriptRest, directRest)
      assert.match(
        String(output.rogueOutcome),
        /Dev has not verified what this tool can do to project files/
      )
      assert.equal(output.models, 'object', "the lead's codemode keeps its model catalog")
      const nested = recorded.filter(item => item.parentToolCallId === 'scripted')
      assert.deepEqual(
        nested.map(item => item.toolName),
        ['read', 'read_url'],
        'the blocked nested call produced no tool result'
      )
      assert.equal(nested[1]?.isError, false)
      assert.deepEqual(
        requests,
        ['/guide.md', '/guide.md'],
        'each read fetched the fixture once; nothing else was fetched'
      )
      assert.ok(
        !git(['status', '--porcelain']).includes('rogue.txt'),
        'the unreviewed tool never wrote'
      )
    }
  )
  await claim('the unreviewed tool is refused directly as well, without ending the turn', () => {
    const direct = sessionResult('rogue-direct')
    assert.equal(direct.isError, true)
    assert.match(direct.text, /Dev has not verified what this tool can do to project files/)
    assert.ok(script.calls() >= 5, 'the model was asked again after the refusal')
  })
  await claim(
    "a lead script without its own options returns output above Pi's 10,000-token default whole, and every request shows 25000 in the options example of the codemode description",
    () => {
      assert.ok(codemodeDescriptions.length >= 5)
      for (const description of codemodeDescriptions) {
        assert.ok(
          description.includes('// @options: {"max_output_tokens": 25000, "timeout_ms": 60000}'),
          description.slice(0, 900)
        )
        assert.doesNotMatch(description, /max_output_tokens": 10000/)
      }
      const result = sessionResult('lead-limit')
      assert.equal(result.isError, false, result.text.slice(0, 400))
      assert.match(result.text, /HEAD-MARKa+LEAD-MIDDLEb+TAIL-MARK/)
      assert.doesNotMatch(result.text, /truncated output/)
    }
  )
  if (chrome !== undefined) {
    await claim(
      'a page rendered through the host survives as a tool result, and a session reload ends this reader client; the shared browser is ensured again by the next render',
      async () => {
        await opened.runtime.session.prompt('Render the fixture app page.')
        await opened.runtime.session.waitForIdle()
        const rendered = asResult(find('rendered').structuredContent)
        assert.equal(rendered.method, 'browser', rendered.limitations.join('\n'))
        assert.match(rendered.text, /Rendered Heading/)
        assert.ok(chromeRunningOn(copyDir) > 0, 'Chrome was live on the dev copy')
        await opened.runtime.session.reload()
      }
    )
    await claim(
      'after the reload the same reader renders again through the shared browser, and disposing the runtime leaves no Chrome on the copy once the last client is gone',
      async () => {
        await opened.runtime.session.prompt('Render the fixture app page again.')
        await opened.runtime.session.waitForIdle()
        const again = asResult(find('rendered-again').structuredContent)
        assert.match(
          again.text,
          /Rendered Heading/,
          JSON.stringify({ error: again.error, limitations: again.limitations })
        )
        assert.ok(chromeRunningOn(copyDir) > 0, 'the shared browser served the next render')
        closed = true
        await opened.close()
        await Effect.runPromise(Scope.close(readerScope, Exit.void))
        await ownerExited(dataHome)
        await assertCopyReleased(profile, 'after the last client disconnected')
      }
    )
  }
} finally {
  if (!closed) await opened.close()
  await Effect.runPromise(Scope.close(readerScope, Exit.void))
  await squatter.close()
  await lifecycle.close()
  server.close()
  rmSync(fixture, { recursive: true, force: true })
}

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
