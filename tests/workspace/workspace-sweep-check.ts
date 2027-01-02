import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { dirname, join, sep } from 'node:path'
import * as Effect from 'effect/Effect'
import {
  WorkspaceError,
  type SweepReceipt,
  type WorkspaceExecution,
  type WorkspaceId,
} from '../../src/workspace/domain.ts'
import { native, type DevNative } from '../../src/core/native.ts'
import { WorkspaceAuthority, inDb } from '../../src/workspace/authority.ts'
import { sweepExitCode } from '../../src/workspace/command.ts'
import { acquirePathGates, releaseGates } from '../../src/workspace/runtime-coordination.ts'
import {
  getReservation,
  getWorkspace,
  putOperation,
  startedRelease,
} from '../../src/workspace/records.ts'
import { checkTask, sweepDeadline, sweepRepositoryAtClose } from '../../src/workspace/release.ts'
import { assessWorkspaceAsync } from '../../src/workspace/release/assessment.ts'
import { hash, newId } from '../../src/workspace/platform.ts'
import { makeNativeWrites } from '../../src/workspace/native-write.ts'
import { canonicalPathSlot, classifyWriteDestination } from '../../src/workspace/paths.ts'
import { observeFamily, processTable } from '../../src/core/process-family.ts'
import { verdictName } from './workspace-completion-fixtures.ts'
import { makeClaims } from './workspace-check-support.ts'
import {
  git,
  openSweepFixture,
  ready,
  rowOf,
  sweepSandbox,
  sweepWith,
  taskOf,
  withGitShim,
} from './workspace-sweep-fixture.ts'
import { openLifecycle, type TestLifecycle } from './workspace-test-lifecycle.ts'

const sandbox = sweepSandbox('workspace-sweep-check')

const { claim, passed } = makeClaims()
let lifecycle: TestLifecycle | undefined

try {
  const {
    root,
    repo,
    lifecycle: lc,
    conversation,
    userCheckout,
    reserve,
    deliverBranch,
    sweepAtQuit,
  } = await openSweepFixture(sandbox)
  lifecycle = lc
  const reservedTasks = async (): Promise<readonly (WorkspaceId | undefined)[]> =>
    (await lc.inspect({ cwd: repo })).map(view => view.taskId)

  await claim(
    'quiescent and failed-launch child workspaces are swept while their lead stays open',
    async () => {
      const owner = await reserve(userCheckout('quiescent-children'))
      const sweeper = await openLifecycle({ root })
      const allocate = async () => {
        const execution: WorkspaceExecution = {
          sessionId: 'quiescent-children',
          taskKey: newId(),
          attemptId: newId(),
          generation: '1',
        }
        const grant = ready(await owner.owner.authorize({ kind: 'delegated-write', execution }))
        return { grant, execution }
      }
      try {
        const children = [await allocate(), await allocate()]
        for (const { grant, execution } of children) {
          await owner.owner.reportExecution(grant, {
            kind: 'launch-intent',
            execution,
          })
          const child = spawn('/bin/sh', ['-c', 'read line'], {
            cwd: grant.checkout,
            detached: true,
            stdio: ['pipe', 'ignore', 'ignore'],
          })
          const exited = once(child, 'exit')
          let identity:
            | (typeof processTable extends Effect.Effect<infer A, unknown, unknown>
                ? A
                : never)[number]
            | undefined
          try {
            await once(child, 'spawn')
            identity = (await Effect.runPromise(processTable)).find(
              entry => entry.pid === child.pid
            )
            assert.ok(identity !== undefined)
            await owner.owner.reportExecution(grant, {
              kind: 'spawned',
              process: identity,
            })
            await owner.owner.reportExecution(grant, { kind: 'started', tracking: 'process' })
          } finally {
            child.stdin.end('finish\n')
            let killTimer: ReturnType<typeof setTimeout> | undefined
            try {
              await Promise.race([
                exited,
                new Promise<void>(resolve => {
                  killTimer = setTimeout(() => {
                    if (
                      child.exitCode === null &&
                      child.signalCode === null &&
                      child.pid !== undefined
                    ) {
                      try {
                        process.kill(-child.pid, 'SIGKILL')
                      } catch {}
                    }
                    resolve()
                  }, 2000)
                }),
              ])
            } finally {
              if (killTimer !== undefined) clearTimeout(killTimer)
            }
            if (child.exitCode === null && child.signalCode === null) await exited
          }
          assert.ok(identity !== undefined)
          const family = await Effect.runPromise(
            observeFamily(
              {
                pid: child.pid,
                root: identity,
                known: [identity],
                reported: undefined,
              },
              {
                rootExited: true,
                report: processes =>
                  owner.owner.effect.reportExecution(grant, {
                    kind: 'observed',
                    processes,
                  }),
              }
            )
          )
          assert.deepEqual(family.known, [])
          await owner.owner.reportExecution(grant, {
            kind: 'quiescent',
            reason: 'The child process family was observed gone',
          })
          await assert.rejects(
            owner.owner.reportExecution(grant, {
              kind: 'quiescent',
              reason: 'A duplicate report must still be refused',
            }),
            (cause: unknown) =>
              cause instanceof WorkspaceError && cause.outcome === 'review-required'
          )
        }
        const views = await sweeper.inspect({ taskId: owner.taskId })
        for (const { grant } of children) {
          const view = views.find(item => item.workspaceId === grant.workspaceId)
          assert.equal(view?.uses.find(use => use.id === grant.useId)?.stage, 'quiescent')
          assert.ok(existsSync(grant.checkout), 'settlement does not remove the worktree')
          assert.ok(view?.taskId === owner.taskId, 'settlement preserves the reservation')
        }
        const receipt = await sweepWith(sweeper, owner.write.workspaceId)
        for (const { grant } of children) {
          const row = rowOf(receipt, grant.workspaceId)
          assert.deepEqual([row.outcome, verdictName(row.verdict)], ['removed', 'nothing-left'])
          assert.equal(existsSync(grant.checkout), false)
          assert.ok(!git(['worktree', 'list', '--porcelain'], repo).includes(grant.checkout))
          assert.equal(
            existsSync(dirname(grant.checkout)),
            false,
            'the emptied repository directory is gone'
          )
        }
        assert.equal(sweepExitCode(receipt), 0)
        assert.equal(rowOf(receipt, owner.write.workspaceId).outcome, 'retained')
        assert.equal(
          ready(await owner.owner.authorize({ kind: 'write' })).workspaceId,
          owner.write.workspaceId
        )
        const failed = await allocate()
        await owner.owner.reportExecution(failed.grant, {
          kind: 'launch-failed',
          reason: 'The child was not spawned',
        })
        const failedReceipt = await sweepWith(sweeper, owner.write.workspaceId)
        const failedRow = rowOf(failedReceipt, failed.grant.workspaceId)
        assert.deepEqual(
          [failedRow.outcome, verdictName(failedRow.verdict)],
          ['removed', 'nothing-left']
        )
        assert.equal(sweepExitCode(failedReceipt), 0)
        assert.equal(existsSync(failed.grant.checkout), false)
        assert.ok(!git(['worktree', 'list', '--porcelain'], repo).includes(failed.grant.checkout))
      } finally {
        await owner.owner.close()
        await sweeper.close()
      }
    }
  )

  await claim(
    'a gate close failing after settlement keeps the settlement, warns its reporter and retries at the next admission',
    async () => {
      const arm = join(sandbox, 'gate-close-fault')
      const gatesDir = join(root, 'gates')
      const addon = native() as {
        flockAcquire: DevNative['flockAcquire']
        flockRelease: DevNative['flockRelease']
      }
      const origAcquire = addon.flockAcquire
      const origRelease = addon.flockRelease
      const trackedFds = new Map<number, string>()
      addon.flockAcquire = (path, shared, waitMs, create) => {
        const result = origAcquire(path, shared, waitMs, create)
        if (result.ok) trackedFds.set(result.fd, path)
        return result
      }
      addon.flockRelease = fd => {
        const path = trackedFds.get(fd)
        if (path?.startsWith(`${gatesDir}${sep}`) === true && existsSync(arm)) {
          rmSync(arm)
          throw new Error('injected gate close failure')
        }
        trackedFds.delete(fd)
        origRelease(fd)
      }
      const faulty = await openLifecycle({ root })
      const owner = await faulty.attach({
        conversation: conversation(),
        cwd: userCheckout('deferred-gate-release'),
      })
      const sweeper = await openLifecycle({ root })
      try {
        const anchor = ready(await owner.authorize({ kind: 'write' }))
        const child = ready(
          await owner.authorize({
            kind: 'delegated-write',
            execution: {
              sessionId: 'deferred-gate-release',
              taskKey: newId(),
              attemptId: newId(),
              generation: '1',
            },
          })
        )
        writeFileSync(arm, '')
        const report = await owner.reportExecution(child, {
          kind: 'launch-failed',
          reason: 'The child was not spawned',
        })
        assert.equal(existsSync(arm), false, 'the injected close failure fired')
        assert.match(
          report.warning ?? '',
          /could not close a checkout lock.*injected gate close failure/
        )
        const views = await sweeper.inspect({ taskId: taskOf(child) })
        const use = views
          .find(view => view.workspaceId === child.workspaceId)
          ?.uses.find(item => item.id === child.useId)
        assert.equal(use?.stage, 'quiescent', 'the settlement is durable despite the warning')

        const held = await sweepWith(sweeper, anchor.workspaceId)
        assert.match(rowOf(held, child.workspaceId).reason, /still use this checkout or repository/)
        assert.ok(existsSync(child.checkout), 'a held gate still protects the worktree')

        assert.equal(
          ready(await owner.authorize({ kind: 'write' })).workspaceId,
          anchor.workspaceId
        )
        const swept = await sweepWith(sweeper, anchor.workspaceId)
        const row = rowOf(swept, child.workspaceId)
        assert.deepEqual([row.outcome, verdictName(row.verdict)], ['removed', 'nothing-left'])
        assert.equal(existsSync(child.checkout), false)
        await assert.rejects(
          owner.reportExecution(child, {
            kind: 'launch-failed',
            reason: 'duplicate',
          }),
          (cause: unknown) => cause instanceof WorkspaceError && cause.outcome === 'review-required'
        )
      } finally {
        addon.flockAcquire = origAcquire
        addon.flockRelease = origRelease
        await owner.close()
        await faulty.close()
        await sweeper.close()
      }
    }
  )

  await claim(
    'a sweep at quit removes a delivered worktree with its ignored residue, releases the clean pre-existing reservation, and retains a child whose attempt use is live, a branch worktree with unmerged commits, a branch started from a later target commit with uncommitted edits and a dirty pre-existing checkout, each with its reason',
    async () => {
      const finishedOwner = await reserve(repo)
      let finished: ReturnType<typeof ready>
      const external = join(sandbox, 'external-config.txt')
      try {
        finished = ready(await finishedOwner.owner.authorize({ kind: 'delegated-write' }))
        const writes = makeNativeWrites({
          runPromise: Effect.runPromise,
          onError: message => {
            throw new Error(message)
          },
        })
        const scope = { checkout: finished.checkout, authorityRoot: root }
        await Effect.runPromise(
          writes.admit({
            toolCallId: 'external-config',
            scope,
            destination: classifyWriteDestination(scope, finished.cwd, external),
            lifecycle: { kind: 'local', validate: Effect.void },
          })
        )
        await writes.writeOperations.writeFile(external, 'two')
        await Effect.runPromise(writes.settle)
      } finally {
        await finishedOwner.owner.close()
      }
      writeFileSync(join(finished.checkout, 'tracked.txt'), 'dirty intermediate edit\n')

      const liveCheckout = userCheckout('live')
      const liveOwner = await reserve(liveCheckout)
      try {
        const liveChild = ready(
          await liveOwner.owner.authorize({
            kind: 'delegated-write',
            execution: {
              sessionId: 'sweep-live',
              taskKey: 'live-child',
              attemptId: newId(),
              generation: '1',
            },
          })
        )

        const unmergedCheckout = userCheckout('unmerged')
        const unmergedOwner = await reserve(unmergedCheckout)
        let unmerged: ReturnType<typeof ready>
        try {
          unmerged = ready(await unmergedOwner.owner.authorize({ kind: 'delegated-write' }))
        } finally {
          await unmergedOwner.owner.close()
        }
        git(['switch', '--quiet', '-c', 'unmerged-work'], unmerged.checkout)
        writeFileSync(join(unmerged.checkout, 'feature.txt'), 'feature\n')
        git(['add', 'feature.txt'], unmerged.checkout)
        git(['commit', '--quiet', '-m', 'unmerged'], unmerged.checkout)

        const advancedCheckout = userCheckout('advanced')
        const advancedOwner = await reserve(advancedCheckout)
        let advanced: ReturnType<typeof ready>
        try {
          advanced = ready(await advancedOwner.owner.authorize({ kind: 'delegated-write' }))
        } finally {
          await advancedOwner.owner.close()
        }
        writeFileSync(join(advanced.checkout, 'tracked.txt'), 'uncommitted child edit\n')

        const dirtyCheckout = userCheckout('dirty')
        const dirtyOwner = await reserve(dirtyCheckout)
        await dirtyOwner.owner.close()
        writeFileSync(join(dirtyCheckout, 'tracked.txt'), 'uncommitted user edit\n')
        deliverBranch(finished.checkout)
        git(['checkout', '--quiet', '--', 'tracked.txt'], finished.checkout)
        git(['switch', '--quiet', '-c', 'started-from-target', 'main'], advanced.checkout)
        writeFileSync(join(advanced.checkout, 'native.c'), 'uncommitted new source\n')
        mkdirSync(join(finished.checkout, 'build'))
        writeFileSync(join(finished.checkout, 'build', 'cache.bin'), 'ignored dependency\n')

        const receipt = await sweepAtQuit(finishedOwner.write.workspaceId)
        assert.equal(receipt.moment, 'quit')
        const removed = rowOf(receipt, finished.workspaceId)
        assert.deepEqual(
          [removed.outcome, verdictName(removed.verdict)],
          ['removed', 'branch-in-target']
        )
        assert.ok(removed.operationId !== undefined)
        assert.equal(existsSync(finished.checkout), false, 'the worktree and its residue are gone')
        assert.equal(
          readFileSync(external, 'utf8'),
          'two',
          'external native writes never become cleanup-owned'
        )

        const main = rowOf(receipt, finishedOwner.write.workspaceId)
        assert.deepEqual([main.outcome, verdictName(main.verdict)], ['released', 'clean-checkout'])
        assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'tracked\n')

        const live = rowOf(receipt, liveChild.workspaceId)
        assert.deepEqual(
          [live.outcome, verdictName(live.verdict)],
          ['retained', 'retained:use-live']
        )
        assert.ok(existsSync(liveChild.checkout))
        assert.deepEqual(
          [
            rowOf(receipt, liveOwner.write.workspaceId).outcome,
            verdictName(rowOf(receipt, liveOwner.write.workspaceId).verdict),
          ],
          ['retained', 'retained:use-live']
        )

        const kept = rowOf(receipt, unmerged.workspaceId)
        assert.deepEqual(
          [kept.outcome, verdictName(kept.verdict)],
          ['retained', 'retained:not-integrated']
        )
        assert.ok(existsSync(join(unmerged.checkout, 'feature.txt')))

        const edited = rowOf(receipt, advanced.workspaceId)
        assert.deepEqual(
          [edited.outcome, verdictName(edited.verdict)],
          ['retained', 'retained:not-integrated'],
          edited.reason
        )
        assert.equal(
          readFileSync(join(advanced.checkout, 'tracked.txt'), 'utf8'),
          'uncommitted child edit\n'
        )
        assert.ok(existsSync(join(advanced.checkout, 'native.c')))
        assert.deepEqual(
          [rowOf(receipt, unmergedOwner.write.workspaceId).outcome],
          ['released'],
          'the clean checkout it came from is released'
        )

        const dirty = rowOf(receipt, dirtyOwner.write.workspaceId)
        assert.deepEqual(
          [dirty.outcome, verdictName(dirty.verdict)],
          ['retained', 'retained:checkout-modified']
        )
        assert.equal(
          readFileSync(join(dirtyCheckout, 'tracked.txt'), 'utf8'),
          'uncommitted user edit\n'
        )
        assert.ok(
          (await reservedTasks()).includes(dirtyOwner.taskId),
          'the dirty checkout stays reserved'
        )

        assert.equal(
          sweepExitCode(receipt),
          0,
          'every attempted workspace reached a terminal outcome'
        )
        const receipts = await lc.inspect({
          taskId: finishedOwner.taskId,
        })
        const receiptView = receipts.find(view => view.workspaceId === finished.workspaceId)
        assert.equal(receiptView?.outcome, 'removed')
        assert.ok(receiptView?.reason.startsWith('By cleanup at quit'), receiptView?.reason)
      } finally {
        await liveOwner.owner.close()
      }
    }
  )

  await claim(
    'quit sweeps the repositories of the checkouts the conversation delegated into, including one whose delegation was refused: a delivered foreign worktree is removed and an undelivered one is retained with its reason, while the anchor repository alone never lists them',
    async () => {
      const foreignRepo = join(sandbox, 'foreign-repo')
      mkdirSync(foreignRepo)
      git(['init', '--quiet', '-b', 'main'], foreignRepo)
      git(['config', 'user.name', 'Sweep Check'], foreignRepo)
      git(['config', 'user.email', 'sweep-check@example.invalid'], foreignRepo)
      writeFileSync(join(foreignRepo, 'tracked.txt'), 'foreign\n')
      git(['add', '.'], foreignRepo)
      git(['commit', '--quiet', '-m', 'foreign fixture'], foreignRepo)
      const owner = await reserve(userCheckout('foreign-delegator'))
      let delivered: ReturnType<typeof ready>
      let undelivered: ReturnType<typeof ready>
      let delegatedCwds: readonly string[]
      try {
        delivered = ready(
          await owner.owner.authorize({
            kind: 'delegated-write',
            cwd: foreignRepo,
          })
        )
        undelivered = ready(
          await owner.owner.authorize({
            kind: 'delegated-write',
            cwd: foreignRepo,
          })
        )
        assert.notEqual(delivered.repositoryId, owner.write.repositoryId)
        assert.equal(undelivered.taskId, delivered.taskId)
        const unborn = join(sandbox, 'unborn-repo')
        mkdirSync(unborn)
        git(['init', '--quiet', '-b', 'main'], unborn)
        await assert.rejects(owner.owner.authorize({ kind: 'delegated-write', cwd: unborn }), {
          message: `Checkout ${unborn} has no commits yet, so no worktree can start from it. Make a first commit there, then retry.`,
        })
        ;({ delegatedCwds } = owner.owner.effect)
        assert.deepEqual(
          delegatedCwds,
          [foreignRepo, unborn],
          'every delegation directory is retained for quit, refused ones included'
        )
      } finally {
        await owner.owner.close()
      }
      const foreignTask = taskOf(delivered)
      const branch = `foreign-delivery-${newId()}`
      git(['switch', '--quiet', '-c', branch], delivered.checkout)
      writeFileSync(join(delivered.checkout, 'delivered.txt'), 'delivered\n')
      git(['add', 'delivered.txt'], delivered.checkout)
      git(['commit', '--quiet', '-m', 'delivered'], delivered.checkout)
      git(['merge', '--quiet', '--ff-only', branch], foreignRepo)
      git(['switch', '--quiet', '-c', 'foreign-unmerged'], undelivered.checkout)
      writeFileSync(join(undelivered.checkout, 'pending.txt'), 'pending\n')
      git(['add', 'pending.txt'], undelivered.checkout)
      git(['commit', '--quiet', '-m', 'pending'], undelivered.checkout)

      const anchorOnly = await sweepAtQuit(owner.write.workspaceId)
      assert.ok(
        !anchorOnly.rows.some(row => row.kind === 'workspace' && row.taskId === foreignTask),
        JSON.stringify(anchorOnly.rows)
      )
      assert.ok(existsSync(delivered.checkout))

      const receipt = await sweepWith(lc, owner.write.workspaceId, [
        ...delegatedCwds,
        join(sandbox, 'never-a-checkout'),
      ])
      assert.deepEqual(
        receipt.rows.filter(row => row.kind === 'sweep-failure' || row.kind === 'task-failure'),
        [],
        'a refused or unresolvable delegation directory does not fail the sweep'
      )
      const removed = rowOf(receipt, delivered.workspaceId)
      assert.deepEqual(
        [removed.outcome, verdictName(removed.verdict)],
        ['removed', 'branch-in-target']
      )
      assert.equal(existsSync(delivered.checkout), false)
      assert.ok(!git(['worktree', 'list', '--porcelain'], foreignRepo).includes(delivered.checkout))
      const kept = rowOf(receipt, undelivered.workspaceId)
      assert.deepEqual(
        [kept.outcome, verdictName(kept.verdict)],
        ['retained', 'retained:not-integrated']
      )
      assert.ok(existsSync(join(undelivered.checkout, 'pending.txt')))
      assert.equal(readFileSync(join(foreignRepo, 'tracked.txt'), 'utf8'), 'foreign\n')
      assert.equal(
        (await lc.inspect({ cwd: foreignRepo })).find(
          view => view.workspaceId === undelivered.workspaceId
        )?.taskId,
        foreignTask,
        'the foreign task is listed in its own repository'
      )
    }
  )

  await claim(
    'a quit-mode sweep releases a clean foreign native-write reservation and preserves the pre-existing checkout files',
    async () => {
      const written = join(sandbox, 'foreign-written-repo')
      mkdirSync(written)
      git(['init', '--quiet', '-b', 'main'], written)
      git(['config', 'user.name', 'Sweep Check'], written)
      git(['config', 'user.email', 'sweep-check@example.invalid'], written)
      writeFileSync(join(written, 'tracked.txt'), 'written\n')
      git(['add', '.'], written)
      git(['commit', '--quiet', '-m', 'written fixture'], written)
      const owner = await reserve(userCheckout('foreign-writer'))
      let grant: ReturnType<typeof ready>
      let delegatedCwds: readonly string[]
      try {
        grant = ready(await owner.owner.authorize({ kind: 'foreign-write', cwd: written }))
        assert.equal(grant.checkout, written)
        ;({ delegatedCwds } = owner.owner.effect)
        assert.deepEqual(delegatedCwds, [written])
      } finally {
        await owner.owner.close()
      }
      const receipt = await sweepWith(lc, owner.write.workspaceId, delegatedCwds)
      const row = rowOf(receipt, grant.workspaceId)
      assert.deepEqual([row.outcome, verdictName(row.verdict)], ['released', 'clean-checkout'])
      assert.equal(readFileSync(join(written, 'tracked.txt'), 'utf8'), 'written\n')
      assert.equal(
        (await lc.inspect({ cwd: written })).find(view => view.path === written)?.reservationId,
        undefined,
        'the reservation ended'
      )
    }
  )

  await claim(
    'a task whose reservation payload cannot be read at quit yields a task-failure row naming it instead of losing the receipt: the anchor repository still finishes its own tasks, the unreadable worktree is untouched, and the next sweep finishes it',
    async () => {
      const foreignRepo = join(sandbox, 'foreign-repo')
      const owner = await reserve(userCheckout('foreign-task-failure'))
      let child: ReturnType<typeof ready>
      try {
        child = ready(
          await owner.owner.authorize({
            kind: 'delegated-write',
            cwd: foreignRepo,
          })
        )
      } finally {
        await owner.owner.close()
      }
      const foreignAuthority = new WorkspaceAuthority(root)
      let originalPayload: string
      try {
        originalPayload = inDb(foreignAuthority, child.repositoryId, db => {
          const row = db
            .prepare('SELECT payload FROM reservations WHERE workspace_id = ?')
            .get(child.workspaceId) as { readonly payload: string }
          db.prepare('UPDATE reservations SET payload = ? WHERE workspace_id = ?').run(
            '[]',
            child.workspaceId
          )
          return row.payload
        })
      } finally {
        foreignAuthority.close()
      }
      let receipt: SweepReceipt
      try {
        receipt = await sweepWith(lc, owner.write.workspaceId, [foreignRepo])
      } finally {
        const repair = new WorkspaceAuthority(root)
        try {
          inDb(repair, child.repositoryId, db => {
            db.prepare('UPDATE reservations SET payload = ? WHERE workspace_id = ?').run(
              originalPayload,
              child.workspaceId
            )
          })
        } finally {
          repair.close()
        }
      }
      assert.equal(
        rowOf(receipt, owner.write.workspaceId).outcome,
        'released',
        `the anchor repository's receipt survived: ${JSON.stringify(receipt.rows)}`
      )
      const failure = receipt.rows.find(row => row.kind === 'task-failure')
      assert.ok(failure !== undefined, JSON.stringify(receipt.rows))
      assert.equal(failure.taskId, taskOf(child))
      assert.ok(failure.reason.includes('Could not check the task'), failure.reason)
      assert.equal(sweepExitCode(receipt), 1)
      assert.ok(
        !receipt.rows.some(row => row.kind === 'workspace' && row.workspaceId === child.workspaceId)
      )
      assert.ok(existsSync(child.checkout), 'the unassessed worktree is untouched')
      const recovery = await sweepWith(lc, owner.write.workspaceId, [foreignRepo])
      const recovered = rowOf(recovery, child.workspaceId)
      assert.deepEqual(
        [recovered.outcome, verdictName(recovered.verdict)],
        ['removed', 'nothing-left']
      )
      assert.equal(sweepExitCode(recovery), 0)
      assert.equal(existsSync(child.checkout), false)
    }
  )

  await claim(
    'a repository whose sweep state or open operation records cannot be read at quit yields a sweep-failure row naming it instead of losing the receipt: the anchor repository still finishes its own tasks, the unreadable repository is untouched, and recovery cleans it after repair',
    async () => {
      const foreignRepo = join(sandbox, 'foreign-repo')
      const owner = await reserve(userCheckout('foreign-sweep-failure'))
      let child: ReturnType<typeof ready>
      try {
        child = ready(
          await owner.owner.authorize({
            kind: 'delegated-write',
            cwd: foreignRepo,
          })
        )
      } finally {
        await owner.owner.close()
      }
      const foreignAuthority = new WorkspaceAuthority(root)
      const originalTaskId = taskOf(child)
      try {
        inDb(foreignAuthority, child.repositoryId, db => {
          db.prepare('UPDATE reservations SET task_id = ? WHERE workspace_id = ?').run(
            'not-a-uuid',
            child.workspaceId
          )
        })
      } finally {
        foreignAuthority.close()
      }
      let receipt: SweepReceipt
      try {
        receipt = await sweepWith(lc, owner.write.workspaceId, [foreignRepo])
      } finally {
        const repair = new WorkspaceAuthority(root)
        try {
          inDb(repair, child.repositoryId, db => {
            db.prepare('UPDATE reservations SET task_id = ? WHERE workspace_id = ?').run(
              originalTaskId,
              child.workspaceId
            )
          })
        } finally {
          repair.close()
        }
      }
      assert.equal(
        rowOf(receipt, owner.write.workspaceId).outcome,
        'released',
        `the anchor repository's receipt survived: ${JSON.stringify(receipt.rows)}`
      )
      const failure = receipt.rows.find(row => row.kind === 'sweep-failure')
      assert.ok(failure !== undefined, JSON.stringify(receipt.rows))
      assert.ok(failure.reason.includes(join(foreignRepo, '.git')), failure.reason)
      assert.equal(sweepExitCode(receipt), 1)
      assert.ok(existsSync(child.checkout), 'the unassessed foreign worktree is untouched')

      const badOpId = newId()
      const outerAuthority = new WorkspaceAuthority(root)
      let outerReceipt: SweepReceipt
      try {
        inDb(outerAuthority, child.repositoryId, db => {
          db.prepare(
            'INSERT INTO operations(id,repository_id,kind,phase,workspace_id,task_id,revision,created_at,payload) VALUES(?,?,?,?,?,?,?,?,?)'
          ).run(
            badOpId,
            child.repositoryId,
            'allocation',
            'started',
            newId(),
            newId(),
            0,
            Date.now(),
            '[]'
          )
        })
        try {
          outerReceipt = await sweepRepositoryAtClose(outerAuthority, {
            repositoryId: child.repositoryId,
            moment: 'quit',
            deadline: sweepDeadline('quit', Date.now()),
            occupiedPaths: [],
          })
        } finally {
          inDb(outerAuthority, child.repositoryId, db => {
            db.prepare('DELETE FROM operations WHERE id = ?').run(badOpId)
          })
        }
      } finally {
        outerAuthority.close()
      }
      const outerFailure = outerReceipt.rows.find(row => row.kind === 'sweep-failure')
      assert.ok(outerFailure !== undefined, JSON.stringify(outerReceipt.rows))
      assert.ok(
        outerFailure.reason.includes('Automatic cleanup stopped early'),
        outerFailure.reason
      )
      assert.equal(sweepExitCode(outerReceipt), 1)

      const recovery = await sweepWith(lc, owner.write.workspaceId, [foreignRepo])
      assert.equal(existsSync(child.checkout), false)
      assert.equal(sweepExitCode(recovery), 0)
    }
  )

  await claim(
    'a detached worktree at its base with only Git-ignored files is automatically removed at quit',
    async () => {
      const checkout = userCheckout('ignored-detached')
      const owner = await reserve(checkout)
      const contender = await lc.attach({
        conversation: conversation(),
        cwd: checkout,
      })
      let detached: ReturnType<typeof ready>
      try {
        const decision = await contender.authorize({ kind: 'write' })
        assert.equal(decision.kind, 'handoff')
        if (decision.kind !== 'handoff') throw new Error('Contended writer was not isolated')
        detached = decision.handoff.target
        await contender.handoff(decision.handoff, async () => 'confirmed')
        mkdirSync(join(detached.checkout, 'build'))
        writeFileSync(join(detached.checkout, 'build', 'cache.bin'), 'ignored dependency\n')
      } finally {
        await contender.close()
        await owner.owner.close()
      }
      assert.equal(git(['status', '--porcelain'], detached.checkout), '')
      assert.equal(git(['status', '--porcelain', '--ignored'], detached.checkout), '!! build/')
      const view = (await lc.check(taskOf(detached))).find(
        item => item.workspaceId === detached.workspaceId
      )
      assert.equal(view?.completion.role, 'detached')
      assert.equal(view?.inventory?.files, 0, 'ignored files are disposable without scanning')
      const removed = rowOf(await sweepAtQuit(detached.workspaceId), detached.workspaceId)
      assert.deepEqual([removed.outcome, verdictName(removed.verdict)], ['removed', 'nothing-left'])
      assert.equal(existsSync(detached.checkout), false)
      assert.ok(!git(['worktree', 'list', '--porcelain'], repo).includes(detached.checkout))
    }
  )

  await claim(
    'local destination derivation uses local origin/main or main with zero network calls and skips the worktree own branch',
    async () => {
      const localRepo = join(sandbox, 'local-target-repo')
      mkdirSync(localRepo)
      git(['init', '--quiet', '-b', 'main'], localRepo)
      git(['config', 'user.name', 'Sweep Check'], localRepo)
      git(['config', 'user.email', 'sweep-check@example.invalid'], localRepo)
      writeFileSync(join(localRepo, 'tracked.txt'), 'tracked\n')
      git(['add', '.'], localRepo)
      git(['commit', '--quiet', '-m', 'fixture'], localRepo)
      const baseHead = git(['rev-parse', 'HEAD'], localRepo)
      git(['remote', 'add', 'origin', 'http://127.0.0.1:1/never-fetched.git'], localRepo)
      const authority = new WorkspaceAuthority(root)
      try {
        const owner = await lc.attach({
          conversation: conversation(),
          cwd: localRepo,
        })
        let write: ReturnType<typeof ready>
        let child: ReturnType<typeof ready>
        try {
          write = ready(await owner.authorize({ kind: 'write' }))
          child = ready(await owner.authorize({ kind: 'delegated-write' }))
          const targetOf = async () =>
            (await checkTask(authority, taskOf(write))).find(
              item => item.workspaceId === child.workspaceId
            )?.target.source
          assert.equal(await targetOf(), 'not-assessed', 'a worktree in use is not assessed')
        } finally {
          await owner.close()
        }
        const targetOf = async () =>
          (await checkTask(authority, taskOf(write))).find(
            item => item.workspaceId === child.workspaceId
          )?.target.source
        assert.equal(await targetOf(), 'not-needed', 'a clean worktree at its base needs no target')
        writeFileSync(join(child.checkout, 'tracked.txt'), 'undelivered edit\n')
        assert.equal(await targetOf(), 'local-branch')
        git(['update-ref', 'refs/remotes/origin/main', 'HEAD'], localRepo)
        assert.equal(await targetOf(), 'origin-remote')
        git(['update-ref', '-d', 'refs/remotes/origin/main'], localRepo)
        await lc.release(taskOf(write))

        git(['switch', '--quiet', '-c', 'base-branch'], localRepo)
        const branchOwner = await lc.attach({
          conversation: conversation(),
          cwd: localRepo,
        })
        let ownBranch: ReturnType<typeof ready>
        try {
          const isolated = await branchOwner.isolate({ branch: 'main' })
          assert.equal(isolated.kind, 'handoff')
          if (isolated.kind !== 'handoff') throw new Error('expected isolation handoff')
          ownBranch = isolated.handoff.target
          await branchOwner.handoff(isolated.handoff, async () => 'confirmed')
        } finally {
          await branchOwner.close()
        }
        writeFileSync(join(ownBranch.checkout, 'unpushed.txt'), 'local commit on main\n')
        git(['add', 'unpushed.txt'], ownBranch.checkout)
        git(['commit', '--quiet', '-m', 'local commit on main'], ownBranch.checkout)
        const localCommit = git(['rev-parse', 'HEAD'], ownBranch.checkout)

        const [ownAssessment] = await checkTask(authority, taskOf(ownBranch))
        assert.ok(ownAssessment !== undefined)
        assert.equal(
          ownAssessment.target.source,
          'none',
          'the worktree own branch refs/heads/main must be skipped'
        )
        assert.equal(verdictName(ownAssessment.completion), 'retained:integration-unknown')

        const retainedSweep = await sweepRepositoryAtClose(authority, {
          repositoryId: ownBranch.repositoryId,
          moment: 'quit',
          deadline: sweepDeadline('quit', Date.now()),
          occupiedPaths: [],
        })
        const retainedRow = rowOf(retainedSweep, ownBranch.workspaceId)
        assert.deepEqual(
          [retainedRow.outcome, verdictName(retainedRow.verdict)],
          ['retained', 'retained:integration-unknown']
        )
        assert.ok(existsSync(ownBranch.checkout), 'unpushed commits on main are preserved')
        assert.equal(git(['rev-parse', 'HEAD'], ownBranch.checkout), localCommit)

        git(['update-ref', 'refs/remotes/origin/main', baseHead], localRepo)
        const [withOrigin] = await checkTask(authority, taskOf(ownBranch))
        assert.ok(withOrigin !== undefined)
        assert.equal(withOrigin.target.source, 'origin-remote')
        assert.equal(verdictName(withOrigin.completion), 'retained:not-integrated')
        await lc.release(taskOf(ownBranch))
      } finally {
        authority.close()
      }
    }
  )

  await claim(
    'quit sweep retains a finished managed worktree when occupiedPaths is at or inside it and exits 1, then removes it once unoccupied',
    async () => {
      const owner = await reserve(userCheckout('occupied-paths'))
      let managed: ReturnType<typeof ready>
      try {
        managed = ready(await owner.owner.authorize({ kind: 'delegated-write' }))
      } finally {
        await owner.owner.close()
      }
      for (const occupied of [join(managed.checkout, 'nested'), managed.checkout]) {
        const receipt = await sweepWith(lc, owner.write.workspaceId, [], [occupied])
        const row = rowOf(receipt, managed.workspaceId)
        assert.equal(row.outcome, 'retained', row.reason)
        assert.equal(row.verdict.kind, 'finished', row.reason)
        assert.match(row.reason, /still inside this worktree/)
        assert.ok(existsSync(managed.checkout), `worktree stays while ${occupied} is occupied`)
        assert.equal(sweepExitCode(receipt), 1)
      }
      const cleared = await sweepWith(lc, owner.write.workspaceId, [], [])
      assert.equal(rowOf(cleared, managed.workspaceId).outcome, 'removed')
      assert.equal(existsSync(managed.checkout), false)
      assert.equal(sweepExitCode(cleared), 0)
    }
  )

  await claim(
    'local target derivation falls back through origin/HEAD, origin/master, master, and none without network calls',
    async () => {
      const fallbackRepo = join(sandbox, 'fallback-target-repo')
      mkdirSync(fallbackRepo)
      git(['init', '--quiet', '-b', 'custom'], fallbackRepo)
      git(['config', 'user.name', 'Sweep Check'], fallbackRepo)
      git(['config', 'user.email', 'sweep-check@example.invalid'], fallbackRepo)
      writeFileSync(join(fallbackRepo, 'tracked.txt'), 'tracked\n')
      git(['add', '.'], fallbackRepo)
      git(['commit', '--quiet', '-m', 'base'], fallbackRepo)
      const baseHead = git(['rev-parse', 'HEAD'], fallbackRepo)
      git(['remote', 'add', 'origin', 'http://127.0.0.1:1/never-fetched.git'], fallbackRepo)

      const owner = await lc.attach({ conversation: conversation(), cwd: fallbackRepo })
      let child: ReturnType<typeof ready>
      try {
        ready(await owner.authorize({ kind: 'write' }))
        child = ready(await owner.authorize({ kind: 'delegated-write' }))
      } finally {
        await owner.close()
      }
      git(['switch', '--quiet', '-c', 'feature-work'], child.checkout)
      writeFileSync(join(child.checkout, 'feature.txt'), 'feature\n')
      git(['add', 'feature.txt'], child.checkout)
      git(['commit', '--quiet', '-m', 'feature commit'], child.checkout)

      const authority = new WorkspaceAuthority(root)
      const checkChild = async () => {
        const found = (await checkTask(authority, taskOf(child))).find(
          item => item.workspaceId === child.workspaceId
        )
        assert.ok(found !== undefined)
        return found
      }
      try {
        const noneTarget = await checkChild()
        assert.equal(noneTarget.target.source, 'none')
        assert.equal(verdictName(noneTarget.completion), 'retained:integration-unknown')

        git(['update-ref', 'refs/heads/master', baseHead], fallbackRepo)
        const masterTarget = await checkChild()
        assert.equal(masterTarget.target.source, 'local-branch')
        assert.ok(
          masterTarget.target.description.includes('master'),
          masterTarget.target.description
        )

        git(['update-ref', 'refs/remotes/origin/master', baseHead], fallbackRepo)
        const originMasterTarget = await checkChild()
        assert.equal(originMasterTarget.target.source, 'origin-remote')
        assert.ok(
          originMasterTarget.target.description.includes('origin/master'),
          originMasterTarget.target.description
        )

        git(['update-ref', 'refs/remotes/origin/trunk', baseHead], fallbackRepo)
        git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk'], fallbackRepo)
        const originHeadTarget = await checkChild()
        assert.equal(originHeadTarget.target.source, 'origin-remote')
        assert.ok(
          originHeadTarget.target.description.includes('origin/trunk'),
          originHeadTarget.target.description
        )
        await lc.release(taskOf(child))
      } finally {
        authority.close()
      }
    }
  )

  await claim(
    'a shallow repository cannot prove ancestry locally and retains a clean committed branch worktree as integration-unknown',
    async () => {
      const upstream = join(sandbox, 'shallow-upstream')
      mkdirSync(upstream)
      git(['init', '--quiet', '-b', 'main'], upstream)
      git(['config', 'user.name', 'Sweep Check'], upstream)
      git(['config', 'user.email', 'sweep-check@example.invalid'], upstream)
      writeFileSync(join(upstream, 'tracked.txt'), 'one\n')
      git(['add', 'tracked.txt'], upstream)
      git(['commit', '--quiet', '-m', 'one'], upstream)
      writeFileSync(join(upstream, 'tracked.txt'), 'two\n')
      git(['add', 'tracked.txt'], upstream)
      git(['commit', '--quiet', '-m', 'two'], upstream)

      const shallowRepo = join(sandbox, 'shallow-clone')
      git(['clone', '--quiet', '--depth=1', `file://${upstream}`, shallowRepo], sandbox)
      git(['config', 'user.name', 'Sweep Check'], shallowRepo)
      git(['config', 'user.email', 'sweep-check@example.invalid'], shallowRepo)

      const owner = await lc.attach({ conversation: conversation(), cwd: shallowRepo })
      let branchWorktree: ReturnType<typeof ready>
      try {
        const isolated = await owner.isolate({ newBranch: 'shallow-work' })
        assert.equal(isolated.kind, 'handoff')
        if (isolated.kind !== 'handoff') throw new Error('expected isolation handoff')
        branchWorktree = isolated.handoff.target
        await owner.handoff(isolated.handoff, async () => 'confirmed')
      } finally {
        await owner.close()
      }
      writeFileSync(join(branchWorktree.checkout, 'shallow.txt'), 'committed in shallow clone\n')
      git(['add', 'shallow.txt'], branchWorktree.checkout)
      git(['commit', '--quiet', '-m', 'shallow work'], branchWorktree.checkout)

      const authority = new WorkspaceAuthority(root)
      try {
        const [assessed] = await checkTask(authority, taskOf(branchWorktree))
        assert.ok(assessed !== undefined)
        assert.equal(verdictName(assessed.completion), 'retained:integration-unknown')
        assert.match(assessed.completion.reason, /shallow Git history/i)

        const receipt = await sweepRepositoryAtClose(authority, {
          repositoryId: branchWorktree.repositoryId,
          moment: 'quit',
          deadline: sweepDeadline('quit', Date.now()),
          occupiedPaths: [],
        })
        const row = rowOf(receipt, branchWorktree.workspaceId)
        assert.deepEqual(
          [row.outcome, verdictName(row.verdict)],
          ['retained', 'retained:integration-unknown']
        )
        assert.ok(existsSync(branchWorktree.checkout))
        await lc.release(taskOf(branchWorktree))
      } finally {
        authority.close()
      }
    }
  )

  await claim(
    'a dirty branch worktree with no own commits is retained as no-commits, deriving a target in check and skipping target derivation in quit sweep',
    async () => {
      const owner = await lc.attach({
        conversation: conversation(),
        cwd: userCheckout('no-commits-origin'),
      })
      let branchWorktree: ReturnType<typeof ready>
      try {
        const isolated = await owner.isolate({ newBranch: 'no-commits-branch' })
        assert.equal(isolated.kind, 'handoff')
        if (isolated.kind !== 'handoff') throw new Error('expected isolation handoff')
        branchWorktree = isolated.handoff.target
        await owner.handoff(isolated.handoff, async () => 'confirmed')
      } finally {
        await owner.close()
      }
      writeFileSync(join(branchWorktree.checkout, 'tracked.txt'), 'uncommitted without commits\n')

      const authority = new WorkspaceAuthority(root)
      try {
        const [checked] = await checkTask(authority, taskOf(branchWorktree))
        assert.ok(checked !== undefined)
        assert.equal(checked.target.source, 'local-branch')
        assert.equal(verdictName(checked.completion), 'retained:no-commits')

        const forSweep = await assessWorkspaceAsync(
          authority,
          branchWorktree.repositoryId,
          branchWorktree.workspaceId,
          { moment: 'quit', forSweep: true }
        )
        assert.ok(forSweep !== undefined)
        assert.equal(forSweep.assessment.target.source, 'not-needed')
        assert.equal(verdictName(forSweep.assessment.completion), 'retained:no-commits')

        const receipt = await sweepRepositoryAtClose(authority, {
          repositoryId: branchWorktree.repositoryId,
          moment: 'quit',
          deadline: sweepDeadline('quit', Date.now()),
          occupiedPaths: [],
        })
        const row = rowOf(receipt, branchWorktree.workspaceId)
        assert.deepEqual(
          [row.outcome, verdictName(row.verdict)],
          ['retained', 'retained:no-commits']
        )
        assert.equal(
          readFileSync(join(branchWorktree.checkout, 'tracked.txt'), 'utf8'),
          'uncommitted without commits\n'
        )
        await lc.release(taskOf(branchWorktree))
      } finally {
        authority.close()
      }
    }
  )

  await claim(
    'a finished worktree bound to another open conversation is retained as a live use naming that conversation, the bound conversation sees it as its own, and once that conversation closes the next sweep removes it',
    async () => {
      const boundCheckout = userCheckout('bound')
      const boundOwner = await reserve(boundCheckout)
      let bound: ReturnType<typeof ready>
      try {
        bound = ready(await boundOwner.owner.authorize({ kind: 'delegated-write' }))
      } finally {
        await boundOwner.owner.close()
      }
      const reader = conversation()
      const attached = await lc.attach({
        conversation: reader,
        cwd: repo,
        selection: {
          taskId: boundOwner.taskId,
          workspaceId: bound.workspaceId,
        },
      })
      try {
        const held = await sweepAtQuit(boundOwner.write.workspaceId)
        const kept = rowOf(held, bound.workspaceId)
        assert.deepEqual(
          [kept.outcome, verdictName(kept.verdict)],
          ['retained', 'retained:use-live']
        )
        assert.ok(kept.reason.includes('open conversation'), kept.reason)
        assert.ok(existsSync(bound.checkout))
        const view = (await lc.check(boundOwner.taskId)).find(
          item => item.workspaceId === bound.workspaceId
        )
        assert.ok(
          view?.reasons.some(reason => reason.includes(reader.sessionId)),
          'the check names the open conversation'
        )

        const own = await Effect.runPromise(
          lc.effect.check({
            taskId: boundOwner.taskId,
            ownConversation: reader,
          })
        )
        const ownView = own.find(item => item.workspaceId === bound.workspaceId)
        assert.ok(ownView?.completion.kind === 'finished', JSON.stringify(ownView?.completion))
        assert.equal(ownView.completion.rule, 'nothing-left')
        assert.ok(
          ownView.reasons.some(reason => reason.startsWith('This conversation uses this checkout')),
          JSON.stringify(ownView.reasons)
        )
      } finally {
        await attached.close()
      }
      const swept = await sweepAtQuit(boundOwner.write.workspaceId)
      const removed = rowOf(swept, bound.workspaceId)
      assert.deepEqual([removed.outcome, verdictName(removed.verdict)], ['removed', 'nothing-left'])
      assert.equal(existsSync(bound.checkout), false)
    }
  )

  await claim(
    'allocating a managed worktree runs no sweep on the allocation path; finished worktrees wait for quit sweep',
    async () => {
      const exclusionCheckout = userCheckout('exclusion')
      const exclusionOwner = await reserve(exclusionCheckout)
      let own: ReturnType<typeof ready>
      try {
        own = ready(await exclusionOwner.owner.authorize({ kind: 'delegated-write' }))
      } finally {
        await exclusionOwner.owner.close()
      }
      writeFileSync(
        join(own.checkout, 'tracked.txt'),
        'kept unfinished until the caller binds it\n'
      )
      const otherCheckout = userCheckout('other')
      const otherOwner = await reserve(otherCheckout)
      let other: ReturnType<typeof ready>
      try {
        other = ready(await otherOwner.owner.authorize({ kind: 'delegated-write' }))
      } finally {
        await otherOwner.owner.close()
      }

      const caller = await lc.attach({
        conversation: conversation(),
        cwd: repo,
        selection: {
          taskId: exclusionOwner.taskId,
          workspaceId: own.workspaceId,
        },
      })
      let allocated: ReturnType<typeof ready>
      try {
        allocated = ready(await caller.authorize({ kind: 'delegated-write' }))
      } finally {
        await caller.close()
      }
      assert.ok(existsSync(own.checkout))
      assert.ok(existsSync(other.checkout), 'allocation does not sweep finished worktrees')
      assert.ok((await reservedTasks()).includes(exclusionOwner.taskId))
      assert.ok(existsSync(allocated.checkout), 'the allocation itself succeeded')
      git(['checkout', '--quiet', '--', 'tracked.txt'], own.checkout)

      const quit = await sweepAtQuit(own.workspaceId)
      assert.deepEqual(
        [
          own.workspaceId,
          allocated.workspaceId,
          other.workspaceId,
          exclusionOwner.write.workspaceId,
        ].map(workspaceId => rowOf(quit, workspaceId).outcome),
        ['removed', 'removed', 'removed', 'released'],
        'quit sweep removes every finished worktree and releases clean checkouts'
      )
    }
  )

  await claim(
    'quit sweep and check read pre-existing checkout status with --ignored=no, omit ignored counts from residuals, avoid locking dirty checkouts, and skip status reads when in use or in release-review',
    async () => {
      const preRepo = join(sandbox, 'pre-existing-ignored-repo')
      mkdirSync(preRepo)
      git(['init', '--quiet', '-b', 'main'], preRepo)
      git(['config', 'user.name', 'Sweep Check'], preRepo)
      git(['config', 'user.email', 'sweep-check@example.invalid'], preRepo)
      writeFileSync(join(preRepo, 'tracked.txt'), 'base\n')
      writeFileSync(join(preRepo, '.gitignore'), 'ignored-tree/\n')
      git(['add', '.'], preRepo)
      git(['commit', '--quiet', '-m', 'base'], preRepo)
      mkdirSync(join(preRepo, 'ignored-tree', 'nested'), { recursive: true })
      writeFileSync(join(preRepo, 'ignored-tree', 'nested', 'cache.bin'), 'ignored\n')

      const gitLog = join(sandbox, 'pre-existing-git.log')
      const statusCalls = (): readonly string[] =>
        existsSync(gitLog)
          ? readFileSync(gitLog, 'utf8')
              .split('\n')
              .filter(line => line.includes(' status '))
          : []
      const clearGitLog = (): void => {
        if (existsSync(gitLog)) rmSync(gitLog)
      }
      await withGitShim(
        sandbox,
        'pre-existing-git-shim',
        systemGit =>
          `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(gitLog)}\nexec ${JSON.stringify(systemGit)} "$@"\n`,
        async shim => {
          const authority = new WorkspaceAuthority(root)
          try {
            const cleanOwner = await reserve(preRepo)
            await cleanOwner.owner.close()

            await shim.withPath(async () => {
              clearGitLog()
              const [cleanView] = await checkTask(authority, cleanOwner.taskId)
              assert.ok(cleanView !== undefined)
              assert.equal(verdictName(cleanView.completion), 'clean-checkout')
              assert.ok(
                !cleanView.residual.some(line => line.includes('ignored')),
                JSON.stringify(cleanView.residual)
              )
              const checkCalls = statusCalls()
              assert.equal(checkCalls.length, 1, JSON.stringify(checkCalls))
              assert.ok(
                checkCalls[0]?.includes('--ignored=no') === true &&
                  checkCalls[0]?.includes('--ignored=traditional') === false,
                checkCalls[0]
              )

              clearGitLog()
              const cleanReceipt = await sweepRepositoryAtClose(authority, {
                repositoryId: cleanOwner.write.repositoryId,
                moment: 'quit',
                deadline: sweepDeadline('quit', Date.now()),
                occupiedPaths: [],
              })
              const cleanRow = rowOf(cleanReceipt, cleanOwner.write.workspaceId)
              assert.deepEqual(
                [cleanRow.outcome, verdictName(cleanRow.verdict)],
                ['released', 'clean-checkout']
              )
              assert.equal(
                readFileSync(join(preRepo, 'ignored-tree', 'nested', 'cache.bin'), 'utf8'),
                'ignored\n'
              )
              const cleanQuitCalls = statusCalls()
              assert.ok(cleanQuitCalls.length > 0, JSON.stringify(cleanQuitCalls))
              assert.ok(
                cleanQuitCalls.every(
                  line => line.includes('--ignored=no') && !line.includes('--ignored=traditional')
                ),
                JSON.stringify(cleanQuitCalls)
              )
            })

            const dirtyPreOwner = await reserve(preRepo)
            await dirtyPreOwner.owner.close()
            writeFileSync(join(preRepo, 'untracked.txt'), 'dirty\n')

            await shim.withPath(async () => {
              const [dirtyView] = await checkTask(authority, dirtyPreOwner.taskId)
              assert.ok(dirtyView !== undefined)
              assert.equal(verdictName(dirtyView.completion), 'retained:checkout-modified')
              assert.ok(
                dirtyView.residual.some(line => line === '1 untracked path(s) remain in place'),
                JSON.stringify(dirtyView.residual)
              )

              const preRepoGateDir = join(
                authority.paths.gates,
                'paths',
                hash(canonicalPathSlot(preRepo))
              )
              const heldGate = acquirePathGates(authority.paths, preRepo, 'reader')
              const addon = native() as { flockAcquire: DevNative['flockAcquire'] }
              const origAcquire = addon.flockAcquire
              const preRepoLockAttempts: string[] = []
              addon.flockAcquire = (path, shared, waitMs, create) => {
                if (path.startsWith(`${preRepoGateDir}${sep}`)) preRepoLockAttempts.push(path)
                return origAcquire(path, shared, waitMs, create)
              }
              try {
                clearGitLog()
                const dirtyReceipt = await sweepRepositoryAtClose(authority, {
                  repositoryId: dirtyPreOwner.write.repositoryId,
                  moment: 'quit',
                  deadline: sweepDeadline('quit', Date.now()),
                  occupiedPaths: [],
                })
                const dirtyRow = rowOf(dirtyReceipt, dirtyPreOwner.write.workspaceId)
                assert.deepEqual(
                  [dirtyRow.outcome, verdictName(dirtyRow.verdict)],
                  ['retained', 'retained:checkout-modified']
                )
                assert.equal(dirtyRow.reason, dirtyRow.verdict.reason)
                assert.ok(!dirtyRow.reason.includes('Another dev session'), dirtyRow.reason)
                assert.deepEqual(
                  preRepoLockAttempts,
                  [],
                  'dirty pre-existing checkout sweep must not acquire path gates'
                )
                const dirtyQuitCalls = statusCalls()
                assert.equal(dirtyQuitCalls.length, 1, JSON.stringify(dirtyQuitCalls))
                assert.ok(dirtyQuitCalls[0]?.includes('--ignored=no') === true, dirtyQuitCalls[0])
              } finally {
                addon.flockAcquire = origAcquire
                releaseGates(heldGate)
              }
            })

            rmSync(join(preRepo, 'untracked.txt'))
            await lc.release(dirtyPreOwner.taskId)

            const livePreOwner = await reserve(preRepo)
            try {
              await shim.withPath(async () => {
                clearGitLog()
                const liveReceipt = await sweepRepositoryAtClose(authority, {
                  repositoryId: livePreOwner.write.repositoryId,
                  moment: 'quit',
                  deadline: sweepDeadline('quit', Date.now()),
                  occupiedPaths: [],
                })
                const liveRow = rowOf(liveReceipt, livePreOwner.write.workspaceId)
                assert.deepEqual(
                  [liveRow.outcome, verdictName(liveRow.verdict)],
                  ['retained', 'retained:use-live']
                )
                assert.equal(
                  statusCalls().length,
                  0,
                  'in-use pre-existing checkout skips git status'
                )
              })
            } finally {
              await livePreOwner.owner.close()
            }

            inDb(authority, livePreOwner.write.repositoryId, db => {
              const workspace = getWorkspace(db, livePreOwner.write.workspaceId)
              const reservation = getReservation(db, livePreOwner.write.workspaceId)
              assert.ok(workspace !== undefined && reservation !== undefined)
              putOperation(db, {
                ...startedRelease(
                  livePreOwner.write.repositoryId,
                  reservation,
                  workspace,
                  'quit',
                  'release-reservation',
                  undefined
                ),
                phase: 'review-required',
                result: 'earlier release interrupted',
              })
            })
            await shim.withPath(async () => {
              clearGitLog()
              const [reviewView] = await checkTask(authority, livePreOwner.taskId)
              assert.ok(reviewView !== undefined)
              assert.equal(verdictName(reviewView.completion), 'retained:release-review')
              assert.equal(statusCalls().length, 0, 'release-review check skips git status')

              clearGitLog()
              const reviewReceipt = await sweepRepositoryAtClose(authority, {
                repositoryId: livePreOwner.write.repositoryId,
                moment: 'quit',
                deadline: sweepDeadline('quit', Date.now()),
                occupiedPaths: [],
              })
              const reviewRow = rowOf(reviewReceipt, livePreOwner.write.workspaceId)
              assert.deepEqual(
                [reviewRow.outcome, verdictName(reviewRow.verdict)],
                ['review-required', 'retained:release-review']
              )
              assert.equal(statusCalls().length, 0, 'release-review quit sweep skips git status')
            })
            await lc.release(livePreOwner.taskId)
          } finally {
            authority.close()
          }
        }
      )
    }
  )

  await claim(
    'quit sweep and manual release remove managed worktrees asynchronously without blocking the event loop',
    async () => {
      const invokedFlag = join(sandbox, 'async-remove.invoked')
      const unblockedFlag = join(sandbox, 'async-remove.unblocked')
      const handshakeScript = [
        "const net = require('node:net');",
        "const fs = require('node:fs');",
        'const port = Number(process.env.DEV_TEST_REMOVE_PORT);',
        'const s = net.connect({ host: "127.0.0.1", port });',
        'let buf = "";',
        's.setTimeout(5000, () => { s.destroy(); process.exit(0); });',
        's.on("data", chunk => { buf += chunk.toString("utf8"); });',
        String.raw`s.on("end", () => { if (buf.includes("go")) fs.writeFileSync(process.env.DEV_TEST_REMOVE_UNBLOCKED, "go\n"); process.exit(0); });`,
        's.on("error", () => { process.exit(0); });',
      ].join(' ')
      await withGitShim(
        sandbox,
        'async-remove-git-shim',
        systemGit =>
          [
            '#!/bin/sh',
            'case " $* " in',
            '  *" worktree remove "*)',
            '    : > "$DEV_TEST_REMOVE_INVOKED"',
            `    ${JSON.stringify(process.execPath)} -e ${JSON.stringify(handshakeScript)}`,
            '    ;;',
            'esac',
            `exec ${JSON.stringify(systemGit)} "$@"`,
            '',
          ].join('\n'),
        async shim => {
          const observeNonBlockingRemoval = async <T>(run: () => Promise<T>) => {
            for (const flag of [invokedFlag, unblockedFlag]) {
              if (existsSync(flag)) rmSync(flag)
            }
            let observedWhileRemoving = false
            const server = createServer(socket => {
              observedWhileRemoving = true
              socket.end('go\n')
            })
            await new Promise<void>((resolve, reject) => {
              server.once('error', reject)
              server.listen(0, '127.0.0.1', () => resolve())
            })
            const { port } = server.address() as AddressInfo
            try {
              const result = await shim.withPath(run, {
                DEV_TEST_REMOVE_INVOKED: invokedFlag,
                DEV_TEST_REMOVE_UNBLOCKED: unblockedFlag,
                DEV_TEST_REMOVE_PORT: String(port),
              })
              return {
                result,
                observedWhileRemoving: observedWhileRemoving && existsSync(unblockedFlag),
                started: existsSync(invokedFlag),
              }
            } finally {
              await new Promise<void>(resolve => {
                server.close(() => {
                  resolve()
                })
              })
            }
          }

          const sweepOwner = await lc.attach({ conversation: conversation(), cwd: repo })
          let sweepManaged: ReturnType<typeof ready>
          try {
            sweepManaged = ready(await sweepOwner.authorize({ kind: 'delegated-write' }))
          } finally {
            await sweepOwner.close()
          }
          const swept = await observeNonBlockingRemoval(() => sweepAtQuit(sweepManaged.workspaceId))
          assert.equal(swept.started, true, 'quit sweep should invoke git worktree remove')
          assert.equal(
            swept.observedWhileRemoving,
            true,
            'quit sweep should not block the event loop while git worktree remove runs'
          )
          assert.equal(rowOf(swept.result, sweepManaged.workspaceId).outcome, 'removed')
          assert.equal(existsSync(sweepManaged.checkout), false)

          const releaseOwner = await lc.attach({ conversation: conversation(), cwd: repo })
          let releaseManaged: ReturnType<typeof ready>
          try {
            releaseManaged = ready(await releaseOwner.authorize({ kind: 'delegated-write' }))
          } finally {
            await releaseOwner.close()
          }
          writeFileSync(join(releaseManaged.checkout, 'uncommitted.txt'), 'keep\n')
          const released = await observeNonBlockingRemoval(() => lc.release(taskOf(releaseManaged)))
          assert.equal(released.started, true, 'manual release should invoke git worktree remove')
          assert.equal(
            released.observedWhileRemoving,
            true,
            'manual release should not block the event loop while git worktree remove runs'
          )
          assert.ok(
            released.result.some(
              row =>
                row.kind === 'workspace' &&
                row.workspaceId === releaseManaged.workspaceId &&
                row.outcome === 'removed'
            )
          )
          assert.equal(existsSync(releaseManaged.checkout), false)
        }
      )
    }
  )

  process.stdout.write(
    `${JSON.stringify(
      {
        result: 'passed',
        checks: passed,
        authorityRoot: root,
        limits: [
          'Integration is proven locally against local and remote-tracking Git refs without network calls.',
        ],
      },
      null,
      2
    )}\n`
  )
} finally {
  if (lifecycle !== undefined) await lifecycle.close()
  rmSync(sandbox, { recursive: true, force: true })
}
