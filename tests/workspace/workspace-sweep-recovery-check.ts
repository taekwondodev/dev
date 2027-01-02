import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { native, type DevNative } from '../../src/core/native.ts'
import { WorkspaceAuthority, inDb } from '../../src/workspace/authority.ts'
import { WorkspaceError, type SweepReceipt, type WorkspaceId } from '../../src/workspace/domain.ts'
import { authorityPaths, taskArtifactsPath } from '../../src/workspace/authority-root.ts'
import {
  formatSweepReceipt,
  releaseExitCode,
  reservedViews,
  sweepExitCode,
} from '../../src/workspace/command.ts'
import { quitReleaseExclusion, tasksToRelease } from '../../src/launcher/quit-display.ts'
import { agentNextText } from '../../src/workspace/labels.ts'
import { canonicalPathSlot, classifyWriteDestination } from '../../src/workspace/paths.ts'
import { hash, newId } from '../../src/workspace/platform.ts'
import { deleteReservation, getReservation } from '../../src/workspace/records.ts'
import { acquirePathGates, releaseGates } from '../../src/workspace/runtime-coordination.ts'
import { verdictName } from './workspace-completion-fixtures.ts'
import { makeClaims } from './workspace-check-support.ts'
import { FAULT_EXIT_CODE, type ReleaseFault } from './workspace-release-fault-preload.ts'
import {
  artifactsRowOf,
  git,
  openSweepFixture,
  ready,
  rowOf,
  sweepSandbox,
  taskOf,
} from './workspace-sweep-fixture.ts'
import { openLifecycle, type TestLifecycle } from './workspace-test-lifecycle.ts'

const sandbox = sweepSandbox('workspace-sweep-recovery-check')
const FAULT_PRELOAD = new URL('./workspace-release-fault-preload.ts', import.meta.url).href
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

  const TEST_LIFECYCLE_URL = new URL('./workspace-test-lifecycle.ts', import.meta.url).href
  const runFaultyChild = (fault: ReleaseFault, checkout: string | undefined, script: string) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DEV_RELEASE_FAULT: fault,
    }
    if (checkout === undefined) delete env.DEV_RELEASE_FAULT_CHECKOUT
    else env.DEV_RELEASE_FAULT_CHECKOUT = checkout
    return spawnSync(
      process.execPath,
      ['--import', FAULT_PRELOAD, '--input-type=module', '-e', script],
      {
        encoding: 'utf8',
        env,
      }
    )
  }
  const finishedWorktree = async (name: string) => {
    const checkout = userCheckout(name)
    const owner = await reserve(checkout)
    let managed: ReturnType<typeof ready>
    try {
      managed = ready(await owner.owner.authorize({ kind: 'delegated-write' }))
    } finally {
      await owner.owner.close()
    }
    deliverBranch(managed.checkout)
    return { owner, managed }
  }
  const crashSweep = (fault: ReleaseFault, checkout: string, anchor: WorkspaceId) => {
    const result = runFaultyChild(
      fault,
      checkout,
      `import { openLifecycle } from ${JSON.stringify(TEST_LIFECYCLE_URL)}
      const lc = await openLifecycle({ root: ${JSON.stringify(root)} })
      try {
        await lc.sweep({ moment: 'quit', anchorWorkspaceId: ${JSON.stringify(anchor)}, delegatedCwds: [], occupiedPaths: [] })
      } finally { await lc.close() }`
    )
    assert.equal(result.status, FAULT_EXIT_CODE, result.stderr)
  }

  await claim(
    'a sweep interrupted after recording its removal, or right after Git removed the worktree, leaves the release unfinished: later sweeps retain it as release-review and dev workspace release finishes it',
    async () => {
      for (const fault of ['before-git-remove', 'after-git-remove'] as const) {
        const interrupted = await finishedWorktree(fault)
        await crashSweep(fault, interrupted.managed.checkout, interrupted.owner.write.workspaceId)
        const view = (await lc.inspect({ taskId: interrupted.owner.taskId })).find(
          item => item.workspaceId === interrupted.managed.workspaceId
        )
        assert.deepEqual(
          view?.pending.map(item => [item.kind, item.stage]),
          [['release', 'started']]
        )
        const later = await sweepAtQuit(interrupted.owner.write.workspaceId)
        const row = rowOf(later, interrupted.managed.workspaceId)
        assert.deepEqual(
          [row.outcome, verdictName(row.verdict)],
          ['review-required', 'retained:release-review'],
          row.reason
        )
        const released = await lc.release(interrupted.owner.taskId)
        const removal = released.find(
          item => item.kind === 'workspace' && item.workspaceId === interrupted.managed.workspaceId
        )
        assert.equal(removal?.outcome, 'removed', JSON.stringify(removal))
        assert.equal(existsSync(interrupted.managed.checkout), false)
      }
      const missingCheckout = runFaultyChild('before-git-remove', undefined, 'process.exit(0)')
      assert.notEqual(missingCheckout.status, 0)
      assert.notEqual(missingCheckout.status, FAULT_EXIT_CODE)
      assert.match(missingCheckout.stderr, /requires DEV_RELEASE_FAULT_CHECKOUT/)
    }
  )

  await claim(
    'a worktree directory deleted outside dev is retained as directory-missing by check and sweep; release removes its Git registration and reservation, records removal, and leaves nothing for the next sweep',
    async () => {
      const goneCheckout = userCheckout('gone')
      const goneOwner = await reserve(goneCheckout)
      let gone: ReturnType<typeof ready>
      try {
        gone = ready(await goneOwner.owner.authorize({ kind: 'delegated-write' }))
      } finally {
        await goneOwner.owner.close()
      }
      const adminPath = git(['rev-parse', '--path-format=absolute', '--git-dir'], gone.checkout)
      rmSync(gone.checkout, { recursive: true, force: true })
      const assessment = (await lc.check(goneOwner.taskId)).find(
        view => view.workspaceId === gone.workspaceId
      )
      assert.ok(assessment !== undefined)
      assert.equal(verdictName(assessment.completion), 'retained:directory-missing')
      const kept = await sweepAtQuit(goneOwner.write.workspaceId)
      const missing = rowOf(kept, gone.workspaceId)
      assert.deepEqual(
        [missing.outcome, verdictName(missing.verdict)],
        ['retained', 'retained:directory-missing']
      )
      const released = await lc.release(goneOwner.taskId)
      assert.equal(
        released.find(item => item.kind === 'workspace' && item.workspaceId === gone.workspaceId)
          ?.outcome,
        'removed'
      )
      assert.ok(!existsSync(adminPath), 'the targeted registration is gone')
      assert.ok(!git(['worktree', 'list', '--porcelain'], repo).includes(gone.checkout))
      assert.equal(
        (await lc.inspect({ taskId: goneOwner.taskId })).find(
          view => view.workspaceId === gone.workspaceId
        )?.outcome,
        'removed'
      )
      const rerun = await sweepAtQuit(goneOwner.write.workspaceId)
      assert.ok(
        !rerun.rows.some(
          entry => entry.kind === 'workspace' && entry.workspaceId === gone.workspaceId
        ),
        JSON.stringify(rerun.rows)
      )
    }
  )

  const allocate = async (name: string) => {
    const owner = await reserve(userCheckout(name))
    let managed: ReturnType<typeof ready>
    try {
      writeFileSync(join(owner.write.checkout, 'pending.txt'), 'keep the pre-existing checkout\n')
      managed = ready(await owner.owner.authorize({ kind: 'delegated-write' }))
    } finally {
      await owner.owner.close()
    }
    return { owner, managed }
  }
  await claim(
    'a sweep that uses its time budget stops before the next task: it defers every remaining task with a receipt row and touches none of it, and the next sweep attempts the deferred task',
    async () => {
      const first = await allocate('budget-a')
      const pending = join(first.managed.checkout, 'pending.txt')
      writeFileSync(pending, 'unfinished until the second worktree exists\n')
      const second = await allocate('budget-b')
      rmSync(pending)
      deliverBranch(first.managed.checkout)
      git(['merge', '--quiet', '--ff-only', 'main'], second.managed.checkout)
      deliverBranch(second.managed.checkout)
      const firstInSweep = first.owner.taskId < second.owner.taskId ? first : second
      const paths = authorityPaths(root)
      const orphanTask = newId()
      const orphan = taskArtifactsPath(paths, orphanTask)
      mkdirSync(orphan, { recursive: true })
      const childResult = runFaultyChild(
        'clock-after-git-remove',
        firstInSweep.managed.checkout,
        `import { openLifecycle } from ${JSON.stringify(TEST_LIFECYCLE_URL)}
        const lc = await openLifecycle({ root: ${JSON.stringify(root)} })
        try {
          const r = await lc.sweep({ moment: 'quit', anchorWorkspaceId: ${JSON.stringify(first.owner.write.workspaceId)}, delegatedCwds: [], occupiedPaths: [] })
          process.stdout.write(JSON.stringify(r))
        } finally { await lc.close() }`
      )
      assert.equal(childResult.status, 0, childResult.stderr)
      const receipt = JSON.parse(childResult.stdout) as SweepReceipt
      const pairs = [first, second]
      const removed = pairs.filter(pair =>
        receipt.rows.some(
          row =>
            row.kind === 'workspace' &&
            row.workspaceId === pair.managed.workspaceId &&
            row.outcome === 'removed'
        )
      )
      assert.equal(removed.length, 1, JSON.stringify(receipt.rows))
      const [kept] = pairs.filter(pair => !removed.includes(pair))
      assert.ok(kept !== undefined)
      const deferred = receipt.rows.filter(row => row.kind === 'task-deferred')
      assert.ok(
        deferred.some(row => row.taskId === kept.owner.taskId),
        JSON.stringify(receipt.rows)
      )
      assert.ok(!deferred.some(row => row.taskId === removed[0]?.owner.taskId))
      assert.ok(
        !receipt.rows.some(row => row.kind === 'workspace' && row.taskId === kept.owner.taskId),
        'nothing of a deferred task is assessed'
      )
      assert.ok(existsSync(kept.managed.checkout))
      assert.ok(formatSweepReceipt(receipt).includes('deferred to the next cleanup'))
      assert.equal(sweepExitCode(receipt), 0, 'a deferred task is not a failed attempt')
      assert.ok(existsSync(orphan), 'an expired budget leaves orphan artifacts for a later sweep')

      const next = await sweepAtQuit(kept.owner.write.workspaceId)
      const cleanDelivered = rowOf(next, kept.managed.workspaceId)
      assert.deepEqual(
        [cleanDelivered.outcome, verdictName(cleanDelivered.verdict)],
        ['removed', 'branch-in-target'],
        'a clean branch whose commits reached the target is removed as delivered'
      )
      assert.equal(existsSync(kept.managed.checkout), false)
      assert.equal(artifactsRowOf(next, orphanTask)?.outcome, 'removed')
      assert.equal(existsSync(orphan), false, 'a later closing sweep removes the orphan')

      await lc.release(first.owner.taskId)
      await lc.release(second.owner.taskId)
    }
  )

  await claim(
    'a sweep whose time budget expires mid-task defers the remaining checkouts of that task and later tasks, and the next sweep removes them',
    async () => {
      const task1Owner = await reserve(userCheckout('budget-mid-a'))
      let firstManagedA: ReturnType<typeof ready>
      let firstManagedB: ReturnType<typeof ready>
      try {
        writeFileSync(
          join(task1Owner.write.checkout, 'pending.txt'),
          'keep the pre-existing checkout\n'
        )
        firstManagedA = ready(await task1Owner.owner.authorize({ kind: 'delegated-write' }))
        firstManagedB = ready(await task1Owner.owner.authorize({ kind: 'delegated-write' }))
      } finally {
        await task1Owner.owner.close()
      }
      const task2 = await allocate('budget-mid-b')
      const [firstSorted, secondSorted] = [firstManagedA, firstManagedB].toSorted((left, right) =>
        left.workspaceId.localeCompare(right.workspaceId)
      )
      assert.ok(firstSorted !== undefined && secondSorted !== undefined)

      const childResult = runFaultyChild(
        'clock-after-git-remove',
        firstSorted.checkout,
        `import { openLifecycle } from ${JSON.stringify(TEST_LIFECYCLE_URL)}
        const lc = await openLifecycle({ root: ${JSON.stringify(root)} })
        try {
          const r = await lc.sweep({ moment: 'quit', anchorWorkspaceId: ${JSON.stringify(task1Owner.write.workspaceId)}, delegatedCwds: [], occupiedPaths: [] })
          process.stdout.write(JSON.stringify(r))
        } finally { await lc.close() }`
      )
      assert.equal(childResult.status, 0, childResult.stderr)
      const receipt = JSON.parse(childResult.stdout) as SweepReceipt
      assert.equal(rowOf(receipt, firstSorted.workspaceId).outcome, 'removed')
      assert.equal(existsSync(firstSorted.checkout), false)
      const deferred = receipt.rows.filter(row => row.kind === 'task-deferred')
      const midDeferred = deferred.find(row => row.taskId === task1Owner.taskId)
      assert.ok(midDeferred !== undefined, JSON.stringify(receipt.rows))
      assert.ok(midDeferred.reason.includes('remaining checkouts next time'), midDeferred.reason)
      assert.ok(
        !receipt.rows.some(
          row => row.kind === 'workspace' && row.workspaceId === secondSorted.workspaceId
        ),
        'second worktree in the mid-deferred task was not attempted'
      )
      assert.ok(existsSync(secondSorted.checkout), 'second worktree survives until the next sweep')
      if (task1Owner.taskId < task2.owner.taskId) {
        const laterDeferred = deferred.find(row => row.taskId === task2.owner.taskId)
        assert.ok(laterDeferred !== undefined, JSON.stringify(receipt.rows))
        assert.ok(laterDeferred.reason.includes('before this task'), laterDeferred.reason)
        assert.ok(existsSync(task2.managed.checkout))
      }
      assert.equal(sweepExitCode(receipt), 0)

      const next = await sweepAtQuit(task1Owner.write.workspaceId)
      assert.equal(rowOf(next, secondSorted.workspaceId).outcome, 'removed')
      assert.equal(existsSync(secondSorted.checkout), false)
      if (existsSync(task2.managed.checkout)) {
        assert.equal(rowOf(next, task2.managed.workspaceId).outcome, 'removed')
      }
      assert.equal(existsSync(task2.managed.checkout), false)
      assert.equal(sweepExitCode(next), 0)

      await lc.release(task1Owner.taskId)
      await lc.release(task2.owner.taskId)
    }
  )

  await claim(
    'sweep re-assesses under gates before removal and aborts if the worktree became dirty or lost its reservation',
    async () => {
      const dirtyOwner = await reserve(userCheckout('toctou-dirty'))
      let dirtyManaged: ReturnType<typeof ready>
      try {
        dirtyManaged = ready(await dirtyOwner.owner.authorize({ kind: 'delegated-write' }))
      } finally {
        await dirtyOwner.owner.close()
      }
      const paths = authorityPaths(root)
      const dirtyGate = join(
        paths.gates,
        'paths',
        hash(canonicalPathSlot(dirtyManaged.checkout)),
        'use.lock'
      )
      const addon = native() as { flockAcquire: DevNative['flockAcquire'] }
      const origAcquire = addon.flockAcquire
      let injectedDirty = false
      addon.flockAcquire = (path, shared, waitMs, create) => {
        const result = origAcquire(path, shared, waitMs, create)
        if (!injectedDirty && !shared && path === dirtyGate && result.ok) {
          injectedDirty = true
          writeFileSync(join(dirtyManaged.checkout, 'toctou.txt'), 'written under gate\n')
        }
        return result
      }
      let dirtyReceipt: SweepReceipt
      try {
        dirtyReceipt = await sweepAtQuit(dirtyOwner.write.workspaceId)
      } finally {
        addon.flockAcquire = origAcquire
      }
      assert.equal(injectedDirty, true, 'under-gate mutation fired')
      const dirtyRow = rowOf(dirtyReceipt, dirtyManaged.workspaceId)
      assert.equal(dirtyRow.outcome, 'retained', dirtyRow.reason)
      assert.ok(dirtyRow.reason.includes('It is no longer finished'), dirtyRow.reason)
      assert.equal(
        readFileSync(join(dirtyManaged.checkout, 'toctou.txt'), 'utf8'),
        'written under gate\n'
      )
      await lc.release(dirtyOwner.taskId)

      const unreservedRoot = join(sandbox, 'toctou-unreserved-authority')
      const unreservedRepo = join(sandbox, 'toctou-unreserved-repo')
      mkdirSync(unreservedRepo)
      git(['init', '--quiet', '-b', 'main'], unreservedRepo)
      git(['config', 'user.name', 'Sweep Check'], unreservedRepo)
      git(['config', 'user.email', 'sweep-check@example.invalid'], unreservedRepo)
      writeFileSync(join(unreservedRepo, 'tracked.txt'), 'tracked\n')
      git(['add', '.'], unreservedRepo)
      git(['commit', '--quiet', '-m', 'fixture'], unreservedRepo)
      const isolated = await openLifecycle({ root: unreservedRoot })
      try {
        const owner = await isolated.attach({ conversation: conversation(), cwd: unreservedRepo })
        let anchor: ReturnType<typeof ready>
        let managed: ReturnType<typeof ready>
        try {
          anchor = ready(await owner.authorize({ kind: 'write' }))
          managed = ready(await owner.authorize({ kind: 'delegated-write' }))
        } finally {
          await owner.close()
        }
        const isolatedPaths = authorityPaths(unreservedRoot)
        const targetGate = join(
          isolatedPaths.gates,
          'paths',
          hash(canonicalPathSlot(managed.checkout)),
          'use.lock'
        )
        let removedReservation = false
        addon.flockAcquire = (path, shared, waitMs, create) => {
          const result = origAcquire(path, shared, waitMs, create)
          if (!removedReservation && !shared && path === targetGate && result.ok) {
            removedReservation = true
            const auth = new WorkspaceAuthority(unreservedRoot)
            try {
              inDb(auth, managed.repositoryId, db => {
                const reservation = getReservation(db, managed.workspaceId)
                if (reservation !== undefined) deleteReservation(db, reservation)
              })
            } finally {
              auth.close()
            }
          }
          return result
        }
        let receipt: SweepReceipt
        try {
          receipt = await isolated.sweep({
            moment: 'quit',
            anchorWorkspaceId: anchor.workspaceId,
            delegatedCwds: [],
            occupiedPaths: [],
          })
        } finally {
          addon.flockAcquire = origAcquire
        }
        assert.equal(removedReservation, true, 'under-gate reservation removal fired')
        const row = rowOf(receipt, managed.workspaceId)
        assert.equal(row.outcome, 'retained', row.reason)
        assert.ok(row.reason.includes('No task holds this checkout'), row.reason)
        assert.ok(
          existsSync(managed.checkout),
          'worktree stays untouched when reservation vanished'
        )
      } finally {
        await isolated.close()
      }
    }
  )

  await claim(
    'a removal that does not complete makes the sweep exit 1, later sweeps retain it as release-review, and dev workspace release finishes it',
    async () => {
      const checkout = userCheckout('partial')
      const owner = await reserve(checkout)
      let managed: ReturnType<typeof ready>
      try {
        managed = ready(await owner.owner.authorize({ kind: 'delegated-write' }))
      } finally {
        await owner.owner.close()
      }
      const admins = join(repo, '.git', 'worktrees')
      const { mode } = statSync(admins)
      chmodSync(admins, 0o500)
      let partial: SweepReceipt
      try {
        partial = await sweepAtQuit(owner.write.workspaceId)
      } finally {
        chmodSync(admins, mode)
      }
      const stopped = rowOf(partial, managed.workspaceId)
      assert.equal(stopped.outcome, 'review-required', stopped.reason)
      assert.equal(sweepExitCode(partial), 1)

      const later = await sweepAtQuit(owner.write.workspaceId)
      const skipped = rowOf(later, managed.workspaceId)
      assert.deepEqual(
        [skipped.outcome, verdictName(skipped.verdict), skipped.operationId],
        ['review-required', 'retained:release-review', undefined]
      )
      assert.equal(sweepExitCode(later), 0, 'a retained workspace is not an attempt')

      const settled = await lc.release(owner.taskId)
      const removal = settled.find(
        item => item.kind === 'workspace' && item.workspaceId === managed.workspaceId
      )
      assert.equal(removal?.outcome, 'removed', JSON.stringify(removal))
      assert.ok(!git(['worktree', 'list', '--porcelain'], repo).includes(managed.checkout))
    }
  )

  await claim(
    'task artifact directories are classified only for the bound task, survive while reserved, and orphan directories are removed at a closing sweep while links, regular files, symlinked roots and foreign entries are left for review',
    async () => {
      const owner = await reserve(userCheckout('artifacts'))
      const paths = authorityPaths(root)
      const artifacts = taskArtifactsPath(paths, owner.taskId)
      const scoped = {
        checkout: owner.write.checkout,
        authorityRoot: root,
        taskId: owner.taskId,
      }
      const classify = (writeScope: typeof scoped | Omit<typeof scoped, 'taskId'>, path: string) =>
        classifyWriteDestination(writeScope, owner.write.cwd, path)
      let sibling: ReturnType<typeof ready>
      try {
        assert.equal(classify(scoped, join(artifacts, 'pr-body.md')).kind, 'artifact')
        assert.equal(classify(scoped, join(artifacts, 'logs', 'audit.log')).kind, 'artifact')
        assert.equal(
          classify(scoped, join(owner.write.checkout, 'tracked.txt')).kind,
          'workspace',
          'checkout writes keep their classification'
        )
        const { taskId: _omitted, ...withoutTask } = scoped
        for (const [writeScope, path, reason] of [
          [withoutTask, join(artifacts, 'pr-body.md'), 'a scope without a task'],
          [
            scoped,
            join(taskArtifactsPath(paths, newId()), 'pr-body.md'),
            "another task's directory",
          ],
          [scoped, artifacts, 'the directory itself'],
          [scoped, join(paths.artifacts, 'notes.md'), 'the artifacts root'],
          [scoped, join(root, 'authority.sqlite'), 'authority metadata'],
        ] as const) {
          assert.throws(
            () => classify(writeScope, path),
            (cause: unknown) =>
              cause instanceof WorkspaceError && cause.message.includes('Dev private storage'),
            `${reason} is refused`
          )
        }

        mkdirSync(artifacts, { recursive: true })
        writeFileSync(join(artifacts, 'pr-body.md'), 'body\n')
        const live = await sweepAtQuit(owner.write.workspaceId)
        assert.equal(rowOf(live, owner.write.workspaceId).outcome, 'retained')
        assert.ok(
          !live.rows.some(row => row.kind === 'task-artifacts' && row.taskId === owner.taskId),
          'a reserved task keeps its artifacts unreported'
        )
        assert.ok(existsSync(join(artifacts, 'pr-body.md')))
        sibling = ready(await owner.owner.authorize({ kind: 'delegated-write' }))
        assert.equal(sibling.taskId, owner.taskId)
      } finally {
        await owner.owner.close()
      }
      const attached = await lc.attach({
        conversation: conversation(),
        cwd: sibling.checkout,
        selection: { taskId: owner.taskId, workspaceId: sibling.workspaceId },
      })
      try {
        const firstReservationEnds = await sweepAtQuit(owner.write.workspaceId)
        assert.equal(rowOf(firstReservationEnds, owner.write.workspaceId).outcome, 'released')
        assert.equal(rowOf(firstReservationEnds, sibling.workspaceId).outcome, 'retained')
        assert.ok(existsSync(artifacts), 'a remaining reservation retains task artifacts')
        assert.equal(artifactsRowOf(firstReservationEnds, owner.taskId), undefined)
      } finally {
        await attached.close()
      }
      const released = await sweepAtQuit(sibling.workspaceId)
      assert.deepEqual(
        [
          rowOf(released, sibling.workspaceId).outcome,
          verdictName(rowOf(released, sibling.workspaceId).verdict),
        ],
        ['removed', 'nothing-left']
      )
      const artifactsRow = artifactsRowOf(released, owner.taskId)
      assert.equal(artifactsRow?.outcome, 'removed', JSON.stringify(released.rows))
      assert.equal(existsSync(artifacts), false, 'the directory left with the reservation')
      assert.equal(sweepExitCode(released), 0)
      assert.ok(formatSweepReceipt(released).includes(`task artifacts at ${artifacts}`))

      const orphanTask = newId()
      const orphan = taskArtifactsPath(paths, orphanTask)
      mkdirSync(orphan, { recursive: true })
      writeFileSync(join(orphan, 'junk.txt'), 'junk\n')
      writeFileSync(join(paths.artifacts, 'notes.txt'), 'not a task\n')
      const linkedTask = newId()
      const elsewhere = join(sandbox, 'linked-artifacts')
      mkdirSync(elsewhere)
      writeFileSync(join(elsewhere, 'keep.txt'), 'keep\n')
      symlinkSync(elsewhere, taskArtifactsPath(paths, linkedTask))
      const fileTask = newId()
      const fileTaskPath = taskArtifactsPath(paths, fileTask)
      writeFileSync(fileTaskPath, 'regular file at task id\n')
      assert.ok(existsSync(orphan), 'the orphan waits for a later closing sweep')
      const orphans = await sweepAtQuit(owner.write.workspaceId)
      const orphanRow = artifactsRowOf(orphans, orphanTask)
      assert.equal(orphanRow?.outcome, 'removed', JSON.stringify(orphans.rows))
      assert.equal(existsSync(orphan), false)
      const linkedRow = artifactsRowOf(orphans, linkedTask)
      assert.equal(linkedRow?.outcome, 'review-required', JSON.stringify(orphans.rows))
      assert.ok(existsSync(join(elsewhere, 'keep.txt')), 'a link target is never deleted')
      const fileRow = artifactsRowOf(orphans, fileTask)
      assert.equal(fileRow?.outcome, 'review-required', JSON.stringify(orphans.rows))
      assert.equal(readFileSync(fileTaskPath, 'utf8'), 'regular file at task id\n')
      assert.ok(existsSync(join(paths.artifacts, 'notes.txt')), 'a foreign entry stays untouched')
      assert.equal(sweepExitCode(orphans), 1, 'an entry left for review is not a terminal outcome')
      rmSync(taskArtifactsPath(paths, linkedTask))
      rmSync(fileTaskPath)
      const settled = await sweepAtQuit(owner.write.workspaceId)
      assert.ok(
        !settled.rows.some(row => row.kind === 'task-artifacts'),
        JSON.stringify(settled.rows)
      )
      assert.equal(sweepExitCode(settled), 0)

      const symlinkRoot = join(sandbox, 'symlink-artifacts-authority')
      const symlinkRepo = join(sandbox, 'symlink-artifacts-repo')
      mkdirSync(symlinkRepo)
      git(['init', '--quiet', '-b', 'main'], symlinkRepo)
      git(['config', 'user.name', 'Sweep Check'], symlinkRepo)
      git(['config', 'user.email', 'sweep-check@example.invalid'], symlinkRepo)
      writeFileSync(join(symlinkRepo, 'tracked.txt'), 'tracked\n')
      git(['add', '.'], symlinkRepo)
      git(['commit', '--quiet', '-m', 'fixture'], symlinkRepo)
      const symlinkLc = await openLifecycle({ root: symlinkRoot })
      try {
        const symlinkOwner = await symlinkLc.attach({
          conversation: conversation(),
          cwd: symlinkRepo,
        })
        let anchor: ReturnType<typeof ready>
        try {
          anchor = ready(await symlinkOwner.authorize({ kind: 'write' }))
        } finally {
          await symlinkOwner.close()
        }
        const symlinkPaths = authorityPaths(symlinkRoot)
        const outsideArtifacts = join(sandbox, 'outside-artifacts-root')
        const symlinkTask = newId()
        mkdirSync(join(outsideArtifacts, symlinkTask), { recursive: true })
        writeFileSync(join(outsideArtifacts, symlinkTask, 'sentinel.txt'), 'never delete\n')
        symlinkSync(outsideArtifacts, symlinkPaths.artifacts)
        const symlinkSweep = await symlinkLc.sweep({
          moment: 'quit',
          anchorWorkspaceId: anchor.workspaceId,
          delegatedCwds: [],
          occupiedPaths: [],
        })
        const symlinkRow = artifactsRowOf(symlinkSweep, symlinkTask)
        assert.equal(symlinkRow?.outcome, 'review-required', JSON.stringify(symlinkSweep.rows))
        assert.ok(symlinkRow?.reason.includes('symlink'), symlinkRow?.reason)
        assert.equal(sweepExitCode(symlinkSweep), 1)
        assert.equal(
          readFileSync(join(outsideArtifacts, symlinkTask, 'sentinel.txt'), 'utf8'),
          'never delete\n'
        )
      } finally {
        await symlinkLc.close()
      }
    }
  )

  const pendingAllocations = async () =>
    (await lc.inspect({ cwd: repo })).filter(view =>
      view.pending.some(operation => operation.kind === 'allocation')
    )
  const crashedAllocation = async (name: string, fault: ReleaseFault = 'after-git-add') => {
    const checkout = userCheckout(name)
    const owner = await reserve(checkout)
    await owner.owner.close()
    const conv = conversation()
    const childResult = runFaultyChild(
      fault,
      undefined,
      `import { openLifecycle } from ${JSON.stringify(TEST_LIFECYCLE_URL)}
      const lc = await openLifecycle({ root: ${JSON.stringify(root)} })
      try {
        const contender = await lc.attach({ conversation: ${JSON.stringify(conv)}, cwd: ${JSON.stringify(checkout)} })
        await contender.authorize({ kind: 'write' })
      } finally { await lc.close() }`
    )
    assert.equal(childResult.status, FAULT_EXIT_CODE, childResult.stderr)
    const [view, ...others] = await pendingAllocations()
    assert.ok(view !== undefined && others.length === 0)
    const { taskId } = view
    assert.ok(taskId !== undefined)
    return { owner, unfinished: { ...view, taskId } }
  }

  await claim(
    'a worktree allocation interrupted right after Git created the worktree is listed by the sweep at quit as an unresolved transition its task can release, and dev workspace release clears it: the worktree and its Git registration are removed and the pending operation closes',
    async () => {
      const { owner, unfinished } = await crashedAllocation('allocation-crash')
      assert.ok(existsSync(unfinished.path), 'Git created the worktree before the crash')
      assert.ok(git(['worktree', 'list', '--porcelain'], repo).includes(unfinished.path))
      assert.equal(
        agentNextText(unfinished.nextAction),
        `Do not retry or use it; releasing the task also deletes what Git created of it. Once nothing still works in any of the task's checkouts, the user may run dev workspace release ${unfinished.taskId}, which deletes all of that task's managed worktrees and artifacts.`
      )
      const quit = await sweepAtQuit(owner.write.workspaceId)
      const row = rowOf(quit, unfinished.workspaceId)
      assert.ok(
        row.reason.startsWith('Worktree creation did not finish.') &&
          !row.reason.includes('switch'),
        `the receipt names the unfinished creation, not a checkout switch: ${row.reason}`
      )
      assert.deepEqual(
        [row.taskId, row.outcome, verdictName(row.verdict), row.path],
        [unfinished.taskId, 'retained', 'retained:transition-unresolved', unfinished.path]
      )
      assert.ok(
        tasksToRelease(quit).includes(unfinished.taskId),
        'the quit prompt offers the task for release'
      )
      assert.equal(
        quitReleaseExclusion(quit, reservedViews(await lc.inspect({ taskId: unfinished.taskId }))),
        undefined,
        'the confirmation does not exclude the task'
      )
      assert.ok(existsSync(unfinished.path), 'the sweep itself removes nothing of it')

      const released = await lc.release(unfinished.taskId)
      assert.deepEqual(
        released.map(result => [
          result.kind,
          result.kind === 'workspace' ? result.workspaceId : undefined,
          result.outcome,
        ]),
        [['workspace', unfinished.workspaceId, 'removed']],
        JSON.stringify(released)
      )
      assert.equal(releaseExitCode(released), 0)
      assert.equal(existsSync(unfinished.path), false)
      assert.ok(!git(['worktree', 'list', '--porcelain'], repo).includes(unfinished.path))
      assert.deepEqual(await pendingAllocations(), [])
    }
  )

  await claim(
    'a worktree allocation interrupted before it started Git is listed by inspect and quit sweep, creates nothing, and dev workspace release closes it',
    async () => {
      const { owner, unfinished } = await crashedAllocation(
        'allocation-planned',
        'before-allocation-start'
      )
      const [operation] = unfinished.pending
      assert.deepEqual([operation?.kind, operation?.stage], ['allocation', 'intent'])
      assert.equal(
        unfinished.reason,
        `No usable checkout after operation ${operation?.id} (planned).`
      )
      assert.equal(existsSync(unfinished.path), false, 'Git created nothing')
      assert.ok(!git(['worktree', 'list', '--porcelain'], repo).includes(unfinished.path))
      const quit = await sweepAtQuit(owner.write.workspaceId)
      const row = rowOf(quit, unfinished.workspaceId)
      assert.deepEqual(
        [row.taskId, row.outcome, verdictName(row.verdict), row.path],
        [unfinished.taskId, 'retained', 'retained:transition-unresolved', unfinished.path]
      )
      const released = await lc.release(unfinished.taskId)
      assert.deepEqual(
        released.map(result => [
          result.kind,
          result.kind === 'workspace' ? result.workspaceId : undefined,
          result.outcome,
        ]),
        [['workspace', unfinished.workspaceId, 'removed']],
        JSON.stringify(released)
      )
      assert.equal(releaseExitCode(released), 0)
      assert.deepEqual(await pendingAllocations(), [])
    }
  )

  await claim(
    'clearing an unfinished allocation fails and keeps the operation open for retry when its target path is busy or removal is incomplete',
    async () => {
      const busy = await crashedAllocation('allocation-busy')
      const heldGate = acquirePathGates(authorityPaths(root), busy.unfinished.path, 'reader')
      let busyRelease: Awaited<ReturnType<TestLifecycle['release']>>
      try {
        busyRelease = await lc.release(busy.unfinished.taskId)
      } finally {
        releaseGates(heldGate)
      }
      assert.deepEqual(
        busyRelease.map(result => [
          result.kind,
          result.kind === 'workspace' ? result.workspaceId : undefined,
          result.outcome,
        ]),
        [['workspace', busy.unfinished.workspaceId, 'failed']],
        JSON.stringify(busyRelease)
      )
      assert.equal(releaseExitCode(busyRelease), 1)
      assert.ok(existsSync(busy.unfinished.path), 'busy unfinished target path stays')
      assert.equal((await pendingAllocations()).length, 1, 'allocation stays open for retry')
      const busyCleared = await lc.release(busy.unfinished.taskId)
      assert.equal(releaseExitCode(busyCleared), 0)
      assert.equal(existsSync(busy.unfinished.path), false)
      assert.deepEqual(await pendingAllocations(), [])
      await lc.release(busy.owner.taskId)

      const incomplete = await crashedAllocation('allocation-incomplete')
      const parent = dirname(incomplete.unfinished.path)
      const { mode } = statSync(parent)
      chmodSync(parent, 0o500)
      let incompleteRelease: Awaited<ReturnType<TestLifecycle['release']>>
      try {
        incompleteRelease = await lc.release(incomplete.unfinished.taskId)
      } finally {
        chmodSync(parent, mode)
      }
      const failedRow = incompleteRelease.find(
        result =>
          result.kind === 'workspace' && result.workspaceId === incomplete.unfinished.workspaceId
      )
      assert.equal(failedRow?.outcome, 'failed', JSON.stringify(incompleteRelease))
      assert.ok(failedRow?.reason.includes('not cleared'), failedRow?.reason)
      assert.equal(releaseExitCode(incompleteRelease), 1)
      assert.equal((await pendingAllocations()).length, 1, 'incomplete allocation stays open')
      const retried = await lc.release(incomplete.unfinished.taskId)
      assert.equal(releaseExitCode(retried), 0)
      assert.equal(existsSync(incomplete.unfinished.path), false)
      assert.deepEqual(await pendingAllocations(), [])
      await lc.release(incomplete.owner.taskId)
    }
  )

  await claim(
    'releasing an unfinished allocation removes nothing when another task has since taken its target as a checkout: the operation closes and that task keeps its files and reservation',
    async () => {
      const { owner, unfinished } = await crashedAllocation('allocation-adopted')
      const adopter = await lc.attach({ conversation: conversation(), cwd: unfinished.path })
      let adopted: ReturnType<typeof ready>
      try {
        adopted = ready(await adopter.authorize({ kind: 'write' }))
        writeFileSync(join(unfinished.path, 'adopted.txt'), 'work of another task\n')
      } finally {
        await adopter.close()
      }

      const released = await lc.release(unfinished.taskId)
      assert.deepEqual(
        released.map(result => result.outcome),
        ['released'],
        JSON.stringify(released)
      )
      assert.ok(existsSync(join(unfinished.path, 'adopted.txt')), 'the other task keeps its files')
      assert.deepEqual(await pendingAllocations(), [])
      assert.ok(
        (await lc.inspect({ taskId: adopted.taskId })).some(
          view => view.workspaceId === adopted.workspaceId && view.path === unfinished.path
        ),
        'the other task keeps its reservation'
      )
      await lc.release(taskOf(adopted))
      await lc.release(owner.taskId)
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
          'Worker crashes are process-local thread exits, not power loss.',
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
