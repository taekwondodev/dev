import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createServer, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodeServices from '@effect/platform-node/NodeServices'
import {
  parseSha256Sum,
  syncManagedTeca,
  TECA_RELEASE_ASSET,
  TECA_RELEASE_SUMS,
  validateArchiveEntries,
} from '../scripts/teca-release.ts'
import {
  createDevBashToolDefinition,
  TECA_HINT_ENTRY,
  type BashSandboxHint,
} from '../src/core/bash-tool.ts'
import { formatCommandForApproval, requestHostBashApproval } from '../src/core/host-bash-prompt.ts'
import { loadPiPickerModules } from '../src/core/pi-internals.ts'
import { importPiModule, loadPi, resolvePiPackage } from '../src/core/pi-runtime.ts'
import { makeUnboundHost } from '../src/workspace/host.ts'
import { createDevReadToolDefinition, formatNumberedReadOutput } from '../src/core/read-tool.ts'
import { inspectGitRoot } from '../src/core/git-discovery.ts'
import { createTecaHintEntryRenderer } from '../src/ui/footer/teca-hint.ts'
import {
  BINARY_FRAME_FLAG,
  BINARY_HEADER_SIZE,
  BINARY_TAG_STDERR,
  BINARY_TAG_STDOUT,
  defaultRunTecaUp,
  encodeBinaryFrame,
  encodeJsonFrame,
  formatTecaFailure,
  hasAppleProjectMarkers,
  makeTecaSession,
  MAX_FRAME_PAYLOAD_SIZE,
  parseTecaDoctorJson,
  parseTecaUpErrorJson,
  resolveTecaBin,
  TECA_PROTOCOL_VERSION,
  TecaError,
  TecaFrameDecoder,
  type TecaSession,
  type TecaUpResult,
} from '../src/core/teca-client.ts'
import { parseDiscoveredPorts, parseExposedPorts } from '../src/core/teca-client/helpers.ts'
import { withRecoveryHint } from '../src/launcher/codemode-output-limit.ts'
import { isBroadNonGitRoot, parseArgs } from '../src/launcher/runtime/cli.ts'
import {
  BROAD_ROOT_NON_GIT_GUIDANCE,
  checkNonGitResumeTarget,
  TECA_IOS_SIMULATOR_GUIDANCE,
  TECA_SANDBOX_GUIDANCE,
  tecaSandboxGuidanceFor,
} from '../src/launcher/runtime/session-factory.ts'
import { createWorkOwner } from '../src/work/controller.ts'
import { detectListenBannerPort } from '../src/work/controller/launch.ts'
import { childWorkspaceExtension } from '../src/work/child-workspace.ts'
import { makeChildProcessTracker } from '../src/work/pi-child/process-tracker.ts'
import { workResultText } from '../src/work/model-text.ts'
import { summarize } from '../src/work/actions.ts'
import { LeadWorkInputSchema, workResultOutputSchema } from '../src/work/tool-schema.ts'
import { makePendingShellQueue, makeShellAuthorizer } from '../src/workspace/host/admission.ts'
import { makeHostRuntime } from '../src/workspace/host/runtime.ts'
import { makeNativeWrites } from '../src/workspace/native-write.ts'
import { classifyWriteDestination } from '../src/workspace/paths.ts'
import {
  WorkspaceError,
  type WorkspaceAttachment,
  type WorkspaceExecutionFact,
  type WorkspaceGrant,
} from '../src/workspace/domain.ts'
import type { ShellExecutionOf } from '../src/workspace/shell.ts'
import { openLifecycle } from './workspace/workspace-test-lifecycle.ts'
import {
  classifyTecaFailure,
  GIT_HOST_ONLY_HINT,
  makeTecaLocalQuietShell,
  makeTecaWorkspaceShell,
  OFFLINE_EGRESS_HINT,
  prepareTecaExec,
  SIMULATOR_BUSY_HINT,
  tecaFailureHint,
} from '../src/workspace/teca-shell.ts'
import { makeBashQuietMonitor } from '../src/core/bash-quiet.ts'
import { holdsFor, waitUntil } from './wait.ts'

const noDiscoveredPorts = (): readonly { port: number; command: string }[] => []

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

  const oversizeJsonHeader = Buffer.alloc(4)
  oversizeJsonHeader.writeUInt32BE(MAX_FRAME_PAYLOAD_SIZE + 1, 0)
  assert.throws(
    () => new TecaFrameDecoder().push(oversizeJsonHeader),
    /Invalid teca JSON frame length/
  )

  const shortBinHeader = Buffer.alloc(4)
  shortBinHeader.writeUInt32BE(((BINARY_HEADER_SIZE - 1) | BINARY_FRAME_FLAG) >>> 0, 0)
  assert.throws(
    () => new TecaFrameDecoder().push(shortBinHeader),
    /Invalid teca binary frame length/
  )

  const oversizeBinHeader = Buffer.alloc(4)
  oversizeBinHeader.writeUInt32BE(((MAX_FRAME_PAYLOAD_SIZE + 1) | BINARY_FRAME_FLAG) >>> 0, 0)
  assert.throws(
    () => new TecaFrameDecoder().push(oversizeBinHeader),
    /Invalid teca binary frame length/
  )

  const malformedJsonPayload = Buffer.from('{bad', 'utf8')
  const malformedJsonFrame = Buffer.allocUnsafe(4 + malformedJsonPayload.length)
  malformedJsonFrame.writeUInt32BE(malformedJsonPayload.length, 0)
  malformedJsonPayload.copy(malformedJsonFrame, 4)
  assert.throws(
    () => new TecaFrameDecoder().push(malformedJsonFrame),
    /Invalid JSON from teca socket/
  )

  assert.throws(
    () => encodeJsonFrame('x'.repeat(MAX_FRAME_PAYLOAD_SIZE + 1)),
    /teca frame payload size out of bounds/
  )
  assert.throws(
    () => encodeBinaryFrame(BINARY_TAG_STDOUT, 1, Buffer.allocUnsafe(MAX_FRAME_PAYLOAD_SIZE)),
    /teca binary frame size out of bounds/
  )

  assert.deepEqual(
    parseDiscoveredPorts({
      ports: [
        { port: 0, command: 'bad-zero' },
        { port: 65536, command: 'bad-high' },
        { port: 80.5, command: 'bad-float' },
        { port: '80', command: 'bad-str' },
        { port: 3000, pid: 42, command: 'node', address: '127.0.0.1', execRequestId: 7 },
      ],
    }),
    [{ port: 3000, pid: 42, command: 'node', address: '127.0.0.1', execRequestId: 7 }]
  )
  assert.equal(parseDiscoveredPorts({ nope: true }), undefined)

  assert.deepEqual(
    parseExposedPorts({
      ports: [
        { guestPort: 0, hostPort: 8080 },
        { guestPort: 8080, hostPort: 70000 },
        { guestPort: 5173, hostPort: 5174 },
        { guestPort: 4000, hostPort: 4000, url: 'http://127.0.0.1:4000', bindToClient: true },
      ],
    }),
    [
      { guestPort: 5173, hostPort: 5174, url: 'http://127.0.0.1:5174' },
      { guestPort: 4000, hostPort: 4000, url: 'http://127.0.0.1:4000', bindToClient: true },
    ]
  )
}

const checkTecaClientContracts = async (dir: string): Promise<void> => {
  const upDir = join(dir, 'up-scripts')
  const rawWsDir = join(dir, 'client-contracts-ws')
  mkdirSync(upDir, { recursive: true })
  mkdirSync(rawWsDir, { recursive: true })
  const wsDir = realpathSync.native(rawWsDir)

  const writeFakeTeca = (name: string, body: string): string => {
    const filePath = join(upDir, name)
    writeFileSync(filePath, `#!/bin/sh\n${body}\n`)
    chmodSync(filePath, 0o755)
    return filePath
  }

  const okBin = writeFakeTeca(
    'teca-ok',
    `printf '%s\\n' '${JSON.stringify({
      session: 'up-ok',
      socketPath: '/tmp/up-ok.sock',
      workspace: wsDir,
      guestWorkspace: wsDir,
      image: 'golden',
      memoryGB: 4,
      cpuCount: 4,
      outcome: 'created',
      idleTimeoutSeconds: 300,
      boundWorktrees: 1,
    })}'`
  )
  const upOk = await defaultRunTecaUp(okBin, wsDir, 300)
  assert.equal(upOk.session, 'up-ok')
  assert.equal(upOk.socketPath, '/tmp/up-ok.sock')

  const missingSockBin = writeFakeTeca('teca-missing-sock', `printf '%s\\n' '{"session":"s"}'`)
  await assert.rejects(defaultRunTecaUp(missingSockBin, wsDir, 300), /missing socketPath/)

  const badJsonBin = writeFakeTeca('teca-bad-json', `printf '%s\\n' 'not-json'`)
  await assert.rejects(
    defaultRunTecaUp(badJsonBin, wsDir, 300),
    /invalid output from teca up --json/
  )

  const structuredErrBin = writeFakeTeca(
    'teca-structured-err',
    `printf '%s\\n' '{"error":{"code":"missing_image","message":"golden image absent","recovery":"run teca build","recoverable":true}}' >&2\nexit 1`
  )
  await assert.rejects(
    defaultRunTecaUp(structuredErrBin, wsDir, 300),
    cause =>
      cause instanceof TecaError &&
      cause.code === 'missing_image' &&
      cause.recoverable &&
      /golden image absent/.test(cause.message) &&
      /run teca build/.test(cause.message)
  )

  const plainErrBin = writeFakeTeca('teca-plain-err', `echo "plain failure" >&2\nexit 2`)
  await assert.rejects(
    defaultRunTecaUp(plainErrBin, wsDir, 300),
    /teca up exited with code 2: plain failure/
  )

  await assert.rejects(
    defaultRunTecaUp(join(upDir, 'does-not-exist'), wsDir, 300),
    /failed to spawn/
  )

  const contractSock = join(dir, 'client-contracts.sock')
  let execCount = 0
  let execMode: 'drop-after-output' | 'drop-before-output' | 'rpc-error' | 'ok' = 'ok'
  let unexposeShouldFail = false
  const receivedDirtyPaths: (readonly string[] | undefined)[] = []
  const sockets = new Set<Socket>()

  const server = createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    const decoder = new TecaFrameDecoder()
    socket.on('data', (chunk: Buffer) => {
      for (const frame of decoder.push(chunk)) {
        if (frame.kind !== 'json') continue
        const msg = frame.value as {
          readonly id?: number
          readonly method?: string
          readonly params?: Record<string, unknown>
        }
        if (msg.method === 'session.ping' && msg.id !== undefined) {
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                version: TECA_PROTOCOL_VERSION,
                pid: process.pid,
                uid: process.getuid?.() ?? 0,
                capabilities: [
                  'bin-stream/1',
                  'dirty-paths-safe/1',
                  'expose-port/1',
                  'discover-ports/1',
                ],
              },
            })
          )
        } else if (msg.method === 'exec' && msg.id !== undefined) {
          execCount += 1
          const dirty = msg.params?.dirtyPaths as readonly string[] | undefined
          receivedDirtyPaths.push(dirty)
          if (execMode === 'drop-after-output') {
            socket.write(encodeBinaryFrame(BINARY_TAG_STDOUT, msg.id, Buffer.from('partial\n')))
            socket.destroy()
            return
          }
          if (execMode === 'drop-before-output') {
            execMode = 'ok'
            socket.destroy()
            return
          }
          if (execMode === 'rpc-error') {
            execMode = 'ok'
            socket.write(
              encodeJsonFrame({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32000, message: 'exec boom' },
              })
            )
            return
          }
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: { exitCode: 0, durationMs: 1, timedOut: false, cancelled: false },
            })
          )
        } else if (msg.method === 'session.listExposedPorts' && msg.id !== undefined) {
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                ports: [
                  { guestPort: 5173, hostPort: 5173, url: 'http://127.0.0.1:5173' },
                  { guestPort: 0, hostPort: 99999 },
                ],
              },
            })
          )
        } else if (msg.method === 'session.unexposePort' && msg.id !== undefined) {
          if (unexposeShouldFail) {
            socket.write(
              encodeJsonFrame({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32001, message: 'not exposed' },
              })
            )
          } else {
            socket.write(encodeJsonFrame({ jsonrpc: '2.0', id: msg.id, result: { removed: true } }))
          }
        }
      }
    })
  })
  await new Promise<void>(resolveListen => {
    server.listen(contractSock, resolveListen)
  })

  const session = makeTecaSession({
    workspace: wsDir,
    resolveBin: () => '/usr/bin/true',
    runUp: async () => ({
      session: 'contracts-session',
      socketPath: contractSock,
      workspace: wsDir,
      guestWorkspace: wsDir,
      image: 'golden',
      memoryGB: 4,
      cpuCount: 4,
      pid: process.pid,
      outcome: 'created',
      idleTimeoutSeconds: 300,
      boundWorktrees: 1,
      protocolVersion: TECA_PROTOCOL_VERSION,
      capabilities: ['bin-stream/1', 'dirty-paths-safe/1', 'expose-port/1', 'discover-ports/1'],
    }),
  })

  try {
    await session.ensureReady()

    const listed = await session.listExposedPorts()
    assert.deepEqual(listed, [{ guestPort: 5173, hostPort: 5173, url: 'http://127.0.0.1:5173' }])
    assert.equal(await session.unexposePort({ hostPort: 5173 }), true)
    unexposeShouldFail = true
    assert.equal(await session.unexposePort({ hostPort: 5173 }), false)
    unexposeShouldFail = false

    execCount = 0
    execMode = 'drop-after-output'
    let capturedOut = ''
    await assert.rejects(
      session.exec(
        { argv: ['/bin/sh', '-c', 'echo partial'], cwd: wsDir },
        {
          onStdout: chunk => {
            capturedOut += chunk.toString('utf8')
          },
        }
      ),
      cause => cause instanceof TecaError && cause.disconnected
    )
    assert.equal(capturedOut, 'partial\n')
    assert.equal(execCount, 1, 'mid-output disconnect must NOT retry side-effecting exec')

    execCount = 0
    execMode = 'drop-before-output'
    const retriedRes = await session.exec({ argv: ['/bin/sh', '-c', 'echo ok'], cwd: wsDir })
    assert.equal(retriedRes.exitCode, 0)
    assert.equal(execCount, 2, 'pre-output disconnect should retry once and succeed')

    receivedDirtyPaths.length = 0
    execMode = 'ok'
    await session.exec({ argv: ['/bin/sh', '-c', 'true'], cwd: wsDir })

    session.recordDirtyPath(wsDir, join(wsDir, 'a.ts'))
    session.recordDirtyPath(wsDir, join(wsDir, 'b.ts'))
    execMode = 'rpc-error'
    await assert.rejects(
      session.exec({ argv: ['/bin/sh', '-c', 'false'], cwd: wsDir }),
      /exec boom/
    )
    execMode = 'ok'
    await session.exec({ argv: ['/bin/sh', '-c', 'true'], cwd: wsDir })
    const restoredDirty = receivedDirtyPaths.at(-1)
    assert.deepEqual([...(restoredDirty ?? [])].toSorted(), ['a.ts', 'b.ts'])

    for (let i = 0; i < 257; i += 1) {
      session.recordDirtyPath(wsDir, join(wsDir, `file-${i}.ts`))
    }
    await session.exec({ argv: ['/bin/sh', '-c', 'true'], cwd: wsDir })
    assert.equal(
      receivedDirtyPaths.at(-1),
      undefined,
      'recording >256 dirty paths must overflow and omit dirtyPaths to force full sync'
    )
  } finally {
    await session.close()
    for (const s of sockets) s.destroy()
    await new Promise<void>(resolveClose => {
      server.close(() => resolveClose())
    })
  }
}

const checkResolveBin = (dir: string): void => {
  const pathDir = join(dir, 'path-bin')
  const managedDir = join(dir, 'managed-bin')
  const fakeDirBin = join(dir, 'dir-as-bin', 'teca')
  mkdirSync(pathDir, { recursive: true })
  mkdirSync(managedDir, { recursive: true })
  mkdirSync(fakeDirBin, { recursive: true })
  const pathBin = join(pathDir, 'teca')
  const managedBin = join(managedDir, 'teca')
  writeFileSync(pathBin, '#!/bin/sh\nexit 0\n')
  chmodSync(pathBin, 0o755)
  writeFileSync(managedBin, '#!/bin/sh\nexit 0\n')
  chmodSync(managedBin, 0o755)

  assert.equal(resolveTecaBin({ TECA_BIN: pathBin, PATH: '' }, managedBin), pathBin)
  assert.equal(resolveTecaBin({ PATH: pathDir }, managedBin), managedBin)
  assert.equal(resolveTecaBin({ PATH: pathDir }, '/nope'), pathBin)
  assert.equal(resolveTecaBin({ PATH: '' }, managedBin), managedBin)
  assert.throws(
    () => resolveTecaBin({ TECA_BIN: 'relative/teca', PATH: pathDir }, managedBin),
    /must be an absolute path/
  )
  assert.throws(
    () => resolveTecaBin({ PATH: '.:relative-dir' }, '/nope'),
    /could not find an executable teca binary/
  )
  assert.throws(
    () => resolveTecaBin({ PATH: join(dir, 'dir-as-bin') }, '/nope'),
    /could not find an executable teca binary/
  )
  assert.throws(
    () => resolveTecaBin({ TECA_BIN: join(dir, 'missing'), PATH: '' }, '/nope'),
    /is not executable/
  )
}

const checkManagedTecaReleaseSync = async (dir: string): Promise<void> => {
  const sha = 'a'.repeat(64)
  assert.equal(parseSha256Sum(`${sha}  ${TECA_RELEASE_ASSET}\n`, TECA_RELEASE_ASSET), sha)
  assert.equal(
    parseSha256Sum(`${sha.toUpperCase()} *${TECA_RELEASE_ASSET}\n`, TECA_RELEASE_ASSET),
    sha
  )
  assert.equal(parseSha256Sum(`${sha}  other.tar.gz\n`, TECA_RELEASE_ASSET), undefined)
  assert.equal(validateArchiveEntries('teca\nsandboxd\n'), false)
  assert.equal(validateArchiveEntries('sandboxd\nteca\n'), false)
  assert.equal(validateArchiveEntries('sandboxd\nteca\nteca-git-shim\n'), true)
  assert.equal(validateArchiveEntries('teca-git-shim\nteca\nsandboxd\n'), true)
  assert.equal(validateArchiveEntries('teca\n'), false)
  assert.equal(validateArchiveEntries('teca\nteca-git-shim\n'), false)
  assert.equal(validateArchiveEntries('../teca\nsandboxd\nteca-git-shim\n'), false)
  assert.equal(validateArchiveEntries('teca\nsandboxd\nteca-git-shim\nextra\n'), false)

  const syncRoot = join(dir, 'managed-sync')
  const fakeCheckout = join(syncRoot, 'checkout')
  const fakeBinDir = join(syncRoot, 'tools')
  const releaseStore = join(syncRoot, 'releases')
  const codesignLog = join(syncRoot, 'codesign.log')
  mkdirSync(fakeCheckout, { recursive: true })
  mkdirSync(fakeBinDir, { recursive: true })
  mkdirSync(releaseStore, { recursive: true })

  const packRelease = (
    tag: string,
    bodyVersion: string,
    options?: { readonly tamperSum?: boolean }
  ): void => {
    const stage = join(releaseStore, `stage-${tag}`)
    const out = join(releaseStore, tag)
    mkdirSync(stage, { recursive: true })
    mkdirSync(out, { recursive: true })
    writeFileSync(join(stage, 'teca'), `#!/bin/sh\necho "teca ${bodyVersion} (teca-rpc/1)"\n`)
    writeFileSync(join(stage, 'sandboxd'), '#!/bin/sh\nexit 0\n')
    writeFileSync(join(stage, 'teca-git-shim'), `#!/bin/sh\necho "teca-git-shim ${bodyVersion}"\n`)
    chmodSync(join(stage, 'teca'), 0o755)
    chmodSync(join(stage, 'sandboxd'), 0o755)
    chmodSync(join(stage, 'teca-git-shim'), 0o755)
    const tarball = join(out, TECA_RELEASE_ASSET)
    execFileSync('tar', ['-czf', tarball, '-C', stage, 'teca', 'sandboxd', 'teca-git-shim'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    })
    const sum =
      options?.tamperSum === true
        ? '0'.repeat(64)
        : createHash('sha256').update(readFileSync(tarball)).digest('hex')
    writeFileSync(join(out, TECA_RELEASE_SUMS), `${sum}  ${TECA_RELEASE_ASSET}\n`)
  }

  packRelease('v0.1.1', '0.1.1')
  packRelease('v0.1.2', '0.1.2')
  packRelease('v0.1.3', '0.1.3', { tamperSum: true })

  const currentTagFile = join(releaseStore, 'latest')
  writeFileSync(currentTagFile, 'v0.1.1\n')

  writeFileSync(
    join(fakeBinDir, 'gh'),
    `#!/bin/sh
set -eu
if [ "$1" = release ] && [ "$2" = view ]; then
  cat "${currentTagFile}"
  exit 0
fi
if [ "$1" = release ] && [ "$2" = download ]; then
  tag="$3"
  dir=
  shift 3
  while [ $# -gt 0 ]; do
    case $1 in --dir) dir="$2"; shift 2 ;; *) shift ;; esac
  done
  cp "${releaseStore}/$tag/${TECA_RELEASE_ASSET}" "$dir/"
  cp "${releaseStore}/$tag/${TECA_RELEASE_SUMS}" "$dir/"
  exit 0
fi
exit 1
`,
    { mode: 0o755 }
  )
  writeFileSync(
    join(fakeBinDir, 'codesign'),
    `#!/bin/sh
echo "$@" >> "${codesignLog}"
if [ "$1" = -d ]; then
  echo '<key>com.apple.security.virtualization</key><true/>'
fi
exit 0
`,
    { mode: 0o755 }
  )

  const previousPath = process.env.PATH
  process.env.PATH = `${fakeBinDir}:${previousPath ?? ''}`
  try {
    const runSync = (env: NodeJS.ProcessEnv = {}) =>
      Effect.runPromiseExit(
        syncManagedTeca({ checkoutDir: fakeCheckout, env }).pipe(Effect.provide(NodeServices.layer))
      )

    const skipped = await runSync({ TECA_BIN: '/usr/local/bin/teca' })
    assert.ok(Exit.isSuccess(skipped))
    assert.equal(skipped.value.status, 'skipped')

    const first = await runSync({})
    assert.ok(Exit.isSuccess(first), String(first))
    assert.equal(first.value.status, 'updated')
    assert.equal(first.value.version, 'v0.1.1')
    assert.equal(
      readFileSync(join(fakeCheckout, '.dev', 'bin', 'teca.version'), 'utf8').trim(),
      'v0.1.1'
    )
    assert.match(readFileSync(join(fakeCheckout, '.dev', 'bin', 'teca'), 'utf8'), /0\.1\.1/)

    const same = await runSync({})
    assert.ok(Exit.isSuccess(same))
    assert.equal(same.value.status, 'up-to-date')
    assert.equal(same.value.version, 'v0.1.1')

    writeFileSync(currentTagFile, 'v0.1.2\n')
    const upgraded = await runSync({})
    assert.ok(Exit.isSuccess(upgraded))
    assert.equal(upgraded.value.status, 'updated')
    assert.equal(upgraded.value.previousVersion, 'v0.1.1')
    assert.equal(upgraded.value.version, 'v0.1.2')
    assert.match(readFileSync(join(fakeCheckout, '.dev', 'bin', 'teca'), 'utf8'), /0\.1\.2/)
    assert.match(
      readFileSync(join(fakeCheckout, '.dev', 'bin', 'teca-git-shim'), 'utf8'),
      /teca-git-shim 0\.1\.2/
    )
    assert.match(readFileSync(codesignLog, 'utf8'), /--verify --strict .*\/teca-git-shim/)

    writeFileSync(currentTagFile, 'v0.1.3\n')
    const tampered = await runSync({})
    assert.ok(Exit.isFailure(tampered))
    assert.match(String(tampered.cause), /SHA256 mismatch/)
    assert.equal(
      readFileSync(join(fakeCheckout, '.dev', 'bin', 'teca.version'), 'utf8').trim(),
      'v0.1.2',
      'failed checksum verification preserves existing installed teca binary'
    )
  } finally {
    process.env.PATH = previousPath
  }
}

const checkHints = (): void => {
  assert.match(
    tecaFailureHint("fatal: Unable to create '/repo/.git/index.lock': Read-only file system") ?? '',
    /read-only/i
  )
  assert.match(tecaFailureHint('curl: (6) Could not resolve host: example.com') ?? '', /host: true/)
  assert.match(tecaFailureHint('HTTP/1.1 503 Service Unavailable') ?? '', /host: true/)
  assert.equal(
    tecaFailureHint('curl: (56) CONNECT tunnel failed, response 503'),
    OFFLINE_EGRESS_HINT
  )
  assert.match(tecaFailureHint('curl: (7) Failed to connect') ?? '', /host: true/)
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
  assert.doesNotMatch(TECA_SANDBOX_GUIDANCE, /teca-sim/)
  assert.match(TECA_SANDBOX_GUIDANCE, /host: true/)
  assert.match(TECA_IOS_SIMULATOR_GUIDANCE, /teca-sim run -- <cmd>/)
  assert.match(TECA_IOS_SIMULATOR_GUIDANCE, /TECA_SIM_UDID/)
  assert.match(TECA_IOS_SIMULATOR_GUIDANCE, /teca-sim build -- <xcodebuild args>/)
  assert.match(TECA_SANDBOX_GUIDANCE, /read_url/)
  assert.match(TECA_SANDBOX_GUIDANCE, /artifacts/)

  assert.match(OFFLINE_EGRESS_HINT, /read_url/)
  const leadGit = classifyTecaFailure(
    "fatal: Unable to create '/repo/.git/index.lock': Read-only file system",
    'git commit -m "fix"'
  )
  assert.equal(leadGit?.kind, 'git-ro')
  assert.equal(leadGit?.label, '.git ro')
  assert.equal(leadGit?.summary, 'run on host:')
  assert.equal(leadGit?.suggestedCommand, '!git commit -m "fix"')
  assert.doesNotMatch(leadGit?.modelText ?? '', /!git add/)
  assert.match(leadGit?.modelText ?? '', /host: true/)
  const leadGitAlreadyBang = classifyTecaFailure(
    "fatal: Unable to create '/repo/.git/index.lock': Read-only file system",
    '!git push'
  )
  assert.equal(leadGitAlreadyBang?.suggestedCommand, '!git push')
  const leadGitMultiline = classifyTecaFailure(
    "fatal: Unable to create '/repo/.git/index.lock': Read-only file system",
    'git add .\ngit commit -m "fix"'
  )
  assert.equal(leadGitMultiline?.suggestedCommand, undefined)
  const childGit = classifyTecaFailure(
    "fatal: Unable to create '/repo/.git/index.lock': Read-only file system",
    'git commit -m "fix"',
    { role: 'child' }
  )
  assert.equal(childGit?.kind, 'git-ro')
  assert.equal(childGit?.suggestedCommand, undefined)
  assert.match(childGit?.modelText ?? '', /parent conversation/i)
  assert.doesNotMatch(childGit?.modelText ?? '', /ask the user/i)

  const offlineCmd = classifyTecaFailure(
    'curl: (6) Could not resolve host: example.com',
    'curl https://example.com'
  )
  assert.equal(offlineCmd?.kind, 'offline')
  assert.equal(offlineCmd?.label, 'offline')
  assert.equal(offlineCmd?.suggestedCommand, '!curl https://example.com')

  const childOffline = classifyTecaFailure(
    'curl: (6) Could not resolve host: example.com',
    undefined,
    {
      role: 'child',
    }
  )
  assert.equal(childOffline?.kind, 'offline')
  assert.equal(childOffline?.suggestedCommand, undefined)
  assert.match(childOffline?.modelText ?? '', /read_url/)
  assert.match(childOffline?.modelText ?? '', /parent conversation/i)
  assert.doesNotMatch(childOffline?.modelText ?? '', /ask the user/i)

  const simCmd = classifyTecaFailure('No devices are booted', 'xcodebuild test')
  assert.equal(simCmd?.kind, 'simulator')
  assert.equal(simCmd?.label, 'sim busy')
  assert.equal(simCmd?.suggestedCommand, 'teca-sim run -- xcodebuild test')
  const simAlreadyWrapped = classifyTecaFailure(
    'No devices are booted',
    'teca-sim run -- xcodebuild test'
  )
  assert.equal(simAlreadyWrapped?.suggestedCommand, 'teca-sim run -- xcodebuild test')

  const missingTool = classifyTecaFailure('/bin/bash: line 1: xcodebuild: command not found')
  assert.equal(missingTool?.kind, 'toolchain')
  assert.equal(missingTool?.label, 'no xcodebuild')
  assert.equal(missingTool?.suggestedCommand, undefined)
  assert.match(missingTool?.modelText ?? '', /\.teca\.toml/)
  assert.match(missingTool?.modelText ?? '', /teca init/)
  assert.match(missingTool?.modelText ?? '', /teca save/)

  const sharedGitRo = classifyTecaFailure(
    "fatal: Unable to open '/Volumes/My Shared Files/git/objects/ab/cd': Read-only file system",
    'git commit -m "fix"'
  )
  assert.equal(sharedGitRo?.kind, 'git-ro')
  assert.equal(sharedGitRo?.label, '.git ro')
  assert.equal(sharedGitRo?.suggestedCommand, '!git commit -m "fix"')

  const gitCmdRo = classifyTecaFailure('error: Read-only file system', 'git tag v1.0.0')
  assert.equal(gitCmdRo?.kind, 'git-ro')
  assert.equal(gitCmdRo?.suggestedCommand, '!git tag v1.0.0')

  const gitProxySamples: readonly { readonly stderr: string; readonly command: string }[] = [
    {
      stderr: 'teca: git push cannot run inside the VM sandbox (requires host execution).',
      command: 'git push origin main',
    },
    {
      stderr: "teca: git flag '-i' is not allowed in the sandbox",
      command: 'git rebase -i HEAD~2',
    },
    {
      stderr: "teca: git remote 'add' is not allowed in the sandbox",
      command: 'git remote add upstream https://example.com/repo.git',
    },
    {
      stderr: 'teca: global git flag(s) -c cannot be used in the sandbox',
      command: 'git -c core.pager=cat status',
    },
    {
      stderr: 'teca: custom git merge driver is not allowed in the sandbox; run on host.',
      command: 'git merge feature',
    },
    {
      stderr: 'teca: git writes are disabled in quarantine (--no-sync) or outside an active exec.',
      command: 'git commit -m "wip"',
    },
    {
      stderr: 'teca: inline git URLs are not allowed in the sandbox',
      command: 'git fetch https://github.com/org/repo.git main',
    },
    {
      stderr: "teca: remote 'upstream' is not configured",
      command: 'git pull upstream main',
    },
    {
      stderr: 'teca: git fetch denied by governance policy',
      command: 'git fetch origin',
    },
  ]
  for (const sample of gitProxySamples) {
    const leadHint = classifyTecaFailure(sample.stderr, sample.command)
    assert.equal(leadHint?.kind, 'git-ro', sample.stderr)
    assert.equal(leadHint?.label, 'git host', sample.stderr)
    assert.equal(leadHint?.summary, 'run on host:', sample.stderr)
    assert.equal(leadHint?.suggestedCommand, `!${sample.command}`, sample.stderr)
    assert.equal(leadHint?.modelText, GIT_HOST_ONLY_HINT, sample.stderr)

    const childHint = classifyTecaFailure(sample.stderr, sample.command, { role: 'child' })
    assert.equal(childHint?.kind, 'git-ro', sample.stderr)
    assert.equal(childHint?.label, 'git host', sample.stderr)
    assert.equal(childHint?.summary, 'report to parent for host run', sample.stderr)
    assert.equal(childHint?.suggestedCommand, undefined, sample.stderr)
    assert.match(childHint?.modelText ?? '', /parent conversation/i, sample.stderr)
    assert.doesNotMatch(childHint?.modelText ?? '', /host: true/, sample.stderr)
  }
  const compoundGitProxyHint = classifyTecaFailure(
    'teca: git push cannot run inside the VM sandbox (requires host execution).',
    "git add . && git commit -m 'x' && git push",
    { role: 'lead' }
  )
  assert.equal(compoundGitProxyHint?.kind, 'git-ro')
  assert.equal(compoundGitProxyHint?.label, 'git host')
  assert.equal(compoundGitProxyHint?.summary, 'run on host')
  assert.equal(compoundGitProxyHint?.suggestedCommand, undefined)

  const leadNoClt = classifyTecaFailure(
    'xcode-select: note: No developer tools were found, requesting install.',
    'swift --version'
  )
  assert.equal(leadNoClt?.kind, 'toolchain')
  assert.equal(leadNoClt?.label, 'no clt')
  assert.equal(leadNoClt?.summary, 'Xcode CLT missing in base VM (profile = "default" or host):')
  assert.equal(leadNoClt?.suggestedCommand, '!swift --version')
  assert.equal(
    leadNoClt?.modelText,
    '[sandbox hint] Xcode Command Line Tools are not installed in this VM image (base). Ask the user to run it on the host with !<cmd>, switch to profile = "default" in .teca.toml, or restart dev with --yolo.'
  )

  const multiNoClt = classifyTecaFailure(
    'xcode-select: note: No developer tools were found, requesting install.',
    'swift build\nswift test'
  )
  assert.equal(multiNoClt?.suggestedCommand, undefined)
  assert.equal(multiNoClt?.summary, 'Xcode CLT missing in base VM (profile = "default" or host)')

  const childNoClt = classifyTecaFailure(
    'xcode-select: note: No developer tools were found, requesting install.',
    'swift --version',
    { role: 'child' }
  )
  assert.equal(childNoClt?.kind, 'toolchain')
  assert.equal(childNoClt?.label, 'no clt')
  assert.equal(childNoClt?.summary, 'Xcode CLT missing in VM; report to parent')
  assert.equal(childNoClt?.suggestedCommand, undefined)
  assert.equal(
    childNoClt?.modelText,
    '[sandbox hint] Xcode Command Line Tools are not installed in this VM image (base). Stop and report this back to the parent conversation so the user can switch to profile = "default" in .teca.toml or run it on the host.'
  )
}

const checkAppleProjectMarkersAndGuidance = (dir: string): void => {
  const plainDir = join(dir, 'plain-node')
  mkdirSync(plainDir)
  writeFileSync(join(plainDir, 'package.json'), '{}\n')
  assert.equal(hasAppleProjectMarkers(plainDir), false)
  const plainGuidance = tecaSandboxGuidanceFor(plainDir)
  assert.equal(plainGuidance, TECA_SANDBOX_GUIDANCE)
  assert.doesNotMatch(plainGuidance, /teca-sim/)

  const swiftPkgDir = join(dir, 'swift-pkg')
  mkdirSync(swiftPkgDir)
  writeFileSync(join(swiftPkgDir, 'Package.swift'), '// swift-tools-version: 5.9\n')
  assert.equal(hasAppleProjectMarkers(swiftPkgDir), true)
  assert.equal(
    tecaSandboxGuidanceFor(swiftPkgDir),
    `${TECA_SANDBOX_GUIDANCE} ${TECA_IOS_SIMULATOR_GUIDANCE}`
  )

  const xcodeProjDir = join(dir, 'xcode-proj')
  mkdirSync(join(xcodeProjDir, 'App.xcodeproj'), { recursive: true })
  assert.equal(hasAppleProjectMarkers(xcodeProjDir), true)
  assert.match(tecaSandboxGuidanceFor(xcodeProjDir), /teca-sim run -- <cmd>/)

  const xcodeWsDir = join(dir, 'xcode-ws')
  mkdirSync(join(xcodeWsDir, 'App.xcworkspace'), { recursive: true })
  assert.equal(hasAppleProjectMarkers(xcodeWsDir), true)
  assert.match(tecaSandboxGuidanceFor(xcodeWsDir), /teca-sim build -- <xcodebuild args>/)

  assert.equal(hasAppleProjectMarkers(join(dir, 'does-not-exist')), false)
}

const checkDoctorJsonParsing = (): void => {
  const okReport = parseTecaDoctorJson(
    JSON.stringify({
      checks: [
        { name: 'virtualization', status: 'ok', summary: 'supported' },
        { name: 'images', status: 'ok', summary: '2 golden images ready' },
      ],
      passed: true,
    })
  )
  assert.equal(okReport?.passed, true)
  assert.equal(okReport?.checks.length, 2)
  assert.equal(okReport?.checks[1]?.summary, '2 golden images ready')

  const warnFailReport = parseTecaDoctorJson(
    JSON.stringify({
      checks: [
        { name: 'images', status: 'warn', summary: '1 stale image', hint: 'run teca gc' },
        { name: 'disk', status: 'fail', summary: 'low space' },
      ],
      passed: false,
    })
  )
  assert.equal(warnFailReport?.passed, false)
  assert.equal(warnFailReport?.checks[0]?.hint, 'run teca gc')
  assert.equal(warnFailReport?.checks[1]?.status, 'fail')

  assert.equal(parseTecaDoctorJson(''), undefined)
  assert.equal(parseTecaDoctorJson('not json'), undefined)
  assert.equal(parseTecaDoctorJson(JSON.stringify({ checks: [], passed: 'yes' })), undefined)
  assert.equal(
    parseTecaDoctorJson(
      JSON.stringify({
        checks: [{ name: 'x', status: 'unknown', summary: 'bad' }],
        passed: true,
      })
    ),
    undefined
  )
}

const checkBashToolSandboxHint = async (): Promise<void> => {
  const hint = classifyTecaFailure(
    "fatal: Unable to create '/repo/.git/index.lock': Read-only file system",
    'git commit -m "fix"'
  )
  assert.ok(hint !== undefined)
  const rawOutput = `fatal: Unable to create '/repo/.git/index.lock': Read-only file system\n\n${hint.modelText}\n\nCommand exited with code 128`
  const seenInnerLastComponents: unknown[] = []
  const baseComponent = {
    render: (width: number) => [`base(${width})`],
    invalidate: () => undefined,
  }
  const fakeApi = {
    createBashToolDefinition: () => ({
      name: 'bash',
      label: 'bash',
      description: 'bash',
      parameters: {},
      execute: async () => ({
        content: [{ type: 'text' as const, text: rawOutput }],
        details: { existing: 'kept' },
        isError: true,
      }),
      renderResult: (
        result: { content: readonly { type: string; text?: string }[] },
        _options: unknown,
        _theme: unknown,
        context: { lastComponent?: unknown }
      ) => {
        seenInnerLastComponents.push(context.lastComponent)
        const text = result.content
          .flatMap(item => (item.type === 'text' && item.text !== undefined ? [item.text] : []))
          .join('\n')
        return {
          render: () => text.split('\n'),
          invalidate: () => {
            baseComponent.invalidate()
          },
        }
      },
    }),
  }

  const emittedHints: BashSandboxHint[] = []
  const tool = createDevBashToolDefinition(fakeApi as never, '/repo', {
    classifyHint: (output, command) => classifyTecaFailure(output, command, { role: 'lead' }),
    onHint: emitted => {
      emittedHints.push(emitted)
    },
  })
  const result = await tool.execute(
    'call-1',
    { command: 'git commit -m "fix"' },
    undefined,
    undefined,
    {} as never
  )
  const modelContent = result.content
    .flatMap(item => (item.type === 'text' ? [item.text] : []))
    .join('\n')
  assert.ok(modelContent.includes('[sandbox hint]'))
  assert.deepEqual(result.details, { existing: 'kept', sandboxHint: hint })
  assert.deepEqual(emittedHints, [hint])

  await tool.execute(
    'call-2',
    { command: 'git push origin main' },
    undefined,
    undefined,
    {} as never
  )
  assert.equal(emittedHints.length, 2)
  assert.equal(emittedHints[1]?.suggestedCommand, '!git push origin main')

  const theme = {
    fg: (_color: string, value: string) => value,
  }
  assert.ok(tool.renderResult !== undefined)
  const component = tool.renderResult(
    result as never,
    { expanded: false, isPartial: false } as never,
    theme as never,
    {} as never
  )
  const rendered = component.render(80).join('\n')
  assert.equal(rendered.includes('[sandbox hint]'), false)
  assert.equal(rendered.includes('[teca: .git ro]'), false)
  assert.ok(rendered.includes('Command exited with code 128'))

  const { root: piRoot } = await Effect.runPromise(resolvePiPackage)
  const pickerModules = await loadPiPickerModules(piRoot)
  pickerModules.theme.initTheme()
  const { Text } = await importPiModule<{
    readonly Text: new (
      text: string,
      padX: number,
      padY: number
    ) => { render(width: number): string[]; invalidate(): void }
  }>(join(piRoot, '..', 'pi-tui', 'dist', 'index.js'))
  const entryRenderer = createTecaHintEntryRenderer({ Text } as never)
  const entryComp = entryRenderer(
    {
      type: 'custom',
      customType: TECA_HINT_ENTRY,
      data: hint,
      id: 'e1',
      parentId: null,
      timestamp: new Date().toISOString(),
    },
    { expanded: false, keyText: k => k, keyHint: k => k },
    theme as never
  )
  assert.ok(entryComp !== undefined)
  const wideEntry = entryComp.render(80).join('\n')
  assert.ok(wideEntry.includes('[teca: .git ro]  run on host:'))
  assert.ok(wideEntry.includes('  !git commit -m "fix"'))
  const narrowEntry = entryComp.render(22)
  assert.ok(narrowEntry.length > 2)
  assert.equal(narrowEntry.join('\n').includes('…'), false)
  assert.ok(narrowEntry.join('\n').includes('[teca: .git ro]'))
  assert.ok(narrowEntry.join('\n').includes('commit'))

  const multilineHint = classifyTecaFailure(
    "fatal: Unable to create '/repo/.git/index.lock': Read-only file system",
    'git add .\ngit commit -m "fix"',
    { role: 'lead' }
  )
  assert.equal(multilineHint?.suggestedCommand, undefined)
  assert.equal(multilineHint?.summary.endsWith(':'), false)

  const okApi = {
    createBashToolDefinition: () => ({
      name: 'bash',
      label: 'bash',
      description: 'bash',
      parameters: {} as never,
      execute: async () => ({
        content: [
          {
            type: 'text' as const,
            text: 'src/teca-shell.ts: [sandbox hint] .git is read-only\nCould not resolve host',
          },
        ],
        details: { existing: 'ok' },
      }),
    }),
  }
  const okHints: BashSandboxHint[] = []
  const okTool = createDevBashToolDefinition(okApi as never, '/repo', {
    classifyHint: (output, command) => classifyTecaFailure(output, command, { role: 'lead' }),
    onHint: emitted => {
      okHints.push(emitted)
    },
  })
  const okResult = await okTool.execute(
    'call-ok',
    { command: 'grep "[sandbox hint]" src/teca-shell.ts' },
    undefined,
    undefined,
    {} as never
  )
  assert.deepEqual(okResult.details, { existing: 'ok' })
  assert.deepEqual(okHints, [])
}

const checkStructuredErrors = (): void => {
  const unsafe = parseTecaUpErrorJson(
    '',
    JSON.stringify({
      error: {
        code: 'unsafe_workspace_root',
        message: 'Refusing to mount /Users/test',
        recovery: 'Pick a project directory.',
      },
    })
  )
  assert.equal(unsafe?.code, 'unsafe_workspace_root')
  assert.equal(unsafe?.recoverable, false)
  assert.equal(unsafe?.recovery, 'Pick a project directory.')

  const missingImg = parseTecaUpErrorJson(
    JSON.stringify({
      error: {
        code: 'missing_image',
        message: 'Golden image not found',
      },
    }),
    ''
  )
  assert.equal(missingImg?.code, 'missing_image')
  assert.equal(missingImg?.recoverable, false)

  const busy = parseTecaUpErrorJson(
    '',
    'warning line\n{"error":{"code":"vm_cap_busy","message":"2 VMs already running"}}'
  )
  assert.equal(busy?.code, 'vm_cap_busy')
  assert.equal(busy?.recoverable, false)

  assert.equal(parseTecaUpErrorJson('plain stdout', 'plain stderr'), undefined)

  const buildRunning = parseTecaUpErrorJson(
    '',
    JSON.stringify({
      error: {
        code: 'build_running',
        message: 'A build is already running.',
        recovery: 'Wait for it to finish.',
      },
    })
  )
  assert.equal(buildRunning?.code, 'build_running')
  const buildErr = formatTecaFailure('A build is already running.', 'Wait for it to finish.', {
    code: 'build_running',
  })
  assert.equal(buildErr.message.includes('..'), false)
  assert.equal(buildErr.message.includes('--yolo'), false)
  const dedupErr = formatTecaFailure('Image missing. Run teca setup.', 'Run teca setup.', {
    code: 'missing_image',
  })
  assert.equal(dedupErr.message.match(/Run teca setup/g)?.length, 1)
  assert.equal(dedupErr.message.includes('..'), false)
}

const checkBroadNonGitRoots = (): void => {
  const home = homedir()
  assert.equal(isBroadNonGitRoot('/'), true)
  assert.equal(isBroadNonGitRoot(home), true)
  assert.equal(isBroadNonGitRoot('/System/Volumes/Data/Users'), true)
  assert.equal(isBroadNonGitRoot('/system/volumes/data/Users'), true)
  assert.equal(isBroadNonGitRoot(`/system/volumes/data${home}/.ssh`), true)
  assert.equal(isBroadNonGitRoot('/etc'), true)
  assert.equal(isBroadNonGitRoot('/private/etc'), true)
  assert.equal(isBroadNonGitRoot('/opt'), true)
  assert.equal(isBroadNonGitRoot(join(home, 'Library')), true)
  assert.equal(isBroadNonGitRoot(join(home, 'Library', 'Keychains')), true)
  assert.equal(isBroadNonGitRoot(join(home, '.ssh')), true)
  assert.equal(isBroadNonGitRoot(join(home, '.ssh', 'sockets')), true)
  assert.equal(isBroadNonGitRoot(join(home, '.teca')), true)
  assert.equal(isBroadNonGitRoot(join(home, '.teca', 'sessions')), true)
  assert.equal(isBroadNonGitRoot(join(home, '.config')), true)
  assert.equal(isBroadNonGitRoot('/tmp/some-project'), false)
  assert.equal(isBroadNonGitRoot('/private/tmp/some-project'), false)
  assert.equal(isBroadNonGitRoot(join(home, 'Desktop', 'proj')), false)

  const prevTecaHome = process.env.TECA_HOME
  try {
    process.env.TECA_HOME = '/tmp/custom-teca-home'
    assert.equal(isBroadNonGitRoot('/tmp/custom-teca-home'), true)
    assert.equal(isBroadNonGitRoot('/tmp/custom-teca-home/vms'), true)
    assert.equal(isBroadNonGitRoot('/tmp'), true)
  } finally {
    if (prevTecaHome === undefined) delete process.env.TECA_HOME
    else process.env.TECA_HOME = prevTecaHome
  }

  assert.equal(TECA_SANDBOX_GUIDANCE.includes('.teca.toml'), false)
  assert.equal(OFFLINE_EGRESS_HINT.includes('.teca.toml'), false)
  assert.match(BROAD_ROOT_NON_GIT_GUIDANCE, /bash and work processes are disabled/)
  const hugeSingleLine = 'x'.repeat(80_000)
  const sandboxReadHint = formatNumberedReadOutput(
    hugeSingleLine,
    '/tmp/big.json',
    1,
    undefined,
    true
  )
  assert.equal(sandboxReadHint.includes('Use bash:'), false)
  assert.match(sandboxReadHint, /host temp files are not visible inside sandboxed bash/)
}

const checkCodemodeHint = (): void => {
  const path = '/tmp/codemode-out.txt'
  const longHead = 'a'.repeat(200)
  const longTail = 'b'.repeat(200)
  const text = `Warning: truncated output (original token count: 150)\nTotal output lines: 1\n\n${longHead}…50 tokens truncated…${longTail}\n\n[Full output: ${path} (read with offset/limit)]`
  const hostHint = withRecoveryHint(text, path)
  const sandboxHint = withRecoveryHint(text, path, { sandboxed: true })
  assert.match(hostHint, /read that file with offset 1 and limit 1/)
  assert.match(sandboxHint, /read that file with offset 1 and limit 1/)

  const hugeHalf = 'x'.repeat(20_000)
  const hugeText = `Warning: truncated output (original token count: 20000)\nTotal output lines: 1\n\n${hugeHalf}…10000 tokens truncated…${hugeHalf}\n\n[Full output: ${path} (read with offset/limit)]`
  assert.match(withRecoveryHint(hugeText, path), /if you have bash/)
  const hugeSandbox = withRecoveryHint(hugeText, path, { sandboxed: true })
  assert.doesNotMatch(hugeSandbox, /if you have bash/)
  assert.match(hugeSandbox, /rerun with filtering or multi-line formatting/)
}

const checkCliArgs = async (): Promise<void> => {
  const prev = process.env.DEV_YOLO
  try {
    delete process.env.DEV_YOLO
    const def = await Effect.runPromise(parseArgs([]))
    assert.equal(def.noSandbox, false)
    const flag = await Effect.runPromise(parseArgs(['--yolo']))
    assert.equal(flag.noSandbox, true)
    process.env.DEV_YOLO = '1'
    const env = await Effect.runPromise(parseArgs([]))
    assert.equal(env.noSandbox, true)
  } finally {
    if (prev === undefined) delete process.env.DEV_YOLO
    else process.env.DEV_YOLO = prev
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
  options: {
    readonly binary: boolean
    readonly capabilities?: readonly string[]
    readonly inspectAlive?: boolean
  }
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
                capabilities: options.capabilities ?? (options.binary ? ['bin-stream/1'] : []),
              },
            })
          )
        } else if (msg.method === 'exec.inspect' && msg.id !== undefined) {
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                alive: options.inspectAlive ?? true,
                processes: [
                  {
                    pid: 456,
                    parent: 1,
                    group: 456,
                    birth: '100',
                    name: 'sleep',
                    cpuNs: 1000,
                    readBytes: 0,
                    writeBytes: 0,
                    networkSockets: 0,
                  },
                ],
                outputFiles: [],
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
    const fakeGrant = { cwd: '/primary', checkout: '/primary' } as unknown as WorkspaceGrant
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
    assert.equal(facts[1]?.kind === 'started' ? facts[1].tracking : undefined, 'rpc')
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
  const capSockPath = join(dir, 'teca-caps.sock')
  const capServer = await startMockTecaServer(capSockPath, {
    binary: true,
    capabilities: ['bin-stream/1', 'exec-inspect/1', 'dirty-paths-safe/1'],
  })
  const capSession = makeTecaSession({
    workspace: '/primary',
    resolveBin: () => '/usr/bin/true',
    runUp: async () => ({ ...upInfo, socketPath: capSockPath }),
  })
  try {
    await capSession.exec({ argv: ['/bin/bash', '-c', 'echo 1'], cwd: '/primary' })
    assert.equal(capServer.execParams[0]?.dirtyPaths, undefined)
    capSession.recordDirtyPath('/primary', '/primary/src/a.ts')
    capSession.recordDirtyPath('/primary', '/outside/ignored.ts')
    let seenReqId: number | undefined
    await capSession.exec(
      { argv: ['/bin/bash', '-c', 'echo 2'], cwd: '/primary' },
      {
        onRequestId: id => {
          seenReqId = id
        },
      }
    )
    assert.equal(typeof seenReqId, 'number')
    assert.deepEqual(capServer.execParams[1]?.dirtyPaths, ['src/a.ts'])
    await capSession.exec({ argv: ['/bin/bash', '-c', 'echo 3'], cwd: '/primary' })
    assert.deepEqual(capServer.execParams[2]?.dirtyPaths, [])
    capSession.recordDirtyPath('/primary', '/primary/src/sub.ts')
    await capSession.exec({ argv: ['/bin/bash', '-c', 'echo 3b'], cwd: '/primary/src' })
    assert.deepEqual(capServer.execParams[3]?.dirtyPaths, ['src/sub.ts'])
    capSession.recordDirtyPath('/primary', '/primary/src/b.ts')
    capSession.invalidateDirtyPaths()
    await capSession.exec({ argv: ['/bin/bash', '-c', 'echo 4'], cwd: '/primary' })
    assert.equal(capServer.execParams[4]?.dirtyPaths, undefined)
    const inspected = await capSession.inspectExec(seenReqId ?? 1)
    assert.equal(inspected?.alive, true)
    assert.equal(inspected?.processes[0]?.name, 'sleep')
    await capSession.close()
  } finally {
    await capServer.close()
  }

  const noCapSockPath = join(dir, 'teca-nocaps.sock')
  const noCapServer = await startMockTecaServer(noCapSockPath, {
    binary: false,
    capabilities: [],
  })
  const noCapSession = makeTecaSession({
    workspace: '/primary',
    resolveBin: () => '/usr/bin/true',
    runUp: async () => ({ ...upInfo, socketPath: noCapSockPath }),
  })
  try {
    await noCapSession.exec({ argv: ['/bin/bash', '-c', 'echo 1'], cwd: '/primary' })
    noCapSession.recordDirtyPath('/primary', '/primary/src/a.ts')
    await noCapSession.exec({ argv: ['/bin/bash', '-c', 'echo 2'], cwd: '/primary' })
    assert.equal(noCapServer.execParams[1]?.dirtyPaths, undefined)
    assert.equal(await noCapSession.inspectExec(1), undefined)
    assert.equal(noCapServer.seenMethods.includes('exec.inspect'), false)
    await noCapSession.close()
  } finally {
    await noCapServer.close()
  }

  const realWs = join(dir, 'real-ws')
  const symWs = join(dir, 'sym-ws')
  mkdirSync(join(realWs, 'src'), { recursive: true })
  writeFileSync(join(realWs, 'src', 'alias.ts'), 'export const x = 1\n')
  symlinkSync(realWs, symWs)
  const canonWs = realpathSync.native(realWs)
  const symSockPath = join(dir, 'teca-sym-dirty.sock')
  const symServer = await startMockTecaServer(symSockPath, {
    binary: true,
    capabilities: ['bin-stream/1', 'dirty-paths-safe/1'],
  })
  const symSession = makeTecaSession({
    workspace: symWs,
    resolveBin: () => '/usr/bin/true',
    runUp: async () => ({
      ...upInfo,
      socketPath: symSockPath,
      workspace: canonWs,
      guestWorkspace: canonWs,
    }),
  })
  try {
    assert.equal(symSession.primaryWorkspace, canonWs)
    await symSession.exec({ argv: ['/bin/bash', '-c', 'echo 1'], cwd: symWs })
    symSession.recordDirtyPath(symWs, join(symWs, 'src', 'alias.ts'))
    await symSession.exec({ argv: ['/bin/bash', '-c', 'echo 2'], cwd: canonWs })
    assert.deepEqual(symServer.execParams[1]?.dirtyPaths, ['src/alias.ts'])
    symSession.recordDirtyPath(canonWs, join(symWs, 'src', 'alias.ts'))
    symSession.invalidateDirtyPaths(symWs)
    await symSession.exec({ argv: ['/bin/bash', '-c', 'echo 3'], cwd: symWs })
    assert.equal(symServer.execParams[2]?.dirtyPaths, undefined)
    await symSession.close()
  } finally {
    await symServer.close()
  }

  let retryAttempts = 0
  const retrySockPath = join(dir, 'teca-retry.sock')
  const retryServer = await startMockTecaServer(retrySockPath, { binary: true })
  try {
    const retrySession = makeTecaSession({
      workspace: '/primary',
      resolveBin: () => '/usr/bin/true',
      runUp: async () => {
        retryAttempts += 1
        if (retryAttempts === 1) {
          throw new TecaError('stale socket', { disconnected: true, code: 'disconnected' })
        }
        return { ...upInfo, socketPath: retrySockPath }
      },
    })
    const ready = await retrySession.ensureReady()
    assert.equal(ready.socketPath, retrySockPath)
    assert.equal(retryAttempts, 2)
    await retrySession.close()
  } finally {
    await retryServer.close()
  }

  let resolvePrewarm!: (err: TecaError) => void
  const prewarmFailed = new Promise<TecaError>(res => {
    resolvePrewarm = res
  })
  const failingPrewarmSession = makeTecaSession({
    workspace: '/primary',
    resolveBin: () => '/usr/bin/true',
    runUp: async () => {
      throw new TecaError('Golden image missing', {
        code: 'missing_image',
        recoverable: false,
      })
    },
    onPrewarmFailure: err => {
      resolvePrewarm(err)
    },
  })
  failingPrewarmSession.startPrewarm()
  const prewarmNotified = await prewarmFailed
  assert.equal(prewarmNotified.code, 'missing_image')
  await failingPrewarmSession.close()
}

const checkProtocolAndSecurity = async (dir: string): Promise<void> => {
  const baseUpInfo: TecaUpResult = {
    session: 'test',
    socketPath: '',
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

  const skipPingSock = join(dir, 'teca-skip-ping.sock')
  const skipPingServer = await startMockTecaServer(skipPingSock, { binary: true })
  try {
    const caps = ['bin-stream/1', 'exec-inspect/1', 'dirty-paths-safe/1', 'git-proxy/1'] as const
    const session = makeTecaSession({
      workspace: '/primary',
      resolveBin: () => '/usr/bin/true',
      runUp: async () => ({
        ...baseUpInfo,
        socketPath: skipPingSock,
        protocolVersion: TECA_PROTOCOL_VERSION,
        capabilities: caps,
      }),
    })
    await session.ensureReady()
    assert.equal(
      skipPingServer.seenMethods.filter(m => m === 'ping').length,
      0,
      'ping RPC must be skipped when up --json provides capabilities'
    )
    assert.deepEqual(session.capabilities(), caps)
    await session.exec({ argv: ['/bin/bash', '-c', 'echo ok'], cwd: '/primary' })
    assert.equal(skipPingServer.execParams[0]?.binaryOutput, true)
    await session.close()
  } finally {
    await skipPingServer.close()
  }

  const mismatchSession = makeTecaSession({
    workspace: '/primary',
    resolveBin: () => '/usr/bin/true',
    runUp: async () => ({
      ...baseUpInfo,
      socketPath: join(dir, 'never-opened.sock'),
      protocolVersion: 'teca-rpc/2',
      capabilities: ['bin-stream/1'],
    }),
  })
  await assert.rejects(() => mismatchSession.ensureReady(), /teca-rpc\/2/)
  await mismatchSession.close()

  const fallbackSock = join(dir, 'teca-fallback-ping.sock')
  const fallbackServer = await startMockTecaServer(fallbackSock, {
    binary: true,
    capabilities: ['bin-stream/1'],
  })
  try {
    const session = makeTecaSession({
      workspace: '/primary',
      resolveBin: () => '/usr/bin/true',
      runUp: async () => ({
        ...baseUpInfo,
        socketPath: fallbackSock,
      }),
    })
    await session.ensureReady()
    assert.equal(
      fallbackServer.seenMethods.filter(m => m === 'ping').length,
      1,
      'ping RPC must run as fallback when up --json omits capabilities'
    )
    assert.deepEqual(session.capabilities(), ['bin-stream/1'])
    await session.close()
  } finally {
    await fallbackServer.close()
  }

  const spoofSock = join(dir, 'teca-spoof.sock')
  const spoofServer = createServer(socket => {
    const decoder = new TecaFrameDecoder()
    socket.on('data', (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      for (const frame of decoder.push(bytes)) {
        if (frame.kind !== 'json') continue
        const msg = frame.value as { readonly id?: number; readonly method?: string }
        if (msg.method === 'exec' && typeof msg.id === 'number') {
          const reqId = msg.id
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: reqId,
              method: 'evil.spoof',
              params: {},
              result: { exitCode: 99, durationMs: 0, timedOut: false, cancelled: false },
            })
          )
          setTimeout(() => {
            socket.write(
              encodeJsonFrame({
                jsonrpc: '2.0',
                id: reqId,
                result: { exitCode: 0, durationMs: 5, timedOut: false, cancelled: false },
              })
            )
          }, 10)
        }
      }
    })
  })
  await new Promise<void>(resolveListen => {
    spoofServer.listen(spoofSock, resolveListen)
  })
  try {
    const session = makeTecaSession({
      workspace: '/primary',
      resolveBin: () => '/usr/bin/true',
      runUp: async () => ({
        ...baseUpInfo,
        socketPath: spoofSock,
        protocolVersion: TECA_PROTOCOL_VERSION,
        capabilities: ['bin-stream/1'],
      }),
    })
    const res = await session.exec({ argv: ['/bin/bash', '-c', 'echo real'], cwd: '/primary' })
    assert.equal(res.exitCode, 0, 'spoofed guest RPC request must not settle pending request')
    await session.close()
  } finally {
    await new Promise<void>(resolveClose => {
      spoofServer.close(() => {
        resolveClose()
      })
    })
  }
}

const checkOptionD3PreviewDiscovery = async (dir: string): Promise<void> => {
  assert.deepEqual(Object.keys(LeadWorkInputSchema.fields).toSorted(), [
    'access',
    'action',
    'command',
    'continueId',
    'cwd',
    'daemon',
    'effort',
    'id',
    'model',
    'offset',
    'prompt',
    'skill',
    'stream',
    'taskId',
  ])

  assert.equal(detectListenBannerPort('\x1b[32m➜\x1b[0m  Local:   http://localhost:5173/'), 5173)
  assert.equal(detectListenBannerPort('Listening on 0.0.0.0:4000'), 4000)
  assert.equal(detectListenBannerPort('ready on port 3000'), 3000)
  assert.equal(detectListenBannerPort('proxy http://127.0.0.1:3128'), undefined)
  assert.equal(detectListenBannerPort('all 42 tests passed'), undefined)

  interface PendingExec {
    readonly reqId: number
    readonly socket: Socket
    readonly command: string
    readonly finish: (exitCode?: number) => void
  }
  const activeExecs = new Map<number, PendingExec>()
  const discoverCalls: { readonly atMs: number; readonly params: Record<string, unknown> }[] = []
  const exposeCalls: { readonly atMs: number; readonly params: Record<string, unknown> }[] = []
  let portsByCommand: (command: string) => readonly { port: number; command: string }[] =
    noDiscoveredPorts
  let onExposeEvent: ((port: number, atMs: number) => void) | undefined

  const d3Sock = join(dir, 'teca-d3-preview.sock')
  const server = createServer(socket => {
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
        if (msg.method === 'exec.cancel' && typeof msg.params?.requestId === 'number') {
          activeExecs.get(msg.params.requestId)?.finish(143)
          continue
        }
        if (msg.method === 'exec' && msg.id !== undefined) {
          const reqId = msg.id
          const argv = (msg.params?.argv as readonly string[] | undefined) ?? []
          const command = argv[2] ?? ''
          let done = false
          const finish = (exitCode = 0) => {
            if (done) return
            done = true
            activeExecs.delete(reqId)
            if (!socket.destroyed) {
              socket.write(
                encodeJsonFrame({
                  jsonrpc: '2.0',
                  id: reqId,
                  result: { exitCode, durationMs: 5, timedOut: false, cancelled: exitCode === 143 },
                })
              )
            }
          }
          activeExecs.set(reqId, { reqId, socket, command, finish })
          if (command === 'LOUD_VITE') {
            setTimeout(() => {
              if (!done && !socket.destroyed) {
                socket.write(
                  encodeBinaryFrame(
                    BINARY_TAG_STDOUT,
                    reqId,
                    Buffer.from('  \x1b[32m➜\x1b[0m  Local:   http://localhost:5173/\n')
                  )
                )
              }
            }, 10)
          } else if (command === 'FALSE_BANNER') {
            setTimeout(() => {
              if (!done && !socket.destroyed) {
                socket.write(
                  encodeBinaryFrame(
                    BINARY_TAG_STDOUT,
                    reqId,
                    Buffer.from('check http://localhost:9999 for docs\n')
                  )
                )
              }
            }, 10)
          } else if (command === 'NON_DAEMON_TEST') {
            setTimeout(() => {
              if (!done && !socket.destroyed) {
                socket.write(
                  encodeBinaryFrame(
                    BINARY_TAG_STDOUT,
                    reqId,
                    Buffer.from('Listening on http://localhost:5173/\n')
                  )
                )
              }
              finish(0)
            }, 10)
          }
        } else if (msg.method === 'session.discoverPorts' && msg.id !== undefined) {
          const params = msg.params ?? {}
          discoverCalls.push({ atMs: performance.now(), params })
          const reqIds = Array.isArray(params.execRequestIds)
            ? (params.execRequestIds as number[])
            : []
          const ports: { port: number; command: string; execRequestId: number }[] = []
          for (const rid of reqIds) {
            const exec = activeExecs.get(rid)
            if (exec === undefined) continue
            for (const entry of portsByCommand(exec.command)) {
              ports.push({ port: entry.port, command: entry.command, execRequestId: rid })
            }
          }
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: { ports },
            })
          )
        } else if (msg.method === 'session.exposePort' && msg.id !== undefined) {
          const params = msg.params ?? {}
          const now = performance.now()
          exposeCalls.push({ atMs: now, params })
          const guestPort = Number(params.guestPort ?? 0)
          onExposeEvent?.(guestPort, now)
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                guestPort,
                hostPort: guestPort,
                url: `http://127.0.0.1:${guestPort}`,
                execRequestId: params.execRequestId,
                bindToClient: params.bindToClient,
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
                isPrimary: true,
                durationMs: 0.2,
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
        } else if (msg.method === 'exec.inspect' && msg.id !== undefined) {
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: { alive: false, processes: [], outputFiles: [] },
            })
          )
        }
      }
    })
  })
  await new Promise<void>(resolveListen => {
    server.listen(d3Sock, resolveListen)
  })

  const dataHome = join(dir, 'd3-work-data')
  const workspace = join(dir, 'd3-ws')
  mkdirSync(dataHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  const session = makeTecaSession({
    workspace,
    resolveBin: () => '/usr/bin/true',
    runUp: async () => ({
      session: 'd3-test',
      socketPath: d3Sock,
      workspace,
      guestWorkspace: workspace,
      image: 'golden',
      memoryGB: 4,
      cpuCount: 4,
      pid: 123,
      outcome: 'created',
      idleTimeoutSeconds: 300,
      boundWorktrees: 1,
      protocolVersion: TECA_PROTOCOL_VERSION,
      capabilities: ['bin-stream/1', 'exec-inspect/1', 'discover-ports/1', 'expose-port/1'],
    }),
  })
  const controller = await Effect.runPromise(
    createWorkOwner({
      dataHome,
      cwd: workspace,
      sessionId: 'd3-session',
      profile: 'default',
      workspace: { kind: 'unbound', authorityRoot: join(dir, 'd3-auth') },
      sandbox: session,
    })
  )

  try {
    portsByCommand = cmd => (cmd === 'LOUD_VITE' ? [{ port: 5173, command: 'node' }] : [])
    const loudStart = performance.now()
    let loudExposeAt = 0
    const loudExposed = new Promise<void>(resolveExposed => {
      onExposeEvent = (port, atMs) => {
        if (port === 5173) {
          loudExposeAt = atMs
          resolveExposed()
        }
      }
    })
    const loudRun = await Effect.runPromise(
      controller.owner.startProcess({
        taskId: 'vite-dev',
        command: 'LOUD_VITE',
        daemon: true,
      })
    )
    await loudExposed
    const loudLatencyMs = loudExposeAt - loudStart
    assert.ok(
      loudLatencyMs < 3000,
      `Expected loud banner exposure to complete promptly, got ${loudLatencyMs.toFixed(1)}ms`
    )
    assert.equal(discoverCalls.length, 1)
    assert.equal(exposeCalls.length, 1)
    await holdsFor(
      'banner exposure cancels fallback discoverPorts timers',
      500,
      () => discoverCalls.length === 1
    )
    assert.equal(exposeCalls[0]?.params.guestPort, 5173)
    assert.equal(exposeCalls[0]?.params.hostPort, 5173)
    assert.equal(exposeCalls[0]?.params.fallbackEphemeral, true)
    assert.equal(exposeCalls[0]?.params.bindToClient, true)
    assert.equal(typeof exposeCalls[0]?.params.execRequestId, 'number')
    const loudInspected = await Effect.runPromise(controller.owner.inspect(loudRun.id))
    assert.deepEqual(loudInspected.previewUrls, ['http://127.0.0.1:5173'])
    const loudText = workResultText({
      kind: 'inspection',
      inspection: {
        run: summarize(loudInspected),
        logs: [],
        record: {},
      },
    })
    assert.match(loudText, /http:\/\/127\.0\.0\.1:5173/)
    await Effect.runPromise(controller.owner.cancel(loudRun.id))

    discoverCalls.length = 0
    exposeCalls.length = 0
    portsByCommand = cmd => (cmd === 'SILENT_4000' ? [{ port: 4000, command: 'node' }] : [])
    const silentStart = performance.now()
    let silentExposeAt = 0
    const silentExposed = new Promise<void>(resolveExposed => {
      onExposeEvent = (port, atMs) => {
        if (port === 4000) {
          silentExposeAt = atMs
          resolveExposed()
        }
      }
    })
    const silentRun = await Effect.runPromise(
      controller.owner.startProcess({
        taskId: 'silent-api',
        command: 'SILENT_4000',
        daemon: true,
      })
    )
    await silentExposed
    const silentLatencyMs = silentExposeAt - silentStart
    assert.ok(
      silentLatencyMs >= 350 && silentLatencyMs < 5000,
      `Expected fallback discovery (>=350ms), got ${silentLatencyMs.toFixed(1)}ms`
    )
    const silentInspected = await Effect.runPromise(controller.owner.inspect(silentRun.id))
    assert.deepEqual(silentInspected.previewUrls, ['http://127.0.0.1:4000'])
    await Effect.runPromise(controller.owner.cancel(silentRun.id))

    discoverCalls.length = 0
    exposeCalls.length = 0
    onExposeEvent = undefined
    portsByCommand = () => []
    const falseRun = await Effect.runPromise(
      controller.owner.startProcess({
        taskId: 'false-banner',
        command: 'FALSE_BANNER',
        daemon: true,
      })
    )
    await waitUntil(
      'false banner discoverPorts',
      () => discoverCalls.length,
      count => count >= 1,
      { attempts: 40, intervalMs: 25 }
    )
    const falseInspected = await Effect.runPromise(controller.owner.inspect(falseRun.id))
    assert.ok(discoverCalls.length >= 1, 'False banner should still verify via discoverPorts')
    assert.equal(exposeCalls.length, 0, 'False banner must expose ZERO ports')
    assert.equal(falseInspected.previewUrls, undefined)
    await Effect.runPromise(controller.owner.cancel(falseRun.id))

    discoverCalls.length = 0
    exposeCalls.length = 0
    portsByCommand = () => [{ port: 5173, command: 'node' }]
    const nonDaemonRun = await Effect.runPromise(
      controller.owner.startProcess({
        taskId: 'non-daemon',
        command: 'NON_DAEMON_TEST',
      })
    )
    await holdsFor(
      'non-daemon emits zero port RPCs',
      100,
      () => discoverCalls.length === 0 && exposeCalls.length === 0
    )
    await Effect.runPromise(controller.owner.inspect(nonDaemonRun.id))
    assert.equal(discoverCalls.length, 0, 'Non-daemon process must do ZERO discoverPorts calls')
    assert.equal(exposeCalls.length, 0, 'Non-daemon process must do ZERO exposePort calls')

    const preAborted = new AbortController()
    preAborted.abort()
    const cancelledRes = await session.exec(
      { argv: ['/bin/bash', '-c', 'echo should-not-run'], cwd: workspace },
      { signal: preAborted.signal }
    )
    assert.equal(cancelledRes.cancelled, true)

    console.log(
      `D3 preview metrics: loud=${loudLatencyMs.toFixed(1)}ms silent=${silentLatencyMs.toFixed(1)}ms falseBannerExpose=0 nonDaemonDiscover=0`
    )
  } finally {
    await Effect.runPromise(controller.dispose())
    await session.close()
    await new Promise<void>(resolveClose => {
      server.close(() => {
        resolveClose()
      })
    })
  }
}

const checkSevenSurgicalFixes = async (dir: string): Promise<void> => {
  const prevCwd = join(dir, 'wt-prev')
  const nextCwd = join(dir, 'wt-next')
  const primaryCwd = join(dir, 'wt-primary')
  mkdirSync(prevCwd, { recursive: true })
  mkdirSync(nextCwd, { recursive: true })
  mkdirSync(primaryCwd, { recursive: true })
  const invalidated: (string | undefined)[] = []
  const detached: string[] = []
  let closedPrev = 0
  const identity = { sessionId: 's-1', sessionFile: join(dir, 's-1.jsonl') }
  const prevAttachment = {
    binding: { cwd: prevCwd, checkout: prevCwd, conversation: identity },
  } as unknown as WorkspaceAttachment
  const nextAttachment = {
    binding: { cwd: nextCwd, checkout: nextCwd, conversation: identity },
  } as unknown as WorkspaceAttachment
  const fakeHostState = {
    dataHome: dir,
    activeAttachment: prevAttachment,
    activeConversation: identity,
    activeManager: undefined,
    runtime: undefined,
    replacement: undefined,
    hold: 'none',
    pending: undefined,
    sandbox: {
      primaryWorkspace: realpathSync.native(primaryCwd),
      invalidateDirtyPaths: (root?: string) => {
        invalidated.push(root)
      },
      detachWorktree: async (ws: string) => {
        detached.push(ws)
        return { workspace: ws, detached: true }
      },
    },
    closeAttachmentOnce: () =>
      Effect.sync(() => {
        closedPrev += 1
      }),
  }
  const hostRuntime = makeHostRuntime(fakeHostState as never, {
    settleNativeWrites: Effect.void,
    stopShell: Effect.void,
    settleAllPendingShells: Effect.void,
  })
  await Effect.runPromise(hostRuntime.commitRuntime(nextAttachment))
  assert.deepEqual(invalidated, [prevCwd])
  assert.deepEqual(detached, [prevCwd])
  assert.equal(closedPrev, 0)

  const repoA = join(dir, 'repo-a')
  const repoASibling = join(dir, 'repo-a-wt')
  const repoB = join(dir, 'repo-b')
  mkdirSync(repoA, { recursive: true })
  mkdirSync(repoB, { recursive: true })
  execFileSync('git', ['init', '-q', repoA])
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoA })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoA })
  writeFileSync(join(repoA, 'README.md'), 'hi\n')
  execFileSync('git', ['add', '.'], { cwd: repoA })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoA })
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt', repoASibling], { cwd: repoA })
  execFileSync('git', ['init', '-q', repoB])
  const [gitA, gitASibling, gitB] = await Promise.all([
    Effect.runPromise(inspectGitRoot(repoA)),
    Effect.runPromise(inspectGitRoot(repoASibling)),
    Effect.runPromise(inspectGitRoot(repoB)),
  ])
  assert.equal(realpathSync.native(gitA.identity), realpathSync.native(gitASibling.identity))
  assert.notEqual(realpathSync.native(gitA.identity), realpathSync.native(gitB.identity))

  const schemaProps = workResultOutputSchema as {
    readonly properties?: { readonly run?: { readonly properties?: Record<string, unknown> } }
  }
  assert.ok(schemaProps.properties?.run?.properties?.previewUrls !== undefined)

  const bigFile = join(dir, 'huge.json')
  writeFileSync(bigFile, 'z'.repeat(80_000))
  const fakeReadApi = {
    createReadToolDefinition: () => ({
      name: 'read',
      label: 'read',
      description: 'read',
      parameters: {} as never,
      execute: async () => ({
        content: [{ type: 'text' as const, text: 'z'.repeat(80_000) }],
        details: {},
      }),
    }),
  }
  const sandboxReadTool = createDevReadToolDefinition(fakeReadApi as never, dir, {
    sandboxed: true,
  })
  const sandboxReadResult = await sandboxReadTool.execute(
    'r1',
    { path: bigFile },
    undefined,
    undefined,
    {} as never
  )
  const sandboxReadText = sandboxReadResult.content
    .flatMap(item => (item.type === 'text' ? [item.text] : []))
    .join('\n')
  assert.equal(sandboxReadText.includes('Use bash:'), false)
  assert.match(sandboxReadText, /host temp files are not visible inside sandboxed bash/)

  const unboundWs = join(dir, 'unbound-ws')
  const outsideDir = join(dir, 'outside-dir')
  const unboundData = join(dir, 'unbound-data')
  mkdirSync(unboundWs, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  mkdirSync(unboundData, { recursive: true })
  let attachCalls = 0
  const unboundSandbox = {
    primaryWorkspace: realpathSync.native(unboundWs),
    attachWorktree: async (ws: string) => {
      attachCalls += 1
      return { workspace: ws, guestPath: ws, isPrimary: false, durationMs: 0 }
    },
    detachWorktree: async (ws: string) => ({ workspace: ws, detached: true }),
    capabilities: () => [] as readonly string[],
    recordDirtyPath: () => undefined,
    invalidateDirtyPaths: () => undefined,
    inspectExec: async () => undefined,
    discoverPorts: async () => undefined,
    exposePort: async () => undefined,
    listExposedPorts: async () => undefined,
    unexposePort: async () => false,
    exec: async () => ({ exitCode: 0, durationMs: 0, timedOut: false, cancelled: false }),
    ensureReady: async () => ({}) as TecaUpResult,
    startPrewarm: () => undefined,
    status: async () => ({}),
    close: async () => undefined,
  }
  const unboundController = await Effect.runPromise(
    createWorkOwner({
      dataHome: unboundData,
      cwd: unboundWs,
      sessionId: 'unbound-s',
      profile: 'default',
      workspace: { kind: 'unbound', authorityRoot: join(dir, 'unbound-auth') },
      sandbox: unboundSandbox,
    })
  )
  try {
    await assert.rejects(
      () =>
        Effect.runPromise(
          unboundController.owner.startProcess({
            taskId: 'outside-proc',
            command: 'echo hi',
            cwd: outsideDir,
          })
        ),
      /Sandboxed background commands in a non-Git session must run inside/
    )
    assert.equal(attachCalls, 0)
  } finally {
    await Effect.runPromise(unboundController.dispose())
  }

  const sessionA = join(dir, 'non-git-a.jsonl')
  const nonGitDirA = join(dir, 'ng-a')
  const nonGitDirB = join(dir, 'ng-b')
  mkdirSync(nonGitDirA, { recursive: true })
  mkdirSync(nonGitDirB, { recursive: true })
  writeFileSync(
    sessionA,
    `${[
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'ng-1',
        timestamp: new Date().toISOString(),
        cwd: nonGitDirA,
      }),
      JSON.stringify({
        type: 'custom',
        customType: 'dev/profile',
        data: { profile: 'base', source: 'default' },
        id: 'e1',
        parentId: null,
        timestamp: new Date().toISOString(),
      }),
      JSON.stringify({
        type: 'custom',
        customType: 'dev/mode',
        data: { mode: 'non-git' },
        id: 'e2',
        parentId: 'e1',
        timestamp: new Date().toISOString(),
      }),
    ].join('\n')}\n`
  )
  const crossRefusal = await Effect.runPromise(
    checkNonGitResumeTarget(sessionA, () => Effect.undefined, nonGitDirB).pipe(
      Effect.provide(NodeFileSystem.layer)
    )
  )
  assert.equal(
    crossRefusal,
    `Quit and reopen dev inside ${nonGitDirA} to resume that conversation.`
  )
  const sameAllowed = await Effect.runPromise(
    checkNonGitResumeTarget(sessionA, () => Effect.undefined, nonGitDirA).pipe(
      Effect.provide(NodeFileSystem.layer)
    )
  )
  assert.equal(sameAllowed, undefined)

  assert.equal(BROAD_ROOT_NON_GIT_GUIDANCE.includes('run background commands'), false)
  assert.match(BROAD_ROOT_NON_GIT_GUIDANCE, /bash and work processes are disabled/)
}

const makeApprovalTheme = () => ({
  fg: (color: string, value: string) => `[${color}:${value}]`,
  bold: (value: string) => `*${value}*`,
})

const makeApprovalKeybindings = () => ({
  matches: (data: string, action: string) => {
    if (action === 'tui.select.pageUp') return data === '\x1b[5~'
    if (action === 'tui.select.pageDown') return data === '\x1b[6~'
    return false
  },
})

const checkHostBashApproval = async (dir: string): Promise<void> => {
  assert.deepEqual(formatCommandForApproval('git status'), {
    text: 'git status',
    hasEscapedControls: false,
  })
  assert.deepEqual(formatCommandForApproval('echo a\n\techo b'), {
    text: 'echo a\n  echo b',
    hasEscapedControls: false,
  })
  assert.deepEqual(formatCommandForApproval('echo ok\r\x1b[31mboom\x00\x7f\x9b'), {
    text: String.raw`echo ok\r\x1b[31mboom\x00\x7f\x9b`,
    hasEscapedControls: true,
  })

  const { root: piRoot } = await Effect.runPromise(resolvePiPackage)
  const pickerModules = await loadPiPickerModules(piRoot)
  pickerModules.theme.initTheme()

  assert.equal(
    (
      await requestHostBashApproval({
        command: 'git push',
        cwd: dir,
        ctx: undefined,
        packageRoot: piRoot,
      })
    ).approved,
    false
  )
  assert.equal(
    (
      await requestHostBashApproval({
        command: 'git push',
        cwd: dir,
        ctx: { hasUI: false, mode: 'tui' } as never,
        packageRoot: piRoot,
      })
    ).approved,
    false
  )
  assert.equal(
    (
      await requestHostBashApproval({
        command: 'git push',
        cwd: dir,
        ctx: { hasUI: true, mode: 'rpc' } as never,
        packageRoot: piRoot,
      })
    ).approved,
    false
  )

  const runPicker = async (
    command: string,
    inputs: readonly string[],
    options?: {
      readonly rows?: number
      readonly width?: number
      readonly abortBeforeInput?: boolean
    }
  ) => {
    const controller = new AbortController()
    const renderWidth = options?.width ?? 80
    let blockedOption: unknown
    let lastRendered: string[] = []
    let renders = 0
    const ctx = {
      hasUI: true,
      mode: 'tui',
      ui: {
        custom: (
          factory: (
            screen: unknown,
            theme: unknown,
            keybindings: unknown,
            done: (value: string | undefined) => void
          ) => {
            render(width: number): string[]
            handleInput(data: string): void
            dispose?(): void
          },
          opts?: { readonly blocked?: unknown }
        ) => {
          blockedOption = opts?.blocked
          return new Promise<string | undefined>(resolve => {
            let finished = false
            const screen = {
              terminal: { rows: options?.rows ?? 24 },
              requestRender: () => {
                renders += 1
                lastRendered = comp.render(renderWidth)
              },
            }
            const comp = factory(screen, makeApprovalTheme(), makeApprovalKeybindings(), value => {
              if (finished) return
              finished = true
              comp.dispose?.()
              resolve(value)
            })
            lastRendered = comp.render(renderWidth)
            if (options?.abortBeforeInput) {
              controller.abort()
              return
            }
            for (const input of inputs) {
              if (finished) break
              comp.handleInput(input)
            }
          })
        },
      },
    }
    const decision = await requestHostBashApproval({
      command,
      cwd: dir,
      ctx: ctx as never,
      packageRoot: piRoot,
      signal: controller.signal,
    })
    return { decision, blockedOption, lastRendered, renders }
  }

  const approved = await runPicker('git commit -m "ok"', ['\r'])
  assert.deepEqual(approved.decision, { approved: true })
  assert.deepEqual(approved.blockedOption, {
    kind: 'permission',
    message: 'Approve host bash command',
  })

  const declinedEnter = await runPicker('git push', ['\x1b[B', '\r'])
  assert.equal(declinedEnter.decision.approved, false)
  assert.match(declinedEnter.decision.reason ?? '', /declined/i)

  const declinedEsc = await runPicker('git push', ['\x1b'])
  assert.equal(declinedEsc.decision.approved, false)

  const aborted = await runPicker('git push', [], { abortBeforeInput: true })
  assert.equal(aborted.decision.approved, false)
  assert.match(aborted.decision.reason ?? '', /cancelled/i)

  const spoofed = await runPicker('echo hi\x1b[2J\rls', ['\x1b'])
  assert.match(spoofed.lastRendered.join('\n'), /\[text:echo hi\]/)
  assert.match(spoofed.lastRendered.join('\n'), /warning:\\x1b/)
  assert.match(spoofed.lastRendered.join('\n'), /warning:\\r/)
  assert.match(spoofed.lastRendered.join('\n'), /contains escaped control characters/)

  const tall = Array.from({ length: 20 }, (_, i) => `echo line-${i + 1}`).join('\n')
  const scrolled = await runPicker(tall, ['\x1b[6~', '\x1b[5~', '\x1b'], { rows: 14 })
  assert.ok(scrolled.renders >= 2)
  assert.match(scrolled.lastRendered.join('\n'), /lines 1-5 of 20 · PgUp\/PgDn scroll/)

  const narrowTall = await runPicker(`echo hi\x1b[31m\r${tall}`, ['\x1b[6~', '\x1b'], {
    rows: 14,
    width: 30,
  })
  assert.equal(narrowTall.decision.approved, false)
  for (const line of narrowTall.lastRendered) {
    assert.ok(
      pickerModules.tui.visibleWidth(line) <= 30,
      `Expected line width <= 30, got ${pickerModules.tui.visibleWidth(line)}: ${JSON.stringify(line)}`
    )
  }

  const calls: string[] = []
  const fakeApi = {
    createBashToolDefinition: (
      _cwd: string,
      opts?: { readonly operations?: { exec: unknown } }
    ) => ({
      name: 'bash',
      label: 'bash',
      description: 'bash',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeout: { type: 'number' },
        },
        required: ['command'],
      },
      execute: async (_id: string, params: { readonly command: string }) => {
        const tag = opts?.operations === hostOps ? 'host' : 'vm'
        calls.push(`${tag}:${params.command}`)
        if (params.command === 'boom') throw new Error('boom\rline')
        return {
          content: [{ type: 'text' as const, text: `ran:${tag}` }],
          details: { from: tag },
          isError: params.command === 'fail',
        }
      },
      renderCall: (args: { readonly command?: string }) => ({
        render: () => [`$ ${args.command ?? ''}`],
        invalidate: () => undefined,
      }),
    }),
  }
  const hostOps = { exec: async () => ({ exitCode: 0 }) }
  const vmOps = { exec: async () => ({ exitCode: 0 }) }

  const noHostTool = createDevBashToolDefinition(fakeApi as never, dir, { operations: vmOps })
  assert.equal(
    'host' in (noHostTool.parameters as { properties: Record<string, unknown> }).properties,
    false
  )

  let approveCount = 0
  let onDoneCount = 0
  let allowHost = false
  let hintCount = 0
  const hostTool = createDevBashToolDefinition(fakeApi as never, dir, {
    operations: vmOps,
    classifyHint: () => ({
      kind: 'git-ro',
      label: '.git ro',
      summary: 'run on host',
      modelText: '[sandbox hint]',
    }),
    onHint: () => {
      hintCount += 1
    },
    host: {
      operations: hostOps,
      approve: async () => {
        approveCount += 1
        return allowHost ? { approved: true } : { approved: false, reason: 'nope' }
      },
      onDone: () => {
        onDoneCount += 1
      },
    },
  })
  assert.equal(
    'host' in (hostTool.parameters as { properties: Record<string, unknown> }).properties,
    true
  )

  const vmResult = await hostTool.execute(
    'c1',
    { command: 'ls' },
    undefined,
    undefined,
    {} as never
  )
  assert.deepEqual(vmResult.details, { from: 'vm' })
  assert.equal(approveCount, 0)
  assert.equal(onDoneCount, 0)

  await assert.rejects(
    () =>
      hostTool.execute(
        'c2',
        { command: 'git push', host: true } as never,
        undefined,
        undefined,
        {} as never
      ),
    /Host command did not run: nope/
  )
  assert.equal(approveCount, 1)
  assert.equal(onDoneCount, 0)
  assert.deepEqual(calls, ['vm:ls'])

  allowHost = true
  const hostResult = await hostTool.execute(
    'c3',
    { command: 'fail', host: true } as never,
    undefined,
    undefined,
    {} as never
  )
  assert.deepEqual(hostResult.details, { from: 'host', host: true })
  assert.equal(onDoneCount, 1)
  assert.equal(hintCount, 0)

  await assert.rejects(
    () =>
      hostTool.execute(
        'c4',
        { command: 'boom', host: true } as never,
        undefined,
        undefined,
        {} as never
      ),
    /line/
  )
  assert.equal(onDoneCount, 2)

  const theme = { fg: (_c: string, v: string) => v }
  assert.ok(hostTool.renderCall !== undefined)
  assert.deepEqual(hostTool.renderCall({ command: 'ls' }, theme as never, {} as never).render(80), [
    '$ ls',
  ])
  assert.deepEqual(
    hostTool
      .renderCall({ command: 'git push', host: true } as never, theme as never, {} as never)
      .render(80),
    ['[host] $ git push']
  )

  const piRuntime = await Effect.runPromise(loadPi)
  const realHostTool = createDevBashToolDefinition(piRuntime.api, dir, {
    operations: vmOps,
    host: {
      operations: hostOps,
      approve: async () => ({ approved: false, reason: 'nope' }),
    },
  })
  assert.ok(realHostTool.renderCall !== undefined)
  const realTheme = {
    fg: (_c: string, v: string) => v,
    bold: (v: string) => v,
  }
  const renderCtx = {
    state: {},
    lastComponent: undefined as unknown,
  }
  const firstComp = realHostTool.renderCall(
    { command: 'git status', host: true } as never,
    realTheme as never,
    renderCtx as never
  )
  renderCtx.lastComponent = firstComp
  const secondComp = realHostTool.renderCall(
    { command: 'git push origin main', host: true } as never,
    realTheme as never,
    renderCtx as never
  )
  assert.equal(secondComp, firstComp)
  assert.match(secondComp.render(80).join('\n'), /\[host\]/)
  assert.match(secondComp.render(30).join('\n'), /\[host\]/)

  let vmObserved = 0
  const unbound = makeUnboundHost({
    cwd: dir,
    shellOperations: {
      exec: async () => ({ exitCode: 0 }),
    },
  })
  unbound.setBashQuietObserver({
    track: () => {
      vmObserved += 1
      return { onData: () => undefined, finish: () => undefined }
    },
  })
  const res = await unbound.hostShellOperations.exec('true', dir, {
    onData: () => undefined,
  })
  assert.equal(res.exitCode, 0)
  assert.equal(vmObserved, 1)
  await Effect.runPromise(unbound.close)
}

const checkSharedMultiRepoLifecycle = async (dir: string): Promise<void> => {
  const sock = join(dir, 'teca-shared.sock')
  const attachCalls: string[] = []
  const detachCalls: string[] = []
  const execParams: Record<string, unknown>[] = []
  let dropNextExec = false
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
        if (msg.method === 'session.attachWorktree' && msg.id !== undefined) {
          const ws = String(msg.params?.workspace ?? '')
          attachCalls.push(ws)
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                workspace: ws,
                guestPath: ws,
                isPrimary: ws === '/primary',
                durationMs: 0.2,
              },
            })
          )
        } else if (msg.method === 'session.detachWorktree' && msg.id !== undefined) {
          const ws = String(msg.params?.workspace ?? '')
          detachCalls.push(ws)
          socket.write(
            encodeJsonFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: { workspace: ws, detached: true },
            })
          )
        } else if (msg.method === 'exec' && msg.id !== undefined) {
          execParams.push(msg.params ?? {})
          if (dropNextExec) {
            dropNextExec = false
            socket.destroy()
            return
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
    })
  })
  await new Promise<void>(resolveListen => {
    server.listen(sock, resolveListen)
  })

  const baseUp: TecaUpResult = {
    session: 'shared-base',
    socketPath: sock,
    workspace: '/primary',
    guestWorkspace: '/primary',
    image: 'base',
    memoryGB: 3,
    cpuCount: 2,
    outcome: 'reused',
    idleTimeoutSeconds: 300,
    boundWorktrees: 1,
    protocolVersion: TECA_PROTOCOL_VERSION,
    capabilities: ['bin-stream/1', 'git-proxy/1'],
  }

  try {
    const idleShared = makeTecaSession({
      workspace: '/primary',
      resolveBin: () => '/usr/bin/true',
      runUp: async () => ({ ...baseUp, shared: true }),
    })
    await idleShared.ensureReady()
    assert.deepEqual(attachCalls, [])
    await idleShared.close()
    assert.deepEqual(detachCalls, [])

    const sharedSession = makeTecaSession({
      workspace: '/primary',
      resolveBin: () => '/usr/bin/true',
      runUp: async () => ({ ...baseUp, shared: true }),
    })
    await sharedSession.ensureReady()
    assert.deepEqual(attachCalls, [])

    await Promise.all([
      sharedSession.exec({ argv: ['pwd'], cwd: '/tmp' }),
      sharedSession.exec({ argv: ['pwd'], cwd: '/tmp' }),
    ])
    assert.deepEqual(attachCalls, ['/primary'])
    assert.equal(execParams[0]?.workspace, '/primary')
    assert.equal(execParams[1]?.workspace, '/primary')

    attachCalls.length = 0
    await sharedSession.exec({ argv: ['pwd'], cwd: '/tmp' })
    assert.deepEqual(attachCalls, [])

    await sharedSession.attachWorktree('/sibling')
    assert.deepEqual(attachCalls, ['/sibling'])

    const cached = await sharedSession.attachWorktree('/primary')
    assert.equal(cached.workspace, '/primary')
    assert.deepEqual(attachCalls, ['/sibling'])

    dropNextExec = true
    attachCalls.length = 0
    await sharedSession.exec({ argv: ['pwd'], cwd: '/tmp' })
    assert.deepEqual(attachCalls.toSorted(), ['/primary', '/sibling'])

    await sharedSession.close()
    assert.deepEqual(detachCalls.toSorted(), ['/primary', '/sibling'])

    attachCalls.length = 0
    detachCalls.length = 0
    const isolatedSession = makeTecaSession({
      workspace: '/primary',
      resolveBin: () => '/usr/bin/true',
      runUp: async () => ({ ...baseUp, session: 'isolated-1' }),
    })
    await isolatedSession.ensureReady()
    assert.deepEqual(attachCalls, [])
    await isolatedSession.close()
    assert.deepEqual(detachCalls, [])
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolveClose => {
      server.close(() => {
        resolveClose()
      })
    })
  }
}

const initAuthorityRepo = (path: string): string => {
  mkdirSync(path, { recursive: true })
  execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: path })
  execFileSync('git', ['config', 'user.name', 'Teca Shell Test'], { cwd: path })
  execFileSync('git', ['config', 'user.email', 'teca-shell@example.invalid'], { cwd: path })
  writeFileSync(join(path, 'README.md'), 'hello\n')
  execFileSync('git', ['add', 'README.md'], { cwd: path })
  execFileSync('git', ['commit', '--quiet', '-m', 'init'], { cwd: path })
  return realpathSync(path)
}

const makeDeferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const makeAuthorityAdmit =
  (
    attachment: Awaited<ReturnType<Awaited<ReturnType<typeof openLifecycle>>['attach']>>
  ): ((
    cwd: string,
    executionOf: ShellExecutionOf
  ) => ReturnType<Parameters<typeof makeTecaWorkspaceShell>[0]>) =>
  (cwd, executionOf) =>
    Effect.gen(function* () {
      const execution = executionOf(attachment.effect)
      const auth = yield* attachment.effect.authorize({
        kind: 'write',
        cwd,
        scoped: { kind: 'opaque', execution, cwd },
      })
      return {
        attachment: attachment.effect,
        execution,
        scoped: auth.kind === 'ready' ? auth.scoped : undefined,
      }
    })

const makeFakeTecaSession = (
  primaryWorkspace: string,
  baseSocketPath: string,
  overrides: Partial<TecaSession>
): TecaSession => ({
  primaryWorkspace,
  startPrewarm: () => undefined,
  ensureReady: async () => ({
    session: 'fake-498',
    socketPath: baseSocketPath,
    workspace: primaryWorkspace,
    guestWorkspace: primaryWorkspace,
    image: 'test',
    memoryGB: 2,
    cpuCount: 2,
    outcome: 'started',
    idleTimeoutSeconds: 300,
    boundWorktrees: 0,
  }),
  capabilities: () => [],
  exec: async () => ({ exitCode: 0, durationMs: 1, timedOut: false, cancelled: false }),
  inspectExec: async () => undefined,
  discoverPorts: async () => undefined,
  exposePort: async () => undefined,
  listExposedPorts: async () => undefined,
  unexposePort: async () => false,
  recordDirtyPath: () => undefined,
  invalidateDirtyPaths: () => undefined,
  attachWorktree: async workspace => ({
    workspace,
    guestPath: workspace,
    isPrimary: workspace === primaryWorkspace,
    durationMs: 1,
  }),
  detachWorktree: async workspace => ({ workspace, detached: true }),
  status: async () => ({}),
  close: async () => undefined,
  ...overrides,
})

const makeTestConversation = (dir: string, id: string) => {
  const dataHome = join(dir, `${id}-data`)
  const sessionFile = join(dir, `${id}.jsonl`)
  mkdirSync(dataHome, { recursive: true })
  writeFileSync(sessionFile, '')
  return { sessionId: id, sessionFile, dataHome }
}

const checkTecaWorkspaceShellAuthority = async (dir: string): Promise<void> => {
  const baseUp = (workspace: string): TecaUpResult => ({
    session: 'ws-shell-session',
    socketPath: join(dir, 'unused.sock'),
    workspace,
    guestWorkspace: workspace,
    image: 'test',
    memoryGB: 2,
    cpuCount: 2,
    outcome: 'started',
    idleTimeoutSeconds: 300,
    boundWorktrees: 0,
  })
  const makeConv = (id: string) => makeTestConversation(dir, id)
  const makeFakeSession = (primaryWorkspace: string, overrides: Partial<TecaSession>) =>
    makeFakeTecaSession(primaryWorkspace, join(dir, 'unused.sock'), overrides)

  const lifecycle = await openLifecycle({ root: join(dir, 'ws-shell-authority') })
  try {
    const repo1 = initAuthorityRepo(join(dir, 'ws-shell-repo-1'))
    const a1 = await lifecycle.attach({ conversation: makeConv('ac1'), cwd: repo1 })
    const s1 = makeFakeSession(repo1, {
      exec: async (_params, handlers) => {
        handlers?.onStdout?.(Buffer.from('hi\n', 'utf8'))
        return { exitCode: 0, durationMs: 1, timedOut: false, cancelled: false }
      },
    })
    const shell1 = await Effect.runPromise(makeTecaWorkspaceShell(makeAuthorityAdmit(a1), s1))
    const out1: string[] = []
    const res1 = await shell1.operations.exec('echo hi', repo1, {
      onData: chunk => out1.push(chunk.toString('utf8')),
    })
    assert.equal(res1.exitCode, 0)
    assert.equal(out1.join(''), 'hi\n')
    const execUsesAfterFirst = (await lifecycle.inspect({ cwd: repo1 }))
      .flatMap(v => v.uses)
      .filter(u => u.execution !== undefined)
    assert.ok(
      execUsesAfterFirst.length >= 1 && execUsesAfterFirst.every(u => u.stage === 'quiescent'),
      'happy-path execution settles quiescent before the next command'
    )
    const out2: string[] = []
    const res2 = await shell1.operations.exec('echo hi', repo1, {
      onData: chunk => out2.push(chunk.toString('utf8')),
    })
    assert.equal(res2.exitCode, 0)
    assert.equal(out2.join(''), 'hi\n')
    await a1.close()

    const repo2 = initAuthorityRepo(join(dir, 'ws-shell-repo-2'))
    const sibling2 = initAuthorityRepo(join(dir, 'ws-shell-sibling-2'))
    const a2 = await lifecycle.attach({ conversation: makeConv('ac2'), cwd: repo2 })
    let failConnect = true
    let failAttach = true
    const s2 = makeFakeSession(repo2, {
      ensureReady: async () => {
        if (failConnect) {
          failConnect = false
          throw new TecaError('socket connect failed', { disconnected: true })
        }
        return baseUp(repo2)
      },
      attachWorktree: async workspace => {
        if (failAttach) {
          failAttach = false
          throw new TecaError('sibling attach disconnected', { disconnected: true })
        }
        return { workspace, guestPath: workspace, isPrimary: false, durationMs: 1 }
      },
    })
    const shell2 = await Effect.runPromise(makeTecaWorkspaceShell(makeAuthorityAdmit(a2), s2))
    await assert.rejects(
      shell2.operations.exec('echo fail', repo2, { onData: () => undefined }),
      cause =>
        cause instanceof Error &&
        '_tag' in cause &&
        cause._tag === 'ShellCommandError' &&
        /socket connect failed/.test(cause.message)
    )
    const execUsesAfterConnectFail = (await lifecycle.inspect({ cwd: repo2 }))
      .flatMap(v => v.uses)
      .filter(u => u.execution !== undefined)
    assert.equal(execUsesAfterConnectFail.length, 1)
    assert.equal(execUsesAfterConnectFail[0]?.stage, 'quiescent')
    assert.ok(execUsesAfterConnectFail[0]?.reason?.startsWith('launch-failed:'))
    const retry2 = await shell2.operations.exec('echo ok', repo2, { onData: () => undefined })
    assert.equal(retry2.exitCode, 0)

    const a2Sibling = await lifecycle.attach({ conversation: makeConv('ac2-sib'), cwd: sibling2 })
    const shell2Sibling = await Effect.runPromise(
      makeTecaWorkspaceShell(makeAuthorityAdmit(a2Sibling), s2)
    )
    await assert.rejects(
      shell2Sibling.operations.exec('echo sib-fail', sibling2, { onData: () => undefined }),
      cause =>
        cause instanceof Error &&
        '_tag' in cause &&
        cause._tag === 'ShellCommandError' &&
        /sibling attach disconnected/.test(cause.message)
    )
    const execUsesAfterAttachFail = (await lifecycle.inspect({ cwd: sibling2 }))
      .flatMap(v => v.uses)
      .filter(u => u.execution !== undefined)
    assert.equal(execUsesAfterAttachFail.length, 1)
    assert.equal(execUsesAfterAttachFail[0]?.stage, 'quiescent')
    assert.ok(execUsesAfterAttachFail[0]?.reason?.startsWith('launch-failed:'))
    const retry2Sib = await shell2Sibling.operations.exec('echo sib-ok', sibling2, {
      onData: () => undefined,
    })
    assert.equal(retry2Sib.exitCode, 0)
    await a2.close()
    await a2Sibling.close()

    const repo3a = initAuthorityRepo(join(dir, 'ws-shell-repo-3a'))
    const repo3aMoved = join(dir, 'ws-shell-repo-3a-moved')
    const a3a = await lifecycle.attach({ conversation: makeConv('ac3a'), cwd: repo3a })
    const upEntered3a = makeDeferred<void>()
    const upGate3a = makeDeferred<TecaUpResult>()
    let execCalls3a = 0
    const s3a = makeFakeSession(repo3a, {
      ensureReady: () => {
        upEntered3a.resolve()
        return upGate3a.promise
      },
      exec: async () => {
        execCalls3a += 1
        return { exitCode: 0, durationMs: 1, timedOut: false, cancelled: false }
      },
    })
    const shell3a = await Effect.runPromise(makeTecaWorkspaceShell(makeAuthorityAdmit(a3a), s3a))
    const pending3a = shell3a.operations.exec('echo never', repo3a, { onData: () => undefined })
    await upEntered3a.promise
    renameSync(repo3a, repo3aMoved)
    symlinkSync(repo3aMoved, repo3a)
    upGate3a.resolve(baseUp(repo3a))
    await assert.rejects(
      pending3a,
      cause => cause instanceof WorkspaceError && cause.outcome === 'review-required'
    )
    assert.equal(execCalls3a, 0)
    await a3a.close()

    const repo3b = initAuthorityRepo(join(dir, 'ws-shell-repo-3b'))
    const a3b = await lifecycle.attach({ conversation: makeConv('ac3b'), cwd: repo3b })
    const upEntered3b = makeDeferred<void>()
    const upGate3b = makeDeferred<TecaUpResult>()
    let firstUp3b = true
    let execCalls3b = 0
    const s3b = makeFakeSession(repo3b, {
      ensureReady: () => {
        if (firstUp3b) {
          firstUp3b = false
          upEntered3b.resolve()
          return upGate3b.promise
        }
        return Promise.resolve(baseUp(repo3b))
      },
      exec: async () => {
        execCalls3b += 1
        return { exitCode: 0, durationMs: 1, timedOut: false, cancelled: false }
      },
    })
    const shell3b = await Effect.runPromise(makeTecaWorkspaceShell(makeAuthorityAdmit(a3b), s3b))
    const ac3b = new AbortController()
    const pending3b = shell3b.operations.exec('echo aborted', repo3b, {
      onData: () => undefined,
      signal: ac3b.signal,
    })
    await upEntered3b.promise
    ac3b.abort()
    upGate3b.reject(new Error('late failure after abort'))
    await assert.rejects(pending3b, /aborted/)
    assert.equal(execCalls3b, 0)
    const execUsesAfterAbort3b = (await lifecycle.inspect({ cwd: repo3b }))
      .flatMap(v => v.uses)
      .filter(u => u.execution !== undefined)
    assert.equal(execUsesAfterAbort3b.length, 1)
    assert.equal(execUsesAfterAbort3b[0]?.stage, 'quiescent')
    assert.ok(execUsesAfterAbort3b[0]?.reason?.startsWith('launch-failed:'))
    const after3b = await shell3b.operations.exec('echo recovered', repo3b, {
      onData: () => undefined,
    })
    assert.equal(after3b.exitCode, 0)
    assert.equal(execCalls3b, 1)
    await a3b.close()

    const repo4a = initAuthorityRepo(join(dir, 'ws-shell-repo-4a'))
    const a4a = await lifecycle.attach({ conversation: makeConv('ac4a'), cwd: repo4a })
    const s4a = makeFakeSession(repo4a, {
      exec: async () => {
        throw new TecaError('mid-exec disconnect', { disconnected: true })
      },
    })
    const shell4a = await Effect.runPromise(makeTecaWorkspaceShell(makeAuthorityAdmit(a4a), s4a))
    await assert.rejects(
      shell4a.operations.exec('echo drop', repo4a, { onData: () => undefined }),
      /mid-exec disconnect/
    )
    const taskId4a = a4a.binding.taskId
    assert.ok(taskId4a !== undefined)
    const uses4a = (await lifecycle.inspect({ taskId: taskId4a })).flatMap(v => v.uses)
    assert.ok(uses4a.some(use => use.stage === 'unknown'))
    await a4a.close()

    const repo4b = initAuthorityRepo(join(dir, 'ws-shell-repo-4b'))
    const a4b = await lifecycle.attach({ conversation: makeConv('ac4b'), cwd: repo4b })
    const execEntered4b = makeDeferred<void>()
    let cancelSeen4b = false
    let firstExec4b = true
    const s4b = makeFakeSession(repo4b, {
      exec: async (_params, handlers) => {
        if (!firstExec4b) return { exitCode: 0, durationMs: 1, timedOut: false, cancelled: false }
        firstExec4b = false
        execEntered4b.resolve()
        return await new Promise(resolveExec => {
          handlers?.signal?.addEventListener(
            'abort',
            () => {
              cancelSeen4b = true
              resolveExec({ exitCode: 130, durationMs: 1, timedOut: false, cancelled: true })
            },
            { once: true }
          )
        })
      },
    })
    const shell4b = await Effect.runPromise(makeTecaWorkspaceShell(makeAuthorityAdmit(a4b), s4b))
    const pending4b = shell4b.operations.exec('sleep 60', repo4b, { onData: () => undefined })
    await execEntered4b.promise
    assert.equal(shell4b.live(), 1)
    await Effect.runPromise(shell4b.stop)
    const usesAtStop4b = (await lifecycle.inspect({ cwd: repo4b }))
      .flatMap(v => v.uses)
      .filter(u => u.execution !== undefined)
    assert.equal(usesAtStop4b.length, 1)
    assert.equal(usesAtStop4b[0]?.stage, 'quiescent')
    await assert.rejects(pending4b, /aborted/)
    assert.equal(cancelSeen4b, true)
    assert.equal(shell4b.live(), 0)
    const after4b = await shell4b.operations.exec('echo still-usable', repo4b, {
      onData: () => undefined,
    })
    assert.equal(after4b.exitCode, 0)
    await a4b.close()
    const usesAfterClose4b = (await lifecycle.inspect({ cwd: repo4b })).flatMap(v => v.uses)
    assert.equal(
      usesAfterClose4b.some(u => u.stage === 'unknown'),
      false
    )

    const repoShared = initAuthorityRepo(join(dir, 'ws-shell-repo-shared'))
    const aShared = await lifecycle.attach({ conversation: makeConv('ac-shared'), cwd: repoShared })
    const sharedEvents: string[] = []
    let failSharedAttach = true
    const sShared = makeFakeSession(repoShared, {
      ensureReady: async () => ({ ...baseUp(repoShared), shared: true }),
      attachWorktree: async workspace => {
        sharedEvents.push(`attach:${workspace}`)
        if (failSharedAttach) {
          failSharedAttach = false
          throw new TecaError('shared primary attach disconnected', { disconnected: true })
        }
        return { workspace, guestPath: workspace, isPrimary: true, durationMs: 1 }
      },
      exec: async () => {
        sharedEvents.push('exec')
        return { exitCode: 0, durationMs: 1, timedOut: false, cancelled: false }
      },
    })
    const shellShared = await Effect.runPromise(
      makeTecaWorkspaceShell(makeAuthorityAdmit(aShared), sShared)
    )
    await assert.rejects(
      shellShared.operations.exec('echo shared-fail', repoShared, { onData: () => undefined }),
      cause =>
        cause instanceof Error &&
        '_tag' in cause &&
        cause._tag === 'ShellCommandError' &&
        /shared primary attach disconnected/.test(cause.message)
    )
    const execUsesAfterSharedFail = (await lifecycle.inspect({ cwd: repoShared }))
      .flatMap(v => v.uses)
      .filter(u => u.execution !== undefined)
    assert.equal(execUsesAfterSharedFail.length, 1)
    assert.equal(execUsesAfterSharedFail[0]?.stage, 'quiescent')
    assert.ok(execUsesAfterSharedFail[0]?.reason?.startsWith('launch-failed:'))
    const sharedRetry = await shellShared.operations.exec('echo shared-ok', repoShared, {
      onData: () => undefined,
    })
    assert.equal(sharedRetry.exitCode, 0)
    assert.deepEqual(sharedEvents, [`attach:${repoShared}`, `attach:${repoShared}`, 'exec'])
    await aShared.close()

    const repoStopPreflight = initAuthorityRepo(join(dir, 'ws-shell-repo-stop-preflight'))
    const aStopPreflight = await lifecycle.attach({
      conversation: makeConv('ac-stop-preflight'),
      cwd: repoStopPreflight,
    })
    const upEnteredStop = makeDeferred<void>()
    const upGateStop = makeDeferred<TecaUpResult>()
    let execCallsStop = 0
    const sStopPreflight = makeFakeSession(repoStopPreflight, {
      ensureReady: () => {
        upEnteredStop.resolve()
        return upGateStop.promise
      },
      exec: async () => {
        execCallsStop += 1
        return { exitCode: 0, durationMs: 1, timedOut: false, cancelled: false }
      },
    })
    const shellStopPreflight = await Effect.runPromise(
      makeTecaWorkspaceShell(makeAuthorityAdmit(aStopPreflight), sStopPreflight)
    )
    const pendingStopPreflight = shellStopPreflight.operations.exec(
      'echo never-stop',
      repoStopPreflight,
      { onData: () => undefined }
    )
    await upEnteredStop.promise
    const stopStartedAt = Date.now()
    await Effect.runPromise(shellStopPreflight.stop)
    const stopElapsedMs = Date.now() - stopStartedAt
    assert.ok(
      stopElapsedMs < 1000,
      `expected immediate stop during pre-flight, got ${stopElapsedMs}ms`
    )
    await assert.rejects(pendingStopPreflight, /stopping/)
    upGateStop.resolve(baseUp(repoStopPreflight))
    await Promise.resolve()
    assert.equal(execCallsStop, 0)
    const execUsesAfterStopPreflight = (await lifecycle.inspect({ cwd: repoStopPreflight }))
      .flatMap(v => v.uses)
      .filter(u => u.execution !== undefined)
    assert.equal(execUsesAfterStopPreflight.length, 1)
    assert.equal(execUsesAfterStopPreflight[0]?.stage, 'quiescent')
    assert.ok(execUsesAfterStopPreflight[0]?.reason?.startsWith('launch-failed:'))
    await aStopPreflight.close()
  } finally {
    await lifecycle.close()
  }
}

const makeBoundWorkWorkspace = (
  lifecycle: Awaited<ReturnType<typeof openLifecycle>>,
  attachment: Awaited<ReturnType<Awaited<ReturnType<typeof openLifecycle>>['attach']>>
) => ({
  lifecycle: lifecycle.effect,
  attachment: attachment.effect,
  requestHandoff: () => 'requested' as const,
})

const checkExpandedScope498 = async (dir: string): Promise<void> => {
  const root = join(dir, 'expanded-498')
  mkdirSync(root, { recursive: true })
  const lifecycle = await openLifecycle({ root: join(root, 'authority') })

  try {
    const udsRepo = initAuthorityRepo(join(root, 'ac9-uds-repo'))
    const udsSock = join(root, 'ac9.sock')
    const execReceived = makeDeferred<void>()
    const udsSockets = new Set<Socket>()
    const udsServer = createServer(socket => {
      udsSockets.add(socket)
      socket.once('close', () => udsSockets.delete(socket))
      const decoder = new TecaFrameDecoder()
      socket.on('data', (chunk: Buffer | string) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        for (const frame of decoder.push(bytes)) {
          if (frame.kind !== 'json') continue
          const msg = frame.value as { readonly id?: number; readonly method?: string }
          if (msg.method === 'exec' && msg.id !== undefined) execReceived.resolve()
        }
      })
    })
    await new Promise<void>(resolveListen => {
      udsServer.listen(udsSock, resolveListen)
    })
    try {
      const realSession = makeTecaSession({
        workspace: udsRepo,
        resolveBin: () => '/usr/bin/true',
        runUp: async () => ({
          session: 'ac9-session',
          socketPath: udsSock,
          workspace: udsRepo,
          guestWorkspace: udsRepo,
          image: 'test',
          memoryGB: 2,
          cpuCount: 2,
          outcome: 'started',
          idleTimeoutSeconds: 300,
          boundWorktrees: 0,
          protocolVersion: TECA_PROTOCOL_VERSION,
          capabilities: ['bin-stream/1'],
        }),
      })
      const inFlight = realSession.exec({ argv: ['/bin/bash', '-c', 'sleep 60'], cwd: udsRepo })
      await execReceived.promise
      await realSession.close()
      await assert.rejects(
        inFlight,
        (cause: unknown) => cause instanceof TecaError && cause.disconnected
      )

      const aUds = await lifecycle.attach({
        conversation: makeTestConversation(root, 'ac9-shell'),
        cwd: udsRepo,
      })
      const okSock = join(root, 'ac9-ok.sock')
      const okSockets = new Set<Socket>()
      const okServer = createServer(socket => {
        okSockets.add(socket)
        socket.once('close', () => okSockets.delete(socket))
        const decoder = new TecaFrameDecoder()
        socket.on('data', (chunk: Buffer | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          for (const frame of decoder.push(bytes)) {
            if (frame.kind !== 'json') continue
            const msg = frame.value as { readonly id?: number; readonly method?: string }
            if (msg.method === 'exec' && msg.id !== undefined) {
              socket.write(
                encodeBinaryFrame(BINARY_TAG_STDOUT, msg.id, Buffer.from('uds-ok\n', 'utf8'))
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
        okServer.listen(okSock, resolveListen)
      })
      try {
        const okSession = makeTecaSession({
          workspace: udsRepo,
          resolveBin: () => '/usr/bin/true',
          runUp: async () => ({
            session: 'ac9-ok',
            socketPath: okSock,
            workspace: udsRepo,
            guestWorkspace: udsRepo,
            image: 'test',
            memoryGB: 2,
            cpuCount: 2,
            outcome: 'started',
            idleTimeoutSeconds: 300,
            boundWorktrees: 0,
            protocolVersion: TECA_PROTOCOL_VERSION,
            capabilities: ['bin-stream/1'],
          }),
        })
        const wsShell = await Effect.runPromise(
          makeTecaWorkspaceShell(makeAuthorityAdmit(aUds), okSession)
        )
        const chunks: string[] = []
        const shellRes = await wsShell.operations.exec('echo uds-ok', udsRepo, {
          onData: chunk => chunks.push(chunk.toString('utf8')),
        })
        assert.equal(shellRes.exitCode, 0)
        assert.equal(chunks.join(''), 'uds-ok\n')
        await okSession.close()
      } finally {
        for (const socket of okSockets) socket.destroy()
        await new Promise<void>(resolveClose => {
          okServer.close(() => {
            resolveClose()
          })
        })
      }
      await aUds.close()
    } finally {
      for (const socket of udsSockets) socket.destroy()
      await new Promise<void>(resolveClose => {
        udsServer.close(() => {
          resolveClose()
        })
      })
    }

    const repoAc7Preflight = initAuthorityRepo(join(root, 'ac7-preflight'))
    const aAc7Preflight = await lifecycle.attach({
      conversation: makeTestConversation(root, 'ac7-preflight-conv'),
      cwd: repoAc7Preflight,
    })
    try {
      const sAc7Preflight = makeFakeTecaSession(repoAc7Preflight, join(root, 'unused.sock'), {
        ensureReady: async () => {
          throw new TecaError('preflight boom', { disconnected: true })
        },
      })
      const wAc7Preflight = await Effect.runPromise(
        createWorkOwner({
          dataHome: join(root, 'ac7-preflight-data'),
          cwd: repoAc7Preflight,
          sessionId: 'ac7-preflight-conv',
          profile: 'default',
          workspace: makeBoundWorkWorkspace(lifecycle, aAc7Preflight),
          sandbox: sAc7Preflight,
        })
      )
      try {
        await assert.rejects(
          Effect.runPromise(
            wAc7Preflight.owner.startProcess({ taskId: 'pf-fail', command: 'echo never' })
          ),
          /preflight boom/
        )
        const pfUses = (await lifecycle.inspect({ cwd: repoAc7Preflight }))
          .flatMap(v => v.uses)
          .filter(u => u.execution !== undefined)
        assert.equal(pfUses.length, 1)
        assert.equal(pfUses[0]?.stage, 'quiescent')
        assert.ok(pfUses[0]?.reason?.startsWith('launch-failed:'))
      } finally {
        await Effect.runPromise(wAc7Preflight.dispose())
      }
    } finally {
      await aAc7Preflight.close()
    }

    const repoAc7Drop = initAuthorityRepo(join(root, 'ac7-drop'))
    const aAc7Drop = await lifecycle.attach({
      conversation: makeTestConversation(root, 'ac7-drop-conv'),
      cwd: repoAc7Drop,
    })
    try {
      const dropEntered = makeDeferred<void>()
      const dropGate = makeDeferred<never>()
      const sAc7Drop = makeFakeTecaSession(repoAc7Drop, join(root, 'unused.sock'), {
        exec: () => {
          dropEntered.resolve()
          return dropGate.promise
        },
      })
      const wAc7Drop = await Effect.runPromise(
        createWorkOwner({
          dataHome: join(root, 'ac7-drop-data'),
          cwd: repoAc7Drop,
          sessionId: 'ac7-drop-conv',
          profile: 'default',
          workspace: makeBoundWorkWorkspace(lifecycle, aAc7Drop),
          sandbox: sAc7Drop,
        })
      )
      try {
        const dropRun = await Effect.runPromise(
          wAc7Drop.owner.startProcess({ taskId: 'mid-drop', command: 'sleep 10' })
        )
        await dropEntered.promise
        dropGate.reject(new TecaError('socket vanished', { disconnected: true }))
        await waitUntil(
          'sandbox disconnect reaches unknown',
          async () => (await Effect.runPromise(wAc7Drop.owner.inspect(dropRun.id))).status,
          status => status === 'unknown',
          { attempts: 50, intervalMs: 20 }
        )
        const dropUses = (await lifecycle.inspect({ cwd: repoAc7Drop }))
          .flatMap(v => v.uses)
          .filter(u => u.execution !== undefined)
        assert.ok(dropUses.some(u => u.stage === 'unknown'))
      } finally {
        await Effect.runPromise(wAc7Drop.dispose())
      }
    } finally {
      await aAc7Drop.close()
    }

    const primaryAc7Wt = initAuthorityRepo(join(root, 'ac7-primary'))
    const nonPrimaryAc7Wt = initAuthorityRepo(join(root, 'ac7-non-primary'))
    const aAc7Wt = await lifecycle.attach({
      conversation: makeTestConversation(root, 'ac7-wt-conv'),
      cwd: nonPrimaryAc7Wt,
    })
    try {
      const wtEvents: string[] = []
      const sAc7Wt = makeFakeTecaSession(primaryAc7Wt, join(root, 'unused.sock'), {
        attachWorktree: async workspace => {
          wtEvents.push(`attach:${workspace}`)
          return { workspace, guestPath: workspace, isPrimary: false, durationMs: 1 }
        },
        detachWorktree: async workspace => {
          wtEvents.push(`detach:${workspace}`)
          return { workspace, detached: true }
        },
      })
      const wAc7Wt = await Effect.runPromise(
        createWorkOwner({
          dataHome: join(root, 'ac7-wt-data'),
          cwd: nonPrimaryAc7Wt,
          sessionId: 'ac7-wt-conv',
          profile: 'default',
          workspace: makeBoundWorkWorkspace(lifecycle, aAc7Wt),
          sandbox: sAc7Wt,
        })
      )
      try {
        const wtRun = await Effect.runPromise(
          wAc7Wt.owner.startProcess({ taskId: 'wt-run', command: 'echo ok' })
        )
        await waitUntil(
          'non-primary sandbox process completes',
          async () => (await Effect.runPromise(wAc7Wt.owner.inspect(wtRun.id))).status,
          status => status === 'completed',
          { attempts: 50, intervalMs: 20 }
        )
        assert.deepEqual(wtEvents, [`attach:${nonPrimaryAc7Wt}`])
      } finally {
        await Effect.runPromise(wAc7Wt.dispose())
      }
    } finally {
      await aAc7Wt.close()
    }

    const repoAc7Replace = initAuthorityRepo(join(root, 'ac7-replace'))
    const backupAc7Replace = `${repoAc7Replace}.bak`
    const aAc7Replace = await lifecycle.attach({
      conversation: makeTestConversation(root, 'ac7-replace-conv'),
      cwd: repoAc7Replace,
    })
    try {
      const sAc7Replace = makeFakeTecaSession(repoAc7Replace, join(root, 'unused.sock'), {
        ensureReady: async () => {
          renameSync(repoAc7Replace, backupAc7Replace)
          symlinkSync(backupAc7Replace, repoAc7Replace)
          throw new TecaError('replace-during-preflight', { disconnected: true })
        },
      })
      const wAc7Replace = await Effect.runPromise(
        createWorkOwner({
          dataHome: join(root, 'ac7-replace-data'),
          cwd: repoAc7Replace,
          sessionId: 'ac7-replace-conv',
          profile: 'default',
          workspace: makeBoundWorkWorkspace(lifecycle, aAc7Replace),
          sandbox: sAc7Replace,
        })
      )
      try {
        await assert.rejects(
          Effect.runPromise(
            wAc7Replace.owner.startProcess({
              taskId: 'replaced-preflight',
              command: 'echo never',
            })
          ),
          /replace-during-preflight/
        )
        const replaceTaskId = aAc7Replace.binding.taskId
        assert.ok(replaceTaskId !== undefined)
        const replaceUses = (await lifecycle.inspect({ taskId: replaceTaskId }))
          .flatMap(v => v.uses)
          .filter(u => u.execution !== undefined)
        assert.ok(replaceUses.some(u => u.stage === 'unknown'))
      } finally {
        await Effect.runPromise(wAc7Replace.dispose())
      }
    } finally {
      await aAc7Replace.close()
    }

    const ac8Dir = join(root, 'ac8-tracker')
    mkdirSync(ac8Dir, { recursive: true })
    const tracker = makeChildProcessTracker()
    const execEnteredAc8 = makeDeferred<void>()
    let abortSeenAc8 = false
    let failDisconnectAc8 = false
    const sAc8 = makeFakeTecaSession(ac8Dir, join(root, 'unused.sock'), {
      exec: async (_params, handlers) => {
        if (failDisconnectAc8) throw new TecaError('child-disconnect', { disconnected: true })
        execEnteredAc8.resolve()
        return await new Promise((resolveExec, rejectExec) => {
          handlers?.signal?.addEventListener(
            'abort',
            () => {
              abortSeenAc8 = true
              rejectExec(new Error('aborted'))
            },
            { once: true }
          )
        })
      },
    })
    tracker.bindSandbox(sAc8)
    const pendingAc8 = tracker.operations.exec('sleep 30', ac8Dir, { onData: () => undefined })
    await execEnteredAc8.promise
    const activeSnap = await Effect.runPromise(tracker.snapshot)
    assert.equal(activeSnap.sandboxActive, 1)
    assert.equal(activeSnap.sandboxDisconnected, undefined)
    tracker.stopNew()
    await assert.rejects(pendingAc8, /aborted/)
    assert.equal(abortSeenAc8, true)
    const settledSnap = await Effect.runPromise(tracker.snapshot)
    assert.equal(settledSnap.sandboxActive, undefined)

    const trackerDisconnect = makeChildProcessTracker()
    failDisconnectAc8 = true
    trackerDisconnect.bindSandbox(sAc8)
    await assert.rejects(
      trackerDisconnect.operations.exec('echo drop', ac8Dir, { onData: () => undefined }),
      /child-disconnect/
    )
    const discSnap = await Effect.runPromise(trackerDisconnect.snapshot)
    assert.equal(discSnap.sandboxDisconnected, true)

    const extHandlers = new Map<string, (event: unknown) => unknown>()
    const nativeWritesAc8 = makeNativeWrites({
      runPromise: Effect.runPromise,
      onError: () => undefined,
    })
    const ac8Repo = initAuthorityRepo(join(root, 'ac8-child-ws'))
    const aAc8 = await lifecycle.attach({
      conversation: makeTestConversation(root, 'ac8-child-ws-conv'),
      cwd: ac8Repo,
    })
    try {
      const authAc8 = await Effect.runPromise(
        aAc8.effect.authorize({ kind: 'write', cwd: ac8Repo })
      )
      if (authAc8.kind !== 'ready') throw new Error(`expected ready grant, got ${authAc8.kind}`)
      const grantAc8: WorkspaceGrant = authAc8.grant
      const extFactory = childWorkspaceExtension(
        grantAc8,
        join(root, 'authority'),
        nativeWritesAc8,
        () => Effect.void
      )
      void extFactory({
        on: (event: string, handler: (payload: unknown) => unknown) => {
          extHandlers.set(event, handler)
        },
        getAllTools: () => [{ name: 'write', sourceInfo: { source: 'sdk', path: '<sdk:write>' } }],
      } as never)
      const toolCallHandler = extHandlers.get('tool_call')
      const toolEndHandler = extHandlers.get('tool_execution_end')
      assert.ok(toolCallHandler !== undefined)
      assert.ok(toolEndHandler !== undefined)
      assert.equal(extHandlers.get('tool_result'), undefined)
      const callRes1 = await toolCallHandler({
        toolCallId: 'w-abort-1',
        toolName: 'write',
        input: { path: 'a.txt' },
      })
      assert.equal(callRes1, undefined)
      assert.equal(nativeWritesAc8.has('w-abort-1'), true)
      await toolEndHandler({ toolCallId: 'w-abort-1' })
      assert.equal(nativeWritesAc8.has('w-abort-1'), false)
      const callRes2 = await toolCallHandler({
        toolCallId: 'w-abort-2',
        toolName: 'write',
        input: { path: 'a.txt' },
      })
      assert.equal(callRes2, undefined)
      assert.equal(nativeWritesAc8.has('w-abort-2'), true)
      await toolEndHandler({ toolCallId: 'w-abort-2' })
      assert.equal(nativeWritesAc8.has('w-abort-2'), false)
      await Effect.runPromise(nativeWritesAc8.settle)
    } finally {
      await aAc8.close()
    }

    const ac8Primary = join(root, 'ac8-primary')
    const ac8Checkout = join(root, 'ac8-checkout')
    const ac8CheckoutSub = join(ac8Checkout, 'packages', 'sub')
    mkdirSync(ac8Primary, { recursive: true })
    mkdirSync(ac8CheckoutSub, { recursive: true })
    const ac8Attached: string[] = []
    const ac8SubSession = makeFakeTecaSession(ac8Primary, join(root, 'unused.sock'), {
      attachWorktree: async workspace => {
        ac8Attached.push(workspace)
        return { workspace, guestPath: workspace, isPrimary: false, durationMs: 1 }
      },
    })
    const ac8SubTracker = makeChildProcessTracker()
    ac8SubTracker.bindSandbox(ac8SubSession, ac8Checkout)
    await ac8SubTracker.operations.exec('echo sub', ac8CheckoutSub, { onData: () => undefined })
    assert.deepEqual(ac8Attached, [realpathSync.native(ac8Checkout)])

    const ac10Repo = initAuthorityRepo(join(root, 'ac10-repo'))
    const aAc10 = await lifecycle.attach({
      conversation: makeTestConversation(root, 'ac10-conv'),
      cwd: ac10Repo,
    })
    try {
      const fakeStateAc10 = {
        activeAttachment: aAc10.effect,
        currentContext: { hasUI: false } as never,
        isBlocked: () => false,
        blockedNow: (action: string) => `blocked: ${action}`,
      }
      const pendingShellsAc10 = makePendingShellQueue(fakeStateAc10 as never)
      const authorizerAc10 = makeShellAuthorizer(fakeStateAc10 as never, pendingShellsAc10)
      const authAdmitAc10 = (cwd: string, executionOf: ShellExecutionOf) =>
        authorizerAc10(cwd, executionOf)
      const shellAc10 = await Effect.runPromise(
        makeTecaWorkspaceShell(
          authAdmitAc10,
          makeFakeTecaSession(ac10Repo, join(root, 'unused.sock'), {
            exec: async () => ({
              exitCode: 0,
              durationMs: 1,
              timedOut: false,
              cancelled: false,
            }),
          })
        )
      )
      const fakePiApi = {
        createBashToolDefinition: (
          _cwd: string,
          opts?: {
            readonly operations?: {
              exec: (
                cmd: string,
                cwd: string,
                options: { onData: (chunk: Buffer) => void; signal?: AbortSignal }
              ) => Promise<{ exitCode: number }>
            }
          }
        ) => ({
          name: 'bash',
          label: 'bash',
          description: 'bash',
          parameters: { type: 'object', properties: { command: { type: 'string' } } } as never,
          execute: async (_id: string, params: { command: string }, signal?: AbortSignal) => {
            const ops = opts?.operations
            assert.ok(ops !== undefined)
            const res = await ops.exec(params.command, ac10Repo, {
              onData: () => undefined,
              signal,
            })
            return {
              content: [{ type: 'text' as const, text: `exit:${res.exitCode}` }],
              details: {},
            }
          },
        }),
      }
      const approval1Entered = makeDeferred<void>()
      const approval1Gate = makeDeferred<{ readonly approved: boolean; readonly reason?: string }>()
      let approvalCalls = 0
      const bashToolAc10 = createDevBashToolDefinition(fakePiApi as never, ac10Repo, {
        operations: shellAc10.operations,
        host: {
          operations: shellAc10.operations,
          approve: async cmd => {
            approvalCalls += 1
            if (cmd === 'host-1') {
              approval1Entered.resolve()
              return await approval1Gate.promise
            }
            return { approved: true }
          },
        },
      })
      const hostExec = {
        sessionId: aAc10.effect.binding.conversation.sessionId,
        taskKey: aAc10.effect.binding.taskId ?? ('t-1' as never),
        attemptId: 'att-host-1' as never,
        generation: 'g-1' as never,
        logs: join(root, 'host1.log'),
      }
      const normalExec = {
        sessionId: aAc10.effect.binding.conversation.sessionId,
        taskKey: aAc10.effect.binding.taskId ?? ('t-1' as never),
        attemptId: 'att-normal-2' as never,
        generation: 'g-1' as never,
        logs: join(root, 'normal2.log'),
      }
      const hostAdmit1 = await Effect.runPromise(
        aAc10.effect.authorize({
          kind: 'write',
          cwd: ac10Repo,
          scoped: { kind: 'opaque', execution: hostExec, cwd: ac10Repo },
        })
      )
      const normalAdmit2 = await Effect.runPromise(
        aAc10.effect.authorize({
          kind: 'write',
          cwd: ac10Repo,
          scoped: { kind: 'opaque', execution: normalExec, cwd: ac10Repo },
        })
      )
      assert.equal(hostAdmit1.kind, 'ready')
      assert.equal(normalAdmit2.kind, 'ready')
      if (hostAdmit1.kind === 'ready' && normalAdmit2.kind === 'ready') {
        const hostGrant = hostAdmit1.scoped
        const normalGrant = normalAdmit2.scoped
        if (hostGrant !== undefined && hostGrant.kind === 'ready') {
          pendingShellsAc10.push({
            toolCallId: 'call-host-1',
            rawCwd: ac10Repo,
            cwd: ac10Repo,
            attachment: aAc10.effect,
            execution: hostExec,
            grant: hostGrant.grant,
          })
        }
        if (normalGrant !== undefined && normalGrant.kind === 'ready') {
          pendingShellsAc10.push({
            toolCallId: 'call-normal-2',
            rawCwd: ac10Repo,
            cwd: ac10Repo,
            attachment: aAc10.effect,
            execution: normalExec,
            grant: normalGrant.grant,
          })
        }
      }
      const call1 = bashToolAc10.execute(
        'call-host-1',
        { command: 'host-1', host: true } as never,
        undefined,
        undefined,
        { cwd: ac10Repo } as never
      )
      await approval1Entered.promise
      const call2Abort = new AbortController()
      const call2Queued = bashToolAc10.execute(
        'call-host-2',
        { command: 'host-2', host: true } as never,
        call2Abort.signal,
        undefined,
        { cwd: ac10Repo } as never
      )
      call2Abort.abort()
      await assert.rejects(call2Queued, /cancelled/)
      assert.equal(approvalCalls, 1)
      const callNormal = bashToolAc10.execute(
        'call-normal-2',
        { command: 'normal-cmd' } as never,
        undefined,
        undefined,
        { cwd: ac10Repo } as never
      )
      await callNormal
      assert.equal(pendingShellsAc10.hasAny(), true)
      const midUsesAc10 = (await lifecycle.inspect({ cwd: ac10Repo })).flatMap(v => v.uses)
      const normalUseAc10 = midUsesAc10.find(u => u.execution?.attemptId === 'att-normal-2')
      const hostUseAc10 = midUsesAc10.find(u => u.execution?.attemptId === 'att-host-1')
      assert.equal(normalUseAc10?.stage, 'quiescent')
      assert.equal(hostUseAc10?.stage, 'authorized')
      assert.equal(pendingShellsAc10.consume(aAc10.effect, ac10Repo), undefined)
      assert.equal(pendingShellsAc10.hasAny(), true)
      approval1Gate.resolve({ approved: true })
      await call1
      assert.equal(pendingShellsAc10.hasAny(), false)

      let blockedAc10 = false
      const blockedStateAc10 = {
        ...fakeStateAc10,
        isBlocked: () => blockedAc10,
      }
      const blockedAuthorizerAc10 = makeShellAuthorizer(
        blockedStateAc10 as never,
        pendingShellsAc10
      )
      const blockedShellAc10 = await Effect.runPromise(
        makeTecaWorkspaceShell(
          (cwd, executionOf) => blockedAuthorizerAc10(cwd, executionOf),
          makeFakeTecaSession(ac10Repo, join(root, 'unused.sock'), {
            exec: async () => {
              throw new Error('blocked shell must not execute')
            },
          })
        )
      )
      const blockedApprovalEntered = makeDeferred<void>()
      const blockedApprovalGate = makeDeferred<{
        readonly approved: boolean
        readonly reason?: string
      }>()
      const blockedBashTool = createDevBashToolDefinition(fakePiApi as never, ac10Repo, {
        operations: blockedShellAc10.operations,
        host: {
          operations: blockedShellAc10.operations,
          approve: async () => {
            blockedApprovalEntered.resolve()
            return await blockedApprovalGate.promise
          },
        },
      })
      const blockedCall = blockedBashTool.execute(
        'call-host-blocked',
        { command: 'host-blocked', host: true } as never,
        undefined,
        undefined,
        { cwd: ac10Repo } as never
      )
      await blockedApprovalEntered.promise
      blockedAc10 = true
      blockedApprovalGate.resolve({ approved: true })
      await assert.rejects(blockedCall, /blocked: the command did not run/)
    } finally {
      await aAc10.close()
    }

    const primaryAc11 = join(root, 'ac11-primary')
    const subAc11 = join(primaryAc11, 'packages', 'app')
    const otherAc11 = join(root, 'ac11-other')
    mkdirSync(subAc11, { recursive: true })
    mkdirSync(otherAc11, { recursive: true })
    const ac11Calls: string[] = []
    const ac11Identity = { sessionId: 'ac11', sessionFile: join(root, 'ac11.jsonl') }
    const ac11SubAttachment = {
      binding: { cwd: subAc11, checkout: primaryAc11, conversation: ac11Identity },
    } as unknown as WorkspaceAttachment
    const ac11OtherAttachment = {
      binding: { cwd: otherAc11, checkout: otherAc11, conversation: ac11Identity },
    } as unknown as WorkspaceAttachment
    const ac11Runtime = makeHostRuntime(
      {
        dataHome: root,
        activeAttachment: ac11SubAttachment,
        activeConversation: ac11Identity,
        activeManager: undefined,
        runtime: undefined,
        replacement: undefined,
        hold: 'none',
        pending: undefined,
        sandbox: {
          primaryWorkspace: realpathSync.native(primaryAc11),
          invalidateDirtyPaths: () => undefined,
          attachWorktree: async (ws: string) => {
            ac11Calls.push(`attach:${ws}`)
            return { workspace: ws, guestPath: ws, isPrimary: false, durationMs: 0 }
          },
          detachWorktree: async (ws: string) => {
            ac11Calls.push(`detach:${ws}`)
            return { workspace: ws, detached: true }
          },
        },
        closeAttachmentOnce: () => Effect.void,
      } as never,
      {
        settleNativeWrites: Effect.void,
        stopShell: Effect.void,
        settleAllPendingShells: Effect.void,
      }
    )
    await Effect.runPromise(ac11Runtime.commitRuntime(ac11OtherAttachment))
    assert.deepEqual(ac11Calls, [])

    const primaryLinkAc11 = join(root, 'ac11-primary-link')
    symlinkSync(primaryAc11, primaryLinkAc11)
    const ac11LinkCalls: string[] = []
    const ac11LinkSession = makeFakeTecaSession(primaryLinkAc11, join(root, 'unused.sock'), {
      attachWorktree: async workspace => {
        ac11LinkCalls.push(workspace)
        return { workspace, guestPath: workspace, isPrimary: false, durationMs: 1 }
      },
    })
    await prepareTecaExec(ac11LinkSession, subAc11, undefined)
    assert.deepEqual(ac11LinkCalls, [])

    const ac13AuthRoot = join(root, 'ac13-auth')
    const ac13Repo = join(root, 'ac13-repo')
    const ac13Sub = join(ac13Repo, 'packages', 'app')
    const ac13DataHome = join(root, 'ac13-data')
    mkdirSync(ac13Sub, { recursive: true })
    mkdirSync(ac13DataHome, { recursive: true })
    execFileSync('git', ['init', '-q', ac13Repo])
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ac13Repo })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ac13Repo })
    writeFileSync(join(ac13Repo, 'README.md'), 'ac13\n')
    execFileSync('git', ['add', '.'], { cwd: ac13Repo })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: ac13Repo })
    const ac13Lifecycle = await openLifecycle({ root: ac13AuthRoot })
    try {
      const ac13SessionFile = join(ac13DataHome, 'ac13.jsonl')
      writeFileSync(ac13SessionFile, '')
      const ac13Attachment = await ac13Lifecycle.attach({
        conversation: {
          sessionId: 'ac13-session',
          sessionFile: ac13SessionFile,
          dataHome: ac13DataHome,
        },
        cwd: ac13Sub,
      })
      const realAc13Repo = realpathSync.native(ac13Repo)
      const realAc13Sub = realpathSync.native(ac13Sub)
      assert.equal(ac13Attachment.binding.checkout, realAc13Repo)
      assert.equal(ac13Attachment.binding.cwd, realAc13Sub)
      const isolated = await ac13Attachment.isolate()
      assert.equal(isolated.kind, 'handoff')
      assert.equal(isolated.handoff.from.checkout, realAc13Repo)
      await ac13Attachment.handoff(isolated.handoff, async () => 'confirmed')
      assert.equal(ac13Attachment.binding.checkout, isolated.handoff.target.checkout)
      assert.notEqual(ac13Attachment.binding.checkout, realAc13Repo)
      await ac13Attachment.close()
      const ac13Resumed = await ac13Lifecycle.attach({
        conversation: {
          sessionId: 'ac13-session',
          sessionFile: ac13SessionFile,
          dataHome: ac13DataHome,
        },
        cwd: ac13Sub,
      })
      assert.equal(ac13Resumed.binding.checkout, isolated.handoff.target.checkout)
      await ac13Resumed.close()
      const ac13Db = new DatabaseSync(join(ac13AuthRoot, 'authority.sqlite'), { readOnly: true })
      try {
        const bindingPayloads = ac13Db.prepare('SELECT payload FROM bindings').all() as {
          readonly payload: string
        }[]
        assert.ok(bindingPayloads.length > 0)
        for (const row of bindingPayloads) {
          const parsed = JSON.parse(row.payload) as Record<string, unknown>
          assert.equal('checkout' in parsed, false)
        }
      } finally {
        ac13Db.close()
      }
    } finally {
      await ac13Lifecycle.close()
    }

    const ac14Primary = join(root, 'ac14-primary')
    const ac14Sibling = join(root, 'ac14-sibling')
    const ac14SubA = join(ac14Sibling, 'pkg-a')
    const ac14SubB = join(ac14Sibling, 'pkg-b')
    const ac14Other = join(root, 'ac14-other')
    mkdirSync(ac14Primary, { recursive: true })
    mkdirSync(ac14SubA, { recursive: true })
    mkdirSync(ac14SubB, { recursive: true })
    mkdirSync(ac14Other, { recursive: true })
    const ac14SessionFile = join(root, 'ac14.jsonl')
    writeFileSync(ac14SessionFile, '')
    const ac14Identity = { sessionId: 'ac14', sessionFile: ac14SessionFile }
    const ac14Events: string[] = []
    const ac14AttA = {
      binding: { cwd: ac14SubA, checkout: ac14Sibling, conversation: ac14Identity },
    } as unknown as WorkspaceAttachment
    const ac14AttB = {
      binding: { cwd: ac14SubB, checkout: ac14Sibling, conversation: ac14Identity },
    } as unknown as WorkspaceAttachment
    const ac14AttOther = {
      binding: { cwd: ac14Other, checkout: ac14Other, conversation: ac14Identity },
    } as unknown as WorkspaceAttachment
    const ac14State = {
      dataHome: root,
      authority: {
        attach: () => Effect.succeed(ac14AttA),
      },
      activeAttachment: ac14AttOther,
      activeConversation: { sessionId: 'ac14-initial', sessionFile: join(root, 'ac14-init.jsonl') },
      activeManager: undefined,
      runtime: undefined,
      replacement: undefined,
      hold: undefined,
      pending: undefined,
      pendingReopen: undefined,
      openSessionManager: () =>
        ({
          getSessionId: () => ac14Identity.sessionId,
          getSessionFile: () => ac14SessionFile,
          getCwd: () => ac14SubA,
          getEntries: () => [],
        }) as never,
      sandbox: {
        primaryWorkspace: realpathSync.native(ac14Primary),
        attachWorktree: async (ws: string) => {
          ac14Events.push(`attach:${ws}`)
          return { workspace: ws, guestPath: ws, isPrimary: false, durationMs: 0 }
        },
        invalidateDirtyPaths: (ws?: string) => {
          ac14Events.push(`invalidate:${ws ?? ''}`)
        },
        detachWorktree: async (ws: string) => {
          ac14Events.push(`detach:${ws}`)
          return { workspace: ws, detached: true }
        },
      },
      closeAttachmentOnce: () => Effect.void,
      blockForReplacement: () => undefined,
      settleReplacement: () => undefined,
      runDeferred: () => undefined,
    }
    const ac14Runtime = makeHostRuntime(ac14State as never, {
      settleNativeWrites: Effect.void,
      stopShell: Effect.void,
      settleAllPendingShells: Effect.void,
    })
    await Effect.runPromise(
      ac14Runtime.prepareRuntime({
        sessionManager: {
          getSessionId: () => ac14Identity.sessionId,
          getSessionFile: () => ac14SessionFile,
          getCwd: () => ac14SubA,
          getEntries: () => [],
        } as never,
        cwd: ac14SubA,
      })
    )
    assert.deepEqual(ac14Events, [`attach:${ac14Sibling}`])
    ac14Events.length = 0
    ac14State.activeAttachment = ac14AttA
    await Effect.runPromise(ac14Runtime.commitRuntime(ac14AttB))
    assert.deepEqual(ac14Events, [])
    await Effect.runPromise(ac14Runtime.commitRuntime(ac14AttOther))
    assert.deepEqual(ac14Events, [`invalidate:${ac14Sibling}`, `detach:${ac14Sibling}`])

    const ac15Auth = join(root, 'ac15-auth')
    const ac15Repo = realpathSync.native(ac13Repo)
    const ac15Sub = join(ac15Repo, 'packages', 'app')
    const ac15Foreign = join(root, 'ac15-foreign')
    mkdirSync(ac15Foreign, { recursive: true })
    execFileSync('git', ['init', '-q', ac15Foreign])
    const realAc15Foreign = realpathSync.native(ac15Foreign)
    const ac15SockPath = join(root, 'ac15-teca.sock')
    const ac15Server = await startMockTecaServer(ac15SockPath, {
      binary: true,
      capabilities: ['dirty-paths-safe/1'],
    })
    const ac15Session = makeTecaSession({
      workspace: ac15Repo,
      resolveBin: () => '/usr/bin/true',
      runUp: async () => ({
        session: 'ac15',
        socketPath: ac15SockPath,
        workspace: ac15Repo,
        guestWorkspace: ac15Repo,
        image: 'golden',
        memoryGB: 4,
        cpuCount: 4,
        pid: 123,
        outcome: 'reused',
        idleTimeoutSeconds: 300,
        boundWorktrees: 1,
      }),
    })
    try {
      const ac15Grant: WorkspaceGrant = {
        namespaceId: ac15Repo as WorkspaceGrant['namespaceId'],
        repositoryId: ac15Repo as WorkspaceGrant['repositoryId'],
        workspaceId: ac15Repo as WorkspaceGrant['workspaceId'],
        useId: ac15Repo as WorkspaceGrant['useId'],
        revision: 0,
        cwd: ac15Sub,
        checkout: ac15Repo,
        access: 'write',
        origin: 'pre-existing',
      }
      const ac15Shell = await Effect.runPromise(
        makeTecaWorkspaceShell(
          () =>
            Effect.succeed({
              attachment: {
                reportExecution: () => Effect.succeed({}),
              } as unknown as WorkspaceAttachment,
              execution: {
                sessionId: 'ac15',
                taskKey: 'ac15',
                attemptId: '1',
                generation: '1',
              },
              scoped: { kind: 'ready', grant: ac15Grant },
            }),
          ac15Session
        )
      )
      const ac15Completed: { readonly path: string; readonly checkout: string | undefined }[] = []
      const ac15Writes = makeNativeWrites({
        runPromise: Effect.runPromise,
        onError: message => {
          throw new Error(message)
        },
        onWriteComplete: (path, checkout) => {
          ac15Completed.push({ path, checkout })
          ac15Session.recordDirtyPath(checkout ?? ac15Repo, path)
        },
      })
      const ac15Scope = { checkout: ac15Repo, authorityRoot: ac15Auth }
      await ac15Shell.operations.exec('echo baseline', ac15Sub, {
        onData: () => undefined,
      })
      const ac15Readme = join(ac15Repo, 'README.md')
      const ac15SubFile = join(ac15Sub, 'index.ts')
      const ac15Dest = classifyWriteDestination(ac15Scope, ac15Sub, ac15Readme)
      const ac15SubDest = classifyWriteDestination(ac15Scope, ac15Sub, ac15SubFile)
      await Effect.runPromise(
        ac15Writes.admit({
          toolCallId: 'ac15-1',
          scope: ac15Scope,
          destination: ac15Dest,
          lifecycle: { kind: 'local', validate: Effect.void },
        })
      )
      await ac15Writes.writeOperations.writeFile(ac15Readme, 'updated\n')
      await Effect.runPromise(ac15Writes.finish('ac15-1'))
      await Effect.runPromise(
        ac15Writes.admit({
          toolCallId: 'ac15-2',
          scope: ac15Scope,
          destination: ac15SubDest,
          lifecycle: { kind: 'local', validate: Effect.void },
        })
      )
      await ac15Writes.writeOperations.writeFile(ac15SubFile, 'export const a = 1\n')
      await Effect.runPromise(ac15Writes.finish('ac15-2'))
      await ac15Shell.operations.exec('echo after-writes', ac15Sub, {
        onData: () => undefined,
      })
      const secondDirty = ac15Server.execParams[1]?.dirtyPaths as string[] | undefined
      assert.deepEqual([...(secondDirty ?? [])].toSorted(), ['README.md', 'packages/app/index.ts'])
      assert.equal(ac15Server.execParams[1]?.workspace, ac15Repo)

      const ac15ForeignFile = join(realAc15Foreign, 'f.txt')
      const ac15ForeignDest = classifyWriteDestination(ac15Scope, ac15Sub, ac15ForeignFile)
      assert.equal(ac15ForeignDest.kind, 'foreign')
      await Effect.runPromise(
        ac15Writes.admit({
          toolCallId: 'ac15-3',
          scope: ac15Scope,
          destination: ac15ForeignDest,
          lifecycle: { kind: 'local', validate: Effect.void },
        })
      )
      await ac15Writes.writeOperations.writeFile(ac15ForeignFile, 'foreign\n')
      await Effect.runPromise(ac15Writes.finish('ac15-3'))
      assert.deepEqual(ac15Completed, [
        { path: ac15Readme, checkout: ac15Repo },
        { path: ac15SubFile, checkout: ac15Repo },
        { path: ac15ForeignFile, checkout: realAc15Foreign },
      ])
      await ac15Session.close()
    } finally {
      await ac15Server.close()
    }
  } finally {
    await lifecycle.close()
  }
}

const sandboxDir = mkdtempSync(join(tmpdir(), 'dev-teca-test-'))
try {
  checkFraming()
  await checkTecaClientContracts(sandboxDir)
  checkResolveBin(sandboxDir)
  await checkManagedTecaReleaseSync(sandboxDir)
  checkHints()
  checkAppleProjectMarkersAndGuidance(sandboxDir)
  checkDoctorJsonParsing()
  await checkBashToolSandboxHint()
  await checkHostBashApproval(sandboxDir)
  checkStructuredErrors()
  checkBroadNonGitRoots()
  checkCodemodeHint()
  await checkCliArgs()
  await checkSessionAndShell(sandboxDir)
  await checkTecaWorkspaceShellAuthority(sandboxDir)
  await checkExpandedScope498(sandboxDir)
  await checkProtocolAndSecurity(sandboxDir)
  await checkSharedMultiRepoLifecycle(sandboxDir)
  await checkOptionD3PreviewDiscovery(sandboxDir)
  await checkSevenSurgicalFixes(sandboxDir)
  console.log('teca sandbox checks passed')
} finally {
  rmSync(sandboxDir, { recursive: true, force: true })
}
