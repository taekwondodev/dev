import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  rmSync,
  realpathSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WorkspaceAuthority } from '../src/workspace/authority.ts'
import { RETAINED_CONVERSATIONS } from '../src/launcher/conversation-retention.ts'
import { waitUntil } from './wait.ts'
import * as Effect from 'effect/Effect'
import {
  acquireCleanupRuntime,
  acquireMaintenance,
  acquireRuntime,
} from '../src/workspace/runtime-coordination.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'dev-cleanup-process-')))
let maintenance: ReturnType<typeof spawn> | undefined
let stoppedPid: number | undefined
let gracefulPid: number | undefined
try {
  const home = join(root, 'home')
  const installation = join(root, 'installation')
  const namespace = join(root, 'authority')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  mkdirSync(installation)
  const authority = new WorkspaceAuthority(namespace)
  authority.initialize()
  authority.close()
  for (let index = 0; index <= RETAINED_CONVERSATIONS; index++) {
    const name = String(index).padStart(3, '0')
    writeFileSync(
      join(home, 'sessions', `${name}.jsonl`),
      `${JSON.stringify({ type: 'session', id: name, timestamp: '2026-01-01T00:00:00Z', cwd: root })}\n`
    )
  }
  const oldest = join(home, 'sessions', '000.jsonl')
  const coordination = { installationPath: installation, namespacePath: namespace }
  const args = [
    fileURLToPath(new URL('../src/launcher/cleanup-runtime.ts', import.meta.url)),
    JSON.stringify({ dataHome: home, trigger: 'startup', coordination }),
  ]
  const run = () => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 10000 })
  for (const hold of [
    acquireMaintenance(coordination),
    acquireCleanupRuntime(home, coordination),
  ]) {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* hold
        const skipped = run()
        assert.equal(skipped.status, 1, skipped.stderr)
        assert.ok(existsSync(oldest))
      }).pipe(Effect.scoped)
    )
  }
  const retried = run()
  assert.equal(retried.signal, null, retried.stderr)
  assert.equal(retried.status, 0, retried.stderr)
  assert.equal(existsSync(oldest), false)
  const coordinationRoot = join(installation, '.dev', 'coordination')
  const locks = join(coordinationRoot, 'conversations')
  const interrupted = join(
    coordinationRoot,
    'conversations.00000000-0000-4000-8000-000000000000.retired'
  )
  const unrecognized = join(coordinationRoot, 'conversations.kept')
  const claim = (name: string) =>
    acquireRuntime(home, coordination).pipe(
      Effect.tap(lease =>
        lease.protect({ path: join(home, 'sessions', `${name}.jsonl`), sessionId: name })
      )
    )
  await Effect.runPromise(Effect.scoped(claim('released')))
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* claim('held')
      const present = readdirSync(locks).toSorted()
      mkdirSync(interrupted)
      writeFileSync(join(interrupted, 'left.sqlite'), '')
      mkdirSync(unrecognized)
      const heldRun = run()
      assert.equal(heldRun.status, 0, heldRun.stderr)
      assert.equal(existsSync(interrupted), false, 'an interrupted purge is finished')
      assert.deepEqual(
        readdirSync(locks).toSorted(),
        present,
        'a running runtime keeps every conversation lock, released ones included'
      )
      const refused = yield* Effect.flip(Effect.scoped(claim('held')))
      assert.match(refused.message, /already open in another dev session/)
    }).pipe(Effect.scoped)
  )
  assert.equal(run().status, 0)
  assert.deepEqual(
    readdirSync(coordinationRoot).toSorted(),
    ['conversations.kept', 'installation.lock'],
    'released conversation locks are purged'
  )
  await Effect.runPromise(Effect.scoped(claim('held')))
  const waiting = join(root, 'runtime-waiting')
  const spawnedMaintenance = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import { existsSync } from 'node:fs';
      import { setTimeout } from 'node:timers/promises';
      import { Effect } from ${JSON.stringify(import.meta.resolve('effect'))};
      import { acquireMaintenance } from ${JSON.stringify(new URL('../src/workspace/runtime-coordination.ts', import.meta.url).href)};
      await Effect.runPromise(
        Effect.scoped(
          Effect.andThen(
            acquireMaintenance(${JSON.stringify(coordination)}),
            Effect.promise(async () => {
              process.stdout.write('held');
              while (!existsSync(${JSON.stringify(waiting)})) await setTimeout(5);
              await setTimeout(40);
            })
          )
        )
      );
    `,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  )
  maintenance = spawnedMaintenance
  await once(spawnedMaintenance.stdout, 'data')
  writeFileSync(waiting, '')
  await Effect.runPromise(Effect.scoped(acquireRuntime(home, coordination)))
  await once(spawnedMaintenance, 'exit')
  maintenance = undefined
  const marker = join(root, 'cleaner-pid.json')
  const parent = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import childProcess from 'node:child_process';
      import { existsSync, utimesSync, writeFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { join } from 'node:path';
      import { CLEANUP_STAMP_FILE, requestCleanup } from ${JSON.stringify(new URL('../src/launcher/cleanup-launch.ts', import.meta.url).href)};
      let spawns = 0;
      childProcess.spawn = new Proxy(childProcess.spawn, {
        apply(target, receiver, args) {
          spawns += 1;
          const child = Reflect.apply(target, receiver, args);
          writeFileSync(${JSON.stringify(marker)}, JSON.stringify(child.pid));
          child.kill('SIGSTOP');
          return child;
        },
      });
      syncBuiltinESMExports();
      const stampPath = join(${JSON.stringify(home)}, CLEANUP_STAMP_FILE);
      if (!existsSync(stampPath)) throw new Error('expected prior cleanup run to write stamp');
      requestCleanup(${JSON.stringify(home)}, 'startup', ${JSON.stringify(coordination)});
      if (spawns !== 0) throw new Error('expected recent startup cleanup to be debounced');
      const stale = new Date(Date.now() - 25 * 60 * 60 * 1000);
      utimesSync(stampPath, stale, stale);
      requestCleanup(${JSON.stringify(home)}, 'startup', ${JSON.stringify(coordination)});
      if (spawns !== 1) throw new Error('expected stale-stamp startup cleanup to spawn');
    `,
    ],
    { encoding: 'utf8', timeout: 10000 }
  )
  assert.equal(parent.status, 0, parent.stderr)
  const pid = JSON.parse(readFileSync(marker, 'utf8')) as number
  stoppedPid = pid
  process.kill(pid, 0)
  process.kill(pid, 'SIGCONT')
  await waitUntil(
    'the cleanup process to exit after resuming',
    () => {
      try {
        process.kill(pid, 0)
        return false
      } catch (error) {
        assert.match(String(error), /ESRCH/)
        return true
      }
    },
    exited => exited,
    { attempts: 800, intervalMs: 25 }
  )
  stoppedPid = undefined
  const gracefulMarker = join(root, 'graceful-pid.json')
  const gracefulParent = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import childProcess from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { requestCleanup } from ${JSON.stringify(new URL('../src/launcher/cleanup-launch.ts', import.meta.url).href)};
      let spawns = 0;
      childProcess.spawn = new Proxy(childProcess.spawn, {
        apply(target, receiver, args) {
          spawns += 1;
          const child = Reflect.apply(target, receiver, args);
          writeFileSync(${JSON.stringify(gracefulMarker)}, JSON.stringify(child.pid));
          return child;
        },
      });
      syncBuiltinESMExports();
      requestCleanup(${JSON.stringify(home)}, 'graceful-exit', ${JSON.stringify(coordination)});
      if (spawns !== 1) throw new Error('expected graceful-exit cleanup to bypass startup debounce');
    `,
    ],
    { encoding: 'utf8', timeout: 10000 }
  )
  assert.equal(gracefulParent.status, 0, gracefulParent.stderr)
  gracefulPid = JSON.parse(readFileSync(gracefulMarker, 'utf8')) as number
  await waitUntil(
    'the graceful-exit cleanup process to exit',
    () => {
      try {
        process.kill(gracefulPid!, 0)
        return false
      } catch (error) {
        assert.match(String(error), /ESRCH/)
        return true
      }
    },
    exited => exited,
    { attempts: 800, intervalMs: 25 }
  )
  gracefulPid = undefined
  console.log(
    'cleanup process: maintenance/singleton contention, retry, conversation lock purge only without runtimes, a runtime outwaiting a momentary exclusive hold and natural parent exit with cleanup stopped passed'
  )
} finally {
  if (maintenance !== undefined && maintenance.exitCode === null) {
    try {
      maintenance.kill('SIGKILL')
    } catch {}
  }
  for (const pid of [stoppedPid, gracefulPid]) {
    if (pid === undefined) continue
    for (const signal of ['SIGCONT', 'SIGKILL'] as const) {
      try {
        process.kill(pid, signal)
      } catch {}
    }
  }
  rmSync(root, { recursive: true, force: true })
}
