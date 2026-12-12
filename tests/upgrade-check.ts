import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import type * as Upgrade from '../scripts/upgrade.ts'
import type { PiVersion } from '../scripts/pi-pin.ts'
import { acquireRuntime } from '../src/core/runtime-coordination.ts'
import { WorkspaceAuthority, registerWorkspace } from '../src/workspace/authority.ts'
import { acquireStructureGate } from '../src/workspace/gates.ts'
import { canonicalGitWorkspace } from '../src/workspace/git.ts'
import { inspectWorkspaces } from '../src/workspace/inspect.ts'
import { openLifecycle } from './workspace/workspace-test-lifecycle.ts'

const source = fileURLToPath(new URL('../', import.meta.url))
const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'dev-upgrade-check-')))
const checkout = join(sandbox, 'dev')
const home = join(sandbox, 'home')
const root = join(home, 'Library', 'Application Support', 'dev', 'workspace-authority')
const authority = new WorkspaceAuthority(root)
const worktree = join(checkout, '.dev', 'upgrade', 'worktree')
const branch = 'chore/upgrade-2026-10-15'
const piCalls = join(sandbox, 'pi-calls')
const piFailure = join(sandbox, 'pi-fails')
const readyPath = (output: string, prefix: string): string => {
  const match = new RegExp(`^${prefix} at (.+)$`, 'm').exec(output)
  assert.ok(match !== null, `expected "${prefix} at ..." in:\n${output}`)
  return match[1]
}
const git = (args: readonly string[], cwd = checkout): string => {
  const result = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}
const maintainSubcommand: Record<string, string> = {
  update: 'update',
  upgrade: 'update',
  'pi:update': 'pi-update',
  setup: 'setup',
}
const runNpm = (
  command: string,
  args: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
  cwd = checkout
) => {
  const result = spawnSync('npm', ['run', command, '--', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      DEV_PI_RELEASE: undefined,
      NODE_OPTIONS: `--import=${join(sandbox, 'preload.mjs')}`,
      PATH: `${join(sandbox, 'pi', 'bin')}:${process.env.PATH}`,
      ...env,
    },
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
let persistentMaintain: ReturnType<typeof spawn> | undefined
const pendingMaintain = new Map<
  number,
  (result: { readonly status: number; readonly stdout: string; readonly stderr: string }) => void
>()
let nextMaintainId = 0
const ensurePersistentMaintain = (): ReturnType<typeof spawn> => {
  if (persistentMaintain !== undefined) return persistentMaintain
  const workerScript = `
    import * as ConfigProvider from 'effect/ConfigProvider'
    import * as Effect from 'effect/Effect'
    import { runMaintenance } from ${JSON.stringify(pathToFileURL(join(checkout, 'scripts', 'maintain.ts')).href)}
    const originalEnv = { ...process.env }
    const origStdout = process.stdout.write.bind(process.stdout)
    const origStderr = process.stderr.write.bind(process.stderr)
    const applyEnv = nextEnv => {
      for (const key of Object.keys(process.env))
        if (!(key in nextEnv)) delete process.env[key]
      for (const [key, value] of Object.entries(nextEnv))
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
    }
    process.on('message', async message => {
      if (message === null || typeof message !== 'object' || !('id' in message)) return
      const { id, argv, env } = message
      let stdout = ''
      let stderr = ''
      const capture = target => (chunk, encoding, cb) => {
        const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(typeof encoding === 'string' ? encoding : 'utf8')
        if (target === 'stdout') stdout += text
        else stderr += text
        if (typeof encoding === 'function') encoding()
        else if (typeof cb === 'function') cb()
        return true
      }
      applyEnv(env)
      process.stdout.write = capture('stdout')
      process.stderr.write = capture('stderr')
      process.exitCode = 0
      let status = 0
      try {
        await Effect.runPromise(
          runMaintenance(argv).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }))
          )
        )
        status = typeof process.exitCode === 'number' ? process.exitCode : 0
      } catch (cause) {
        status = 1
        stderr += String(cause) + '\\n'
      } finally {
        process.stdout.write = origStdout
        process.stderr.write = origStderr
        process.exitCode = 0
        applyEnv(originalEnv)
      }
      const marker = '\\0__DEV_MAINTAIN_DONE_' + id + '__\\n'
      origStdout(marker)
      origStderr(marker)
      process.send?.({ id, status, stdout, stderr })
    })
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript], {
    cwd: checkout,
    env: {
      ...process.env,
      DEV_PI_RELEASE: undefined,
      NODE_OPTIONS: `--import=${join(sandbox, 'preload.mjs')}`,
      PATH: `${join(sandbox, 'pi', 'bin')}:${process.env.PATH}`,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  let inheritedStdout = ''
  let inheritedStderr = ''
  const receivedReplies = new Map<
    number,
    { readonly status: number; readonly stdout: string; readonly stderr: string }
  >()
  const tryFlush = () => {
    for (const [id, parsed] of receivedReplies) {
      const marker = `\0__DEV_MAINTAIN_DONE_${id}__\n`
      const outIndex = inheritedStdout.indexOf(marker)
      const errIndex = inheritedStderr.indexOf(marker)
      if (outIndex === -1 || errIndex === -1) continue
      const pipedOut = inheritedStdout.slice(0, outIndex)
      const pipedErr = inheritedStderr.slice(0, errIndex)
      inheritedStdout = inheritedStdout.slice(outIndex + marker.length)
      inheritedStderr = inheritedStderr.slice(errIndex + marker.length)
      receivedReplies.delete(id)
      const resolve = pendingMaintain.get(id)
      if (resolve !== undefined) {
        pendingMaintain.delete(id)
        resolve({
          status: parsed.status,
          stdout: pipedOut + parsed.stdout,
          stderr: pipedErr + parsed.stderr,
        })
      }
    }
  }
  child.stdout?.on('data', (chunk: Buffer) => {
    inheritedStdout += chunk.toString('utf8')
    tryFlush()
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    inheritedStderr += chunk.toString('utf8')
    tryFlush()
  })
  child.on('message', (reply: unknown) => {
    if (reply === null || typeof reply !== 'object' || !('id' in reply)) return
    const parsed = reply as { id: number; status: number; stdout: string; stderr: string }
    receivedReplies.set(parsed.id, {
      status: parsed.status,
      stdout: parsed.stdout,
      stderr: parsed.stderr,
    })
    tryFlush()
  })
  child.once('exit', () => {
    for (const resolve of pendingMaintain.values())
      resolve({ status: 1, stdout: '', stderr: 'persistent maintenance worker exited' })
    pendingMaintain.clear()
  })
  persistentMaintain = child
  return child
}

const updateSync = (
  command = 'update',
  args: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
  cwd = checkout
) => {
  const subcommand = maintainSubcommand[command]
  assert.ok(subcommand !== undefined, `unknown maintenance command ${command}`)
  const result = spawnSync(
    process.execPath,
    [join(cwd, 'scripts', 'maintain.ts'), subcommand, ...args],
    {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        DEV_PI_RELEASE: undefined,
        NODE_OPTIONS: `--import=${join(sandbox, 'preload.mjs')}`,
        PATH: `${join(sandbox, 'pi', 'bin')}:${process.env.PATH}`,
        ...env,
      },
    }
  )
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

const update = async (
  command = 'update',
  args: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
  cwd = checkout
): Promise<string> => {
  if (cwd !== checkout) return updateSync(command, args, env, cwd)
  const subcommand = maintainSubcommand[command]
  assert.ok(subcommand !== undefined, `unknown maintenance command ${command}`)
  const child = ensurePersistentMaintain()
  const mergedEnv: Readonly<Record<string, string | undefined>> = {
    ...process.env,
    DEV_PI_RELEASE: undefined,
    NODE_OPTIONS: `--import=${join(sandbox, 'preload.mjs')}`,
    PATH: `${join(sandbox, 'pi', 'bin')}:${process.env.PATH}`,
    ...env,
  }
  const result = await new Promise<{
    readonly status: number
    readonly stdout: string
    readonly stderr: string
  }>(resolve => {
    const id = ++nextMaintainId
    pendingMaintain.set(id, resolve)
    child.send({ id, argv: [subcommand, ...args], env: mergedEnv })
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

try {
  const manifest = Schema.decodeSync(
    Schema.fromJsonString(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) }))
  )(readFileSync(join(source, 'package.json'), 'utf8'))
  const installation = join(sandbox, 'pi', 'install')
  const piPackage = join(
    installation,
    'releases',
    '1.0.0',
    'node_modules',
    '@earendil-works',
    'pi-coding-agent'
  )
  mkdirSync(piPackage, { recursive: true })
  mkdirSync(join(sandbox, 'pi', 'bin'))
  writeFileSync(
    join(sandbox, 'pi', 'bin', 'pi'),
    `#!/bin/sh\necho "$*" >> '${piCalls}'\n[ -e '${piFailure}' ] && exit 97\nexit 0\n`,
    { mode: 0o755 }
  )
  writeFileSync(join(sandbox, 'pi', 'bin', 'gh'), '#!/bin/sh\necho gh is offline >&2\nexit 1\n', {
    mode: 0o755,
  })
  writeFileSync(
    join(installation, 'managed-install.json'),
    JSON.stringify({ kind: 'pi-managed-install', schemaVersion: 1, layout: 'releases-v1' })
  )
  writeFileSync(join(installation, 'current-version'), '1.0.0\n')
  mkdirSync(join(piPackage, 'dist'), { recursive: true })
  writeFileSync(join(piPackage, 'dist', 'index.d.ts'), 'export {}\n')
  writeFileSync(
    join(piPackage, 'package.json'),
    JSON.stringify({
      name: '@earendil-works/pi-coding-agent',
      version: '1.0.0',
      types: 'dist/index.d.ts',
    })
  )
  mkdirSync(checkout)
  writeFileSync(
    join(checkout, 'package.json'),
    JSON.stringify({ type: 'module', scripts: manifest.scripts, config: { pi: '1.0.0' } })
  )
  git(['init', '--quiet', '-b', 'main'])
  git(['config', 'user.name', 'Upgrade Check'])
  git(['config', 'user.email', 'upgrade@example.invalid'])
  writeFileSync(
    join(checkout, '.gitignore'),
    `${readFileSync(join(source, '.gitignore'), 'utf8')}/node_modules\n/src/\n/scripts/\n`
  )
  writeFileSync(join(checkout, 'tracked.txt'), 'initial\n')
  git(['add', '.'])
  git(['commit', '--quiet', '-m', 'installation'])
  const initial = git(['rev-parse', 'HEAD'])
  git(['clone', '--quiet', '--bare', checkout, join(sandbox, 'origin.git')])
  git(['remote', 'add', 'origin', join(sandbox, 'origin.git')])
  cpSync(join(source, 'src'), join(checkout, 'src'), { recursive: true })
  cpSync(join(source, 'scripts'), join(checkout, 'scripts'), { recursive: true })
  symlinkSync(join(source, 'node_modules'), join(checkout, 'node_modules'))
  if (existsSync(join(source, '.dev', 'native')))
    cpSync(join(source, '.dev', 'native'), join(checkout, '.dev', 'native'), { recursive: true })
  for (const [script, subcommand] of Object.entries(maintainSubcommand))
    assert.equal(manifest.scripts[script], `node scripts/maintain.ts ${subcommand}`)
  writeFileSync(
    join(sandbox, 'preload.mjs'),
    `
import { registerHooks } from 'node:module'
registerHooks({
  load(url, context, next) {
    const loaded = next(url, context)
    if (!url.endsWith('/workspace/authority-root.ts')) return loaded
    const source = String(loaded.source)
    if (!source.includes('userInfo().homedir')) throw new Error('Cannot isolate the fixture authority')
    return { ...loaded, source: source.replace('userInfo().homedir', ${JSON.stringify(JSON.stringify(home))}) }
  }
})
`
  )
  git(['worktree', 'add', '--quiet', '-b', branch, worktree])
  writeFileSync(join(worktree, 'tracked.txt'), 'upgrade\n')
  git(['commit', '--quiet', '-am', 'upgrade'], worktree)
  git(['merge', '--squash', branch])
  git(['commit', '--quiet', '-m', 'squashed upgrade'])
  git(['push', '--quiet', 'origin', 'main'])
  git(['reset', '--quiet', '--hard', initial])
  mkdirSync(join(worktree, 'node_modules'))
  writeFileSync(join(worktree, 'node_modules', 'generated'), 'generated\n')
  const candidate = join(checkout, '.dev', 'upgrade', 'pi')
  mkdirSync(candidate)
  writeFileSync(join(candidate, 'keep'), 'Pi candidate\n')
  const unrelated = join(sandbox, 'unrelated')
  git(['worktree', 'add', '--quiet', '-b', 'chore/upgrade-2026-10-14', unrelated])
  const repository = authority.registerRepository(canonicalGitWorkspace(checkout))
  const dataHome = join(sandbox, 'session')
  mkdirSync(dataHome)
  const sessionFile = join(dataHome, 'session.jsonl')
  writeFileSync(sessionFile, '{}\n')
  const conversation = { sessionId: 'upgrade-reader', sessionFile, dataHome }
  const reader = await openLifecycle({ root })
  try {
    const attachment = await reader.attach({ cwd: worktree, conversation })
    await attachment.authorize({ kind: 'read' })
    await attachment.close()
  } finally {
    await reader.close()
  }

  git(['switch', '--quiet', '-c', 'other'])
  git(['push', '--quiet', 'origin', 'other'])
  await update()
  assert.ok(existsSync(worktree))
  assert.ok(existsSync(join(candidate, 'keep')), 'an update off main keeps the Pi candidate')
  git(['switch', '--quiet', 'main'])
  assert.match(await update(), /updated dev checkout from origin\/main/)
  assert.notEqual(git(['rev-parse', 'HEAD']), initial)
  assert.equal(existsSync(worktree), false, 'successful main update removes the upgrade worktree')
  assert.equal(git(['branch', '--list', branch]), '')
  assert.equal(
    inspectWorkspaces(authority, { cwd: checkout }).some(view => view.path === worktree),
    false
  )
  assert.equal(existsSync(candidate), false, 'a main update removes the pi:update candidate')
  assert.ok(existsSync(unrelated))
  assert.notEqual(git(['branch', '--list', 'chore/upgrade-2026-10-14']), '')
  assert.match(
    runNpm('upgrade', ['--remote', 'origin', '--branch', 'main']),
    /dev checkout already up to date with origin\/main/
  )
  await assert.rejects(() => update('pi:update', ['x']), /pi:update takes no arguments, got: x/)
  const beforeRefusal = git(['rev-parse', 'HEAD'])
  await assert.rejects(
    () => update('update', [], { DEV_PI_RELEASE: join(sandbox, 'selected-pi') }),
    /Refusing update: DEV_PI_RELEASE selects another Pi release/
  )
  assert.equal(git(['rev-parse', 'HEAD']), beforeRefusal)

  git(['worktree', 'add', '--quiet', '-b', branch, worktree])
  registerWorkspace(authority, repository, canonicalGitWorkspace(worktree))
  const resuming = await openLifecycle({ root })
  try {
    await assert.rejects(resuming.attach({ cwd: worktree, conversation }), /was removed/)
  } finally {
    await resuming.close()
  }
  git(['worktree', 'lock', worktree])
  await assert.rejects(update, /locked/)
  assert.ok(existsSync(worktree))
  assert.ok(inspectWorkspaces(authority, { cwd: checkout }).some(view => view.path === worktree))
  git(['worktree', 'unlock', worktree])
  git(['worktree', 'remove', worktree])
  await update()
  assert.equal(
    inspectWorkspaces(authority, { cwd: checkout }).some(view => view.path === worktree),
    false
  )
  assert.notEqual(
    git(['branch', '--list', branch]),
    '',
    'an absent worktree does not authorize guessing a branch'
  )
  const { claimUpgrade, placeWorktree, renderReport, upgradeWorktreeLayer } = (await import(
    pathToFileURL(join(checkout, 'scripts', 'upgrade.ts')).href
  )) as typeof Upgrade
  const place = (start: string, head: Upgrade.WorktreeHead) =>
    Effect.runPromise(
      placeWorktree(start, Effect.succeed(head)).pipe(
        Effect.provide(Layer.merge(upgradeWorktreeLayer(root), NodeServices.layer))
      )
    )
  const pushed = 'chore/upgrade-2026-10-16'
  const running = Scope.makeUnsafe()
  try {
    await Effect.runPromise(
      Scope.provide(running)(
        acquireRuntime(dataHome, { installationPath: checkout, namespacePath: root })
      )
    )
    await place('origin/main', { kind: 'created', branch: pushed })
    await assert.rejects(
      () => update('pi:update'),
      /Cannot list open upgrade pull requests: .*gh is offline/s,
      'pi:update proceeds while a session runs from the installation'
    )
  } finally {
    await Effect.runPromise(Scope.close(running, Exit.void))
  }
  const occupantFile = join(dataHome, 'occupant.jsonl')
  writeFileSync(occupantFile, '{}\n')
  const occupant = await openLifecycle({ root })
  try {
    const attachment = await occupant.attach({
      cwd: worktree,
      conversation: { sessionId: 'upgrade-occupant', sessionFile: occupantFile, dataHome },
    })
    await attachment.authorize({ kind: 'read' })
    await assert.rejects(
      place('origin/main', { kind: 'reset', branch: pushed }),
      /upgrade worktree .* is in use by a dev session/
    )
    await attachment.close()
  } finally {
    await occupant.close()
  }
  const structure = acquireStructureGate(
    authority.paths,
    canonicalGitWorkspace(checkout),
    repository
  )
  try {
    await assert.rejects(
      place('origin/main', { kind: 'reset', branch: pushed }),
      /Another dev operation is creating or removing a worktree/,
      'a held structure gate refuses the worktree change instead of waiting'
    )
  } finally {
    structure()
  }
  cpSync(join(checkout, 'src'), join(worktree, 'src'), { recursive: true })
  cpSync(join(checkout, 'scripts'), join(worktree, 'scripts'), { recursive: true })
  symlinkSync(join(source, 'node_modules'), join(worktree, 'node_modules'))
  await assert.rejects(
    () => update('pi:update', [], {}, worktree),
    (error: Error) =>
      error.message.includes(
        `is a linked worktree. Run npm run pi:update from the repository's main checkout, ${checkout}.`
      )
  )
  assert.equal(existsSync(join(worktree, '.dev', 'upgrade')), false, 'no nested upgrade state')
  for (const copied of ['src', 'scripts', 'node_modules'])
    rmSync(join(worktree, copied), { recursive: true, force: true })
  writeFileSync(join(checkout, 'contention.txt'), 'released while claimed\n')
  git(['add', 'contention.txt'])
  git(['commit', '--quiet', '-m', 'released while claimed'])
  git(['push', '--quiet', 'origin', 'main'])
  const released = git(['rev-parse', 'HEAD'])
  git(['reset', '--quiet', '--hard', `${released}^`])
  const beforeClaim = git(['rev-parse', 'HEAD'])
  const claimed = Scope.makeUnsafe()
  try {
    await Effect.runPromise(Scope.provide(claimed)(claimUpgrade(root)))
    await assert.rejects(update, /Refusing update: The upgrade worktree .* is in use/)
    assert.equal(git(['rev-parse', 'HEAD']), beforeClaim, 'update refuses before merging')
  } finally {
    await Effect.runPromise(Scope.close(claimed, Exit.void))
  }
  await update()
  assert.equal(git(['rev-parse', 'HEAD']), released, 'update merges once the claim is released')
  await place('origin/main', { kind: 'created', branch: pushed })
  writeFileSync(join(worktree, 'tracked.txt'), 'fixed upgrade\n')
  git(['commit', '--quiet', '-am', 'fixed upgrade'], worktree)
  git(['push', '--quiet', 'origin', pushed], worktree)
  git(['fetch', '--quiet', 'origin'])
  registerWorkspace(authority, repository, canonicalGitWorkspace(worktree))
  await place(`origin/${pushed}`, { kind: 'reset', branch: pushed })
  assert.equal(git(['branch', '--show-current'], worktree), pushed)
  assert.equal(readFileSync(join(worktree, 'tracked.txt'), 'utf8'), 'fixed upgrade\n')
  const piRelease = join(sandbox, 'pi-release')
  mkdirSync(piRelease)
  writeFileSync(join(piRelease, 'package.json'), '{}\n')
  mkdirSync(join(worktree, 'node_modules'))
  symlinkSync(piRelease, join(worktree, 'node_modules', '@earendil-works'))
  const nativeCache = join(worktree, '.dev', 'native', 'dev-native.node')
  mkdirSync(join(worktree, '.dev', 'native'), { recursive: true })
  writeFileSync(nativeCache, 'addon\n')
  const distCache = join(worktree, '.dev', 'dist', 'launcher-runtime.mjs')
  mkdirSync(join(worktree, '.dev', 'dist'), { recursive: true })
  writeFileSync(distCache, 'bundle\n')
  const worktreeRuntime = Scope.makeUnsafe()
  try {
    const lease = await Effect.runPromise(
      Scope.provide(worktreeRuntime)(
        acquireRuntime(dataHome, { installationPath: worktree, namespacePath: root })
      )
    )
    await Effect.runPromise(lease.protect({ path: sessionFile, sessionId: 'upgrade-worktree' }))
    assert.ok(existsSync(join(worktree, '.dev', 'coordination', 'installation.lock')))
    assert.ok(existsSync(join(worktree, '.dev', 'coordination', 'conversations')))
    await assert.rejects(
      place('origin/main', { kind: 'created', branch: 'chore/upgrade-2026-10-17' }),
      /Refusing to reuse .*a dev session or maintenance process is running from it; stop that process and retry/,
      'a live runtime holding the upgrade worktree installation lock blocks reuse'
    )
  } finally {
    await Effect.runPromise(Scope.close(worktreeRuntime, Exit.void))
  }
  const retiredConversationDir = join(
    worktree,
    '.dev',
    'coordination',
    'conversations.01234567-89ab-4def-8123-456789abcdef.retired'
  )
  mkdirSync(retiredConversationDir, { recursive: true })
  writeFileSync(join(retiredConversationDir, 'old.lock'), 'dev-lock\n')
  const unexpectedCoordination = join(worktree, '.dev', 'coordination', 'user-note.txt')
  writeFileSync(unexpectedCoordination, 'keep me\n')
  await assert.rejects(
    place('origin/main', { kind: 'created', branch: 'chore/upgrade-2026-10-17' }),
    /user-note\.txt/,
    'an unexpected file inside .dev/coordination still blocks reuse'
  )
  rmSync(unexpectedCoordination)
  await place('origin/main', { kind: 'created', branch: 'chore/upgrade-2026-10-17' })
  assert.equal(git(['branch', '--show-current'], worktree), 'chore/upgrade-2026-10-17')
  assert.equal(readFileSync(join(worktree, 'tracked.txt'), 'utf8'), 'upgrade\n')
  assert.equal(existsSync(join(worktree, 'node_modules')), false)
  assert.equal(existsSync(join(worktree, '.dev', 'dist')), false, 'dist cache is cleared on reuse')
  assert.equal(
    existsSync(join(worktree, '.dev', 'coordination')),
    false,
    'idle coordination lock state is cleared on reuse'
  )
  assert.ok(existsSync(join(piRelease, 'package.json')), 'the linked Pi release is left intact')
  assert.ok(existsSync(nativeCache), 'the native addon cache survives reuse')
  writeFileSync(
    join(worktree, 'package.json'),
    JSON.stringify({ type: 'module', scripts: manifest.scripts, config: { pi: '1.1.0' } })
  )
  await Effect.runPromise(
    Effect.scoped(acquireRuntime(dataHome, { installationPath: worktree, namespacePath: root }))
  )
  assert.ok(existsSync(join(worktree, '.dev', 'coordination', 'installation.lock')))
  await place('origin/main', { kind: 'created', branch: 'chore/upgrade-2026-10-18' })
  assert.equal(git(['branch', '--show-current'], worktree), 'chore/upgrade-2026-10-18')
  assert.equal(
    git(['branch', '--list', 'chore/upgrade-2026-10-17']),
    '',
    'an interrupted own attempt with an idle installation lock is reclaimed and its branch removed'
  )
  assert.equal(existsSync(join(worktree, '.dev', 'coordination')), false)
  await update()
  assert.equal(existsSync(worktree), false, 'a worktree reused by a later upgrade is cleaned up')
  assert.equal(
    inspectWorkspaces(authority, { cwd: checkout }).some(view => view.path === worktree),
    false
  )
  assert.equal(git(['branch', '--list', 'chore/upgrade-2026-10-18']), '')
  git(['worktree', 'add', '--quiet', worktree, branch])
  registerWorkspace(authority, repository, canonicalGitWorkspace(worktree))
  writeFileSync(
    join(checkout, 'package.json'),
    JSON.stringify({ type: 'module', scripts: manifest.scripts, config: { pi: '2.0.0' } })
  )
  await assert.rejects(update, /checkout has local changes/)
  git(['commit', '--quiet', '-am', 'new Pi pin'])
  git(['push', '--quiet', 'origin', 'main'])
  const updated = git(['rev-parse', 'HEAD'])
  git(['reset', '--quiet', '--hard', `${updated}^`])
  writeFileSync(piFailure, '')
  await assert.rejects(
    update,
    /Updated dev, but pi update --all failed; Pi was not updated\. Rerun pi update --all/
  )
  assert.equal(git(['rev-parse', 'HEAD']), updated, 'dev is updated before Pi')
  rmSync(piFailure)
  git(['reset', '--quiet', '--hard', `${updated}^`])
  writeFileSync(piCalls, '')
  await update()
  assert.equal(git(['rev-parse', 'HEAD']), updated)
  assert.equal(
    readFileSync(piCalls, 'utf8'),
    'update --all\n',
    'update runs pi update --all once, last'
  )
  writeFileSync(piCalls, '')
  const devUpdate = spawnSync(process.execPath, [join(checkout, 'src', 'launcher.ts'), 'update'], {
    cwd: sandbox,
    encoding: 'utf8',
    env: {
      ...process.env,
      DEV_PI_RELEASE: undefined,
      DEV_DATA_HOME: undefined,
      NODE_OPTIONS: `--import=${join(sandbox, 'preload.mjs')}`,
      PATH: `${join(sandbox, 'pi', 'bin')}:${process.env.PATH}`,
    },
  })
  assert.equal(devUpdate.status, 0, devUpdate.stderr)
  assert.match(devUpdate.stdout, /dev checkout already up to date with origin\/main/)
  assert.equal(
    readFileSync(piCalls, 'utf8'),
    'update --all\n',
    'dev update from any directory runs pi update --all'
  )
  const updateCache = JSON.parse(
    readFileSync(join(checkout, '.dev', 'update-check.json'), 'utf8')
  ) as { readonly localHead: string; readonly remoteSha: string; readonly updateAvailable: boolean }
  assert.equal(updateCache.localHead, updated)
  assert.equal(updateCache.remoteSha, updated)
  assert.equal(updateCache.updateAvailable, false)
  assert.equal(
    readFileSync(join(installation, 'current-version'), 'utf8'),
    '1.0.0\n',
    'dev itself never switches the active Pi'
  )
  const report = (checkPassed: boolean) =>
    renderReport(
      {
        branch: { name: branch, detached: false },
        verified: { commit: '0123456789abcdef0123456789abcdef01234567', upgraded: true },
        pins: { from: '1.0.0' as PiVersion, to: '1.0.0' as PiVersion },
        changes: [],
        engine: undefined,
        verification: {
          install: { step: 'install', command: 'npm update', passed: true, ms: 1, output: '' },
          checks: Option.some({
            ms: 1,
            output: '',
            outcomes: Option.some([
              {
                suite: 'smoke',
                command: 'node tests/smoke.ts',
                passed: checkPassed,
                ms: 1,
                output: '',
              },
            ]),
          }),
          pi: Option.none(),
          audit: Option.none(),
          installScripts: Option.some(['esbuild']),
        },
      },
      { docs: true, tail: 20 },
      '2026-10-15'
    )
  assert.match(report(false), /### Before merging\n\nFix `chore\/upgrade-2026-10-15`/)
  const green = report(true)
  assert.match(green, /### Before merging\n\n#### Install scripts not run/)
  assert.doesNotMatch(green, /Fix `chore\/upgrade-/, 'a green report has no fix instructions')

  const revisionCheckout = join(sandbox, 'revision-dev')
  const revisionData = join(sandbox, 'revision-data')
  mkdirSync(revisionCheckout)
  writeFileSync(
    join(revisionCheckout, 'package.json'),
    JSON.stringify({ type: 'module', scripts: manifest.scripts, config: { pi: '1.0.0' } })
  )
  writeFileSync(join(revisionCheckout, '.gitignore'), '/.dev/\n/node_modules/\n')
  cpSync(join(source, 'src'), join(revisionCheckout, 'src'), { recursive: true })
  cpSync(join(source, 'scripts'), join(revisionCheckout, 'scripts'), { recursive: true })
  mkdirSync(join(revisionCheckout, 'node_modules'))
  for (const entry of readdirSync(join(source, 'node_modules')))
    if (entry !== '@earendil-works')
      symlinkSync(
        join(source, 'node_modules', entry),
        join(revisionCheckout, 'node_modules', entry)
      )
  const runtimeModule = join(revisionCheckout, 'src', 'launcher', 'runtime.ts')
  git(['init', '--quiet', '-b', 'main'], revisionCheckout)
  git(['config', 'user.name', 'Upgrade Check'], revisionCheckout)
  git(['config', 'user.email', 'upgrade@example.invalid'], revisionCheckout)
  git(['config', 'maintenance.auto', 'false'], revisionCheckout)
  git(['add', '.'], revisionCheckout)
  git(['commit', '--quiet', '-m', 'dist v1'], revisionCheckout)
  const distV1Commit = git(['rev-parse', 'HEAD'], revisionCheckout)
  git(['clone', '--quiet', '--bare', revisionCheckout, join(sandbox, 'revision-origin.git')])
  git(['remote', 'add', 'origin', join(sandbox, 'revision-origin.git')], revisionCheckout)
  const nativeModule = join(revisionCheckout, 'src', 'core', 'native.ts')
  const upgradeModule = join(revisionCheckout, 'src', 'workspace', 'upgrade.ts')
  writeFileSync(nativeModule, readFileSync(nativeModule, 'utf8').replace("'-O3'", "'-O2'"))
  writeFileSync(
    upgradeModule,
    readFileSync(upgradeModule, 'utf8').replace(
      'return removeUpgradeWorktree(authority, claim) + removeCandidate(piCandidate)',
      String.raw`return removeUpgradeWorktree(authority, claim) + removeCandidate(piCandidate) + 'post-merge v2 cleanup\n'`
    )
  )
  writeFileSync(
    runtimeModule,
    `${readFileSync(runtimeModule, 'utf8')}\nexport const UPGRADE_CHECK_SENTINEL = 'dist-v2-sentinel'\n`
  )
  git(['commit', '--quiet', '-am', 'dist and native build v2'], revisionCheckout)
  git(['push', '--quiet', 'origin', 'main'], revisionCheckout)
  git(['reset', '--quiet', '--hard', distV1Commit], revisionCheckout)
  const setupV1 = await update('setup', ['--data-home', revisionData], {}, revisionCheckout)
  const v1Native = readyPath(setupV1, 'native addon ready')
  const v1Dist = readyPath(setupV1, 'bundled entrypoints ready')
  const v1NativeIno = statSync(v1Native, { bigint: true }).ino
  const v1DistIno = statSync(v1Dist, { bigint: true }).ino
  const updateV2 = await update('update', [], {}, revisionCheckout)
  const v2Native = readyPath(updateV2, 'native addon ready')
  const v2Dist = readyPath(updateV2, 'bundled entrypoints ready')
  assert.equal(v2Native, v1Native, 'update publishes to the fixed native addon path')
  assert.equal(v2Dist, v1Dist, 'update publishes to the fixed dist bundle path')
  assert.notEqual(
    statSync(v2Native, { bigint: true }).ino,
    v1NativeIno,
    'update rebuilds the native addon with the merged native.ts'
  )
  assert.notEqual(
    statSync(v2Dist, { bigint: true }).ino,
    v1DistIno,
    'update rebuilds the dist bundle with the merged revision'
  )
  assert.match(
    readFileSync(v2Dist, 'utf8'),
    /dist-v2-sentinel/,
    'the rebuilt dist bundle contains the merged revision code'
  )
  assert.match(
    updateV2,
    /post-merge v2 cleanup/,
    'post-merge cleanup runs with the merged revision'
  )
  assert.ok(existsSync(v2Native))
  assert.ok(existsSync(v2Dist))
  assert.equal(
    readdirSync(join(revisionCheckout, '.dev')).filter(entry => entry.startsWith('.dist-')).length,
    0
  )
  const setupV2 = await update('setup', ['--data-home', revisionData], {}, revisionCheckout)
  assert.equal(
    readyPath(setupV2, 'native addon ready'),
    v2Native,
    'update builds the native addon the merged revision builds'
  )
  assert.equal(
    readyPath(setupV2, 'bundled entrypoints ready'),
    v2Dist,
    'update builds the bundle the merged revision builds'
  )
  console.log(
    'upgrade cleanup and maintenance: update alias, Pi preparation rename, pi update after dev update and its failure, candidate cleanup, main cleanup, squash, scope, lock, repeat, path reuse, in-place worktree reuse beside a running session, dist cache cleanup, report rendering, post-checkout artifact builds and the worktree claim passed'
  )
} finally {
  if (persistentMaintain !== undefined) {
    if (persistentMaintain.connected) persistentMaintain.disconnect()
    persistentMaintain.kill('SIGTERM')
  }
  authority.close()
  rmSync(sandbox, { recursive: true, force: true })
}
