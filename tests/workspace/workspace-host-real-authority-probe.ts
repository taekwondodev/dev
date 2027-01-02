import { installProfileFixture } from '../profile-fixture.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Scope from 'effect/Scope'
import type {
  AgentSessionRuntime,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
} from '@earendil-works/pi-coding-agent'
import { fenceRuntimeDisposal } from '../../src/compaction/background.ts'
import { USER_BASH_DONE_EVENT } from '../../src/core/bash-tool.ts'
import { makeLeadProgramStatus } from '../../src/core/program-status.ts'
import {
  BINARY_TAG_STDOUT,
  encodeBinaryFrame,
  encodeJsonFrame,
  makeTecaSession,
  TecaFrameDecoder,
} from '../../src/core/teca-client.ts'
import { makeTerminalModuleSource } from '../../src/core/terminal-module.ts'
import { loadCatalog } from '../../src/launcher/profiles.ts'
import { sweepAtQuit } from '../../src/launcher/quit-runtime.ts'
import { makeRuntimeFactory } from '../../src/launcher/runtime.ts'
import { makeSessionEnd } from '../../src/launcher/session-end.ts'
import { createSessionGuard } from '../../src/launcher/session-guard.ts'
import { makeWebReader } from '../../src/web/reader.ts'
import { runWorkspaceList } from '../../src/workspace/command.ts'
import { RepositoryRoot, WorkspaceError, type WorkspaceView } from '../../src/workspace/domain.ts'
import { makeWorkspaceHost, type WorkspaceHost } from '../../src/workspace/host.ts'
import { acquireRuntime } from '../../src/workspace/runtime-coordination.ts'
import { staticOnlyRenderer } from '../web/chrome-fixture.ts'
import {
  deferred,
  loadInstalledPi,
  makeClaims,
  makeOfflineModel,
  openHostRuntime,
  replay,
  type ScriptedContent,
  toolCall,
} from './workspace-check-support.ts'
import { holdsFor, waitFor, within } from '../wait.ts'
import { openLifecycle } from './workspace-test-lifecycle.ts'

const { pi, packageInfo, importFromPi } = await loadInstalledPi()

const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'dev-workspace-real-authority-')))
const lead = join(fixture, 'projects', 'lead')
const sessionDir = join(fixture, 'sessions')
const agentDir = join(fixture, 'agent')
const dataHome = join(fixture, 'data')
const authorityRoot = join(fixture, 'authority')
const keepFixture = process.env.DEV_PTY_KEEP_FIXTURES === '1'
const probeMode = process.env.DEV_REAL_AUTHORITY_MODE ?? 'real'

const mkdir = (path: string) => mkdirSync(path, { recursive: true })
const git = (args: readonly string[], cwd: string) =>
  execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim()
const gitRoot = async (cwd: string) => git(['rev-parse', '--show-toplevel'], cwd)
const signal = (marker: string) => process.stdout.write(`\nDEV_REAL_AUTHORITY_${marker}\n`)
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

let survivorPid: number | undefined
let survivorStopped = false
let fixtureCleaned = false
const killSurvivor = (): void => {
  if (survivorPid === undefined || survivorStopped) return
  try {
    process.kill(-survivorPid, 'SIGKILL')
  } catch {}
  try {
    process.kill(survivorPid, 'SIGKILL')
  } catch {}
}
const removeFixture = (forceKeep = false): void => {
  killSurvivor()
  if (forceKeep || keepFixture || fixtureCleaned) return
  fixtureCleaned = true
  try {
    rmSync(fixture, { recursive: true, force: true })
  } catch {}
}

process.on('SIGTERM', () => {
  removeFixture()
  process.exit(143)
})
process.on('SIGINT', () => {
  removeFixture()
  process.exit(130)
})
process.on('exit', () => {
  killSurvivor()
})

const initLeadRepo = (): string => {
  mkdir(lead)
  writeFileSync(join(lead, 'AGENTS.md'), 'real-authority probe: lead\n')
  git(['init', '--quiet', '-b', 'main'], lead)
  git(['config', 'user.email', 'real-authority@example.invalid'], lead)
  git(['config', 'user.name', 'real authority probe'], lead)
  git(['add', 'AGENTS.md'], lead)
  git(['commit', '--quiet', '-m', 'real-authority fixture'], lead)
  for (const path of [sessionDir, agentDir, dataHome]) mkdir(path)
  const trustStore = new pi.ProjectTrustStore(agentDir)
  trustStore.set(fixture, false)
  process.env.HOME = join(fixture, 'home')
  installProfileFixture(join(fixture, 'profiles'))
  process.env.PI_CODING_AGENT_DIR = agentDir
  process.env.PI_OFFLINE = '1'
  process.env.PI_TELEMETRY_DISABLED = '1'
  mkdir(join(process.env.HOME, '.agents', 'skills'))
  return git(['rev-parse', 'HEAD'], lead)
}

let networkAttempts = 0
globalThis.fetch = async () => {
  networkAttempts += 1
  throw new Error('Network is disabled by the real-authority probe')
}

const bound = (target: object, key: string | symbol): unknown => {
  const value: unknown = Reflect.get(target, key)
  return typeof value === 'function' ? value.bind(target) : value
}

const keptConversation = (file: string) =>
  `The existing conversation file and its saved history were not modified: ${file}\nResolve the reported refusal before retrying this conversation. A new conversation does not bypass repository identity checks.`

const persistedResultOf = (runtime: AgentSessionRuntime, toolCallId: string) => {
  const found = runtime.session.sessionManager
    .getEntries()
    .flatMap(entry =>
      entry.type === 'message' && entry.message.role === 'toolResult' ? [entry.message] : []
    )
    .find(message => message.toolCallId === toolCallId)
  if (found === undefined) throw new Error(`No persisted result for ${toolCallId}`)
  return {
    isError: found.isError,
    details: found.details as unknown,
    text: found.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('\n'),
  }
}

const runPausedToolCallProbe = async (): Promise<void> => {
  const leadCommit = initLeadRepo()
  let lifecycle: Awaited<ReturnType<typeof openLifecycle>> | undefined
  let opened: Awaited<ReturnType<typeof openHostRuntime>> | undefined
  let mode: InstanceType<typeof pi.InteractiveMode> | undefined
  let succeeded = false
  try {
    lifecycle = await openLifecycle({ root: authorityRoot })
    git(['switch', '--quiet', '-c', 'feat/paused'], lead)
    writeFileSync(join(lead, 'draft.txt'), 'uncommitted work\n')
    const pausedHome = join(fixture, 'paused-owner')
    mkdir(pausedHome)
    const pausedFile = join(pausedHome, 'paused.jsonl')
    writeFileSync(pausedFile, '{}\n', { mode: 0o600 })
    const pausedOwner = await lifecycle.attach({
      conversation: { sessionId: 'paused-owner', sessionFile: pausedFile, dataHome: pausedHome },
      cwd: lead,
    })
    let pausedTaskId: string
    try {
      const auth = await pausedOwner.authorize({ kind: 'write' })
      if (auth.kind !== 'ready' || auth.grant.taskId === undefined)
        throw new Error('Could not reserve paused checkout')
      pausedTaskId = auth.grant.taskId
    } finally {
      await pausedOwner.close()
    }

    const script: readonly ScriptedContent[] = [
      [
        toolCall('paused-dismiss-write', 'write', {
          path: 'model-write.txt',
          content: 'dismissed',
        }),
      ],
      [
        toolCall('paused-separate-write', 'write', {
          path: 'model-write.txt',
          content: 'separate',
        }),
      ],
      [
        toolCall('isolated-model-write', 'write', {
          path: 'isolated-model.txt',
          content: 'isolated-from-model',
        }),
      ],
      [{ type: 'text', text: 'Paused tool-call probe completed.' }],
    ]
    let providerCall = 0
    const { model: offlineModel, modelRuntime } = await makeOfflineModel({
      pi,
      importFromPi,
      fixture,
      id: 'paused-tool-call',
      stream: replay(() => {
        const content = script[Math.min(providerCall, script.length - 1)] ?? []
        providerCall += 1
        return content
      }, 20),
    })

    const started = deferred<void>()
    const firstTurnDone = deferred<void>()
    const finished = deferred<void>()
    let turnEnds = 0
    const initialManager = pi.SessionManager.create(lead, sessionDir)
    const initialSessionFile = initialManager.getSessionFile()
    if (initialSessionFile === undefined) throw new Error('Pi did not assign a session file')
    const hostAttachment = await lifecycle.attach({
      conversation: {
        sessionId: initialManager.getSessionId(),
        sessionFile: initialSessionFile,
        dataHome,
      },
      cwd: lead,
    })
    opened = await openHostRuntime({
      mode: 'tui',
      coordination: { installationPath: fixture, namespacePath: authorityRoot },
      pi,
      packageRoot: packageInfo.root,
      lifecycle: lifecycle.effect,
      attachment: hostAttachment.effect,
      dataHome,
      sessionDir,
      agentDir,
      manager: initialManager,
      cwd: lead,
      repositoryRoot: cwd => Effect.promise(() => gitRoot(cwd)),
      offline: { model: offlineModel, modelRuntime },
      extensions: dev => [
        {
          name: 'probe:paused-observer',
          factory: api => {
            api.on('session_start', (_event, context) => {
              if (resolve(context.cwd) === resolve(lead)) started.resolve()
            })
            api.on('agent_end', event => {
              turnEnds += 1
              if (turnEnds === 1) firstTurnDone.resolve()
              const last = event.messages.findLast(message => message.role === 'assistant')
              if (providerCall >= script.length && last?.stopReason === 'stop') finished.resolve()
            })
          },
        },
        ...dev,
      ],
    })
    const { runtime, host } = opened
    mode = new pi.InteractiveMode(runtime, {
      initialMessage: 'Try writing in the paused checkout.',
      startupDiagnostics: [],
    })
    let runFailure: unknown
    void mode.run().catch((cause: unknown) => {
      runFailure = cause
    })
    await within(started.promise, 30000, 'paused-tool-call session_start')
    await within(firstTurnDone.promise, 60000, 'dismissed paused-task turn to end')
    await runtime.session.waitForIdle()
    assert.equal(existsSync(join(lead, 'model-write.txt')), false)
    assert.equal(resolve(runtime.cwd), resolve(lead))
    process.stdout.write('\nDEV_PAUSED_TOOL_READY_FOR_RETRY\n')

    await within(finished.promise, 90000, 'isolated write after Work separately')
    await runtime.session.waitForIdle()
    const { claim, passed } = makeClaims()
    const isolatedDir = host.attachment.binding.cwd
    await claim(
      'dismissing a model tool_call paused-task prompt with Esc ends the turn without writing, and re-asking + Work separately isolates into a new managed worktree',
      async () => {
        assert.notEqual(resolve(isolatedDir), resolve(lead))
        assert.equal(existsSync(join(lead, 'model-write.txt')), false)
        assert.equal(readFileSync(join(lead, 'draft.txt'), 'utf8'), 'uncommitted work\n')
        assert.equal(
          readFileSync(join(isolatedDir, 'isolated-model.txt'), 'utf8'),
          'isolated-from-model'
        )
        const dismissed = persistedResultOf(runtime, 'paused-dismiss-write')
        assert.equal(dismissed.isError, true)
        const isolated = persistedResultOf(runtime, 'isolated-model-write')
        assert.equal(isolated.isError, false)
        const views = await lifecycle!.inspect({ cwd: lead })
        assert.equal(views.find(view => resolve(view.path) === resolve(lead))?.taskId, pausedTaskId)
        assert.notEqual(host.attachment.binding.taskId, pausedTaskId)
        assert.equal(runFailure, undefined)
        assert.equal(networkAttempts, 0)
      }
    )
    mode.stop('transcript')
    await opened.close()
    opened = undefined
    await lifecycle.close()
    lifecycle = undefined
    succeeded = true
    process.stdout.write(
      `\nDEV_PAUSED_TOOL_PROBE_PASSED ${JSON.stringify({ leadCommit, checks: passed })}\n`
    )
  } finally {
    try {
      mode?.stop('transcript')
    } catch {}
    try {
      await opened?.close()
    } catch {}
    try {
      await lifecycle?.close()
    } catch {}
    removeFixture(!succeeded)
  }
}

const runTecaSandboxProbe = async (): Promise<void> => {
  const leadCommit = initLeadRepo()
  const socketPath = join(fixture, 'teca.sock')
  const seenMethods: string[] = []
  const tecaExecs: { readonly command: string; readonly cwd: string }[] = []
  const attachedWorktrees: string[] = []
  const detachedWorktrees: string[] = []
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
                pid: process.pid,
                uid: process.getuid?.() ?? 501,
                capabilities: ['bin-stream/1'],
              },
            })
          )
        } else if (msg.method === 'session.attachWorktree' && msg.id !== undefined) {
          const ws = String(msg.params?.workspace ?? '')
          attachedWorktrees.push(ws)
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: { workspace: ws, guestPath: ws, isPrimary: false, durationMs: 0.2 },
            })
          )
        } else if (msg.method === 'session.detachWorktree' && msg.id !== undefined) {
          const ws = String(msg.params?.workspace ?? '')
          detachedWorktrees.push(ws)
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: { workspace: ws, detached: true },
            })
          )
        } else if (msg.method === 'exec.inspect' && msg.id !== undefined) {
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: { alive: false, processes: [], outputFiles: [] },
            })
          )
        } else if (msg.method === 'exec' && msg.id !== undefined) {
          const params = msg.params ?? {}
          const argv = (params.argv as readonly string[] | undefined) ?? []
          const command = argv[2] ?? ''
          tecaExecs.push({ command, cwd: String(params.cwd ?? '') })
          const out = Buffer.from(`from-teca-vm:${command}\n`)
          if (params.binaryOutput === true)
            socket.write(encodeBinaryFrame(BINARY_TAG_STDOUT, msg.id, out))
          else
            socket.write(
              encodeJsonFrame({
                jsonrpc: '2.0',
                method: 'exec.output',
                params: { id: msg.id, stream: 'stdout', data: out.toString('utf8') },
              })
            )
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: { exitCode: 0, durationMs: 1, timedOut: false, cancelled: false },
            })
          )
        }
      }
    })
  })
  await new Promise<void>(resolveListen => {
    server.listen(socketPath, resolveListen)
  })

  const sandbox = makeTecaSession({
    workspace: lead,
    resolveBin: () => '/mock/teca',
    runUp: async () => ({
      session: 'probe-teca',
      socketPath,
      workspace: lead,
      guestWorkspace: lead,
      image: 'mock-image',
      memoryGB: 1,
      cpuCount: 1,
      outcome: 'reused',
      idleTimeoutSeconds: 300,
      boundWorktrees: 0,
      protocolVersion: 'teca-rpc/1',
      capabilities: ['bin-stream/1'],
      shared: true,
    }),
  })

  let lifecycle: Awaited<ReturnType<typeof openLifecycle>> | undefined
  let squatter: Awaited<ReturnType<Awaited<ReturnType<typeof openLifecycle>>['attach']>> | undefined
  let mode: InstanceType<typeof pi.InteractiveMode> | undefined
  let runtime: Awaited<ReturnType<typeof pi.createAgentSessionRuntime>> | undefined
  let host: WorkspaceHost | undefined
  const scope = Scope.makeUnsafe()
  let succeeded = false
  try {
    lifecycle = await openLifecycle({ root: authorityRoot })
    const squatterHome = join(fixture, 'squatter')
    mkdir(squatterHome)
    const squatterFile = join(squatterHome, 'squatter.jsonl')
    writeFileSync(squatterFile, '{}\n', { mode: 0o600 })
    squatter = await lifecycle.attach({
      conversation: {
        sessionId: 'teca-squatter',
        sessionFile: squatterFile,
        dataHome: squatterHome,
      },
      cwd: lead,
    })
    const squatterAuth = await squatter.authorize({ kind: 'write' })
    if (squatterAuth.kind !== 'ready') throw new Error('squatter not admitted')

    const script: readonly ScriptedContent[] = [
      [toolCall('teca-handoff-trigger', 'bash', { command: 'echo handoff-trigger' })],
      [toolCall('teca-vm-bash', 'bash', { command: 'echo vm-only' })],
      [
        toolCall('teca-host-approve', 'bash', {
          command: 'printf approved-host > approved.txt',
          host: true,
        }),
      ],
      [
        toolCall('teca-host-deny', 'bash', {
          command: 'printf denied-host > denied.txt',
          host: true,
        }),
      ],
      [{ type: 'text', text: 'Teca sandbox probe completed.' }],
    ]
    let providerCall = 0
    const { model: offlineModel, modelRuntime } = await makeOfflineModel({
      pi,
      importFromPi,
      fixture,
      id: 'teca-sandbox',
      stream: replay(() => {
        const content = script[Math.min(providerCall, script.length - 1)] ?? []
        providerCall += 1
        return content
      }, 20),
    })

    const initialManager = pi.SessionManager.create(lead, sessionDir)
    const initialSessionFile = initialManager.getSessionFile()
    if (initialSessionFile === undefined) throw new Error('Pi did not assign a session file')
    const hostAttachment = await lifecycle.attach({
      conversation: {
        sessionId: initialManager.getSessionId(),
        sessionFile: initialSessionFile,
        dataHome,
      },
      cwd: lead,
    })
    const nodeServices = Layer.mergeAll(
      NodeServices.layer,
      ConfigProvider.layer(ConfigProvider.fromEnv())
    )
    const activeHost = await Effect.runPromise(
      Scope.provide(scope)(
        makeWorkspaceHost({
          lifecycle: lifecycle.effect,
          attachment: hostAttachment.effect,
          dataHome,
          sandbox,
          openSessionManager: (file, cwd) => pi.SessionManager.open(file, sessionDir, cwd),
        }).pipe(
          Effect.provide(
            Layer.succeed(RepositoryRoot, {
              resolve: cwd => Effect.promise(() => gitRoot(cwd)),
            }).pipe(Layer.provideMerge(nodeServices))
          )
        )
      )
    )
    host = activeHost
    const guard = createSessionGuard(
      await Effect.runPromise(
        Scope.provide(scope)(
          acquireRuntime(dataHome, { installationPath: fixture, namespacePath: authorityRoot })
        )
      )
    )
    const webReader = await Effect.runPromise(
      Scope.provide(scope)(makeWebReader({ renderer: staticOnlyRenderer }))
    )

    const started = deferred<void>()
    const finished = deferred<void>()
    let userBashDoneEvents = 0
    const runtimeFactory = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* makeRuntimeFactory({
          api: pi,
          packageRoot: packageInfo.root,
          dataHome,
          profile: yield* Effect.flatMap(loadCatalog, catalog =>
            catalog.load(catalog.defaultProfile)
          ),
          guard,
          workspaceHost: activeHost,
          lifecycle: lifecycle!.effect,
          webReader,
          sandbox,
          sandboxMode: 'teca',
          terminalModule: makeTerminalModuleSource(),
          programStatus: makeLeadProgramStatus(),
          modelRuntime: Effect.succeed(modelRuntime),
          model: offlineModel,
          extensions: dev => [
            {
              name: 'probe:teca-observer',
              factory: api => {
                api.events.on(USER_BASH_DONE_EVENT, () => {
                  userBashDoneEvents += 1
                })
                api.on('session_start', (_event, context) => {
                  if (resolve(context.cwd) === resolve(lead)) started.resolve()
                })
                api.on('agent_end', event => {
                  const last = event.messages.findLast(message => message.role === 'assistant')
                  if (providerCall >= script.length && last?.stopReason === 'stop')
                    finished.resolve()
                })
              },
            },
            ...dev,
          ],
        })
      }).pipe(Effect.provide(nodeServices))
    )
    runtime = await pi.createAgentSessionRuntime(runtimeFactory, {
      cwd: lead,
      agentDir,
      sessionManager: initialManager,
    })
    fenceRuntimeDisposal(runtime)
    activeHost.bindRuntime(runtime)
    guard.bind(runtime)

    mode = new pi.InteractiveMode(runtime, {
      initialMessage: 'Run the mock teca sandbox PTY probe.',
      startupDiagnostics: [],
    })
    let runFailure: unknown
    void mode.run().catch((cause: unknown) => {
      runFailure = cause
    })
    await within(started.promise, 30000, 'teca sandbox session_start')
    await within(finished.promise, 90000, 'teca sandbox scripted turns')
    await runtime.session.waitForIdle()

    const managedCheckout = activeHost.attachment.binding.checkout
    assert.notEqual(resolve(managedCheckout), resolve(lead))
    process.stdout.write('\nDEV_TECA_READY_FOR_USER_BASH\n')
    await waitFor('host user bash file', () =>
      existsSync(join(managedCheckout, 'host-bang.txt')) ? true : undefined
    )
    await waitFor('USER_BASH_DONE_EVENT', () => (userBashDoneEvents >= 1 ? true : undefined))

    const vmResult = persistedResultOf(runtime, 'teca-vm-bash')
    const approved = persistedResultOf(runtime, 'teca-host-approve')
    const denied = persistedResultOf(runtime, 'teca-host-deny')

    const otherRepo = join(fixture, 'projects', 'other')
    mkdir(otherRepo)
    writeFileSync(join(otherRepo, 'AGENTS.md'), 'other repo\n')
    git(['init', '--quiet', '-b', 'main'], otherRepo)
    git(['config', 'user.email', 'real-authority@example.invalid'], otherRepo)
    git(['config', 'user.name', 'real authority probe'], otherRepo)
    git(['add', 'AGENTS.md'], otherRepo)
    git(['commit', '--quiet', '-m', 'other fixture'], otherRepo)
    const otherManager = pi.SessionManager.create(otherRepo, sessionDir)
    otherManager.appendMessage({ role: 'user', content: 'switch target', timestamp: 1 })
    const otherFile = otherManager.getSessionFile()
    assert.ok(otherFile !== undefined)
    await runtime.switchSession(otherFile)
    await waitFor('sandbox.detachWorktree on checkout switch', () =>
      detachedWorktrees.some(ws => resolve(ws) === resolve(managedCheckout)) ? true : undefined
    )

    const { claim, passed } = makeClaims()
    await claim(
      'sandboxed TUI routes agent bash through teca-shell, runs ! on host, gates bash host:true via interactive approval/denial, and attaches/detaches worktrees across checkout switches',
      () => {
        assert.equal(vmResult.isError, false)
        assert.match(vmResult.text, /from-teca-vm:echo vm-only/)
        assert.ok(tecaExecs.some(item => item.command === 'echo vm-only'))
        assert.ok(
          !tecaExecs.some(
            item => item.command.includes('approved-host') || item.command.includes('denied-host')
          ),
          'host:true commands were not routed into the VM'
        )
        assert.equal(approved.isError, false)
        assert.equal((approved.details as { readonly host?: unknown } | undefined)?.host, true)
        assert.equal(readFileSync(join(managedCheckout, 'approved.txt'), 'utf8'), 'approved-host')

        assert.equal(denied.isError, true)
        assert.match(denied.text, /Host command did not run/)
        assert.equal(existsSync(join(managedCheckout, 'denied.txt')), false)

        assert.equal(readFileSync(join(managedCheckout, 'host-bang.txt'), 'utf8'), 'host-bang')
        assert.ok(userBashDoneEvents >= 1)
        assert.ok(
          attachedWorktrees.some(ws => resolve(ws) === resolve(managedCheckout)),
          `expected attachWorktree for ${managedCheckout}, got ${JSON.stringify(attachedWorktrees)}`
        )
        assert.ok(
          detachedWorktrees.some(ws => resolve(ws) === resolve(managedCheckout)),
          `expected detachWorktree for ${managedCheckout}, got ${JSON.stringify(detachedWorktrees)}`
        )
        assert.equal(runFailure, undefined)
        assert.equal(networkAttempts, 0)
      }
    )

    mode.stop('transcript')
    await runtime.dispose()
    runtime = undefined
    await Effect.runPromise(activeHost.close)
    host = undefined
    await Effect.runPromise(Scope.close(scope, Exit.void))
    await sandbox.close()
    await squatter.close()
    squatter = undefined
    await lifecycle.close()
    lifecycle = undefined
    succeeded = true
    process.stdout.write(
      `\nDEV_TECA_SANDBOX_PROBE_PASSED ${JSON.stringify({ leadCommit, seenMethods: seenMethods.length, checks: passed })}\n`
    )
  } finally {
    try {
      mode?.stop('transcript')
    } catch {}
    try {
      await runtime?.dispose()
    } catch {}
    try {
      if (host !== undefined) await Effect.runPromise(host.close)
    } catch {}
    try {
      await Effect.runPromise(Scope.close(scope, Exit.void))
    } catch {}
    try {
      await sandbox.close()
    } catch {}
    try {
      await squatter?.close()
    } catch {}
    try {
      await lifecycle?.close()
    } catch {}
    for (const sock of sockets) sock.destroy()
    await new Promise<void>(resolveClose => {
      server.close(() => resolveClose())
    })
    removeFixture(!succeeded)
  }
}

const runRealAuthorityProbe = async (): Promise<void> => {
  const leadCommit = initLeadRepo()
  let lifecycle: Awaited<ReturnType<typeof openLifecycle>> | undefined
  let squatter: Awaited<ReturnType<Awaited<ReturnType<typeof openLifecycle>>['attach']>> | undefined
  let holder: Awaited<ReturnType<typeof openLifecycle>> | undefined
  let held: Awaited<ReturnType<Awaited<ReturnType<typeof openLifecycle>>['attach']>> | undefined
  let opened: Awaited<ReturnType<typeof openHostRuntime>> | undefined
  let mode: InstanceType<typeof pi.InteractiveMode> | undefined
  let succeeded = false
  try {
    lifecycle = await openLifecycle({ root: authorityRoot })

    const squatterHome = join(fixture, 'squatter')
    mkdir(squatterHome)
    const squatterSessionFile = join(squatterHome, 'session.jsonl')
    writeFileSync(squatterSessionFile, '{}\n', { mode: 0o600 })
    squatter = await lifecycle.attach({
      conversation: {
        sessionId: 'real-authority-squatter',
        sessionFile: squatterSessionFile,
        dataHome: squatterHome,
      },
      cwd: lead,
    })
    const squatterAdmission = await squatter.authorize({ kind: 'write' })
    if (squatterAdmission.kind !== 'ready') throw new Error('The squatter was not admitted')
    assert.equal(resolve(squatterAdmission.grant.checkout), resolve(lead))
    const squatterTaskId = squatterAdmission.grant.taskId
    if (squatterTaskId === undefined) throw new Error('A real write grant carries a task identity')

    const lateMarker = 'late.txt'
    const script: readonly ScriptedContent[] = [
      [toolCall('contended-read', 'read', { path: 'AGENTS.md' })],
      [
        toolCall('contended-native-write', 'write', {
          path: 'contended.txt',
          content: 'must not reach the contended checkout',
        }),
      ],
      [
        toolCall('lead-shell', 'bash', {
          command: `printf shell-ran > shell.txt; (sleep 1; printf late > ${lateMarker}) &`,
        }),
        toolCall('native-write', 'write', { path: 'native.txt', content: 'native write\n' }),
        toolCall('second-native-write', 'write', { path: 'second.txt', content: 'second write\n' }),
        toolCall('duplicate-native-write', 'write', { path: 'NATIVE.txt', content: 'duplicate\n' }),
      ],
      [
        toolCall('concurrent-bash-1', 'bash', {
          command: 'sleep 0.05; printf c1 > c1.txt',
        }),
        toolCall('concurrent-bash-2', 'bash', {
          command: 'printf c2 > c2.txt',
        }),
      ],
      [toolCall('own-read', 'read', { path: 'native.txt' })],
      [{ type: 'text', text: 'Real-authority host seam probe completed.' }],
    ]
    let providerCall = 0
    const {
      model: offlineModel,
      modelRuntime,
      assistantMessage,
    } = await makeOfflineModel({
      pi,
      importFromPi,
      fixture,
      id: 'real-authority',
      stream: replay(() => {
        const content = script[Math.min(providerCall, script.length - 1)] ?? []
        providerCall += 1
        return content
      }, 40),
    })
    const finished = deferred<void>()
    const leadStarted = deferred<void>()
    const reloaded = deferred<void>()

    const initialManager = pi.SessionManager.create(lead, sessionDir)
    const initialSessionFile = initialManager.getSessionFile()
    if (initialSessionFile === undefined) throw new Error('Pi did not assign a session file')
    const hostAttachment = await lifecycle.attach({
      conversation: {
        sessionId: initialManager.getSessionId(),
        sessionFile: initialSessionFile,
        dataHome,
      },
      cwd: lead,
    })
    const observer: ExtensionFactory = (api: ExtensionAPI) => {
      api.on('session_start', (event, context) => {
        if (resolve(context.cwd) === resolve(lead)) leadStarted.resolve()
        if (event.reason === 'reload') reloaded.resolve()
      })
      api.on('agent_end', event => {
        const last = event.messages.findLast(message => message.role === 'assistant')
        if (providerCall >= script.length && last?.stopReason === 'stop') finished.resolve()
      })
    }

    const notices: string[] = []
    const recordingNotices = (context: ExtensionContext): ExtensionContext =>
      new Proxy(context, {
        get: (target, key) =>
          key === 'ui'
            ? new Proxy(target.ui, {
                get: (ui, uiKey) => {
                  if (uiKey === 'notify')
                    return (...args: Parameters<ExtensionContext['ui']['notify']>) => {
                      notices.push(args[0])
                      ui.notify(...args)
                    }
                  return bound(ui, uiKey)
                },
              })
            : bound(target, key),
      })
    const recordHostNotices =
      (factory: ExtensionFactory): ExtensionFactory =>
      api =>
        factory(
          new Proxy(api, {
            get: (target, key) => {
              if (key === 'on')
                return (
                  event: string,
                  handler: (payload: unknown, context: ExtensionContext) => unknown
                ): unknown =>
                  Reflect.apply(target.on, target, [
                    event,
                    (payload: unknown, context: ExtensionContext) =>
                      handler(payload, recordingNotices(context)),
                  ])
              if (key === 'registerCommand')
                return (
                  name: string,
                  command: {
                    handler: (args: string, context: ExtensionContext) => unknown
                  } & Record<string, unknown>
                ): unknown =>
                  Reflect.apply(target.registerCommand, target, [
                    name,
                    {
                      ...command,
                      handler: (args: string, context: ExtensionContext) =>
                        command.handler(args, recordingNotices(context)),
                    },
                  ])
              return bound(target, key)
            },
          })
        )

    const ending = makeSessionEnd()
    opened = await openHostRuntime({
      mode: 'tui',
      ending,
      coordination: { installationPath: fixture, namespacePath: authorityRoot },
      pi,
      packageRoot: packageInfo.root,
      lifecycle: lifecycle.effect,
      attachment: hostAttachment.effect,
      dataHome,
      sessionDir,
      agentDir,
      manager: initialManager,
      cwd: lead,
      repositoryRoot: cwd => Effect.promise(() => gitRoot(cwd)),
      offline: { model: offlineModel, modelRuntime },
      extensions: dev => [
        { name: 'probe:observer', factory: observer },
        ...dev.map(item =>
          item.name === 'dev:workspace-host'
            ? { ...item, factory: recordHostNotices(item.factory) }
            : item
        ),
      ],
    })
    const workspaceHost = opened.host
    const { runtime } = opened

    mode = new pi.InteractiveMode(runtime, {
      initialMessage: 'Run the real-authority host seam probe.',
      startupDiagnostics: [],
    })
    let runFailure: unknown
    void mode.run().catch((cause: unknown) => {
      runFailure = cause
    })

    await within(leadStarted.promise, 30000, 'lead session_start')
    assert.equal(resolve(runtime.cwd), resolve(lead))
    const { claim, passed } = makeClaims()

    await claim(
      "the read-only list command answers from the real authority with the squatter's active checkout row",
      async () => {
        const listResult = await Effect.runPromise(
          runWorkspaceList(Effect.succeed(lifecycle!.effect), {
            repositoryRoot: Effect.succeed(lead),
          })
        )
        assert.equal(listResult.exitCode, 0, listResult.text)
        const [headerLine, squatterLine] = listResult.text.split('\n')
        assert.equal(listResult.text.split('\n').length, 2, listResult.text)
        assert.match(headerLine ?? '', /^TASKID\s+STATUS\s+HEAD\s+CHECKOUT$/)
        assert.ok(squatterLine?.startsWith(squatterTaskId.slice(0, 8)), listResult.text)
        assert.match(squatterLine ?? '', /\sactive\s/)
        assert.ok(squatterLine?.endsWith(lead), listResult.text)
      }
    )

    const persistedResult = (toolCallId: string) => {
      const result = persistedResultOf(runtime, toolCallId)
      return { isError: result.isError, text: result.text }
    }
    const worktrees = () =>
      git(['worktree', 'list', '--porcelain'], lead)
        .split('\n')
        .filter(line => line.startsWith('worktree '))
    const SHELL_GONE = 'The shell process group and every tracked descendant were observed gone'

    await within(finished.promise, 90000, 'scripted turns to finish')
    signal('TURNS_FINISHED')

    const { binding } = workspaceHost.attachment
    const managed = binding.cwd
    const managedUses = async () =>
      (await lifecycle!.inspect({})).find(
        (view: WorkspaceView) => view.workspaceId === binding.workspaceId
      )?.uses ?? []

    await claim(
      'a read beside a live writer is admitted and carries the writer warning in its tool result',
      () => {
        const read = persistedResult('contended-read')
        assert.equal(read.isError, false)
        assert.ok(
          read.text.endsWith(
            '\n[dev workspace] Another session can write here. Files may change while you read.'
          ),
          read.text
        )
      }
    )
    await claim(
      'a real contended native write is blocked, hands off to an exact-commit managed worktree and is not replayed',
      () => {
        assert.notEqual(
          resolve(managed),
          resolve(lead),
          'the contended write hands the conversation off'
        )
        assert.equal(git(['rev-parse', 'HEAD'], managed), leadCommit)
        assert.ok(!existsSync(join(lead, 'contended.txt')), 'the blocked write never ran')
        assert.ok(!existsSync(join(managed, 'contended.txt')), 'the blocked write was not replayed')
        assert.deepEqual(persistedResult('contended-native-write'), {
          isError: true,
          text: 'The call did not run: Another task uses or needs the requested checkout. The new detached worktree starts at its current commit; local edits and untracked files were not copied. Dev requested a checkout switch and reports where this conversation works if it completes.',
        })
      }
    )
    await claim(
      'the lead bash tool runs through the workspace shell; its use ends only after a backgrounded descendant is observed gone',
      async () => {
        assert.equal(persistedResult('lead-shell').isError, false)
        assert.equal(readFileSync(join(managed, 'shell.txt'), 'utf8'), 'shell-ran')
        const shells = await waitFor('the lead shell uses to settle', async () => {
          const uses = (await managedUses()).filter(
            item => item.effect === 'opaque' && item.execution?.taskKey === 'lead-shell'
          )
          return uses.length === 3 && uses.every(item => item.stage === 'quiescent')
            ? uses
            : undefined
        })
        assert.ok(shells.every(item => item.reason === SHELL_GONE))
        assert.equal(readFileSync(join(managed, lateMarker), 'utf8'), 'late')
      }
    )
    await claim(
      'two concurrent bash calls in one batch consume their own pre-admitted grants with zero orphans',
      async () => {
        assert.equal(persistedResult('concurrent-bash-1').isError, false)
        assert.equal(persistedResult('concurrent-bash-2').isError, false)
        assert.equal(readFileSync(join(managed, 'c1.txt'), 'utf8'), 'c1')
        assert.equal(readFileSync(join(managed, 'c2.txt'), 'utf8'), 'c2')
        const shells = await waitFor('all three lead shell uses to settle', async () => {
          const uses = (await managedUses()).filter(
            item => item.effect === 'opaque' && item.execution?.taskKey === 'lead-shell'
          )
          return uses.length === 3 && uses.every(item => item.stage === 'quiescent')
            ? uses
            : undefined
        })
        assert.equal(shells.length, 3)
        assert.ok(shells.every(item => item.reason === SHELL_GONE))
      }
    )
    await claim(
      'lead native writes to distinct files in one batch reuse the session-level write lease and persist cleanly',
      async () => {
        for (const [toolCallId, name, content] of [
          ['native-write', 'native.txt', 'native write\n'],
          ['second-native-write', 'second.txt', 'second write\n'],
        ] as const) {
          assert.equal(persistedResult(toolCallId).isError, false, toolCallId)
          assert.equal(readFileSync(join(managed, name), 'utf8'), content)
        }
        const uses = await managedUses()
        assert.ok(uses.some(item => item.access === 'write' && item.stage === 'authorized'))
      }
    )
    await claim(
      'a lead native write to a file already being written under another case is refused in-process',
      () => {
        const duplicate = persistedResult('duplicate-native-write')
        assert.equal(duplicate.isError, true)
        assert.match(duplicate.text, /has not finished/)
      }
    )
    await claim("a read beside the conversation's own writer carries no warning", () => {
      const read = persistedResult('own-read')
      assert.equal(read.isError, false)
      assert.ok(!read.text.includes('[dev workspace]'), read.text)
    })

    await claim(
      'a subdirectory runtime (cwd !== binding.checkout) admits native writes and reads, and read-cache invalidates when a foreign writer arrives',
      async () => {
        const subRepo = join(fixture, 'projects', 'subdir-repo')
        const subDir = join(subRepo, 'sub')
        mkdir(subDir)
        writeFileSync(join(subRepo, 'AGENTS.md'), 'subdir repo\n')
        writeFileSync(join(subDir, 'seed.txt'), 'seed-in-sub\n')
        git(['init', '--quiet', '-b', 'main'], subRepo)
        git(['config', 'user.email', 'real-authority@example.invalid'], subRepo)
        git(['config', 'user.name', 'real authority probe'], subRepo)
        git(['add', 'AGENTS.md', 'sub/seed.txt'], subRepo)
        git(['commit', '--quiet', '-m', 'subdir fixture'], subRepo)

        const subSessionDir = join(fixture, 'sub-sessions')
        mkdir(subSessionDir)
        const subManager = pi.SessionManager.create(subDir, subSessionDir)
        const subFile = subManager.getSessionFile()
        assert.ok(subFile !== undefined)
        const subAttachment = await lifecycle!.attach({
          conversation: {
            sessionId: subManager.getSessionId(),
            sessionFile: subFile,
            dataHome,
          },
          cwd: subDir,
        })
        assert.equal(resolve(subAttachment.binding.cwd), resolve(subDir))
        assert.equal(resolve(subAttachment.binding.checkout), resolve(subRepo))
        assert.notEqual(resolve(subAttachment.binding.cwd), resolve(subAttachment.binding.checkout))
        const subScript: readonly ScriptedContent[] = [
          [
            toolCall('sub-read', 'read', { path: 'seed.txt' }),
            toolCall('sub-write', 'write', { path: 'written.txt', content: 'sub-write-ok' }),
          ],
          [{ type: 'text', text: 'sub done' }],
        ]
        let subCall = 0
        const subOffline = await makeOfflineModel({
          pi,
          importFromPi,
          fixture,
          id: 'real-authority-sub',
          stream: replay(() => subScript[Math.min(subCall++, subScript.length - 1)] ?? [], 10),
        })
        const subOpened = await openHostRuntime({
          mode: 'headless',
          coordination: { installationPath: fixture, namespacePath: authorityRoot },
          pi,
          packageRoot: packageInfo.root,
          lifecycle: lifecycle!.effect,
          attachment: subAttachment.effect,
          dataHome,
          sessionDir: subSessionDir,
          agentDir,
          manager: subManager,
          cwd: subDir,
          repositoryRoot: cwd => Effect.promise(() => gitRoot(cwd)),
          offline: subOffline,
        })
        try {
          await subOpened.runtime.session.prompt('Read and write inside sub.')
          await subOpened.runtime.session.waitForIdle()
          assert.equal(persistedResultOf(subOpened.runtime, 'sub-read').isError, false)
          assert.equal(persistedResultOf(subOpened.runtime, 'sub-write').isError, false)
          assert.equal(readFileSync(join(subDir, 'written.txt'), 'utf8'), 'sub-write-ok')
        } finally {
          await subOpened.close()
        }

        const cacheRepo = join(fixture, 'projects', 'cache-repo')
        mkdir(cacheRepo)
        writeFileSync(join(cacheRepo, 'AGENTS.md'), 'cache repo\n')
        git(['init', '--quiet', '-b', 'main'], cacheRepo)
        git(['config', 'user.email', 'real-authority@example.invalid'], cacheRepo)
        git(['config', 'user.name', 'real authority probe'], cacheRepo)
        git(['add', 'AGENTS.md'], cacheRepo)
        git(['commit', '--quiet', '-m', 'cache fixture'], cacheRepo)

        const readerManager = pi.SessionManager.create(cacheRepo, subSessionDir)
        const readerFile = readerManager.getSessionFile()
        assert.ok(readerFile !== undefined)
        const readerAttachment = await lifecycle!.attach({
          conversation: {
            sessionId: readerManager.getSessionId(),
            sessionFile: readerFile,
            dataHome,
          },
          cwd: cacheRepo,
        })
        const cacheScript: readonly ScriptedContent[] = [
          [toolCall('clean-read-1', 'read', { path: 'AGENTS.md' })],
          [{ type: 'text', text: 'clean read done' }],
          [toolCall('warned-read-2', 'read', { path: 'AGENTS.md' })],
          [{ type: 'text', text: 'warned read done' }],
        ]
        let cacheCall = 0
        const cacheOffline = await makeOfflineModel({
          pi,
          importFromPi,
          fixture,
          id: 'real-authority-cache',
          stream: replay(
            () => cacheScript[Math.min(cacheCall++, cacheScript.length - 1)] ?? [],
            10
          ),
        })
        const cacheOpened = await openHostRuntime({
          mode: 'headless',
          coordination: { installationPath: fixture, namespacePath: authorityRoot },
          pi,
          packageRoot: packageInfo.root,
          lifecycle: lifecycle!.effect,
          attachment: readerAttachment.effect,
          dataHome,
          sessionDir: subSessionDir,
          agentDir,
          manager: readerManager,
          cwd: cacheRepo,
          repositoryRoot: cwd => Effect.promise(() => gitRoot(cwd)),
          offline: cacheOffline,
        })
        let foreignWriter:
          | Awaited<ReturnType<Awaited<ReturnType<typeof openLifecycle>>['attach']>>
          | undefined
        try {
          await cacheOpened.runtime.session.prompt('First clean read.')
          await cacheOpened.runtime.session.waitForIdle()
          const first = persistedResultOf(cacheOpened.runtime, 'clean-read-1')
          assert.equal(first.isError, false)
          assert.ok(!first.text.includes('[dev workspace]'), first.text)

          const fwHome = join(fixture, 'fw-home')
          mkdir(fwHome)
          const fwFile = join(fwHome, 'fw.jsonl')
          writeFileSync(fwFile, '{}\n', { mode: 0o600 })
          foreignWriter = await lifecycle!.attach({
            conversation: { sessionId: 'fw-session', sessionFile: fwFile, dataHome: fwHome },
            cwd: cacheRepo,
          })
          const fwAuth = await foreignWriter.authorize({ kind: 'write' })
          assert.equal(fwAuth.kind, 'ready')

          await cacheOpened.runtime.session.prompt('Second read after foreign writer arrives.')
          await cacheOpened.runtime.session.waitForIdle()
          const second = persistedResultOf(cacheOpened.runtime, 'warned-read-2')
          assert.equal(second.isError, false)
          assert.ok(
            second.text.includes('[dev workspace] Another session can write here.'),
            second.text
          )
        } finally {
          await foreignWriter?.close()
          await cacheOpened.close()
        }
      }
    )

    const heldManager = pi.SessionManager.create(lead, sessionDir)
    const heldReply = assistantMessage([{ type: 'text', text: 'held conversation' }], 'stop')
    heldManager.appendMessage(heldReply)
    const heldFile = heldManager.getSessionFile()
    if (heldFile === undefined) throw new Error('Pi did not persist the held conversation')
    holder = await openLifecycle({ root: authorityRoot })
    held = await holder.attach({
      conversation: { sessionId: heldManager.getSessionId(), sessionFile: heldFile, dataHome },
      cwd: lead,
    })
    await claim(
      'switching the TUI runtime to a conversation that another lifecycle keeps live is cancelled with a notice, leaving the session and host usable, instead of failing, which Pi treats as fatal',
      async () => {
        const sessionBeforeHeldSwitch = runtime.session.sessionManager.getSessionId()
        const noticesBefore = notices.length
        assert.deepEqual(await runtime.switchSession(heldFile), { cancelled: true })
        assert.equal(runtime.session.sessionManager.getSessionId(), sessionBeforeHeldSwitch)
        assert.equal(workspaceHost.isParked(), false, 'a refused switch leaves the host usable')
        assert.deepEqual(notices.slice(noticesBefore), [
          `The session was not switched: This conversation is open in another dev session; close it there first\n${keptConversation(heldFile)}`,
        ])
      }
    )
    await held.close()
    held = undefined

    const boundConversation = async (checkout: string, cwd: string) => {
      mkdir(cwd)
      writeFileSync(join(checkout, 'AGENTS.md'), 'real-authority probe: bound conversation\n')
      git(['init', '--quiet', '-b', 'main'], checkout)
      git(['config', 'user.email', 'real-authority@example.invalid'], checkout)
      git(['config', 'user.name', 'real authority probe'], checkout)
      git(['add', 'AGENTS.md'], checkout)
      git(['commit', '--quiet', '-m', 'bound conversation fixture'], checkout)
      const manager = pi.SessionManager.create(cwd, sessionDir)
      manager.appendMessage(heldReply)
      const file = manager.getSessionFile()
      if (file === undefined) throw new Error('Pi did not persist the bound conversation')
      const owner = await holder!.attach({
        conversation: { sessionId: manager.getSessionId(), sessionFile: file, dataHome },
        cwd,
      })
      assert.equal(resolve(owner.binding.cwd), resolve(cwd))
      await owner.close()
      return file
    }
    const nested = join(fixture, 'projects', 'nested')
    const nestedCwd = join(nested, 'sub')
    const nestedFile = await boundConversation(nested, nestedCwd)
    await holder.close()
    holder = undefined
    rmSync(nestedCwd, { recursive: true, force: true })
    const nestedBytes = readFileSync(nestedFile)
    await claim(
      'switching the TUI runtime to a conversation whose bound working directory was removed from a checkout that remains is cancelled with a notice naming its unchanged file and the next safe action, instead of the missing directory failing the Pi switch fatally',
      async () => {
        const sessionBeforeNestedSwitch = runtime.session.sessionManager.getSessionId()
        const noticesBefore = notices.length
        assert.deepEqual(await runtime.switchSession(nestedFile), { cancelled: true })
        assert.equal(runtime.session.sessionManager.getSessionId(), sessionBeforeNestedSwitch)
        assert.equal(workspaceHost.isParked(), false, 'a refused switch leaves the host usable')
        assert.deepEqual(notices.slice(noticesBefore), [
          `The session was not switched: The working directory is gone and will not be recreated: ${nestedCwd}\n${keptConversation(nestedFile)}`,
        ])
        assert.deepEqual(
          readFileSync(nestedFile),
          nestedBytes,
          'the conversation file is unchanged'
        )
        assert.ok(!existsSync(nestedCwd), 'the removed directory is not recreated')
      }
    )

    signal('READY_FOR_USER_BASH')
    await claim(
      'a user ! command runs through the same workspace shell and Pi records it in history',
      async () => {
        await waitFor('the user shell command to run', async () =>
          existsSync(join(managed, 'user.txt')) ? true : undefined
        )
        assert.equal(readFileSync(join(managed, 'user.txt'), 'utf8'), 'user-bash')
        await waitFor('the user shell use to settle', async () => {
          const shells = (await managedUses()).filter(
            item => item.effect === 'opaque' && item.execution?.taskKey === 'lead-shell'
          )
          return shells.length === 4 && shells.every(item => item.stage === 'quiescent')
            ? true
            : undefined
        })
        const userBash = runtime.session.sessionManager
          .getEntries()
          .flatMap(entry =>
            entry.type === 'message' && entry.message.role === 'bashExecution'
              ? [{ command: entry.message.command, exitCode: entry.message.exitCode }]
              : []
          )
        assert.deepEqual(userBash, [{ command: 'printf user-bash > user.txt', exitCode: 0 }])
      }
    )

    const survivorSeconds = 60
    const survivorPidFile = join(fixture, 'reload-survivor.pid')
    const survivorLaunchedAt = Date.now()
    await workspaceHost.shellOperations.exec(
      `sleep ${survivorSeconds} >/dev/null 2>&1 & printf %s $! > ${JSON.stringify(survivorPidFile)}`,
      managed,
      { onData: () => undefined }
    )
    survivorPid = Number(readFileSync(survivorPidFile, 'utf8'))

    const survivorUse = await waitFor('the live shell use', async () =>
      (await managedUses()).find(
        item =>
          item.effect === 'opaque' &&
          item.execution?.taskKey === 'lead-shell' &&
          item.stage !== 'quiescent'
      )
    )
    signal('READY_FOR_RELOAD')
    await within(reloaded.promise, 60000, 'the /reload session restart')
    await holdsFor('a reload keeps the live shell family', 1500, () => alive(survivorPid!), 50)
    await claim(
      'a /reload typed in the TUI keeps a live lead shell family and its open use',
      async () => {
        assert.ok(alive(survivorPid!), 'a reload keeps the live shell family')
        assert.notEqual(
          (await managedUses()).find(item => item.id === survivorUse.id)?.stage,
          'quiescent',
          'a reload keeps the live shell use open'
        )
      }
    )

    const hostTask = binding.taskId
    if (hostTask === undefined) throw new Error('the rebound conversation carries a task')
    for (const entry of git(['ls-files', '--others', '-z'], managed).split('\0').filter(Boolean))
      rmSync(join(managed, entry), { force: true })
    signal('READY_FOR_QUIT')
    await within(
      Effect.runPromise(ending.requested),
      90000,
      'the typed /quit to reach the dispose boundary'
    )
    await holdsFor(
      'the parked quit disposes nothing before the launcher takes over',
      500,
      () => alive(survivorPid!) && existsSync(managed),
      50
    )
    await claim(
      'a typed /quit parks the Pi exit at the dispose boundary, recorded as a quit, with the runtime still undisposed',
      async () => {
        assert.deepEqual(ending.current(), { phase: 'quitting', interrupted: false })
        assert.ok(alive(survivorPid!), 'nothing was disposed before the launcher takes over')
        assert.ok(existsSync(managed))
      }
    )
    await opened.close()
    opened = undefined
    await claim(
      "once the runtime is disposed after the quit, the conversation's live shell family is stopped and its use settled",
      async () => {
        await waitFor(
          'the live shell family to stop',
          () => (alive(survivorPid!) ? undefined : true),
          {
            attempts: 20,
          }
        )
        survivorStopped = true
        assert.ok(
          Date.now() - survivorLaunchedAt < (survivorSeconds - 10) * 1000,
          'the family was stopped, not left to finish on its own'
        )
        const stoppedUse = (await managedUses()).find(item => item.id === survivorUse.id)
        assert.equal(stoppedUse?.stage, 'quiescent', JSON.stringify(stoppedUse))
        assert.equal(stoppedUse?.reason, SHELL_GONE)
      }
    )
    await claim(
      'a quit sweep that never reports back exits 1 saying its result is unknown and pointing to the list command, not that nothing was released',
      async () => {
        process.exitCode = undefined
        const printed: string[] = []
        const { write } = process.stdout
        process.stdout.write = ((chunk: string | Uint8Array) => {
          printed.push(String(chunk))
          return true
        }) as typeof process.stdout.write
        try {
          await Effect.runPromise(
            sweepAtQuit(
              {
                ...lifecycle!.effect,
                sweep: () =>
                  Effect.fail(
                    new WorkspaceError({
                      outcome: 'unavailable',
                      message: 'Workspace worker acknowledgment was lost or timed out',
                    })
                  ),
              },
              {
                anchorWorkspaceId: binding.workspaceId,
                delegatedCwds: [],
                occupiedPaths: [fixture, initialSessionFile],
                detached: workspaceHost.isDetached(),
                proceed: () => true,
              }
            )
          )
        } finally {
          process.stdout.write = write
        }
        const text = printed.join('')
        assert.equal(process.exitCode, 1)
        assert.ok(text.includes('its result is unknown'), text)
        assert.ok(text.includes('dev workspace list'), text)
        assert.ok(!text.includes('nothing was released'), text)
        assert.ok(existsSync(managed), 'the stubbed sweep touched nothing')
      }
    )
    await claim(
      'the sweep at quit removes the finished managed worktree, prints the receipt with exit 0 and keeps the conversation file',
      async () => {
        process.exitCode = undefined
        await Effect.runPromise(
          sweepAtQuit(lifecycle!.effect, {
            anchorWorkspaceId: binding.workspaceId,
            delegatedCwds: [],
            occupiedPaths: [fixture, initialSessionFile],
            detached: workspaceHost.isDetached(),
            proceed: () => true,
          })
        )
        assert.ok(!existsSync(managed), 'the managed worktree is gone')
        assert.deepEqual(worktrees(), [`worktree ${lead}`])
        assert.ok(existsSync(initialSessionFile), 'the conversation file is kept')
        assert.equal(process.exitCode, 0)
      }
    )
    await squatter.close()
    squatter = undefined
    await lifecycle.close()
    lifecycle = undefined
    assert.equal(runFailure, undefined)
    await claim('no network access is attempted', () => {
      assert.equal(networkAttempts, 0)
    })
    const report = {
      fixture,
      leadCommit,
      managedWorkspace: binding.workspaceId,
      networkAttempts,
      checks: passed,
      limits: [
        'No power-loss or crash durability proof.',
        'A process that detaches into its own session escapes shell observation by design.',
      ],
    }
    succeeded = true
    process.stdout.write(`\nDEV_REAL_AUTHORITY_PROBE_PASSED ${JSON.stringify(report)}\n`)
  } finally {
    try {
      mode?.stop('transcript')
    } catch {}
    try {
      await opened?.close()
    } catch {}
    try {
      await held?.close()
    } catch {}
    try {
      await holder?.close()
    } catch {}
    try {
      await squatter?.close()
    } catch {}
    try {
      await lifecycle?.close()
    } catch {}
    removeFixture(!succeeded)
  }
}

if (probeMode === 'teca-sandbox') await runTecaSandboxProbe()
else if (probeMode === 'paused-tool-call') await runPausedToolCallProbe()
else await runRealAuthorityProbe()
