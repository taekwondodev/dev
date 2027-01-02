import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  cpSync,
  existsSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as Schema from 'effect/Schema'
import { CLEANUP_STAMP_FILE } from '../src/launcher/cleanup-launch.ts'
import { buildDistBundle, distEntryPath } from '../src/core/dist-bundle.ts'
import { native } from '../src/core/native.ts'
import { IN_MEMORY_POLL, waitUntil } from './wait.ts'

const runNodeAsync = (
  args: readonly string[],
  options: { readonly env?: NodeJS.ProcessEnv; readonly timeout?: number } = {}
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> =>
  new Promise(resolveRun => {
    execFile(
      process.execPath,
      [...args],
      { encoding: 'utf8', env: options.env, timeout: options.timeout ?? 30_000 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolveRun({ status: 0, stdout, stderr })
          return
        }
        const status = typeof error.code === 'number' ? error.code : 1
        resolveRun({ status, stdout, stderr })
      }
    )
  })

const decodeInherited = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      parent: Schema.optionalKey(Schema.String),
      child: Schema.optionalKey(Schema.String),
      leaked: Schema.Unknown,
    })
  )
)

const inherit = (env: NodeJS.ProcessEnv): { parent?: string; child?: string; leaked: unknown } => {
  const probe = `
    import { enableCompileCache, getCompileCacheDir } from 'node:module'
    import { spawnSync } from 'node:child_process'
    enableCompileCache()
    const { withCompileCache } = await import('./src/core/compile-cache.ts')
    const child = spawnSync(process.execPath, ['--input-type=module', '--eval', \`
      import { getCompileCacheDir } from 'node:module'
      const child = getCompileCacheDir()
      const { adoptCompileCache } = await import('./src/core/compile-cache.ts')
      adoptCompileCache()
      console.log(JSON.stringify({
        child,
        leaked: [process.env.NODE_COMPILE_CACHE, process.env.DEV_COMPILE_CACHE_INHERITED].filter(value => value !== undefined),
      }))
    \`], { encoding: 'utf8', env: withCompileCache(process.env) })
    console.log(JSON.stringify({ parent: getCompileCacheDir(), ...JSON.parse(child.stdout) }))`
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', probe], {
    encoding: 'utf8',
    env,
    timeout: 30_000,
  })
  assert.equal(result.status, 0, result.stderr)
  return decodeInherited(result.stdout)
}

const sandbox = mkdtempSync(join(tmpdir(), 'dev-launcher-cache-'))
try {
  const blocked = join(sandbox, 'not-a-directory')
  writeFileSync(blocked, '')
  const startupChecks = (['enabled', 'disabled', 'unavailable'] as const).flatMap(mode =>
    (
      [
        [['--help'], false],
        [['--cwd', '.', '--help'], true],
      ] as const
    ).map(([args, expectRuntime]) => ({ mode, args, expectRuntime }))
  )
  await Promise.all([
    ...startupChecks.map(async ({ mode, args, expectRuntime }) => {
      const preload = `import assert from 'node:assert/strict';
        import { getCompileCacheDir, registerHooks } from 'node:module';
        let sawRuntime = false;
        registerHooks({
          resolve(specifier, context, nextResolve) {
            assert.notEqual(specifier, '@effect/platform-node', 'launcher startup must use specific platform modules');
            assert.notEqual(specifier, 'effect', 'launcher startup must use specific Effect modules');
            assert.ok(specifier !== 'linkedom' && specifier !== '@mozilla/readability', 'launcher startup must not load the HTML libraries');
            assert.ok(specifier !== 'node:http' && specifier !== 'node:https', 'launcher startup must not load the HTTP client');
            assert.ok(specifier !== 'node:readline' && specifier !== 'node:sqlite', 'launcher startup must defer readline and sqlite until needed');
            const resolved = nextResolve(specifier, context);
            if (process.env.DEV_NO_DIST !== '1') {
              assert.ok(!resolved.url.endsWith('.ts'), 'dist launcher startup must not strip TypeScript: ' + resolved.url);
            }
            if (
              specifier === './runtime.ts' ||
              specifier.endsWith('/src/launcher/runtime.ts') ||
              specifier.endsWith('/launcher-runtime.mjs')
            ) {
              sawRuntime = true;
              assert.equal(process.env.DEV_CODING_AGENT, 'true', 'launcher sets its identity before loading the runtime');
            }
            return resolved;
          },
        });
        process.on('exit', () => {
          assert.equal(sawRuntime, ${expectRuntime}, 'runtime resolution matched expected CLI path');
          assert.equal(getCompileCacheDir() !== undefined, ${mode === 'enabled'});
        });`
      const result = await runNodeAsync(
        [
          '--import',
          `data:text/javascript,${encodeURIComponent(preload)}`,
          'src/launcher.mjs',
          ...args,
        ],
        {
          env: {
            ...process.env,
            HOME: mode === 'unavailable' ? blocked : join(sandbox, mode),
            TMPDIR: mode === 'unavailable' ? blocked : join(sandbox, mode),
            NODE_COMPILE_CACHE: undefined,
            NODE_DISABLE_COMPILE_CACHE: mode === 'disabled' ? '1' : undefined,
          },
        }
      )
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /Usage: dev \[options\]/)
    }),
    (async () => {
      const [fastEmptyProfiles, runtimeEmptyProfiles] = await Promise.all([
        runNodeAsync(['src/launcher.mjs', '--help'], {
          env: { ...process.env, DEV_PROFILES: '' },
        }),
        runNodeAsync(['src/launcher.mjs', '--cwd', '.', '--help'], {
          env: { ...process.env, DEV_PROFILES: '' },
        }),
      ])
      assert.equal(fastEmptyProfiles.status, 0, fastEmptyProfiles.stderr)
      assert.equal(runtimeEmptyProfiles.status, 0, runtimeEmptyProfiles.stderr)
      assert.equal(fastEmptyProfiles.stdout, runtimeEmptyProfiles.stdout)
    })(),
  ])
  assert.ok(
    readdirSync(join(sandbox, 'enabled', 'Library', 'Caches', 'dev', 'node-compile-cache'), {
      recursive: true,
    }).length > 1
  )
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const isolatedRoot = join(sandbox, 'dist-fixture')
  mkdirSync(join(isolatedRoot, '.dev'), { recursive: true })
  cpSync(join(repoRoot, 'src'), join(isolatedRoot, 'src'), { recursive: true })
  symlinkSync(join(repoRoot, 'package.json'), join(isolatedRoot, 'package.json'))
  symlinkSync(join(repoRoot, 'node_modules'), join(isolatedRoot, 'node_modules'))
  symlinkSync(join(repoRoot, '.dev', 'native'), join(isolatedRoot, '.dev', 'native'))
  const builtDist = await buildDistBundle(isolatedRoot)
  assert.equal(builtDist, distEntryPath('launcher-runtime', isolatedRoot))
  assert.ok(existsSync(builtDist), 'buildDistBundle built the launcher runtime bundle')
  const builtStat = statSync(builtDist, { bigint: true })
  const [rebuiltA, rebuiltB] = await Promise.all([
    buildDistBundle(isolatedRoot),
    buildDistBundle(isolatedRoot),
  ])
  assert.equal(rebuiltA, builtDist, 'buildDistBundle publishes to the fixed .dev/dist path')
  assert.equal(rebuiltB, builtDist, 'concurrent buildDistBundle calls converge on the fixed path')
  assert.notEqual(
    statSync(builtDist, { bigint: true }).ino,
    builtStat.ino,
    'buildDistBundle replaces the fixed .dev/dist bundle on rebuild'
  )
  assert.equal(
    readdirSync(join(isolatedRoot, '.dev')).filter(entry => entry.startsWith('.dist-')).length,
    0,
    'buildDistBundle leaves no temporary staging directories behind'
  )
  const distDir = join(builtDist, '..')
  const publishLockPath = join(distDir, '.publish.lock')
  const findRuntimeChunks = () =>
    readdirSync(distDir)
      .filter(entry => /^lr-runtime-[A-Z0-9]+\.mjs$/.test(entry))
      .toSorted()
  const assertCurrentLauncherGraphLoads = (label: string) => {
    const visited = new Set<string>(['launcher-runtime.mjs'])
    const queue = ['launcher-runtime.mjs']
    let reachableRuntimeChunk: string | undefined
    while (queue.length > 0) {
      const current = queue.shift()
      if (current === undefined) break
      const currentPath = join(distDir, current)
      assert.ok(existsSync(currentPath), `${label}: reachable chunk ${current} exists`)
      if (/^lr-runtime-[A-Z0-9]+\.mjs$/.test(current)) reachableRuntimeChunk = current
      const text = readFileSync(currentPath, 'utf8')
      for (const match of text.matchAll(/\.\/(lr-[A-Za-z0-9_-]+\.mjs)/g)) {
        const ref = match[1]
        if (ref !== undefined && !visited.has(ref)) {
          visited.add(ref)
          queue.push(ref)
        }
      }
    }
    assert.ok(
      reachableRuntimeChunk !== undefined,
      `${label}: launcher-runtime graph reaches a work runtime chunk`
    )
    const runtimeChunkPath = join(distDir, reachableRuntimeChunk)
    const loadCheck = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const launcher = await import(${JSON.stringify(pathToFileURL(builtDist).href)}); const work = await import(${JSON.stringify(pathToFileURL(runtimeChunkPath).href)}); if (typeof launcher.main !== 'function' || typeof work.createWorkRuntime !== 'function') process.exit(1)`,
      ],
      { encoding: 'utf8', timeout: 15_000 }
    )
    assert.equal(loadCheck.status, 0, `${label}: ${loadCheck.stderr}`)
  }
  const spawnBuilderProcess = (exclusiveInstallationLockHeld: boolean) => {
    const distBundleUrl = pathToFileURL(join(repoRoot, 'src', 'core', 'dist-bundle.ts')).href
    const script = `const { buildDistBundle } = await import(${JSON.stringify(distBundleUrl)}); await buildDistBundle(${JSON.stringify(isolatedRoot)}, ${JSON.stringify({ exclusiveInstallationLockHeld })})`
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stderrChunks: Buffer[] = []
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
    const done = new Promise<{ readonly code: number | null; readonly stderr: string }>(
      (resolveExit, rejectExit) => {
        child.once('error', rejectExit)
        child.once('close', code => {
          resolveExit({ code, stderr: Buffer.concat(stderrChunks).toString('utf8') })
        })
      }
    )
    return { child, done }
  }
  const stagedReadyCount = () =>
    readdirSync(join(isolatedRoot, '.dev')).filter(
      entry =>
        entry.startsWith('.dist-build-') &&
        existsSync(join(isolatedRoot, '.dev', entry, 'launcher-runtime.mjs'))
    ).length
  const workRuntimeSource = join(isolatedRoot, 'src', 'work', 'runtime.ts')
  const addon = native()
  const runDifferingHashRace = async (
    firstExclusive: boolean,
    secondExclusive: boolean,
    markerBase: string
  ) => {
    const barrier = addon.flockAcquire(publishLockPath, false, 0, true)
    assert.equal(barrier.ok, true, 'test acquires dist publish lock barrier')
    let first: ReturnType<typeof spawnBuilderProcess> | undefined
    let second: ReturnType<typeof spawnBuilderProcess> | undefined
    try {
      appendFileSync(workRuntimeSource, `\nexport const ${markerBase}A = 1\n`)
      first = spawnBuilderProcess(firstExclusive)
      await waitUntil(
        `${markerBase}: first builder stages launcher-runtime`,
        stagedReadyCount,
        count => count >= 1,
        IN_MEMORY_POLL
      )
      appendFileSync(workRuntimeSource, `\nexport const ${markerBase}B = 2\n`)
      second = spawnBuilderProcess(secondExclusive)
      await waitUntil(
        `${markerBase}: second builder stages launcher-runtime`,
        stagedReadyCount,
        count => count >= 2,
        IN_MEMORY_POLL
      )
    } finally {
      if (barrier.ok) addon.flockRelease(barrier.fd)
    }
    const [firstResult, secondResult] = await Promise.all([first.done, second.done])
    assert.equal(firstResult.code, 0, `${markerBase} first builder failed: ${firstResult.stderr}`)
    assert.equal(
      secondResult.code,
      0,
      `${markerBase} second builder failed: ${secondResult.stderr}`
    )
    assert.equal(
      readdirSync(join(isolatedRoot, '.dev')).filter(entry => entry.startsWith('.dist-')).length,
      0,
      `${markerBase}: concurrent builders leave no temporary staging directories behind`
    )
  }
  await runDifferingHashRace(false, false, 'crossProcNoLock')
  assert.equal(
    findRuntimeChunks().length,
    1,
    'cross-process differing-hash rebuild without installation.lock converges to one runtime chunk'
  )
  assertCurrentLauncherGraphLoads('cross-process differing-hash without installation.lock')
  const initialRuntimeChunks = findRuntimeChunks()
  assert.equal(initialRuntimeChunks.length, 1, 'initial build emits one hashed work runtime chunk')
  const [initialRuntimeChunk] = initialRuntimeChunks
  assert.ok(initialRuntimeChunk !== undefined)
  const coordinationDir = join(isolatedRoot, '.dev', 'coordination')
  mkdirSync(coordinationDir, { recursive: true, mode: 0o700 })
  const installationLockPath = join(coordinationDir, 'installation.lock')
  writeFileSync(installationLockPath, 'dev-lock\n', { mode: 0o600 })
  const sharedHold = addon.flockAcquire(installationLockPath, true, 0, false)
  assert.equal(sharedHold.ok, true, 'test acquires shared installation lock')
  let activeRuntimeChunk = initialRuntimeChunk
  try {
    appendFileSync(workRuntimeSource, '\nexport const liveRebuildProbe = 1\n')
    const statBeforeLiveRebuild = statSync(builtDist, { bigint: true })
    await buildDistBundle(isolatedRoot)
    assert.notEqual(
      statSync(builtDist, { bigint: true }).ino,
      statBeforeLiveRebuild.ino,
      'buildDistBundle atomically replaces launcher-runtime.mjs while a session is active'
    )
    const runtimeChunksDuringSession = findRuntimeChunks()
    assert.equal(
      runtimeChunksDuringSession.length,
      2,
      'buildDistBundle preserves prior hashed chunks while a live session holds installation.lock'
    )
    const newerRuntimeChunk = runtimeChunksDuringSession.find(
      entry => entry !== initialRuntimeChunk
    )
    assert.ok(
      newerRuntimeChunk !== undefined,
      'rebuild emits a new hashed work runtime chunk alongside the prior one'
    )
    activeRuntimeChunk = newerRuntimeChunk
    const priorModule = (await import(pathToFileURL(join(distDir, initialRuntimeChunk)).href)) as {
      readonly createWorkRuntime?: unknown
    }
    assert.equal(
      typeof priorModule.createWorkRuntime,
      'function',
      'prior hashed work runtime chunk and its transitive chunks remain importable after rebuild'
    )
    assert.equal(
      readdirSync(join(isolatedRoot, '.dev')).filter(entry => entry.startsWith('.dist-')).length,
      0,
      'live-session rebuild leaves no temporary staging directories behind'
    )
  } finally {
    if (sharedHold.ok) addon.flockRelease(sharedHold.fd)
  }
  await buildDistBundle(isolatedRoot)
  assert.deepEqual(
    findRuntimeChunks(),
    [activeRuntimeChunk],
    'idle rebuild prunes stale hashed chunks once no session holds installation.lock'
  )
  const exclusiveHold = addon.flockAcquire(installationLockPath, false, 0, false)
  assert.equal(exclusiveHold.ok, true, 'test acquires exclusive maintenance lock')
  try {
    appendFileSync(workRuntimeSource, '\nexport const maintenanceRebuildProbe = 2\n')
    await buildDistBundle(isolatedRoot, { exclusiveInstallationLockHeld: true })
    const chunksAfterMaintenance = findRuntimeChunks()
    assert.equal(
      chunksAfterMaintenance.length,
      1,
      'maintenance rebuild with exclusiveInstallationLockHeld prunes stale chunks'
    )
    assert.notEqual(
      chunksAfterMaintenance[0],
      activeRuntimeChunk,
      'maintenance rebuild leaves only the new hashed chunk'
    )
    await runDifferingHashRace(true, false, 'crossProcMaintenanceRace')
    assertCurrentLauncherGraphLoads('cross-process differing-hash racing exclusive maintenance')
  } finally {
    if (exclusiveHold.ok) addon.flockRelease(exclusiveHold.fd)
  }
  assert.ok(
    existsSync(distEntryPath('launcher-cli', isolatedRoot)),
    'buildDistBundle built the launcher CLI bundle'
  )
  const cliFixture = join(sandbox, 'cli-fallback')
  mkdirSync(join(cliFixture, 'src', 'launcher'), { recursive: true })
  mkdirSync(join(cliFixture, 'src', 'core'), { recursive: true })
  cpSync(join(repoRoot, 'src', 'launcher.mjs'), join(cliFixture, 'src', 'launcher.mjs'))
  cpSync(join(repoRoot, 'src', 'launcher', 'cli.ts'), join(cliFixture, 'src', 'launcher', 'cli.ts'))
  cpSync(
    join(repoRoot, 'src', 'core', 'dist-bundle.ts'),
    join(cliFixture, 'src', 'core', 'dist-bundle.ts')
  )
  cpSync(
    join(repoRoot, 'src', 'core', 'installation-root.ts'),
    join(cliFixture, 'src', 'core', 'installation-root.ts')
  )
  writeFileSync(
    join(cliFixture, 'src', 'launcher', 'runtime.ts'),
    "export const main = (): void => { process.stdout.write('SOURCE_RUNTIME\\n') }\n"
  )
  const runCliFixture = (env: NodeJS.ProcessEnv = {}) =>
    spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { runCli } = await import(${JSON.stringify(join(cliFixture, 'src', 'launcher', 'cli.ts'))}); await runCli(['--cwd', '.'])`,
      ],
      { encoding: 'utf8', env: { ...process.env, DEV_NO_DIST: undefined, ...env }, timeout: 15_000 }
    )

  const missingBundleRun = runCliFixture()
  assert.equal(missingBundleRun.status, 0, missingBundleRun.stderr)
  assert.equal(
    missingBundleRun.stdout.trim(),
    'SOURCE_RUNTIME',
    'missing .dev/dist/launcher-runtime.mjs falls back to ./runtime.ts'
  )

  mkdirSync(join(cliFixture, '.dev', 'dist'), { recursive: true })
  writeFileSync(
    join(cliFixture, '.dev', 'dist', 'launcher-runtime.mjs'),
    "export const main = () => { process.stdout.write('BUNDLED_RUNTIME\\n') }\n"
  )
  const bundledRun = runCliFixture()
  assert.equal(bundledRun.status, 0, bundledRun.stderr)
  assert.equal(
    bundledRun.stdout.trim(),
    'BUNDLED_RUNTIME',
    'normal launch loads fixed .dev/dist/launcher-runtime.mjs'
  )

  const noDistRun = runCliFixture({ DEV_NO_DIST: '1' })
  assert.equal(noDistRun.status, 0, noDistRun.stderr)
  assert.equal(
    noDistRun.stdout.trim(),
    'SOURCE_RUNTIME',
    'DEV_NO_DIST=1 bypasses .dev/dist and loads ./runtime.ts'
  )

  writeFileSync(
    join(cliFixture, '.dev', 'dist', 'launcher-runtime.mjs'),
    "import './missing-chunk.mjs'\nexport const main = () => {}\n"
  )
  const brokenChunkRun = runCliFixture()
  assert.notEqual(
    brokenChunkRun.status,
    0,
    'broken .dev/dist/launcher-runtime.mjs with missing chunk fails instead of falling back'
  )
  assert.match(brokenChunkRun.stderr, /missing-chunk\.mjs/)

  writeFileSync(
    join(cliFixture, '.dev', 'dist', 'launcher-runtime.mjs'),
    "export const main = () => { process.stdout.write('BUNDLED_RUNTIME\\n') }\n"
  )
  const runEntryFixture = (env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, [join(cliFixture, 'src', 'launcher.mjs'), '--cwd', '.'], {
      encoding: 'utf8',
      env: { ...process.env, DEV_NO_DIST: undefined, ...env },
      timeout: 15_000,
    })

  const entryFallbackRun = runEntryFixture()
  assert.equal(entryFallbackRun.status, 0, entryFallbackRun.stderr)
  assert.equal(
    entryFallbackRun.stdout.trim(),
    'BUNDLED_RUNTIME',
    'missing .dev/dist/launcher-cli.mjs falls back to ./launcher/cli.ts'
  )

  writeFileSync(
    join(cliFixture, '.dev', 'dist', 'launcher-cli.mjs'),
    "export const runCli = () => { process.stdout.write('BUNDLED_CLI\\n') }\n"
  )
  const entryBundledRun = runEntryFixture()
  assert.equal(entryBundledRun.status, 0, entryBundledRun.stderr)
  assert.equal(
    entryBundledRun.stdout.trim(),
    'BUNDLED_CLI',
    'normal launch loads fixed .dev/dist/launcher-cli.mjs'
  )

  const entryNoDistRun = runEntryFixture({ DEV_NO_DIST: '1' })
  assert.equal(entryNoDistRun.status, 0, entryNoDistRun.stderr)
  assert.equal(
    entryNoDistRun.stdout.trim(),
    'SOURCE_RUNTIME',
    'DEV_NO_DIST=1 bypasses .dev/dist/launcher-cli.mjs and loads source CLI + runtime'
  )

  copyFileSync(
    distEntryPath('launcher-cli', isolatedRoot),
    join(cliFixture, '.dev', 'dist', 'launcher-cli.mjs')
  )
  rmSync(join(cliFixture, '.dev', 'dist', 'launcher-runtime.mjs'), { force: true })
  const realCliFallbackRun = runEntryFixture()
  assert.equal(realCliFallbackRun.status, 0, realCliFallbackRun.stderr)
  assert.equal(
    realCliFallbackRun.stdout.trim(),
    'SOURCE_RUNTIME',
    'real bundled .dev/dist/launcher-cli.mjs falls back to src/launcher/runtime.ts when launcher-runtime.mjs is absent'
  )

  writeFileSync(
    join(cliFixture, '.dev', 'dist', 'launcher-cli.mjs'),
    "import './missing-cli-chunk.mjs'\nexport const runCli = () => {}\n"
  )
  const entryBrokenRun = runEntryFixture()
  assert.notEqual(
    entryBrokenRun.status,
    0,
    'broken .dev/dist/launcher-cli.mjs with missing chunk fails instead of falling back'
  )
  assert.match(entryBrokenRun.stderr, /missing-cli-chunk\.mjs/)
  await Promise.all(
    (
      [
        [
          './src/web/reader.ts',
          ['session-renderer', 'browser.ts', 'node:sqlite', '@effect/platform-node'],
        ],
        [
          './src/launcher/cleanup-runtime.ts',
          [
            '@effect/platform-node/NodeServices',
            'effect/process/ChildProcessSpawner',
            'work/controller.ts',
            'work/runtime.ts',
            'work/tool-schema.ts',
            'launcher/preferences.ts',
            'launcher/profiles.ts',
            'web/session-renderer.ts',
            'core/teca-client.ts',
            'ui/index.ts',
          ],
        ],
        [
          './src/launcher/runtime.ts',
          [
            'launcher/quit-runtime.ts',
            'launcher/subcommands.ts',
            'launcher/update-check.ts',
            'launcher/session-end.ts',
            'core/terminal-module.ts',
            'core/program-status.ts',
            'core/teca-client.ts',
            'workspace/lifecycle.ts',
            'effect/DateTime',
            'effect/Duration',
            'web/session-renderer.ts',
            'ui/index.ts',
            'lavagna/session.ts',
            'lavagna/server.ts',
            'lavagna/load.ts',
            'lavagna/git.ts',
            'lavagna/rex-pane.ts',
          ],
        ],
        [
          './src/workspace/lifecycle.ts',
          ['node:worker_threads', 'worker_threads', 'workspace/release.ts'],
        ],
        [
          './src/launcher/session-modules.ts',
          [
            'workspace/command.ts',
            'workspace/tool-execute.ts',
            'work/runtime.ts',
            'work/controller.ts',
            'compaction/engine.ts',
            'NodeChildProcessSpawner',
            'ui/index.ts',
            'lavagna/session.ts',
            'lavagna/server.ts',
            'lavagna/load.ts',
            'lavagna/git.ts',
            'lavagna/rex-pane.ts',
          ],
        ],
      ] as const
    ).map(async ([webModule, forbidden]) => {
      const webIsolation = await runNodeAsync([
        '--input-type=module',
        '--eval',
        `import assert from 'node:assert/strict'
        import { registerHooks } from 'node:module'
        const forbidden = ${JSON.stringify(forbidden)}
        registerHooks({
          resolve(specifier, context, nextResolve) {
            const resolved = nextResolve(specifier, context)
            for (const entry of forbidden)
              assert.ok(
                specifier !== entry &&
                  !specifier.startsWith(\`\${entry}/\`) &&
                  !specifier.includes(entry) &&
                  !resolved.url.includes(entry),
                \`\${${JSON.stringify(webModule)}} must not eagerly load \${entry} (got \${specifier} -> \${resolved.url})\`
              )
            return resolved
          },
        })
        await import(${JSON.stringify(webModule)})`,
      ])
      assert.equal(webIsolation.status, 0, webIsolation.stderr)
    })
  )
  const cleanupHome = join(sandbox, 'cleanup-boot')
  const cleanupInstallation = join(sandbox, 'cleanup-installation')
  const cleanupAuthority = join(sandbox, 'cleanup-authority')
  mkdirSync(cleanupHome, { mode: 0o700 })
  mkdirSync(cleanupInstallation, { mode: 0o700 })
  const cleanupBoot = spawnSync(
    process.execPath,
    [
      join(distDir, 'cleanup-runtime.mjs'),
      JSON.stringify({
        dataHome: cleanupHome,
        trigger: 'graceful-exit',
        coordination: {
          installationPath: cleanupInstallation,
          namespacePath: cleanupAuthority,
        },
      }),
    ],
    {
      encoding: 'utf8',
      timeout: 15_000,
    }
  )
  assert.equal(cleanupBoot.status, 0, cleanupBoot.stderr)
  assert.ok(
    existsSync(join(cleanupHome, CLEANUP_STAMP_FILE)),
    'bundled cleanup-runtime.mjs executed cleanup and wrote its completion stamp'
  )
  assert.ok(
    existsSync(join(cleanupInstallation, '.dev', 'coordination', 'installation.lock')),
    'bundled cleanup-runtime.mjs kept coordination locks inside its isolated installation path'
  )
  const base = { ...process.env, TMPDIR: join(sandbox, 'inherit'), NODE_COMPILE_CACHE: undefined }
  const inherited = inherit(base)
  assert.ok(inherited.parent !== undefined, 'the parent enabled its compile cache')
  assert.equal(inherited.child, inherited.parent, 'a child runtime shares the parent cache')
  assert.deepEqual(inherited.leaked, [], 'the child keeps the cache out of its own environment')
  const chosen = join(sandbox, 'chosen')
  const kept = inherit({ ...base, NODE_COMPILE_CACHE: chosen })
  assert.equal(kept.child, kept.parent, 'a cache chosen by the user reaches the child unchanged')
  assert.deepEqual(kept.leaked, [chosen], 'a cache chosen by the user stays in the environment')
  for (const entry of ['src/launcher/cleanup-runtime.ts']) {
    const started = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import { getCompileCacheDir } from 'node:module'
        await import('./${entry}')
        console.log(JSON.stringify({
          active: getCompileCacheDir() !== undefined,
          leaked: [process.env.NODE_COMPILE_CACHE, process.env.DEV_COMPILE_CACHE_INHERITED].filter(value => value !== undefined),
        }))`,
      ],
      {
        encoding: 'utf8',
        env: { ...base, NODE_COMPILE_CACHE: chosen, DEV_COMPILE_CACHE_INHERITED: '1' },
        timeout: 30_000,
      }
    )
    assert.equal(started.status, 0, started.stderr)
    assert.deepEqual(
      JSON.parse(started.stdout),
      { active: true, leaked: [] },
      `${entry} uses the inherited cache and removes it from its environment`
    )
  }
  const fakeHome = join(sandbox, 'workspace-cli-home')
  mkdirSync(fakeHome, { recursive: true })
  const fakeOsModule = `data:text/javascript,${encodeURIComponent(
    `import * as realOs from 'node:os';
export * from 'node:os';
export const userInfo = (...args) => ({ ...realOs.userInfo(...args), homedir: ${JSON.stringify(fakeHome)} });
export default { ...realOs, userInfo };`
  )}`
  const directWorkspacePreload = `import assert from 'node:assert/strict'
    import { registerHooks } from 'node:module'
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'node:os' && !context.parentURL?.startsWith('data:')) {
          return { url: ${JSON.stringify(fakeOsModule)}, shortCircuit: true }
        }
        assert.ok(
          specifier !== 'node:worker_threads' && specifier !== 'worker_threads',
          'dev workspace CLI must run in-process without worker_threads: ' + specifier
        )
        const resolved = nextResolve(specifier, context)
        assert.ok(
          !resolved.url.includes('workspace-worker'),
          'dev workspace CLI must not load workspace-worker: ' + resolved.url
        )
        return resolved
      },
    })`
  const directWorkspaceList = spawnSync(
    process.execPath,
    [
      '--import',
      `data:text/javascript,${encodeURIComponent(directWorkspacePreload)}`,
      './src/launcher.mjs',
      'workspace',
      'list',
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        DEV_NO_DIST: undefined,
        DEV_DATA_HOME: join(sandbox, 'workspace-cli'),
      },
      timeout: 30_000,
    }
  )
  assert.equal(directWorkspaceList.status, 0, directWorkspaceList.stderr)

  console.log(
    'launcher startup: specific module imports, deferred HTML libraries and HTTP client, and compile cache modes passed'
  )
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}
