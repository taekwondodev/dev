import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import {
  BINARY_TAG_STDERR,
  BINARY_TAG_STDOUT,
  encodeBinaryFrame,
  encodeJsonFrame,
  makeTecaSession,
  resolveTecaBin,
  TecaFrameDecoder,
  type TecaUpResult,
} from '../src/core/teca-client.ts'
import { parseArgs } from '../src/launcher/runtime/cli.ts'
import { TECA_SANDBOX_GUIDANCE } from '../src/launcher/runtime/session-factory.ts'
import type {
  WorkspaceAttachment,
  WorkspaceExecutionFact,
  WorkspaceGrant,
} from '../src/workspace/domain.ts'
import {
  makeTecaLocalQuietShell,
  makeTecaWorkspaceShell,
  OFFLINE_EGRESS_HINT,
  SIMULATOR_BUSY_HINT,
  tecaFailureHint,
} from '../src/workspace/teca-shell.ts'
import { makeBashQuietMonitor } from '../src/core/bash-quiet.ts'

const checkFraming = (): void => {
  const decoder = new TecaFrameDecoder()
  const jsonFrame = encodeJsonFrame({ jsonrpc: '2.0', id: 1, result: { ok: true } })
  const binOut = encodeBinaryFrame(BINARY_TAG_STDOUT, 42, Buffer.from('hello'))
  const binErr = encodeBinaryFrame(BINARY_TAG_STDERR, 42, Buffer.from('warn'))
  const combined = Buffer.concat([jsonFrame, binOut, binErr])
  const split = [
    ...decoder.push(combined.subarray(0, 3)),
    ...decoder.push(combined.subarray(3, jsonFrame.length + 5)),
    ...decoder.push(combined.subarray(jsonFrame.length + 5)),
  ]
  assert.equal(split.length, 3)
  assert.equal(split[0]?.kind, 'json')
  assert.equal(split[1]?.kind, 'binary')
  if (split[1]?.kind === 'binary') {
    assert.equal(split[1].tag, BINARY_TAG_STDOUT)
    assert.equal(split[1].requestId, 42)
    assert.equal(split[1].data.toString('utf8'), 'hello')
  }
  if (split[2]?.kind === 'binary') {
    assert.equal(split[2].tag, BINARY_TAG_STDERR)
    assert.equal(split[2].requestId, 42)
    assert.equal(split[2].data.toString('utf8'), 'warn')
  }
  const bad = Buffer.alloc(4)
  bad.writeUInt32BE(0, 0)
  assert.throws(() => new TecaFrameDecoder().push(bad), /Invalid teca JSON frame length/)
}

const checkResolveBin = (dir: string): void => {
  const binPath = join(dir, 'teca')
  writeFileSync(binPath, '#!/bin/sh\nexit 0\n')
  chmodSync(binPath, 0o755)
  assert.equal(resolveTecaBin({ TECA_BIN: binPath, PATH: '' }, '/nope'), binPath)
  assert.equal(resolveTecaBin({ PATH: dir }, '/nope'), binPath)
  assert.equal(resolveTecaBin({ PATH: '' }, binPath), binPath)
  assert.throws(
    () => resolveTecaBin({ TECA_BIN: join(dir, 'missing'), PATH: '' }, '/nope'),
    /--no-sandbox/
  )
}

const checkHints = (): void => {
  assert.match(
    tecaFailureHint("fatal: Unable to create '/repo/.git/index.lock': Read-only file system") ?? '',
    /read-only/i
  )
  assert.match(
    tecaFailureHint('curl: (6) Could not resolve host: example.com') ?? '',
    /--no-sandbox/
  )
  assert.match(tecaFailureHint('HTTP/1.1 503 Service Unavailable') ?? '', /--no-sandbox/)
  assert.equal(
    tecaFailureHint('curl: (56) CONNECT tunnel failed, response 503'),
    OFFLINE_EGRESS_HINT
  )
  assert.match(tecaFailureHint('curl: (7) Failed to connect') ?? '', /--no-sandbox/)
  assert.equal(
    tecaFailureHint('No devices are booted', 'xcrun simctl screenshot booted out.png'),
    SIMULATOR_BUSY_HINT
  )
  assert.equal(tecaFailureHint('Unable to lookup in current state: Shutdown'), SIMULATOR_BUSY_HINT)
  assert.equal(
    tecaFailureHint('Unable to boot device in current state: Booted'),
    SIMULATOR_BUSY_HINT
  )
  assert.equal(
    tecaFailureHint('Connection to CoreSimulatorService was invalidated'),
    SIMULATOR_BUSY_HINT
  )
  assert.equal(tecaFailureHint('DTXConnection interrupted while running test'), SIMULATOR_BUSY_HINT)
  assert.equal(
    tecaFailureHint('Multiple devices matched the requested destination'),
    SIMULATOR_BUSY_HINT
  )
  assert.equal(tecaFailureHint('error: timed out waiting for simulator lease'), SIMULATOR_BUSY_HINT)
  assert.equal(
    tecaFailureHint(
      'An error was encountered processing the command. Failed to launch app',
      'xcrun simctl launch booted com.example.app'
    ),
    SIMULATOR_BUSY_HINT
  )
  assert.equal(tecaFailureHint('Failed to launch headless chromium browser', 'npm test'), undefined)
  assert.equal(tecaFailureHint('npm ERR! missing script: test', 'npm test'), undefined)
  assert.equal(tecaFailureHint('error: cannot find value foo in scope', 'swift test'), undefined)
  assert.equal(tecaFailureHint('fatal: not a git repository', 'git status'), undefined)
  assert.equal(tecaFailureHint('assertion failed: 1 !== 2'), undefined)
  assert.match(TECA_SANDBOX_GUIDANCE, /teca-sim run -- <cmd>/)
  assert.match(TECA_SANDBOX_GUIDANCE, /TECA_SIM_UDID/)
  assert.match(TECA_SANDBOX_GUIDANCE, /teca-sim build -- <xcodebuild args>/)
}

const checkCliArgs = async (): Promise<void> => {
  const prev = process.env.DEV_NO_SANDBOX
  try {
    delete process.env.DEV_NO_SANDBOX
    const def = await Effect.runPromise(parseArgs([]))
    assert.equal(def.noSandbox, false)
    const flag = await Effect.runPromise(parseArgs(['--no-sandbox']))
    assert.equal(flag.noSandbox, true)
    process.env.DEV_NO_SANDBOX = '1'
    const env = await Effect.runPromise(parseArgs([]))
    assert.equal(env.noSandbox, true)
  } finally {
    if (prev === undefined) delete process.env.DEV_NO_SANDBOX
    else process.env.DEV_NO_SANDBOX = prev
  }
}

interface MockServer {
  readonly socketPath: string
  readonly seenMethods: string[]
  readonly execParams: Record<string, unknown>[]
  readonly close: () => Promise<void>
  readonly dropAll: () => void
}

const startMockTecaServer = async (
  socketPath: string,
  options: { readonly binary: boolean }
): Promise<MockServer> => {
  const seenMethods: string[] = []
  const execParams: Record<string, unknown>[] = []
  const sockets = new Set<Socket>()
  const server = createServer(socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    const decoder = new TecaFrameDecoder()
    socket.on('data', (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      for (const frame of decoder.push(bytes)) {
        if (frame.kind !== 'json') continue
        const msg = frame.value as {
          readonly id?: number
          readonly method: string
          readonly params?: Record<string, unknown>
        }
        seenMethods.push(msg.method)
        if (msg.method === 'ping' && msg.id !== undefined) {
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                version: 'teca-rpc/1',
                pid: 123,
                uid: 501,
                capabilities: options.binary ? ['bin-stream/1'] : [],
              },
            })
          )
        } else if (msg.method === 'session.attachWorktree' && msg.id !== undefined) {
          const ws = String(msg.params?.workspace ?? '')
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                workspace: ws,
                guestPath: ws,
                isPrimary: ws === '/primary',
                durationMs: 0.4,
              },
            })
          )
        } else if (msg.method === 'session.detachWorktree' && msg.id !== undefined) {
          const ws = String(msg.params?.workspace ?? '')
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: { workspace: ws, detached: true },
            })
          )
        } else if (msg.method === 'exec' && msg.id !== undefined) {
          const params = msg.params ?? {}
          execParams.push(params)
          const argv = (params.argv as readonly string[] | undefined) ?? []
          const command = argv[2] ?? ''
          if (command === 'FAIL_GIT') {
            const err = Buffer.from(
              "fatal: Unable to create '/repo/.git/index.lock': Read-only file system"
            )
            if (params.binaryOutput === true)
              socket.write(encodeBinaryFrame(BINARY_TAG_STDERR, msg.id, err))
            else
              socket.write(
                encodeJsonFrame({
                  jsonrpc: '2.0',
                  method: 'exec.output',
                  params: { requestId: msg.id, stream: 'stderr', data: err.toString('base64') },
                })
              )
            socket.write(
              encodeJsonFrame({
                jsonrpc: '2.0',
                id: msg.id,
                result: { exitCode: 128, durationMs: 2, timedOut: false, cancelled: false },
              })
            )
          } else {
            const out = Buffer.from('ok-out')
            const err = Buffer.from('ok-err')
            if (params.binaryOutput === true) {
              socket.write(encodeBinaryFrame(BINARY_TAG_STDOUT, msg.id, out))
              socket.write(encodeBinaryFrame(BINARY_TAG_STDERR, msg.id, err))
            } else {
              socket.write(
                encodeJsonFrame({
                  jsonrpc: '2.0',
                  method: 'exec.output',
                  params: { requestId: msg.id, stream: 'stdout', data: out.toString('base64') },
                })
              )
              socket.write(
                encodeJsonFrame({
                  jsonrpc: '2.0',
                  method: 'exec.output',
                  params: { requestId: msg.id, stream: 'stderr', data: err.toString('base64') },
                })
              )
            }
            socket.write(
              encodeJsonFrame({
                jsonrpc: '2.0',
                id: msg.id,
                result: { exitCode: 0, durationMs: 1, timedOut: false, cancelled: false },
              })
            )
          }
        }
      }
    })
  })
  await new Promise<void>(resolveListen => {
    server.listen(socketPath, resolveListen)
  })
  return {
    socketPath,
    seenMethods,
    execParams,
    dropAll() {
      for (const s of sockets) s.destroy()
    },
    close: () =>
      new Promise<void>(resolveClose => {
        server.close(() => {
          resolveClose()
        })
      }),
  }
}

const checkSessionAndShell = async (dir: string): Promise<void> => {
  const sockPath = join(dir, 'teca-bin.sock')
  const server = await startMockTecaServer(sockPath, { binary: true })
  const upInfo: TecaUpResult = {
    session: 'test',
    socketPath: sockPath,
    workspace: '/primary',
    guestWorkspace: '/primary',
    image: 'golden',
    memoryGB: 4,
    cpuCount: 4,
    pid: 123,
    outcome: 'reused',
    idleTimeoutSeconds: 300,
    boundWorktrees: 1,
  }
  let upCalls = 0
  const session = makeTecaSession({
    workspace: '/primary',
    resolveBin: () => '/usr/bin/true',
    runUp: async () => {
      upCalls += 1
      return upInfo
    },
  })
  try {
    session.startPrewarm()
    await Promise.all([session.attachWorktree('/sibling'), session.attachWorktree('/sibling')])
    assert.equal(server.seenMethods.filter(m => m === 'session.attachWorktree').length, 1)
    const out: string[] = []
    const err: string[] = []
    const res = await session.exec(
      { argv: ['/bin/bash', '-c', 'echo ok'], cwd: '/primary' },
      {
        onStdout: chunk => out.push(chunk.toString('utf8')),
        onStderr: chunk => err.push(chunk.toString('utf8')),
      }
    )
    assert.equal(res.exitCode, 0)
    assert.equal(out.join(''), 'ok-out')
    assert.equal(err.join(''), 'ok-err')
    assert.equal(server.execParams[0]?.binaryOutput, true)
    assert.equal(upCalls, 1)

    server.dropAll()
    await new Promise<void>(resolveWait => {
      setImmediate(resolveWait)
    })
    const reconnected = await session.exec({
      argv: ['/bin/bash', '-c', 'echo ok'],
      cwd: '/primary',
    })
    assert.equal(reconnected.exitCode, 0)
    assert.ok(upCalls >= 2)

    const quietMonitor = makeBashQuietMonitor({ armAfterMs: 60_000 })
    const localShell = makeTecaLocalQuietShell(session)
    localShell.setQuietObserver(quietMonitor.observer)
    const chunks: string[] = []
    const gitFail = await localShell.operations.exec('FAIL_GIT', '/primary', {
      onData: chunk => chunks.push(chunk.toString('utf8')),
    })
    assert.equal(gitFail.exitCode, 128)
    assert.match(chunks.join(''), /\[sandbox hint\] \.git is read-only/)
    quietMonitor.close()

    const facts: WorkspaceExecutionFact[] = []
    const fakeGrant = { cwd: '/primary' } as unknown as WorkspaceGrant
    const fakeAttachment = {
      binding: { conversation: { sessionId: 's1' } },
      reportExecution: (_grant: WorkspaceGrant, fact: WorkspaceExecutionFact) => {
        facts.push(fact)
        return Effect.succeed({})
      },
    } as unknown as WorkspaceAttachment
    const wsShell = await Effect.runPromise(
      makeTecaWorkspaceShell(
        () =>
          Effect.succeed({
            attachment: fakeAttachment,
            execution: {
              sessionId: 's1',
              taskKey: 't1',
              attemptId: 'a1',
              generation: 'g1',
            },
            scoped: { kind: 'ready', grant: fakeGrant },
          }),
        session
      )
    )
    const wsOut = await wsShell.operations.exec('echo hi', '/primary', {
      onData: () => undefined,
    })
    assert.equal(wsOut.exitCode, 0)
    assert.deepEqual(
      facts.map(f => f.kind),
      ['launch-intent', 'started', 'quiescent']
    )
    assert.equal(facts[2]?.kind === 'quiescent' ? facts[2].observedEmpty : false, true)

    await session.close()
    assert.ok(server.seenMethods.includes('session.detachWorktree'))
    assert.ok(!server.seenMethods.includes('session.stop'))
  } finally {
    await server.close()
  }

  const jsonSockPath = join(dir, 'teca-json.sock')
  const jsonServer = await startMockTecaServer(jsonSockPath, { binary: false })
  const jsonSession = makeTecaSession({
    workspace: '/primary',
    resolveBin: () => '/usr/bin/true',
    runUp: async () => ({ ...upInfo, socketPath: jsonSockPath }),
  })
  try {
    const out: string[] = []
    const res = await jsonSession.exec(
      { argv: ['/bin/bash', '-c', 'echo ok'], cwd: '/primary' },
      { onStdout: chunk => out.push(chunk.toString('utf8')) }
    )
    assert.equal(res.exitCode, 0)
    assert.equal(out.join(''), 'ok-out')
    assert.equal(jsonServer.execParams[0]?.binaryOutput, undefined)
    await jsonSession.close()
  } finally {
    await jsonServer.close()
  }
}

const sandboxDir = mkdtempSync(join(tmpdir(), 'dev-teca-test-'))
try {
  checkFraming()
  checkResolveBin(sandboxDir)
  checkHints()
  await checkCliArgs()
  await checkSessionAndShell(sandboxDir)
  console.log('teca sandbox checks passed')
} finally {
  rmSync(sandboxDir, { recursive: true, force: true })
}
