import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { native, type DevNative } from '../../src/core/native.ts'
import { WorkspaceError } from '../../src/workspace/domain.ts'
import { WorkspaceAuthority, taskWorkspaces } from '../../src/workspace/authority.ts'
import { WorkspaceEngine } from '../../src/workspace/engine.ts'
import { canonicalGitWorkspace } from '../../src/workspace/git.ts'
import { authorityPaths } from '../../src/workspace/authority-root.ts'
import { conversationRecord } from '../../src/workspace/attachment.ts'
import { acquireConversationPresence } from '../../src/workspace/gates.ts'
import { unsupportedAuthorityStorage } from '../../src/workspace/platform.ts'
import { claimUpgradeWorktree } from '../../src/workspace/upgrade.ts'
import { deferred } from './workspace-check-support.ts'
import { openLifecycle } from './workspace-test-lifecycle.ts'
import {
  endProcessUse,
  expectWorkspaceError,
  findUse,
  inside,
  makeAuthorityCheckContext,
  moduleUrl,
  processExecution,
  ready,
  resolveDefaultRoot,
  srcSpecifier,
  startProcessUse,
  switchStage,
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
  initPrimaryRepo,
  cleanup,
} = makeAuthorityCheckContext('dev-workspace-authority-recovery-check-')

try {
  initPrimaryRepo()
  const failureRepo = join(sandbox, 'failure-repo')
  initRepository(failureRepo, 'file.txt', 'durable failure fixture\n')
  const scopedRepo = join(sandbox, 'scoped-repo')
  initRepository(scopedRepo, 'tracked.txt', 'before scoped operation\n')

  const fenceRepo = join(sandbox, 'fence-repo')
  const fenceLinked = join(sandbox, 'fence-linked')
  const fenceCommit = initRepository(fenceRepo, 'tracked.txt', 'fence fixture\n')
  git(['worktree', 'add', '--quiet', '-b', 'fence-linked', fenceLinked, fenceCommit], fenceRepo)

  await claim(
    'a live ordinary write execution isolates a contender from its checkout and fences nothing in a linked worktree, in-process or from another process',
    async () => {
      const fenceRoot = join(sandbox, 'fence-authority')
      const fenceLifecycle = await openLifecycle({ root: fenceRoot })
      const fencePrimary = await fenceLifecycle.attach({
        conversation: conversation('fence-primary'),
        cwd: fenceRepo,
      })
      ready(await fencePrimary.authorize({ kind: 'write' }))
      const fenceAgentExecution = processExecution('fence-agent')
      const fenceAgent = ready(
        await fencePrimary.authorize({ kind: 'write', execution: fenceAgentExecution })
      )
      await startProcessUse(fencePrimary, fenceAgent, fenceAgentExecution)
      const fenceContender = await fenceLifecycle.attach({
        conversation: conversation('fence-contender'),
        cwd: fenceRepo,
      })
      const fenceContention = await fenceContender.authorize({ kind: 'write' })
      if (fenceContention.kind !== 'handoff')
        throw new Error('A live write execution did not isolate a contender')
      await fenceContender.handoff(fenceContention.handoff, async () => 'cancelled')
      await fenceContender.close()
      const fenceSibling = await fenceLifecycle.attach({
        conversation: conversation('fence-sibling'),
        cwd: fenceLinked,
      })
      const fenceSiblingWrite = ready(await fenceSibling.authorize({ kind: 'write' }))
      const fenceSiblingShellExecution = processExecution('fence-sibling-shell')
      const fenceSiblingShell = ready(
        await fenceSibling.authorize({
          kind: 'opaque',
          within: fenceSiblingWrite,
          execution: fenceSiblingShellExecution,
        })
      )
      await startProcessUse(fenceSibling, fenceSiblingShell, fenceSiblingShellExecution)
      await endProcessUse(fenceSibling, fenceSiblingShell)
      await fenceSibling.close()
      const fenceCrossProcess = await runChild(`
        import { openLifecycle } from ${JSON.stringify(moduleUrl)}
        const lifecycle = await openLifecycle({ root: ${JSON.stringify(fenceRoot)} })
        const attachment = await lifecycle.attach({
          conversation: ${JSON.stringify(conversation('fence-cross-process'))},
          cwd: ${JSON.stringify(fenceLinked)},
          selection: ${JSON.stringify({ taskId: fenceSiblingWrite.taskId, workspaceId: fenceSiblingWrite.workspaceId })},
        })
        const write = await attachment.authorize({ kind: 'write' })
        const shell = await attachment.authorize({
          kind: 'opaque', within: write.grant,
          execution: ${JSON.stringify(processExecution('fence-cross-process'))},
        })
        await attachment.reportExecution(shell.grant, { kind: 'launch-failed', reason: 'not launched' })
        await attachment.close()
        await lifecycle.close()
        console.log(shell.kind)
      `)
      assert.equal(fenceCrossProcess, 'ready')
      await endProcessUse(fencePrimary, fenceAgent)
      await fencePrimary.close()
      await fenceLifecycle.close()
    }
  )

  await claim(
    'closing with a live dependent records both it and its parent unknown, not quiescent, so the checkout is reported blocked',
    async () => {
      const closeRoot = join(sandbox, 'close-nesting-authority')
      const closeLifecycle = await openLifecycle({ root: closeRoot })
      const closeAttachment = await closeLifecycle.attach({
        conversation: conversation('close-nesting'),
        cwd: fenceRepo,
      })
      const closeParent = ready(await closeAttachment.authorize({ kind: 'write' }))
      const closeDependent = ready(
        await closeAttachment.authorize({
          kind: 'native-file-write',
          within: closeParent,
          path: 'tracked.txt',
        })
      )
      await closeAttachment.reportExecution(closeDependent, { kind: 'operation-started' })
      await closeAttachment.close()
      await closeLifecycle.close()
      const closeRecovery = await openLifecycle({ root: closeRoot })
      assert.equal((await findUse(closeRecovery, closeDependent.useId))?.stage, 'unknown')
      assert.equal((await findUse(closeRecovery, closeParent.useId))?.stage, 'unknown')
      assert.equal(
        (await closeRecovery.inspect({})).find(view => view.workspaceId === closeParent.workspaceId)
          ?.outcome,
        'blocked'
      )
      await closeRecovery.close()
    }
  )

  await claim(
    'a confirmed host transition keeps an unknown dependent and its parent unknown, so the old checkout still isolates contenders while a linked worktree writes',
    async () => {
      const launderRoot = join(sandbox, 'launder-authority')
      const launderLifecycle = await openLifecycle({ root: launderRoot })
      const launderMain = await launderLifecycle.attach({
        conversation: conversation('launder-main'),
        cwd: fenceRepo,
      })
      const launderParent = ready(await launderMain.authorize({ kind: 'write' }))
      const launderAllocator = await launderLifecycle.attach({
        conversation: conversation('launder-allocator'),
        cwd: fenceRepo,
      })
      const launderTarget = ready(await launderAllocator.authorize({ kind: 'delegated-write' }))
      await launderAllocator.close()
      const launderScoped = ready(
        await launderMain.authorize({
          kind: 'native-file-write',
          within: launderParent,
          path: 'tracked.txt',
        })
      )
      await launderMain.reportExecution(launderScoped, {
        kind: 'unknown',
        reason: 'test-native-write-outcome-unknown',
      })
      const launderTransition = await launderMain.select({
        taskId: launderTarget.taskId!,
        workspaceId: launderTarget.workspaceId,
      })
      await launderMain.handoff(launderTransition, async () => 'confirmed')
      assert.equal(launderMain.binding.workspaceId, launderTarget.workspaceId)
      const launderedUse = await findUse(launderLifecycle, launderScoped.useId)
      assert.equal(launderedUse?.stage, 'unknown')
      assert.equal(launderedUse?.reason, 'test-native-write-outcome-unknown')
      assert.equal((await findUse(launderLifecycle, launderParent.useId))?.stage, 'unknown')
      const launderContender = await launderLifecycle.attach({
        conversation: conversation('launder-contender'),
        cwd: fenceRepo,
      })
      const launderContention = await launderContender.authorize({ kind: 'write' })
      if (launderContention.kind !== 'handoff')
        throw new Error('The old checkout admitted a contender beside unknown uses')
      await launderContender.handoff(launderContention.handoff, async () => 'cancelled')
      await launderContender.close()
      const launderLinked = await launderLifecycle.attach({
        conversation: conversation('launder-linked'),
        cwd: fenceLinked,
      })
      ready(await launderLinked.authorize({ kind: 'write' }))
      await launderLinked.close()
      await launderMain.close()
      await launderLifecycle.close()
    }
  )

  await claim(
    'a conversation whose bound workspace was removed is refused explicitly, without recreating the workspace or touching the conversation file',
    async () => {
      const removedRoot = join(sandbox, 'removed-workspace-authority')
      const removedLifecycle = await openLifecycle({ root: removedRoot })
      const removedConversation = conversation('removed-workspace')
      const removedAttachment = await removedLifecycle.attach({
        conversation: removedConversation,
        cwd: fenceRepo,
      })
      const removedAllocator = await removedLifecycle.attach({
        conversation: conversation('removed-allocator'),
        cwd: fenceRepo,
      })
      const removedTarget = ready(await removedAllocator.authorize({ kind: 'delegated-write' }))
      await removedAllocator.close()
      await removedAttachment.handoff(
        await removedAttachment.select({
          taskId: removedTarget.taskId!,
          workspaceId: removedTarget.workspaceId,
        }),
        async () => 'confirmed'
      )
      await removedAttachment.close()
      const sessionBefore = readFileSync(removedConversation.sessionFile, 'utf8')
      rmSync(removedTarget.checkout, { recursive: true, force: true })
      await assert.rejects(
        removedLifecycle.attach({ conversation: removedConversation, cwd: fenceRepo }),
        error =>
          error instanceof WorkspaceError &&
          error.outcome === 'review-required' &&
          /gone and will not be recreated/.test(error.message)
      )
      assert.equal(readFileSync(removedConversation.sessionFile, 'utf8'), sessionBefore)
      assert.ok(!existsSync(removedTarget.checkout))
      await removedLifecycle.close()
    }
  )

  await claim(
    'a conversation with a live process cannot start a switch; once the process is observed gone a switch can be withdrawn and later confirmed',
    async () => {
      const transitionRoot = join(sandbox, 'transition-authority')
      const transitionLifecycle = await openLifecycle({ root: transitionRoot })
      const transitionAttachment = await transitionLifecycle.attach({
        conversation: conversation('transition'),
        cwd: fenceRepo,
      })
      const transitionParent = ready(await transitionAttachment.authorize({ kind: 'write' }))
      const transitionAllocator = await transitionLifecycle.attach({
        conversation: conversation('transition-allocator'),
        cwd: fenceRepo,
      })
      const transitionTarget = ready(
        await transitionAllocator.authorize({ kind: 'delegated-write' })
      )
      await transitionAllocator.close()
      const transitionExecution = processExecution('transition-process')
      const transitionProcess = ready(
        await transitionAttachment.authorize({ kind: 'write', execution: transitionExecution })
      )
      await startProcessUse(transitionAttachment, transitionProcess, transitionExecution)
      const transitionSelection = {
        taskId: transitionTarget.taskId!,
        workspaceId: transitionTarget.workspaceId,
      }
      await expectWorkspaceError(transitionAttachment.select(transitionSelection), 'blocked')
      ready(await transitionAttachment.authorize({ kind: 'read' }))
      assert.equal(
        (await findUse(transitionLifecycle, transitionParent.useId))?.stage,
        'authorized'
      )
      await endProcessUse(transitionAttachment, transitionProcess)
      const withdrawn = await transitionAttachment.select(transitionSelection)
      await transitionAttachment.handoff(withdrawn, async () => 'cancelled')
      ready(await transitionAttachment.authorize({ kind: 'write' }))
      const transitionHandoff = await transitionAttachment.select(transitionSelection)
      await transitionAttachment.handoff(transitionHandoff, async () => 'confirmed')
      assert.equal(transitionAttachment.binding.workspaceId, transitionTarget.workspaceId)
      assert.equal((await findUse(transitionLifecycle, transitionParent.useId))?.stage, 'quiescent')
      await transitionAttachment.close()
      await transitionLifecycle.close()
    }
  )

  await claim(
    'a live process whose use record vanished from the database requires review before a switch, and the conversation can still close',
    async () => {
      const vanishedRoot = join(sandbox, 'vanished-use-authority')
      const vanishedLifecycle = await openLifecycle({ root: vanishedRoot })
      const vanishedAttachment = await vanishedLifecycle.attach({
        conversation: conversation('vanished-use'),
        cwd: fenceRepo,
      })
      const vanishedAllocator = await vanishedLifecycle.attach({
        conversation: conversation('vanished-use-allocator'),
        cwd: fenceRepo,
      })
      const vanishedTarget = ready(await vanishedAllocator.authorize({ kind: 'delegated-write' }))
      await vanishedAllocator.close()
      const vanishedExecution = processExecution('vanished-use-process')
      const vanishedProcess = ready(
        await vanishedAttachment.authorize({ kind: 'write', execution: vanishedExecution })
      )
      await startProcessUse(vanishedAttachment, vanishedProcess, vanishedExecution)
      const shard = new DatabaseSync(
        join(vanishedRoot, 'repos', vanishedProcess.repositoryId, 'records.sqlite')
      )
      try {
        assert.equal(
          shard.prepare('DELETE FROM uses WHERE id=?').run(vanishedProcess.useId).changes,
          1
        )
      } finally {
        shard.close()
      }
      await assert.rejects(
        vanishedAttachment.select({
          taskId: vanishedTarget.taskId!,
          workspaceId: vanishedTarget.workspaceId,
        }),
        error =>
          error instanceof WorkspaceError &&
          error.outcome === 'review-required' &&
          error.message.includes(vanishedProcess.useId)
      )
      await vanishedAttachment.close()
      await vanishedLifecycle.close()
    }
  )

  await claim(
    'a contended write is refused, not isolated, while the same conversation still runs a process in the checkout it would leave, and the conversation stays admitted',
    async () => {
      const readerAgentRoot = join(sandbox, 'reader-agent-authority')
      const readerAgentLifecycle = await openLifecycle({ root: readerAgentRoot })
      const readerOwner = await readerAgentLifecycle.attach({
        conversation: conversation('reader-owner'),
        cwd: fenceRepo,
      })
      ready(await readerOwner.authorize({ kind: 'write' }))
      const readerAgent = await readerAgentLifecycle.attach({
        conversation: conversation('reader-agent'),
        cwd: fenceRepo,
      })
      const readerAgentExecution = processExecution('reader-agent')
      const readerAgentUse = ready(
        await readerAgent.authorize({ kind: 'read', execution: readerAgentExecution })
      )
      await startProcessUse(readerAgent, readerAgentUse, readerAgentExecution)
      await expectWorkspaceError(readerAgent.authorize({ kind: 'write' }), 'blocked')
      ready(await readerAgent.authorize({ kind: 'read' }))
      await endProcessUse(readerAgent, readerAgentUse)
      assert.equal((await readerAgent.authorize({ kind: 'write' })).kind, 'handoff')
      await readerAgent.close()
      await readerOwner.close()
      await readerAgentLifecycle.close()
    }
  )

  const spelled = conversation('case-spelling')
  const respelledHome = join(sandbox, 'DATA-CASE-SPELLING')
  const respelled = {
    ...spelled,
    sessionFile: join(respelledHome, 'SESSION.JSONL'),
    dataHome: respelledHome,
  }
  if (existsSync(respelled.sessionFile))
    await claim(
      'on a volume that ignores case, a live conversation named in another case is the same conversation: its attach is refused, and once free it keeps the stored spelling',
      async () => {
        const caseRoot = join(sandbox, 'case-spelling-authority')
        const holder = await openLifecycle({ root: caseRoot })
        const other = await openLifecycle({ root: caseRoot })
        try {
          const holding = await holder.attach({ conversation: spelled, cwd: fenceRepo })
          const { conversation: stored } = holding.binding
          await expectWorkspaceError(
            other.attach({ conversation: respelled, cwd: fenceRepo }),
            'blocked'
          )
          await holding.close()
          const reopened = await other.attach({ conversation: respelled, cwd: fenceRepo })
          assert.equal(reopened.binding.conversation.sessionFile, stored.sessionFile)
          assert.equal(reopened.binding.conversation.dataHome, stored.dataHome)
          await reopened.close()
        } finally {
          await holder.close()
          await other.close()
        }
      }
    )
  await claim(
    "an attach waits out another connection's momentary hold of its conversation, such as cleanup's in-use probe, instead of reporting the conversation open in another dev session",
    async () => {
      const briefRoot = join(sandbox, 'brief-hold-authority')
      const briefConversation = conversation('brief-hold')
      const briefLifecycle = await openLifecycle({ root: briefRoot })
      try {
        await (
          await briefLifecycle.attach({ conversation: briefConversation, cwd: fenceRepo })
        ).close()
        const probe = acquireConversationPresence(
          authorityPaths(briefRoot),
          conversationRecord(briefConversation).identity,
          0
        )
        setTimeout(probe.release, 50)
        await (
          await briefLifecycle.attach({ conversation: briefConversation, cwd: fenceRepo })
        ).close()
      } finally {
        await briefLifecycle.close()
      }
    }
  )
  await claim(
    'while a conversation is live, an attach from another lifecycle on the same authority is refused, with or without a selection, under another data home, and after its host closed its last attachment with the switch pending, and its switch stays with the live host; once the host is gone, any attach withdraws the switch that never reached it, keeping the last confirmed workspace or binding the selected one, and frees the unused target',
    async () => {
      const recoveryRoot = join(sandbox, 'unstarted-recovery-authority')
      const recoveryConversation = conversation('unstarted-recovery')
      const recoveryLifecycle = await openLifecycle({ root: recoveryRoot })
      const recoveryAllocator = await recoveryLifecycle.attach({
        conversation: conversation('unstarted-recovery-allocator'),
        cwd: fenceRepo,
      })
      const recoveryTarget = ready(await recoveryAllocator.authorize({ kind: 'delegated-write' }))
      await recoveryAllocator.close()
      writeFileSync(
        join(recoveryTarget.checkout, 'unfinished.txt'),
        'kept by the allocation sweep\n'
      )
      const otherAllocator = await recoveryLifecycle.attach({
        conversation: conversation('unstarted-recovery-other-allocator'),
        cwd: fenceRepo,
      })
      const otherTarget = ready(await otherAllocator.authorize({ kind: 'delegated-write' }))
      await otherAllocator.close()
      const recoveryAttachment = await recoveryLifecycle.attach({
        conversation: recoveryConversation,
        cwd: fenceRepo,
      })
      const pendingSwitch = await recoveryAttachment.select({
        taskId: recoveryTarget.taskId!,
        workspaceId: recoveryTarget.workspaceId,
      })
      const sourceWorkspaceId = recoveryAttachment.binding.workspaceId

      const otherInstallation = await openLifecycle({ root: recoveryRoot })
      const otherSelection = { taskId: otherTarget.taskId!, workspaceId: otherTarget.workspaceId }
      await expectWorkspaceError(
        otherInstallation.attach({ conversation: recoveryConversation, cwd: fenceRepo }),
        'blocked'
      )
      await expectWorkspaceError(
        otherInstallation.attach({
          conversation: recoveryConversation,
          cwd: otherTarget.cwd,
          selection: otherSelection,
        }),
        'blocked'
      )
      assert.equal(
        await switchStage(otherInstallation, pendingSwitch.operationId),
        'intent',
        'an attach refused while the conversation is live elsewhere leaves its switch to that host'
      )
      const otherDataHome = join(sandbox, 'other-installation-data')
      mkdirSync(otherDataHome, { recursive: true })
      await expectWorkspaceError(
        otherInstallation.attach({
          conversation: { ...recoveryConversation, dataHome: otherDataHome },
          cwd: fenceRepo,
        }),
        'blocked'
      )

      await recoveryAttachment.close()
      await expectWorkspaceError(
        otherInstallation.attach({ conversation: recoveryConversation, cwd: fenceRepo }),
        'blocked'
      )
      assert.equal(await switchStage(otherInstallation, pendingSwitch.operationId), 'intent')
      await otherInstallation.close()
      await recoveryLifecycle.close()
      const recoveryReopened = await openLifecycle({ root: recoveryRoot })
      const resumedAtSource = await recoveryReopened.attach({
        conversation: recoveryConversation,
        cwd: fenceRepo,
      })
      assert.equal(resumedAtSource.binding.workspaceId, sourceWorkspaceId)
      assert.equal(
        await switchStage(recoveryReopened, pendingSwitch.operationId),
        undefined,
        'the unstarted switch was withdrawn, so it is no longer pending'
      )
      assert.equal(
        ready(await resumedAtSource.authorize({ kind: 'write' })).workspaceId,
        sourceWorkspaceId
      )
      await resumedAtSource.close()
      const targetOwner = await recoveryReopened.attach({
        conversation: conversation('unstarted-recovery-target'),
        cwd: fenceRepo,
        selection: { taskId: recoveryTarget.taskId!, workspaceId: recoveryTarget.workspaceId },
      })
      assert.equal(
        ready(await targetOwner.authorize({ kind: 'write' })).workspaceId,
        recoveryTarget.workspaceId
      )
      await targetOwner.close()
      await recoveryReopened.close()

      const selectingConversation = conversation('unstarted-selection')
      const selectingLifecycle = await openLifecycle({ root: recoveryRoot })
      const selecting = await selectingLifecycle.attach({
        conversation: selectingConversation,
        cwd: fenceRepo,
      })
      const selectingSwitch = await selecting.select({
        taskId: recoveryTarget.taskId!,
        workspaceId: recoveryTarget.workspaceId,
      })
      await selectingLifecycle.close()
      const selectingReopened = await openLifecycle({ root: recoveryRoot })
      const selected = await selectingReopened.attach({
        conversation: selectingConversation,
        cwd: otherTarget.cwd,
        selection: otherSelection,
      })
      assert.equal(selected.binding.workspaceId, otherTarget.workspaceId)
      assert.equal(
        await switchStage(selectingReopened, selectingSwitch.operationId),
        undefined,
        'a selection after the host died withdraws the switch instead of orphaning it'
      )
      await selected.close()
      await selectingReopened.close()
    }
  )

  await claim(
    'inspect names the use of a killed writer as left by an ended session, even while a live reader shares its checkout and after the same conversation is resumed, and a live writer stays active',
    async () => {
      const crashRoot = join(sandbox, 'crash-authority')
      const crashConversation = conversation('crashed-writer')
      await runChild(`
        import { openLifecycle } from ${JSON.stringify(moduleUrl)}
        const lifecycle = await openLifecycle({ root: ${JSON.stringify(crashRoot)} })
        const attachment = await lifecycle.attach({ conversation: ${JSON.stringify(crashConversation)}, cwd: ${JSON.stringify(failureRepo)} })
        await attachment.authorize({ kind: 'write' })
        process.kill(process.pid, 'SIGKILL')
      `).then(
        () => assert.fail('the crashing child must not exit cleanly'),
        () => undefined
      )
      const crashLifecycle = await openLifecycle({ root: crashRoot })
      const liveWriter = await crashLifecycle.attach({
        conversation: conversation('live-writer'),
        cwd: scopedRepo,
      })
      ready(await liveWriter.authorize({ kind: 'write' }))
      const coPresentReader = await crashLifecycle.attach({
        conversation: conversation('co-present-reader'),
        cwd: failureRepo,
      })
      const coPresentRead = ready(await coPresentReader.authorize({ kind: 'read' }))
      const crashViews = await crashLifecycle.inspect({})
      const abandoned = crashViews.find(view => view.path === realpathSync(failureRepo))
      const crashedUse = abandoned?.uses.find(use => use.access === 'write')
      assert.ok(crashedUse)
      assert.equal(abandoned?.outcome, 'blocked', 'a live reader does not hide the dead writer')
      assert.ok(abandoned?.reason?.includes(crashedUse.id))
      assert.ok(!abandoned?.reason?.includes(coPresentRead.useId))
      assert.equal(
        crashViews.find(view => view.path === realpathSync(scopedRepo))?.outcome,
        'active'
      )
      const resumed = await crashLifecycle.attach({
        conversation: crashConversation,
        cwd: failureRepo,
      })
      const resumedView = (await crashLifecycle.inspect({})).find(
        view => view.path === realpathSync(failureRepo)
      )
      assert.equal(
        resumedView?.outcome,
        'blocked',
        'resuming the conversation does not revive its dead use'
      )
      assert.ok(resumedView?.reason?.includes(crashedUse.id))
      await resumed.close()
      await coPresentReader.close()
      await liveWriter.close()
      await crashLifecycle.close()
    }
  )

  await claim(
    'a managed allocation refused for checkout filters before any Git effect keeps the binding and admission, runs no filter and leaves no pending operation',
    async () => {
      const filteredRepo = join(sandbox, 'filtered-repo')
      mkdirSync(filteredRepo)
      git(['init', '--quiet', '-b', 'main'], filteredRepo)
      writeFileSync(join(filteredRepo, 'AGENTS.md'), 'fixture\n')
      writeFileSync(join(filteredRepo, '.gitattributes'), 'AGENTS.md filter=fixture\n')
      git(['add', '.'], filteredRepo)
      git(
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-qm',
          'x',
        ],
        filteredRepo
      )
      const smudged = join(sandbox, 'filtered-smudge-ran')
      git(['config', 'filter.fixture.smudge', `touch ${smudged}`], filteredRepo)
      const filteredRoot = join(sandbox, 'filtered-authority')
      const filteredLifecycle = await openLifecycle({ root: filteredRoot })
      const filteredOwner = await filteredLifecycle.attach({
        conversation: conversation('filtered-owner'),
        cwd: filteredRepo,
      })
      ready(await filteredOwner.authorize({ kind: 'write' }))
      const filteredContender = await filteredLifecycle.attach({
        conversation: conversation('filtered-contender'),
        cwd: filteredRepo,
      })
      const boundBefore = filteredContender.binding
      await expectWorkspaceError(filteredContender.authorize({ kind: 'write' }), 'blocked')
      assert.ok(!existsSync(smudged), 'no checkout filter ran')
      assert.deepEqual(filteredContender.binding, boundBefore)
      assert.equal(
        ready(await filteredContender.authorize({ kind: 'read' })).workspaceId,
        boundBefore.workspaceId,
        'the refusal left admission open'
      )
      assert.deepEqual(
        (await filteredLifecycle.inspect({})).flatMap(view => view.pending),
        [],
        'the refused allocation leaves no pending operation'
      )
      await filteredContender.close()
      await filteredOwner.close()
      await filteredLifecycle.close()
    }
  )

  await claim(
    'the default authority root, resolved from this checkout and from a copied second installation, is the same account-derived path regardless of launch directory, DEV_DATA_HOME or HOME',
    () => {
      const devRoot = new URL('../..', import.meta.url)
      const secondInstallation = join(sandbox, 'second-installation')
      cpSync(new URL('src', devRoot), join(secondInstallation, 'src'), { recursive: true })
      cpSync(new URL('package.json', devRoot), join(secondInstallation, 'package.json'))
      const elsewhere = join(sandbox, 'elsewhere')
      const otherHome = join(sandbox, 'other-home')
      mkdirSync(elsewhere)
      mkdirSync(otherHome)
      const fromFirst = resolveDefaultRoot(devRoot, repo, {
        DEV_DATA_HOME: join(sandbox, 'data-first-installation'),
      })
      const fromSecond = resolveDefaultRoot(pathToFileURL(`${secondInstallation}/`), elsewhere, {
        DEV_DATA_HOME: join(sandbox, 'data-second-installation'),
        HOME: otherHome,
      })
      const accountRoot = join(
        userInfo().homedir,
        'Library',
        'Application Support',
        'dev',
        'workspace-authority'
      )
      assert.equal(fromFirst, accountRoot, 'the default root derives from the OS account')
      assert.equal(fromSecond, fromFirst, 'a second installation resolves the same default root')
      for (const excluded of [
        fileURLToPath(devRoot),
        secondInstallation,
        repo,
        elsewhere,
        otherHome,
      ])
        assert.ok(!inside(excluded, fromFirst), `the default root is not under ${excluded}`)
    }
  )

  const raceRoot = join(sandbox, 'incarnation-race')
  const raceToken = join(sandbox, 'incarnation-race-token')
  const raceDone = join(sandbox, 'incarnation-race-done')
  await claim(
    'inspection probing an incarnation from other processes while its owner acquires and releases it writes nothing to the authority and never makes the release fail',
    async () => {
      mkdirSync(raceRoot, { mode: 0o700 })
      await runChild(`
        import { WorkspaceAuthority } from ${srcSpecifier('workspace/authority.ts')}
        new WorkspaceAuthority(${JSON.stringify(raceRoot)}).initialize()
      `)
      const owner = runChild(`
        import { renameSync, writeFileSync } from 'node:fs'
        import { authorityPaths } from ${srcSpecifier('workspace/authority-root.ts')}
        import { acquireConversationPresence } from ${srcSpecifier('workspace/gates.ts')}
        const paths = authorityPaths(${JSON.stringify(raceRoot)})
        const errors = []
        for (let cycle = 0; cycle < 180; cycle += 1) {
          try {
            const presence = acquireConversationPresence(paths, 'race-' + (cycle % 4))
            writeFileSync(${JSON.stringify(`${raceToken}.next`)}, presence.incarnation)
            renameSync(${JSON.stringify(`${raceToken}.next`)}, ${JSON.stringify(raceToken)})
            const until = performance.now() + 1
            while (performance.now() < until) {}
            presence.release()
          } catch (error) {
            errors.push(String(error.message))
          }
        }
        writeFileSync(${JSON.stringify(raceDone)}, '')
        console.log(JSON.stringify({ errors: errors.slice(0, 5), failed: errors.length }))
      `)
      const inspector = () =>
        runChild(`
          import { existsSync, readFileSync } from 'node:fs'
          import { authorityPaths } from ${srcSpecifier('workspace/authority-root.ts')}
          import { incarnationHeld } from ${srcSpecifier('workspace/gates.ts')}
          const paths = authorityPaths(${JSON.stringify(raceRoot)})
          const errors = []
          let held = 0
          while (!existsSync(${JSON.stringify(raceDone)})) {
            if (!existsSync(${JSON.stringify(raceToken)})) continue
            try {
              if (incarnationHeld(paths, readFileSync(${JSON.stringify(raceToken)}, 'utf8'))) held += 1
            } catch (error) {
              errors.push(String(error.message))
            }
          }
          console.log(JSON.stringify({ errors: errors.slice(0, 5), failed: errors.length, held }))
        `)
      const [ownerResult, ...inspectorResults] = (
        await Promise.all([owner, inspector(), inspector()])
      ).map(
        output =>
          JSON.parse(output) as {
            readonly errors: readonly string[]
            readonly failed: number
            readonly held?: number
          }
      )
      assert.deepEqual(ownerResult, { errors: [], failed: 0 }, 'every release succeeded')
      for (const result of inspectorResults) {
        assert.deepEqual([result.failed, result.errors], [0, []], 'every probe answered')
        assert.ok((result.held ?? 0) > 0, 'the probes observed a live incarnation')
      }
      const incarnations = join(raceRoot, 'gates', 'incarnations')
      assert.deepEqual(
        existsSync(incarnations) ? readdirSync(incarnations) : [],
        [],
        'no incarnation gate was left or recreated'
      )
    }
  )

  await claim(
    'an inspection racing a conversation that closes cleanly never reports its settled uses as left by an ended session',
    async () => {
      const closingRepo = join(sandbox, 'clean-close-repo')
      initRepository(closingRepo, 'tracked.txt', 'clean close fixture\n')
      const closingDone = join(sandbox, 'clean-close-done')
      const closing = conversation('clean-close')
      const registering = await openLifecycle({ root })
      await (await registering.attach({ conversation: closing, cwd: closingRepo })).close()
      await registering.close()
      const owner = runChild(`
        import { writeFileSync } from 'node:fs'
        import { openLifecycle } from ${JSON.stringify(moduleUrl)}
        const lifecycle = await openLifecycle({ root: ${JSON.stringify(root)} })
        const conversation = ${JSON.stringify(closing)}
        for (let cycle = 0; cycle < 45; cycle += 1) {
          const attachment = await lifecycle.attach({ conversation, cwd: ${JSON.stringify(closingRepo)} })
          await attachment.authorize({ kind: 'write' })
          await attachment.close()
        }
        await lifecycle.close()
        writeFileSync(${JSON.stringify(closingDone)}, '')
      `)
      const inspector = () =>
        runChild(`
          import { existsSync } from 'node:fs'
          import { openLifecycle } from ${JSON.stringify(moduleUrl)}
          const lifecycle = await openLifecycle({ root: ${JSON.stringify(root)} })
          const abandoned = []
          let inspections = 0
          while (!existsSync(${JSON.stringify(closingDone)})) {
            for (const view of await lifecycle.inspect({ cwd: ${JSON.stringify(closingRepo)} }))
              if (view.reason.includes('of ended sessions may still be running')) abandoned.push(view.reason)
            inspections += 1
          }
          await lifecycle.close()
          console.log(JSON.stringify({ abandoned: abandoned.slice(0, 3), inspections }))
        `)
      const [, ...inspected] = await Promise.all([owner, inspector(), inspector()])
      for (const output of inspected) {
        const result = JSON.parse(output) as {
          readonly abandoned: readonly string[]
          readonly inspections: number
        }
        assert.deepEqual(result.abandoned, [], 'no settled use was reported as abandoned')
        assert.ok(result.inspections > 0, 'the inspector raced the closing conversation')
      }
    }
  )

  await claim(
    'a second handoff of a switch already under way, as a quit would send, is refused for review instead of recording the switch as cancelled, and the switch still completes',
    async () => {
      const switchingRepo = join(sandbox, 'double-handoff-repo')
      initRepository(switchingRepo, 'tracked.txt', 'double handoff fixture\n')
      const switching = await openLifecycle({ root })
      const holder = await switching.attach({
        conversation: conversation('double-handoff-holder'),
        cwd: switchingRepo,
      })
      assert.equal((await holder.authorize({ kind: 'write' })).kind, 'ready')
      const mover = await switching.attach({
        conversation: conversation('double-handoff-mover'),
        cwd: switchingRepo,
      })
      const admission = await mover.authorize({ kind: 'write' })
      if (admission.kind !== 'handoff') throw new Error('The contended writer was not isolated')
      const { handoff } = admission
      const stage = async () =>
        (await switching.inspect({ cwd: switchingRepo }))
          .flatMap(view => view.pending)
          .find(item => item.id === handoff.operationId)?.stage
      const hostReached = deferred<void>()
      const switchFinished = deferred<'confirmed'>()
      const firstSwitch = mover.handoff(handoff, () => {
        hostReached.resolve()
        return switchFinished.promise
      })
      await hostReached.promise
      await expectWorkspaceError(
        mover.handoff(handoff, async () => 'cancelled'),
        'review-required'
      )
      assert.equal(await stage(), 'started', 'the switch is still recorded as started')
      switchFinished.resolve('confirmed')
      await firstSwitch
      assert.equal(mover.binding.workspaceId, handoff.target.workspaceId)
      assert.equal(await stage(), undefined, 'the confirmed switch is no longer pending')
      await mover.close()
      await holder.close()
      await switching.close()
    }
  )

  await claim(
    'a non-canonical store layout is refused with the discard steps, never migrated, and stays byte-identical',
    async () => {
      const invalidRoot = join(sandbox, 'non-canonical-authority')
      const invalidRepo = join(sandbox, 'non-canonical-repo')
      initRepository(invalidRepo, 'tracked.txt', 'non-canonical schema fixture\n')
      const creating = await openLifecycle({ root: invalidRoot })
      const owner = await creating.attach({
        conversation: conversation('non-canonical-schema'),
        cwd: invalidRepo,
      })
      await owner.close()
      await creating.close()
      const catalog = join(invalidRoot, 'catalog.sqlite')
      const altered = new DatabaseSync(catalog)
      altered.exec('CREATE TABLE unexpected(value TEXT NOT NULL) STRICT')
      altered.close()
      const before = readFileSync(catalog)
      const refused = openLifecycle({ root: invalidRoot }).then(async reopened => {
        try {
          return await reopened.inspect({ cwd: invalidRepo })
        } finally {
          await reopened.close()
        }
      })
      await assert.rejects(
        refused,
        error =>
          error instanceof WorkspaceError &&
          error.outcome === 'unavailable' &&
          error.message.includes('wrong schema') &&
          error.message.includes('Quit all dev sessions')
      )
      assert.deepEqual(readFileSync(catalog), before)
    }
  )

  for (const kind of ['catalog', 'shard'] as const) {
    await claim(`unknown ${kind} metadata is refused without changing its bytes`, async () => {
      const invalidRoot = join(sandbox, `unknown-${kind}-authority`)
      const invalidRepo = join(sandbox, `unknown-${kind}-repo`)
      initRepository(invalidRepo, 'tracked.txt', 'unknown metadata fixture\n')
      const creating = await openLifecycle({ root: invalidRoot })
      const owner = await creating.attach({
        conversation: conversation(`unknown-${kind}`),
        cwd: invalidRepo,
      })
      const { repositoryId } = ready(await owner.authorize({ kind: 'read' }))
      await owner.close()
      await creating.close()
      const path =
        kind === 'catalog'
          ? join(invalidRoot, 'catalog.sqlite')
          : join(invalidRoot, 'repos', repositoryId, 'records.sqlite')
      const altered = new DatabaseSync(path)
      altered.prepare(`INSERT INTO ${kind}_meta(key, value) VALUES(?, ?)`).run('unknown_key', '1')
      altered.close()
      const before = readFileSync(path)
      const refused = openLifecycle({ root: invalidRoot }).then(async reopened => {
        try {
          return await reopened.inspect({ cwd: invalidRepo })
        } finally {
          await reopened.close()
        }
      })
      await expectWorkspaceError(refused, 'review-required')
      assert.deepEqual(readFileSync(path), before)
    })
  }

  await claim(
    'a retained authority detects external catalog, repository cache and shard commits via PRAGMA data_version and revalidates',
    async () => {
      for (const target of ['catalog-meta', 'catalog-repo', 'shard-meta'] as const) {
        const dvRoot = join(sandbox, `dv-${target}-authority`)
        const dvRepo = join(sandbox, `dv-${target}-repo`)
        initRepository(dvRepo, 'tracked.txt', `dv ${target} fixture\n`)
        const live = await openLifecycle({ root: dvRoot })
        const attachment = await live.attach({
          conversation: conversation(`dv-${target}`),
          cwd: dvRepo,
        })
        try {
          const { repositoryId } = ready(await attachment.authorize({ kind: 'read' }))
          assert.equal((await live.inspect({ cwd: dvRepo })).length, 1)
          const dbPath =
            target === 'shard-meta'
              ? join(dvRoot, 'repos', repositoryId, 'records.sqlite')
              : join(dvRoot, 'catalog.sqlite')
          const external = new DatabaseSync(dbPath)
          if (target === 'catalog-meta')
            external
              .prepare('INSERT INTO catalog_meta(key, value) VALUES(?, ?)')
              .run('external_unknown', '1')
          else if (target === 'catalog-repo')
            external
              .prepare('UPDATE repositories SET common_path = ? WHERE id = ?')
              .run(join(sandbox, 'moved-externally'), repositoryId)
          else
            external
              .prepare('INSERT INTO shard_meta(key, value) VALUES(?, ?)')
              .run('external_unknown', '1')
          external.close()
          await expectWorkspaceError(
            target === 'catalog-repo'
              ? attachment.authorize({ kind: 'read' })
              : live.inspect({ cwd: dvRepo }),
            'review-required'
          )
        } finally {
          await attachment.close().catch(() => undefined)
          await live.close()
        }
      }
    }
  )

  await claim(
    'missing or superseded catalog lookup rows recover by scanning shards and backfilling the catalog index',
    async () => {
      const lagRoot = join(sandbox, 'catalog-lag-authority')
      const lagRepo = join(sandbox, 'catalog-lag-repo')
      const otherRepo = join(sandbox, 'catalog-lag-other-repo')
      initRepository(lagRepo, 'tracked.txt', 'catalog lag fixture\n')
      initRepository(otherRepo, 'other.txt', 'catalog lag other fixture\n')
      const session = conversation('catalog-lag')
      const otherSession = conversation('catalog-lag-other')
      const initial = await openLifecycle({ root: lagRoot })
      const attached = await initial.attach({ conversation: session, cwd: lagRepo })
      const grant = ready(await attached.authorize({ kind: 'write' }))
      assert.ok(grant.taskId !== undefined)
      const otherAttached = await initial.attach({ conversation: otherSession, cwd: otherRepo })
      const otherGrant = ready(await otherAttached.authorize({ kind: 'read' }))
      await otherAttached.close()
      await attached.close()
      await initial.close()

      const catalog = new DatabaseSync(join(lagRoot, 'catalog.sqlite'))
      const initialBindingRow = catalog
        .prepare('SELECT conversation_key FROM binding_repos WHERE repository_id = ?')
        .get(grant.repositoryId) as { conversation_key: string } | undefined
      assert.ok(initialBindingRow !== undefined)
      const bindingKey = initialBindingRow.conversation_key
      catalog.exec(
        'DELETE FROM binding_repos; DELETE FROM workspace_repos; DELETE FROM task_repos;'
      )
      catalog.close()

      const second = await openLifecycle({ root: lagRoot })
      const locker = new DatabaseSync(join(lagRoot, 'catalog.sqlite'))
      try {
        locker.exec('BEGIN IMMEDIATE')
        try {
          const underBusy = await second.attach({ conversation: session, cwd: lagRepo })
          assert.equal(underBusy.binding.workspaceId, grant.workspaceId)
          assert.equal(underBusy.binding.taskId, grant.taskId)
          await underBusy.close()
        } finally {
          locker.exec('ROLLBACK')
          locker.close()
        }

        const resumed = await second.attach({ conversation: session, cwd: lagRepo })
        assert.equal(resumed.binding.workspaceId, grant.workspaceId)
        assert.equal(resumed.binding.taskId, grant.taskId)
        await resumed.close()

        const views = await second.inspect({ taskId: grant.taskId })
        assert.equal(views.length, 1)
        assert.equal(views[0]?.workspaceId, grant.workspaceId)

        const verify = new DatabaseSync(join(lagRoot, 'catalog.sqlite'))
        try {
          const indexedBinding = verify
            .prepare('SELECT repository_id FROM binding_repos WHERE conversation_key = ?')
            .get(bindingKey) as { repository_id: string } | undefined
          assert.equal(indexedBinding?.repository_id, grant.repositoryId)

          verify
            .prepare(
              'INSERT OR REPLACE INTO binding_repos(conversation_key, repository_id) VALUES(?, ?)'
            )
            .run(bindingKey, otherGrant.repositoryId)
        } finally {
          verify.close()
        }

        const recovered = await second.attach({ conversation: session, cwd: lagRepo })
        assert.equal(recovered.binding.workspaceId, grant.workspaceId)
        assert.equal(recovered.binding.taskId, grant.taskId)
        await recovered.close()

        const released = await second.release(grant.taskId)
        assert.equal(released.length, 1)
        assert.equal(released[0]?.outcome, 'released')

        const rechecked = new DatabaseSync(join(lagRoot, 'catalog.sqlite'))
        try {
          const updatedBinding = rechecked
            .prepare('SELECT repository_id FROM binding_repos WHERE conversation_key = ?')
            .get(bindingKey) as { repository_id: string } | undefined
          assert.equal(updatedBinding?.repository_id, grant.repositoryId)
          const indexedTask = rechecked
            .prepare('SELECT repository_id FROM task_repos WHERE task_id = ?')
            .get(grant.taskId) as { repository_id: string } | undefined
          assert.equal(indexedTask?.repository_id, grant.repositoryId)
        } finally {
          rechecked.close()
        }
      } finally {
        await second.close()
      }
    }
  )

  await claim(
    'cached kqueue-watched authority connections detect sidecar chmod, protocol.lock chmod, shard chmod and close during withHandles',
    async () => {
      const watchRoot = join(sandbox, 'kqueue-tamper-authority')
      const authority = new WorkspaceAuthority(watchRoot)
      try {
        const ns = authority.initialize()
        assert.equal(authority.existingNamespaceId(), ns)
        const walPath = `${authority.paths.catalog}-wal`
        assert.ok(existsSync(walPath), 'catalog WAL sidecar exists after initialization')
        chmodSync(walPath, 0o644)
        assert.throws(
          () => authority.existingNamespaceId(),
          error =>
            error instanceof WorkspaceError && /Unsafe SQLite companion file:/.test(error.message)
        )
        if (existsSync(walPath)) chmodSync(walPath, 0o600)
        assert.equal(authority.existingNamespaceId(), ns)
        chmodSync(authority.paths.protocol, 0o644)
        assert.throws(
          () => authority.existingNamespaceId(),
          error =>
            error instanceof WorkspaceError &&
            /Dev storage file is not private to this account:/.test(error.message)
        )
        chmodSync(authority.paths.protocol, 0o600)
        assert.equal(authority.existingNamespaceId(), ns)
        const repoId = authority.registerRepository(canonicalGitWorkspace(repo))
        authority.inShard(repoId, () => undefined)
        const shardPath = authority.shardPath(repoId)
        chmodSync(shardPath, 0o644)
        assert.throws(
          () => authority.inShard(repoId, () => undefined),
          error =>
            error instanceof WorkspaceError &&
            /Dev storage file is not private to this account:/.test(error.message)
        )
        chmodSync(shardPath, 0o600)
        authority.inShard(repoId, () => undefined)
        authority.withHandles(() => {
          authority.close()
        })
        assert.throws(
          () => authority.existingNamespaceId(),
          error =>
            error instanceof WorkspaceError && /Dev checkout service is closed/.test(error.message)
        )
      } finally {
        authority.close()
      }
    }
  )

  await claim(
    'incomplete or missing authority storage ID names missing files and direct reset commands during initialize and inspectExisting',
    async () => {
      const cases = [
        {
          name: "incomplete it's protocol",
          missing: ['protocol.lock'],
          summary: '(protocol.lock is missing)',
          reset: `Run: rm -rf -- '${sandbox}/incomplete it'\\''s protocol'`,
        },
        {
          name: 'incomplete-catalog',
          missing: ['catalog.sqlite'],
          summary: '(catalog.sqlite is missing)',
          reset: `Run: rm -rf -- '${sandbox}/incomplete-catalog'`,
        },
        {
          name: 'incomplete-both',
          missing: ['protocol.lock', 'catalog.sqlite'],
          summary: '(protocol.lock and catalog.sqlite are missing)',
          reset: `Run: rm -rf -- '${sandbox}/incomplete-both'`,
        },
      ] as const
      for (const scenario of cases) {
        const incompleteRoot = join(sandbox, scenario.name)
        const setupAuthority = new WorkspaceAuthority(incompleteRoot)
        try {
          setupAuthority.initialize()
          if (scenario.missing.length === 2)
            writeFileSync(join(setupAuthority.paths.repos, 'orphan'), 'data\n')
        } finally {
          setupAuthority.close()
        }
        for (const file of scenario.missing) rmSync(join(incompleteRoot, file))
        const expected = (error: unknown): boolean =>
          error instanceof WorkspaceError &&
          error.outcome === 'review-required' &&
          error.message.includes(`${scenario.summary}: ${incompleteRoot}`) &&
          error.message.includes(scenario.reset) &&
          error.message.includes('Run: git worktree prune')
        const inspector = new WorkspaceAuthority(incompleteRoot)
        try {
          assert.throws(() => inspector.inspectExisting(), expected)
          assert.throws(() => inspector.initialize(), expected)
        } finally {
          inspector.close()
        }
      }
    }
  )

  await claim(
    'WorkspaceAuthority keeps verifying SQLite privacy after a vnode watcher poll error and on catalog reopen',
    async () => {
      const watchRoot = join(sandbox, 'vnode-error-root')
      const authority = new WorkspaceAuthority(watchRoot)
      const addon = native() as { vnodeWatcherPoll: DevNative['vnodeWatcherPoll'] }
      const originalPoll = addon.vnodeWatcherPoll
      try {
        authority.initialize()
        const repoId = authority.registerRepository(canonicalGitWorkspace(repo))
        authority.inShard(repoId, () => undefined)
        const shardDir = join(authority.paths.repos, repoId)
        const shardPath = join(shardDir, 'records.sqlite')
        const benign = join(shardDir, 'benign.tmp')
        writeFileSync(benign, 'x', { mode: 0o600 })
        rmSync(benign)
        authority.inShard(repoId, () => undefined)
        chmodSync(shardPath, 0o644)
        assert.throws(
          () => authority.inShard(repoId, () => undefined),
          error => error instanceof WorkspaceError && error.outcome === 'unavailable'
        )
        chmodSync(shardPath, 0o600)
        authority.inShard(repoId, () => undefined)
        let tripped = false
        addon.vnodeWatcherPoll = id => {
          if (!tripped) {
            tripped = true
            throw new Error('injected vnodeWatcherPoll failure')
          }
          return originalPoll(id)
        }
        authority.inShard(repoId, () => undefined)
        assert.equal(tripped, true)
        authority.inShard(repoId, () => undefined)
        chmodSync(authority.paths.catalog, 0o644)
        assert.throws(
          () => authority.inShard(repoId, () => undefined),
          error => error instanceof WorkspaceError && error.outcome === 'unavailable'
        )
        chmodSync(authority.paths.catalog, 0o600)
        chmodSync(watchRoot, 0o755)
        assert.throws(
          () => authority.inShard(repoId, () => undefined),
          error => error instanceof WorkspaceError && error.outcome === 'unavailable'
        )
        chmodSync(watchRoot, 0o700)
      } finally {
        addon.vnodeWatcherPoll = originalPoll
        chmodSync(watchRoot, 0o700)
        if (existsSync(authority.paths.catalog)) chmodSync(authority.paths.catalog, 0o600)
        authority.close()
      }
    }
  )

  await claim(
    'APFS case-mismatched paths preserve containment, cloud-folder rejection, symlink upgrade safety and WorkspaceEngine.close cleanup',
    async () => {
      assert.ok(
        unsupportedAuthorityStorage({
          path: '/Users/example/Library/cloudstorage/dev-root',
          home: '/Users/example',
          filesystem: { type: 'apfs', local: true, mountPoint: '/' },
        }) !== undefined
      )

      const upgradeRepo = join(sandbox, 'upgrade-symlink-repo')
      const symlinkTarget = join(sandbox, 'upgrade-symlink-target')
      initRepository(upgradeRepo, 'README.md', 'upgrade symlink test\n')
      mkdirSync(symlinkTarget, { mode: 0o700 })
      symlinkSync(symlinkTarget, join(upgradeRepo, '.dev'))
      const upgradeAuthority = new WorkspaceAuthority(join(sandbox, 'upgrade-symlink-root'))
      try {
        upgradeAuthority.initialize()
        assert.throws(
          () => claimUpgradeWorktree(upgradeAuthority, upgradeRepo),
          error => error instanceof WorkspaceError && error.outcome === 'review-required'
        )
        assert.equal(existsSync(join(symlinkTarget, 'upgrade')), false)
      } finally {
        upgradeAuthority.close()
      }

      const caseRoot = join(sandbox, 'apfs-case-root')
      const caseRepo = join(sandbox, 'apfs-case-repo')
      initRepository(caseRepo, 'README.md', 'case test\n')
      mkdirSync(join(caseRepo, 'SubDir'))
      const caseLifecycle = await openLifecycle({ root: caseRoot })
      const secondEngine = new WorkspaceEngine(caseRoot)
      try {
        const lowerSub = join(caseRepo, 'subdir')
        const caseInsensitive = existsSync(lowerSub)
        if (caseInsensitive) {
          const attached = await caseLifecycle.attach({
            conversation: conversation('apfs-case'),
            cwd: lowerSub,
          })
          assert.equal(attached.binding.cwd, join(realpathSync.native(caseRepo), 'SubDir'))
          const delegated = ready(
            await attached.authorize({
              kind: 'delegated-write',
              execution: processExecution('apfs-delegated'),
            })
          )
          const mismatchedManaged = delegated.checkout.replace('/worktrees/', '/WORKTREES/')
          await assert.rejects(
            () =>
              attached.authorize({
                kind: 'foreign-write',
                cwd: mismatchedManaged,
              }),
            error =>
              error instanceof WorkspaceError &&
              error.outcome === 'invalid' &&
              /Ask the conversation using that checkout/.test(error.message)
          )
          await attached.close()
        }
        const firstConversation = conversation('engine-close-first')
        const secondConversation = conversation('engine-close-second')
        const first = await secondEngine.attach({ conversation: firstConversation, cwd: caseRepo })
        const second = await secondEngine.attach({
          conversation: secondConversation,
          cwd: caseRepo,
        })
        assert.notEqual(first.token, second.token)
        const addon = native() as { flockRelease: DevNative['flockRelease'] }
        const originalRelease = addon.flockRelease
        let failedOnce = false
        addon.flockRelease = fd => {
          if (!failedOnce) {
            failedOnce = true
            originalRelease(fd)
            throw new Error('close: Input/output error')
          }
          originalRelease(fd)
        }
        try {
          await assert.rejects(() => secondEngine.close(), /Input\/output error/)
          assert.equal(failedOnce, true)
        } finally {
          addon.flockRelease = originalRelease
        }
        await assert.rejects(
          () => secondEngine.attach({ conversation: conversation('engine-closed'), cwd: caseRepo }),
          /closed/
        )
        const reacquired = acquireConversationPresence(
          authorityPaths(caseRoot),
          conversationRecord(secondConversation).identity,
          0
        )
        reacquired.release()
        const retryProbe = acquireConversationPresence(
          authorityPaths(caseRoot),
          conversationRecord(conversation('hold-lock-close-error')).identity,
          0
        )
        let calls = 0
        addon.flockRelease = fd => {
          calls += 1
          originalRelease(fd)
          throw new Error('close: Input/output error')
        }
        try {
          assert.throws(
            () => retryProbe.release(),
            error => error instanceof WorkspaceError && /Input\/output error/.test(error.message)
          )
          assert.equal(calls, 2)
          retryProbe.release()
          assert.equal(calls, 2)
        } finally {
          addon.flockRelease = originalRelease
        }
      } finally {
        await caseLifecycle.close()
        await secondEngine.close()
      }
    }
  )

  await claim(
    'bulk inspection skips corrupt uses on removed checkouts while taskWorkspaces flags a reservation whose checkout row is missing',
    async () => {
      const bulkRepo = join(sandbox, 'bulk-inspect-repo')
      initRepository(bulkRepo, 'tracked.txt', 'bulk inspect fixture\n')
      const bulkRoot = join(sandbox, 'bulk-inspect-authority')
      const bulkLifecycle = await openLifecycle({ root: bulkRoot })
      try {
        const owner = await bulkLifecycle.attach({
          conversation: conversation('bulk-owner'),
          cwd: bulkRepo,
        })
        const grant = ready(await owner.authorize({ kind: 'write' }))
        assert.ok(grant.taskId !== undefined)
        const { taskId } = grant
        await owner.close()
        const shardDb = new DatabaseSync(
          join(authorityPaths(bulkRoot).repos, grant.repositoryId, 'records.sqlite')
        )
        try {
          const removedId = '00000000-0000-4000-8000-000000000001'
          shardDb
            .prepare(
              'INSERT INTO workspaces(id,path_key,path,origin,status,revision,payload) VALUES(?,?,?,?,?,?,?)'
            )
            .run(
              removedId,
              'removed-key',
              join(sandbox, 'gone-checkout'),
              'managed',
              'removed',
              1,
              JSON.stringify({
                id: removedId,
                repositoryId: grant.repositoryId,
                path: join(sandbox, 'gone-checkout'),
                pathKey: 'removed-key',
                gitAdminPath: join(sandbox, 'gone-admin'),
                commonPath: join(bulkRepo, '.git'),
                objectFormat: 'sha1',
                origin: 'managed',
                status: 'removed',
                revision: 1,
                createdAt: 1,
              })
            )
          shardDb
            .prepare(
              'INSERT INTO uses(id,workspace_id,task_id,reservation_id,acquisition_id,access,stage,within_use_id,revision,payload) VALUES(?,?,?,?,?,?,?,?,?,?)'
            )
            .run(
              'corrupt-use-removed',
              removedId,
              null,
              null,
              null,
              'read',
              'quiescent',
              null,
              0,
              '{corrupt'
            )
        } finally {
          shardDb.close()
        }
        const views = await bulkLifecycle.inspect({})
        assert.equal(views.length, 1, 'bulk inspect skips removed checkout and its corrupt uses')
        assert.equal(views[0]?.workspaceId, grant.workspaceId)
        const danglingDb = new DatabaseSync(
          join(authorityPaths(bulkRoot).repos, grant.repositoryId, 'records.sqlite')
        )
        try {
          danglingDb.exec('PRAGMA foreign_keys = OFF')
          danglingDb.prepare('DELETE FROM workspaces WHERE id=?').run(grant.workspaceId)
        } finally {
          danglingDb.close()
        }
        const authority = new WorkspaceAuthority(bulkRoot)
        try {
          assert.throws(
            () => taskWorkspaces(authority, taskId),
            error =>
              error instanceof WorkspaceError &&
              error.outcome === 'review-required' &&
              /Checkout kept for task is missing/.test(error.message)
          )
        } finally {
          authority.close()
        }
      } finally {
        await bulkLifecycle.close()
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
