import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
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
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import type * as NpmAudit from '../scripts/npm-audit.ts'
import type * as PiUpgrade from '../scripts/pi-upgrade.ts'
import type * as Upgrade from '../scripts/upgrade.ts'
import type { PiVersion } from '../scripts/pi-pin.ts'
import { acquireRuntime, acquireStructureGate } from '../src/workspace/runtime-coordination.ts'
import { WorkspaceAuthority, registerWorkspace } from '../src/workspace/authority.ts'
import { canonicalGitWorkspace } from '../src/workspace/git.ts'
import { inspectWorkspaces } from '../src/workspace/inspect.ts'
import { openLifecycle } from './workspace/workspace-test-lifecycle.ts'
import { within } from './wait.ts'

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
let revisionWork: Promise<{ readonly ok: true } | { readonly ok: false; readonly error: unknown }> =
  Promise.resolve({ ok: true })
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
const npmMaintainScripts: Record<string, string> = {
  'pi:update': 'pi-update',
  setup: 'setup',
}
const maintainSubcommand: Record<string, string> = {
  ...npmMaintainScripts,
  update: 'update',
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
      PI_CODING_AGENT_DIR: join(sandbox, 'pi', 'agent'),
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
        PI_CODING_AGENT_DIR: join(sandbox, 'pi', 'agent'),
        NODE_OPTIONS: `--import=${join(sandbox, 'preload.mjs')}`,
        PATH: `${join(sandbox, 'pi', 'bin')}:${process.env.PATH}`,
        ...env,
      },
    }
  )
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

const spawnMaintainAsync = (
  command: string,
  args: readonly string[] = [],
  env: Readonly<Record<string, string>> = {},
  cwd = checkout
): Promise<string> =>
  new Promise((resolvePromise, rejectPromise) => {
    const subcommand = maintainSubcommand[command]
    assert.ok(subcommand !== undefined, `unknown maintenance command ${command}`)
    const child = spawn(
      process.execPath,
      [join(cwd, 'scripts', 'maintain.ts'), subcommand, ...args],
      {
        cwd,
        env: {
          ...process.env,
          DEV_PI_RELEASE: undefined,
          PI_CODING_AGENT_DIR: join(sandbox, 'pi', 'agent'),
          NODE_OPTIONS: `--import=${join(sandbox, 'preload.mjs')}`,
          PATH: `${join(sandbox, 'pi', 'bin')}:${process.env.PATH}`,
          ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    )
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      stdout += chunk
    })
    child.stderr.on('data', chunk => {
      stderr += chunk
    })
    child.on('error', rejectPromise)
    child.on('close', code => {
      if (code === 0) resolvePromise(stdout)
      else
        rejectPromise(
          new assert.AssertionError({
            message: stderr || `exit ${String(code)}`,
            actual: code,
            expected: 0,
          })
        )
    })
  })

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
    PI_CODING_AGENT_DIR: join(sandbox, 'pi', 'agent'),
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
  const writeFixturePi = (targetCheckout: string, logCalls: boolean) => {
    const piPackage = join(
      targetCheckout,
      'vendor',
      'dev-foundation',
      'node_modules',
      '@earendil-works',
      'pi-coding-agent'
    )
    mkdirSync(join(piPackage, 'dist', 'dev-bundle'), { recursive: true })
    writeFileSync(join(piPackage, 'dist', 'index.d.ts'), 'export {}\n')
    writeFileSync(
      join(piPackage, 'package.json'),
      JSON.stringify({
        name: '@earendil-works/pi-coding-agent',
        version: '1.0.0',
        types: 'dist/index.d.ts',
      })
    )
    writeFileSync(
      join(piPackage, 'dist', 'dev-bundle', 'package-manager.js'),
      `import { appendFileSync, existsSync } from 'node:fs'
export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR || ''
export class SettingsManager {
  static create() {
    return { async flush() {}, drainErrors() { return [] } }
  }
}
export class DefaultPackageManager {
  async installAndPersist(source) {
    ${logCalls ? `appendFileSync(${JSON.stringify(piCalls)}, \`install \${source}\\n\`)` : ''}
  }
  async removeAndPersist(source) {
    ${logCalls ? `appendFileSync(${JSON.stringify(piCalls)}, \`remove \${source}\\n\`)` : ''}
    return true
  }
  async update() {
    ${logCalls ? `appendFileSync(${JSON.stringify(piCalls)}, 'update\\n')` : ''}
    if (${logCalls ? `existsSync(${JSON.stringify(piFailure)})` : 'false'}) throw new Error('package update failed')
  }
}
`
    )
  }
  mkdirSync(join(sandbox, 'pi', 'bin'), { recursive: true })
  writeFileSync(join(sandbox, 'pi', 'bin', 'gh'), '#!/bin/sh\necho gh is offline >&2\nexit 1\n', {
    mode: 0o755,
  })
  mkdirSync(checkout)
  writeFixturePi(checkout, true)
  writeFileSync(
    join(checkout, 'package.json'),
    JSON.stringify({ type: 'module', scripts: manifest.scripts, config: { pi: '1.0.0' } })
  )
  writeFileSync(join(checkout, 'package-lock.json'), '{"packages":{}}\n')
  git(['init', '--quiet', '-b', 'main'])
  git(['config', 'user.name', 'Upgrade Check'])
  git(['config', 'user.email', 'upgrade@example.invalid'])
  writeFileSync(
    join(checkout, '.gitignore'),
    `${readFileSync(join(source, '.gitignore'), 'utf8')}/node_modules\n/src/\n/scripts/\n/vendor/\n`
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
  for (const [script, subcommand] of Object.entries(npmMaintainScripts))
    assert.equal(manifest.scripts[script], `node scripts/maintain.ts ${subcommand}`)
  assert.equal(manifest.scripts.update, undefined)
  assert.equal(manifest.scripts.upgrade, undefined)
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
const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (url === 'https://pi.dev/api/latest-version') {
    return new Response(JSON.stringify({ version: '1.0.0' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return originalFetch(input, init)
}
`
  )
  const revisionEnv = { PATH: `${join(sandbox, 'pi', 'bin')}:${process.env.PATH}` }
  revisionWork = (async () => {
    const revisionCheckout = join(sandbox, 'revision-dev')
    const revisionData = join(sandbox, 'revision-data')
    mkdirSync(revisionCheckout)
    writeFixturePi(revisionCheckout, false)
    writeFileSync(
      join(revisionCheckout, 'package.json'),
      JSON.stringify({ type: 'module', scripts: manifest.scripts, config: { pi: '1.0.0' } })
    )
    writeFileSync(join(revisionCheckout, '.gitignore'), '/.dev/\n/node_modules/\n/vendor/\n')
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
        'return removedWorktree + removedCandidate',
        String.raw`return removedWorktree + removedCandidate + 'post-merge v2 cleanup\n'`
      )
    )
    writeFileSync(
      runtimeModule,
      `${readFileSync(runtimeModule, 'utf8')}\nexport const UPGRADE_CHECK_SENTINEL = 'dist-v2-sentinel'\n`
    )
    git(['commit', '--quiet', '-am', 'dist and native build v2'], revisionCheckout)
    git(['push', '--quiet', 'origin', 'main'], revisionCheckout)
    git(['reset', '--quiet', '--hard', distV1Commit], revisionCheckout)
    const setupV1 = await spawnMaintainAsync(
      'setup',
      ['--data-home', revisionData],
      revisionEnv,
      revisionCheckout
    )
    const v1Native = readyPath(setupV1, 'native addon ready')
    const v1Dist = readyPath(setupV1, 'bundled entrypoints ready')
    const v1NativeIno = statSync(v1Native, { bigint: true }).ino
    const v1DistIno = statSync(v1Dist, { bigint: true }).ino
    const updateV2 = await spawnMaintainAsync('update', [], revisionEnv, revisionCheckout)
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
      readdirSync(join(revisionCheckout, '.dev')).filter(entry => entry.startsWith('.dist-'))
        .length,
      0
    )
    const setupV2 = await spawnMaintainAsync(
      'setup',
      ['--data-home', revisionData],
      revisionEnv,
      revisionCheckout
    )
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
    return { ok: true as const }
  })().catch((error: unknown) => ({ ok: false as const, error }))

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
  const staleDossier = join(checkout, '.dev', 'upgrade', 'summary.md')
  writeFileSync(staleDossier, 'stale summary\n')
  const unrelated = join(sandbox, 'unrelated')
  git(['worktree', 'add', '--quiet', '-b', 'chore/upgrade-2026-10-14', unrelated])
  const repository = authority.registerRepository(canonicalGitWorkspace(checkout))
  const dataHome = join(sandbox, 'session')
  mkdirSync(dataHome)
  const sessionFile = join(dataHome, 'session.jsonl')
  writeFileSync(sessionFile, '{}\n')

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
  assert.equal(existsSync(candidate), false, 'a main update removes the pi:update candidate')
  assert.equal(existsSync(staleDossier), false, 'a main update removes upgrade dossier files')
  assert.ok(
    existsSync(join(checkout, '.dev', 'upgrade', 'upgrade.lock')),
    'upgrade lock stays on disk'
  )
  assert.ok(existsSync(unrelated))
  assert.notEqual(git(['branch', '--list', 'chore/upgrade-2026-10-14']), '')
  const devUpgrade = spawnSync(
    process.execPath,
    [join(checkout, 'src', 'launcher.mjs'), 'upgrade', '--remote', 'origin', '--branch', 'main'],
    {
      cwd: sandbox,
      encoding: 'utf8',
      env: {
        ...process.env,
        DEV_PI_RELEASE: undefined,
        DEV_DATA_HOME: undefined,
        NODE_OPTIONS: `--import=${join(sandbox, 'preload.mjs')}`,
        PATH: `${join(sandbox, 'pi', 'bin')}:${process.env.PATH}`,
      },
    }
  )
  assert.equal(devUpgrade.status, 0, devUpgrade.stderr)
  assert.match(devUpgrade.stdout, /dev checkout already up to date with origin\/main/)
  await assert.rejects(() => update('pi:update', ['x']), /pi:update takes no arguments, got: x/)
  const beforeRefusal = git(['rev-parse', 'HEAD'])
  await assert.rejects(
    () => update('update', [], { DEV_PI_RELEASE: join(sandbox, 'selected-pi') }),
    /Refusing update: DEV_PI_RELEASE selects another Pi release/
  )
  assert.equal(git(['rev-parse', 'HEAD']), beforeRefusal)

  git(['worktree', 'add', '--quiet', '-b', branch, worktree])
  git(['worktree', 'lock', worktree])
  await assert.rejects(update, /locked/)
  assert.ok(existsSync(worktree))
  git(['worktree', 'unlock', worktree])
  git(['worktree', 'remove', worktree])
  await update()
  assert.notEqual(
    git(['branch', '--list', branch]),
    '',
    'an absent worktree does not authorize guessing a branch'
  )
  const {
    claimUpgrade,
    collectDependencyEvidence,
    commitLocalBranch,
    extractNpmChangelogExcerpt,
    placeWorktree,
    renderSummary,
    upgradeWorktreeLayer,
    writeDossier,
  } = (await import(pathToFileURL(join(checkout, 'scripts', 'upgrade.ts')).href)) as typeof Upgrade
  const { auditDeltaRow, diffAudit } = (await import(
    pathToFileURL(join(checkout, 'scripts', 'npm-audit.ts')).href
  )) as typeof NpmAudit
  const { describePiSurfaces, ensureCandidate } = (await import(
    pathToFileURL(join(checkout, 'scripts', 'pi-upgrade.ts')).href
  )) as typeof PiUpgrade
  const place = (start: string) =>
    Effect.runPromise(
      placeWorktree(start).pipe(
        Effect.provide(Layer.merge(upgradeWorktreeLayer(root), NodeServices.layer))
      )
    )
  const running = Scope.makeUnsafe()
  try {
    await Effect.runPromise(
      Scope.provide(running)(
        acquireRuntime(dataHome, { installationPath: checkout, namespacePath: root })
      )
    )
    await place('origin/main')
    assert.equal(git(['branch', '--show-current'], worktree), '', 'upgrade worktree stays detached')
    const upToDate = await update('pi:update')
    assert.match(
      upToDate,
      /Nothing to upgrade: main pins the latest Pi 1\.0\.0/,
      'pi:update proceeds while a session runs from the installation without calling gh'
    )
  } finally {
    await Effect.runPromise(Scope.close(running, Exit.void))
  }
  const structure = acquireStructureGate(
    authority.paths,
    canonicalGitWorkspace(checkout),
    repository
  )
  try {
    await assert.rejects(
      place('origin/main'),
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
  await place('origin/main')
  const blockedAttach = await openLifecycle({ root })
  try {
    await assert.rejects(
      blockedAttach.attach({
        cwd: worktree,
        conversation: { sessionId: 'upgrade-attach-refused', sessionFile, dataHome },
      }),
      /Cannot use the upgrade staging worktree/,
      'WorkspaceAuthority refuses attaching dev sessions to .dev/upgrade/worktree'
    )
    const foreignAttachment = await blockedAttach.attach({
      cwd: unrelated,
      conversation: { sessionId: 'upgrade-foreign-read-refused', sessionFile, dataHome },
    })
    try {
      await assert.rejects(
        foreignAttachment.authorize({
          kind: 'read',
          cwd: worktree,
          execution: {
            sessionId: 'upgrade-foreign-read-refused',
            taskKey: 'task-1',
            attemptId: 'attempt-1',
            generation: 'gen-1',
          },
        }),
        /Cannot use the upgrade staging worktree/,
        'WorkspaceAuthority refuses foreign read admission targeting .dev/upgrade/worktree'
      )
    } finally {
      await foreignAttachment.close()
    }
  } finally {
    await blockedAttach.close()
  }
  assert.throws(
    () => registerWorkspace(authority, repository, canonicalGitWorkspace(worktree)),
    /Cannot use the upgrade staging worktree/,
    'registerWorkspace refuses registering .dev/upgrade/worktree directly'
  )
  assert.equal(
    inspectWorkspaces(authority, { cwd: checkout }).some(view => view.path === worktree),
    false,
    'refused attach and foreign admission leave no WorkspaceAuthority record for .dev/upgrade/worktree'
  )
  const worktreeRuntime = Scope.makeUnsafe()
  try {
    const lease = await Effect.runPromise(
      Scope.provide(worktreeRuntime)(
        acquireRuntime(dataHome, { installationPath: worktree, namespacePath: root })
      )
    )
    await Effect.runPromise(lease.protect({ path: sessionFile, sessionId: 'upgrade-worktree' }))
    await assert.rejects(
      place('origin/main'),
      /Refusing to reuse .*a dev session or maintenance process is running from it/,
      'a live runtime running from .dev/upgrade/worktree blocks reuse'
    )
    await assert.rejects(
      update,
      /is in use by a dev session or maintenance process/,
      'a live runtime running from .dev/upgrade/worktree blocks update cleanup'
    )
  } finally {
    await Effect.runPromise(Scope.close(worktreeRuntime, Exit.void))
  }
  writeFileSync(join(worktree, 'tracked.txt'), 'detached commit\n')
  git(['commit', '--quiet', '-am', 'detached commit'], worktree)
  await assert.rejects(
    place('origin/main'),
    /it has detached commits not on any branch/,
    'an unreferenced detached commit blocks reuse'
  )
  const savedCommit = git(['rev-parse', 'HEAD'], worktree)
  git(['branch', 'chore/upgrade-2026-10-16', savedCommit])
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
  const unexpectedNote = join(worktree, 'user-note.txt')
  writeFileSync(unexpectedNote, 'keep me\n')
  await assert.rejects(
    place('origin/main'),
    /user-note\.txt/,
    'an unexpected untracked file blocks reuse'
  )
  rmSync(unexpectedNote)
  await place('origin/main')
  assert.equal(git(['branch', '--show-current'], worktree), '')
  assert.equal(readFileSync(join(worktree, 'tracked.txt'), 'utf8'), 'upgrade\n')
  assert.equal(existsSync(join(worktree, 'node_modules')), false)
  assert.equal(existsSync(join(worktree, '.dev', 'dist')), false, 'dist cache is cleared on reuse')
  assert.ok(existsSync(join(piRelease, 'package.json')), 'the linked Pi release is left intact')
  assert.ok(existsSync(nativeCache), 'the native addon cache survives reuse')
  writeFileSync(
    join(worktree, 'package.json'),
    JSON.stringify({ type: 'module', scripts: manifest.scripts, config: { pi: '1.1.0' } })
  )
  await place('origin/main')
  assert.equal(
    git(['status', '--porcelain'], worktree),
    '',
    'an interrupted manifest-only attempt is cleanly reset on reuse'
  )
  await update()
  assert.equal(existsSync(worktree), false, 'a worktree reused by a later upgrade is cleaned up')
  assert.notEqual(
    git(['branch', '--list', 'chore/upgrade-2026-10-16']),
    '',
    'cleanup does not delete detached local branches'
  )
  git(['worktree', 'add', '--quiet', worktree, branch])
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
    /Updated dev, but updating Pi packages failed\. Rerun node scripts\/pi-packages\.ts update/
  )
  assert.equal(git(['rev-parse', 'HEAD']), updated, 'dev is updated before Pi packages')
  rmSync(piFailure)
  git(['reset', '--quiet', '--hard', `${updated}^`])
  writeFileSync(piCalls, '')
  await update()
  assert.equal(git(['rev-parse', 'HEAD']), updated)
  assert.equal(
    readFileSync(piCalls, 'utf8'),
    'update\n',
    'update refreshes Pi packages via bundled package manager once, last'
  )
  writeFileSync(piCalls, '')
  const devUpdate = spawnSync(process.execPath, [join(checkout, 'src', 'launcher.mjs'), 'update'], {
    cwd: sandbox,
    encoding: 'utf8',
    env: {
      ...process.env,
      DEV_PI_RELEASE: undefined,
      DEV_DATA_HOME: undefined,
      PI_CODING_AGENT_DIR: join(sandbox, 'pi', 'agent'),
      NODE_OPTIONS: `--import=${join(sandbox, 'preload.mjs')}`,
      PATH: `${join(sandbox, 'pi', 'bin')}:${process.env.PATH}`,
    },
  })
  assert.equal(devUpdate.status, 0, devUpdate.stderr)
  assert.match(devUpdate.stdout, /dev checkout already up to date with origin\/main/)
  assert.equal(
    readFileSync(piCalls, 'utf8'),
    'update\n',
    'dev update from any directory updates Pi packages via bundled package manager'
  )
  const legacyAgentDir = join(sandbox, 'legacy-pi-agent')
  mkdirSync(legacyAgentDir, { recursive: true })
  writeFileSync(
    join(legacyAgentDir, 'settings.json'),
    JSON.stringify(
      {
        packages: [
          'npm:pi-claude-bridge',
          'git:github.com/taekwondodev/dev-footer',
          'https://github.com/taekwondodev/dev-footer.git@main',
          { source: 'https://github.com/taekwondodev/dev-hush.git@v1' },
          'git:github.com/taekwondodev/terminal-status-title',
        ],
      },
      null,
      2
    )
  )
  writeFileSync(piCalls, '')
  const legacyCleanupUpdate = spawnSync(
    process.execPath,
    [join(checkout, 'src', 'launcher.mjs'), 'update'],
    {
      cwd: sandbox,
      encoding: 'utf8',
      env: {
        ...process.env,
        DEV_PI_RELEASE: undefined,
        PI_CODING_AGENT_DIR: legacyAgentDir,
        NODE_OPTIONS: `--import=${join(sandbox, 'preload.mjs')}`,
        PATH: `${join(sandbox, 'pi', 'bin')}:${process.env.PATH}`,
      },
    }
  )
  assert.equal(legacyCleanupUpdate.status, 0, legacyCleanupUpdate.stderr)
  assert.equal(
    readFileSync(piCalls, 'utf8'),
    [
      'remove git:github.com/taekwondodev/dev-footer',
      'remove https://github.com/taekwondodev/dev-hush.git@v1',
      'remove git:github.com/taekwondodev/terminal-status-title',
      'update',
      '',
    ].join('\n'),
    'dev update normalizes and deduplicates legacy visual extension packages before updating Pi packages'
  )
  const updateCache = JSON.parse(
    readFileSync(join(checkout, '.dev', 'update-check.json'), 'utf8')
  ) as { readonly localHead: string; readonly remoteSha: string; readonly updateAvailable: boolean }
  assert.equal(updateCache.localHead, updated)
  assert.equal(updateCache.remoteSha, updated)
  assert.equal(updateCache.updateAvailable, false)
  const auditDelta = diffAudit(
    { kind: 'report', bySeverity: [{ severity: 'low', packages: ['ws'] }] },
    {
      kind: 'report',
      bySeverity: [
        { severity: 'high', packages: ['ws'] },
        { severity: 'moderate', packages: ['foo'] },
      ],
    }
  )
  assert.equal(auditDeltaRow(auditDelta), 'new: foo (moderate); worsened: ws (low->high)')
  assert.equal(
    auditDeltaRow(
      diffAudit(
        { kind: 'report', bySeverity: [{ severity: 'low', packages: ['ws'] }] },
        { kind: 'report', bySeverity: [{ severity: 'low', packages: ['ws'] }] }
      )
    ),
    'no new vulnerabilities (1 unchanged)'
  )
  assert.equal(
    extractNpmChangelogExcerpt(
      '# Changelog\n\n## [2.0.0]\n- breaking\n\n## 1.2.0-beta.1\n- beta\n\n## [1.1.0]\n- feature\n\n## [1.0.0]\n- init\n',
      '^1.0.0',
      '^2.0.0'
    ),
    '## [2.0.0]\n- breaking\n\n## 1.2.0-beta.1\n- beta\n\n## [1.1.0]\n- feature'
  )
  assert.equal(
    extractNpmChangelogExcerpt(
      '# Changelog\n\n## 1.2.0-beta.1\n- beta\n\n## 1.2.0\n- stable\n\n## 1.1.0\n- prev\n',
      '1.1.0',
      '1.2.0'
    ),
    '## 1.2.0\n- stable',
    'version heading match ignores prerelease headings with the same base prefix'
  )
  const symlinkPiTarget = join(sandbox, 'pi-symlink-target')
  mkdirSync(symlinkPiTarget, { recursive: true })
  writeFileSync(join(symlinkPiTarget, 'precious.txt'), 'do not delete\n')
  rmSync(candidate, { recursive: true, force: true })
  symlinkSync(symlinkPiTarget, candidate)
  await assert.rejects(
    Effect.runPromise(
      ensureCandidate('1.0.0' as PiVersion).pipe(
        Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))
      )
    ),
    /Pi candidate cache is not a real directory/,
    'a symlinked .dev/upgrade/pi is refused before touching its target'
  )
  assert.ok(
    existsSync(join(symlinkPiTarget, 'precious.txt')),
    'symlink target contents survive refused Pi candidate cache'
  )
  rmSync(candidate, { force: true })
  const cachedPiVersionDir = join(
    candidate,
    '1.0.0',
    'node_modules',
    '@earendil-works',
    'pi-coding-agent'
  )
  mkdirSync(join(cachedPiVersionDir, 'dist', 'dev-bundle'), { recursive: true })
  writeFileSync(
    join(cachedPiVersionDir, 'package.json'),
    JSON.stringify({
      name: '@earendil-works/pi-coding-agent',
      version: '1.0.0',
      types: 'dist/index.d.ts',
    })
  )
  writeFileSync(join(cachedPiVersionDir, 'dist', 'dev-bundle', 'index.js'), 'export {}\n')
  mkdirSync(join(candidate, '0.9.0'), { recursive: true })
  writeFileSync(join(candidate, '0.9.0', 'stale'), 'old\n')
  const cachedPi = await Effect.runPromise(
    ensureCandidate('1.0.0' as PiVersion).pipe(
      Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))
    )
  )
  assert.equal(cachedPi.cached, true, 'existing version cache entry is reused without downloading')
  assert.equal(
    existsSync(join(candidate, '0.9.0')),
    false,
    'stale Pi cache versions are pruned when reusing current version'
  )
  const depFixture = join(sandbox, 'dep-fixture')
  const dupPkgDir = join(depFixture, 'node_modules', 'dup-pkg')
  mkdirSync(dupPkgDir, { recursive: true })
  writeFileSync(
    join(dupPkgDir, 'package.json'),
    JSON.stringify({
      version: '2.0.0',
      repository: { url: 'git+https://github.com/example/dup-pkg.git' },
    })
  )
  writeFileSync(join(dupPkgDir, 'CHANGELOG.md'), '## 2.0.0\n- change\n\n## 1.0.0\n- old\n')
  const depChangelogs = join(checkout, '.dev', 'upgrade', 'npm-changelogs')
  const depEvidence = await Effect.runPromise(
    collectDependencyEvidence(
      [
        { name: 'dup-pkg', section: 'dependencies', from: '1.0.0', to: '2.0.0' },
        { name: 'dup-pkg', section: 'overrides', from: '1.0.0', to: '2.0.0' },
      ],
      depFixture,
      depChangelogs
    ).pipe(Effect.provide(NodeServices.layer))
  )
  assert.equal(depEvidence.length, 2)
  assert.equal(depEvidence[0].repository, 'https://github.com/example/dup-pkg')
  assert.equal(depEvidence[0].changelogPath, depEvidence[1].changelogPath)
  assert.ok(depEvidence[0].changelogPath !== undefined)

  await place('origin/main')
  const baseSha = git(['rev-parse', 'origin/main'])
  writeFileSync(
    join(worktree, 'package.json'),
    JSON.stringify({ type: 'module', scripts: manifest.scripts, config: { pi: '1.1.0' } })
  )
  writeFileSync(join(worktree, 'package-lock.json'), '{"packages":{}}\n')
  const committed = await Effect.runPromise(
    commitLocalBranch(
      baseSha,
      { from: '1.0.0' as PiVersion, to: '1.1.0' as PiVersion },
      [{ name: 'dup-pkg', section: 'dependencies', from: '1.0.0', to: '2.0.0' }],
      '2026-10-19'
    ).pipe(Effect.provide(Layer.merge(upgradeWorktreeLayer(root), NodeServices.layer)))
  )
  assert.equal(committed.branch, 'chore/upgrade-2026-10-19')
  assert.equal(
    git(['rev-parse', 'HEAD'], worktree),
    baseSha,
    'commitLocalBranch resets .dev/upgrade/worktree back to baseCommit'
  )
  git(['branch', '--delete', '--force', committed.branch])
  await place('origin/main')

  writeFileSync(join(checkout, '.dev', 'upgrade', 'checks.json'), '[]\n')
  await Effect.runPromise(
    writeDossier(
      {
        branch: undefined,
        baseCommit: baseSha,
        headCommit: undefined,
        pins: { from: '1.0.0' as PiVersion, to: '1.0.0' as PiVersion },
        changes: [],
        verification: {
          install: {
            step: 'install',
            command: 'npm update',
            passed: false,
            ms: 500,
            output: 'err',
          },
          checks: Option.none(),
          pi: Option.none(),
          audit: Option.none(),
          auditDelta: Option.none(),
          installScripts: Option.none(),
          dependencies: [],
        },
      },
      '2026-10-19'
    ).pipe(Effect.provide(NodeServices.layer))
  )
  assert.equal(
    existsSync(join(checkout, '.dev', 'upgrade', 'checks.json')),
    false,
    'install failure clears stale checks.json'
  )
  assert.equal(
    existsSync(depChangelogs),
    false,
    'install failure clears stale npm-changelogs directory'
  )
  await update()

  const summary = (checkPassed: boolean, addedInstallScripts: readonly string[] = []) =>
    renderSummary(
      {
        branch,
        baseCommit: '0123456789abcdef0123456789abcdef01234567',
        headCommit: 'fedcba9876543210fedcba9876543210fedcba98',
        pins: { from: '1.0.0' as PiVersion, to: '1.0.0' as PiVersion },
        changes: [{ name: 'esbuild', section: 'overrides', from: '0.28.1', to: '0.28.2' }],
        verification: {
          install: { step: 'install', command: 'npm update', passed: true, ms: 1000, output: '' },
          checks: Option.some({
            ms: 2000,
            output: '',
            outcomes: Option.some([
              {
                suite: 'smoke',
                command: 'node tests/smoke.ts',
                passed: checkPassed,
                ms: 1000,
                output: checkPassed ? '' : 'boom\n',
              },
            ]),
          }),
          pi: Option.none(),
          audit: Option.some({ kind: 'report', bySeverity: [] }),
          auditDelta: Option.some({
            kind: 'delta',
            added: [],
            worsened: [],
            resolved: [],
            unchangedCount: 0,
          }),
          installScripts: Option.some({
            added: addedInstallScripts,
            removed: [],
            unchanged: ['esbuild'],
          }),
          dependencies: [],
        },
      },
      '2026-10-15'
    )
  assert.match(summary(false), /### Failures\n\n#### `smoke`/)
  const green = summary(true)
  assert.match(green, /\| Install scripts \| no new install scripts \(1 unchanged\) \|/)
  assert.doesNotMatch(
    green,
    /\| Install scripts \|.*new:/,
    'unchanged install scripts produce no new-script alarm'
  )
  assert.match(
    summary(true, ['new-helper']),
    /\| Install scripts \| new: `new-helper`; 1 unchanged \|/,
    'newly added install scripts are surfaced explicitly'
  )
  assert.match(green, /\| Dev audit \| no known vulnerabilities \|/)
  assert.match(green, /\| `esbuild` \| overrides \| 0\.28\.1 \| 0\.28\.2 \|/)
  assert.doesNotMatch(green, /### Failures/, 'a green summary has no failure section')
  const emptyDelta = { added: [], removed: [], changed: [] }
  assert.equal(
    describePiSurfaces({
      exports: emptyDelta,
      declarations: emptyDelta,
      tools: emptyDelta,
      internals: emptyDelta,
    }),
    'unchanged (SDK exports, native tools, internal contracts)'
  )
  assert.match(
    describePiSurfaces({
      exports: emptyDelta,
      declarations: emptyDelta,
      tools: emptyDelta,
      internals: { added: [], removed: ['compaction:prepareCompaction'], changed: [] },
    }),
    /internal contracts: 1 removed \(`compaction:prepareCompaction`\)/
  )

  const realPiAgentDir = join(sandbox, 'readonly-pi-agent')
  mkdirSync(realPiAgentDir, { recursive: true })
  const readonlySettings = join(realPiAgentDir, 'settings.json')
  writeFileSync(readonlySettings, '{not valid json', { mode: 0o444 })
  const badSettingsResult = spawnSync(
    process.execPath,
    [join(source, 'scripts', 'pi-packages.ts'), 'remove', 'git:github.com/example/nonexistent'],
    {
      cwd: source,
      encoding: 'utf8',
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: realPiAgentDir,
      },
    }
  )
  assert.notEqual(
    badSettingsResult.status,
    0,
    'pi-packages remove must fail when Pi settings.json has load/write errors'
  )
  assert.match(badSettingsResult.stderr, /Failed to persist Pi settings/)

  const providerFixture = join(sandbox, 'pi-provider-fixture')
  mkdirSync(join(providerFixture, 'node_modules', 'typescript', 'bin'), { recursive: true })
  writeFileSync(join(providerFixture, 'node_modules', 'typescript', 'bin', 'tsc'), '')
  mkdirSync(join(providerFixture, 'packages', 'ai', 'src', 'providers', 'data'), {
    recursive: true,
  })
  writeFileSync(
    join(providerFixture, 'packages', 'ai', 'src', 'providers', 'data', 'anthropic.json'),
    '{}'
  )
  const { buildPiBundle } = (await import(
    pathToFileURL(join(source, 'scripts', 'build-pi.ts')).href
  )) as typeof import('../scripts/build-pi.ts')
  const savedProviders = process.env.DEV_PI_PROVIDERS
  try {
    process.env.DEV_PI_PROVIDERS = 'nonexistent-provider-id'
    await assert.rejects(
      () => buildPiBundle(source, { piRoot: providerFixture }),
      /unknown provider/,
      'build-pi must reject unknown DEV_PI_PROVIDERS entries'
    )
    process.env.DEV_PI_PROVIDERS = ' , , '
    await assert.rejects(
      () => buildPiBundle(source, { piRoot: providerFixture }),
      /valid provider names/,
      'build-pi must reject empty DEV_PI_PROVIDERS lists'
    )
  } finally {
    if (savedProviders === undefined) delete process.env.DEV_PI_PROVIDERS
    else process.env.DEV_PI_PROVIDERS = savedProviders
  }

  const revisionOutcome = await revisionWork
  if (!revisionOutcome.ok) throw revisionOutcome.error
  console.log(
    'upgrade cleanup and maintenance: update alias, Pi preparation rename, pi update after dev update and its failure, candidate cleanup, main cleanup, squash, scope, lock, repeat, path reuse, in-place worktree reuse beside a running session, dist cache cleanup, report rendering, post-checkout artifact builds and the worktree claim passed'
  )
} finally {
  await revisionWork
  if (persistentMaintain !== undefined) {
    if (persistentMaintain.connected) persistentMaintain.disconnect()
    if (persistentMaintain.exitCode === null) {
      const exited = once(persistentMaintain, 'exit')
      persistentMaintain.kill('SIGTERM')
      try {
        await within(exited, 3_000, 'persistentMaintain to exit on SIGTERM')
      } catch {
        persistentMaintain.kill('SIGKILL')
        await within(exited, 2_000, 'persistentMaintain to exit on SIGKILL').catch(() => undefined)
      }
    }
  }
  authority.close()
  rmSync(sandbox, { recursive: true, force: true })
}
