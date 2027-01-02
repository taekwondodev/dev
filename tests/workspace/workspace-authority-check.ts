import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  renameSync,
  symlinkSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  WorkspaceError,
  type WorkspaceExecution,
  type WorkspaceExecutionFact,
  type WorkspaceGrant,
  type WorkspaceOperation,
} from '../../src/workspace/domain.ts'
import { unsupportedAuthorityStorage, WorkspaceAuthority } from '../../src/workspace/authority.ts'
import { canonicalGitWorkspace } from '../../src/workspace/git.ts'
import { authorityPaths } from '../../src/workspace/authority-root.ts'
import {
  acquirePathGates,
  acquirePathGatesAsync,
  acquireStructureGate,
  acquireStructureGateAsync,
  releaseGates,
} from '../../src/workspace/runtime-coordination.ts'
import { transaction } from '../../src/workspace/sqlite.ts'
import { native } from '../../src/core/native.ts'
import { equalWith } from './workspace-check-support.ts'
import { openLifecycle, type TestAttachment } from './workspace-test-lifecycle.ts'
import {
  endProcessUse,
  expectWorkspaceError,
  findUse,
  inside,
  liveProcess,
  makeAuthorityCheckContext,
  moduleUrl,
  processExecution,
  ready,
  startProcessUse,
} from './workspace-authority-check-support.ts'

const {
  sandbox,
  claim,
  passed,
  repo,
  root,
  git,
  initRepository,
  conversation,
  runChild,
  runKilledChild,
  initPrimaryRepo,
  cleanup,
} = makeAuthorityCheckContext('dev-workspace-authority-check-')

const initializeSeparateRepository = (path: string, common: string) => {
  mkdirSync(path)
  git(['init', '--quiet', '-b', 'main', '--separate-git-dir', common], path)
  git(['config', 'user.name', 'Identity Replacement Test'], path)
  git(['config', 'user.email', 'identity-replacement@example.invalid'], path)
  writeFileSync(join(path, 'tracked.txt'), 'replacement fixture\n')
  git(['add', 'tracked.txt'], path)
  git(['commit', '--quiet', '-m', 'fixture'], path)
}
const authorizeRead = async (
  authorityRoot: string,
  path: string,
  session: ReturnType<typeof conversation>
) => {
  const owner = await openLifecycle({ root: authorityRoot })
  let attachment: TestAttachment | undefined
  try {
    attachment = await owner.attach({ conversation: session, cwd: path })
    return { outcome: (await attachment.authorize({ kind: 'read' })).kind }
  } catch (cause) {
    return {
      outcome: cause instanceof WorkspaceError ? cause.outcome : 'error',
      message: cause instanceof Error ? cause.message : String(cause),
    }
  } finally {
    await attachment?.close()
    await owner.close()
  }
}
const replaceDirectoryWithSymlink = (path: string) => {
  const backup = `${path}.original`
  renameSync(path, backup)
  symlinkSync(backup, path)
}
const foreignExecution = (attemptId: string): WorkspaceExecution => ({
  sessionId: 'delegated-session',
  taskKey: 'foreign',
  attemptId,
  generation: 'foreign',
})
const refusedWithoutCommits = (checkout: string, holder: string | undefined) => ({
  outcome: 'blocked',
  message: `Checkout ${checkout} has no commits to create a worktree from. Another session is writing here or dev cannot confirm it stopped. The call did not run; retry once that session's work is confirmed stopped. ${
    holder === undefined
      ? "Once nothing ended sessions started still works in this repository's pre-existing checkouts, quit dev in this repository to clear their records."
      : `Once nothing still works in any of the task's checkouts, the user may run dev workspace release ${holder}, which deletes all of that task's managed worktrees and artifacts.`
  }`,
})

try {
  const commit = initPrimaryRepo()

  await claim(
    'renaming or moving a registered repository directory keeps it usable at the new path while prior reservations report directory-missing',
    async () => {
      const movedAuthority = join(sandbox, 'moved-repo-authority')
      const originalPath = join(sandbox, 'rs-server')
      const renamedPath = join(sandbox, 'rs-auth')
      initRepository(originalPath, 'tracked.txt', 'rename fixture\n')
      const owner = await openLifecycle({ root: movedAuthority })
      try {
        const beforeMove = await owner.attach({
          conversation: conversation('moved-before'),
          cwd: originalPath,
        })
        const beforeGrant = ready(await beforeMove.authorize({ kind: 'write' }))
        await beforeMove.close()

        renameSync(originalPath, renamedPath)

        const afterMove = await owner.attach({
          conversation: conversation('moved-after'),
          cwd: renamedPath,
        })
        try {
          const afterGrant = ready(await afterMove.authorize({ kind: 'write' }))
          assert.equal(afterGrant.checkout, realpathSync(renamedPath))
          assert.notEqual(afterGrant.repositoryId, beforeGrant.repositoryId)
        } finally {
          await afterMove.close()
        }

        const views = await owner.inspect({})
        const prior = views.find(view => view.workspaceId === beforeGrant.workspaceId)
        assert.ok(prior !== undefined, 'prior reservation remains inspectable for release')
        assert.equal(prior.directoryMissing, true)
      } finally {
        await owner.close()
      }
    }
  )

  await claim(
    'deleting and re-cloning a repository at the same path remains usable without physical-identity refusal',
    async () => {
      const reclonedAuthority = join(sandbox, 'recloned-repo-authority')
      const reclonedPath = join(sandbox, 'recloned-repo')
      initRepository(reclonedPath, 'tracked.txt', 'first clone\n')
      const owner = await openLifecycle({ root: reclonedAuthority })
      try {
        const initial = await owner.attach({
          conversation: conversation('recloned-initial'),
          cwd: reclonedPath,
        })
        ready(await initial.authorize({ kind: 'read' }))
        await initial.close()

        rmSync(reclonedPath, { recursive: true, force: true })
        initRepository(reclonedPath, 'tracked.txt', 'fresh clone\n')

        const fresh = await owner.attach({
          conversation: conversation('recloned-fresh'),
          cwd: reclonedPath,
        })
        try {
          const grant = ready(await fresh.authorize({ kind: 'write' }))
          assert.equal(grant.checkout, realpathSync(reclonedPath))
        } finally {
          await fresh.close()
        }
      } finally {
        await owner.close()
      }
    }
  )

  await claim(
    'checkout, common-directory and Git-admin symlink replacements at unchanged paths still refuse a resumed workspace',
    async () => {
      const checkoutPath = join(sandbox, 'replaced-checkout')
      const checkoutGitDir = join(sandbox, 'replaced-checkout-git')
      const checkoutAuthority = join(sandbox, 'replaced-checkout-authority')
      initializeSeparateRepository(checkoutPath, checkoutGitDir)
      const checkoutConversation = conversation('replaced-checkout')
      assert.deepEqual(await authorizeRead(checkoutAuthority, checkoutPath, checkoutConversation), {
        outcome: 'ready',
      })
      replaceDirectoryWithSymlink(checkoutPath)
      const checkoutResult = await authorizeRead(
        checkoutAuthority,
        checkoutPath,
        checkoutConversation
      )
      equalWith(checkoutResult.outcome, 'review-required', checkoutResult.message)

      const commonPath = join(sandbox, 'replaced-common-checkout')
      const commonGitDir = join(sandbox, 'replaced-common-git')
      const commonAuthority = join(sandbox, 'replaced-common-authority')
      initializeSeparateRepository(commonPath, commonGitDir)
      const commonConversation = conversation('replaced-common')
      assert.deepEqual(await authorizeRead(commonAuthority, commonPath, commonConversation), {
        outcome: 'ready',
      })
      replaceDirectoryWithSymlink(commonGitDir)
      const commonResult = await authorizeRead(commonAuthority, commonPath, commonConversation)
      equalWith(commonResult.outcome, 'review-required', commonResult.message)

      const sourcePath = join(sandbox, 'replaced-admin-source')
      const adminPath = join(sandbox, 'replaced-admin-worktree')
      const adminAuthority = join(sandbox, 'replaced-admin-authority')
      initRepository(sourcePath, 'tracked.txt', 'admin replacement fixture\n')
      git(['worktree', 'add', '--quiet', '--detach', adminPath, 'HEAD'], sourcePath)
      const adminDirectory = git(['rev-parse', '--path-format=absolute', '--git-dir'], adminPath)
      const adminConversation = conversation('replaced-admin')
      assert.deepEqual(await authorizeRead(adminAuthority, adminPath, adminConversation), {
        outcome: 'ready',
      })
      replaceDirectoryWithSymlink(adminDirectory)
      const adminResult = await authorizeRead(adminAuthority, adminPath, adminConversation)
      equalWith(adminResult.outcome, 'review-required', adminResult.message)
    }
  )

  const lifecycle = await openLifecycle({ root })
  const first = await lifecycle.attach({ conversation: conversation('first'), cwd: repo })
  const firstGrant = ready(await first.authorize({ kind: 'write' }))
  assert.equal(firstGrant.origin, 'pre-existing')
  assert.equal(firstGrant.checkout, realpathSync(repo))
  assert.ok(firstGrant.taskId && firstGrant.workspaceId && firstGrant.acquisitionId)
  writeFileSync(join(repo, 'tracked.txt'), 'staged working-tree edit\n')
  git(['add', 'tracked.txt'])
  writeFileSync(join(repo, 'untracked.txt'), 'untracked source data\n')
  writeFileSync(join(repo, 'ignored.txt'), 'ignored source data\n')

  await claim(
    'a reader in a second Node process coexists with the writer and is warned; a same-task duplicate writer is blocked',
    async () => {
      const childReaderConversation = conversation('subprocess-reader')
      const childWriterConversation = conversation('subprocess-writer')
      const subprocessEvidence = JSON.parse(
        await runChild(`
        import { openLifecycle } from ${JSON.stringify(moduleUrl)}
        const lifecycle = await openLifecycle({ root: ${JSON.stringify(root)} })
        const reader = await lifecycle.attach({ conversation: ${JSON.stringify(childReaderConversation)}, cwd: ${JSON.stringify(repo)} })
        const read = await reader.authorize({ kind: 'read' })
        const attemptedWriter = await lifecycle.attach({ conversation: ${JSON.stringify(childWriterConversation)}, cwd: ${JSON.stringify(repo)},
          selection: { taskId: ${JSON.stringify(firstGrant.taskId)}, workspaceId: ${JSON.stringify(firstGrant.workspaceId)} } })
          .then(async attachment => {
            try { await attachment.authorize({ kind: 'write' }); return 'unexpected-ready' }
            catch (error) { return error.outcome ?? 'untyped-error' }
            finally { await attachment.close() }
          }, error => error.outcome ?? 'untyped-error')
        await reader.close()
        await lifecycle.close()
        console.log(JSON.stringify({ readerWarning: read.warning, attemptedWriter }))
      `)
      ) as { readerWarning?: string; attemptedWriter: string }
      assert.match(subprocessEvidence.readerWarning ?? '', /Another session can write here/)
      assert.equal(subprocessEvidence.attemptedWriter, 'blocked')
    }
  )

  const expectedManagedIds = new Set<string>()
  const activeContender = await claim(
    'an active foreign writer isolates a contender into an exact-HEAD worktree without transferring staged, untracked or ignored data; the host callback can reenter attach',
    async () => {
      const activeContenderConversation = conversation('normal-active-contender')
      const contender = await lifecycle.attach({
        conversation: activeContenderConversation,
        cwd: repo,
      })
      const activeDecision = await contender.authorize({ kind: 'write' })
      if (activeDecision.kind !== 'handoff') throw new Error('Contended writer was not isolated')
      const activeTarget = activeDecision.handoff.target
      expectedManagedIds.add(activeTarget.workspaceId)
      assert.equal(activeTarget.origin, 'managed')
      assert.equal(git(['rev-parse', 'HEAD'], activeTarget.checkout), commit)
      let callbackSawBinding = false
      await contender.handoff(activeDecision.handoff, async target => {
        const reentrant = await lifecycle.attach({
          conversation: activeContenderConversation,
          cwd: target.checkout,
          selection: { taskId: target.taskId!, workspaceId: target.workspaceId },
        })
        callbackSawBinding = reentrant.binding.workspaceId === target.workspaceId
        await reentrant.close()
        return 'confirmed'
      })
      assert.equal(callbackSawBinding, true)
      assert.equal(contender.binding.workspaceId, activeTarget.workspaceId)
      assert.equal(contender.binding.cwd, activeTarget.checkout)
      assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'staged working-tree edit\n')
      assert.equal(
        readFileSync(join(activeTarget.checkout, 'tracked.txt'), 'utf8'),
        'committed fixture\n'
      )
      assert.equal(readFileSync(join(repo, 'untracked.txt'), 'utf8'), 'untracked source data\n')
      assert.equal(readFileSync(join(repo, 'ignored.txt'), 'utf8'), 'ignored source data\n')
      assert.equal(existsSync(join(activeTarget.checkout, 'untracked.txt')), false)
      assert.equal(existsSync(join(activeTarget.checkout, 'ignored.txt')), false)
      const dirtySourceStatus = git(['status', '--short', '--ignored'], repo)
      assert.match(dirtySourceStatus, /M  tracked\.txt/)
      assert.match(dirtySourceStatus, /\?\? untracked\.txt/)
      assert.match(dirtySourceStatus, /!! ignored\.txt/)
      return contender
    }
  )

  const concurrentRepo = join(sandbox, 'concurrent-repo')
  const pausedCommit = initRepository(concurrentRepo, 'file.txt', 'fixture\n')
  const provisionProbe = (name: string) => {
    const conversationValue = conversation(name)
    return runChild(`
        import { openLifecycle } from ${JSON.stringify(moduleUrl)}
        const lifecycle = await openLifecycle({ root: ${JSON.stringify(root)} })
        try {
          const attachment = await lifecycle.attach({ conversation: ${JSON.stringify(conversationValue)}, cwd: ${JSON.stringify(concurrentRepo)} })
          const result = await attachment.authorize({ kind: 'read' })
          await attachment.close()
          await lifecycle.close()
          console.log(JSON.stringify({ outcome: 'ready', repositoryId: result.grant.repositoryId, workspaceId: result.grant.workspaceId }))
        } catch (error) {
          await lifecycle.close()
          if (error.outcome !== 'blocked') throw error
          console.log(JSON.stringify({ outcome: 'blocked' }))
        }
      `).then(
      value =>
        JSON.parse(value) as {
          outcome: 'ready' | 'blocked'
          repositoryId?: string
          workspaceId?: string
        }
    )
  }
  await claim(
    'simultaneous cross-process repository provisioning converges on one identity',
    async () => {
      const provisioned = await Promise.all([
        provisionProbe('provision-one'),
        provisionProbe('provision-two'),
      ])
      assert.ok(provisioned.some(result => result.outcome === 'ready'))
      if (provisioned.some(result => result.outcome === 'blocked')) {
        const retryIndex = provisioned.findIndex(result => result.outcome === 'blocked')
        const name = retryIndex === 0 ? 'provision-one' : 'provision-two'
        provisioned[retryIndex] = await provisionProbe(name)
      }
      assert.equal(provisioned[0]?.outcome, 'ready')
      assert.equal(provisioned[1]?.outcome, 'ready')
      assert.equal(provisioned[1]?.repositoryId, provisioned[0]?.repositoryId)
      assert.equal(provisioned[0]?.workspaceId, provisioned[1]?.workspaceId)
    }
  )

  await claim(
    'an unreadable .git directory or an unfinished provisioning workspace row blocks no other repository, and the unreadable repository attaches once readable again',
    async () => {
      const orphanRoot = join(sandbox, 'orphan-provisioning-authority')
      const orphans = await openLifecycle({ root: orphanRoot })
      const settledRepo = join(sandbox, 'orphan-settled-repo')
      const orphanRepo = join(sandbox, 'orphan-repo')
      const midwayRepo = join(sandbox, 'orphan-midway-repo')
      initRepository(settledRepo, 'file.txt', 'settled\n')
      initRepository(orphanRepo, 'file.txt', 'orphan\n')
      initRepository(midwayRepo, 'file.txt', 'midway\n')
      const readIn = async (name: string, cwd: string) => {
        const attachment = await orphans.attach({ conversation: conversation(name), cwd })
        try {
          return ready(await attachment.authorize({ kind: 'read' }))
        } finally {
          await attachment.close()
        }
      }
      try {
        await readIn('orphan-settled-first', settledRepo)
        const orphanGit = join(orphanRepo, '.git')
        chmodSync(orphanGit, 0o000)
        try {
          await assert.rejects(
            () => readIn('orphan-failed', orphanRepo),
            error => error instanceof WorkspaceError && error.outcome === 'blocked'
          )
        } finally {
          chmodSync(orphanGit, 0o700)
        }
        await readIn('orphan-settled-after', settledRepo)
        await readIn('orphan-resumed', orphanRepo)

        const midwayGrant = await readIn('orphan-midway-seed', midwayRepo)
        const db = new DatabaseSync(authorityPaths(orphanRoot).database)
        try {
          const row = db
            .prepare('SELECT payload FROM workspaces WHERE id = ?')
            .get(midwayGrant.workspaceId) as { readonly payload: string }
          const parsed = JSON.parse(row.payload) as Record<string, unknown>
          db.prepare('UPDATE workspaces SET status = ?, payload = ? WHERE id = ?').run(
            'provisioning',
            JSON.stringify({ ...parsed, status: 'provisioning' }),
            midwayGrant.workspaceId
          )
        } finally {
          db.close()
        }
        await expectWorkspaceError(
          readIn('orphan-midway-blocked', midwayRepo),
          'review-required',
          /Worktree creation may be unfinished/
        )
        await readIn('orphan-settled-during-provisioning', settledRepo)
      } finally {
        await orphans.close()
      }
    }
  )

  await claim(
    'a paused foreign reservation isolates a contender into an exact-HEAD worktree',
    async () => {
      const pausedOwner = await lifecycle.attach({
        conversation: conversation('paused-owner'),
        cwd: concurrentRepo,
      })
      ready(await pausedOwner.authorize({ kind: 'write' }))
      await pausedOwner.close()
      const pausedContender = await lifecycle.attach({
        conversation: conversation('paused-contender'),
        cwd: concurrentRepo,
      })
      const pausedDecision = await pausedContender.authorize({ kind: 'write' })
      if (pausedDecision.kind !== 'handoff') throw new Error('Paused reservation was not isolated')
      expectedManagedIds.add(pausedDecision.handoff.target.workspaceId)
      assert.equal(pausedDecision.handoff.target.origin, 'managed')
      assert.equal(git(['rev-parse', 'HEAD'], pausedDecision.handoff.target.checkout), pausedCommit)
      await pausedContender.handoff(pausedDecision.handoff, async () => 'confirmed')
      assert.equal(pausedContender.binding.workspaceId, pausedDecision.handoff.target.workspaceId)
      await pausedContender.close()
    }
  )

  const asks = await openLifecycle({ root: join(sandbox, 'ask-authority') })
  await claim(
    'a write that can ask, in a checkout a resumable task holds, is answered with that task, its head, changed files and last use and records nothing; joining then writes the same checkout for that task under a new acquisition, working separately is the exact-HEAD handoff, and a write that declares nothing isolates as before',
    async () => {
      const askRepo = join(sandbox, 'ask-repo')
      const askCommit = initRepository(askRepo, 'file.txt', 'fixture\n')
      git(['switch', '--quiet', '-c', 'feat/paused'], askRepo)
      writeFileSync(join(askRepo, 'file.txt'), 'changed\n')
      writeFileSync(join(askRepo, 'new.txt'), 'untracked\n')
      const startedAt = Date.now()
      const owner = await asks.attach({
        conversation: conversation('ask-owner'),
        cwd: askRepo,
      })
      const owned = ready(await owner.authorize({ kind: 'write' }))
      await owner.close()
      const recorded = async () => ({
        views: await asks.inspect({ cwd: askRepo }),
        worktrees: git(['worktree', 'list', '--porcelain'], askRepo),
      })
      const before = await recorded()

      const asking = await asks.attach({
        conversation: conversation('ask-joiner'),
        cwd: askRepo,
      })
      const asked = await asking.authorizeWriter({ kind: 'write' }, { kind: 'ask' })
      if (asked.kind !== 'paused') throw new Error(`The asking write was ${asked.kind}`)
      assert.equal(asked.task.taskId, owned.taskId)
      assert.equal(asked.task.workspaceId, owned.workspaceId)
      assert.equal(asked.task.reservationId, owned.reservationId)
      assert.equal(asked.task.path, askRepo)
      assert.deepEqual(asked.task.head, { kind: 'branch', name: 'feat/paused' })
      assert.equal(asked.task.changedFiles, 2)
      assert.ok(
        asked.task.lastUsedAt !== undefined &&
          asked.task.lastUsedAt >= startedAt &&
          asked.task.lastUsedAt <= Date.now(),
        String(asked.task.lastUsedAt)
      )
      assert.deepEqual(await recorded(), before, 'the question recorded nothing')
      assert.equal(asking.binding.taskId, undefined)
      assert.deepEqual(
        await asking.authorizeWriter({ kind: 'write' }, { kind: 'ask' }),
        asked,
        'asking again changes nothing'
      )

      const joined = ready(
        await asking.authorizeWriter(
          { kind: 'write' },
          {
            kind: 'join',
            taskId: asked.task.taskId,
            reservationId: asked.task.reservationId,
            reservationRevision: asked.task.reservationRevision,
          }
        )
      )
      assert.equal(joined.checkout, askRepo)
      assert.equal(joined.origin, 'pre-existing')
      assert.equal(joined.workspaceId, owned.workspaceId)
      assert.equal(joined.taskId, owned.taskId)
      assert.equal(joined.reservationId, owned.reservationId)
      assert.notEqual(joined.acquisitionId, owned.acquisitionId)
      assert.equal(asking.binding.taskId, owned.taskId)
      assert.equal(asking.binding.cwd, askRepo)
      assert.equal((await recorded()).worktrees, before.worktrees, 'joining allocated nothing')
      assert.equal(ready(await asking.authorize({ kind: 'write' })).useId, joined.useId)
      await asking.close()

      const separate = await asks.attach({
        conversation: conversation('ask-separate'),
        cwd: askRepo,
      })
      const again = await separate.authorizeWriter({ kind: 'write' }, { kind: 'ask' })
      if (again.kind !== 'paused') throw new Error(`The second asking write was ${again.kind}`)
      assert.notEqual(again.task.reservationRevision, asked.task.reservationRevision)
      const isolated = await separate.authorize({ kind: 'write' })
      if (isolated.kind !== 'handoff') throw new Error('Working separately did not isolate')
      assert.equal(isolated.handoff.target.origin, 'managed')
      assert.notEqual(isolated.handoff.target.taskId, owned.taskId)
      assert.equal(git(['rev-parse', 'HEAD'], isolated.handoff.target.checkout), askCommit)
      assert.ok(!existsSync(join(isolated.handoff.target.checkout, 'new.txt')))
      await separate.handoff(isolated.handoff, async () => 'confirmed')
      await separate.close()

      const silent = await asks.attach({
        conversation: conversation('ask-silent'),
        cwd: askRepo,
      })
      assert.equal((await silent.authorize({ kind: 'write' })).kind, 'handoff')
      await silent.close()
    }
  )

  await claim(
    'a live or unsettled use of the holder never yields the paused answer, and a join whose reservation was taken or released meanwhile attaches nothing: admission is evaluated afresh',
    async () => {
      const liveRepo = join(sandbox, 'ask-live-repo')
      initRepository(liveRepo, 'file.txt', 'fixture\n')
      const holder = await asks.attach({
        conversation: conversation('ask-live-holder'),
        cwd: liveRepo,
      })
      ready(await holder.authorize({ kind: 'write' }))
      const contender = await asks.attach({
        conversation: conversation('ask-live-contender'),
        cwd: liveRepo,
      })
      const whileLive = await contender.authorizeWriter({ kind: 'write' }, { kind: 'ask' })
      if (whileLive.kind !== 'handoff') throw new Error(`A live holder answered ${whileLive.kind}`)
      await contender.handoff(whileLive.handoff, async () => 'cancelled')
      await contender.close()

      const running = ready(
        await holder.authorize({ kind: 'write', execution: processExecution('ask-unsettled') })
      )
      await startProcessUse(holder, running, processExecution('ask-unsettled'))
      await holder.close()
      const afterUnsettled = await asks.attach({
        conversation: conversation('ask-unsettled-contender'),
        cwd: liveRepo,
      })
      const whileUnsettled = await afterUnsettled.authorizeWriter(
        { kind: 'write' },
        { kind: 'ask' }
      )
      if (whileUnsettled.kind !== 'handoff')
        throw new Error(`An unsettled holder answered ${whileUnsettled.kind}`)
      await afterUnsettled.handoff(whileUnsettled.handoff, async () => 'cancelled')
      await afterUnsettled.close()

      const takenRepo = join(sandbox, 'ask-taken-repo')
      initRepository(takenRepo, 'file.txt', 'fixture\n')
      const takenOwner = await asks.attach({
        conversation: conversation('ask-taken-owner'),
        cwd: takenRepo,
      })
      const takenGrant = ready(await takenOwner.authorize({ kind: 'write' }))
      if (takenGrant.taskId === undefined) throw new Error('The fixture write has no task')
      await takenOwner.close()
      const late = await asks.attach({
        conversation: conversation('ask-taken-late'),
        cwd: takenRepo,
      })
      const question = await late.authorizeWriter({ kind: 'write' }, { kind: 'ask' })
      if (question.kind !== 'paused') throw new Error(`The late write was ${question.kind}`)
      const answer = {
        kind: 'join',
        taskId: question.task.taskId,
        reservationId: question.task.reservationId,
        reservationRevision: question.task.reservationRevision,
      } as const

      const resumer = await asks.attach({
        conversation: conversation('ask-taken-resumer'),
        cwd: takenRepo,
        selection: { taskId: takenGrant.taskId, workspaceId: takenGrant.workspaceId },
      })
      ready(await resumer.authorize({ kind: 'write' }))
      const taken = await late.authorizeWriter({ kind: 'write' }, answer)
      if (taken.kind !== 'handoff') throw new Error(`A taken task answered ${taken.kind}`)
      assert.equal(late.binding.taskId, undefined, 'the join attached nothing')
      await late.handoff(taken.handoff, async () => 'cancelled')
      await resumer.close()

      const repaused = await late.authorizeWriter({ kind: 'write' }, answer)
      if (repaused.kind !== 'paused') throw new Error(`A re-paused task answered ${repaused.kind}`)
      assert.notEqual(repaused.task.reservationRevision, question.task.reservationRevision)
      assert.equal(late.binding.taskId, undefined, 'a stale answer attached nothing')

      assert.ok((await asks.release(takenGrant.taskId)).length > 0)
      const released = ready(await late.authorizeWriter({ kind: 'write' }, answer))
      assert.equal(released.checkout, takenRepo)
      assert.notEqual(released.taskId, takenGrant.taskId, 'the released task was not joined')
      await late.close()
    }
  )

  await claim(
    'a view carries the head of its checkout, the branch when attached and the commit with its subject when detached, for pre-existing and managed workspaces alike, with its last recorded use; a missing directory has no head',
    async () => {
      const headRepo = join(sandbox, 'head-repo')
      const headCommit = initRepository(headRepo, 'file.txt', 'fixture\n')
      const linked = join(sandbox, 'head-linked')
      git(['worktree', 'add', '--quiet', '--detach', linked, 'HEAD'], headRepo)
      const startedAt = Date.now()
      const main = await asks.attach({ conversation: conversation('head-main'), cwd: headRepo })
      const mainGrant = ready(await main.authorize({ kind: 'write' }))
      const managed = ready(await main.authorize({ kind: 'delegated-write' }))
      const detached = await asks.attach({ conversation: conversation('head-linked'), cwd: linked })
      const linkedGrant = ready(await detached.authorize({ kind: 'write' }))
      const branched = await asks.attach({
        conversation: conversation('head-branched'),
        cwd: headRepo,
      })
      const branchedGrant = ready(await branched.authorize({ kind: 'delegated-write' }))
      git(['switch', '--quiet', '-c', 'feat/managed'], branchedGrant.checkout)
      const viewOf = async (workspaceId: string) => {
        const view = (await asks.inspect({ cwd: headRepo })).find(
          candidate => candidate.workspaceId === workspaceId
        )
        if (view === undefined) throw new Error(`No view of workspace ${workspaceId}`)
        return view
      }
      assert.deepEqual((await viewOf(mainGrant.workspaceId)).head, { kind: 'branch', name: 'main' })
      assert.deepEqual((await viewOf(managed.workspaceId)).head, {
        kind: 'detached',
        commit: headCommit,
        subject: 'fixture',
      })
      git(['commit', '--quiet', '--allow-empty', '-m', 'Resume the parser\n\nbody line'], linked)
      const linkedCommit = git(['rev-parse', 'HEAD'], linked)
      assert.deepEqual((await viewOf(linkedGrant.workspaceId)).head, {
        kind: 'detached',
        commit: linkedCommit,
        subject: 'Resume the parser',
      })
      assert.deepEqual((await viewOf(branchedGrant.workspaceId)).head, {
        kind: 'branch',
        name: 'feat/managed',
      })
      for (const grant of [mainGrant, managed, linkedGrant, branchedGrant]) {
        const used = (await viewOf(grant.workspaceId)).lastUsedAt
        assert.ok(used !== undefined && used >= startedAt && used <= Date.now(), String(used))
      }
      assert.deepEqual(
        (await asks.inspect({ taskId: linkedGrant.taskId })).map(view => view.head),
        [{ kind: 'detached', commit: linkedCommit, subject: 'Resume the parser' }],
        'an exact-task inspection carries the same head'
      )
      await detached.close()
      await branched.close()
      await main.close()
      rmSync(linked, { recursive: true, force: true })
      rmSync(managed.checkout, { recursive: true, force: true })
      const gone = await viewOf(linkedGrant.workspaceId)
      assert.equal(gone.directoryMissing, true)
      assert.equal(gone.head, undefined)
      assert.equal((await viewOf(managed.workspaceId)).head, undefined)
      assert.deepEqual((await viewOf(mainGrant.workspaceId)).head, { kind: 'branch', name: 'main' })
    }
  )
  await asks.close()

  await claim(
    'in a repository with no commits a paused foreign reservation does not isolate: the next conversation writes the same checkout under its own task and the release names the admission, and a resumed conversation takes it back; a contender of a live or killed writer is refused with the release command and a delegated writer with the first commit, without a sweep',
    async () => {
      const unbornRepo = join(sandbox, 'unborn-repo')
      mkdirSync(unbornRepo)
      git(['init', '--quiet', '-b', 'main'], unbornRepo)
      const leaving = await lifecycle.attach({
        conversation: conversation('unborn-leaving'),
        cwd: unbornRepo,
      })
      const left = ready(await leaving.authorize({ kind: 'write' }))
      await leaving.close()

      const arriving = await lifecycle.attach({
        conversation: conversation('unborn-arriving'),
        cwd: unbornRepo,
      })
      const taken = ready(await arriving.authorize({ kind: 'write' }))
      assert.equal(taken.checkout, unbornRepo)
      assert.equal(taken.workspaceId, left.workspaceId)
      assert.notEqual(taken.taskId, left.taskId)
      assert.deepEqual(
        (await lifecycle.inspect({ cwd: unbornRepo })).map(view => view.taskId),
        [taken.taskId],
        'the arriving task is the only one reserving the checkout'
      )
      const release = (await lifecycle.inspect({ taskId: left.taskId })).find(
        view => view.workspaceId === left.workspaceId
      )
      assert.equal(release?.outcome, 'released')
      assert.ok(
        release?.reason.startsWith('By allowing a write before the first commit'),
        release?.reason
      )

      const contender = await lifecycle.attach({
        conversation: conversation('unborn-contender'),
        cwd: unbornRepo,
      })
      await assert.rejects(
        contender.authorize({ kind: 'write' }),
        refusedWithoutCommits(unbornRepo, taken.taskId)
      )
      await contender.close()

      await assert.rejects(arriving.authorize({ kind: 'delegated-write' }), {
        message: `Checkout ${unbornRepo} has no commits yet, so no worktree can start from it. Make a first commit there, then retry.`,
      })
      ready(await arriving.authorize({ kind: 'write' }))
      await arriving.close()

      const returning = await lifecycle.attach({
        conversation: conversation('unborn-leaving'),
        cwd: unbornRepo,
      })
      const retaken = ready(await returning.authorize({ kind: 'write' }))
      assert.equal(retaken.taskId, left.taskId, 'a resumed conversation takes it back as its task')
      assert.equal(retaken.checkout, unbornRepo)
      await returning.close()

      await runKilledChild(`
        import { openLifecycle } from ${JSON.stringify(moduleUrl)}
        const lifecycle = await openLifecycle({ root: ${JSON.stringify(root)} })
        const attachment = await lifecycle.attach({ conversation: ${JSON.stringify(conversation('unborn-crashed'))}, cwd: ${JSON.stringify(unbornRepo)} })
        const execution = ${JSON.stringify(processExecution('unborn-crashed'))}
        const run = await attachment.authorize({ kind: 'write', execution })
        await attachment.reportExecution(run.grant, { kind: 'launch-intent', execution })
        process.kill(process.pid, 'SIGKILL')
      `)
      const crashedTask = (await lifecycle.inspect({ cwd: unbornRepo }))[0]?.taskId
      assert.ok(crashedTask !== undefined && crashedTask !== left.taskId)
      const afterCrash = await lifecycle.attach({
        conversation: conversation('unborn-after-crash'),
        cwd: unbornRepo,
      })
      await assert.rejects(
        afterCrash.authorize({ kind: 'write' }),
        refusedWithoutCommits(unbornRepo, crashedTask)
      )
      await afterCrash.close()
      assert.deepEqual(
        (await lifecycle.inspect({ cwd: unbornRepo })).map(view => view.taskId),
        [crashedTask],
        'the run a killed session launched keeps its reservation'
      )
    }
  )

  await claim(
    'a native write into another repository with no commits takes the checkout from a paused foreign reservation, while the next writer is refused with the release command as long as that one lives',
    async () => {
      const home = join(sandbox, 'unborn-foreign-home')
      initRepository(home, 'file.txt', 'fixture\n')
      const unbornForeign = join(sandbox, 'unborn-foreign-repo')
      mkdirSync(unbornForeign)
      git(['init', '--quiet', '-b', 'main'], unbornForeign)
      const scoped = await openLifecycle({ root: join(sandbox, 'unborn-foreign-authority') })
      const writeFrom = async (name: string) => {
        const attachment = await scoped.attach({ conversation: conversation(name), cwd: home })
        return {
          attachment,
          write: () => attachment.authorize({ kind: 'foreign-write', cwd: unbornForeign }),
        }
      }
      const leaving = await writeFrom('unborn-foreign-leaving')
      const left = ready(await leaving.write())
      await leaving.attachment.close()

      const arriving = await writeFrom('unborn-foreign-arriving')
      const taken = ready(await arriving.write())
      assert.equal(taken.checkout, unbornForeign)
      assert.equal(taken.workspaceId, left.workspaceId)
      assert.notEqual(taken.taskId, left.taskId)

      const contender = await writeFrom('unborn-foreign-contender')
      await assert.rejects(contender.write(), refusedWithoutCommits(unbornForeign, taken.taskId))
      await contender.attachment.close()
      await arriving.attachment.close()
      await scoped.close()
    }
  )

  await claim(
    "a worktree allocation that fails after its Git effect started requires review with Git's failure leading the reason: that conversation is refused the same way from then on, the pending operation stays listed, and the conversation can still close",
    async () => {
      const unfinishedRepo = join(sandbox, 'unfinished-allocation-repo')
      initRepository(unfinishedRepo, 'file.txt', 'fixture\n')
      const unfinished = await openLifecycle({ root: join(sandbox, 'unfinished-authority') })
      const owner = await unfinished.attach({
        conversation: conversation('unfinished-owner'),
        cwd: unfinishedRepo,
      })
      ready(await owner.authorize({ kind: 'write' }))
      await owner.close()
      writeFileSync(join(unfinishedRepo, '.git', 'worktrees'), 'not a directory\n')
      const contender = await unfinished.attach({
        conversation: conversation('unfinished-contender'),
        cwd: unfinishedRepo,
      })
      const refusal = await contender.authorize({ kind: 'write' }).then(
        () => assert.fail('the allocation must not succeed'),
        (error: unknown) => error
      )
      assert.ok(refusal instanceof WorkspaceError)
      assert.equal(refusal.outcome, 'review-required')
      const pendingViews = (await unfinished.inspect({ cwd: unfinishedRepo })).filter(
        view => view.pending.length > 0
      )
      const pending = pendingViews.flatMap(view => view.pending)
      const unfinishedTask = pendingViews[0]?.taskId
      assert.ok(unfinishedTask !== undefined)
      assert.deepEqual(
        pending.map(operation => [operation.kind, operation.stage]),
        [['allocation', 'review-required']]
      )
      assert.ok(
        refusal.message.startsWith('Worktree creation did not finish: Git worktree failed: ') &&
          refusal.message.includes(
            "No more operations can start in this session; ask the user to quit it. Once nothing still works in any of the task's checkouts,"
          ) &&
          refusal.message.endsWith(
            `dev workspace release ${unfinishedTask}, which deletes all of that task's managed worktrees and artifacts.`
          ),
        refusal.message
      )
      assert.ok(
        !refusal.message.includes('hint:'),
        `the refusal gives the Git error without advice: ${refusal.message}`
      )
      await assert.rejects(contender.authorize({ kind: 'read' }), {
        outcome: 'review-required',
        message: refusal.message,
      })
      await contender.close()
      rmSync(join(unfinishedRepo, '.git', 'worktrees'))
      const delegating = await unfinished.attach({
        conversation: conversation('unfinished-delegating'),
        cwd: unfinishedRepo,
      })
      const child = ready(await delegating.authorize({ kind: 'delegated-write' }))
      await delegating.close()
      await unfinished.release(child.taskId!)
      assert.equal(
        existsSync(join(child.checkout, '..')),
        false,
        'removing the last worktree of the repository removed their common directory'
      )
      const cleared = await unfinished.release(unfinishedTask)
      assert.deepEqual(
        cleared.map(result => result.outcome),
        ['removed'],
        `release clears an allocation of which Git created nothing, even without that directory: ${JSON.stringify(cleared)}`
      )
      assert.deepEqual(
        (await unfinished.inspect({ cwd: unfinishedRepo })).flatMap(view => view.pending),
        []
      )
      await unfinished.close()
    }
  )

  const { readerOne, readerTwo, delegated, delegatedGrant } = await claim(
    'readers share the live checkout; each delegated writer gets a distinct detached exact-commit worktree',
    async () => {
      const firstReader = await lifecycle.attach({
        conversation: conversation('reader-one'),
        cwd: repo,
      })
      const readerOneResult = await firstReader.authorize({ kind: 'read' })
      assert.equal(readerOneResult.kind, 'ready')
      assert.match(readerOneResult.warning ?? '', /Another session can write here/)
      const secondReader = await lifecycle.attach({
        conversation: conversation('reader-two'),
        cwd: repo,
      })
      assert.equal((await secondReader.authorize({ kind: 'read' })).kind, 'ready')

      const delegating = await lifecycle.attach({
        conversation: conversation('delegated'),
        cwd: repo,
      })
      const [delegatedResult, secondDelegated] = (
        await Promise.all([
          delegating.authorize({ kind: 'delegated-write' }),
          delegating.authorize({ kind: 'delegated-write' }),
        ])
      ).map(ready)
      expectedManagedIds.add(delegatedResult.workspaceId)
      expectedManagedIds.add(secondDelegated.workspaceId)
      assert.equal(delegatedResult.origin, 'managed')
      assert.notEqual(delegatedResult.checkout, firstGrant.checkout)
      assert.equal(git(['rev-parse', 'HEAD'], delegatedResult.checkout), commit)
      assert.notEqual(delegatedResult.workspaceId, firstGrant.workspaceId)
      assert.notEqual(secondDelegated.workspaceId, delegatedResult.workspaceId)
      assert.equal(git(['rev-parse', 'HEAD'], secondDelegated.checkout), commit)
      for (const worktree of [delegatedResult, secondDelegated])
        assert.throws(
          () => acquirePathGates(authorityPaths(root), worktree.checkout, 'writer'),
          /Write lock is busy/,
          'each delegated worktree keeps its writer lock after a sibling worktree is allocated'
        )
      return {
        readerOne: firstReader,
        readerTwo: secondReader,
        delegated: delegating,
        delegatedGrant: delegatedResult,
      }
    }
  )

  const foreignRepo = join(sandbox, 'foreign-repo')
  const foreignCommit = initRepository(foreignRepo, 'foreign.txt', 'foreign fixture\n')
  writeFileSync(join(foreignRepo, 'untracked.txt'), 'dirty foreign data\n')
  const foreignGrant = await claim(
    "a delegated write with a cwd in another checkout allocates a worktree from that checkout's HEAD, registers it and one task per conversation in that repository, copies no dirty file, admits a read-only child on the checkout itself, and refuses directories outside any checkout, inside the authority or inside managed worktrees; process writes and plain reads stay bound",
    async () => {
      const boundBefore = delegated.binding
      const elsewhere = ready(
        await delegated.authorize({
          kind: 'delegated-write',
          cwd: foreignRepo,
          execution: foreignExecution('foreign-one'),
        })
      )
      assert.deepEqual([elsewhere.origin, elsewhere.access], ['managed', 'write'])
      assert.notEqual(elsewhere.repositoryId, delegatedGrant.repositoryId)
      assert.notEqual(elsewhere.taskId, delegatedGrant.taskId)
      assert.ok(inside(root, elsewhere.checkout), elsewhere.checkout)
      assert.equal(elsewhere.cwd, elsewhere.checkout)
      assert.equal(git(['rev-parse', 'HEAD'], elsewhere.checkout), foreignCommit)
      assert.equal(
        readFileSync(join(elsewhere.checkout, 'foreign.txt'), 'utf8'),
        'foreign fixture\n'
      )
      assert.equal(existsSync(join(elsewhere.checkout, 'untracked.txt')), false)
      assert.equal(readFileSync(join(foreignRepo, 'untracked.txt'), 'utf8'), 'dirty foreign data\n')
      assert.deepEqual(delegated.binding, boundBefore, 'the lead stays bound to its own checkout')
      const second = ready(
        await delegated.authorize({ kind: 'delegated-write', cwd: join(foreignRepo, '.') })
      )
      assert.equal(
        second.taskId,
        elsewhere.taskId,
        'one foreign task per conversation and checkout'
      )
      assert.notEqual(second.workspaceId, elsewhere.workspaceId)
      assert.doesNotThrow(
        () => releaseGates(acquirePathGates(authorityPaths(root), foreignRepo, 'removal')),
        'allocating a foreign worktree releases its temporary lock on the source checkout'
      )
      const views = await lifecycle.inspect({ cwd: foreignRepo })
      for (const grant of [elsewhere, second])
        assert.ok(
          views.some(
            view =>
              view.workspaceId === grant.workspaceId &&
              view.repositoryId === grant.repositoryId &&
              view.taskId === grant.taskId &&
              view.origin === 'managed'
          ),
          JSON.stringify(views)
        )
      assert.ok(
        views.some(view => view.path === foreignRepo && view.origin === 'pre-existing'),
        JSON.stringify(views)
      )
      assert.ok(
        !(await lifecycle.inspect({ cwd: repo })).some(
          view => view.workspaceId === elsewhere.workspaceId
        ),
        'the foreign worktree is not recorded in the bound repository'
      )
      const reader = ready(
        await delegated.authorize({
          kind: 'read',
          cwd: foreignRepo,
          execution: foreignExecution('foreign-reader'),
        })
      )
      assert.deepEqual(
        [reader.access, reader.origin, reader.checkout, reader.cwd, reader.taskId],
        ['read', 'pre-existing', foreignRepo, foreignRepo, elsewhere.taskId]
      )
      const plain = join(sandbox, 'not-a-checkout')
      mkdirSync(plain)
      const otherConversationWorktree = activeContender.binding.cwd
      assert.ok(
        inside(root, otherConversationWorktree) &&
          otherConversationWorktree !== elsewhere.checkout &&
          activeContender.binding.conversation.sessionId !==
            delegated.binding.conversation.sessionId,
        'the contender is bound to a managed worktree of another conversation'
      )
      await expectWorkspaceError(
        delegated.authorize({ kind: 'delegated-write', cwd: plain }),
        'invalid',
        /not inside another Git checkout/
      )
      for (const cwd of [root, elsewhere.checkout, otherConversationWorktree])
        await expectWorkspaceError(
          delegated.authorize({ kind: 'delegated-write', cwd }),
          'invalid',
          /dev private storage/
        )
      await expectWorkspaceError(
        delegated.authorize({ kind: 'write', cwd: foreignRepo }),
        'invalid',
        /outside this conversation's checkout/
      )
      await expectWorkspaceError(
        delegated.authorize({ kind: 'read', cwd: foreignRepo }),
        'invalid',
        /outside this conversation's checkout/
      )
      return elsewhere
    }
  )

  await claim(
    "with another task reserving the foreign checkout, a foreign delegation still gets an isolated worktree from that checkout's HEAD and the reserving task's files stay untouched",
    async () => {
      const reserving = await lifecycle.attach({
        conversation: conversation('foreign-owner'),
        cwd: foreignRepo,
      })
      const reservation = ready(await reserving.authorize({ kind: 'write' }))
      assert.equal(reservation.checkout, foreignRepo)
      writeFileSync(join(foreignRepo, 'foreign.txt'), 'owner working-tree edit\n')
      const isolated = ready(
        await delegated.authorize({ kind: 'delegated-write', cwd: foreignRepo })
      )
      assert.equal(isolated.origin, 'managed')
      assert.equal(isolated.taskId, foreignGrant.taskId)
      assert.notEqual(isolated.taskId, reservation.taskId)
      assert.equal(git(['rev-parse', 'HEAD'], isolated.checkout), foreignCommit)
      assert.equal(
        readFileSync(join(isolated.checkout, 'foreign.txt'), 'utf8'),
        'foreign fixture\n'
      )
      assert.equal(
        readFileSync(join(foreignRepo, 'foreign.txt'), 'utf8'),
        'owner working-tree edit\n'
      )
      assert.equal(
        ready(await reserving.authorize({ kind: 'write' })).workspaceId,
        reservation.workspaceId,
        'the reserving writer keeps its checkout'
      )
      await reserving.close()
    }
  )

  await claim(
    "a lead native write into another repository reserves that checkout for the conversation's foreign task without a worktree or handoff, reuses its grant, admits a scoped write within it, and is refused with the delegation remedy while another task reserves the checkout",
    async () => {
      await assert.rejects(
        delegated.authorize({ kind: 'foreign-write', cwd: foreignRepo }),
        error =>
          error instanceof WorkspaceError &&
          error.outcome === 'blocked' &&
          /Another task is keeping .*; delegate the change with work delegate/.test(error.message)
      )
      const leadRepo = join(sandbox, 'lead-write-repo')
      initRepository(leadRepo, 'lead.txt', 'lead fixture\n')
      const boundBefore = delegated.binding
      const grant = ready(await delegated.authorize({ kind: 'foreign-write', cwd: leadRepo }))
      assert.deepEqual(
        [grant.origin, grant.access, grant.checkout, grant.cwd],
        ['pre-existing', 'write', leadRepo, leadRepo]
      )
      assert.notEqual(grant.repositoryId, delegatedGrant.repositoryId)
      assert.ok(grant.reservationId !== undefined && grant.taskId !== undefined)
      assert.deepEqual(delegated.binding, boundBefore, 'the lead stays bound to its own checkout')
      const again = ready(
        await delegated.authorize({ kind: 'foreign-write', cwd: join(leadRepo, '.') })
      )
      assert.equal(again.useId, grant.useId, 'one foreign write grant per checkout')
      const scoped = ready(
        await delegated.authorize({
          kind: 'native-file-write',
          within: grant,
          path: join(leadRepo, 'lead.txt'),
          cwd: leadRepo,
        })
      )
      assert.equal(scoped.path, join(leadRepo, 'lead.txt'))
      await delegated.reportExecution(scoped, { kind: 'operation-started' })
      await delegated.reportExecution(scoped, { kind: 'operation-completed' })
      const views = await lifecycle.inspect({ cwd: leadRepo })
      assert.ok(
        views.every(view => view.origin === 'pre-existing'),
        `no worktree was allocated: ${JSON.stringify(views)}`
      )
      assert.ok(
        views.some(
          view =>
            view.path === leadRepo &&
            view.taskId === grant.taskId &&
            view.reservationId === grant.reservationId
        ),
        JSON.stringify(views)
      )
      await expectWorkspaceError(
        delegated.authorize({ kind: 'foreign-write', cwd: delegated.binding.cwd }),
        'invalid'
      )
    }
  )

  await claim(
    'managed nested native admission requires the caller attachment and a live writer grant; metadata, another managed workspace, forged and read-only callers stay refused with a next step',
    async () => {
      const scoped = await openLifecycle({ root: join(sandbox, 'native-scope-authority') })
      const owner = await scoped.attach({ conversation: conversation('native-scope'), cwd: repo })
      const stranger = await scoped.attach({
        conversation: conversation('native-stranger'),
        cwd: repo,
      })
      try {
        const caller = ready(await owner.authorize({ kind: 'delegated-write' }))
        const other = ready(await owner.authorize({ kind: 'delegated-write' }))
        const reader = ready(await owner.authorize({ kind: 'read' }))
        const nested = join(caller.checkout, 'nested')
        const otherNested = join(other.checkout, 'nested')
        initRepository(nested, 'file.txt', 'nested\n')
        initRepository(otherNested, 'file.txt', 'other nested\n')
        for (const [cwd, grant, reason] of [
          [
            nested,
            undefined,
            /No permission to write in .*Ask the conversation using that checkout/,
          ],
          [
            otherNested,
            caller,
            /No permission to write in .*Ask the conversation using that checkout/,
          ],
          [
            nested,
            reader,
            /No permission to write; ask a conversation or delegated agent with write access/,
          ],
          [caller.checkout, caller, /destination is in the caller's repository.*write the file/],
          [scoped.effect.root, caller, /Dev private storage.*Select a project checkout/],
        ] as const)
          await assert.rejects(
            owner.authorize({
              kind: 'foreign-write',
              cwd,
              ...(grant === undefined ? {} : { caller: grant }),
            }),
            reason
          )
        await assert.rejects(
          stranger.authorize({ kind: 'foreign-write', cwd: nested, caller }),
          /Permission changed; retry from the current checkout/
        )
        await assert.rejects(
          owner.authorize({
            kind: 'foreign-write',
            cwd: otherNested,
            caller: { ...caller, checkout: other.checkout },
          }),
          /No current permission in this conversation/
        )
        const metadata = join(caller.checkout, '.dev', 'coordination')
        mkdirSync(metadata, { recursive: true })
        await assert.rejects(
          owner.authorize({ kind: 'foreign-write', cwd: metadata, caller }),
          /Dev private storage.*Choose a project file/
        )
        await assert.rejects(
          owner.authorize({ kind: 'delegated-write', cwd: nested }),
          /Cannot delegate into dev private storage.*Choose a checkout outside it/
        )
        const execution = processExecution('native-scope-child')
        const unstarted = ready(await owner.authorize({ kind: 'delegated-write', execution }))
        const childNested = join(unstarted.checkout, 'nested')
        initRepository(childNested, 'file.txt', 'child nested\n')
        await assert.rejects(
          owner.authorize({ kind: 'foreign-write', cwd: childNested, caller: unstarted }),
          /Checkout access ended; retry from the current checkout/
        )
        await startProcessUse(owner, unstarted, execution)
        const childGrant = ready(
          await owner.authorize({ kind: 'foreign-write', cwd: childNested, caller: unstarted })
        )
        assert.equal(childGrant.checkout, childNested)
        await endProcessUse(owner, unstarted)
        await assert.rejects(
          owner.authorize({ kind: 'foreign-write', cwd: childNested, caller: unstarted }),
          /Checkout access ended|No current permission in this conversation/
        )
        const admitted = ready(
          await owner.authorize({ kind: 'foreign-write', cwd: nested, caller })
        )
        assert.equal(admitted.checkout, nested)
        assert.equal(admitted.origin, 'pre-existing')
        assert.notEqual(admitted.taskId, caller.taskId)
        assert.equal((await scoped.inspect({ cwd: nested })).length, 1)
      } finally {
        await stranger.close()
        await owner.close()
        await scoped.close()
      }
    }
  )

  await claim(
    'workspace switch refusals distinguish lead-shell recovery from work cancellation, even when a work task is named lead-shell',
    async () => {
      const guidanceRoot = await openLifecycle({ root: join(sandbox, 'guidance-authority') })
      const attachment = await guidanceRoot.attach({
        conversation: conversation('guidance'),
        cwd: repo,
      })
      try {
        const writer = ready(await attachment.authorize({ kind: 'write' }))
        const { taskId } = writer
        assert.ok(taskId, 'the writer has a task to select')
        for (const [taskKey, generation, guidance] of [
          [
            'lead-shell',
            'lead',
            'Wait for it, or ask the user to stop it; work cancel stops only background runs.',
          ],
          [
            'work-task',
            'work-generation',
            'Wait for it to finish, or call work cancel with that id.',
          ],
          [
            'lead-shell',
            'work-generation',
            'Wait for it to finish, or call work cancel with that id.',
          ],
        ]) {
          const execution = { ...processExecution(taskKey), taskKey, generation }
          const use = ready(
            await attachment.authorize({ kind: 'opaque', within: writer, execution })
          )
          await startProcessUse(attachment, use, execution)
          await attachment.reportExecution(use, { kind: 'observed', processes: [liveProcess] })
          await assert.rejects(
            attachment.select({ taskId }),
            error =>
              error instanceof WorkspaceError &&
              error.outcome === 'blocked' &&
              error.message ===
                `Cannot be switched while ${generation === 'lead' ? 'a bash command' : `run ${execution.attemptId}`} may still be running here. ${guidance}`
          )
          await endProcessUse(attachment, use)
        }
        assert.equal((await attachment.select({ taskId })).target.workspaceId, writer.workspaceId)
      } finally {
        await attachment.close()
        await guidanceRoot.close()
      }
    }
  )

  const isolatedAuthorityPath = join(sandbox, 'isolated-authority')
  const isolatedExecution = (attemptId: string) => ({
    sessionId: 'isolated-session',
    taskKey: 'isolated-task',
    attemptId,
    generation: attemptId,
    logs: join(sandbox, `${attemptId}.log`),
  })
  await claim(
    'a process use settles only when never released or after an observed empty family; a started use closed by its host is recorded unknown',
    async () => {
      const isolatedRoot = await openLifecycle({ root: isolatedAuthorityPath })
      assert.deepEqual(await isolatedRoot.inspect({}), [])
      const isolatedAttachment = await isolatedRoot.attach({
        conversation: conversation('isolated-root'),
        cwd: repo,
      })
      const isolatedRead = ready(await isolatedAttachment.authorize({ kind: 'read' }))
      assert.notEqual(isolatedRead.repositoryId, firstGrant.repositoryId)
      const isolatedWrite = ready(await isolatedAttachment.authorize({ kind: 'write' }))
      const failedSpawn = ready(
        await isolatedAttachment.authorize({
          kind: 'write',
          execution: isolatedExecution('failed-spawn'),
        })
      )
      assert.equal(failedSpawn.acquisitionId, isolatedWrite.acquisitionId)
      await isolatedAttachment.reportExecution(failedSpawn, {
        kind: 'launch-failed',
        reason: 'fork error',
      })
      const controlled = ready(
        await isolatedAttachment.authorize({
          kind: 'write',
          execution: isolatedExecution('controlled-exit'),
        })
      )
      await isolatedAttachment.reportExecution(controlled, {
        kind: 'launch-intent',
        execution: isolatedExecution('controlled-exit'),
      })
      await isolatedAttachment.reportExecution(controlled, {
        kind: 'spawned',
        process: { pid: 41002, parent: 40000, group: 41002, birth: 'fixture-birth-2' },
      })
      await isolatedAttachment.reportExecution(controlled, { kind: 'started', tracking: 'process' })
      await expectWorkspaceError(
        isolatedAttachment.reportExecution(controlled, {
          kind: 'quiescent',
          reason: 'process exited, family never observed',
        }),
        'review-required'
      )
      await isolatedAttachment.reportExecution(controlled, {
        kind: 'observed',
        processes: [{ pid: 41004, parent: 41002, group: 41002, birth: 'fixture-descendant' }],
      })
      await expectWorkspaceError(
        isolatedAttachment.reportExecution(controlled, {
          kind: 'quiescent',
          reason: 'a descendant was still observed',
        }),
        'review-required'
      )
      await isolatedAttachment.reportExecution(controlled, { kind: 'observed', processes: [] })
      await isolatedAttachment.reportExecution(controlled, {
        kind: 'quiescent',
        reason: 'process family observed gone',
      })
      const settled = (await isolatedRoot.inspect({ taskId: isolatedWrite.taskId })).flatMap(
        view => view.uses
      )
      assert.equal(settled.find(use => use.id === failedSpawn.useId)?.stage, 'quiescent')
      assert.equal(settled.find(use => use.id === controlled.useId)?.stage, 'quiescent')
      const uncertainAtClose = ready(
        await isolatedAttachment.authorize({
          kind: 'write',
          execution: isolatedExecution('host-close'),
        })
      )
      await isolatedAttachment.reportExecution(uncertainAtClose, {
        kind: 'launch-intent',
        execution: isolatedExecution('host-close'),
      })
      await isolatedAttachment.reportExecution(uncertainAtClose, {
        kind: 'spawned',
        process: { pid: 41003, parent: 40000, group: 41003, birth: 'fixture-birth-3' },
      })
      await isolatedAttachment.reportExecution(uncertainAtClose, {
        kind: 'started',
        tracking: 'process',
      })
      await isolatedAttachment.close()
      const isolatedObservation = await isolatedRoot.inspect({ taskId: isolatedWrite.taskId })
      assert.equal(
        isolatedObservation
          .flatMap(view => view.uses)
          .find(use => use.id === uncertainAtClose.useId)?.stage,
        'unknown'
      )
      await isolatedRoot.close()
    }
  )

  await claim('a checkout whose path contains a newline is refused', async () => {
    const newlineRepo = join(sandbox, 'line\nbreak')
    initRepository(newlineRepo, 'tracked.txt', 'tracked\n')
    const newlineLifecycle = await openLifecycle({ root: join(sandbox, 'newline-authority') })
    try {
      await assert.rejects(
        newlineLifecycle.attach({ conversation: conversation('newline'), cwd: newlineRepo }),
        error =>
          error instanceof WorkspaceError &&
          error.outcome === 'blocked' &&
          error.message.includes('Git checkout paths containing a newline are not supported')
      )
    } finally {
      await newlineLifecycle.close()
    }
  })

  await claim('symlinked authority roots are rejected', async () => {
    const authorityAlias = join(sandbox, 'authority-symlink')
    symlinkSync(isolatedAuthorityPath, authorityAlias, 'dir')
    const aliasInspector = await openLifecycle({ root: authorityAlias })
    try {
      await expectWorkspaceError(
        aliasInspector.inspect({}),
        'unavailable',
        /Dev storage cannot be a symlink/
      )
    } finally {
      await aliasInspector.close()
    }
  })

  await claim(
    'known unsupported authority storage is refused: synchronized folders, network mounts and non-APFS/HFS volumes',
    () => {
      const home = '/Users/fixture'
      const localApfs = { type: 'apfs', local: true, mountPoint: '/System/Volumes/Data' }
      const storage = (path: string, filesystem = localApfs) =>
        unsupportedAuthorityStorage({ path, home, filesystem })
      assert.equal(
        storage(`${home}/Library/Application Support/dev/workspace-authority`),
        undefined
      )
      assert.match(
        storage(`${home}/Library/Mobile Documents/com~apple~CloudDocs/a`) ?? '',
        /synced folder/
      )
      assert.match(storage(`${home}/Library/CloudStorage/Dropbox/authority`) ?? '', /synced folder/)
      assert.equal(
        storage('/Volumes/HFS/authority', { type: 'hfs', local: true, mountPoint: '/Volumes/HFS' }),
        undefined
      )
      assert.match(
        storage('/Volumes/Shared Work/authority', {
          type: 'smbfs',
          local: false,
          mountPoint: '/Volumes/Shared Work',
        }) ?? '',
        /local storage.*smbfs/
      )
      assert.match(
        storage('/Volumes/USB/authority', {
          type: 'exfat',
          local: true,
          mountPoint: '/Volumes/USB',
        }) ?? '',
        /does not support exfat/
      )
    }
  )

  const execution = {
    sessionId: 'session-first',
    taskKey: 'task-first',
    attemptId: 'attempt-1',
    generation: 'generation-1',
    logs: join(sandbox, 'logs-first'),
  }
  const executionGrant = ready(await first.authorize({ kind: 'write', execution }))
  await claim(
    "a child's validation accepts the parent's live grant and refuses a malformed grant as invalid and a moved, cross-namespace, or symlink-replaced cwd grant for review",
    async () => {
      assert.notEqual(executionGrant.useId, firstGrant.useId)
      assert.equal(executionGrant.acquisitionId, firstGrant.acquisitionId)
      await lifecycle.validate(executionGrant)
      await expectWorkspaceError(
        lifecycle.validate({ ...executionGrant, cwd: sandbox }),
        'review-required',
        /outside the permitted checkout/
      )
      await expectWorkspaceError(
        lifecycle.validate({
          ...firstGrant,
          workspaceId: 'not-a-uuid',
        } as unknown as WorkspaceGrant),
        'invalid',
        /checkout permission/
      )

      const otherAuthority = await openLifecycle({
        root: join(sandbox, 'other-validate-authority'),
      })
      try {
        const otherAttachment = await otherAuthority.attach({
          conversation: conversation('other-validate'),
          cwd: repo,
        })
        try {
          const otherGrant = ready(await otherAttachment.authorize({ kind: 'read' }))
          await expectWorkspaceError(
            lifecycle.validate(otherGrant),
            'review-required',
            /does not match dev storage/
          )
        } finally {
          await otherAttachment.close()
        }
      } finally {
        await otherAuthority.close()
      }

      const validateSub = join(repo, 'validate-sub')
      const validateSubBackup = `${validateSub}.backup`
      mkdirSync(validateSub)
      const subAttachment = await lifecycle.attach({
        conversation: conversation('validate-sub'),
        cwd: validateSub,
      })
      try {
        const subGrant = ready(await subAttachment.authorize({ kind: 'read' }))
        assert.equal(subGrant.cwd, validateSub)
        await lifecycle.validate(subGrant)
        renameSync(validateSub, validateSubBackup)
        symlinkSync(validateSubBackup, validateSub)
        await expectWorkspaceError(
          lifecycle.validate(subGrant),
          'review-required',
          /does not match the permitted path|unavailable/
        )
      } finally {
        await subAttachment.close()
        rmSync(validateSub, { recursive: true, force: true })
        rmSync(validateSubBackup, { recursive: true, force: true })
      }
    }
  )

  await claim(
    'an unknown process use absorbs every later observation and quiescence report',
    async () => {
      await expectWorkspaceError(
        first.reportExecution(executionGrant, {
          kind: 'surprise',
        } as unknown as WorkspaceExecutionFact),
        'invalid'
      )
      await first.reportExecution(executionGrant, { kind: 'launch-intent', execution })
      await first.reportExecution(executionGrant, {
        kind: 'spawned',
        process: { pid: 41001, parent: 40000, group: 41001, birth: 'fixture-birth-1' },
      })
      await first.reportExecution(executionGrant, { kind: 'started', tracking: 'process' })
      await first.reportExecution(executionGrant, {
        kind: 'unknown',
        reason: 'observation-lost',
      })
      await expectWorkspaceError(
        first.reportExecution(executionGrant, { kind: 'observed', processes: [] }),
        'review-required'
      )
      await expectWorkspaceError(
        first.reportExecution(executionGrant, { kind: 'quiescent', reason: 'empty-process-list' }),
        'review-required'
      )
      assert.equal((await findUse(lifecycle, executionGrant.useId))?.stage, 'unknown')
    }
  )

  await claim(
    'an unknown use blocks its checkout, isolating a contender instead of admitting it; inspection is read-only',
    async () => {
      const beforeClose = await lifecycle.inspect({ taskId: firstGrant.taskId })
      assert.ok(
        beforeClose.some(
          view => view.workspaceId === firstGrant.workspaceId && view.outcome === 'blocked'
        )
      )
      const unresolvedContender = await lifecycle.attach({
        conversation: conversation('uncertain-effect-contender'),
        cwd: repo,
      })
      const unresolvedDecision = await unresolvedContender.authorize({ kind: 'write' })
      if (unresolvedDecision.kind !== 'handoff')
        throw new Error('A writer contending with an unknown use was not isolated')
      expectedManagedIds.add(unresolvedDecision.handoff.target.workspaceId)
      assert.equal(git(['rev-parse', 'HEAD'], unresolvedDecision.handoff.target.checkout), commit)
      await unresolvedContender.handoff(unresolvedDecision.handoff, async () => 'cancelled')
      await unresolvedContender.close()
      assert.deepEqual(await lifecycle.inspect({ taskId: firstGrant.taskId }), beforeClose)
    }
  )
  await Promise.all([
    first.close(),
    readerOne.close(),
    readerTwo.close(),
    delegated.close(),
    activeContender.close(),
  ])
  await lifecycle.close()

  await claim(
    'uncertainty and reservations survive close/reopen; a new conversation does not auto-select a task; resume requires an exact selection and a fresh acquisition; a pending handoff reopens only at its target',
    async () => {
      const reopened = await openLifecycle({ root })
      const afterRestart = await reopened.inspect({ taskId: firstGrant.taskId })
      assert.ok(
        afterRestart.some(
          view => view.workspaceId === firstGrant.workspaceId && view.outcome === 'blocked'
        )
      )
      const retained = await reopened.inspect({ taskId: delegatedGrant.taskId })
      assert.ok(
        retained.some(
          view => view.workspaceId === delegatedGrant.workspaceId && view.outcome === 'paused'
        )
      )
      const freshSession = await reopened.attach({
        conversation: conversation('fresh-session'),
        cwd: repo,
      })
      assert.equal(freshSession.binding.workspaceId, firstGrant.workspaceId)
      assert.notEqual(freshSession.binding.workspaceId, delegatedGrant.workspaceId)
      await freshSession.close()
      await expectWorkspaceError(
        reopened.attach({
          conversation: conversation('first'),
          cwd: repo,
          selection: { taskId: firstGrant.taskId!, workspaceId: firstGrant.workspaceId },
        }),
        'blocked'
      )
      const resumed = await reopened.attach({
        conversation: conversation('delegated'),
        cwd: repo,
        selection: {
          taskId: delegatedGrant.taskId!,
          workspaceId: delegatedGrant.workspaceId,
        },
      })
      await expectWorkspaceError(
        reopened.attach({
          conversation: conversation('delegated'),
          cwd: repo,
          selection: {
            taskId: firstGrant.taskId!,
            workspaceId: firstGrant.workspaceId,
          },
        }),
        'review-required',
        /already works in another checkout/
      )
      const resumedGrant = ready(await resumed.authorize({ kind: 'write' }))
      assert.equal(resumedGrant.workspaceId, delegatedGrant.workspaceId)
      assert.equal(resumedGrant.checkout, delegatedGrant.checkout)
      assert.notEqual(resumedGrant.acquisitionId, delegatedGrant.acquisitionId)
      await expectWorkspaceError(reopened.validate(delegatedGrant), 'review-required')
      await resumed.close()
      const handoffSession = await reopened.attach({
        conversation: conversation('handoff-session'),
        cwd: repo,
      })
      const transition = await handoffSession.select({
        taskId: delegatedGrant.taskId!,
        workspaceId: delegatedGrant.workspaceId,
      })
      assert.equal(
        transition.reason,
        'Using the selected checkout and its files. Nothing is copied'
      )
      await handoffSession.close()
      await expectWorkspaceError(
        reopened.attach({
          conversation: conversation('handoff-session'),
          cwd: repo,
        }),
        'review-required',
        /can only reopen its selected destination/
      )
      await expectWorkspaceError(
        reopened.attach({
          conversation: conversation('handoff-session'),
          cwd: transition.target.checkout,
          selection: {
            taskId: firstGrant.taskId!,
            workspaceId: firstGrant.workspaceId,
          },
        }),
        'review-required',
        /can only reopen its selected destination/
      )
      const reopenedHandoff = await reopened.attach({
        conversation: conversation('handoff-session'),
        cwd: transition.target.checkout,
        selection: {
          taskId: transition.target.taskId!,
          workspaceId: transition.target.workspaceId,
        },
      })
      assert.equal(reopenedHandoff.binding.workspaceId, transition.target.workspaceId)
      await reopenedHandoff.handoff(transition, async () => 'confirmed')
      assert.equal(reopenedHandoff.binding.workspaceId, delegatedGrant.workspaceId)
      await reopenedHandoff.close()
      const observedManagedIds = (await reopened.inspect({}))
        .filter(
          view => view.origin === 'managed' && view.repositoryId !== foreignGrant.repositoryId
        )
        .map(view => view.workspaceId)
        .toSorted()
      assert.deepEqual(observedManagedIds, [...expectedManagedIds].toSorted())
      await reopened.close()
    }
  )

  await claim('corrupt use and catalog payloads are reported, not reinitialized', async () => {
    const corruptLifecycle = await openLifecycle({ root: join(sandbox, 'corrupt-authority') })
    const corruptAttachment = await corruptLifecycle.attach({
      conversation: conversation('corrupt'),
      cwd: repo,
    })
    const corruptGrant = ready(await corruptAttachment.authorize({ kind: 'read' }))
    const dbPath = join(sandbox, 'corrupt-authority', 'authority.sqlite')
    await corruptAttachment.close()
    await corruptLifecycle.close()
    const db = new DatabaseSync(dbPath)
    let originalUsePayload = ''
    try {
      const payload = db
        .prepare('SELECT payload FROM uses WHERE id=?')
        .get(corruptGrant.useId)?.payload
      if (typeof payload !== 'string') throw new Error('Corruption fixture use payload missing')
      originalUsePayload = payload
      db.prepare('UPDATE uses SET payload=? WHERE id=?').run('[]', corruptGrant.useId)
    } finally {
      db.close()
    }
    const corruptInspector = await openLifecycle({ root: join(sandbox, 'corrupt-authority') })
    await expectWorkspaceError(corruptInspector.inspect({}), 'review-required')
    await corruptInspector.close()
    const repairedDb = new DatabaseSync(dbPath)
    repairedDb
      .prepare('UPDATE uses SET payload=? WHERE id=?')
      .run(originalUsePayload, corruptGrant.useId)
    repairedDb
      .prepare('UPDATE repositories SET payload=? WHERE id=?')
      .run('[]', corruptGrant.repositoryId)
    repairedDb.close()
    const corruptRepoInspector = await openLifecycle({
      root: join(sandbox, 'corrupt-authority'),
    })
    await expectWorkspaceError(corruptRepoInspector.inspect({}), 'review-required')
    await corruptRepoInspector.close()
  })

  await claim(
    'a retained authority connection does not outlive its database file: a moved database is refused, and restoring it admits again',
    async () => {
      const dbRoot = join(sandbox, 'retained-db-authority')
      const dbLifecycle = await openLifecycle({ root: dbRoot })
      const attachment = await dbLifecycle.attach({
        conversation: conversation('retained-db'),
        cwd: repo,
      })
      try {
        ready(await attachment.authorize({ kind: 'read' }))
        const dbPath = join(dbRoot, 'authority.sqlite')
        const moved = `${dbPath}.moved`
        renameSync(dbPath, moved)
        try {
          await expectWorkspaceError(attachment.authorize({ kind: 'read' }), 'unavailable')
        } finally {
          renameSync(moved, dbPath)
        }
        ready(await attachment.authorize({ kind: 'read' }))
      } finally {
        await attachment.close()
        await dbLifecycle.close()
      }
    }
  )

  await claim(
    'the authority reuses its SQLite connection across operations and drops a connection whose file moved',
    () => {
      const authority = new WorkspaceAuthority(join(sandbox, 'retained-reuse-authority'))
      const { close } = DatabaseSync.prototype
      let closes = 0
      DatabaseSync.prototype.close = function (this: DatabaseSync) {
        closes += 1
        close.call(this)
      }
      try {
        authority.registerRepository(canonicalGitWorkspace(repo))
        const registered = closes
        for (let operation = 0; operation < 3; operation += 1) {
          assert.equal(authority.listRepositories().length, 1)
          authority.inDb(db => db.prepare('SELECT count(*) AS uses FROM uses').get())
        }
        assert.equal(closes, registered, 'later operations reuse the retained connection')
        const { database } = authority.paths
        renameSync(database, `${database}.moved`)
        try {
          assert.throws(
            () => authority.listRepositories(),
            (cause: unknown) => cause instanceof WorkspaceError && cause.outcome === 'unavailable'
          )
        } finally {
          renameSync(`${database}.moved`, database)
        }
        assert.ok(closes > registered, 'the connection to the moved database was closed')
        assert.equal(authority.listRepositories().length, 1)
      } finally {
        DatabaseSync.prototype.close = close
        authority.close()
      }
    }
  )

  const failureRepo = join(sandbox, 'failure-repo')
  initRepository(failureRepo, 'file.txt', 'durable failure fixture\n')

  await claim(
    'an in-process lifecycle closes cleanly and preserves durable authorized uses across reopen',
    async () => {
      const reopenRoot = join(sandbox, 'reopen-authority')
      const firstLifecycle = await openLifecycle({ root: reopenRoot })
      const firstAttachment = await firstLifecycle.attach({
        conversation: conversation('reopen-owner'),
        cwd: failureRepo,
      })
      const grant = ready(await firstAttachment.authorize({ kind: 'write' }))
      await firstLifecycle.close()
      await expectWorkspaceError(firstLifecycle.inspect({}), 'unavailable')
      const recovery = await openLifecycle({ root: reopenRoot })
      assert.equal((await findUse(recovery, grant.useId))?.stage, 'quiescent')
      await recovery.close()
    }
  )

  const scopedRepo = join(sandbox, 'scoped-repo')
  const linkedRepo = join(sandbox, 'linked-repo')
  const scopedCommit = initRepository(scopedRepo, 'tracked.txt', 'before scoped operation\n')
  git(['worktree', 'add', '--quiet', '-b', 'linked-scope', linkedRepo, scopedCommit], scopedRepo)

  const scopedRoot = join(sandbox, 'scoped-authority')
  const scopedLifecycle = await openLifecycle({ root: scopedRoot })
  const scopedPrimary = await scopedLifecycle.attach({
    conversation: conversation('scoped-primary'),
    cwd: scopedRepo,
  })
  const scopedSibling = await scopedLifecycle.attach({
    conversation: conversation('scoped-sibling'),
    cwd: linkedRepo,
  })
  const primaryGrant = ready(await scopedPrimary.authorize({ kind: 'write' }))
  const siblingGrant = ready(await scopedSibling.authorize({ kind: 'write' }))
  assert.notEqual(primaryGrant.workspaceId, siblingGrant.workspaceId)
  assert.equal(primaryGrant.repositoryId, siblingGrant.repositoryId)

  const nativeWrite = ready(
    await scopedPrimary.authorize({
      kind: 'native-file-write',
      within: primaryGrant,
      path: 'tracked.txt',
    })
  )
  await scopedPrimary.reportExecution(nativeWrite, { kind: 'operation-started' })
  await claim(
    'a live native write in one worktree fences neither a shell nor an allocation in a linked worktree of the same repository',
    async () => {
      assert.equal((await findUse(scopedLifecycle, nativeWrite.useId))?.stage, 'operation-started')
      const siblingShellExecution = processExecution('sibling-shell')
      const siblingShell = ready(
        await scopedSibling.authorize({
          kind: 'opaque',
          within: siblingGrant,
          execution: siblingShellExecution,
        })
      )
      await startProcessUse(scopedSibling, siblingShell, siblingShellExecution)
      const concurrentAllocation = ready(await scopedSibling.authorize({ kind: 'delegated-write' }))
      assert.equal(concurrentAllocation.origin, 'managed')
      assert.equal(git(['rev-parse', 'HEAD'], concurrentAllocation.checkout), scopedCommit)
      await endProcessUse(scopedSibling, siblingShell)
    }
  )

  await claim(
    'native operations record exact start/completion facts, and a stale report cannot release a later use',
    async () => {
      await expectWorkspaceError(
        scopedPrimary.reportExecution(nativeWrite, { kind: 'operation-started' }),
        'review-required'
      )
      writeFileSync(join(scopedRepo, 'tracked.txt'), 'exact admitted native edit\n')
      await scopedPrimary.reportExecution(nativeWrite, { kind: 'operation-completed' })
      await expectWorkspaceError(
        scopedPrimary.reportExecution(nativeWrite, { kind: 'operation-started' }),
        'review-required'
      )
      const laterNativeWrite = ready(
        await scopedPrimary.authorize({
          kind: 'native-file-write',
          within: primaryGrant,
          path: 'tracked.txt',
        })
      )
      assert.notEqual(laterNativeWrite.useId, nativeWrite.useId)
      await scopedPrimary.reportExecution(laterNativeWrite, { kind: 'operation-started' })
      await expectWorkspaceError(
        scopedPrimary.reportExecution(nativeWrite, {
          kind: 'unknown',
          reason: 'stale-report-must-not-affect-later-use',
        }),
        'review-required'
      )
      assert.equal(
        (await findUse(scopedLifecycle, laterNativeWrite.useId))?.stage,
        'operation-started'
      )
      await scopedPrimary.reportExecution(laterNativeWrite, { kind: 'operation-completed' })
      const completedNative = await findUse(scopedLifecycle, nativeWrite.useId)
      assert.equal(completedNative?.stage, 'quiescent')
      assert.equal(completedNative?.path, join(scopedRepo, 'tracked.txt'))
    }
  )

  await claim(
    'a write admission continued into a scoped operation answers in one request with the writer grant and the scoped use a separate request would record, and returns a scoped refusal as an outcome while the writer stays ready',
    async () => {
      const comparable = async (useId: string) => {
        const use = await findUse(scopedLifecycle, useId)
        assert.ok(use !== undefined)
        const { id: _id, ...rest } = use
        return rest
      }
      const continued = await scopedPrimary.authorize({
        kind: 'write',
        scoped: { kind: 'native-file-write', path: 'tracked.txt' },
      })
      assert.equal(continued.kind, 'ready')
      if (continued.kind !== 'ready') return
      assert.deepEqual(continued.grant, primaryGrant, 'the writer grant is the one already held')
      assert.equal(continued.scoped?.kind, 'ready')
      if (continued.scoped?.kind !== 'ready') return
      const separate = ready(
        await scopedPrimary.authorize({
          kind: 'native-file-write',
          within: primaryGrant,
          path: 'tracked.txt',
        })
      )
      const { useId: continuedUse, ...continuedGrant } = continued.scoped.grant
      const { useId: separateUse, ...separateGrant } = separate
      assert.notEqual(continuedUse, separateUse)
      assert.deepEqual(continuedGrant, separateGrant)
      assert.deepEqual(await comparable(continuedUse), await comparable(separateUse))
      for (const grant of [continued.scoped.grant, separate]) {
        await scopedPrimary.reportExecution(grant, { kind: 'operation-started' })
        await scopedPrimary.reportExecution(grant, { kind: 'operation-completed' })
        assert.equal((await findUse(scopedLifecycle, grant.useId))?.stage, 'quiescent')
      }

      const outside = { kind: 'native-file-write', path: '../outside.txt' } as const
      const separateRefusal = await scopedPrimary
        .authorize({ ...outside, within: primaryGrant })
        .then(
          () => undefined,
          (cause: unknown) => cause
        )
      assert.ok(separateRefusal instanceof WorkspaceError)
      const refused = await scopedPrimary.authorize({ kind: 'write', scoped: outside })
      assert.equal(refused.kind, 'ready')
      if (refused.kind !== 'ready') return
      assert.deepEqual(refused.grant, primaryGrant, 'the writer stays ready')
      assert.deepEqual(refused.scoped, {
        kind: 'refused',
        outcome: separateRefusal.outcome,
        message: separateRefusal.message,
      })

      const shell = await scopedPrimary.authorize({
        kind: 'write',
        scoped: { kind: 'opaque', execution: processExecution('continued-shell') },
      })
      assert.equal(shell.kind, 'ready')
      if (shell.kind !== 'ready' || shell.scoped?.kind !== 'ready') {
        assert.fail('the opaque continuation was not admitted')
      }
      const shellUse = await findUse(scopedLifecycle, shell.scoped.grant.useId)
      assert.equal(shellUse?.effect, 'opaque')
      assert.equal(shellUse?.stage, 'authorized')
      await scopedPrimary.reportExecution(shell.scoped.grant, {
        kind: 'launch-failed',
        reason: 'the check launches nothing',
      })
      const unscoped = await scopedPrimary.authorize({ kind: 'write' })
      assert.equal(unscoped.kind === 'ready' ? unscoped.scoped : 'not ready', undefined)
    }
  )

  await claim(
    'scoped operations are admitted only within an ordinary grant, and the worker refuses a shell without process identity or a relative cwd and keeps serving',
    async () => {
      const nativeInsideNative = ready(
        await scopedPrimary.authorize({
          kind: 'native-file-write',
          within: primaryGrant,
          path: 'outer.txt',
        })
      )
      await expectWorkspaceError(
        scopedPrimary.authorize({
          kind: 'native-file-write',
          within: nativeInsideNative,
          path: 'inner.txt',
        }),
        'invalid'
      )
      await scopedPrimary.reportExecution(nativeInsideNative, { kind: 'operation-completed' })
      const primaryExecution = processExecution('primary-agent')
      const primaryAgent = ready(
        await scopedPrimary.authorize({ kind: 'write', execution: primaryExecution })
      )
      await expectWorkspaceError(
        scopedPrimary.authorize({
          kind: 'opaque',
          within: primaryAgent,
          execution: processExecution('nested-in-agent'),
        }),
        'invalid'
      )
      await scopedPrimary.reportExecution(primaryAgent, {
        kind: 'launch-failed',
        reason: 'not launched',
      })
      await expectWorkspaceError(
        scopedPrimary.authorize({
          kind: 'opaque',
          within: primaryGrant,
        } as unknown as WorkspaceOperation),
        'invalid'
      )
      await expectWorkspaceError(
        scopedPrimary.authorize({ kind: 'read', cwd: 'tracked' }),
        'invalid'
      )
      assert.equal((await scopedPrimary.authorize({ kind: 'read' })).kind, 'ready')
    }
  )

  const primaryShell = await claim(
    'the checkout writer keeps its grant, native writes and readers beside its own live shell, and may run concurrent shells',
    async () => {
      const primaryShellExecution = processExecution('primary-shell')
      const shell = ready(
        await scopedPrimary.authorize({
          kind: 'opaque',
          within: primaryGrant,
          execution: primaryShellExecution,
        })
      )
      assert.equal(
        ready(await scopedPrimary.authorize({ kind: 'write' })).useId,
        primaryGrant.useId
      )
      const besideShell = ready(
        await scopedPrimary.authorize({
          kind: 'native-file-write',
          within: primaryGrant,
          path: 'tracked.txt',
        })
      )
      await scopedPrimary.reportExecution(besideShell, { kind: 'operation-started' })
      await scopedPrimary.reportExecution(besideShell, { kind: 'operation-completed' })
      const ownRead = await scopedPrimary.authorize({ kind: 'read' })
      assert.equal(ownRead.kind === 'ready' ? ownRead.warning : 'handoff', undefined)
      const shellReader = await scopedLifecycle.attach({
        conversation: conversation('shell-reader'),
        cwd: scopedRepo,
      })
      const shellReaderResult = await shellReader.authorize({ kind: 'read' })
      assert.equal(shellReaderResult.kind, 'ready')
      assert.match(
        shellReaderResult.kind === 'ready' ? (shellReaderResult.warning ?? '') : '',
        /Another session can write here/
      )
      await shellReader.close()
      await startProcessUse(scopedPrimary, shell, primaryShellExecution)
      const secondShellExecution = processExecution('second-primary-shell')
      const secondShell = ready(
        await scopedPrimary.authorize({
          kind: 'opaque',
          within: primaryGrant,
          execution: secondShellExecution,
        })
      )
      await startProcessUse(scopedPrimary, secondShell, secondShellExecution)
      await endProcessUse(scopedPrimary, secondShell)
      await scopedPrimary.reportExecution(shell, {
        kind: 'unknown',
        reason: 'test-shell-observation-lost',
      })
      await expectWorkspaceError(
        scopedPrimary.reportExecution(shell, { kind: 'observed', processes: [] }),
        'review-required'
      )
      return shell
    }
  )
  await scopedPrimary.close()
  await scopedSibling.close()
  await scopedLifecycle.close()

  await claim(
    'an unknown shell survives reopen and blocks only its own checkout: a contender there is isolated, while a linked worktree resumes, runs a shell and allocates',
    async () => {
      const scopedRecovery = await openLifecycle({ root: scopedRoot })
      const unknownShell = await findUse(scopedRecovery, primaryShell.useId)
      assert.equal(unknownShell?.stage, 'unknown')
      assert.equal(unknownShell?.reason, 'test-shell-observation-lost')
      const shellContender = await scopedRecovery.attach({
        conversation: conversation('shell-contender'),
        cwd: scopedRepo,
      })
      const shellContention = await shellContender.authorize({ kind: 'write' })
      if (shellContention.kind !== 'handoff')
        throw new Error('A writer contending with an unknown shell was not isolated')
      assert.equal(
        git(['rev-parse', 'HEAD'], shellContention.handoff.target.checkout),
        scopedCommit
      )
      await shellContender.handoff(shellContention.handoff, async () => 'cancelled')
      await shellContender.close()
      const linkedResume = await scopedRecovery.attach({
        conversation: conversation('linked-resume'),
        cwd: linkedRepo,
        selection: { taskId: siblingGrant.taskId!, workspaceId: siblingGrant.workspaceId },
      })
      const linkedWrite = ready(await linkedResume.authorize({ kind: 'write' }))
      const linkedShellExecution = processExecution('linked-shell')
      const linkedShell = ready(
        await linkedResume.authorize({
          kind: 'opaque',
          within: linkedWrite,
          execution: linkedShellExecution,
        })
      )
      await startProcessUse(linkedResume, linkedShell, linkedShellExecution)
      await endProcessUse(linkedResume, linkedShell)
      assert.equal(
        ready(await linkedResume.authorize({ kind: 'delegated-write' })).origin,
        'managed'
      )
      await linkedResume.close()
      await scopedRecovery.close()
    }
  )

  await claim(
    "the repository structure gate serializes dev's own worktree allocation, not shell operations",
    async () => {
      const structureRoot = join(sandbox, 'structure-authority')
      const structureLifecycle = await openLifecycle({ root: structureRoot })
      const structureAttachment = await structureLifecycle.attach({
        conversation: conversation('structure'),
        cwd: linkedRepo,
      })
      const structureWrite = ready(await structureAttachment.authorize({ kind: 'write' }))
      const structureGateDir = join(structureRoot, 'gates', 'repos', structureWrite.repositoryId)
      mkdirSync(structureGateDir, { recursive: true, mode: 0o700 })
      const structuralLock = native().flockAcquire(
        join(structureGateDir, 'structure.lock'),
        false,
        0,
        true
      )
      assert.equal(structuralLock.ok, true)
      try {
        const structureShellExecution = processExecution('structure-shell')
        const structureShell = ready(
          await structureAttachment.authorize({
            kind: 'opaque',
            within: structureWrite,
            execution: structureShellExecution,
          })
        )
        await startProcessUse(structureAttachment, structureShell, structureShellExecution)
        await endProcessUse(structureAttachment, structureShell)
        await expectWorkspaceError(
          structureAttachment.authorize({ kind: 'delegated-write' }),
          'blocked'
        )
        ready(await structureAttachment.authorize({ kind: 'read' }))
        assert.equal(
          ready(await structureAttachment.authorize({ kind: 'write' })).useId,
          structureWrite.useId,
          'an allocation refused before any Git effect leaves the conversation admitted'
        )
      } finally {
        native().flockRelease(structuralLock.fd)
      }
      await structureAttachment.close()
      await structureLifecycle.close()
    }
  )

  const traversalRepo = join(sandbox, 'traversal-repo')
  const traversalOutside = join(sandbox, 'traversal-outside')
  mkdirSync(join(traversalOutside, 'inner'), { recursive: true })
  initRepository(traversalRepo, 'tracked.txt', 'traversal fixture\n')
  symlinkSync(join(traversalOutside, 'inner'), join(traversalRepo, 'link'))
  const traversalLifecycle = await openLifecycle({ root: join(sandbox, 'traversal-authority') })
  const traversalAttachment = await traversalLifecycle.attach({
    conversation: conversation('traversal'),
    cwd: traversalRepo,
  })
  const traversalParent = ready(await traversalAttachment.authorize({ kind: 'write' }))
  const nativeWriteTo = (path: string) =>
    traversalAttachment.authorize({
      kind: 'native-file-write',
      within: traversalParent,
      path,
    })
  await claim(
    'raw parent traversal, Pi path shorthand and a destination inside a nested repository are refused, as at the child tool boundary; an admitted native write carries its exact destination',
    async () => {
      for (const requested of [
        'link/../escape.txt',
        './link/../escape.txt',
        'link/../inner/escape.txt',
        'link/../../escape.txt',
        '~/escape.txt',
        '~',
        `file://${join(traversalOutside, 'escape.txt')}`,
      ])
        await expectWorkspaceError(nativeWriteTo(requested), 'invalid', /traverse|literal/)
      for (const literal of ['@types/global.d.ts', '会議\u3000メモ.md']) {
        const admitted = ready(await nativeWriteTo(literal))
        assert.equal(admitted.path, join(traversalRepo, literal))
        await traversalAttachment.reportExecution(admitted, { kind: 'operation-completed' })
      }
      assert.ok(!existsSync(join(traversalOutside, 'escape.txt')))
      assert.ok(!existsSync(join(traversalOutside, 'inner', 'escape.txt')))
      mkdirSync(join(traversalRepo, 'vendor', '.git'), { recursive: true })
      await expectWorkspaceError(
        nativeWriteTo('vendor/escape.txt'),
        'invalid',
        /unrecognized \.git entry/
      )
      initRepository(join(traversalRepo, 'nested-repo'), 'file.txt', 'nested\n')
      await expectWorkspaceError(
        nativeWriteTo('nested-repo/escape.txt'),
        'invalid',
        /Write permission covers only this checkout/
      )
      const traversalAdmitted = ready(await nativeWriteTo('tracked.txt'))
      assert.equal(traversalAdmitted.path, join(traversalRepo, 'tracked.txt'))
      await traversalAttachment.reportExecution(traversalAdmitted, { kind: 'operation-started' })
      await traversalAttachment.reportExecution(traversalAdmitted, { kind: 'operation-completed' })
    }
  )
  await claim('a directory link inside the checkout resolves to its real destination', async () => {
    mkdirSync(join(traversalRepo, 'sub'))
    symlinkSync(join(traversalRepo, 'sub'), join(traversalRepo, 'inlink'))
    const insideLink = ready(await nativeWriteTo('inlink/new.txt'))
    assert.equal(insideLink.path, join(traversalRepo, 'sub', 'new.txt'))
    await traversalAttachment.reportExecution(insideLink, { kind: 'operation-completed' })
    assert.equal((await findUse(traversalLifecycle, insideLink.useId))?.stage, 'quiescent')
  })
  await claim(
    'a destination or any ancestor directory replaced by a link after authorization is refused at the start boundary',
    async () => {
      const swapTarget = ready(await nativeWriteTo('swap.txt'))
      writeFileSync(join(traversalOutside, 'inner', 'captured.txt'), 'must not be overwritten\n')
      symlinkSync(join(traversalOutside, 'inner', 'captured.txt'), join(traversalRepo, 'swap.txt'))
      await expectWorkspaceError(
        traversalAttachment.reportExecution(swapTarget, { kind: 'operation-started' }),
        'blocked'
      )
      assert.equal(
        readFileSync(join(traversalOutside, 'inner', 'captured.txt'), 'utf8'),
        'must not be overwritten\n'
      )
      for (const outsideFileExists of [true, false]) {
        const outsideFile = join(traversalOutside, 'inner', 'ancestor.txt')
        rmSync(join(traversalRepo, 'ancestor'), { recursive: true, force: true })
        mkdirSync(join(traversalRepo, 'ancestor'))
        writeFileSync(join(traversalRepo, 'ancestor', 'ancestor.txt'), 'inside\n')
        if (outsideFileExists) writeFileSync(outsideFile, 'outside\n')
        else rmSync(outsideFile, { force: true })
        const ancestorTarget = ready(await nativeWriteTo('ancestor/ancestor.txt'))
        assert.equal(ancestorTarget.path, join(traversalRepo, 'ancestor', 'ancestor.txt'))
        rmSync(join(traversalRepo, 'ancestor'), { recursive: true })
        symlinkSync(join(traversalOutside, 'inner'), join(traversalRepo, 'ancestor'))
        await expectWorkspaceError(
          traversalAttachment.reportExecution(ancestorTarget, { kind: 'operation-started' }),
          'blocked'
        )
        await traversalAttachment.reportExecution(ancestorTarget, {
          kind: 'unknown',
          reason: 'destination changed before start',
        })
        rmSync(join(traversalRepo, 'ancestor'))
      }
    }
  )
  await traversalAttachment.close()
  await traversalLifecycle.close()

  await claim(
    'explicit isolation allocates detached, branch, and newBranch worktrees, rejects unsafe or conflicting refs and live executions, retains existing tasks, and reports already-isolated on managed checkouts',
    async () => {
      const isoRoot = join(sandbox, 'isolate-authority')
      const isoRepo = join(sandbox, 'isolate-repo')
      mkdirSync(isoRepo, { recursive: true })
      git(['init', '--quiet', '-b', 'main', isoRepo])
      git(['config', 'user.email', 'isolate@example.invalid'], isoRepo)
      git(['config', 'user.name', 'Isolate Check'], isoRepo)
      writeFileSync(join(isoRepo, 'file.txt'), 'base\n')
      git(['add', 'file.txt'], isoRepo)
      git(['commit', '--quiet', '-m', 'base'], isoRepo)
      const baseCommit = git(['rev-parse', 'HEAD'], isoRepo).trim()
      git(['switch', '--quiet', '-c', 'feature/existing'], isoRepo)
      writeFileSync(join(isoRepo, 'file.txt'), 'feature\n')
      git(['add', 'file.txt'], isoRepo)
      git(['commit', '--quiet', '-m', 'feature'], isoRepo)
      const featureCommit = git(['rev-parse', 'HEAD'], isoRepo).trim()
      git(['branch', 'v1', featureCommit], isoRepo)
      git(['tag', 'v1', baseCommit], isoRepo)
      git(['switch', '--quiet', 'main'], isoRepo)
      const prunableWorktree = join(sandbox, 'prunable-worktree')
      git(
        ['worktree', 'add', '--quiet', '-b', 'prunable-branch', prunableWorktree, 'HEAD'],
        isoRepo
      )
      rmSync(prunableWorktree, { recursive: true, force: true })
      writeFileSync(join(isoRepo, 'uncommitted.txt'), 'keep untouched\n')

      const isoLifecycle = await openLifecycle({ root: isoRoot })
      try {
        const a1 = await isoLifecycle.attach({ conversation: conversation('iso-1'), cwd: isoRepo })
        await expectWorkspaceError(
          a1.isolate({ branch: 'feature/existing', newBranch: 'other' }),
          'invalid',
          /cannot combine branch/i
        )
        await expectWorkspaceError(
          a1.isolate({ branch: 'feature/existing', from: 'main' }),
          'invalid',
          /cannot combine branch/i
        )
        await expectWorkspaceError(a1.isolate({ branch: '-bad' }), 'invalid', /leading dash/)
        await expectWorkspaceError(
          a1.isolate({ newBranch: 'HEAD' }),
          'invalid',
          /Invalid newBranch name/
        )
        await expectWorkspaceError(
          a1.isolate({ newBranch: '@{-1}' }),
          'invalid',
          /Invalid newBranch name/
        )
        await expectWorkspaceError(
          a1.isolate({ branch: '@{-1}' }),
          'invalid',
          /Invalid branch name/
        )
        await expectWorkspaceError(
          a1.isolate({ branch: 'does-not-exist' }),
          'invalid',
          /Local branch does not exist/
        )
        await expectWorkspaceError(a1.isolate({ branch: 'main' }), 'blocked', /already checked out/)
        await expectWorkspaceError(
          a1.isolate({ branch: 'prunable-branch' }),
          'blocked',
          /already checked out/
        )
        await expectWorkspaceError(
          a1.isolate({ newBranch: 'feature/existing' }),
          'invalid',
          /already exists/
        )
        await expectWorkspaceError(
          a1.isolate({ newBranch: 'feature' }),
          'invalid',
          /conflicts with existing branch/
        )
        await expectWorkspaceError(
          a1.isolate({ newBranch: 'feature/existing/child' }),
          'invalid',
          /conflicts with existing branch/
        )
        await expectWorkspaceError(a1.isolate({ newBranch: 'v1' }), 'invalid', /already exists/)
        await expectWorkspaceError(
          a1.isolate({ newBranch: 'v1/sub' }),
          'invalid',
          /conflicts with existing branch/
        )
        await expectWorkspaceError(
          a1.isolate({ from: 'no-such-ref' }),
          'invalid',
          /Cannot resolve start ref/
        )

        const onExisting = await a1.isolate({ branch: 'feature/existing' })
        assert.equal(onExisting.kind, 'handoff')
        if (onExisting.kind !== 'handoff') throw new Error('Expected handoff')
        assert.deepEqual(onExisting.handoff.head, { kind: 'branch', name: 'feature/existing' })
        await a1.handoff(onExisting.handoff, async () => 'confirmed')
        assert.equal(
          git(['symbolic-ref', '--short', 'HEAD'], a1.binding.cwd).trim(),
          'feature/existing'
        )
        assert.equal(git(['rev-parse', 'HEAD'], a1.binding.cwd).trim(), featureCommit)
        assert.equal(existsSync(join(a1.binding.cwd, 'uncommitted.txt')), false)
        assert.equal(readFileSync(join(isoRepo, 'uncommitted.txt'), 'utf8'), 'keep untouched\n')

        await expectWorkspaceError(
          a1.isolate({ branch: 'a', newBranch: 'b' }),
          'invalid',
          /cannot combine branch/i
        )
        const already = await a1.isolate({ newBranch: 'ignored' })
        assert.equal(already.kind, 'already-isolated')
        if (already.kind !== 'already-isolated') throw new Error('Expected already-isolated')
        assert.equal(already.path, a1.binding.cwd)
        assert.deepEqual(already.head, { kind: 'branch', name: 'feature/existing' })
        await a1.close()

        const a2 = await isoLifecycle.attach({ conversation: conversation('iso-2'), cwd: isoRepo })
        const onNew = await a2.isolate({ newBranch: 'fix/from-feature', from: 'feature/existing' })
        assert.equal(onNew.kind, 'handoff')
        if (onNew.kind !== 'handoff') throw new Error('Expected handoff')
        assert.deepEqual(onNew.handoff.head, { kind: 'branch', name: 'fix/from-feature' })
        await a2.handoff(onNew.handoff, async () => 'confirmed')
        assert.equal(
          git(['symbolic-ref', '--short', 'HEAD'], a2.binding.cwd).trim(),
          'fix/from-feature'
        )
        assert.equal(git(['rev-parse', 'HEAD'], a2.binding.cwd).trim(), featureCommit)
        await a2.close()

        const a3 = await isoLifecycle.attach({ conversation: conversation('iso-3'), cwd: isoRepo })
        const detachedDefault = await a3.isolate()
        assert.equal(detachedDefault.kind, 'handoff')
        if (detachedDefault.kind !== 'handoff') throw new Error('Expected handoff')
        assert.deepEqual(detachedDefault.handoff.head, { kind: 'detached', commit: baseCommit })
        await a3.handoff(detachedDefault.handoff, async () => 'confirmed')
        assert.equal(git(['rev-parse', 'HEAD'], a3.binding.cwd).trim(), baseCommit)
        await a3.close()

        const a4 = await isoLifecycle.attach({ conversation: conversation('iso-4'), cwd: isoRepo })
        const detachedFrom = await a4.isolate({ from: featureCommit })
        assert.equal(detachedFrom.kind, 'handoff')
        if (detachedFrom.kind !== 'handoff') throw new Error('Expected handoff')
        assert.deepEqual(detachedFrom.handoff.head, { kind: 'detached', commit: featureCommit })
        await a4.handoff(detachedFrom.handoff, async () => 'confirmed')
        assert.equal(git(['rev-parse', 'HEAD'], a4.binding.cwd).trim(), featureCommit)
        await a4.close()

        const a4b = await isoLifecycle.attach({
          conversation: conversation('iso-4b'),
          cwd: isoRepo,
        })
        const ambiguousBranch = await a4b.isolate({ branch: 'v1' })
        assert.equal(ambiguousBranch.kind, 'handoff')
        if (ambiguousBranch.kind !== 'handoff') throw new Error('Expected handoff')
        assert.deepEqual(ambiguousBranch.handoff.head, { kind: 'branch', name: 'v1' })
        await a4b.handoff(ambiguousBranch.handoff, async () => 'confirmed')
        assert.equal(git(['symbolic-ref', 'HEAD'], a4b.binding.cwd).trim(), 'refs/heads/v1')
        assert.equal(git(['rev-parse', 'HEAD'], a4b.binding.cwd).trim(), featureCommit)
        await a4b.close()

        const primaryViews = (await isoLifecycle.inspect({ cwd: isoRepo })).filter(
          view => view.origin === 'pre-existing'
        )
        assert.equal(primaryViews.length, 1, 'the pre-existing checkout is still listed')
        assert.ok(
          primaryViews.every(view => view.reservationId === undefined),
          'explicit isolation never reserved the pre-existing checkout'
        )

        const a5 = await isoLifecycle.attach({ conversation: conversation('iso-5'), cwd: isoRepo })
        const liveExecution = { ...execution, attemptId: 'iso-live' }
        const liveWrite = ready(await a5.authorize({ kind: 'write', execution: liveExecution }))
        const existingTaskId = a5.binding.taskId
        assert.ok(existingTaskId !== undefined)
        await a5.reportExecution(liveWrite, { kind: 'launch-intent', execution: liveExecution })
        await a5.reportExecution(liveWrite, { kind: 'started', tracking: 'in-process' })
        await expectWorkspaceError(a5.isolate(), 'blocked')
        await a5.reportExecution(liveWrite, {
          kind: 'quiescent',
          reason: 'finished',
          observedEmpty: true,
        })
        const retainedTask = await a5.isolate()
        assert.equal(retainedTask.kind, 'handoff')
        if (retainedTask.kind !== 'handoff') throw new Error('Expected handoff')
        assert.equal(retainedTask.handoff.target.taskId, existingTaskId)
        await a5.handoff(retainedTask.handoff, async () => 'confirmed')
        assert.equal(a5.binding.taskId, existingTaskId)
        await a5.close()

        const unbornIso = join(sandbox, 'isolate-unborn')
        mkdirSync(unbornIso, { recursive: true })
        git(['init', '--quiet', '-b', 'main', unbornIso])
        const a6 = await isoLifecycle.attach({
          conversation: conversation('iso-6'),
          cwd: unbornIso,
        })
        await expectWorkspaceError(a6.isolate(), 'blocked')
        await a6.close()
      } finally {
        await isoLifecycle.close()
      }
    }
  )

  await claim(
    'runtime lock-order assertions forbid waiting on a repository structure gate while holding a path gate (including refcounted and async gates) and forbid acquiring any gate inside an active SQLite transaction, while allowing non-blocking waitMs=0 structure acquisition',
    async () => {
      const gateRoot = join(sandbox, 'lock-order-root')
      const paths = authorityPaths(gateRoot)
      mkdirSync(paths.gates, { recursive: true, mode: 0o700 })
      const repoId =
        '00000000-0000-4000-8000-000000000099' as import('../../src/workspace/domain.ts').WorkspaceId
      const otherRepoId =
        '00000000-0000-4000-8000-000000000098' as import('../../src/workspace/domain.ts').WorkspaceId
      const pathGates = acquirePathGates(paths, repo, 'writer')
      try {
        assert.throws(
          () => acquireStructureGate(paths, { commonPath: join(repo, '.git') }, repoId, 250),
          /Lock order violation/
        )
        await assert.rejects(
          acquireStructureGateAsync(paths, { commonPath: join(repo, '.git') }, repoId, 250),
          /Lock order violation/
        )
        const nonBlocking = acquireStructureGate(
          paths,
          { commonPath: join(repo, '.git') },
          repoId,
          0
        )
        nonBlocking()
        const nonBlockingAsync = await acquireStructureGateAsync(
          paths,
          { commonPath: join(repo, '.git') },
          repoId,
          0
        )
        nonBlockingAsync()
        const siblingBare = acquireStructureGate(
          paths,
          { commonPath: join(sandbox, 'sibling.git') },
          otherRepoId,
          250
        )
        siblingBare()
      } finally {
        releaseGates(pathGates)
      }

      const firstReaderGate = acquirePathGates(paths, repo, 'reader')
      const secondReaderGate = await acquirePathGatesAsync(paths, repo, 'reader')
      let secondReleased = false
      try {
        releaseGates(firstReaderGate)
        assert.throws(
          () => acquireStructureGate(paths, { commonPath: join(repo, '.git') }, repoId, 250),
          /Lock order violation/
        )
        await assert.rejects(
          acquireStructureGateAsync(paths, { commonPath: join(repo, '.git') }, repoId, 250),
          /Lock order violation/
        )
        releaseGates(secondReaderGate)
        secondReleased = true
        const afterBothReleased = acquireStructureGate(
          paths,
          { commonPath: join(repo, '.git') },
          repoId,
          250
        )
        afterBothReleased()
        const afterBothReleasedAsync = await acquireStructureGateAsync(
          paths,
          { commonPath: join(repo, '.git') },
          repoId,
          250
        )
        afterBothReleasedAsync()
      } finally {
        releaseGates(firstReaderGate)
        if (!secondReleased) releaseGates(secondReaderGate)
      }

      const managedPath = join(paths.worktrees, repoId, '00000000-0000-4000-8000-000000000077')
      mkdirSync(managedPath, { recursive: true, mode: 0o700 })
      const managedGates = acquirePathGates(paths, managedPath, 'writer')
      try {
        assert.throws(
          () => acquireStructureGate(paths, { commonPath: join(repo, '.git') }, repoId, 250),
          /Lock order violation/
        )
        await assert.rejects(
          acquireStructureGateAsync(paths, { commonPath: join(repo, '.git') }, repoId, 250),
          /Lock order violation/
        )
      } finally {
        releaseGates(managedGates)
      }
      const db = new DatabaseSync(':memory:')
      try {
        assert.throws(
          () =>
            transaction(db, () => {
              const gate = acquireStructureGate(
                paths,
                { commonPath: join(repo, '.git') },
                repoId,
                0
              )
              gate()
            }),
          /Lock order violation/
        )
        assert.throws(
          () =>
            transaction(db, () => {
              const gates = acquirePathGates(paths, repo, 'reader')
              releaseGates(gates)
            }),
          /Lock order violation/
        )
        let asyncStructureRejection: Promise<unknown> | undefined
        let asyncPathRejection: Promise<unknown> | undefined
        transaction(db, () => {
          asyncStructureRejection = acquireStructureGateAsync(
            paths,
            { commonPath: join(repo, '.git') },
            repoId,
            0
          )
          asyncPathRejection = acquirePathGatesAsync(paths, repo, 'reader')
          asyncStructureRejection.catch(() => undefined)
          asyncPathRejection.catch(() => undefined)
        })
        await assert.rejects(asyncStructureRejection!, /Lock order violation/)
        await assert.rejects(asyncPathRejection!, /Lock order violation/)
        const afterRollback = acquireStructureGate(
          paths,
          { commonPath: join(repo, '.git') },
          repoId,
          0
        )
        afterRollback()
      } finally {
        db.close()
      }
    }
  )

  await claim('started requires explicit tracking matching the prior execution stage', async () => {
    const trackingRepo = join(sandbox, 'tracking-repo')
    initRepository(trackingRepo, 'tracked.txt', 'tracked\n')
    const trackingLifecycle = await openLifecycle({ root: join(sandbox, 'tracking-authority') })
    try {
      const attachment = await trackingLifecycle.attach({
        conversation: conversation('tracking-conv'),
        cwd: trackingRepo,
      })
      const execEarly = { ...execution, attemptId: 'tracking-early' }
      const grantEarly = ready(await attachment.authorize({ kind: 'write', execution: execEarly }))
      for (const tracking of ['rpc', 'in-process'] as const)
        await assert.rejects(
          attachment.reportExecution(grantEarly, { kind: 'started', tracking }),
          error =>
            error instanceof WorkspaceError &&
            error.outcome === 'review-required' &&
            /Dev must verify the process before letting code run/.test(error.message)
        )
      await attachment.reportExecution(grantEarly, {
        kind: 'launch-failed',
        reason: 'early guard verified',
      })

      const execA = { ...execution, attemptId: 'tracking-a' }
      const grantA = ready(await attachment.authorize({ kind: 'write', execution: execA }))
      await attachment.reportExecution(grantA, { kind: 'launch-intent', execution: execA })
      await assert.rejects(
        attachment.reportExecution(grantA, { kind: 'started', tracking: 'process' }),
        error =>
          error instanceof WorkspaceError &&
          error.outcome === 'review-required' &&
          /Dev must verify the process before letting code run/.test(error.message)
      )
      await assert.rejects(
        attachment.reportExecution(grantA, {
          kind: 'started',
        } as unknown as WorkspaceExecutionFact),
        error =>
          error instanceof WorkspaceError &&
          error.outcome === 'invalid' &&
          /tracking/.test(error.message)
      )
      await assert.rejects(
        attachment.reportExecution(grantA, {
          kind: 'started',
          tracking: 'bogus',
        } as unknown as WorkspaceExecutionFact),
        error =>
          error instanceof WorkspaceError &&
          error.outcome === 'invalid' &&
          /tracking|Expected/.test(error.message)
      )
      await attachment.reportExecution(grantA, { kind: 'started', tracking: 'rpc' })
      await attachment.reportExecution(grantA, {
        kind: 'quiescent',
        reason: 'rpc finished',
        observedEmpty: true,
      })

      const execB = { ...execution, attemptId: 'tracking-b' }
      const grantB = ready(await attachment.authorize({ kind: 'write', execution: execB }))
      await attachment.reportExecution(grantB, { kind: 'launch-intent', execution: execB })
      await attachment.reportExecution(grantB, {
        kind: 'spawned',
        process: { pid: 41099, parent: 40000, group: 41099, birth: 'tracking-birth' },
      })
      for (const tracking of ['rpc', 'in-process'] as const)
        await assert.rejects(
          attachment.reportExecution(grantB, { kind: 'started', tracking }),
          error =>
            error instanceof WorkspaceError &&
            error.outcome === 'review-required' &&
            /Dev must verify the process before letting code run/.test(error.message)
        )
      await attachment.reportExecution(grantB, { kind: 'started', tracking: 'process' })
      await attachment.reportExecution(grantB, {
        kind: 'quiescent',
        reason: 'process finished',
        observedEmpty: true,
      })
      await attachment.close()
    } finally {
      await trackingLifecycle.close()
    }
  })

  await claim(
    'hasForeignWriter detects active foreign writers for both root and subdirectory readers, returns false for the writer itself, and fails closed after close',
    async () => {
      const fwRepo = join(sandbox, 'foreign-writer-repo')
      initRepository(fwRepo, 'tracked.txt', 'foreign writer fixture\n')
      const fwSub = join(fwRepo, 'nested', 'sub')
      mkdirSync(fwSub, { recursive: true })
      const fwLifecycle = await openLifecycle({ root: join(sandbox, 'foreign-writer-authority') })
      let rootReader: TestAttachment | undefined
      let subReader: TestAttachment | undefined
      let writer: TestAttachment | undefined
      let subWriter: TestAttachment | undefined
      try {
        rootReader = await fwLifecycle.attach({
          conversation: conversation('fw-root-reader'),
          cwd: fwRepo,
        })
        subReader = await fwLifecycle.attach({
          conversation: conversation('fw-sub-reader'),
          cwd: fwSub,
        })
        assert.equal(rootReader.binding.checkout, fwRepo)
        assert.equal(subReader.binding.checkout, fwRepo)
        assert.equal(subReader.binding.cwd, fwSub)
        assert.equal(rootReader.effect.hasForeignWriter?.(), false)
        assert.equal(subReader.effect.hasForeignWriter?.(), false)

        writer = await fwLifecycle.attach({
          conversation: conversation('fw-writer'),
          cwd: fwRepo,
        })
        const writerGrant = ready(await writer.authorize({ kind: 'write' }))
        assert.ok(writerGrant.taskId !== undefined)
        assert.equal(
          rootReader.effect.hasForeignWriter?.(),
          true,
          'root reader detects foreign writer on checkout'
        )
        assert.equal(
          subReader.effect.hasForeignWriter?.(),
          true,
          'subdirectory reader detects foreign writer on checkout root'
        )
        assert.equal(
          writer.effect.hasForeignWriter?.(),
          false,
          'attachment holding its own writer lock reports no foreign writer'
        )
        await writer.close()
        assert.equal(writer.effect.hasForeignWriter?.(), true, 'closed writer fails closed')
        writer = undefined

        assert.equal(rootReader.effect.hasForeignWriter?.(), false)
        assert.equal(subReader.effect.hasForeignWriter?.(), false)

        await fwLifecycle.release(writerGrant.taskId)
        subWriter = await fwLifecycle.attach({
          conversation: conversation('fw-sub-writer'),
          cwd: fwSub,
        })
        ready(await subWriter.authorize({ kind: 'write' }))
        assert.equal(subWriter.binding.cwd, fwSub)
        assert.equal(subWriter.binding.checkout, fwRepo)
        assert.equal(
          subWriter.effect.hasForeignWriter?.(),
          false,
          'subdirectory writer holding its own lock reports no foreign writer'
        )
        assert.equal(
          rootReader.effect.hasForeignWriter?.(),
          true,
          'root reader detects foreign writer attached at subdirectory'
        )
        assert.equal(
          subReader.effect.hasForeignWriter?.(),
          true,
          'subdirectory reader detects foreign writer attached at subdirectory'
        )

        await rootReader.close()
        assert.equal(
          rootReader.effect.hasForeignWriter?.(),
          true,
          'closed root reader fails closed'
        )
        rootReader = undefined
        await subReader.close()
        assert.equal(subReader.effect.hasForeignWriter?.(), true, 'closed sub reader fails closed')
        subReader = undefined
      } finally {
        await subWriter?.close()
        await writer?.close()
        await subReader?.close()
        await rootReader?.close()
        await fwLifecycle.close()
      }
    }
  )

  await claim(
    'selection.preserveCwd keeps an existing subdirectory inside the selected checkout and falls back to checkout root when omitted, false, missing, or outside',
    async () => {
      const pcRepo = join(sandbox, 'preserve-cwd-repo')
      initRepository(pcRepo, 'tracked.txt', 'preserve cwd fixture\n')
      const deepSub = join(pcRepo, 'packages', 'app')
      mkdirSync(deepSub, { recursive: true })
      const outsideDir = join(sandbox, 'preserve-cwd-outside')
      mkdirSync(outsideDir, { recursive: true })
      const pcLifecycle = await openLifecycle({ root: join(sandbox, 'preserve-cwd-authority') })
      try {
        const seed = await pcLifecycle.attach({
          conversation: conversation('pc-seed'),
          cwd: pcRepo,
        })
        const seedGrant = ready(await seed.authorize({ kind: 'write' }))
        assert.ok(seedGrant.taskId !== undefined)
        const baseSelection = {
          taskId: seedGrant.taskId,
          workspaceId: seedGrant.workspaceId,
        }
        await seed.close()

        const preserved = await pcLifecycle.attach({
          conversation: conversation('pc-preserved'),
          cwd: deepSub,
          selection: { ...baseSelection, preserveCwd: true },
        })
        try {
          assert.equal(preserved.binding.cwd, deepSub)
          assert.equal(preserved.binding.checkout, pcRepo)
        } finally {
          await preserved.close()
        }

        const missingSub = await pcLifecycle.attach({
          conversation: conversation('pc-missing-sub'),
          cwd: join(pcRepo, 'does-not-exist'),
          selection: { ...baseSelection, preserveCwd: true },
        })
        try {
          assert.equal(missingSub.binding.cwd, pcRepo)
          assert.equal(missingSub.binding.checkout, pcRepo)
        } finally {
          await missingSub.close()
        }

        const outside = await pcLifecycle.attach({
          conversation: conversation('pc-outside'),
          cwd: outsideDir,
          selection: { ...baseSelection, preserveCwd: true },
        })
        try {
          assert.equal(outside.binding.cwd, pcRepo)
          assert.equal(outside.binding.checkout, pcRepo)
        } finally {
          await outside.close()
        }

        const omitted = await pcLifecycle.attach({
          conversation: conversation('pc-omitted'),
          cwd: deepSub,
          selection: baseSelection,
        })
        try {
          assert.equal(omitted.binding.cwd, pcRepo)
          assert.equal(omitted.binding.checkout, pcRepo)
        } finally {
          await omitted.close()
        }

        const disabled = await pcLifecycle.attach({
          conversation: conversation('pc-false'),
          cwd: deepSub,
          selection: { ...baseSelection, preserveCwd: false },
        })
        try {
          assert.equal(disabled.binding.cwd, pcRepo)
          assert.equal(disabled.binding.checkout, pcRepo)
        } finally {
          await disabled.close()
        }
      } finally {
        await pcLifecycle.close()
      }
    }
  )

  console.log(
    JSON.stringify(
      { result: 'passed', checks: passed, authorityRoot: root, fixtureRepository: repo },
      null,
      2
    )
  )
} finally {
  cleanup()
}
