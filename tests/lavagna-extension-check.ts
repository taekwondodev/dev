import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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
import {
  createLavagnaExtension,
  LAVAGNA_TOOL_DESCRIPTION,
  lavagnaOutputSchema,
  lavagnaParameters,
} from '../src/lavagna/index.ts'
import type { RunLavagnaOptions } from '../src/lavagna/session.ts'
import type { LavagnaRequest, LavagnaResult } from '../src/lavagna/types.ts'
import { makeHostAdmission, resolveToolEffect } from '../src/workspace/host/admission.ts'
import type { HostState } from '../src/workspace/host/state.ts'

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
assert.ok(typeof lavagnaParameters === 'object' && lavagnaParameters !== null)
assert.ok(typeof lavagnaOutputSchema === 'object' && lavagnaOutputSchema !== null)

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
assert.equal(extThrow.activeStatus(), undefined)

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

process.stdout.write('lavagna-extension-check passed\n')
