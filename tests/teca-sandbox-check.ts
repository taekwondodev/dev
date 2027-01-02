import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createServer, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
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
  BINARY_TAG_STDERR,
  BINARY_TAG_STDOUT,
  encodeBinaryFrame,
  encodeJsonFrame,
  formatTecaFailure,
  hasAppleProjectMarkers,
  makeTecaSession,
  parseTecaDoctorJson,
  parseTecaUpErrorJson,
  resolveTecaBin,
  TECA_PROTOCOL_VERSION,
  TecaError,
  TecaFrameDecoder,
  type TecaUpResult,
} from '../src/core/teca-client.ts'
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
import { workResultText } from '../src/work/model-text.ts'
import { summarize } from '../src/work/actions.ts'
import { LeadWorkInputSchema, workResultOutputSchema } from '../src/work/tool-schema.ts'
import { makeHostRuntime } from '../src/workspace/host/runtime.ts'
import type {
  WorkspaceAttachment,
  WorkspaceExecutionFact,
  WorkspaceGrant,
} from '../src/workspace/domain.ts'
import {
  classifyTecaFailure,
  GIT_HOST_ONLY_HINT,
  makeTecaLocalQuietShell,
  makeTecaWorkspaceShell,
  OFFLINE_EGRESS_HINT,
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
    () => resolveTecaBin({ PATH: `.${pathDir.length > 0 ? ':relative-dir' : ''}` }, '/nope'),
    /--yolo/
  )
  assert.throws(() => resolveTecaBin({ PATH: join(dir, 'dir-as-bin') }, '/nope'), /--yolo/)
  assert.throws(
    () => resolveTecaBin({ TECA_BIN: join(dir, 'missing'), PATH: '' }, '/nope'),
    /--yolo/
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
  assert.equal(validateArchiveEntries('teca\nsandboxd\n'), true)
  assert.equal(validateArchiveEntries('sandboxd\nteca\n'), true)
  assert.equal(validateArchiveEntries('sandboxd\nteca\nteca-git-shim\n'), true)
  assert.equal(validateArchiveEntries('teca-git-shim\nteca\nsandboxd\n'), true)
  assert.equal(validateArchiveEntries('teca\n'), false)
  assert.equal(validateArchiveEntries('teca\nteca-git-shim\n'), false)
  assert.equal(validateArchiveEntries('../teca\nsandboxd\n'), false)
  assert.equal(validateArchiveEntries('../teca\nsandboxd\nteca-git-shim\n'), false)
  assert.equal(validateArchiveEntries('teca\nsandboxd\nextra\n'), false)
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
    options?: { readonly tamperSum?: boolean; readonly includeGitShim?: boolean }
  ): void => {
    const stage = join(releaseStore, `stage-${tag}`)
    const out = join(releaseStore, tag)
    mkdirSync(stage, { recursive: true })
    mkdirSync(out, { recursive: true })
    writeFileSync(join(stage, 'teca'), `#!/bin/sh\necho "teca ${bodyVersion} (teca-rpc/1)"\n`)
    writeFileSync(join(stage, 'sandboxd'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(stage, 'teca'), 0o755)
    chmodSync(join(stage, 'sandboxd'), 0o755)
    const files = ['teca', 'sandboxd']
    if (options?.includeGitShim === true) {
      writeFileSync(
        join(stage, 'teca-git-shim'),
        `#!/bin/sh\necho "teca-git-shim ${bodyVersion}"\n`
      )
      chmodSync(join(stage, 'teca-git-shim'), 0o755)
      files.push('teca-git-shim')
    }
    const tarball = join(out, TECA_RELEASE_ASSET)
    execFileSync('tar', ['-czf', tarball, '-C', stage, ...files], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    })
    const sum =
      options?.tamperSum === true
        ? '0'.repeat(64)
        : createHash('sha256').update(readFileSync(tarball)).digest('hex')
    writeFileSync(join(out, TECA_RELEASE_SUMS), `${sum}  ${TECA_RELEASE_ASSET}\n`)
  }

  packRelease('v0.1.1', '0.1.1')
  packRelease('v0.1.2', '0.1.2', { includeGitShim: true })
  packRelease('v0.1.3', '0.1.3', { tamperSum: true, includeGitShim: true })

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
      loudLatencyMs < 350,
      `Expected immediate loud exposure (<350ms), got ${loudLatencyMs.toFixed(1)}ms`
    )
    assert.equal(exposeCalls.length, 1)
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
      silentLatencyMs >= 350 && silentLatencyMs < 1200,
      `Expected fallback discovery (~400ms), got ${silentLatencyMs.toFixed(1)}ms`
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
    binding: { cwd: prevCwd, conversation: identity },
  } as unknown as WorkspaceAttachment
  const nextAttachment = {
    binding: { cwd: nextCwd, conversation: identity },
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

const sandboxDir = mkdtempSync(join(tmpdir(), 'dev-teca-test-'))
try {
  checkFraming()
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
  await checkProtocolAndSecurity(sandboxDir)
  await checkSharedMultiRepoLifecycle(sandboxDir)
  await checkOptionD3PreviewDiscovery(sandboxDir)
  await checkSevenSurgicalFixes(sandboxDir)
  console.log('teca sandbox checks passed')
} finally {
  rmSync(sandboxDir, { recursive: true, force: true })
}
