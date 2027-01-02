import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import * as Effect from 'effect/Effect'
import {
  isIntegratedLavagna,
  LAVAGNA_EXTENSION,
  LAVAGNA_TOOL,
} from '../src/core/integrated-tools.ts'
import { lavagnaPanePath } from '../src/core/native.ts'
import {
  createLavagnaExtension,
  LAVAGNA_TOOL_DESCRIPTION,
  lavagnaOutputSchema,
  lavagnaParameters,
} from '../src/lavagna/index.ts'
import { openLavagnaPane } from '../src/lavagna/rex-pane.ts'
import { runLavagnaSession, type RunLavagnaOptions } from '../src/lavagna/session.ts'
import type { LavagnaRequest, LavagnaResult } from '../src/lavagna/types.ts'
import { makeHostAdmission, resolveToolEffect } from '../src/workspace/host/admission.ts'
import type { HostState } from '../src/workspace/host/state.ts'
import { waitUntil } from './wait.ts'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

assert.equal(LAVAGNA_TOOL, 'lavagna')
assert.equal(LAVAGNA_EXTENSION, 'dev:lavagna')
assert.equal(
  isIntegratedLavagna({
    name: 'lavagna',
    sourceInfo: { source: 'inline', path: '<inline:dev:lavagna>' },
  }),
  true
)
assert.equal(
  isIntegratedLavagna({
    name: 'lavagna',
    sourceInfo: { source: 'inline', path: '<inline:other>' },
  }),
  false
)
assert.equal(
  isIntegratedLavagna({
    name: 'other',
    sourceInfo: { source: 'inline', path: '<inline:dev:lavagna>' },
  }),
  false
)
assert.equal(isIntegratedLavagna(undefined), false)

assert.ok(LAVAGNA_TOOL_DESCRIPTION.length > 0)
const paramSchema = lavagnaParameters as {
  readonly type?: string
  readonly additionalProperties?: boolean
  readonly properties?: Readonly<Record<string, { readonly enum?: readonly string[] }>>
}
assert.equal(paramSchema.type, 'object')
assert.equal(paramSchema.additionalProperties, false)
assert.deepEqual(paramSchema.properties?.mode?.enum, ['review', 'spec', 'view', 'bench'])

const outputSchema = lavagnaOutputSchema as {
  readonly type?: string
  readonly additionalProperties?: boolean
  readonly properties?: Readonly<
    Record<string, { readonly type?: string; readonly enum?: readonly string[] }>
  >
}
assert.equal(outputSchema.type, 'object')
assert.equal(outputSchema.additionalProperties, false)
assert.deepEqual(outputSchema.properties?.lavagna?.enum, ['review', 'cancel', 'timeout'])
assert.deepEqual(outputSchema.properties?.verdict?.enum, ['approve', 'changes', 'comment'])
assert.equal(outputSchema.properties?.error?.type, 'string')

const lazyCheckScript = `
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
const forbidden = [
  'lavagna/session.ts',
  'lavagna/server.ts',
  'lavagna/load.ts',
  'lavagna/git.ts',
  'lavagna/rex-pane.ts',
  'lavagna/markdown.ts',
  'lavagna/diagram.ts',
  'lavagna/bench.ts',
  'node:http',
  'node:child_process',
]
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context)
    for (const entry of forbidden) {
      assert.ok(
        specifier !== entry && !specifier.includes(entry) && !resolved.url.includes(entry),
        'src/lavagna/index.ts must not eagerly load ' + entry + ' (got ' + specifier + ' -> ' + resolved.url + ')'
      )
    }
    return resolved
  },
})
await import('./src/lavagna/index.ts')
`
execFileSync(process.execPath, ['--input-type=module', '--eval', lazyCheckScript], {
  cwd: repoRoot,
  encoding: 'utf8',
  timeout: 15_000,
})

const createFakeApi = () => {
  const tools: ToolDefinition[] = []
  const handlers = new Map<string, (() => unknown)[]>()
  const api = {
    registerTool(tool: ToolDefinition) {
      tools.push(tool)
    },
    on(event: string, handler: () => unknown) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
  } as unknown as ExtensionAPI
  return { api, tools, handlers }
}

const makeDeferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

const received: { request: LavagnaRequest; opts?: RunLavagnaOptions }[] = []
let activeChanges = 0
let firstDeferred = makeDeferred<LavagnaResult>()

const ext = createLavagnaExtension({
  cwd: '/tmp/example-repo',
  getCropRootDir: () => '/tmp/task-artifacts/task-1',
  onActiveChange: () => {
    activeChanges += 1
  },
  runSession: async (request, opts) => {
    received.push({ request, opts })
    return firstDeferred.promise
  },
})

const fake = createFakeApi()
ext.factory(fake.api)
assert.equal(fake.tools.length, 1)
const tool = fake.tools[0]!
assert.equal(tool.name, 'lavagna')
assert.equal(ext.activeStatus(), undefined)

const badResult = await tool.execute(
  'call-bad',
  { mode: 'review', unknownKey: 123 } as unknown as never,
  undefined,
  undefined,
  {} as never
)
assert.equal((badResult as { isError?: boolean }).isError, true)
const badDetails = badResult.details as { readonly error?: string } | undefined
assert.match(badDetails?.error ?? '', /unknownKey/)
assert.deepEqual((badResult as { structuredContent?: unknown }).structuredContent, badDetails)
assert.equal(badResult.content[0]?.type, 'text')
assert.equal(
  badResult.content[0]?.type === 'text' ? badResult.content[0].text : '',
  JSON.stringify(badDetails)
)
assert.equal(received.length, 0)
assert.equal(ext.activeStatus(), undefined)

const pending = tool.execute(
  'call-1',
  { mode: 'spec', targets: ['spec.md'], title: 'RFC 495' },
  undefined,
  undefined,
  {} as never
)
assert.deepEqual(ext.activeStatus(), { state: 'blocked', message: 'Lavagna review: RFC 495' })
assert.equal(activeChanges, 1)
assert.equal(received.length, 1)
assert.equal(received[0]?.request.mode, 'spec')
assert.equal(received[0]?.request.cwd, '/tmp/example-repo')
assert.equal(received[0]?.request.cropRootDir, '/tmp/task-artifacts/task-1')
assert.deepEqual(received[0]?.request.targets, ['spec.md'])
assert.equal(received[0]?.request.title, 'RFC 495')
assert.equal(received[0]?.opts?.noOsc7501, true)

const concurrent = await tool.execute(
  'call-2',
  { mode: 'review' },
  undefined,
  undefined,
  {} as never
)
assert.equal((concurrent as { isError?: boolean }).isError, true)
assert.match(
  concurrent.content[0]?.type === 'text' ? concurrent.content[0].text : '',
  /already open/
)

const expectedResult: LavagnaResult = { lavagna: 'review', verdict: 'approve', note: 'Looks good' }
firstDeferred.resolve(expectedResult)
const ok = await pending
assert.equal(ok.content.length, 1)
assert.equal(ok.content[0]?.type, 'text')
assert.equal(ok.content[0]?.text, JSON.stringify(expectedResult))
assert.deepEqual(ok.details, expectedResult)
assert.deepEqual((ok as { structuredContent?: unknown }).structuredContent, expectedResult)
assert.equal(ext.activeStatus(), undefined)
assert.equal(activeChanges, 2)

firstDeferred = makeDeferred<LavagnaResult>()
let shutdownAborted = false
const extShutdown = createLavagnaExtension({
  cwd: '/tmp/example-repo',
  onActiveChange: () => {
    activeChanges += 1
  },
  runSession: async (_request, opts) => {
    opts?.signal?.addEventListener(
      'abort',
      () => {
        shutdownAborted = true
        firstDeferred.resolve({ lavagna: 'cancel' })
      },
      { once: true }
    )
    return firstDeferred.promise
  },
})
const fakeShutdown = createFakeApi()
extShutdown.factory(fakeShutdown.api)
const shutdownPending = fakeShutdown.tools[0]!.execute(
  'call-shutdown',
  { mode: 'review' },
  undefined,
  undefined,
  {} as never
)
assert.deepEqual(extShutdown.activeStatus(), { state: 'blocked', message: 'Lavagna review open' })
for (const handler of fakeShutdown.handlers.get('session_shutdown') ?? []) handler()
assert.equal(shutdownAborted, true)
assert.equal(extShutdown.activeStatus(), undefined)
const shutdownResult = await shutdownPending
assert.deepEqual(shutdownResult.details, { lavagna: 'cancel' })

let throwCalled = false
const extThrow = createLavagnaExtension({
  cwd: '/tmp/example-repo',
  onActiveChange: () => {
    activeChanges += 1
  },
  runSession: async () => {
    throwCalled = true
    throw new Error('boom')
  },
})
const fakeThrow = createFakeApi()
extThrow.factory(fakeThrow.api)
const throwRes = await fakeThrow.tools[0]!.execute(
  'call-throw',
  { mode: 'review' },
  undefined,
  undefined,
  {} as never
)
assert.equal(throwCalled, true)
assert.equal((throwRes as { isError?: boolean }).isError, true)
assert.deepEqual(throwRes.details, { error: 'boom' })
assert.deepEqual((throwRes as { structuredContent?: unknown }).structuredContent, { error: 'boom' })
assert.equal(
  throwRes.content[0]?.type === 'text' ? throwRes.content[0].text : '',
  JSON.stringify({ error: 'boom' })
)
assert.equal(extThrow.activeStatus(), undefined)

let inFlightSignal: AbortSignal | undefined
const inFlightDeferred = makeDeferred<LavagnaResult>()
const extInFlight = createLavagnaExtension({
  cwd: '/tmp/example-repo',
  runSession: async (_request, opts) => {
    inFlightSignal = opts?.signal
    opts?.signal?.addEventListener(
      'abort',
      () => {
        inFlightDeferred.resolve({ lavagna: 'cancel' })
      },
      { once: true }
    )
    return inFlightDeferred.promise
  },
})
const fakeInFlight = createFakeApi()
extInFlight.factory(fakeInFlight.api)
const inFlightAbort = new AbortController()
const inFlightPending = fakeInFlight.tools[0]!.execute(
  'call-inflight-abort',
  { mode: 'review' },
  inFlightAbort.signal,
  undefined,
  {} as never
)
assert.deepEqual(extInFlight.activeStatus(), { state: 'blocked', message: 'Lavagna review open' })
assert.equal(inFlightSignal?.aborted, false)
inFlightAbort.abort()
assert.equal(inFlightSignal?.aborted, true)
const inFlightRes = await inFlightPending
assert.deepEqual(inFlightRes.details, { lavagna: 'cancel' })
assert.equal(extInFlight.activeStatus(), undefined)

let abortedCalled = false
const extAborted = createLavagnaExtension({
  cwd: '/tmp/example-repo',
  runSession: async () => {
    abortedCalled = true
    return { lavagna: 'review', verdict: 'approve' }
  },
})
const fakeAborted = createFakeApi()
extAborted.factory(fakeAborted.api)
const preAborted = new AbortController()
preAborted.abort()
const abortRes = await fakeAborted.tools[0]!.execute(
  'call-aborted',
  { mode: 'review' },
  preAborted.signal,
  undefined,
  {} as never
)
assert.equal(abortedCalled, false)
assert.deepEqual(abortRes.details, { lavagna: 'cancel' })
assert.equal(extAborted.activeStatus(), undefined)

let ctxOverrideReq: LavagnaRequest | undefined
const extCtxOverride = createLavagnaExtension({
  cwd: '/tmp/initial-repo',
  sandboxed: true,
  runSession: async request => {
    ctxOverrideReq = request
    return { lavagna: 'review', verdict: 'approve' }
  },
})
const fakeCtxOverride = createFakeApi()
extCtxOverride.factory(fakeCtxOverride.api)
await fakeCtxOverride.tools[0]!.execute('call-ctx-cwd', { mode: 'review' }, undefined, undefined, {
  cwd: '/tmp/switched-repo',
} as never)
assert.equal(ctxOverrideReq?.cwd, '/tmp/switched-repo')
assert.equal(ctxOverrideReq?.sandboxed, true)

const integratedToolApi = {
  getAllTools: () => [
    {
      name: LAVAGNA_TOOL,
      sourceInfo: { source: 'inline', path: `<inline:${LAVAGNA_EXTENSION}>` },
    },
  ],
} as unknown as ExtensionAPI
const untrustedToolApi = {
  getAllTools: () => [
    {
      name: LAVAGNA_TOOL,
      sourceInfo: { source: 'inline', path: '<inline:untrusted>' },
    },
  ],
} as unknown as ExtensionAPI

assert.equal(resolveToolEffect(integratedToolApi, LAVAGNA_TOOL), 'read')
assert.equal(resolveToolEffect(untrustedToolApi, LAVAGNA_TOOL), undefined)

let parked = false
let readAdmits = 0
const hostState = {
  isBlocked: () => parked,
  blockedNow: (action: string) => `Parked: ${action}`,
  activeAttachment: {
    admitting: true,
    binding: {
      workspaceId: 'ws-1',
      revision: 1,
      cwd: '/tmp/example-repo',
    },
    authorize: (op: { readonly kind: string; readonly cwd: string }) => {
      assert.equal(op.kind, 'read')
      readAdmits += 1
      return Effect.succeed({
        kind: 'admitted',
        grant: {
          access: 'read',
          cwd: op.cwd,
          workspaceId: 'ws-1',
          revision: 1,
        },
      })
    },
  },
  settlePending: () => Effect.void,
  holdAccess: () => undefined,
  onMismatch: () => Effect.void,
} as unknown as HostState

const admission = await Effect.runPromise(
  makeHostAdmission(hostState, {
    nativeWrites: {} as never,
    shell: {} as never,
    pendingShells: {} as never,
    requestHandoff: () => 'requested',
  })
)
const ctx = { cwd: '/tmp/example-repo', hasUI: false } as unknown as ExtensionContext

const allowed = await Effect.runPromise(
  admission.safeToolCall(
    integratedToolApi,
    { toolCallId: 'admit-1', toolName: LAVAGNA_TOOL, input: { mode: 'review' } },
    ctx
  )
)
assert.equal(allowed, undefined, 'integrated lavagna must pass host read admission when active')
assert.equal(readAdmits, 1)

const untrusted = await Effect.runPromise(
  admission.safeToolCall(
    untrustedToolApi,
    { toolCallId: 'admit-2', toolName: LAVAGNA_TOOL, input: { mode: 'review' } },
    ctx
  )
)
assert.equal(untrusted?.block, true, 'non-integrated lavagna tool must be refused by host')

parked = true
const blockedWhenParked = await Effect.runPromise(
  admission.safeToolCall(
    integratedToolApi,
    { toolCallId: 'admit-3', toolName: LAVAGNA_TOOL, input: { mode: 'review' } },
    ctx
  )
)
assert.equal(blockedWhenParked?.block, true, 'lavagna must be blocked when conversation is parked')
assert.equal(blockedWhenParked?.terminate, true)

const validCap = 'a'.repeat(64)
const validLoopbackUrl = `http://127.0.0.1:43210/s/${validCap}/`
for (const badUrl of [
  'not-a-url',
  `https://127.0.0.1:43210/s/${validCap}/`,
  `http://localhost:43210/s/${validCap}/`,
  'http://127.0.0.1:43210/s/short/',
  `http://127.0.0.1:43210/s/${validCap}/?q=1`,
  `http://127.0.0.1:43210/s/${validCap}/#frag`,
]) {
  await assert.rejects(
    openLavagnaPane(badUrl),
    /valid loopback session URL/,
    `expected openLavagnaPane to reject ${badUrl}`
  )
}

const paneDir = mkdtempSync(join(tmpdir(), 'dev-lavagna-pane-ext-'))
const savedEnv = {
  REX_SERVER: process.env.REX_SERVER,
  REX_BLOCK: process.env.REX_BLOCK,
  REX_BIN_DIR: process.env.REX_BIN_DIR,
  BROWSER: process.env.BROWSER,
  PATH: process.env.PATH,
  MOCK_REX_LOG: process.env.MOCK_REX_LOG,
  MOCK_REX_MODE: process.env.MOCK_REX_MODE,
  MOCK_REX_URL_FILE: process.env.MOCK_REX_URL_FILE,
  MOCK_OPEN_LOG: process.env.MOCK_OPEN_LOG,
}
const restoreEnv = (key: keyof typeof savedEnv): void => {
  const value = savedEnv[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

try {
  const rexLogPath = join(paneDir, 'rex.log')
  const rexUrlPath = join(paneDir, 'rex-url.txt')
  const openLogPath = join(paneDir, 'open.log')
  const mockRexScript = join(paneDir, 'mock-rex.mjs')
  writeFileSync(
    mockRexScript,
    `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const logPath = process.env.MOCK_REX_LOG
const urlPath = process.env.MOCK_REX_URL_FILE
const mode = process.env.MOCK_REX_MODE || 'hold'
const subIdx = args.findIndex(a => a === 'split' || a === 'wait' || a === 'block')
const cmd = subIdx === -1 ? 'unknown' : args[subIdx] === 'block' ? 'block-' + (args[subIdx + 1] || '') : args[subIdx]
appendFileSync(logPath, JSON.stringify({ cmd, args }) + '\\n')
if (cmd === 'split') {
  const sep = args.indexOf('--')
  const pageUrl = sep !== -1 ? args[sep + 2] : ''
  if (pageUrl) writeFileSync(urlPath, pageUrl)
  process.stdout.write(JSON.stringify({ block_ids: ['block:99999999'] }) + '\\n')
  process.exit(0)
}
if (cmd === 'block-close') {
  process.exit(0)
}
if (cmd === 'wait') {
  if (mode === 'exit-immediately') {
    process.exit(0)
  }
  if (mode === 'submit') {
    const pageUrl = readFileSync(urlPath, 'utf8').trim()
    const { origin } = new URL(pageUrl)
    const dataRes = await fetch(pageUrl + 'data')
    const { token } = await dataRes.json()
    await fetch(pageUrl + 'submit', {
      method: 'POST',
      headers: {
        Origin: origin,
        'Lavagna-Token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ verdict: 'approve', note: 'Ship it' }),
    })
    process.exit(0)
  }
  const timer = setInterval(() => {}, 60_000)
  process.on('SIGTERM', () => {
    clearInterval(timer)
    process.exit(0)
  })
}
`
  )
  const mockRexBin = join(paneDir, 'rex')
  writeFileSync(
    mockRexBin,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(mockRexScript)} "$@"\n`
  )
  chmodSync(mockRexBin, 0o755)

  const stubOpenBin = join(paneDir, 'open')
  writeFileSync(stubOpenBin, '#!/bin/sh\nprintf "%s\\n" "$1" >> "$MOCK_OPEN_LOG"\n')
  chmodSync(stubOpenBin, 0o755)

  const readRexLog = (): { readonly cmd: string; readonly args: readonly string[] }[] => {
    if (!existsSync(rexLogPath)) return []
    return readFileSync(rexLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { readonly cmd: string; readonly args: readonly string[] })
  }
  const clearLogs = (): void => {
    writeFileSync(rexLogPath, '')
    writeFileSync(openLogPath, '')
  }

  process.env.REX_SERVER = 'unix:///tmp/mock-rex.sock'
  process.env.REX_BLOCK = 'block:12345678'
  process.env.REX_BIN_DIR = paneDir
  process.env.BROWSER = ''
  process.env.PATH = `${paneDir}:${savedEnv.PATH ?? '/usr/bin:/bin'}`
  process.env.MOCK_REX_LOG = rexLogPath
  process.env.MOCK_REX_URL_FILE = rexUrlPath
  process.env.MOCK_OPEN_LOG = openLogPath
  process.env.MOCK_REX_MODE = 'hold'

  clearLogs()
  const rexPane = await openLavagnaPane(validLoopbackUrl, {
    title: 'Mock Title',
    noOsc7501: true,
  })
  assert.equal(rexPane.mode, 'rex')
  const splitLog = readRexLog().find(e => e.cmd === 'split')
  assert.ok(splitLog !== undefined)
  assert.ok(splitLog.args.includes('--title'))
  assert.ok(splitLog.args.includes('Mock Title'))
  assert.ok(splitLog.args.includes('--no-osc7501'))
  assert.ok(splitLog.args.includes(lavagnaPanePath))
  assert.ok(splitLog.args.includes(validLoopbackUrl))
  await rexPane.close()
  let rexExited = false
  void rexPane.exited.then(() => {
    rexExited = true
  })
  await waitUntil(
    'rexPane.exited',
    () => rexExited,
    done => done,
    {
      attempts: 100,
      intervalMs: 10,
    }
  )
  const closeLog = readRexLog().find(e => e.cmd === 'block-close')
  assert.ok(closeLog !== undefined)
  assert.ok(closeLog.args.includes('block:99999999'))

  for (const rexBrowser of ['rex-open', '/usr/local/bin/rex open']) {
    process.env.BROWSER = rexBrowser
    const p = await openLavagnaPane(validLoopbackUrl)
    assert.equal(p.mode, 'rex', `BROWSER="${rexBrowser}" should not disable Rex pane`)
    await p.close()
    let pExited = false
    void p.exited.then(() => {
      pExited = true
    })
    await waitUntil(
      'rexBrowser pane.exited',
      () => pExited,
      done => done,
      {
        attempts: 100,
        intervalMs: 10,
      }
    )
  }
  process.env.BROWSER = ''

  clearLogs()
  const paneAbort = new AbortController()
  const abortablePane = await openLavagnaPane(validLoopbackUrl, { signal: paneAbort.signal })
  assert.equal(abortablePane.mode, 'rex')
  let abortableExited = false
  void abortablePane.exited.then(() => {
    abortableExited = true
  })
  paneAbort.abort()
  await waitUntil(
    'abortablePane.exited',
    () => abortableExited,
    done => done,
    {
      attempts: 100,
      intervalMs: 10,
    }
  )
  assert.ok(readRexLog().some(e => e.cmd === 'block-close'))

  for (const [label, mutateEnv] of [
    [
      'custom BROWSER',
      () => {
        process.env.BROWSER = 'firefox'
        process.env.REX_SERVER = 'unix:///tmp/mock-rex.sock'
        process.env.REX_BLOCK = 'block:12345678'
      },
    ],
    [
      'non-unix REX_SERVER',
      () => {
        process.env.BROWSER = ''
        process.env.REX_SERVER = 'http://127.0.0.1:9999'
        process.env.REX_BLOCK = 'block:12345678'
      },
    ],
    [
      'non-block REX_BLOCK',
      () => {
        process.env.BROWSER = ''
        process.env.REX_SERVER = 'unix:///tmp/mock-rex.sock'
        process.env.REX_BLOCK = 'session:12345678'
      },
    ],
  ] as const) {
    clearLogs()
    mutateEnv()
    const fallbackPane = await openLavagnaPane(validLoopbackUrl)
    assert.equal(fallbackPane.mode, 'browser', `${label} should fall back to browser mode`)
    let fallbackExited = false
    void fallbackPane.exited.then(() => {
      fallbackExited = true
    })
    await waitUntil(
      `${label} stub open log and exit`,
      () => fallbackExited && readFileSync(openLogPath, 'utf8').trim() === validLoopbackUrl,
      done => done,
      { attempts: 100, intervalMs: 10 }
    )
    await fallbackPane.close()
  }

  process.env.BROWSER = ''
  process.env.REX_SERVER = 'unix:///tmp/mock-rex.sock'
  process.env.REX_BLOCK = 'block:12345678'

  const specRequest: LavagnaRequest = {
    mode: 'spec',
    cwd: paneDir,
    content: '# Session Spec\n\nBody text.\n',
    title: 'Session Test',
  }

  clearLogs()
  const preAbortedSession = new AbortController()
  preAbortedSession.abort()
  const preCancelRes = await runLavagnaSession(specRequest, { signal: preAbortedSession.signal })
  assert.deepEqual(preCancelRes, { lavagna: 'cancel' })
  assert.equal(readRexLog().length, 0)

  clearLogs()
  process.env.MOCK_REX_MODE = 'hold'
  const timeoutRes = await runLavagnaSession(specRequest, { timeoutMs: 80, noOsc7501: true })
  assert.deepEqual(timeoutRes, { lavagna: 'timeout' })
  assert.ok(readRexLog().some(e => e.cmd === 'block-close'))

  clearLogs()
  process.env.MOCK_REX_MODE = 'hold'
  const sessionAbort = new AbortController()
  const abortSessionPromise = runLavagnaSession(specRequest, {
    signal: sessionAbort.signal,
    noOsc7501: true,
  })
  await waitUntil(
    'mock rex wait started',
    () => readRexLog().some(e => e.cmd === 'wait'),
    started => started,
    { attempts: 100, intervalMs: 10 }
  )
  sessionAbort.abort()
  assert.deepEqual(await abortSessionPromise, { lavagna: 'cancel' })
  assert.ok(readRexLog().some(e => e.cmd === 'block-close'))

  clearLogs()
  process.env.MOCK_REX_MODE = 'exit-immediately'
  const earlyExitRes = await runLavagnaSession(specRequest, { noOsc7501: true })
  assert.deepEqual(earlyExitRes, { lavagna: 'cancel' })

  clearLogs()
  process.env.MOCK_REX_MODE = 'submit'
  const submitSessionRes = await runLavagnaSession(specRequest, { noOsc7501: true })
  assert.deepEqual(submitSessionRes, {
    lavagna: 'review',
    verdict: 'approve',
    note: 'Ship it',
  })
} finally {
  for (const key of Object.keys(savedEnv) as (keyof typeof savedEnv)[]) {
    restoreEnv(key)
  }
  rmSync(paneDir, { recursive: true, force: true })
}

process.stdout.write('lavagna-extension-check passed\n')
