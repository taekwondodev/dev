import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as Schema from 'effect/Schema'
import { CLEANUP_STAMP_FILE } from '../src/launcher/cleanup-launch.ts'
import { buildDistBundle, distEntryPath } from '../src/core/dist-bundle.ts'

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
  for (const mode of ['enabled', 'disabled', 'unavailable'] as const) {
    for (const [args, expectRuntime] of [
      [['--help'], false],
      [['--cwd', '.', '--help'], true],
    ] as const) {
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
            if (
              specifier === './runtime.ts' ||
              specifier.endsWith('/launcher-runtime.mjs')
            ) {
              sawRuntime = true;
              assert.equal(process.env.DEV_CODING_AGENT, 'true', 'launcher sets its identity before loading the runtime');
            }
            return nextResolve(specifier, context);
          },
        });
        process.on('exit', () => {
          assert.equal(sawRuntime, ${expectRuntime}, 'runtime resolution matched expected CLI path');
          assert.equal(getCompileCacheDir() !== undefined, ${mode === 'enabled'});
        });`
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          `data:text/javascript,${encodeURIComponent(preload)}`,
          'src/launcher.ts',
          ...args,
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            HOME: mode === 'unavailable' ? blocked : join(sandbox, mode),
            TMPDIR: mode === 'unavailable' ? blocked : join(sandbox, mode),
            NODE_COMPILE_CACHE: undefined,
            NODE_DISABLE_COMPILE_CACHE: mode === 'disabled' ? '1' : undefined,
          },
          timeout: 30_000,
        }
      )
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /Usage: dev \[options\]/)
    }
  }
  const fastEmptyProfiles = spawnSync(process.execPath, ['src/launcher.ts', '--help'], {
    encoding: 'utf8',
    env: { ...process.env, DEV_PROFILES: '' },
    timeout: 30_000,
  })
  const runtimeEmptyProfiles = spawnSync(
    process.execPath,
    ['src/launcher.ts', '--cwd', '.', '--help'],
    {
      encoding: 'utf8',
      env: { ...process.env, DEV_PROFILES: '' },
      timeout: 30_000,
    }
  )
  assert.equal(fastEmptyProfiles.status, 0, fastEmptyProfiles.stderr)
  assert.equal(runtimeEmptyProfiles.status, 0, runtimeEmptyProfiles.stderr)
  assert.equal(fastEmptyProfiles.stdout, runtimeEmptyProfiles.stdout)
  assert.ok(
    readdirSync(join(sandbox, 'enabled', 'Library', 'Caches', 'dev', 'node-compile-cache'), {
      recursive: true,
    }).length > 1
  )
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const isolatedRoot = join(sandbox, 'dist-fixture')
  mkdirSync(join(isolatedRoot, '.dev'), { recursive: true })
  symlinkSync(join(repoRoot, 'src'), join(isolatedRoot, 'src'))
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
  const ownerBoot = spawnSync(process.execPath, [join(distDir, 'web-browser-owner.mjs')], {
    encoding: 'utf8',
    timeout: 15_000,
  })
  assert.notEqual(ownerBoot.status, 0, 'bundled web-browser-owner.mjs runs its main entrypoint')
  assert.match(
    ownerBoot.stderr,
    /must be forked with an IPC channel/,
    'bundled web-browser-owner.mjs executes serveBrowserOwner instead of exiting silently'
  )

  const cliFixture = join(sandbox, 'cli-fallback')
  mkdirSync(join(cliFixture, 'src', 'launcher'), { recursive: true })
  mkdirSync(join(cliFixture, 'src', 'core'), { recursive: true })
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
  for (const [webModule, forbidden] of [
    [
      './src/web/reader.ts',
      ['browser-owner', 'browser.ts', 'profile.ts', 'node:sqlite', '@effect/platform-node'],
    ],
    [
      './src/web/browser-client.ts',
      ['browser-owner', 'browser.ts', 'profile.ts', 'node:sqlite', '@effect/platform-node'],
    ],
    ['./src/web/profile-worker.ts', ['effect', '@effect/platform-node']],
    ['./src/web/extract-worker.ts', ['effect', '@effect/platform-node']],
    [
      './src/web/browser-owner.ts',
      [
        '@effect/platform-node/NodeServices',
        'effect/process/ChildProcessSpawner',
        'web/browser-client.ts',
        'web/network.ts',
        'web/browser-admin.ts',
      ],
    ],
    [
      './src/web/browser-admin.ts',
      ['web/browser.ts', 'web/browser-owner.ts', 'web/network.ts', 'node:http', 'node:https'],
    ],
    [
      './src/launcher/cleanup-runtime.ts',
      [
        '@effect/platform-node/NodeServices',
        'effect/process/ChildProcessSpawner',
        'work/store.ts',
        'work/controller.ts',
        'work/runtime.ts',
        'work/tool-schema.ts',
        'workspace/authority.ts',
        'launcher/preferences.ts',
        'launcher/profiles.ts',
        'web/browser-owner.ts',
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
        'workspace/lifecycle.ts',
        'effect/DateTime',
        'effect/Duration',
        'web/browser-admin.ts',
        'web/browser-owner.ts',
      ],
    ],
    [
      './src/workspace/worker.ts',
      [
        'workspace/release.ts',
        'workspace/evidence.ts',
        'workspace/evidence-records.ts',
        'workspace/branch.ts',
      ],
    ],
    [
      './src/launcher/session-modules.ts',
      [
        'workspace/command.ts',
        'workspace/tool-execute.ts',
        'work/runtime.ts',
        'work/controller.ts',
        'work/lifecycle.ts',
        'work/model-text.ts',
        'compaction/engine.ts',
        'NodeChildProcessSpawner',
        'src/orb/',
      ],
    ],
    [
      './src/orb/index.ts',
      ['orb/quit-view.ts', 'orb/children.ts', 'node:http', 'node:https', 'node:readline'],
    ],
    [
      './src/orb/session.ts',
      ['orb/quit-view.ts', 'orb/children.ts', 'node:http', 'node:https', 'node:readline'],
    ],
    [
      './src/orb/child.ts',
      [
        'orb/transfer.ts',
        'orb/session.ts',
        'orb/cloud.ts',
        'orb/quit-view.ts',
        'orb/start-view.ts',
        'workspace/domain.ts',
        'node:http',
        'node:https',
        'node:readline',
      ],
    ],
    [
      './src/orb/command.ts',
      [
        'node:http',
        'node:https',
        'orb/session.ts',
        'orb/start-view.ts',
        'orb/quit-view.ts',
        'orb/children.ts',
        'orb/tools.ts',
      ],
    ],
  ] as const) {
    const webIsolation = spawnSync(
      process.execPath,
      [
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
      ],
      { encoding: 'utf8', timeout: 30_000 }
    )
    assert.equal(webIsolation.status, 0, webIsolation.stderr)
  }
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
  for (const entry of ['src/launcher/cleanup-runtime.ts', 'src/web/browser-owner.ts']) {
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
  console.log(
    'launcher startup: specific module imports, deferred HTML libraries and HTTP client, also in orb mode, and compile cache modes passed'
  )
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}
