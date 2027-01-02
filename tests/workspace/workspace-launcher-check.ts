import { FIXTURE_MANIFEST, writeProfileFixture } from '../profile-fixture.ts'
import { MANIFEST_FILE } from '../../src/launcher/profiles.ts'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type * as Pi from '@earendil-works/pi-coding-agent'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Scope from 'effect/Scope'
import { LAUNCHER_CLI_ITEMS } from '../../src/launcher/cli.ts'
import {
  bindPiRuntimeLifecycle,
  filterToolExpansionStatus,
  installYoloEditorBorder,
  showUpdateNotice,
} from '../../src/launcher/pi-hooks.ts'
import { resolveRepositoryTrust } from '../../src/launcher/project-trust.ts'
import {
  PI_INTERNAL_CONTRACTS,
  loadPiAiCompactionHelpers,
  loadPiCompactionInternals,
  loadPiPickerModules,
  loadPiProjectTrustResolver,
} from '../../src/core/pi-internals.ts'
import { PiError } from '../../src/core/pi-runtime.ts'
import { runWorkspaceList } from '../../src/workspace/command.ts'
import { makeWorkspaceLifecycle } from '../../src/workspace/lifecycle.ts'
import { acquireMaintenance, acquireRuntime } from '../../src/workspace/runtime-coordination.ts'
import { loadInstalledPi, makeClaims } from './workspace-check-support.ts'
import { openLifecycle } from './workspace-test-lifecycle.ts'

type SessionMessage = Parameters<Pi.SessionManager['appendMessage']>[0]

const devRoot = fileURLToPath(new URL('../..', import.meta.url))

const { pi, packageInfo, importFromPi } = await loadInstalledPi()
let repoTemplate: string | undefined
const initRepository = (cwd: string) => {
  if (repoTemplate === undefined) {
    repoTemplate = join(sandbox, '.repo-template')
    mkdirSync(repoTemplate)
    const git = (args: readonly string[]) => execFileSync('git', [...args], { cwd: repoTemplate })
    git(['init', '--quiet', '-b', 'main'])
    writeFileSync(join(repoTemplate, 'tracked.txt'), 'launcher fixture\n')
    git(['add', 'tracked.txt'])
    git([
      '-c',
      'user.name=Launcher Fixture',
      '-c',
      'user.email=launcher@example.invalid',
      'commit',
      '--quiet',
      '-m',
      'fixture',
    ])
  }
  cpSync(repoTemplate, cwd, { recursive: true })
}
const writeNamedSkill = (directory: string, name: string): string => {
  mkdirSync(join(directory, name), { recursive: true })
  const file = join(directory, name, 'SKILL.md')
  writeFileSync(
    file,
    ['---', `name: ${name}`, `description: ${name} fixture skill`, '---', name, ''].join('\n')
  )
  return file
}
const pathsUnder = (root: string) =>
  readdirSync(root, { recursive: true, encoding: 'utf8' }).toSorted()
const authorityFiles = (root: string) =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => {
      const path = join(entry.parentPath, entry.name)
      return `${relative(root, path)} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`
    })
    .toSorted()

const ignored = (path: string) =>
  spawnSync('git', ['check-ignore', '--quiet', '--no-index', path], { cwd: devRoot }).status

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'dev-workspace-launcher-check-')))
const profiles = writeProfileFixture(join(sandbox, 'profiles'))
const { claim, passed } = makeClaims()
let persistentDriverProcess: ReturnType<typeof spawn> | undefined
try {
  const repo = join(sandbox, 'repo')
  const dataHome = join(sandbox, 'data')
  const authorityRoot = join(sandbox, 'authority')
  mkdirSync(repo)
  mkdirSync(dataHome, { mode: 0o700 })
  initRepository(repo)

  const sessions = pi.SessionManager.create(repo, join(dataHome, 'sessions'))
  const user: SessionMessage = {
    role: 'user',
    content: 'bound conversation',
    timestamp: Date.now(),
  }
  const assistant: SessionMessage = {
    role: 'assistant',
    content: [{ type: 'text', text: 'history that must survive' }],
    api: 'openai-completions',
    provider: 'fixture',
    model: 'fixture',
    stopReason: 'stop',
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  }
  sessions.appendMessage(user)
  sessions.appendMessage(assistant)
  const sessionFile = sessions.getSessionFile()
  if (sessionFile === undefined || !existsSync(sessionFile))
    throw new Error('Pi did not persist the fixture conversation')
  const conversation = { sessionId: sessions.getSessionId(), sessionFile, dataHome }

  const lifecycle = await openLifecycle({ root: authorityRoot })
  const allocator = await lifecycle.attach({
    conversation: {
      sessionId: 'launcher-allocator',
      sessionFile: join(sandbox, 'allocator.jsonl'),
      dataHome,
    },
    cwd: repo,
  })
  const allocated = await allocator.authorize({ kind: 'delegated-write' })
  if (allocated.kind !== 'ready' || allocated.grant.taskId === undefined)
    throw new Error('The fixture could not allocate a managed workspace')
  await allocator.close()
  const bound = await lifecycle.attach({ conversation, cwd: repo })
  await bound.handoff(
    await bound.select({
      taskId: allocated.grant.taskId,
      workspaceId: allocated.grant.workspaceId,
    }),
    async () => 'confirmed'
  )
  assert.equal(bound.binding.workspaceId, allocated.grant.workspaceId)
  await bound.close()
  writeFileSync(join(allocated.grant.checkout, 'unfinished.txt'), 'kept by the allocation sweep\n')

  const switchSessions = pi.SessionManager.create(repo, join(dataHome, 'sessions'))
  switchSessions.appendMessage(user)
  switchSessions.appendMessage(assistant)
  const switchFile = switchSessions.getSessionFile()
  if (switchFile === undefined || !existsSync(switchFile))
    throw new Error('Pi did not persist the switching conversation')
  const switchConversation = {
    sessionId: switchSessions.getSessionId(),
    sessionFile: switchFile,
    dataHome,
  }
  const switchAllocator = await lifecycle.attach({
    conversation: {
      sessionId: 'launcher-switch-allocator',
      sessionFile: join(sandbox, 'switch-allocator.jsonl'),
      dataHome,
    },
    cwd: repo,
  })
  const switchTarget = await switchAllocator.authorize({ kind: 'delegated-write' })
  if (switchTarget.kind !== 'ready' || switchTarget.grant.taskId === undefined)
    throw new Error('The fixture could not allocate a switch target')
  await switchAllocator.close()
  const switching = await lifecycle.attach({ conversation: switchConversation, cwd: repo })
  const switchSource = switching.binding.workspaceId
  const unstarted = await switching.select({
    taskId: switchTarget.grant.taskId,
    workspaceId: switchTarget.grant.workspaceId,
  })

  await lifecycle.close()
  rmSync(allocated.grant.checkout, { recursive: true, force: true })
  const historyBefore = createHash('sha256').update(readFileSync(sessionFile)).digest('hex')

  const driverPrelude = `
    import { launch } from ${JSON.stringify(new URL('../../src/launcher/runtime.ts', import.meta.url).href)}
    import { WorkspaceError } from ${JSON.stringify(new URL('../../src/workspace/domain.ts', import.meta.url).href)}
    import { makeWorkspaceLifecycle } from ${JSON.stringify(new URL('../../src/workspace/lifecycle.ts', import.meta.url).href)}
    const stopAfterAttach = lifecycle => ({
      ...lifecycle,
      attach: input =>
        lifecycle.attach(input).pipe(
          Effect.tap(attachment =>
            Effect.sync(() => {
              const { workspaceId, taskId, cwd } = attachment.binding
              process.stdout.write(JSON.stringify({ workspaceId, taskId, cwd }) + '\\n')
            })
          ),
          Effect.tap(attachment => attachment.close),
          Effect.andThen(
            Effect.fail(
              new WorkspaceError({ outcome: 'blocked', message: 'launcher check stops after attach' })
            )
          )
        ),
    })
  `
  const driver = `
    import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
    import * as Effect from 'effect/Effect'
    ${driverPrelude}
    const root = process.env.LAUNCHER_CHECK_ROOT
    const workspaceLifecycle = Effect.suspend(() =>
      root === undefined || root.length === 0
        ? Effect.die(new Error('the launcher check requires a temporary authority root'))
        : makeWorkspaceLifecycle({ root }).pipe(
            Effect.tap(() =>
              Effect.addFinalizer(() =>
                Effect.sync(() => {
                  if (process.env.REPORT_OPEN === '1')
                    process.stderr.write('authority worker exited\\n')
                })
              )
            ),
            Effect.map(lifecycle => {
              if (process.env.REPORT_OPEN === '1') process.stderr.write('authority opened\\n')
              return process.env.STOP_AFTER_ATTACH === '1' ? stopAfterAttach(lifecycle) : lifecycle
            })
          )
    )
    NodeRuntime.runMain(launch(process.argv.slice(1), {
      workspaceLifecycle,
      coordination: { installationPath: ${JSON.stringify(sandbox)}, namespacePath: root },
    }), {
      disableErrorReporting: true,
    })
  `

  const persistentDriver = `
    import * as ConfigProvider from 'effect/ConfigProvider'
    import * as Effect from 'effect/Effect'
    import * as Exit from 'effect/Exit'
    ${driverPrelude}
    const originalEnv = { ...process.env }
    const origStdoutWrite = process.stdout.write.bind(process.stdout)
    const origStderrWrite = process.stderr.write.bind(process.stderr)
    const applyEnv = nextEnv => {
      for (const key of Object.keys(process.env))
        if (!(key in nextEnv)) delete process.env[key]
      for (const [key, value] of Object.entries(nextEnv))
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
    }
    process.on('message', async message => {
      if (message === null || typeof message !== 'object' || !('id' in message)) return
      const { id, args, env } = message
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
      let code = 0
      try {
        const root = process.env.LAUNCHER_CHECK_ROOT
        const workspaceLifecycle = Effect.suspend(() =>
          root === undefined || root.length === 0
            ? Effect.die(new Error('the launcher check requires a temporary authority root'))
            : makeWorkspaceLifecycle({ root }).pipe(
                Effect.tap(() =>
                  Effect.addFinalizer(() =>
                    Effect.sync(() => {
                      if (process.env.REPORT_OPEN === '1')
                        process.stderr.write('authority worker exited\\n')
                    })
                  )
                ),
                Effect.map(lifecycle => {
                  if (process.env.REPORT_OPEN === '1') process.stderr.write('authority opened\\n')
                  return process.env.STOP_AFTER_ATTACH === '1' ? stopAfterAttach(lifecycle) : lifecycle
                })
              )
        )
        const exit = await Effect.runPromiseExit(
          launch(args, {
            workspaceLifecycle,
            coordination: { installationPath: ${JSON.stringify(sandbox)}, namespacePath: root },
          }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
        )
        code = Exit.isFailure(exit) ? 1 : (typeof process.exitCode === 'number' ? process.exitCode : 0)
      } catch (cause) {
        code = 1
        stderr += String(cause) + '\\n'
      } finally {
        process.stdout.write = origStdoutWrite
        process.stderr.write = origStderrWrite
        process.exitCode = 0
        applyEnv(originalEnv)
      }
      process.send?.({ id, code, stdout, stderr })
    })
  `

  const launches = new Set<ReturnType<typeof execFile>>()
  const persistent = spawn(process.execPath, ['--input-type=module', '-e', persistentDriver], {
    cwd: devRoot,
    env: { ...process.env, PI_OFFLINE: '1' },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  persistentDriverProcess = persistent
  const pendingPersistent = new Map<
    number,
    (result: { code: number | null; stdout: string; stderr: string }) => void
  >()
  let nextPersistentId = 0
  persistent.on('message', (reply: unknown) => {
    if (reply === null || typeof reply !== 'object' || !('id' in reply)) return
    const parsed = reply as { id: number; code: number | null; stdout: string; stderr: string }
    const resolve = pendingPersistent.get(parsed.id)
    if (resolve === undefined) return
    pendingPersistent.delete(parsed.id)
    resolve({ code: parsed.code, stdout: parsed.stdout, stderr: parsed.stderr })
  })
  persistent.once('exit', () => {
    for (const resolve of pendingPersistent.values())
      resolve({ code: null, stdout: '', stderr: 'persistent launcher check driver exited' })
    pendingPersistent.clear()
  })
  process.on('exit', () => {
    persistent.kill('SIGKILL')
    for (const launch of launches) launch.kill('SIGKILL')
  })
  const runLauncherFresh = (
    args: readonly string[],
    env: Readonly<Record<string, string | undefined>>
  ) =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>(resolveRun => {
      const launch = execFile(
        process.execPath,
        ['--input-type=module', '-e', driver, '--', ...args],
        {
          cwd: devRoot,
          env,
          timeout: 60000,
        },
        (error, stdout, stderr) => {
          launches.delete(launch)

          const status = error === null ? 0 : error.code
          resolveRun({ code: typeof status === 'number' ? status : null, stdout, stderr })
        }
      )
      launches.add(launch)
    })
  const runLauncher = (args: readonly string[], env: Readonly<Record<string, string>> = {}) => {
    const mergedEnv: Readonly<Record<string, string | undefined>> = {
      ...process.env,
      PI_OFFLINE: '1',
      LAUNCHER_CHECK_ROOT: authorityRoot,
      DEV_PROFILES: profiles.root,
      ...env,
    }
    if ('DEV_PI_RELEASE' in env || env.DEV_PROBE_RUNTIME === '1')
      return runLauncherFresh(args, mergedEnv)
    return new Promise<{ code: number | null; stdout: string; stderr: string }>(resolveRun => {
      const id = ++nextPersistentId
      pendingPersistent.set(id, resolveRun)
      persistent.send({ id, args, env: mergedEnv })
    })
  }
  await claim(
    'runtime startup acquires one worker before loading Pi and closes it on load failure without provisioning authority storage; non-runtime modes acquire none',
    async () => {
      const unopenedRoot = join(sandbox, 'prestarted-authority')
      const home = join(sandbox, 'prestarted-home')
      mkdirSync(join(home, '.agents', 'skills'), { recursive: true })
      const env = { HOME: home, LAUNCHER_CHECK_ROOT: unopenedRoot, REPORT_OPEN: '1' }
      const failed = await runLauncher(['--cwd', repo, '--data-home', dataHome], {
        ...env,
        DEV_PI_RELEASE: join(sandbox, 'missing-pi'),
      })
      assert.equal(failed.code, 1, failed.stderr)
      assert.match(failed.stderr, /Cannot read the Pi release/)
      assert.equal(failed.stderr.split('authority opened').length - 1, 1, failed.stderr)
      assert.match(failed.stderr, /authority worker exited/)
      assert.ok(!existsSync(unopenedRoot))
      for (const mode of [
        ['--help'],
        ['--diagnostics'],
        ['--save-profile', profiles.defaultProfile],
      ]) {
        const result = await runLauncher([...mode, '--cwd', repo, '--data-home', dataHome], env)
        assert.equal(result.code, 0, result.stderr)
        assert.ok(!result.stderr.includes('authority opened'), result.stderr)
        assert.ok(!existsSync(unopenedRoot))
      }
    }
  )
  await claim(
    'a new conversation without a terminal outside any Git repository runs in non-Git mode without opening the authority, and --continue/--resume stay outside the authority',
    async () => {
      const outside = join(sandbox, 'outside-git')
      mkdirSync(join(outside, 'plain'), { recursive: true })
      const nonGitData = join(sandbox, 'outside-git-data')
      const probe = await runLauncher(
        ['--cwd', outside, '--data-home', nonGitData, '--profile', profiles.defaultProfile],
        { REPORT_OPEN: '1', DEV_PROBE_RUNTIME: '1' }
      )
      assert.equal(probe.code, 0, probe.stderr)
      assert.ok(probe.stdout.includes('runtime probe: ok'), probe.stdout)
      assert.ok(!probe.stderr.includes('authority opened'), probe.stderr)
      assert.ok(!existsSync(join(outside, '.git')), 'no repository was created')

      const savedNonGitSession = join(nonGitData, 'sessions', 'saved-non-git.jsonl')
      mkdirSync(join(nonGitData, 'sessions'), { recursive: true, mode: 0o700 })
      writeFileSync(
        savedNonGitSession,
        `${[
          JSON.stringify({
            type: 'session',
            version: 3,
            id: 'saved-non-git-session',
            timestamp: '2026-01-01T00:00:00Z',
            cwd: outside,
          }),
          JSON.stringify({
            type: 'custom',
            id: 'p1',
            parentId: null,
            timestamp: '2026-01-01T00:00:01Z',
            customType: 'dev/profile',
            data: { profile: profiles.defaultProfile, source: 'configured default' },
          }),
          JSON.stringify({
            type: 'custom',
            id: 'm1',
            parentId: 'p1',
            timestamp: '2026-01-01T00:00:02Z',
            customType: 'dev/mode',
            data: { mode: 'non-git' },
          }),
        ].join('\n')}\n`,
        { mode: 0o600 }
      )

      const continued = await runLauncher(
        ['--continue', '--cwd', outside, '--data-home', nonGitData],
        { REPORT_OPEN: '1', DEV_PROBE_RUNTIME: '1' }
      )
      assert.equal(continued.code, 0, continued.stderr)
      assert.ok(continued.stdout.includes('runtime probe: ok'), continued.stdout)
      assert.ok(!continued.stderr.includes('authority opened'), continued.stderr)

      const resumed = await runLauncher(
        ['--cwd', repo, '--resume', savedNonGitSession, '--data-home', nonGitData],
        { REPORT_OPEN: '1', DEV_PROBE_RUNTIME: '1' }
      )
      assert.equal(resumed.code, 0, resumed.stderr)
      assert.ok(resumed.stdout.includes('runtime probe: ok'), resumed.stdout)
      assert.ok(!resumed.stderr.includes('authority opened'), resumed.stderr)
    }
  )
  await claim(
    'diagnostics and profile saving outside any Git repository keep their own handling instead of looking for repositories',
    async () => {
      const outside = join(sandbox, 'outside-git')
      const diagnostics = await runLauncher([
        '--diagnostics',
        '--cwd',
        outside,
        '--data-home',
        dataHome,
      ])
      assert.equal(diagnostics.code, 0, diagnostics.stderr)
      assert.ok(diagnostics.stdout.startsWith(`cwd: ${outside}\n`), diagnostics.stdout)
      const saved = await runLauncher([
        '--save-profile',
        profiles.defaultProfile,
        '--cwd',
        outside,
        '--data-home',
        dataHome,
      ])
      assert.equal(saved.code, 0, saved.stderr)
      assert.match(saved.stdout, /^saved profile /)
    }
  )
  const resumeArgs = (resumed: string) => [
    '--resume',
    resumed,
    '--data-home',
    dataHome,
    '--profile',
    profiles.defaultProfile,
  ]
  await claim(
    'dev --resume of a conversation whose workspace was removed exits 1, names the unchanged conversation file and directs the user to resolve that refusal without recreating the workspace',
    async () => {
      const outcome = await runLauncher(resumeArgs(sessionFile))
      assert.equal(outcome.code, 1, outcome.stderr)
      assert.match(outcome.stderr, /gone and will not be recreated/)
      assert.ok(outcome.stderr.includes(sessionFile), outcome.stderr)
      assert.match(
        outcome.stderr,
        /existing conversation file and its saved history were not modified/
      )
      assert.match(outcome.stderr, /Resolve the reported refusal before retrying this conversation/)
      assert.ok(!outcome.stderr.includes('will reach the same refusal'), outcome.stderr)
      assert.ok(!outcome.stderr.includes('dev --cwd PATH'), outcome.stderr)
      assert.equal(
        createHash('sha256').update(readFileSync(sessionFile)).digest('hex'),
        historyBefore,
        'the conversation file and its history are unchanged'
      )
      assert.ok(!existsSync(allocated.grant.checkout), 'the removed workspace was not recreated')
    }
  )

  await claim(
    'dev --resume of a conversation whose host died withdraws its switch that never reached that host, returning it durably to the last confirmed workspace',
    async () => {
      const withdrawal = await runLauncher(resumeArgs(switchFile), { STOP_AFTER_ATTACH: '1' })
      assert.equal(withdrawal.code, 1, withdrawal.stderr)
      assert.match(withdrawal.stderr, /launcher check stops after attach/)
      assert.deepEqual(JSON.parse(withdrawal.stdout.trim().split('\n').at(-1) ?? '{}'), {
        workspaceId: switchSource,
        cwd: repo,
      })
      const afterWithdrawal = await openLifecycle({ root: authorityRoot })
      try {
        assert.equal(
          (await afterWithdrawal.inspect({}))
            .flatMap(view => view.pending)
            .find(item => item.id === unstarted.operationId)?.stage,
          undefined,
          'the unstarted switch was withdrawn, so it is no longer pending'
        )
        const reopened = await afterWithdrawal.attach({
          conversation: switchConversation,
          cwd: repo,
        })
        assert.equal(reopened.binding.workspaceId, switchSource, 'the withdrawal was durable')
        await reopened.close()
      } finally {
        await afterWithdrawal.close()
      }
    }
  )

  await claim(
    'dev --resume of a conversation live in another lifecycle on the same authority exits 1 with guidance instead of taking it over',
    async () => {
      const liveElsewhere = await openLifecycle({ root: authorityRoot })
      const liveConversation = await liveElsewhere.attach({
        conversation: switchConversation,
        cwd: repo,
      })
      const refused = await runLauncher(resumeArgs(switchFile), { STOP_AFTER_ATTACH: '1' })
      await liveConversation.close()
      await liveElsewhere.close()
      assert.equal(refused.code, 1, refused.stderr)
      assert.match(refused.stderr, /open in another dev session/)
      assert.ok(refused.stderr.includes(switchFile), refused.stderr)
    }
  )

  await claim(
    'DEV_PROBE_RUNTIME=1 builds its Pi runtime on the binding the workspace host prepares and commits, exits 0 with Pi state only under a disposable HOME, and loads a profile skill from the installation profiles into the catalog',
    async () => {
      const probeHome = join(sandbox, 'probe-home')
      mkdirSync(join(probeHome, '.agents', 'skills'), { recursive: true })
      const probeEnv = {
        HOME: probeHome,
        LAUNCHER_CHECK_ROOT: join(sandbox, 'probe-authority'),
        DEV_PROBE_RUNTIME: '1',
      }
      const probed = await runLauncher(
        ['--cwd', repo, '--data-home', dataHome, '--profile', profiles.defaultProfile],
        { ...probeEnv, REPORT_OPEN: '1' }
      )
      assert.equal(probed.code, 0, probed.stderr)
      assert.equal(probed.stderr.split('authority opened').length - 1, 1, probed.stderr)
      assert.match(probed.stderr, /authority worker exited/)
      assert.match(probed.stdout, /^runtime probe: ok$/m)
      assert.match(probed.stdout, /^skills loaded: 0$/m)
      assert.ok(existsSync(join(probeHome, '.pi', 'agent')), 'Pi kept its state in the probe HOME')
      const stacked = await runLauncher(
        ['--cwd', repo, '--data-home', dataHome, '--profile', profiles.skillProfile],
        probeEnv
      )
      assert.equal(stacked.code, 0, stacked.stderr)
      assert.match(stacked.stdout, /^skills loaded: 1$/m)
      assert.ok(
        stacked.stdout.includes(`${profiles.skill} -> ${join(profiles.skillPath, 'SKILL.md')}`),
        stacked.stdout
      )
    }
  )

  await claim(
    'DEV_PROBE_RUNTIME=1 gives the lead project skills over profile skills, profile skills over ~/.agents/skills and ~/.agents/skills over Pi package skills, keeping one skill per name',
    async () => {
      const home = join(sandbox, 'precedence-home')
      const project = join(sandbox, 'precedence-repo')
      const packageRoot = join(sandbox, 'precedence-package')
      const stack = writeProfileFixture(join(sandbox, 'precedence-profiles'))
      mkdirSync(project)
      initRepository(project)
      const layers = {
        project: join(project, '.agents', 'skills'),
        profile: stack.skillsPath,
        user: join(home, '.agents', 'skills'),
        package: join(packageRoot, 'skills'),
      }
      const winners = {
        'project-wins': writeNamedSkill(layers.project, 'project-wins'),
        [stack.skill]: join(stack.skillPath, 'SKILL.md'),
        'user-wins': writeNamedSkill(layers.user, 'user-wins'),
        'package-only': writeNamedSkill(layers.package, 'package-only'),
      }
      for (const layer of [layers.profile, layers.user, layers.package])
        writeNamedSkill(layer, 'project-wins')
      for (const layer of [layers.user, layers.package]) writeNamedSkill(layer, stack.skill)
      writeNamedSkill(layers.package, 'user-wins')
      mkdirSync(join(home, '.pi', 'agent'), { recursive: true })
      writeFileSync(
        join(home, '.pi', 'agent', 'settings.json'),
        `${JSON.stringify({ packages: [packageRoot] })}\n`
      )
      const probed = await runLauncher(
        ['--cwd', project, '--data-home', dataHome, '--profile', stack.skillProfile],
        {
          DEV_PROFILES: stack.root,
          DEV_PROBE_RUNTIME: '1',
          HOME: home,
          LAUNCHER_CHECK_ROOT: join(sandbox, 'probe-authority'),
        }
      )
      assert.equal(probed.code, 0, probed.stderr)
      const provenance = probed.stdout
        .slice(probed.stdout.indexOf('skill provenance:\n') + 'skill provenance:\n'.length)
        .split('\n')
        .filter(line => line.includes(' -> '))
        .toSorted()
      assert.deepEqual(
        provenance,
        Object.entries(winners)
          .map(([name, file]) => `${name} -> ${file}`)
          .toSorted(),
        probed.stdout
      )
    }
  )

  await claim(
    'a new conversation launched with a --cwd behind a symlink, such as /tmp on macOS, opens in the real checkout path',
    async () => {
      const linked = join(sandbox, 'repo-link')
      symlinkSync(repo, linked)
      const attached = await runLauncher(
        ['--cwd', linked, '--data-home', dataHome, '--profile', profiles.defaultProfile],
        {
          STOP_AFTER_ATTACH: '1',
          HOME: join(sandbox, 'probe-home'),
          LAUNCHER_CHECK_ROOT: join(sandbox, 'probe-authority'),
        }
      )
      assert.equal(attached.code, 1, attached.stderr)
      assert.match(attached.stderr, /launcher check stops after attach/)
      const binding = JSON.parse(attached.stdout.trim().split('\n').at(-1) ?? '{}') as {
        readonly cwd?: string
      }
      assert.equal(binding.cwd, repo, 'attached checkout cwd must resolve symlink to real path')
      const probed = await runLauncher(
        ['--cwd', linked, '--data-home', dataHome, '--profile', profiles.defaultProfile],
        {
          DEV_PROBE_RUNTIME: '1',
          HOME: join(sandbox, 'probe-home'),
          LAUNCHER_CHECK_ROOT: join(sandbox, 'probe-authority'),
        }
      )
      assert.equal(probed.code, 0, probed.stderr)
      assert.match(probed.stdout, /^runtime probe: ok$/m)
    }
  )

  const secondRepo = join(sandbox, 'second-repo')
  const notGit = join(sandbox, 'not-git')
  const readOnlyHome = join(sandbox, 'read-only-home')
  const unusedDataHome = join(sandbox, 'read-only-data')
  for (const path of [secondRepo, notGit, readOnlyHome]) mkdirSync(path)
  initRepository(secondRepo)
  const ceiling = { GIT_CEILING_DIRECTORIES: sandbox }
  assert.notEqual(
    spawnSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: notGit,
      env: { ...process.env, ...ceiling },
    }).status,
    0,
    'the non-Git fixture directory is outside every repository'
  )
  const inspectRoot = join(sandbox, 'inspect-authority')
  const inspectLifecycle = await openLifecycle({ root: inspectRoot })
  const writerGrant = async (cwd: string, sessionId: string) => {
    const writer = await inspectLifecycle.attach({
      conversation: { sessionId, sessionFile: join(sandbox, `${sessionId}.jsonl`), dataHome },
      cwd,
    })
    const admitted = await writer.authorize({ kind: 'write' })
    await writer.close()
    if (admitted.kind !== 'ready' || admitted.grant.taskId === undefined)
      throw new Error(`The fixture could not reserve a task in ${cwd}`)
    return { ...admitted.grant, taskId: admitted.grant.taskId }
  }
  let firstGrant: Awaited<ReturnType<typeof writerGrant>>
  let secondGrant: Awaited<ReturnType<typeof writerGrant>>
  try {
    firstGrant = await writerGrant(repo, 'inspect-first')
    secondGrant = await writerGrant(secondRepo, 'inspect-second')
  } finally {
    await inspectLifecycle.close()
  }
  assert.notEqual(firstGrant.repositoryId, secondGrant.repositoryId)

  const jsonlBefore = pathsUnder(sandbox).filter(path => path.endsWith('.jsonl'))
  const readOnly = (
    root: string,
    args: readonly string[],
    env: Readonly<Record<string, string>> = {}
  ) =>
    runLauncher(args, {
      LAUNCHER_CHECK_ROOT: root,
      DEV_DATA_HOME: unusedDataHome,
      HOME: readOnlyHome,
      ...ceiling,
      ...env,
    })

  const absentParent = join(sandbox, 'absent-authority')
  const absentRoot = join(absentParent, 'root')
  await claim(
    'dev workspace list outside a Git repository lists nothing, exits 2, points to --cwd PATH and never opens the authority',
    async () => {
      const outsideGit = await readOnly(absentRoot, ['--cwd', notGit, 'workspace', 'list'], {
        REPORT_OPEN: '1',
      })
      assert.equal(outsideGit.code, 2, outsideGit.stderr)
      assert.equal(outsideGit.stdout, '', 'nothing is listed for a directory outside Git')
      assert.equal(
        outsideGit.stderr,
        'dev workspace list requires a Git repository; run dev from a Git checkout or pass --cwd PATH.\n'
      )
    }
  )

  await claim(
    'dev workspace against an authority that does not exist yet reports no records, exits 0 and creates neither the root nor its parent',
    async () => {
      const emptyList = await readOnly(absentRoot, ['--cwd', repo, 'workspace'])
      assert.equal(emptyList.code, 0, emptyList.stderr)
      assert.equal(emptyList.stdout, 'No checkouts found.\n')
      assert.ok(
        !existsSync(absentParent),
        'reading an authority that does not exist provisions nothing'
      )
    }
  )

  await claim(
    'dev workspace list reports a corrupt catalog with exit 1 and no listing, leaves every authority file byte-identical, and after repair the same records answer again, so nothing was reinitialized',
    async () => {
      const catalogPath = join(inspectRoot, 'authority.sqlite')
      const setCatalogPayload = (payload: string) => {
        const catalog = new DatabaseSync(catalogPath)
        try {
          const row = catalog
            .prepare('SELECT payload FROM repositories WHERE id=?')
            .get(secondGrant.repositoryId)
          if (typeof row?.payload !== 'string')
            throw new Error('The catalog fixture row is missing')
          catalog
            .prepare('UPDATE repositories SET payload=? WHERE id=?')
            .run(payload, secondGrant.repositoryId)
          return row.payload
        } finally {
          catalog.close()
        }
      }
      const intactPayload = setCatalogPayload('[]')
      const damaged = authorityFiles(inspectRoot)
      const reported = await readOnly(inspectRoot, ['--cwd', secondRepo, 'workspace', 'list'])
      assert.equal(reported.code, 1, reported.stderr)
      assert.equal(reported.stdout, '', 'a damaged authority is not presented as a listing')
      assert.match(reported.stderr, /^Checkout inspection failed: Corrupt (?:saved )?repository/)
      assert.deepEqual(
        authorityFiles(inspectRoot),
        damaged,
        'the damaged authority is left as found'
      )
      setCatalogPayload(intactPayload)
      const repaired = await readOnly(inspectRoot, ['--cwd', secondRepo, 'workspace', 'list'])
      assert.equal(repaired.code, 0, repaired.stderr)
      const lines = repaired.stdout.trimEnd().split('\n')
      assert.equal(lines.length, 2, repaired.stdout)
      assert.match(lines[0] ?? '', /^TASKID\s+STATUS\s+HEAD\s+CHECKOUT$/)
      assert.ok(lines[1]?.startsWith(secondGrant.taskId.slice(0, 8)), repaired.stdout)
      assert.ok(lines[1]?.includes(secondRepo), repaired.stdout)
    }
  )

  await claim(
    'dev workspace exposes only list and release <task-id>, rejecting removed subcommands, malformed IDs, and unattended release flags with exit 2',
    async () => {
      for (const removed of [
        ['workspace', 'inspect', firstGrant.taskId],
        ['workspace', 'check', firstGrant.taskId],
        ['workspace', 'resume', firstGrant.taskId],
      ]) {
        const refused = await readOnly(inspectRoot, removed)
        assert.equal(refused.code, 2, refused.stderr)
        assert.ok(refused.stderr.includes('Unknown workspace command'), refused.stderr)
      }
      const preExisting = await readOnly(inspectRoot, ['workspace', 'release', 'pre-existing'])
      assert.equal(preExisting.code, 2, preExisting.stderr)
      assert.match(preExisting.stderr, /Task must be an ID or at least 6 hex characters/)
      const malformed = await readOnly(inspectRoot, ['workspace', 'release', 'not-a-task-id'], {
        REPORT_OPEN: '1',
      })
      assert.equal(malformed.code, 2, malformed.stderr)
      assert.ok(!malformed.stderr.includes('authority opened'), malformed.stderr)
      assert.ok(malformed.stderr.includes('not-a-task-id'), malformed.stderr)
      const unattended = await readOnly(inspectRoot, [
        'workspace',
        'release',
        firstGrant.taskId,
        '--yes',
      ])
      assert.equal(unattended.code, 2, unattended.stderr)
      assert.ok(unattended.stderr.includes('workspace release <task-id>'), unattended.stderr)
    }
  )
  await claim(
    'dev workspace release <task-id> without a TTY refuses with exit 2 and releases nothing: the reservation is still held afterwards',
    async () => {
      const refused = await readOnly(inspectRoot, [
        '--cwd',
        repo,
        'workspace',
        'release',
        firstGrant.taskId,
      ])
      assert.equal(refused.code, 2, refused.stderr)
      const still = await openLifecycle({ root: inspectRoot })
      try {
        const views = await still.inspect({ taskId: firstGrant.taskId })
        assert.deepEqual(
          views.map(view => [view.workspaceId, view.reservationId, view.outcome]),
          [[firstGrant.workspaceId, firstGrant.reservationId, 'paused']]
        )
      } finally {
        await still.close()
      }
    }
  )
  await claim(
    'no read-only workspace command resolves a data home or creates Pi state or a session file',
    () => {
      assert.ok(!existsSync(unusedDataHome), 'no read-only command resolved a data home')
      assert.deepEqual(
        pathsUnder(readOnlyHome),
        [],
        'no read-only command created Pi state in HOME'
      )
      assert.deepEqual(
        pathsUnder(sandbox).filter(path => path.endsWith('.jsonl')),
        jsonlBefore,
        'no read-only command created a Pi session file'
      )
    }
  )

  await claim(
    'the slim dev-bundle Pi build exports dev-needed symbols and prunes unused CLI/RPC/TUI chrome',
    async () => {
      const typed = await importFromPi<typeof pi>('dist/index.js')
      assert.notEqual(typed.SessionManager, pi.SessionManager)
      const typedKeys = new Set(Object.keys(typed))
      const devOnly = new Set([
        'parseCodemodeSource',
        'VIRTUAL_MODEL_API',
        'getThemeByName',
        'theme',
        'tui',
      ])
      for (const key of Object.keys(pi)) {
        if (!devOnly.has(key)) assert.ok(typedKeys.has(key), `unexpected dev-bundle export: ${key}`)
      }
      for (const pruned of [
        'main',
        'runRpcMode',
        'runPrintMode',
        'RpcClient',
        'ArminComponent',
        'FooterComponent',
      ])
        assert.equal(pruned in pi, false, `pruned export should stay absent: ${pruned}`)
    }
  )
  await claim('dev stops with the reason when the bundled Pi fails to load', async () => {
    const brokenRelease = join(sandbox, 'broken-pi-release')
    const brokenPi = join(brokenRelease, 'node_modules', '@earendil-works', 'pi-coding-agent')
    mkdirSync(brokenPi, { recursive: true })
    writeFileSync(
      join(brokenPi, 'package.json'),
      JSON.stringify({
        name: '@earendil-works/pi-coding-agent',
        version: '0.0.0',
      })
    )
    const brokenEntry = join(brokenPi, 'dist', 'dev-bundle', 'index.js')
    mkdirSync(join(brokenPi, 'dist', 'dev-bundle'), { recursive: true })
    writeFileSync(brokenEntry, "throw new Error('broken fixture Pi')\n")
    writeFileSync(join(brokenPi, 'dist', 'dev-bundle', 'tui.js'), 'export {}\n')
    const outcome = await runLauncher(
      ['--data-home', dataHome, '--profile', profiles.defaultProfile],
      {
        DEV_PI_RELEASE: brokenRelease,
      }
    )
    assert.equal(outcome.code, 1, outcome.stderr)
    assert.ok(
      outcome.stderr.includes(`Cannot load Pi from ${brokenEntry}: broken fixture Pi`),
      outcome.stderr
    )
  })
  await claim(
    'dev --resume of a dangling link is refused and explains the invalid entry without suggesting another conversation in the blocked checkout',
    async () => {
      const target = join(sandbox, 'nowhere.jsonl')
      const dangling = join(dataHome, 'sessions', 'dangling.jsonl')
      symlinkSync(target, dangling)
      const outcome = await runLauncher(resumeArgs(dangling), { STOP_AFTER_ATTACH: '1' })
      assert.equal(outcome.code, 1, outcome.stderr)
      assert.match(outcome.stderr, /Conversation file is not a regular file/)
      assert.match(outcome.stderr, /session path is not a regular conversation file/)
      assert.ok(!outcome.stderr.includes('dev --cwd PATH'), outcome.stderr)
      assert.ok(!existsSync(target), 'the link target was not created')
    }
  )

  const optionHome = join(sandbox, 'option-home')
  const optionData = join(sandbox, 'option-data')
  const neverData = join(sandbox, 'never-data')
  mkdirSync(join(optionHome, '.agents', 'skills'), { recursive: true })
  const withOptions = (
    args: readonly string[],
    home = optionData,
    env: Readonly<Record<string, string>> = {}
  ) =>
    runLauncher(args, {
      HOME: optionHome,
      DEV_DATA_HOME: home,
      LAUNCHER_CHECK_ROOT: join(sandbox, 'option-authority'),
      ...env,
    })
  const selected = async (args: readonly string[]) => {
    const outcome = await withOptions(['--diagnostics', ...args])
    assert.equal(outcome.code, 0, outcome.stderr)
    return /^selection: (\S+)/m.exec(outcome.stdout)?.[1]
  }
  const savedPreference = await claim(
    'dev --save-profile saves the profile preference of that repository only and opens no session; a new conversation then selects it, --profile wins over it, and an unknown profile name is refused by both options',
    async () => {
      assert.equal(await selected(['--cwd', repo]), profiles.defaultProfile)
      const saved = await withOptions(['--save-profile', profiles.skillProfile, '--cwd', repo])
      assert.equal(saved.code, 0, saved.stderr)
      const path = new RegExp(`^saved profile ${profiles.skillProfile} at (.+)$`, 'm').exec(
        saved.stdout
      )?.[1]
      if (path === undefined || !existsSync(path))
        throw new Error(`The saved preference was not reported: ${saved.stdout}`)
      assert.deepEqual(
        pathsUnder(optionData).filter(entry => entry.endsWith('.jsonl')),
        [],
        'saving a preference opened no session'
      )
      assert.equal(await selected(['--cwd', repo]), profiles.skillProfile)
      assert.equal(
        await selected(['--cwd', repo, '--profile', profiles.defaultProfile]),
        profiles.defaultProfile
      )
      assert.equal(await selected(['--cwd', secondRepo]), profiles.defaultProfile)
      const stored = readFileSync(path, 'utf8')
      for (const option of ['--save-profile', '--profile']) {
        const refused = await withOptions(['--diagnostics', '--cwd', repo, option, 'swift'])
        assert.equal(refused.code, 1, `${option}: ${refused.stderr}`)
        assert.ok(refused.stderr.includes('"swift"'), refused.stderr)
      }
      assert.equal(
        readFileSync(path, 'utf8'),
        stored,
        'a refused name left the preference as saved'
      )
      return path
    }
  )
  await claim(
    'dev refuses a stored profile preference that is not a preference record, names the file, and leaves it as found instead of resetting it',
    async () => {
      writeFileSync(savedPreference, '"stack"\n')
      const refused = await withOptions(['--diagnostics', '--cwd', repo])
      assert.equal(refused.code, 1, refused.stdout)
      assert.ok(refused.stderr.includes(savedPreference), refused.stderr)
      assert.equal(readFileSync(savedPreference, 'utf8'), '"stack"\n')
    }
  )
  const manifestData = join(sandbox, 'manifest-data')
  await claim(
    'dev refuses startup naming the manifest when it is malformed or names an undefined default, and an unknown profile name lists the defined ones with that manifest',
    async () => {
      const refusals: readonly (readonly [string, string | object, RegExp])[] = [
        ['malformed', '{ "default": ', /^Cannot load profiles: Invalid profile manifest /],
        [
          'undefined-default',
          { ...FIXTURE_MANIFEST, default: 'absent' },
          /default profile "absent" is not one of the defined profiles: base, stack/,
        ],
      ]
      for (const [name, manifest, expected] of refusals) {
        const root = join(sandbox, `profiles-${name}`)
        mkdirSync(root, { recursive: true })
        if (typeof manifest === 'string') writeFileSync(join(root, MANIFEST_FILE), manifest)
        else writeProfileFixture(root, manifest)
        const refused = await withOptions(['--diagnostics', '--cwd', repo], manifestData, {
          DEV_PROFILES: root,
        })
        assert.equal(refused.code, 1, `${name}: ${refused.stdout}`)
        assert.match(refused.stderr, expected, name)
        assert.ok(refused.stderr.includes(join(root, MANIFEST_FILE)), `${name}: ${refused.stderr}`)
      }
      const unknown = await withOptions(
        ['--diagnostics', '--cwd', repo, '--profile', 'absent'],
        manifestData
      )
      assert.equal(unknown.code, 1, unknown.stdout)
      assert.ok(
        unknown.stderr.includes(
          `Unknown profile "absent". Choose one of: ${Object.keys(FIXTURE_MANIFEST.profiles).join(', ')} (defined in ${profiles.manifestPath}).`
        ),
        unknown.stderr
      )
    }
  )
  await claim(
    'without a personal manifest the default manifest in config/ starts dev with general as the configured default and the default SOUL; an absent ~/.agents/skills is left out of the resources and the lead still starts and loads Pi package skills, a present one is listed; a personal manifest wins while a dangling link refuses naming its target and Git tracks nothing in profiles/',
    async () => {
      const root = join(sandbox, 'profiles-default')
      mkdirSync(root)
      assert.deepEqual(
        JSON.parse(readFileSync(join(devRoot, 'config', 'default-profiles.json'), 'utf8')),
        {
          default: 'general',
          profiles: { general: { soul: 'default-SOUL.md' } },
        }
      )
      const soul = join(devRoot, 'config', 'default-SOUL.md')
      assert.match(readFileSync(soul, 'utf8'), /^# Interaction\n/)
      assert.ok(!readFileSync(soul, 'utf8').includes('dev-cycle'), 'no development section')
      const bareHome = join(sandbox, 'default-home')
      const pkgDir = join(sandbox, 'default-skills-package')
      const pkgSkill = join(pkgDir, 'skills', 'pkg-skill', 'SKILL.md')
      mkdirSync(join(pkgDir, 'skills', 'pkg-skill'), { recursive: true })
      writeFileSync(
        pkgSkill,
        [
          '---',
          'name: pkg-skill',
          'description: skill from a Pi package',
          '---',
          'PKG-BODY',
          '',
        ].join('\n')
      )
      mkdirSync(join(bareHome, '.pi', 'agent'), { recursive: true })
      writeFileSync(
        join(bareHome, '.pi', 'agent', 'settings.json'),
        `${JSON.stringify({ packages: [pkgDir] })}\n`
      )
      const started = await withOptions(['--diagnostics', '--cwd', repo], manifestData, {
        DEV_PROFILES: root,
        HOME: bareHome,
      })
      assert.equal(started.code, 0, started.stderr)
      assert.match(started.stdout, /^selection: general \(configured default\)$/m)
      assert.ok(started.stdout.includes(`SOUL.md: ${soul}\n`), started.stdout)
      assert.ok(
        !started.stdout.includes(join(bareHome, '.agents', 'skills')),
        'an absent ~/.agents/skills directory is omitted'
      )
      const probed = await runLauncher(['--cwd', repo, '--data-home', manifestData], {
        DEV_PROFILES: root,
        DEV_PROBE_RUNTIME: '1',
        HOME: bareHome,
        LAUNCHER_CHECK_ROOT: join(sandbox, 'probe-authority'),
      })
      assert.equal(probed.code, 0, probed.stderr)
      assert.match(probed.stdout, /^skills loaded: 1$/m)
      assert.ok(probed.stdout.includes(`pkg-skill -> ${pkgSkill}`), probed.stdout)
      mkdirSync(join(bareHome, '.agents', 'skills'), { recursive: true })
      const withShared = await withOptions(['--diagnostics', '--cwd', repo], manifestData, {
        DEV_PROFILES: root,
        HOME: bareHome,
      })
      assert.equal(withShared.code, 0, withShared.stderr)
      assert.ok(
        withShared.stdout.includes(`general: ${join(bareHome, '.agents', 'skills')}\n`),
        'a present ~/.agents/skills directory is included'
      )

      writeProfileFixture(root)
      const personal = await withOptions(['--diagnostics', '--cwd', repo], manifestData, {
        DEV_PROFILES: root,
      })
      assert.equal(personal.code, 0, personal.stderr)
      assert.match(personal.stdout, /^selection: base \(configured default\)$/m)

      for (const target of [join(sandbox, 'moved-manifest.json'), join(soul, MANIFEST_FILE)]) {
        rmSync(join(root, MANIFEST_FILE), { force: true })
        symlinkSync(target, join(root, MANIFEST_FILE))
        const refused = await withOptions(['--diagnostics', '--cwd', repo], manifestData, {
          DEV_PROFILES: root,
        })
        assert.equal(refused.code, 1, refused.stdout)
        assert.ok(
          refused.stderr.includes(
            `The profile manifest ${join(root, MANIFEST_FILE)} is a symbolic link to ${target}, which does not exist.`
          ),
          refused.stderr
        )
      }

      for (const personalFile of ['profiles/manifest.json', 'profiles/personal/SOUL.md'])
        assert.equal(ignored(personalFile), 0, personalFile)
      assert.equal(
        execFileSync('git', ['ls-files', '--', 'profiles'], { cwd: devRoot, encoding: 'utf8' }),
        ''
      )
    }
  )
  await claim(
    'a selected profile whose skill directories are missing, repeated or below a file starts and hands every such path to Pi in manifest order, while a SOUL that cannot be read refuses startup naming the file without suggesting another profile',
    async () => {
      const root = join(sandbox, 'profiles-missing-skill')
      writeProfileFixture(root, {
        ...FIXTURE_MANIFEST,
        profiles: {
          ...FIXTURE_MANIFEST.profiles,
          stack: {
            soul: 'stack/SOUL.md',
            skills: ['stack/skills/absent', 'base/SOUL.md/nested', 'stack/skills/absent'],
          },
        },
      })
      const missingSkill = await withOptions(
        ['--diagnostics', '--cwd', repo, '--profile', profiles.skillProfile],
        manifestData,
        { DEV_PROFILES: root }
      )
      assert.equal(missingSkill.code, 0, missingSkill.stderr)
      const absent = join(root, 'stack', 'skills', 'absent')
      assert.equal(
        missingSkill.stdout.split('resource paths:\n')[1]?.trim(),
        [
          `stack: ${absent}`,
          `stack: ${join(root, 'base', 'SOUL.md', 'nested')}`,
          `stack: ${absent}`,
          `stack: ${join(optionHome, '.agents', 'skills')}`,
        ].join('\n')
      )
      const started = await withOptions(['--diagnostics', '--cwd', repo], manifestData, {
        DEV_PROFILES: root,
      })
      assert.equal(started.code, 0, started.stderr)
      assert.match(started.stdout, /^selection: base \(configured default\)$/m)
      const unreadableSoul = join(root, 'base', 'SOUL.md')
      chmodSync(unreadableSoul, 0o000)
      try {
        const unreadable = await withOptions(['--diagnostics', '--cwd', repo], manifestData, {
          DEV_PROFILES: root,
        })
        assert.equal(unreadable.code, 1, unreadable.stdout)
        assert.ok(
          unreadable.stderr.includes(
            `Cannot load selected profile: Cannot read SOUL of profile "base" at ${unreadableSoul}: PermissionDenied`
          ),
          unreadable.stderr
        )
        assert.ok(!unreadable.stderr.includes('--profile'), 'no other profile is suggested')
      } finally {
        chmodSync(unreadableSoul, 0o600)
      }
    }
  )
  await claim(
    'diagnostics compose the selected SOUL and the profile skills in manifest order before the shared skills; project skill directories come first, and a profile path whose real directory a project path already provides is dropped',
    async () => {
      const composed = await withOptions(
        ['--diagnostics', '--cwd', repo, '--profile', profiles.skillProfile],
        manifestData
      )
      assert.equal(composed.code, 0, composed.stderr)
      assert.ok(
        composed.stdout.includes(`SOUL.md: ${profiles.soulPath(profiles.skillProfile)}\n`),
        composed.stdout
      )
      const shared = join(optionHome, '.agents', 'skills')
      assert.equal(
        composed.stdout.split('resource paths:\n')[1]?.trim(),
        [`stack: ${profiles.skillsPath}`, `stack: ${shared}`].join('\n')
      )
      const resourceRepo = join(sandbox, 'resource-repo')
      mkdirSync(resourceRepo)
      initRepository(resourceRepo)
      mkdirSync(join(resourceRepo, '.pi'))
      symlinkSync(profiles.skillsPath, join(resourceRepo, '.pi', 'skills'))
      mkdirSync(join(resourceRepo, '.agents', 'skills'), { recursive: true })
      const deduplicated = await withOptions(
        ['--diagnostics', '--cwd', resourceRepo, '--profile', profiles.skillProfile],
        manifestData
      )
      assert.equal(deduplicated.code, 0, deduplicated.stderr)
      assert.equal(
        deduplicated.stdout.split('resource paths:\n')[1]?.trim(),
        [
          `project: ${join(resourceRepo, '.pi', 'skills')}`,
          `project: ${join(resourceRepo, '.agents', 'skills')}`,
          `stack: ${shared}`,
        ].join('\n')
      )
    }
  )
  await claim(
    'dev --continue resumes the newest session whose header names the launch directory, passing over newer sessions of another directory and child sessions; the resumed conversation keeps its recorded profile, and one that recorded none requires --profile',
    async () => {
      const continueData = join(sandbox, 'continue-data')
      mkdirSync(continueData, { mode: 0o700 })
      const record = (cwd: string, directory: string, modifiedAt: number, profile?: string) => {
        const manager = pi.SessionManager.create(cwd, join(continueData, directory))
        manager.appendMessage(user)
        manager.appendMessage(assistant)
        if (profile !== undefined) manager.appendCustomEntry('dev/profile', { profile })
        const file = manager.getSessionFile()
        if (file === undefined || !existsSync(file))
          throw new Error('Pi did not persist a --continue fixture conversation')
        utimesSync(file, modifiedAt, modifiedAt)
      }
      const now = Date.now() / 1000
      record(repo, 'sessions', now - 400)
      record(repo, 'sessions', now - 300, profiles.skillProfile)
      record(secondRepo, 'sessions', now - 200)
      record(repo, 'child-sessions', now - 100)
      const resume = (cwd: string, extra: readonly string[] = []) =>
        withOptions(['--continue', '--diagnostics', '--cwd', cwd, ...extra], continueData)
      for (const extra of [[], ['--profile', profiles.defaultProfile]]) {
        const resumed = await resume(repo, extra)
        assert.equal(resumed.code, 0, resumed.stderr)
        assert.match(resumed.stdout, /^selection: stack \(conversation metadata\)$/m)
      }
      const unrecorded = await resume(secondRepo)
      assert.equal(unrecorded.code, 1, unrecorded.stdout)
      assert.ok(unrecorded.stderr.includes('--profile'), unrecorded.stderr)
      const chosen = await resume(secondRepo, ['--profile', profiles.defaultProfile])
      assert.equal(chosen.code, 0, chosen.stderr)
      assert.match(chosen.stdout, /^selection: base \(temporary override\)$/m)
    }
  )
  await claim(
    'dev --help exits 0 with a usage that names every launcher CLI option and command; an undefined option, a stray argument and a value option without its value are refused naming the argument; none of them resolves a data home',
    async () => {
      const runtimeSource = readFileSync(
        join(devRoot, 'src', 'launcher', 'runtime', 'cli.ts'),
        'utf8'
      )
      const parsedOptions = [
        ...new Set(
          Array.from(runtimeSource.matchAll(/arg === '(--[a-z-]+|[a-z][a-z-]+)'/g), m => m[1]!)
        ),
      ]
      assert.ok(
        parsedOptions.length >= 10,
        `launcher-runtime.ts parses at least 10 CLI items: ${parsedOptions.join(', ')}`
      )
      assert.deepEqual(
        parsedOptions.filter(
          item => !LAUNCHER_CLI_ITEMS.includes(item as (typeof LAUNCHER_CLI_ITEMS)[number])
        ),
        [],
        'every CLI option parsed by launcher-runtime.ts is listed in LAUNCHER_CLI_ITEMS'
      )
      const help = await withOptions(['--help'], neverData)
      assert.equal(help.code, 0, help.stderr)
      assert.deepEqual(
        LAUNCHER_CLI_ITEMS.filter(name => !help.stdout.includes(name)),
        [],
        help.stdout
      )
      for (const [args, named] of [
        [['--unattended'], '--unattended'],
        [['--probe-runtime'], '--probe-runtime'],
        [['--task'], '--task'],
        [['stray'], 'stray'],
        [['--cwd', repo, '--profile'], '--profile'],
      ] as const) {
        const refused = await withOptions(args, neverData)
        assert.equal(refused.code, 1, `${named}: ${refused.stdout}`)
        assert.ok(refused.stderr.includes(named), refused.stderr)
      }
      assert.ok(!existsSync(neverData), 'no refused or help invocation resolved a data home')
    }
  )

  const caseHome = join(sandbox, 'case-data')
  mkdirSync(caseHome, { mode: 0o700 })
  const held = pi.SessionManager.create(repo, join(caseHome, 'sessions'))
  held.appendMessage(user)
  held.appendMessage(assistant)
  const heldFile = held.getSessionFile()
  if (heldFile === undefined) throw new Error('Pi did not persist the held conversation')
  const respelled = (path: string) => join(sandbox, relative(sandbox, path).toUpperCase())
  if (existsSync(respelled(heldFile)))
    await claim(
      'on a volume that ignores case, dev refuses a conversation another dev session holds, named through another spelling of its file or of its data home',
      async () => {
        const copied = join(caseHome, 'sessions', 'same-session.jsonl')
        copyFileSync(heldFile, copied)
        const holding = Scope.makeUnsafe()
        try {
          const lease = await Effect.runPromise(
            Scope.provide(holding)(
              acquireRuntime(caseHome, { installationPath: sandbox, namespacePath: authorityRoot })
            )
          )
          await Effect.runPromise(lease.protect({ path: heldFile, sessionId: held.getSessionId() }))
          for (const resumed of [respelled(heldFile), respelled(copied)]) {
            const outcome = await runLauncher(
              [
                '--resume',
                resumed,
                '--data-home',
                respelled(caseHome),
                '--profile',
                profiles.defaultProfile,
              ],
              { STOP_AFTER_ATTACH: '1' }
            )
            assert.equal(outcome.code, 1, outcome.stderr)
            assert.match(
              outcome.stderr,
              /This conversation is already open in another dev session/,
              resumed
            )
          }
        } finally {
          await Effect.runPromise(Scope.close(holding, Exit.void))
        }
      }
    )
  else
    process.stderr.write(
      'skipped case-insensitive conversation lock check on case-sensitive filesystem\n'
    )
  await claim(
    'a launch during active installation maintenance fails on admission before opening the authority worker or creating the sessions directory, and a released lease refuses later preparation or creation',
    async () => {
      const maintenanceScope = Scope.makeUnsafe()
      const blockedData = join(sandbox, 'maintenance-data')
      const blockedRoot = join(sandbox, 'maintenance-authority')
      try {
        await Effect.runPromise(
          Scope.provide(maintenanceScope)(
            acquireMaintenance({ installationPath: sandbox, namespacePath: blockedRoot })
          )
        )
        const refused = await runLauncher(
          ['--cwd', repo, '--data-home', blockedData, '--profile', profiles.defaultProfile],
          { REPORT_OPEN: '1', LAUNCHER_CHECK_ROOT: blockedRoot }
        )
        assert.equal(refused.code, 1, refused.stderr)
        assert.match(refused.stderr, /Dev maintenance is active/, refused.stderr)
        assert.ok(!refused.stderr.includes('authority opened'), refused.stderr)
        assert.ok(!existsSync(join(blockedData, 'sessions')), 'sessions directory was not created')
        assert.ok(!existsSync(blockedRoot), 'authority root was not created')
      } finally {
        await Effect.runPromise(Scope.close(maintenanceScope, Exit.void))
      }
      const leaseScope = Scope.makeUnsafe()
      const lease = await Effect.runPromise(
        Scope.provide(leaseScope)(
          acquireRuntime(caseHome, { installationPath: sandbox, namespacePath: authorityRoot })
        )
      )
      await Effect.runPromise(Scope.close(leaseScope, Exit.void))
      await assert.rejects(Effect.runPromise(lease.prepare), /Dev runtime ownership has closed/)
      await assert.rejects(
        Effect.runPromise(lease.creating(Effect.void)),
        /Dev runtime ownership has closed/
      )
    }
  )
  await claim(
    'project-trust fast path resolves stored, default, and non-UI trust decisions without importing unbundled project-trust.js, and warm runtime leases avoid loading sqlite on the main thread while incomplete storage still refuses',
    async () => {
      const trustRepo = join(sandbox, 'trust-fast-path-repo')
      mkdirSync(trustRepo)
      initRepository(trustRepo)
      mkdirSync(join(trustRepo, '.pi', 'extensions'), { recursive: true })
      writeFileSync(join(trustRepo, '.pi', 'settings.json'), '{}\n')
      writeFileSync(
        join(trustRepo, '.pi', 'extensions', 'trust-probe.js'),
        "export default function () { process.stdout.write('TRUST_PROBE_EXTENSION_LOADED\\n') }\n"
      )
      const trustDataHome = join(sandbox, 'trust-fast-path-data')
      mkdirSync(trustDataHome, { mode: 0o700 })

      const trustPreload = `import assert from 'node:assert/strict';
        import { registerHooks } from 'node:module';
        registerHooks({
          resolve(specifier, context, nextResolve) {
            assert.ok(
              !specifier.includes('project-trust.js'),
              'fast-path project trust must not load unbundled project-trust.js: ' + specifier
            );
            return nextResolve(specifier, context);
          },
        });`
      interface TrustProbeCase {
        readonly name: string
        readonly cwd: string
        readonly home: string
        readonly dataHome: string
      }
      const makeProbeCaseSpec = (
        caseName: string,
        targetCwd: string,
        setup?: (agentDir: string) => void
      ): TrustProbeCase => {
        const probeHome = join(sandbox, `trust-case-home-${caseName}`)
        const probeAgentDir = join(probeHome, '.pi', 'agent')
        const probeDataHome = join(sandbox, `trust-case-data-${caseName}`)
        mkdirSync(probeAgentDir, { recursive: true })
        mkdirSync(probeDataHome, { mode: 0o700 })
        setup?.(probeAgentDir)
        return { name: caseName, cwd: targetCwd, home: probeHome, dataHome: probeDataHome }
      }
      const runProbeBatch = (
        cases: readonly TrustProbeCase[],
        withPreload: boolean
      ): Record<
        string,
        { readonly status: number; readonly stdout: string; readonly stderr: string }
      > => {
        const batchScript = `
          import * as ConfigProvider from 'effect/ConfigProvider'
          import * as Effect from 'effect/Effect'
          import * as Exit from 'effect/Exit'
          ${driverPrelude}
          const origStdout = process.stdout.write.bind(process.stdout)
          const origStderr = process.stderr.write.bind(process.stderr)
          const cases = JSON.parse(process.env.TRUST_PROBE_CASES ?? '[]')
          const results = {}
          for (const item of cases) {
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
            const prevProbe = process.env.DEV_PROBE_RUNTIME
            process.env.HOME = item.home
            process.stdout.write = capture('stdout')
            process.stderr.write = capture('stderr')
            process.exitCode = 0
            let code = 0
            try {
              const root = process.env.LAUNCHER_CHECK_ROOT
              const workspaceLifecycle = Effect.suspend(() =>
                makeWorkspaceLifecycle({ root })
              )
              process.env.DEV_PROBE_RUNTIME = '1'
              const exit = await Effect.runPromiseExit(
                launch(
                  ['--cwd', item.cwd, '--data-home', item.dataHome, '--profile', ${JSON.stringify(profiles.defaultProfile)}],
                  {
                    workspaceLifecycle,
                    coordination: { installationPath: ${JSON.stringify(sandbox)}, namespacePath: root },
                  }
                ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv(process.env))))
              )
              if (Exit.isSuccess(exit)) code = Number(process.exitCode ?? 0)
              else {
                stderr += String(exit.cause) + '\\n'
                code = 1
              }
            } catch (error) {
              stderr += (error instanceof Error ? error.stack ?? error.message : String(error)) + '\\n'
              code = 1
            } finally {
              if (prevProbe === undefined) delete process.env.DEV_PROBE_RUNTIME
              else process.env.DEV_PROBE_RUNTIME = prevProbe
              process.stdout.write = origStdout
              process.stderr.write = origStderr
            }
            results[item.name] = { status: code, stdout, stderr }
          }
          origStdout(JSON.stringify(results))
        `
        const batchRun = spawnSync(
          process.execPath,
          [
            ...(withPreload
              ? ['--import', `data:text/javascript,${encodeURIComponent(trustPreload)}`]
              : []),
            '--input-type=module',
            '--eval',
            batchScript,
          ],
          {
            cwd: devRoot,
            encoding: 'utf8',
            env: {
              ...process.env,
              DEV_PROFILES: profiles.root,
              LAUNCHER_CHECK_ROOT: authorityRoot,
              PI_OFFLINE: '1',
              PI_TELEMETRY_DISABLED: '1',
              TRUST_PROBE_CASES: JSON.stringify(cases),
            },
            timeout: 60_000,
          }
        )
        assert.equal(batchRun.status, 0, batchRun.stderr)
        return JSON.parse(batchRun.stdout) as Record<
          string,
          { readonly status: number; readonly stdout: string; readonly stderr: string }
        >
      }

      const worktreeSuiteRoot = join(sandbox, 'worktree-trust-suite')
      const trustedParent = join(worktreeSuiteRoot, 'trusted-parent')
      const mainRepo = join(trustedParent, 'main-repo')
      const linkedWorktree = join(worktreeSuiteRoot, 'outside-worktree')
      const linkedSubdir = join(linkedWorktree, 'packages', 'sub')
      const siblingUnderParent = join(trustedParent, 'sibling-worktree')
      mkdirSync(mainRepo, { recursive: true })
      initRepository(mainRepo)
      mkdirSync(join(mainRepo, '.pi', 'extensions'), { recursive: true })
      writeFileSync(join(mainRepo, '.pi', 'settings.json'), '{}\n')
      writeFileSync(
        join(mainRepo, '.pi', 'extensions', 'trust-probe.js'),
        "export default function () { process.stdout.write('WORKTREE_TRUST_PROBE_LOADED\\n') }\n"
      )
      writeNamedSkill(join(mainRepo, '.agents', 'skills'), 'worktree-local-skill')
      mkdirSync(join(mainRepo, 'packages', 'sub', '.pi', 'extensions'), { recursive: true })
      writeFileSync(join(mainRepo, 'packages', 'sub', '.pi', 'settings.json'), '{}\n')
      writeFileSync(
        join(mainRepo, 'packages', 'sub', '.pi', 'extensions', 'subdir-trust-probe.js'),
        "export default function () { process.stdout.write('SUBDIR_TRUST_PROBE_LOADED\\n') }\n"
      )
      writeFileSync(join(mainRepo, 'packages', 'sub', 'readme.txt'), 'sub\n')
      execFileSync('git', ['add', '.pi', '.agents', 'packages'], { cwd: mainRepo })
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Launcher Fixture',
          '-c',
          'user.email=launcher@example.invalid',
          'commit',
          '--quiet',
          '-m',
          'add trust resources',
        ],
        { cwd: mainRepo }
      )
      execFileSync('git', ['worktree', 'add', '--quiet', '--detach', linkedWorktree], {
        cwd: mainRepo,
      })
      execFileSync('git', ['worktree', 'add', '--quiet', '--detach', siblingUnderParent], {
        cwd: mainRepo,
      })

      const wtAgentHome = join(worktreeSuiteRoot, 'home')
      const wtAgentDir = join(wtAgentHome, '.pi', 'agent')
      mkdirSync(wtAgentDir, { recursive: true })
      const wtTrustStore = new pi.ProjectTrustStore(wtAgentDir)

      const warmLeasePreload = `import assert from 'node:assert/strict';
        import { registerHooks } from 'node:module';
        registerHooks({
          resolve(specifier, context, nextResolve) {
            const resolved = nextResolve(specifier, context)
            assert.notEqual(specifier, 'node:sqlite', 'warm runtime lease must not load node:sqlite');
            assert.ok(
              !specifier.endsWith('/workspace/authority.ts') &&
                specifier !== '../workspace/authority.ts' &&
                !resolved.url.endsWith('/src/workspace/authority.ts'),
              'warm runtime lease must not load workspace/authority.ts: ' + resolved.url
            );
            return resolved;
          },
        });`

      const fastPathResults = runProbeBatch(
        [
          makeProbeCaseSpec('untrusted-non-ui', trustRepo),
          makeProbeCaseSpec('trusted-stored', trustRepo, dir => {
            new pi.ProjectTrustStore(dir).set(trustRepo, true)
          }),
          makeProbeCaseSpec('untrusted-stored', trustRepo, dir => {
            new pi.ProjectTrustStore(dir).set(trustRepo, false)
          }),
          makeProbeCaseSpec('trusted-default', trustRepo, dir => {
            writeFileSync(join(dir, 'settings.json'), '{"defaultProjectTrust":"always"}\n')
          }),
          makeProbeCaseSpec('never-default', trustRepo, dir => {
            writeFileSync(join(dir, 'settings.json'), '{"defaultProjectTrust":"never"}\n')
          }),
          makeProbeCaseSpec('wt-inherited', linkedWorktree, dir => {
            new pi.ProjectTrustStore(dir).set(mainRepo, true)
          }),
          makeProbeCaseSpec('wt-subdir-inherited', linkedSubdir, dir => {
            new pi.ProjectTrustStore(dir).set(mainRepo, true)
          }),
          makeProbeCaseSpec('wt-subdir-refused', linkedSubdir, dir => {
            new pi.ProjectTrustStore(dir).set(mainRepo, false)
          }),
          makeProbeCaseSpec('wt-parent-inherited', linkedWorktree, dir => {
            new pi.ProjectTrustStore(dir).set(trustedParent, true)
          }),
          makeProbeCaseSpec('wt-sibling-refused', siblingUnderParent, dir => {
            const store = new pi.ProjectTrustStore(dir)
            store.set(trustedParent, true)
            store.set(mainRepo, false)
          }),
          makeProbeCaseSpec('wt-local-override', siblingUnderParent, dir => {
            const store = new pi.ProjectTrustStore(dir)
            store.set(trustedParent, true)
            store.set(mainRepo, false)
            store.set(siblingUnderParent, true)
          }),
        ],
        true
      )
      const delegatedResults = runProbeBatch(
        [
          makeProbeCaseSpec('handler-delegated', trustRepo, dir => {
            new pi.ProjectTrustStore(dir).set(trustRepo, false)
            mkdirSync(join(dir, 'extensions'), { recursive: true })
            writeFileSync(
              join(dir, 'extensions', 'allow-trust.js'),
              "export default function (pi) { pi.on('project_trust', () => ({ trusted: 'yes' })) }\n"
            )
          }),
          makeProbeCaseSpec('wt-undecided-fallback', linkedWorktree, dir => {
            new pi.ProjectTrustStore(dir).set(mainRepo, true)
            mkdirSync(join(dir, 'extensions'), { recursive: true })
            writeFileSync(
              join(dir, 'extensions', 'undecided-trust.js'),
              "export default function (pi) { pi.on('project_trust', () => ({ trusted: 'undecided' })) }\n"
            )
          }),
          makeProbeCaseSpec('wt-override-deny', linkedWorktree, dir => {
            new pi.ProjectTrustStore(dir).set(mainRepo, true)
            mkdirSync(join(dir, 'extensions'), { recursive: true })
            writeFileSync(
              join(dir, 'extensions', 'undecided-trust.js'),
              "export default function (pi) { pi.on('project_trust', () => ({ trusted: 'no' })) }\n"
            )
          }),
        ],
        false
      )
      const warmLeaseProbe = spawnSync(
        process.execPath,
        [
          '--import',
          `data:text/javascript,${encodeURIComponent(warmLeasePreload)}`,
          '--input-type=module',
          '--eval',
          `
            import * as Effect from 'effect/Effect'
            import * as Exit from 'effect/Exit'
            import * as Scope from 'effect/Scope'
            import { acquireRuntime } from ${JSON.stringify(new URL('../../src/workspace/runtime-coordination.ts', import.meta.url).href)}
            const scope = Scope.makeUnsafe()
            const lease = await Effect.runPromise(
              Scope.provide(scope)(acquireRuntime(${JSON.stringify(trustDataHome)}, {
                installationPath: ${JSON.stringify(sandbox)},
                namespacePath: ${JSON.stringify(authorityRoot)},
              }))
            )
            try {
              await Effect.runPromise(lease.prepare)
              await Effect.runPromise(lease.creating(lease.protect({ path: ${JSON.stringify(join(trustDataHome, 'warm-session.jsonl'))}, sessionId: 'warm-lease' })))
              await Effect.runPromise(lease.protect({ path: ${JSON.stringify(join(trustDataHome, 'warm-session.jsonl'))}, sessionId: 'warm-lease' }))
            } finally {
              await Effect.runPromise(Scope.close(scope, Exit.void))
            }
          `,
        ],
        { cwd: devRoot, encoding: 'utf8', timeout: 30_000 }
      )

      wtTrustStore.set(trustedParent, true)
      wtTrustStore.set(mainRepo, false)
      wtTrustStore.set(siblingUnderParent, true)
      const siblingSubdir = join(siblingUnderParent, 'packages', 'sub')
      assert.equal(
        resolveRepositoryTrust(siblingSubdir, wtTrustStore),
        true,
        'in-checkout trust entry at worktree root overrides sibling Do not trust for a subdirectory cwd'
      )
      const doubleDotDir = join(siblingUnderParent, '..dots')
      const doubleDotChild = join(doubleDotDir, 'nested')
      mkdirSync(doubleDotChild, { recursive: true })
      wtTrustStore.set(siblingUnderParent, null)
      wtTrustStore.set(doubleDotDir, true)
      assert.equal(
        resolveRepositoryTrust(doubleDotChild, wtTrustStore),
        true,
        'in-checkout directory starting with two dots is recognized as inside the checkout'
      )

      rmSync(join(wtAgentDir, 'trust.json'), { force: true })
      wtTrustStore.set(mainRepo, true)
      const forwardSpoof = join(worktreeSuiteRoot, 'forward-spoof')
      mkdirSync(join(forwardSpoof, '.pi', 'extensions'), { recursive: true })
      writeFileSync(join(forwardSpoof, '.git'), `gitdir: ${join(mainRepo, '.git')}\n`)
      assert.equal(
        resolveRepositoryTrust(forwardSpoof, wtTrustStore),
        null,
        'forged .git file pointing at trusted repository never inherits trust'
      )

      const linkedAdminNames = readdirSync(join(mainRepo, '.git', 'worktrees'))
      assert.ok(linkedAdminNames.length > 0, 'mainRepo has linked worktree admin entries')
      const forwardLinkedSpoof = join(worktreeSuiteRoot, 'forward-linked-spoof')
      mkdirSync(forwardLinkedSpoof, { recursive: true })
      writeFileSync(
        join(forwardLinkedSpoof, '.git'),
        `gitdir: ${join(mainRepo, '.git', 'worktrees', linkedAdminNames[0]!)}\n`
      )
      assert.equal(
        resolveRepositoryTrust(forwardLinkedSpoof, wtTrustStore),
        null,
        'forged .git file pointing at a trusted linked worktree admin dir never inherits trust'
      )

      const symlinkSpoof = join(worktreeSuiteRoot, 'symlink-spoof')
      mkdirSync(symlinkSpoof, { recursive: true })
      symlinkSync(join(mainRepo, '.git'), join(symlinkSpoof, '.git'))
      assert.equal(
        resolveRepositoryTrust(symlinkSpoof, wtTrustStore),
        null,
        'symlinked .git pointing at trusted repository never inherits trust'
      )

      const reverseSpoof = join(worktreeSuiteRoot, 'reverse-spoof')
      mkdirSync(reverseSpoof, { recursive: true })
      initRepository(reverseSpoof)
      const evilHead = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: reverseSpoof,
        encoding: 'utf8',
      }).trim()
      const fakeAdmin = join(reverseSpoof, '.git', 'worktrees', 'fake-trusted')
      mkdirSync(fakeAdmin, { recursive: true })
      writeFileSync(join(fakeAdmin, 'gitdir'), `${join(mainRepo, '.git')}\n`)
      writeFileSync(join(fakeAdmin, 'commondir'), '../..\n')
      writeFileSync(join(fakeAdmin, 'HEAD'), `${evilHead}\n`)
      assert.equal(
        resolveRepositoryTrust(reverseSpoof, wtTrustStore),
        null,
        'forged .git/worktrees/gitdir pointing at trusted repository never inherits trust'
      )

      const trustedDecoyDir = join(trustedParent, 'decoy')
      mkdirSync(trustedDecoyDir, { recursive: true })
      const fakeParentAdmin = join(reverseSpoof, '.git', 'worktrees', 'fake-parent')
      mkdirSync(fakeParentAdmin, { recursive: true })
      writeFileSync(join(fakeParentAdmin, 'gitdir'), `${join(trustedDecoyDir, '.git')}\n`)
      writeFileSync(join(fakeParentAdmin, 'commondir'), '../..\n')
      writeFileSync(join(fakeParentAdmin, 'HEAD'), `${evilHead}\n`)
      wtTrustStore.set(trustedParent, true)
      assert.equal(
        resolveRepositoryTrust(reverseSpoof, wtTrustStore),
        null,
        'forged .git/worktrees/gitdir ending in .git inside a trusted parent folder never inherits trust'
      )

      writeFileSync(
        join(reverseSpoof, '.git', 'config'),
        `${readFileSync(join(reverseSpoof, '.git', 'config'), 'utf8')}\n[include]\n\tpath = /dev/null\n`
      )
      assert.equal(
        resolveRepositoryTrust(reverseSpoof, wtTrustStore),
        null,
        'reverse spoof through git worktree list fallback never inherits trust'
      )

      const bareProject = join(worktreeSuiteRoot, 'bare-project')
      const bareGit = join(bareProject, '.git')
      const bareMain = join(worktreeSuiteRoot, 'bare-main')
      const bareOutside = join(worktreeSuiteRoot, 'bare-outside')
      const barePrunable = join(worktreeSuiteRoot, 'bare-prunable')
      mkdirSync(bareProject, { recursive: true })
      execFileSync('git', ['clone', '--bare', '--quiet', mainRepo, bareGit])
      execFileSync('git', [
        '--git-dir',
        bareGit,
        'worktree',
        'add',
        '--quiet',
        '--detach',
        bareMain,
      ])
      execFileSync('git', [
        '--git-dir',
        bareGit,
        'worktree',
        'add',
        '--quiet',
        '--detach',
        bareOutside,
      ])
      execFileSync('git', [
        '--git-dir',
        bareGit,
        'worktree',
        'add',
        '--quiet',
        '--detach',
        barePrunable,
      ])
      rmSync(barePrunable, { recursive: true, force: true })

      wtTrustStore.set(bareProject, true)
      wtTrustStore.set(bareGit, true)
      wtTrustStore.set(barePrunable, true)
      assert.equal(
        resolveRepositoryTrust(bareOutside, wtTrustStore),
        null,
        'bare container, bare git dir, and prunable worktree entries never grant trust to linked worktrees'
      )
      wtTrustStore.set(bareProject, false)
      wtTrustStore.set(barePrunable, false)
      wtTrustStore.set(bareMain, true)
      assert.equal(
        resolveRepositoryTrust(bareOutside, wtTrustStore),
        true,
        'bare repository linked worktree inherits trust from bareMain while ignoring bare and prunable false entries'
      )
      wtTrustStore.set(bareProject, null)
      assert.equal(
        resolveRepositoryTrust(bareProject, wtTrustStore),
        null,
        'bare container directory itself does not inherit trust from linked worktrees'
      )

      const lookedUpSiblings: string[] = []
      const countingStore = {
        get: (path: string) => {
          lookedUpSiblings.push(path)
          return wtTrustStore.get(path)
        },
        getEntry: (path: string) => wtTrustStore.getEntry(path),
      }
      assert.equal(resolveRepositoryTrust(mainRepo, countingStore), true)
      assert.equal(resolveRepositoryTrust(join(mainRepo, 'packages', 'sub'), countingStore), true)
      assert.deepEqual(
        lookedUpSiblings,
        [],
        'direct and in-checkout trust entries short-circuit without inspecting sibling worktrees'
      )

      const untrustedNonUi = fastPathResults['untrusted-non-ui']!
      const trustedStored = fastPathResults['trusted-stored']!
      const untrustedStored = fastPathResults['untrusted-stored']!
      const trustedDefault = fastPathResults['trusted-default']!
      const neverDefault = fastPathResults['never-default']!
      const worktreeInherited = fastPathResults['wt-inherited']!
      const subdirInherited = fastPathResults['wt-subdir-inherited']!
      const subdirRefused = fastPathResults['wt-subdir-refused']!
      const parentInherited = fastPathResults['wt-parent-inherited']!
      const siblingRefusedUnderTrustedParent = fastPathResults['wt-sibling-refused']!
      const localOverrideWins = fastPathResults['wt-local-override']!
      const handlerDelegated = delegatedResults['handler-delegated']!
      const undecidedFallback = delegatedResults['wt-undecided-fallback']!
      const extensionOverrideDeny = delegatedResults['wt-override-deny']!
      assert.equal(untrustedNonUi.status, 0, untrustedNonUi.stderr)
      assert.match(untrustedNonUi.stdout, /runtime probe: ok/)
      assert.ok(
        !untrustedNonUi.stdout.includes('TRUST_PROBE_EXTENSION_LOADED'),
        'untrusted non-UI project does not execute project extension'
      )
      assert.equal(trustedStored.status, 0, trustedStored.stderr)
      assert.ok(
        trustedStored.stdout.includes('TRUST_PROBE_EXTENSION_LOADED'),
        'stored trusted project executes project extension without importing project-trust.js'
      )
      assert.equal(untrustedStored.status, 0, untrustedStored.stderr)
      assert.ok(
        !untrustedStored.stdout.includes('TRUST_PROBE_EXTENSION_LOADED'),
        'stored untrusted project blocks project extension without importing project-trust.js'
      )
      assert.equal(trustedDefault.status, 0, trustedDefault.stderr)
      assert.ok(
        trustedDefault.stdout.includes('TRUST_PROBE_EXTENSION_LOADED'),
        'defaultProjectTrust=always executes project extension without importing project-trust.js'
      )
      assert.equal(neverDefault.status, 0, neverDefault.stderr)
      assert.ok(
        !neverDefault.stdout.includes('TRUST_PROBE_EXTENSION_LOADED'),
        'defaultProjectTrust=never blocks project extension without importing project-trust.js'
      )
      assert.equal(handlerDelegated.status, 0, handlerDelegated.stderr)
      assert.ok(
        handlerDelegated.stdout.includes('TRUST_PROBE_EXTENSION_LOADED'),
        'project_trust extension handler delegates to project-trust.js and overrides stored untrusted decision'
      )
      assert.equal(worktreeInherited.status, 0, worktreeInherited.stderr)
      assert.ok(
        worktreeInherited.stdout.includes('WORKTREE_TRUST_PROBE_LOADED'),
        'worktree inherits persisted Trust from main checkout without importing project-trust.js'
      )
      assert.ok(
        worktreeInherited.stdout.includes('worktree-local-skill'),
        'worktree loads project-local .agents/skills when inheriting persisted trust'
      )
      assert.equal(subdirInherited.status, 0, subdirInherited.stderr)
      assert.ok(
        subdirInherited.stdout.includes('SUBDIR_TRUST_PROBE_LOADED'),
        'subdirectory inside a verified worktree inherits persisted trust and executes project extension without importing project-trust.js'
      )
      assert.equal(subdirRefused.status, 0, subdirRefused.stderr)
      assert.ok(
        !subdirRefused.stdout.includes('SUBDIR_TRUST_PROBE_LOADED'),
        'subdirectory inside a verified worktree stays untrusted when main checkout is explicitly untrusted'
      )
      assert.equal(parentInherited.status, 0, parentInherited.stderr)
      assert.ok(
        parentInherited.stdout.includes('WORKTREE_TRUST_PROBE_LOADED'),
        'worktree outside trusted parent inherits Trust parent folder from main checkout'
      )
      assert.equal(
        siblingRefusedUnderTrustedParent.status,
        0,
        siblingRefusedUnderTrustedParent.stderr
      )
      assert.ok(
        !siblingRefusedUnderTrustedParent.stdout.includes('WORKTREE_TRUST_PROBE_LOADED'),
        'explicit Do not trust on main checkout overrides trusted parent folder for sibling worktree'
      )
      assert.equal(localOverrideWins.status, 0, localOverrideWins.stderr)
      assert.ok(
        localOverrideWins.stdout.includes('WORKTREE_TRUST_PROBE_LOADED'),
        'explicit Trust on cwd itself overrides sibling Do not trust'
      )
      assert.equal(undecidedFallback.status, 0, undecidedFallback.stderr)
      assert.ok(
        undecidedFallback.stdout.includes('WORKTREE_TRUST_PROBE_LOADED'),
        'undecided project_trust extension handler falls back to repository-inherited trust on a worktree'
      )
      assert.equal(extensionOverrideDeny.status, 0, extensionOverrideDeny.stderr)
      assert.ok(
        !extensionOverrideDeny.stdout.includes('WORKTREE_TRUST_PROBE_LOADED'),
        'project_trust extension handler returning no overrides repository-inherited trust'
      )
      assert.equal(warmLeaseProbe.status, 0, warmLeaseProbe.stderr)

      const incompleteRoot = join(sandbox, 'incomplete-authority')
      mkdirSync(join(incompleteRoot, 'gates'), { recursive: true, mode: 0o700 })
      mkdirSync(join(incompleteRoot, 'worktrees'), { recursive: true, mode: 0o700 })
      writeFileSync(join(incompleteRoot, 'protocol.lock'), '', { mode: 0o600 })
      const incompleteScope = Scope.makeUnsafe()
      try {
        const incompleteLease = await Effect.runPromise(
          Scope.provide(incompleteScope)(
            acquireRuntime(trustDataHome, {
              installationPath: sandbox,
              namespacePath: incompleteRoot,
            })
          )
        )
        await assert.rejects(
          Effect.runPromise(incompleteLease.creating(Effect.void)),
          /Dev storage ID is incomplete/
        )
      } finally {
        await Effect.runPromise(Scope.close(incompleteScope, Exit.void))
      }

      const makeWarmRoot = (name: string) => {
        const dir = join(sandbox, name)
        mkdirSync(dir, { mode: 0o700 })
        for (const sub of ['gates', 'worktrees']) mkdirSync(join(dir, sub), { mode: 0o700 })
        writeFileSync(join(dir, 'protocol.lock'), '', { mode: 0o600 })
        writeFileSync(join(dir, 'authority.sqlite'), '', { mode: 0o600 })
        return dir
      }
      const assertWarmRefused = async (dir: string, pattern: RegExp) => {
        const scope = Scope.makeUnsafe()
        try {
          const warmLease = await Effect.runPromise(
            Scope.provide(scope)(
              acquireRuntime(trustDataHome, {
                installationPath: sandbox,
                namespacePath: dir,
              })
            )
          )
          await assert.rejects(Effect.runPromise(warmLease.creating(Effect.void)), pattern)
        } finally {
          await Effect.runPromise(Scope.close(scope, Exit.void))
        }
      }

      const symlinkDbRoot = makeWarmRoot('warm-symlink-db')
      const dbTarget = join(sandbox, 'db-target.sqlite')
      writeFileSync(dbTarget, '', { mode: 0o600 })
      rmSync(join(symlinkDbRoot, 'authority.sqlite'))
      symlinkSync(dbTarget, join(symlinkDbRoot, 'authority.sqlite'))
      await assertWarmRefused(symlinkDbRoot, /Unsafe dev storage file/)

      const fileAsRoot = join(sandbox, 'warm-file-as-root')
      writeFileSync(fileAsRoot, '', { mode: 0o600 })
      await assertWarmRefused(fileAsRoot, /Unsafe dev storage directory/)
    }
  )
  await claim(
    'Pi internal contracts load cleanly from bundled Pi and reject missing exports with PiError',
    async () => {
      assert.ok(PI_INTERNAL_CONTRACTS.length >= 5)
      const [compaction, aiHelpers, trustResolver, pickerModules] = await Promise.all([
        loadPiCompactionInternals(packageInfo.root),
        loadPiAiCompactionHelpers(packageInfo.root),
        loadPiProjectTrustResolver(packageInfo.root),
        loadPiPickerModules(packageInfo.root),
      ])
      assert.equal(typeof compaction.compact, 'function')
      assert.equal(typeof compaction.prepareCompaction, 'function')
      assert.equal(typeof compaction.estimateProjectedContextTokens, 'function')
      assert.equal(typeof compaction.completeSummarization, 'function')
      assert.equal(typeof compaction.getSummarizationFailure, 'function')
      assert.ok(aiHelpers !== undefined)
      assert.equal(typeof aiHelpers.isContextOverflow, 'function')
      assert.equal(typeof aiHelpers.normalizeContext, 'function')
      assert.equal(typeof trustResolver, 'function')
      assert.equal(typeof pickerModules.tui.SelectList, 'function')
      assert.equal(typeof pickerModules.theme.initTheme, 'function')
      assert.ok(pickerModules.theme.theme !== undefined)

      const brokenBase = join(sandbox, 'broken-pi-internals')
      const brokenRoot = join(brokenBase, 'pi-coding-agent')
      mkdirSync(join(brokenRoot, 'dist', 'dev-bundle'), { recursive: true })
      writeFileSync(join(brokenRoot, 'dist', 'dev-bundle', 'index.js'), 'export {}\n')
      writeFileSync(join(brokenRoot, 'dist', 'dev-bundle', 'project-trust.js'), 'export {}\n')
      writeFileSync(join(brokenRoot, 'dist', 'dev-bundle', 'tui.js'), 'export {}\n')

      await assert.rejects(
        () => loadPiCompactionInternals(brokenRoot),
        cause => cause instanceof PiError && /Cannot load native Pi compaction/.test(cause.message)
      )
      await assert.rejects(
        () => loadPiProjectTrustResolver(brokenRoot),
        cause => cause instanceof PiError && /project trust resolution/.test(cause.message)
      )
      await assert.rejects(
        () => loadPiPickerModules(brokenRoot),
        cause => cause instanceof PiError && /Pi terminal interface/.test(cause.message)
      )
      assert.equal(await loadPiAiCompactionHelpers(brokenRoot), undefined)

      const brokenAiBase = join(sandbox, 'broken-pi-ai-helpers')
      const brokenAiRoot = join(brokenAiBase, 'pi-coding-agent')
      mkdirSync(join(brokenAiRoot, 'dist', 'dev-bundle'), { recursive: true })
      writeFileSync(join(brokenAiRoot, 'dist', 'dev-bundle', 'compaction.js'), 'export {}\n')
      await assert.rejects(
        () => loadPiCompactionInternals(brokenAiRoot),
        cause =>
          cause instanceof PiError &&
          /compact|prepareCompaction|completeSummarization/.test(cause.message)
      )
      await assert.rejects(
        () => loadPiAiCompactionHelpers(brokenAiRoot),
        cause => cause instanceof PiError && /isContextOverflow/.test(cause.message)
      )
    }
  )
  await claim(
    'bindPiRuntimeLifecycle composes runtime hooks in required order and UI hooks fail soft',
    async () => {
      const order: string[] = []
      const fakeRuntime = {} as Pi.AgentSessionRuntime
      const disposeForDev = async () => {
        order.push('disposed')
      }
      const lifecycleBound = bindPiRuntimeLifecycle(fakeRuntime, {
        fenceCompactionDisposal: target => {
          assert.equal(target, fakeRuntime)
          order.push('compaction')
        },
        parkSessionEnd: target => {
          assert.equal(target, fakeRuntime)
          order.push('session-end')
          return disposeForDev
        },
        bindWorkspaceHost: target => {
          assert.equal(target, fakeRuntime)
          order.push('workspace-host')
        },
        bindSessionGuard: target => {
          assert.equal(target, fakeRuntime)
          order.push('session-guard')
        },
      })
      assert.equal(lifecycleBound.runtime, fakeRuntime)
      assert.equal(lifecycleBound.dispose, disposeForDev)
      assert.deepEqual(order, ['compaction', 'session-end', 'workspace-host', 'session-guard'])

      assert.equal(filterToolExpansionStatus('Tool output: expanded'), false)
      assert.equal(filterToolExpansionStatus('Tool output: collapsed'), false)
      assert.equal(filterToolExpansionStatus('Saved checkpoint'), true)

      const noticeHostComponents: unknown[] = []
      showUpdateNotice(
        {
          appendChatNotice(components: readonly unknown[]) {
            noticeHostComponents.push(...components)
          },
        },
        pi,
        {
          localSha: '1111111111111111111111111111111111111111',
          remoteSha: '2222222222222222222222222222222222222222',
        },
        {
          notify: () => undefined,
          theme: { fg: (_color: string, text: string) => text },
        } as unknown as Pi.ExtensionUIContext,
        undefined,
        update => `Update available: ${update.remoteSha.slice(0, 7)}`,
        () => ['update line']
      )
      assert.equal(noticeHostComponents.length, 4)

      const notifications: { readonly message: string; readonly level: string }[] = []
      showUpdateNotice(
        {},
        pi,
        {
          localSha: '1111111111111111111111111111111111111111',
          remoteSha: '2222222222222222222222222222222222222222',
        },
        {
          notify: (message: string, level?: string) => {
            notifications.push({ message, level: level ?? 'info' })
          },
          theme: { fg: (_color: string, text: string) => text },
        } as unknown as Pi.ExtensionUIContext,
        undefined,
        update => `Update available: ${update.remoteSha.slice(0, 7)}`,
        () => []
      )
      assert.deepEqual(notifications, [{ message: 'Update available: 2222222', level: 'info' }])

      let statusInvalidations = 0
      let renderRequests = 0
      const borderHost: {
        isBashMode: boolean
        editor: { borderColor: (value: string) => string }
        activeStatusIndicator: { invalidate(): void }
        ui: { requestRender(): void }
        updateEditorBorderColor(): void
      } = {
        isBashMode: false,
        editor: { borderColor: value => `thinking:${value}` },
        activeStatusIndicator: {
          invalidate() {
            statusInvalidations += 1
          },
        },
        ui: {
          requestRender() {
            renderRequests += 1
          },
        },
        updateEditorBorderColor() {
          this.editor.borderColor = this.isBashMode
            ? value => `bash:${value}`
            : value => `thinking:${value}`
        },
      }
      installYoloEditorBorder(borderHost, { fg: (color, text) => `${color}:${text}` })
      assert.equal(borderHost.editor.borderColor('─'), 'warning:─')
      borderHost.updateEditorBorderColor()
      assert.equal(borderHost.editor.borderColor('─'), 'warning:─')
      assert.equal(statusInvalidations, 1)
      assert.equal(renderRequests, 1)
      borderHost.isBashMode = true
      borderHost.updateEditorBorderColor()
      assert.equal(borderHost.editor.borderColor('─'), 'bash:─')
      borderHost.isBashMode = false
      borderHost.updateEditorBorderColor()
      assert.equal(borderHost.editor.borderColor('─'), 'warning:─')
    }
  )
  await claim(
    'makeWorkspaceLifecycle runs inspect, check and release in-process and rejects symlinked roots',
    async () => {
      const directRoot = join(sandbox, 'direct-lifecycle-authority')
      const directRepo = join(sandbox, 'direct-lifecycle-repo')
      mkdirSync(directRepo)
      initRepository(directRepo)
      const writerLifecycle = await openLifecycle({ root: directRoot })
      const writerAttached = await writerLifecycle.attach({
        conversation: {
          sessionId: 'direct-seed',
          sessionFile: join(sandbox, 'direct-seed.jsonl'),
          dataHome,
        },
        cwd: directRepo,
      })
      const directGrant = await writerAttached.authorize({ kind: 'write' })
      assert.equal(directGrant.kind, 'ready')
      assert.ok(directGrant.grant.taskId !== undefined)
      const { taskId, workspaceId } = directGrant.grant
      await writerAttached.close()
      await writerLifecycle.close()

      const directScope = Scope.makeUnsafe()
      try {
        const direct = await Effect.runPromise(
          Scope.provide(directScope)(makeWorkspaceLifecycle({ root: directRoot }))
        )
        assert.equal(direct.root, directRoot)
        const listed = await Effect.runPromise(direct.inspect({ cwd: directRepo }))
        assert.equal(listed.length, 1)
        assert.equal(listed[0]?.taskId, taskId)
        const byTask = await Effect.runPromise(direct.inspect({ taskId }))
        assert.equal(byTask.length, 1)
        assert.equal(byTask[0]?.workspaceId, workspaceId)
        const checked = await Effect.runPromise(direct.check({ taskId }))
        assert.equal(checked.length, 1)
        const released = await Effect.runPromise(direct.release({ taskId }))
        assert.equal(released.length, 1)
        assert.equal(released[0]?.outcome, 'released')
      } finally {
        await Effect.runPromise(Scope.close(directScope, Exit.void))
      }

      const symlinkRoot = join(sandbox, 'direct-symlink-root')
      symlinkSync(directRoot, symlinkRoot)
      const symlinkResult = await Effect.runPromise(
        Effect.scoped(
          runWorkspaceList(makeWorkspaceLifecycle({ root: symlinkRoot }), {
            repositoryRoot: Effect.succeed(directRepo),
          })
        )
      )
      assert.equal(symlinkResult.exitCode, 1)
      assert.match(symlinkResult.text, /Checkout inspection failed:.*symlink/i)
    }
  )
  console.log(
    JSON.stringify(
      {
        result: 'passed',
        checks: passed,
        limitation:
          'The launcher runs with a lifecycle injected on a temporary authority root; the fixed per-account root is not touched. The runtime probe runs with a disposable HOME, so it reads no global Pi agent state and calls no model.',
      },
      null,
      2
    )
  )
} finally {
  if (persistentDriverProcess !== undefined) {
    if (persistentDriverProcess.connected) persistentDriverProcess.disconnect()
    persistentDriverProcess.kill('SIGTERM')
  }
  rmSync(sandbox, { recursive: true, force: true })
}
