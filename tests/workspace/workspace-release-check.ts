import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  WorkspaceError,
  type WorkspaceHandoff,
  type SweepReceipt,
  type WorkspaceAssessment,
  type WorkspaceId,
  type WorkspaceReleaseResult,
} from '../../src/workspace/domain.ts'
import { terminalNextText } from '../../src/workspace/labels.ts'
import { gitResult } from '../../src/workspace/git.ts'
import {
  WorkspaceToolInputSchema,
  makeWorkspaceTool,
  workspaceToolParameters,
} from '../../src/workspace/tool.ts'
import type * as PiAi from '@earendil-works/pi-ai'
import type { JsonObject, Tool } from '@earendil-works/pi-ai'
import {
  existingTaskArtifacts,
  formatReleaseResults,
  releaseExitCode,
  releasePlan,
  reservedViews,
  sweepExitCode,
} from '../../src/workspace/command.ts'
import { tasksToRelease } from '../../src/launcher/quit-display.ts'
import { hash, newId } from '../../src/workspace/platform.ts'
import { native, type DevNative } from '../../src/core/native.ts'
import { WorkspaceAuthority, inDb } from '../../src/workspace/authority.ts'
import { conversationRecord } from '../../src/workspace/attachment.ts'
import {
  confirmedReleases,
  putOperation,
  type AllocationOperationRecord,
} from '../../src/workspace/records.ts'
import { releaseTask } from '../../src/workspace/release.ts'
import {
  conversationInUse,
  retentionFacts,
  withBatchedDisposableConversations,
  withDisposableConversation,
} from '../../src/workspace/retention.ts'
import {
  CoordinationError,
  acquireConversationFileGate,
  acquireConversationGate,
  acquireMaintenance,
  acquirePathGates,
  acquireRuntime,
  acquireStructureGate,
  conversationFileHeld,
  releaseGates,
} from '../../src/workspace/runtime-coordination.ts'
import { authorityPaths } from '../../src/workspace/authority-root.ts'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Scope from 'effect/Scope'
import { switchNotRequested, type SwitchRequest } from '../../src/workspace/model-text.ts'
import { classifyError } from '../../scripts/usage-facts.ts'
import { loadInstalledPi, makeClaims } from './workspace-check-support.ts'
import { verdictName } from './workspace-completion-fixtures.ts'
import { FAULT_EXIT_CODE, type ReleaseFault } from './workspace-release-fault-preload.ts'
import {
  openLifecycle,
  type TestAttachment,
  type TestLifecycle,
} from './workspace-test-lifecycle.ts'

const { validateToolArguments } = await (
  await loadInstalledPi()
).importFromPi<typeof PiAi>('../pi-ai/dist/index.js')

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'dev-workspace-release-check-')))
const root = join(sandbox, 'authority')
const FAULT_PRELOAD = new URL('./workspace-release-fault-preload.ts', import.meta.url).href
const { claim, passed } = makeClaims()

const git = (args: readonly string[], cwd: string): string =>
  execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim()
let repoTemplate: { readonly dir: string; readonly head: string } | undefined
const initRepository = (path: string): string => {
  if (repoTemplate === undefined) {
    const dir = join(sandbox, '.repo-template')
    mkdirSync(dir, { recursive: true })
    git(['init', '--quiet', '-b', 'main'], dir)
    git(['config', 'user.name', 'Release Check'], dir)
    git(['config', 'user.email', 'release-check@example.invalid'], dir)
    writeFileSync(join(dir, 'tracked.txt'), 'tracked\n')
    writeFileSync(join(dir, '.gitignore'), 'build/\ncache/\n*.log\n')
    git(['add', '.'], dir)
    git(['commit', '--quiet', '-m', 'fixture'], dir)
    repoTemplate = { dir, head: git(['rev-parse', 'HEAD'], dir) }
  }
  cpSync(repoTemplate.dir, path, { recursive: true })
  return repoTemplate.head
}
let conversationCount = 0
const conversation = () => {
  conversationCount += 1
  const dataHome = join(sandbox, `data-${conversationCount}`)
  mkdirSync(dataHome, { recursive: true })
  const sessionFile = join(dataHome, 'session.jsonl')
  writeFileSync(sessionFile, '{}\n', { mode: 0o600 })
  return { sessionId: `session-${conversationCount}`, sessionFile, dataHome }
}
const expectError = async (
  promise: Promise<unknown>,
  outcome: WorkspaceError['outcome'],
  names: readonly string[] = []
): Promise<WorkspaceError> => {
  try {
    await promise
  } catch (cause) {
    assert.ok(cause instanceof WorkspaceError, `expected a WorkspaceError, got ${String(cause)}`)
    assert.equal(cause.outcome, outcome, cause.message)
    for (const name of names) assert.ok(cause.message.includes(name), cause.message)
    return cause
  }
  throw new Error(`expected a ${outcome} refusal`)
}
const ready = (result: Awaited<ReturnType<TestAttachment['authorize']>>) => {
  if (result.kind !== 'ready')
    throw new Error(`expected a ready grant, got ${JSON.stringify(result)}`)
  return result.grant
}
const requireTask = (id: WorkspaceId | undefined): WorkspaceId => {
  if (id === undefined) throw new Error('a write grant carries a task identity')
  return id
}
const only = (assessments: readonly WorkspaceAssessment[], workspaceId: string) => {
  const found = assessments.find(item => item.workspaceId === workspaceId)
  if (found === undefined) throw new Error(`no assessment for ${workspaceId}`)
  return found
}
type WorkspaceReleaseRow = Extract<WorkspaceReleaseResult, { readonly kind: 'workspace' }>
const workspaceResults = (results: readonly WorkspaceReleaseResult[]): WorkspaceReleaseRow[] =>
  results.filter((result): result is WorkspaceReleaseRow => result.kind === 'workspace')
const outcomes = (results: readonly WorkspaceReleaseResult[]) =>
  workspaceResults(results).map(result => [result.workspaceId, result.outcome])
const resultOf = (results: readonly WorkspaceReleaseResult[], workspaceId: string) => {
  const found = workspaceResults(results).find(item => item.workspaceId === workspaceId)
  if (found === undefined) throw new Error(`no release result for ${workspaceId}`)
  return found
}
const reply = (details: unknown) =>
  details as {
    readonly artifacts?: string
    readonly resumed?: string
    readonly taskId?: string
    readonly workspaceId?: string
    readonly origin?: string
    readonly paused?: readonly unknown[]
    readonly sourceDirty?: {
      readonly tracked: number
      readonly untracked: number
      readonly path: string
    }
    readonly path?: string
  }

const registered = (repo: string) =>
  git(['worktree', 'list', '--porcelain'], repo)
    .split('\n')
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length))
const allocateManaged = async (lifecycle: TestLifecycle, cwd: string) => {
  const owner = await lifecycle.attach({ conversation: conversation(), cwd })
  try {
    const write = ready(await owner.authorize({ kind: 'write' }))
    const taskId = requireTask(write.taskId)
    const managed = ready(await owner.authorize({ kind: 'delegated-write' }))
    assert.equal(managed.taskId, taskId)
    return { taskId, repoWorkspaceId: write.workspaceId, managed }
  } finally {
    await owner.close()
  }
}

let topLifecycle: TestLifecycle | undefined

try {
  const repo = join(sandbox, 'repo')
  const mainCommit = initRepository(repo)
  const lifecycle = await openLifecycle({ root })
  topLifecycle = lifecycle
  let checkouts = 0
  const userCheckout = (repository: string = repo): string => {
    checkouts += 1
    const path = join(sandbox, `checkout-${checkouts}`)
    git(['worktree', 'add', '--quiet', '-b', `checkout-${checkouts}`, path, 'main'], repository)
    return path
  }
  const deliverBranch = (checkout: string, into: string = repo): string => {
    const name = `delivered-${newId()}`
    git(['switch', '--quiet', '-c', name], checkout)
    writeFileSync(join(checkout, `${name}.txt`), `${name}\n`)
    git(['add', `${name}.txt`], checkout)
    git(['commit', '--quiet', '-m', name], checkout)
    git(['merge', '--quiet', '--ff-only', name], into)
    return git(['rev-parse', 'HEAD'], checkout)
  }

  const holder = await lifecycle.attach({ conversation: conversation(), cwd: repo })
  let held: ReturnType<typeof ready>
  let taskA: WorkspaceId
  try {
    held = ready(await holder.authorize({ kind: 'write' }))
    taskA = requireTask(held.taskId)
    writeFileSync(join(repo, 'tracked.txt'), 'edited while reserved\n')
    writeFileSync(join(repo, 'notes.log'), 'ignored residual\n')
    await claim(
      'check of a task whose pre-existing checkout is in live use retains it as a live use naming that use, without attaching or acquiring anything',
      async () => {
        const usesBefore = (await lifecycle.inspect({ cwd: repo })).flatMap(
          view => view.uses
        ).length
        const [assessment] = await lifecycle.check(taskA)
        assert.ok(assessment !== undefined)
        assert.equal(assessment.origin, 'pre-existing')
        assert.equal(verdictName(assessment.completion), 'retained:use-live')
        assert.ok(
          assessment.reasons.some(reason => reason.includes(held.useId)),
          assessment.reasons.join(' | ')
        )
        const usesAfter = (await lifecycle.inspect({ cwd: repo })).flatMap(view => view.uses).length
        assert.equal(usesAfter, usesBefore, 'a check records no use')
      }
    )
  } finally {
    await holder.close()
  }
  await claim(
    'dev workspace release of a pre-existing checkout ends only its reservation and use records whatever its residue: files, commits and the ignored residual stay, the receipt stays inspectable by task, and a repeated release finds nothing',
    async () => {
      const [assessment] = await lifecycle.check(taskA)
      assert.ok(assessment !== undefined)
      assert.equal(verdictName(assessment.completion), 'retained:checkout-modified')
      assert.ok(
        assessment.residual.some(item => item.includes('tracked.txt')),
        assessment.residual.join(';')
      )
      assert.equal(assessment.evidence, undefined, 'no integration or publication proof is read')
      const settledBefore = (await lifecycle.inspect({ cwd: repo })).flatMap(view => view.uses)
      assert.ok(settledBefore.length > 0, 'the ended holder left settled use records')
      const results = await lifecycle.release(taskA)
      assert.deepEqual(outcomes(results), [[held.workspaceId, 'released']])
      assert.equal(releaseExitCode(results), 0)
      assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'edited while reserved\n')
      assert.equal(readFileSync(join(repo, 'notes.log'), 'utf8'), 'ignored residual\n')
      assert.equal(git(['rev-parse', 'HEAD'], repo), mainCommit)
      const views = await lifecycle.inspect({ cwd: repo })
      assert.equal(views.length, 1)
      assert.equal(views[0]?.taskId, undefined, 'the checkout holds no reservation any more')
      assert.deepEqual(views[0]?.uses, [], "the released reservation's uses are deleted")
      assert.deepEqual(
        (await lifecycle.inspect({ taskId: taskA })).map(view => view.outcome),
        ['released'],
        'the receipt stays inspectable by exact task'
      )
      assert.deepEqual(await lifecycle.check(taskA), [])
      const again = await lifecycle.release(taskA)
      assert.deepEqual(again, [])
      assert.equal(releaseExitCode(again), 1)
    }
  )
  rmSync(join(repo, 'notes.log'))
  git(['checkout', '--quiet', '--', 'tracked.txt'], repo)

  const first = await allocateManaged(lifecycle, repo)
  const taskB = first.taskId
  const m1 = first.managed
  await claim(
    'a dirty delegated child in a repo with a local main branch resolves local-branch and retains as not-integrated',
    async () => {
      writeFileSync(join(m1.checkout, 'tracked.txt'), 'dirty child\n')
      const assessments = await lifecycle.check(taskB)
      const managed = only(assessments, m1.workspaceId)
      assert.deepEqual(
        [verdictName(managed.completion), managed.completion.role, managed.target.source],
        ['retained:not-integrated', 'agent', 'local-branch']
      )
      assert.equal(only(assessments, first.repoWorkspaceId).origin, 'pre-existing')
      git(['checkout', '--quiet', '--', 'tracked.txt'], m1.checkout)
    }
  )
  await claim(
    'installation coordination refuses concurrent exclusive cleanup ownership and keeps one stable lock inode',
    async () => {
      const home = join(sandbox, 'installation')
      mkdirSync(home)
      const options = { installationPath: home, namespacePath: root }
      const scope = Scope.makeUnsafe()
      let identity: number
      try {
        await Effect.runPromise(Scope.provide(scope)(acquireMaintenance(options)))
        identity = statSync(join(home, '.dev', 'coordination', 'installation.lock')).ino
        await assert.rejects(
          Effect.runPromise(Effect.scoped(acquireMaintenance(options))),
          /active/
        )
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void))
      }
      await Effect.runPromise(Effect.scoped(acquireMaintenance(options)))
      assert.equal(statSync(join(home, '.dev', 'coordination', 'installation.lock')).ino, identity)
    }
  )
  await claim(
    'a clean managed worktree at its base is finished as nothing-left with no destination needed, and a check removes nothing and leaves no live use',
    async () => {
      const managed = only(await lifecycle.check(taskB), m1.workspaceId)
      assert.equal(managed.evidence?.verdict, 'valid')
      assert.equal(verdictName(managed.completion), 'nothing-left')
      assert.equal(managed.target.source, 'not-needed')
      assert.ok(existsSync(m1.checkout), 'the check removed nothing')
      const uses = (await lifecycle.inspect({ taskId: taskB })).flatMap(view => view.uses)
      assert.ok(
        uses.every(use => use.stage === 'quiescent'),
        'a check leaves no live use'
      )
    }
  )
  await claim(
    'dev workspace release reports a Git-locked worktree as failed and keeps it while releasing the pre-existing checkout of the task; the unfinished release then holds the worktree back from resume, saying when the user may finish it, and from the sweep',
    async () => {
      git(['worktree', 'lock', '--reason', 'fixture lock', '--', m1.checkout], repo)
      let results: readonly WorkspaceReleaseResult[]
      try {
        results = await lifecycle.release(taskB)
      } finally {
        git(['worktree', 'unlock', '--', m1.checkout], repo)
      }
      const locked = resultOf(results, m1.workspaceId)
      assert.equal(locked.outcome, 'failed', locked.reason)
      assert.ok(locked.reason.includes('locked'), locked.reason)
      assert.equal(resultOf(results, first.repoWorkspaceId).outcome, 'released')
      assert.equal(releaseExitCode(results), 1)
      const receipt = formatReleaseResults(taskB, results)
      assert.ok(receipt.includes(`${m1.checkout}: failed`), receipt)
      assert.ok(existsSync(join(m1.checkout, 'tracked.txt')), 'the locked worktree stays')
      const remaining = await lifecycle.check(taskB)
      assert.deepEqual(
        remaining.map(item => [item.workspaceId, verdictName(item.completion)]),
        [[m1.workspaceId, 'retained:release-review']]
      )
      await expectError(
        lifecycle.attach({
          conversation: conversation(),
          cwd: repo,
          selection: { taskId: taskB, workspaceId: m1.workspaceId },
        }),
        'review-required',
        [
          `(review-required) did not finish on checkout ${m1.workspaceId}.`,
          `Do not retry this call. Once nothing still works in any of the task's checkouts, the user may run dev workspace release ${taskB}, which deletes all of that task's managed worktrees and artifacts. That retries the release; check its result.`,
        ]
      )
      const swept = await lifecycle.sweep({
        moment: 'quit',
        anchorWorkspaceId: first.repoWorkspaceId,
        delegatedCwds: [],
        occupiedPaths: [],
      })
      const sweptRow = swept.rows.find(
        row => row.kind === 'workspace' && row.workspaceId === m1.workspaceId
      )
      assert.ok(sweptRow?.kind === 'workspace', JSON.stringify(swept.rows))
      assert.equal(sweptRow.outcome, 'review-required', sweptRow.reason)
      assert.equal(verdictName(sweptRow.verdict), 'retained:release-review')
      assert.ok(existsSync(m1.checkout), 'sweep does not delete a release-review worktree')
    }
  )
  await claim(
    'dev workspace release deletes a managed worktree whatever its verdict, with its uncommitted and untracked contents, Git registration and reservation; the plan names what goes, the receipt stays inspectable by task, the repository list forgets it, a repeated release finds nothing and resume into it is refused',
    async () => {
      writeFileSync(join(m1.checkout, 'tracked.txt'), 'undelivered edit\n')
      writeFileSync(join(m1.checkout, 'scratch.txt'), 'untracked scratch\n')
      const plan = releasePlan(
        taskB,
        reservedViews(await lifecycle.inspect({ taskId: taskB })),
        undefined
      )
      assert.ok(plan.includes(m1.checkout), plan)
      assert.ok(plan.includes('the worktree and everything in it are deleted'), plan)
      const adminPath = git(['rev-parse', '--path-format=absolute', '--git-dir'], m1.checkout)
      const results = await lifecycle.release(taskB)
      assert.deepEqual(outcomes(results), [[m1.workspaceId, 'removed']])
      assert.ok(!existsSync(m1.checkout), 'the worktree directory is gone')
      assert.ok(!existsSync(dirname(m1.checkout)), 'the emptied repository directory is gone')
      assert.ok(!existsSync(adminPath), 'the Git registration is gone')
      assert.ok(!registered(repo).includes(m1.checkout))
      assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'tracked\n')
      const receipts = await lifecycle.inspect({ taskId: taskB })
      assert.deepEqual(
        receipts.map(view => [view.workspaceId, view.outcome]).toSorted(),
        [
          [m1.workspaceId, 'removed'],
          [first.repoWorkspaceId, 'released'],
        ].toSorted()
      )
      assert.ok(
        !(await lifecycle.inspect({ cwd: repo })).some(view => view.workspaceId === m1.workspaceId),
        'the receipt does not clutter the repository list'
      )
      assert.deepEqual(await lifecycle.release(taskB), [])
      await expectError(
        lifecycle.attach({
          conversation: conversation(),
          cwd: repo,
          selection: { taskId: taskB, workspaceId: m1.workspaceId },
        }),
        'invalid',
        [taskB]
      )
    }
  )

  await claim(
    'an unreadable Git worktree list never authorizes deletion or confirms removal: unlocked and locked worktrees keep their files and registration until Git can be read and any lock is removed',
    async () => {
      const configPath = join(repo, '.git', 'config')
      const config = readFileSync(configPath)
      const worktreesDir = join(repo, '.git', 'worktrees')
      const runWithUnreadableWorktrees = async (taskId: WorkspaceId) => {
        const worktreesMode = statSync(worktreesDir).mode
        try {
          writeFileSync(configPath, '[invalid\n')
          chmodSync(worktreesDir, 0o000)
          return await lifecycle.release(taskId)
        } finally {
          chmodSync(worktreesDir, worktreesMode)
          writeFileSync(configPath, config)
        }
      }

      const unlocked = await allocateManaged(lifecycle, userCheckout())
      const unlockedResults = await runWithUnreadableWorktrees(unlocked.taskId)
      const unlockedFailed = resultOf(unlockedResults, unlocked.managed.workspaceId)
      assert.equal(unlockedFailed.outcome, 'failed', unlockedFailed.reason)
      assert.ok(
        unlockedFailed.reason.includes(
          'Git worktree registration is unreadable; nothing was deleted'
        ),
        unlockedFailed.reason
      )
      assert.ok(
        unlockedFailed.reason.includes('worktree registration unreadable'),
        unlockedFailed.reason
      )
      assert.equal(
        readFileSync(join(unlocked.managed.checkout, 'tracked.txt'), 'utf8'),
        'tracked\n'
      )
      assert.ok(
        registered(repo).includes(unlocked.managed.checkout),
        'an unlocked worktree stays registered when registration is unreadable'
      )
      assert.equal(
        (await lifecycle.inspect({ taskId: unlocked.taskId })).find(
          view => view.workspaceId === unlocked.managed.workspaceId
        )?.outcome,
        'review-required'
      )
      const unlockedReleased = await lifecycle.release(unlocked.taskId)
      assert.equal(resultOf(unlockedReleased, unlocked.managed.workspaceId).outcome, 'removed')
      assert.ok(!existsSync(unlocked.managed.checkout))

      const allocated = await allocateManaged(lifecycle, userCheckout())
      const { checkout, workspaceId } = allocated.managed
      git(['worktree', 'lock', '--reason', 'keep while Git is unreadable', checkout], repo)
      const results = await runWithUnreadableWorktrees(allocated.taskId)
      const failed = resultOf(results, workspaceId)
      assert.equal(failed.outcome, 'failed', failed.reason)
      assert.ok(
        failed.reason.includes('Git worktree registration is unreadable; nothing was deleted'),
        failed.reason
      )
      assert.ok(failed.reason.includes('worktree registration unreadable'), failed.reason)
      assert.equal(readFileSync(join(checkout, 'tracked.txt'), 'utf8'), 'tracked\n')
      assert.ok(registered(repo).includes(checkout), 'the worktree is still registered')
      assert.ok(
        git(['worktree', 'list', '--porcelain'], repo).includes(
          'locked keep while Git is unreadable'
        ),
        'the Git lock survives the failed observation'
      )
      assert.equal(
        (await lifecycle.inspect({ taskId: allocated.taskId })).find(
          view => view.workspaceId === workspaceId
        )?.outcome,
        'review-required'
      )
      const locked = await lifecycle.release(allocated.taskId)
      assert.equal(resultOf(locked, workspaceId).outcome, 'failed')
      git(['worktree', 'unlock', checkout], repo)
      const released = await lifecycle.release(allocated.taskId)
      assert.equal(resultOf(released, workspaceId).outcome, 'removed')
      assert.ok(!existsSync(checkout))
    }
  )

  const third = await allocateManaged(lifecycle, repo)
  const taskC = third.taskId
  const m3 = third.managed
  const deliveredC = deliverBranch(m3.checkout)
  const assessmentOf = async (workspaceId: WorkspaceId, taskId: WorkspaceId) =>
    only(await lifecycle.check(taskId), workspaceId)
  await claim(
    'on a branch whose commits are in the target, dirty tracked residue, an untracked file or an unintegrated local commit retains it as not integrated',
    async () => {
      let managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(verdictName(managed.completion), 'branch-in-target', managed.reasons.join(' | '))
      writeFileSync(join(m3.checkout, 'tracked.txt'), 'dirty\n')
      managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(verdictName(managed.completion), 'retained:not-integrated')
      assert.equal(managed.evidence?.verdict, 'valid')
      assert.equal(managed.inventory?.trackedChanges, 1)
      git(['checkout', '--quiet', '--', 'tracked.txt'], m3.checkout)

      writeFileSync(join(m3.checkout, 'feature.txt'), 'feature\n')
      git(['add', 'feature.txt'], m3.checkout)
      git(['commit', '--quiet', '-m', 'unintegrated'], m3.checkout)
      const unintegrated = git(['rev-parse', 'HEAD'], m3.checkout)
      managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(verdictName(managed.completion), 'retained:not-integrated')
      writeFileSync(join(m3.checkout, 'tracked.txt'), 'residue beside the unintegrated commit\n')
      managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(managed.evidence?.verdict, 'valid')
      assert.equal(verdictName(managed.completion), 'retained:not-integrated')
      assert.ok(
        managed.reasons.some(
          reason =>
            reason.includes(unintegrated.slice(0, 12)) && reason.includes(deliveredC.slice(0, 12))
        ),
        managed.reasons.join(' | ')
      )
      git(['reset', '--quiet', '--hard', deliveredC], m3.checkout)

      writeFileSync(join(m3.checkout, 'report.txt'), 'evidence report\n')
      managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(verdictName(managed.completion), 'retained:not-integrated')
      assert.ok((managed.inventory?.disposable ?? 0) >= 1)
      rmSync(join(m3.checkout, 'report.txt'))
    }
  )
  await claim(
    'ignored files are disposable without scanning, while untracked nested repositories make the evidence invalid',
    async () => {
      mkdirSync(join(m3.checkout, 'build', 'sub'), { recursive: true })
      writeFileSync(join(m3.checkout, 'build', 'a.o'), 'object a')
      writeFileSync(join(m3.checkout, 'build', 'sub', 'b.o'), 'object b')
      writeFileSync(join(m3.checkout, 'build', 'credentials-provider.js'), 'local dependency')
      let managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(managed.evidence?.verdict, 'valid', managed.reasons.join(' '))
      assert.equal(managed.inventory?.files, 0)

      writeFileSync(join(sandbox, 'outside.txt'), 'outside the worktree\n')
      symlinkSync(join(sandbox, 'outside.txt'), join(m3.checkout, 'build', 'link'))
      managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(managed.evidence?.verdict, 'valid', managed.reasons.join(' '))
      assert.equal(managed.inventory?.files, 0)

      mkdirSync(join(m3.checkout, 'vendor'))
      git(['init', '--quiet'], join(m3.checkout, 'vendor'))
      writeFileSync(join(m3.checkout, 'vendor', 'v.txt'), 'v')
      managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(managed.evidence?.verdict, 'invalid')
      assert.equal(verdictName(managed.completion), 'retained:evidence-blocked')
      const nested = managed.reasons.join(' | ')
      assert.ok(nested.includes('vendor/') && !nested.includes('vendor/v.txt'), nested)
      rmSync(join(m3.checkout, 'vendor'), { recursive: true, force: true })
    }
  )
  await claim(
    'tracked submodules make the evidence invalid and retain the worktree as evidence-blocked, unless the uninitialized mountpoint is an empty directory Git reports unchanged',
    async () => {
      const beforeSubmoduleCommit = git(['rev-parse', 'HEAD'], m3.checkout)
      git(['update-index', '--add', '--cacheinfo', `160000,${mainCommit},module`], m3.checkout)
      let managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(managed.evidence?.verdict, 'invalid')
      assert.equal(verdictName(managed.completion), 'retained:evidence-blocked')
      assert.ok(
        managed.reasons.some(reason => reason.includes('module/')),
        managed.reasons.join(' ')
      )
      const modulePath = join(m3.checkout, 'module')
      mkdirSync(modulePath)
      git(['init', '--quiet', '-b', 'main'], modulePath)
      git(['config', 'user.name', 'Release Check'], modulePath)
      git(['config', 'user.email', 'release-check@example.invalid'], modulePath)
      writeFileSync(join(modulePath, 'sub.txt'), 'sub\n')
      git(['add', 'sub.txt'], modulePath)
      git(['commit', '--quiet', '-m', 'sub'], modulePath)
      const subCommit = git(['rev-parse', 'HEAD'], modulePath)
      git(['update-index', '--add', '--cacheinfo', `160000,${subCommit},module`], m3.checkout)
      git(['commit', '--quiet', '-m', 'add bare gitlink'], m3.checkout)
      managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(
        managed.inventory?.trackedChanges,
        0,
        'clean committed bare gitlink produces no git status change'
      )
      assert.equal(managed.evidence?.verdict, 'invalid')
      assert.equal(verdictName(managed.completion), 'retained:evidence-blocked')
      assert.ok(managed.completion.reason.includes('module/'), managed.completion.reason)

      writeFileSync(join(m3.checkout, '.gitmodules'), '[submodule "module"]\n\tpath = module\n')
      git(['add', '.gitmodules'], m3.checkout)
      git(['commit', '--quiet', '-m', 'add gitmodules'], m3.checkout)
      managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(managed.inventory?.trackedChanges, 0)
      assert.equal(managed.evidence?.verdict, 'invalid')
      assert.ok(
        managed.reasons.some(reason => reason.includes('module/')),
        managed.reasons.join(' ')
      )

      rmSync(join(m3.checkout, '.gitmodules'))
      managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(managed.evidence?.verdict, 'invalid')
      assert.ok(
        managed.reasons.some(reason => reason.includes('module/')),
        managed.reasons.join(' ')
      )
      git(['checkout', '--quiet', '--', '.gitmodules'], m3.checkout)

      rmSync(modulePath, { recursive: true, force: true })
      mkdirSync(modulePath)
      managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(managed.inventory?.trackedChanges, 0)
      assert.equal(
        managed.evidence?.verdict,
        'valid',
        `an empty uninitialized mountpoint does not block: ${managed.reasons.join(' ')}`
      )
      assert.notEqual(verdictName(managed.completion), 'retained:evidence-blocked')

      writeFileSync(join(modulePath, 'stray.txt'), 'Git status does not see this\n')
      managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(managed.inventory?.trackedChanges, 0, 'git status ignores the stray file')
      assert.equal(managed.evidence?.verdict, 'invalid')
      assert.equal(verdictName(managed.completion), 'retained:evidence-blocked')
      assert.ok(managed.completion.reason.includes('module/'), managed.completion.reason)

      rmSync(modulePath, { recursive: true, force: true })
      symlinkSync(sandbox, modulePath)
      managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(
        verdictName(managed.completion),
        'retained:residue-unreadable',
        `Git refuses to read a symlink mountpoint, so it blocks: ${managed.reasons.join(' ')}`
      )
      rmSync(modulePath)

      managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(
        managed.evidence?.verdict,
        'invalid',
        'a deleted mountpoint is a submodule change'
      )
      assert.ok(
        managed.reasons.some(reason => reason.includes('Submodule change blocks cleanup: module/')),
        managed.reasons.join(' ')
      )
      rmSync(modulePath, { recursive: true, force: true })
      git(['reset', '--quiet', '--hard', beforeSubmoduleCommit], m3.checkout)
    }
  )
  await claim(
    'in a repository with a committed submodule, the quit sweep removes a clean managed worktree whose mountpoint Git left empty and exits 0, while one with a file in the mountpoint, or whose deinitialized submodule repository still sits in its Git directory, is retained as evidence-blocked, still exits 0 and is offered for release',
    async () => {
      const submoduleRoot = join(sandbox, 'submodule-authority')
      const submoduleRepo = join(sandbox, 'submodule-repo')
      initRepository(submoduleRepo)
      const submoduleSource = join(sandbox, 'submodule-source')
      initRepository(submoduleSource)
      mkdirSync(join(submoduleRepo, 'vendor', 'dev-foundation'), { recursive: true })
      git(
        ['update-index', '--add', '--cacheinfo', `160000,${mainCommit},vendor/dev-foundation`],
        submoduleRepo
      )
      writeFileSync(
        join(submoduleRepo, '.gitmodules'),
        `[submodule "vendor/dev-foundation"]\n\tpath = vendor/dev-foundation\n\turl = ${submoduleSource}\n`
      )
      git(['add', '.gitmodules'], submoduleRepo)
      git(['commit', '--quiet', '-m', 'add submodule'], submoduleRepo)
      const submodules = await openLifecycle({ root: submoduleRoot })
      try {
        const clean = await allocateManaged(submodules, userCheckout(submoduleRepo))
        const stray = await allocateManaged(submodules, userCheckout(submoduleRepo))
        const cleanMount = join(clean.managed.checkout, 'vendor', 'dev-foundation')
        assert.ok(statSync(cleanMount).isDirectory(), 'git worktree add leaves the mountpoint')
        writeFileSync(
          join(stray.managed.checkout, 'vendor', 'dev-foundation', 'stray.txt'),
          'stray\n'
        )
        const deinited = await allocateManaged(submodules, userCheckout(submoduleRepo))
        const submoduleGit = (args: readonly string[], cwd = deinited.managed.checkout) =>
          git(['-c', 'protocol.file.allow=always', ...args], cwd)
        submoduleGit(['submodule', '--quiet', 'update', '--init', 'vendor/dev-foundation'])
        const deinitedMount = join(deinited.managed.checkout, 'vendor', 'dev-foundation')
        submoduleGit(['config', 'user.name', 'Release Check'], deinitedMount)
        submoduleGit(['config', 'user.email', 'release-check@example.invalid'], deinitedMount)
        submoduleGit(['commit', '--quiet', '--allow-empty', '-m', 'local only'], deinitedMount)
        submoduleGit(['submodule', '--quiet', 'update', 'vendor/dev-foundation'])
        submoduleGit(['submodule', '--quiet', 'deinit', 'vendor/dev-foundation'])
        assert.deepEqual(readdirSync(deinitedMount), [], 'deinit leaves an empty mountpoint')
        const deinitedAssessment = only(
          await submodules.check(deinited.taskId),
          deinited.managed.workspaceId
        )
        assert.equal(deinitedAssessment.inventory?.trackedChanges, 0, 'Git status sees nothing')
        assert.equal(
          verdictName(deinitedAssessment.completion),
          'retained:evidence-blocked',
          deinitedAssessment.reasons.join(' | ')
        )
        const cleanAssessment = only(
          await submodules.check(clean.taskId),
          clean.managed.workspaceId
        )
        assert.equal(cleanAssessment.evidence?.verdict, 'valid', cleanAssessment.reasons.join(' '))
        assert.equal(verdictName(cleanAssessment.completion), 'nothing-left')

        const receipt = await submodules.sweep({
          moment: 'quit',
          anchorWorkspaceId: clean.repoWorkspaceId,
          delegatedCwds: [],
          occupiedPaths: [],
        })
        const rowOf = (workspaceId: WorkspaceId) => {
          const found = receipt.rows.find(
            row => row.kind === 'workspace' && row.workspaceId === workspaceId
          )
          if (found?.kind !== 'workspace')
            throw new Error(`no sweep row for ${workspaceId}: ${JSON.stringify(receipt)}`)
          return found
        }
        assert.equal(rowOf(clean.managed.workspaceId).outcome, 'removed')
        assert.ok(!existsSync(clean.managed.checkout))
        const kept = rowOf(stray.managed.workspaceId)
        assert.equal(verdictName(kept.verdict), 'retained:evidence-blocked', kept.reason)
        assert.equal(kept.outcome, 'retained')
        assert.ok(kept.reason.includes('vendor/dev-foundation/'), kept.reason)
        assert.ok(existsSync(join(stray.managed.checkout, 'vendor', 'dev-foundation', 'stray.txt')))
        const deinitedRow = rowOf(deinited.managed.workspaceId)
        assert.equal(deinitedRow.outcome, 'retained', deinitedRow.reason)
        assert.equal(verdictName(deinitedRow.verdict), 'retained:evidence-blocked')
        assert.ok(deinitedRow.reason.includes('modules/'), deinitedRow.reason)
        assert.ok(existsSync(deinited.managed.checkout))
        assert.equal(sweepExitCode(receipt), 0, JSON.stringify(receipt.rows))
        assert.deepEqual(
          tasksToRelease(receipt).toSorted(),
          [stray.taskId, deinited.taskId].toSorted()
        )
        const released = await submodules.release(stray.taskId)
        assert.equal(resultOf(released, stray.managed.workspaceId).outcome, 'removed')
      } finally {
        await submodules.close()
      }
    }
  )
  await claim(
    'Git state inspection does not execute configured diff or textconv commands',
    async () => {
      const sentinel = join(sandbox, 'git-command-executed')
      const command = `touch "${sentinel}"`
      const attributes = join(m3.checkout, '.gitattributes')
      git(['config', 'diff.tripwire.command', command], m3.checkout)
      git(['config', 'diff.tripwire.textconv', command], m3.checkout)
      writeFileSync(attributes, 'tracked.txt diff=tripwire\n')
      writeFileSync(join(m3.checkout, 'tracked.txt'), 'changed for diff\n')
      const managed = await assessmentOf(m3.workspaceId, taskC)
      assert.equal(
        verdictName(managed.completion),
        'retained:not-integrated',
        managed.reasons.join(' ')
      )
      assert.ok(!existsSync(sentinel))
      rmSync(attributes)
      git(['config', '--unset', 'diff.tripwire.command'], m3.checkout)
      git(['config', '--unset', 'diff.tripwire.textconv'], m3.checkout)
      git(['checkout', '--quiet', '--', 'tracked.txt'], m3.checkout)
    }
  )
  await claim(
    'a live reader in the managed worktree retains it as a live use until the reader closes',
    async () => {
      const reader = await lifecycle.attach({
        conversation: conversation(),
        cwd: repo,
        selection: { taskId: taskC, workspaceId: m3.workspaceId },
      })
      try {
        ready(await reader.authorize({ kind: 'read' }))
        assert.equal(
          verdictName((await assessmentOf(m3.workspaceId, taskC)).completion),
          'retained:use-live'
        )
      } finally {
        await reader.close()
      }
      assert.equal(
        verdictName((await assessmentOf(m3.workspaceId, taskC)).completion),
        'branch-in-target'
      )
    }
  )
  await claim(
    'dev workspace release removes a finished worktree with its published report, staged and dirty tracked residue and untracked files, leaving an external symlink target unchanged',
    async () => {
      writeFileSync(join(m3.checkout, 'tracked.txt'), 'reconciled intermediate content\n')
      git(['add', 'tracked.txt'], m3.checkout)
      writeFileSync(join(m3.checkout, 'tracked.txt'), 'uncommitted intermediate residue\n')
      const results = await lifecycle.release(taskC)
      assert.deepEqual(
        outcomes(results).toSorted(),
        [
          [m3.workspaceId, 'removed'],
          [third.repoWorkspaceId, 'released'],
        ].toSorted()
      )
      assert.equal(readFileSync(join(sandbox, 'outside.txt'), 'utf8'), 'outside the worktree\n')
      assert.ok(!existsSync(m3.checkout))
      assert.ok(!registered(repo).includes(m3.checkout))
    }
  )

  const TEST_LIFECYCLE_URL = new URL('./workspace-test-lifecycle.ts', import.meta.url).href
  const crashed = async (fault: ReleaseFault) => {
    const allocated = await allocateManaged(lifecycle, userCheckout())
    const expectedHead = git(['rev-parse', 'HEAD'], allocated.managed.checkout)
    writeFileSync(join(allocated.managed.checkout, 'tracked.txt'), 'undelivered edit\n')
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        FAULT_PRELOAD,
        '--input-type=module',
        '-e',
        `import { openLifecycle } from ${JSON.stringify(TEST_LIFECYCLE_URL)}
        const lc = await openLifecycle({ root: ${JSON.stringify(root)} })
        try { await lc.release(${JSON.stringify(allocated.taskId)}) } finally { await lc.close() }`,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          DEV_RELEASE_FAULT: fault,
          DEV_RELEASE_FAULT_CHECKOUT: allocated.managed.checkout,
        },
      }
    )
    assert.equal(result.status, FAULT_EXIT_CODE, result.stderr)
    return { ...allocated, expectedHead }
  }
  const viewOf = async (taskId: WorkspaceId, workspaceId: WorkspaceId) =>
    (await lifecycle.inspect({ taskId })).find(item => item.workspaceId === workspaceId)
  await claim(
    'a crash after the removal was recorded as started but before Git ran deletes nothing and leaves the release unfinished for inspect, check and resume; the next dev workspace release removes the worktree and closes the attempt',
    async () => {
      const { taskId, managed } = await crashed('before-git-remove')
      assert.equal(
        readFileSync(join(managed.checkout, 'tracked.txt'), 'utf8'),
        'undelivered edit\n',
        'nothing was deleted'
      )
      const view = await viewOf(taskId, managed.workspaceId)
      assert.equal(view?.outcome, 'review-required')
      assert.deepEqual(
        view?.pending.map(item => [item.kind, item.stage]),
        [['release', 'started']]
      )
      assert.equal(
        verdictName(only(await lifecycle.check(taskId), managed.workspaceId).completion),
        'retained:release-review'
      )
      await expectError(
        lifecycle.attach({
          conversation: conversation(),
          cwd: repo,
          selection: { taskId, workspaceId: managed.workspaceId },
        }),
        'review-required',
        [`(started) did not finish on checkout ${managed.workspaceId}.`]
      )
      const results = await lifecycle.release(taskId)
      assert.equal(resultOf(results, managed.workspaceId).outcome, 'removed')
      assert.ok(!existsSync(managed.checkout))
      const receipts = (await lifecycle.inspect({ taskId })).filter(
        item => item.workspaceId === managed.workspaceId
      )
      assert.deepEqual(
        receipts.map(item => [item.outcome, item.pending.length]),
        [['removed', 0]],
        'the interrupted attempt is closed'
      )
    }
  )
  await claim(
    'a crash after Git removed the worktree but before the outcome was recorded leaves the release unfinished, and the next dev workspace release records the removal preserving the pre-removal head',
    async () => {
      const { taskId, managed, expectedHead } = await crashed('after-git-remove')
      assert.ok(!existsSync(managed.checkout), 'Git removed the directory')
      assert.ok(!registered(repo).includes(managed.checkout))
      const view = await viewOf(taskId, managed.workspaceId)
      assert.equal(view?.outcome, 'review-required')
      assert.deepEqual(
        view?.pending.map(item => [item.kind, item.stage]),
        [['release', 'started']]
      )
      const results = await lifecycle.release(taskId)
      assert.equal(resultOf(results, managed.workspaceId).outcome, 'removed')
      assert.deepEqual(await lifecycle.check(taskId), [])
      assert.equal((await viewOf(taskId, managed.workspaceId))?.outcome, 'removed')
      const authority = new WorkspaceAuthority(root)
      try {
        const confirmed = inDb(authority, managed.repositoryId, db =>
          confirmedReleases(db, taskId, managed.repositoryId)
        )
        const removalOp = confirmed.find(
          op => op.workspaceId === managed.workspaceId && op.effect === 'remove-worktree'
        )
        assert.equal(
          removalOp?.head,
          expectedHead,
          'confirmed recovery release preserves head from the interrupted remove-worktree operation'
        )
      } finally {
        authority.close()
      }
    }
  )

  await claim(
    'manual release returns empty on an uninitialized authority root and reports structure-gate contention as failed on managed worktrees while still releasing pre-existing checkouts',
    async () => {
      const uninitializedRoot = join(sandbox, 'uninitialized-release-authority')
      const uninitialized = new WorkspaceAuthority(uninitializedRoot)
      try {
        const empty = await releaseTask(uninitialized, newId())
        assert.deepEqual(empty, [])
        assert.equal(releaseExitCode(empty), 1)
        assert.equal(uninitialized.existingNamespaceId(), undefined)
      } finally {
        uninitialized.close()
      }

      const allocated = await allocateManaged(lifecycle, userCheckout())
      const authority = new WorkspaceAuthority(root)
      let releaseStructure: (() => void) | undefined
      try {
        releaseStructure = acquireStructureGate(
          authority.paths,
          { commonPath: join(repo, '.git') },
          allocated.managed.repositoryId
        )
        const contended = await lifecycle.release(allocated.taskId)
        assert.equal(resultOf(contended, allocated.repoWorkspaceId).outcome, 'released')
        const blockedManaged = resultOf(contended, allocated.managed.workspaceId)
        assert.equal(blockedManaged.outcome, 'failed', blockedManaged.reason)
        assert.match(blockedManaged.reason, /lock is busy/i)
        assert.equal(releaseExitCode(contended), 1)
        assert.ok(existsSync(allocated.managed.checkout), 'managed worktree stays under contention')
      } finally {
        releaseStructure?.()
        authority.close()
      }
      const retried = await lifecycle.release(allocated.taskId)
      assert.equal(resultOf(retried, allocated.managed.workspaceId).outcome, 'removed')
      assert.equal(releaseExitCode(retried), 0)
      assert.equal(existsSync(allocated.managed.checkout), false)
    }
  )

  await claim(
    'when Git deletes the worktree directory but cannot remove its admin directory, release reports what remains as failed; the next release removes exactly that registration without pruning another one',
    async () => {
      const allocated = await allocateManaged(lifecycle, userCheckout())
      const { checkout, workspaceId } = allocated.managed
      const adminPath = git(['rev-parse', '--path-format=absolute', '--git-dir'], checkout)
      const admins = join(repo, '.git', 'worktrees')
      const { mode } = statSync(admins)
      chmodSync(admins, 0o500)
      let results: readonly WorkspaceReleaseResult[]
      try {
        results = await lifecycle.release(allocated.taskId)
      } finally {
        chmodSync(admins, mode)
      }
      const stopped = resultOf(results, workspaceId)
      assert.equal(stopped.outcome, 'failed', stopped.reason)
      assert.ok(stopped.reason.includes(adminPath), stopped.reason)
      assert.ok(!existsSync(checkout))
      assert.equal(
        verdictName(only(await lifecycle.check(allocated.taskId), workspaceId).completion),
        'retained:release-review'
      )
      const foreign = join(sandbox, `foreign-${workspaceId}`)
      git(['worktree', 'add', '--quiet', '--detach', foreign, 'HEAD'], repo)
      const foreignAdmin = git(['rev-parse', '--path-format=absolute', '--git-dir'], foreign)
      rmSync(foreign, { recursive: true, force: true })
      const settled = await lifecycle.release(allocated.taskId)
      assert.equal(resultOf(settled, workspaceId).outcome, 'removed')
      assert.ok(!existsSync(adminPath))
      assert.ok(existsSync(foreignAdmin), 'the foreign prunable registration was not pruned')
      git(['worktree', 'prune'], repo)
    }
  )
  await claim(
    'when Git cannot delete the worktree directory itself, release reports it as failed, and once the cause is fixed the next release deletes what remains of the dev-owned directory',
    async () => {
      const allocated = await allocateManaged(lifecycle, userCheckout())
      const { checkout, workspaceId } = allocated.managed
      const parent = dirname(checkout)
      const { mode } = statSync(parent)
      chmodSync(parent, 0o500)
      let results: readonly WorkspaceReleaseResult[]
      try {
        results = await lifecycle.release(allocated.taskId)
      } finally {
        chmodSync(parent, mode)
      }
      assert.equal(resultOf(results, workspaceId).outcome, 'failed')
      assert.ok(existsSync(checkout), 'the directory itself remains')
      const settled = await lifecycle.release(allocated.taskId)
      assert.equal(resultOf(settled, workspaceId).outcome, 'removed')
      assert.ok(!existsSync(checkout))
      assert.ok(!registered(repo).includes(checkout))
    }
  )
  await claim(
    'a managed worktree the user moved with git worktree move is retained as directory-missing and forgotten by release, which never touches the moved worktree or its registration',
    async () => {
      const allocated = await allocateManaged(lifecycle, userCheckout())
      const { checkout, workspaceId } = allocated.managed
      const adminPath = git(['rev-parse', '--path-format=absolute', '--git-dir'], checkout)
      const head = git(['rev-parse', 'HEAD'], checkout)
      const moved = join(sandbox, `moved-${workspaceId}`)
      git(['worktree', 'move', checkout, moved], repo)
      assert.equal(
        verdictName(only(await lifecycle.check(allocated.taskId), workspaceId).completion),
        'retained:directory-missing'
      )
      const results = await lifecycle.release(allocated.taskId)
      assert.equal(resultOf(results, workspaceId).outcome, 'removed')
      assert.ok(existsSync(adminPath), 'the moved worktree keeps its admin directory')
      assert.ok(registered(repo).includes(moved), 'the moved worktree is still registered')
      assert.equal(git(['rev-parse', 'HEAD'], moved), head, 'the moved worktree is intact')
      git(['worktree', 'remove', '--force', moved], repo)
    }
  )
  await claim(
    'when a moved worktree admin gitdir cannot be read, release keeps the admin directory and reports failure; once readable, release forgets the old path without touching the moved worktree',
    async () => {
      const allocated = await allocateManaged(lifecycle, userCheckout())
      const { checkout, workspaceId } = allocated.managed
      const adminPath = git(['rev-parse', '--path-format=absolute', '--git-dir'], checkout)
      const head = git(['rev-parse', 'HEAD'], checkout)
      const moved = join(sandbox, `moved-unreadable-${workspaceId}`)
      git(['worktree', 'move', checkout, moved], repo)
      const gitdirFile = join(adminPath, 'gitdir')
      const { mode } = statSync(gitdirFile)
      chmodSync(gitdirFile, 0o000)
      let results: readonly WorkspaceReleaseResult[]
      try {
        results = await lifecycle.release(allocated.taskId)
      } finally {
        chmodSync(gitdirFile, mode)
      }
      const stopped = resultOf(results, workspaceId)
      assert.equal(stopped.outcome, 'failed', stopped.reason)
      assert.ok(stopped.reason.includes(adminPath), stopped.reason)
      assert.ok(existsSync(adminPath), 'the moved worktree admin directory stays when unreadable')
      assert.equal(
        verdictName(only(await lifecycle.check(allocated.taskId), workspaceId).completion),
        'retained:release-review'
      )
      const settled = await lifecycle.release(allocated.taskId)
      assert.equal(resultOf(settled, workspaceId).outcome, 'removed')
      assert.ok(existsSync(adminPath), 'the moved worktree keeps its admin directory')
      assert.ok(registered(repo).includes(moved), 'the moved worktree is still registered')
      assert.equal(git(['rev-parse', 'HEAD'], moved), head, 'the moved worktree is intact')
      git(['worktree', 'remove', '--force', moved], repo)
    }
  )
  await claim(
    'when a leftover admin directory has no gitdir file, release still deletes it',
    async () => {
      const allocated = await allocateManaged(lifecycle, userCheckout())
      const { checkout, workspaceId } = allocated.managed
      const adminPath = git(['rev-parse', '--path-format=absolute', '--git-dir'], checkout)
      rmSync(checkout, { recursive: true, force: true })
      rmSync(join(adminPath, 'gitdir'))
      assert.ok(!registered(repo).includes(checkout))
      assert.ok(existsSync(adminPath))
      const settled = await lifecycle.release(allocated.taskId)
      assert.equal(resultOf(settled, workspaceId).outcome, 'removed')
      assert.ok(!existsSync(adminPath), 'the leftover admin directory without gitdir is removed')
    }
  )

  await claim(
    'release never deletes through a symbolic link: with the managed root of a repository replaced by a link, a worktree Git no longer lists keeps its contents and release fails; restored, the next release removes it',
    async () => {
      const linkRepo = join(sandbox, 'link-repo')
      initRepository(linkRepo)
      const allocated = await allocateManaged(lifecycle, userCheckout(linkRepo))
      const { checkout, workspaceId } = allocated.managed
      writeFileSync(join(checkout, 'sentinel.txt'), 'reached through a link\n')
      rmSync(git(['rev-parse', '--path-format=absolute', '--git-dir'], checkout), {
        recursive: true,
        force: true,
      })
      assert.ok(!registered(linkRepo).includes(checkout), 'Git no longer lists the worktree')
      const managedRoot = dirname(checkout)
      const relocated = join(sandbox, 'relocated-managed-root')
      renameSync(managedRoot, relocated)
      symlinkSync(relocated, managedRoot)
      let results: readonly WorkspaceReleaseResult[]
      try {
        results = await lifecycle.release(allocated.taskId)
      } finally {
        rmSync(managedRoot)
        renameSync(relocated, managedRoot)
      }
      const refused = resultOf(results, workspaceId)
      assert.equal(refused.outcome, 'failed', refused.reason)
      assert.ok(refused.reason.includes('symbolic link'), refused.reason)
      assert.equal(
        readFileSync(join(managedRoot, basename(checkout), 'sentinel.txt'), 'utf8'),
        'reached through a link\n'
      )
      const settled = await lifecycle.release(allocated.taskId)
      assert.equal(resultOf(settled, workspaceId).outcome, 'removed')
      assert.ok(!existsSync(checkout))
    }
  )

  const installRepo = join(sandbox, 'install-repo')
  initRepository(installRepo)
  writeFileSync(join(installRepo, '.git', 'info', 'exclude'), '.dev\n')
  const sweepRow = async (anchor: WorkspaceId, workspaceId: WorkspaceId) => {
    const receipt: SweepReceipt = await lifecycle.sweep({
      moment: 'quit',
      anchorWorkspaceId: anchor,
      delegatedCwds: [],
      occupiedPaths: [],
    })
    const row = receipt.rows.find(
      item => item.kind === 'workspace' && item.workspaceId === workspaceId
    )
    if (row?.kind !== 'workspace')
      throw new Error(`no sweep row for ${workspaceId}: ${JSON.stringify(receipt)}`)
    return { row, receipt }
  }
  await claim(
    'the sweep retains a finished worktree whose installation coordination is a symlink as unverifiable and deletes nothing, while dev workspace release removes it without touching the link target',
    async () => {
      for (const relative of ['.dev', '.dev/coordination']) {
        const source = await allocateManaged(lifecycle, userCheckout(installRepo))
        deliverBranch(source.managed.checkout, installRepo)
        const outside = mkdtempSync(join(sandbox, 'linked-coordination-'))
        writeFileSync(join(outside, 'sentinel'), 'outside coordination stays untouched')
        const link = join(source.managed.checkout, relative)
        mkdirSync(dirname(link), { recursive: true })
        symlinkSync(outside, link)
        const { row } = await sweepRow(source.managed.workspaceId, source.managed.workspaceId)
        assert.equal(row.verdict.kind, 'finished', row.reason)
        assert.equal(row.outcome, 'retained', row.reason)
        assert.match(row.reason, /could not confirm the installation was idle/)
        assert.ok(existsSync(link), 'the sweep deleted nothing')
        const results = await lifecycle.release(source.taskId)
        assert.equal(resultOf(results, source.managed.workspaceId).outcome, 'removed')
        assert.equal(
          readFileSync(join(outside, 'sentinel'), 'utf8'),
          'outside coordination stays untouched'
        )
      }
    }
  )
  await claim(
    'the sweep keeps a managed installation protected independently of cwd while an unrelated finished worktree is removed, startup cannot split the removal gate or recreate a removed installation, and dev workspace release still removes it',
    async () => {
      const source = await allocateManaged(lifecycle, userCheckout(installRepo))
      deliverBranch(source.managed.checkout, installRepo)
      const options = { installationPath: source.managed.checkout, namespacePath: root }
      const dataHome = join(sandbox, 'source-session-outside-checkout')
      const scope = Scope.makeUnsafe()
      const database = join(source.managed.checkout, '.dev', 'coordination', 'installation.lock')
      const sourceRow = async () =>
        (await sweepRow(source.managed.workspaceId, source.managed.workspaceId)).row
      try {
        await Effect.runPromise(Scope.provide(scope)(acquireRuntime(dataHome, options)))
        const identity = statSync(database).ino
        const unrelated = await allocateManaged(lifecycle, userCheckout(installRepo))
        const swept = await sweepRow(source.managed.workspaceId, source.managed.workspaceId)
        assert.equal(swept.row.outcome, 'retained', swept.row.reason)
        assert.equal(statSync(database).ino, identity)
        const removed = swept.receipt.rows.find(
          item => item.kind === 'workspace' && item.workspaceId === unrelated.managed.workspaceId
        )
        assert.equal(removed?.kind === 'workspace' && removed.outcome, 'removed')
        assert.ok(existsSync(source.managed.checkout))
        await assert.rejects(
          Effect.runPromise(Effect.scoped(acquireMaintenance(options))),
          /active/
        )
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void))
      }
      const removal = acquirePathGates(authorityPaths(root), source.managed.checkout, 'removal')
      try {
        const before = statSync(database).ino
        await assert.rejects(
          Effect.runPromise(Effect.scoped(acquireRuntime(dataHome, options))),
          (cause: unknown) =>
            cause instanceof CoordinationError && /lock is busy/i.test(cause.message)
        )
        await assert.rejects(
          Effect.runPromise(Effect.scoped(acquireMaintenance(options))),
          (cause: unknown) =>
            cause instanceof CoordinationError && /lock is busy/i.test(cause.message)
        )
        assert.equal(statSync(database).ino, before)
      } finally {
        releaseGates(removal)
      }
      const unexpectedScope = Scope.makeUnsafe()
      try {
        await Effect.runPromise(
          Scope.provide(unexpectedScope)(
            acquireRuntime(dataHome, {
              ...options,
              namespacePath: join(sandbox, 'other-namespace'),
            })
          )
        )
        const blocked = await sourceRow()
        assert.equal(blocked.outcome, 'retained', blocked.reason)
        assert.match(blocked.reason, /could not confirm the installation was idle/)
        assert.ok(existsSync(database))
      } finally {
        await Effect.runPromise(Scope.close(unexpectedScope, Exit.void))
      }
      const maintenance = Scope.makeUnsafe()
      try {
        await Effect.runPromise(Scope.provide(maintenance)(acquireMaintenance(options)))
        const blocked = await sourceRow()
        assert.equal(blocked.outcome, 'retained', blocked.reason)
      } finally {
        await Effect.runPromise(Scope.close(maintenance, Exit.void))
      }
      const saved = join(sandbox, 'saved-installation.lock')
      renameSync(database, saved)
      try {
        const blocked = await sourceRow()
        assert.equal(blocked.outcome, 'retained', blocked.reason)
        assert.equal(
          existsSync(database),
          false,
          'cleanup must not recreate an uncertain installation lock'
        )
      } finally {
        renameSync(saved, database)
      }
      const results = await lifecycle.release(source.taskId)
      assert.equal(resultOf(results, source.managed.workspaceId).outcome, 'removed')
      await assert.rejects(
        Effect.runPromise(Effect.scoped(acquireRuntime(dataHome, options))),
        (cause: unknown) =>
          cause instanceof CoordinationError && /ENOENT|no such file/i.test(cause.message)
      )
      await assert.rejects(
        Effect.runPromise(Effect.scoped(acquireMaintenance(options))),
        (cause: unknown) =>
          cause instanceof CoordinationError && /ENOENT|no such file/i.test(cause.message)
      )
      assert.equal(existsSync(source.managed.checkout), false)
      mkdirSync(source.managed.checkout, { recursive: true })
      await assert.rejects(
        Effect.runPromise(Effect.scoped(acquireRuntime(dataHome, options))),
        /no longer matches dev's record/
      )
      assert.equal(existsSync(join(source.managed.checkout, '.dev')), false)
      rmSync(source.managed.checkout, { recursive: true })
      assert.ok(
        existsSync(dataHome),
        'the installation source lease did not authorize deleting external runtime data'
      )
    }
  )

  await claim(
    'the workspace tool publishes one described object schema that admits every action and every field of its input shape, so MCP clients requiring an object schema accept it',
    () => {
      const parameters = workspaceToolParameters
      assert.equal(parameters.type, 'object')
      for (const keyword of ['anyOf', 'oneOf', 'allOf'])
        assert.ok(!Object.hasOwn(parameters, keyword), `no top-level ${keyword}`)
      assert.deepEqual(parameters.required, ['action'])
      const properties = parameters.properties as Record<string, Record<string, unknown>>
      const variants = WorkspaceToolInputSchema.members.map(member => ({
        action: member.fields.action.literal,
        fields: Object.keys(member.fields).filter(field => field !== 'action'),
      }))
      assert.deepEqual(
        properties.action?.enum,
        variants.map(variant => variant.action)
      )
      assert.deepEqual(
        Object.keys(properties).toSorted(),
        [...new Set(['action', ...variants.flatMap(variant => variant.fields)])].toSorted()
      )
      for (const variant of variants)
        for (const field of variant.fields)
          assert.ok(
            String(properties[field]?.description).includes(variant.action),
            `${field} says it is used by ${variant.action}`
          )
      const tool = { name: 'workspace', description: '', parameters } as unknown as Tool
      const validate = (input: JsonObject): unknown =>
        validateToolArguments(tool, {
          type: 'toolCall',
          id: 'v',
          name: 'workspace',
          arguments: input,
        })
      const accepted: JsonObject[] = [
        { action: 'status' },
        { action: 'artifacts' },
        { action: 'resume', taskId: '123456', workspaceId: 'abcdef' },
        { action: 'isolate', newBranch: 'feat/test', from: 'main' },
      ]
      for (const input of accepted) assert.deepEqual(validate(input), input)
      assert.throws(
        () => validate({ action: 'resume', taskId: '123456', unknown: true }),
        /unknown: unknown field/
      )
      assert.ok(
        !JSON.stringify(parameters).includes('"null"'),
        'an omitted field is absent, never null: the decoder refuses null, so the schema must not offer it'
      )
    }
  )

  await claim(
    'the artifacts action admits a taskless writer, creates and reuses its absolute directory, and requests a handoff before returning a path for a contended checkout',
    async () => {
      const checkout = userCheckout()
      const owner = await lifecycle.attach({ conversation: conversation(), cwd: checkout })
      let active = owner
      let secondAttachment: TestAttachment | undefined
      try {
        const requested: WorkspaceHandoff[] = []
        const tool = makeWorkspaceTool({
          lifecycle: lifecycle.effect,
          declinedSwitch: () => undefined,
          attachment: () => active.effect,
          runPromise: Effect.runPromise,
          requestSwitch: (handoff, _origin, source) => {
            requested.push(handoff)
            sources.push(source)
            return accept
          },
        })
        const sources: unknown[] = []
        let accept: SwitchRequest = 'requested'
        const call = () =>
          tool.execute('artifacts', { action: 'artifacts' }, undefined, undefined, {
            cwd: active.binding.cwd,
            hasUI: true,
          } as unknown as Parameters<ToolDefinition['execute']>[4])
        const value = (result: Awaited<ReturnType<typeof call>>) => reply(result.details)
        assert.equal(owner.binding.taskId, undefined, 'the action must perform the first admission')
        const announced = await call()
        const taskId = requireTask(owner.binding.taskId)
        const directory = join(root, 'artifacts', taskId)
        assert.deepEqual(
          [value(announced).artifacts, value(announced).taskId, value(announced).path],
          ['ready', taskId, directory]
        )
        assert.deepEqual(
          announced.content,
          [{ type: 'text', text: JSON.stringify({ artifacts: 'ready', path: directory }) }],
          'the model reads only the directory; the tool description already explains it'
        )
        assert.ok(statSync(directory).isDirectory(), 'the action creates the directory')
        assert.equal(value(await call()).path, directory, 'repeat calls reuse the task directory')
        assert.equal(requested.length, 0)

        secondAttachment = await lifecycle.attach({ conversation: conversation(), cwd: checkout })
        active = secondAttachment
        accept = 'busy'
        const declined = await call().then(
          () => undefined,
          (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
        )
        assert.ok(
          declined?.startsWith('No directory was created: ') &&
            declined.endsWith(switchNotRequested('busy')),
          `a switch the host declines is reported as not requested, with its cause: ${declined}`
        )
        assert.equal(classifyError('workspace', String(declined)), 'blocked', String(declined))
        assert.equal(requested.length, 1)
        assert.equal(sources[0], active.effect, 'the host gets the checkout the call started from')
        await active.handoff(requested[0]!, async () => 'cancelled').catch(() => undefined)
        requested.length = 0
        accept = 'requested'
        const contended = await call()
        assert.equal(contended.terminate, true, 'the refused call ends the turn for a handoff')
        assert.equal(value(contended).artifacts, 'switch-requested')
        assert.ok(
          JSON.stringify(contended.content).includes(
            'Dev creates the task folder once the switch completes'
          ),
          'the model reads that the switch is requested and the folder is created once it completes'
        )
        assert.equal(
          value(contended).path,
          undefined,
          'no directory is announced before the handoff'
        )
        assert.equal(requested.length, 1)
        const handoff = requested[0]!
        const targetTask = requireTask(handoff.target.taskId)
        const targetDirectory = join(root, 'artifacts', targetTask)
        assert.notEqual(targetTask, taskId)
        assert.equal(existsSync(targetDirectory), false, 'a refused call creates no task directory')
        await active.handoff(handoff, async () => 'confirmed')
        const retried = value(await call())
        assert.deepEqual(
          [retried.artifacts, retried.taskId, retried.path],
          ['ready', targetTask, targetDirectory]
        )
        assert.ok(statSync(targetDirectory).isDirectory())
      } finally {
        if (secondAttachment !== undefined) await secondAttachment.close()
        await owner.close()
      }
    }
  )

  await claim(
    'the workspace tool validates action inputs, inspects status once, refuses to resume a workspace in use with its reason and next action, and resumes onto a retained workspace through the authority selection',
    async () => {
      const allocator = await lifecycle.attach({
        conversation: conversation(),
        cwd: userCheckout(),
      })
      let child: ReturnType<typeof ready>
      try {
        child = ready(await allocator.authorize({ kind: 'delegated-write' }))
      } finally {
        await allocator.close()
      }
      const allocated = { taskId: requireTask(child.taskId), managed: child }
      const { checkout } = allocated.managed
      deliverBranch(checkout)
      writeFileSync(join(checkout, 'report.txt'), 'untracked report\n')
      const bound = await lifecycle.attach({
        conversation: conversation(),
        cwd: repo,
        selection: { taskId: allocated.taskId, workspaceId: allocated.managed.workspaceId },
      })
      let elsewhere: TestAttachment | undefined
      try {
        const context = () =>
          ({ cwd: checkout, hasUI: true }) as unknown as Parameters<ToolDefinition['execute']>[4]
        let inspectCalls = 0
        const tool = makeWorkspaceTool({
          lifecycle: {
            ...lifecycle.effect,
            inspect: input => {
              inspectCalls += 1
              return lifecycle.effect.inspect(input)
            },
          },
          declinedSwitch: () => undefined,
          attachment: () => bound.effect,
          runPromise: Effect.runPromise,
          requestSwitch: () => {
            throw new Error('this claim resumes nothing')
          },
        })
        const call = async (input: unknown) => {
          try {
            const result = await tool.execute(
              'call',
              input as never,
              undefined,
              undefined,
              context()
            )
            const text = result.content
              .map(part => (part.type === 'text' ? part.text : ''))
              .join('')
            return { ok: true, text, details: result.details as unknown }
          } catch (cause) {
            return {
              ok: false,
              text: cause instanceof Error ? cause.message : String(cause),
              details: undefined,
            }
          }
        }
        for (const input of [
          { action: 'resume' },
          { action: 'resume', taskId: allocated.taskId, path: 'report.txt' },
          { action: 'status', taskId: allocated.taskId },
        ]) {
          const refused = await call(input)
          assert.ok(!refused.ok, `the action's own input shape refuses ${JSON.stringify(input)}`)
        }
        const statusResult = await call({ action: 'status' })
        assert.ok(statusResult.ok, statusResult.text)
        assert.equal(inspectCalls, 1, 'status inspects current repository checkouts once')
        const statusPayload = reply(statusResult.details)
        assert.equal(statusPayload.workspaceId, allocated.managed.workspaceId)
        assert.equal(statusPayload.taskId, allocated.taskId)
        assert.equal(statusPayload.origin, 'managed')
        assert.ok(Array.isArray(statusPayload.paused))

        elsewhere = await lifecycle.attach({ conversation: conversation(), cwd: repo })
        const requested: WorkspaceHandoff[] = []
        let declined: Exclude<SwitchRequest, 'requested'> | undefined
        const resumeTool = makeWorkspaceTool({
          lifecycle: lifecycle.effect,
          declinedSwitch: () => declined,
          attachment: () => elsewhere!.effect,
          runPromise: Effect.runPromise,
          requestSwitch: handoff => {
            requested.push(handoff)
            return 'requested'
          },
        })
        const resumeRefusal = async (input: JsonObject) => {
          try {
            await resumeTool.execute('resume', input as never, undefined, undefined, context())
            return undefined
          } catch (cause) {
            return cause instanceof Error ? cause.message : String(cause)
          }
        }
        const writing = ready(await bound.authorize({ kind: 'write' }))
        assert.equal(writing.workspaceId, allocated.managed.workspaceId)
        const occupiedInputs: JsonObject[] = [
          {
            action: 'resume',
            taskId: allocated.taskId,
            workspaceId: allocated.managed.workspaceId,
          },
          { action: 'resume', taskId: allocated.taskId },
        ]
        for (const input of occupiedInputs) {
          const occupied = await resumeRefusal(input)
          assert.ok(
            occupied !== undefined,
            'a workspace in use by another conversation is not resumable'
          )
          assert.ok(
            occupied.includes(`Task ${allocated.taskId} has no checkout you can resume:`) &&
              occupied.includes(allocated.managed.workspaceId) &&
              occupied.includes('is active: ') &&
              occupied.includes(
                'A session or process is using this checkout. Wait until it is no longer in use.'
              ),
            `the refusal carries the outcome, reason and next action the authority already knows: ${occupied}`
          )
        }
        assert.equal(requested.length, 0, 'a refused resume hands nothing to the host')

        await bound.close()
        const managed = only(await lifecycle.check(allocated.taskId), allocated.managed.workspaceId)
        assert.equal(
          verdictName(managed.completion),
          'retained:not-integrated',
          'an untracked file retains the delivered branch'
        )
        assert.equal(managed.evidence?.verdict, 'valid', managed.reasons.join(' '))

        declined = 'mismatch'
        const blocked = await resumeRefusal({ action: 'resume', taskId: allocated.taskId })
        declined = undefined
        assert.equal(
          blocked,
          switchNotRequested('mismatch'),
          'a block the host reports after the lookup is returned before any checkout-dependent reply'
        )
        assert.equal(classifyError('workspace', blocked), 'blocked', 'the usage profiler reads it')
        assert.equal(requested.length, 0, 'a blocked resume hands nothing to the host')
        const hereTool = makeWorkspaceTool({
          lifecycle: lifecycle.effect,
          declinedSwitch: () => declined,
          attachment: () => ({
            ...elsewhere!.effect,
            binding: {
              ...elsewhere!.effect.binding,
              workspaceId: allocated.managed.workspaceId,
              taskId: allocated.taskId,
            },
          }),
          runPromise: Effect.runPromise,
          requestSwitch: () => {
            throw new Error('a conversation already in the checkout requests no switch')
          },
        })
        const resumeHere = () =>
          hereTool.execute(
            'resume',
            { action: 'resume', taskId: allocated.taskId } as never,
            undefined,
            undefined,
            context()
          )
        assert.equal(reply((await resumeHere()).details).resumed, 'already-here')
        declined = 'mismatch'
        const blockedHere = await resumeHere().then(
          () => undefined,
          (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
        )
        declined = undefined
        assert.equal(
          blockedHere,
          switchNotRequested('mismatch'),
          'a block the host reports after the lookup wins over already-here'
        )
        const resumed = await resumeTool.execute(
          'resume',
          { action: 'resume', taskId: allocated.taskId } as never,
          undefined,
          undefined,
          context()
        )
        assert.equal(resumed.terminate, true, 'a requested resume ends the tool batch')
        assert.deepEqual(
          requested.map(handoff => [handoff.target.workspaceId, handoff.target.taskId]),
          [[allocated.managed.workspaceId, allocated.taskId]],
          'the authority selected the retained workspace and handed the switch to the host'
        )
        await elsewhere.handoff(requested[0]!, async () => 'cancelled')

        const prefixRequested: WorkspaceHandoff[] = []
        const prefixTool = makeWorkspaceTool({
          lifecycle: lifecycle.effect,
          declinedSwitch: () => undefined,
          attachment: () => elsewhere!.effect,
          runPromise: Effect.runPromise,
          requestSwitch: handoff => {
            prefixRequested.push(handoff)
            return 'requested'
          },
        })
        const prefixResumed = await prefixTool.execute(
          'resume-prefix',
          { action: 'resume', taskId: allocated.taskId.slice(0, 8) } as never,
          undefined,
          undefined,
          context()
        )
        assert.equal(reply(prefixResumed.details).resumed, 'requested')
        assert.equal(prefixRequested.length, 1)
        await elsewhere.handoff(prefixRequested[0]!, async () => 'cancelled')

        writeFileSync(join(repo, 'dirty-before-isolate.txt'), 'stays behind\n')
        try {
          const isolateRequested: WorkspaceHandoff[] = []
          const isolateTool = makeWorkspaceTool({
            lifecycle: lifecycle.effect,
            declinedSwitch: () => undefined,
            attachment: () => elsewhere!.effect,
            runPromise: Effect.runPromise,
            requestSwitch: handoff => {
              isolateRequested.push(handoff)
              return 'requested'
            },
          })
          const isolated = await isolateTool.execute(
            'isolate-dirty',
            { action: 'isolate' } as never,
            undefined,
            undefined,
            { cwd: repo, hasUI: true } as unknown as Parameters<ToolDefinition['execute']>[4]
          )
          const isoText = isolated.content
            .map(part => (part.type === 'text' ? part.text : ''))
            .join('')
          assert.ok(
            isoText.includes('Uncommitted changes') && isoText.includes('not copied'),
            isoText
          )
          assert.deepEqual(reply(isolated.details).sourceDirty, {
            tracked: 0,
            untracked: 1,
            path: repo,
          })
          assert.equal(isolateRequested.length, 1)
          await elsewhere.handoff(isolateRequested[0]!, async () => 'cancelled')
        } finally {
          rmSync(join(repo, 'dirty-before-isolate.txt'), { force: true })
        }
      } finally {
        if (elsewhere !== undefined) await elsewhere.close()
        await bound.close()
      }
    }
  )

  await claim(
    'dev workspace release names the task artifact directory as a consequence, deletes it with the last reservation and reports it',
    async () => {
      const artifactsRepo = join(sandbox, 'artifacts-repo')
      initRepository(artifactsRepo)
      const owner = await lifecycle.attach({ conversation: conversation(), cwd: artifactsRepo })
      let write: ReturnType<typeof ready>
      let taskId: WorkspaceId
      let directory: string
      try {
        write = ready(await owner.authorize({ kind: 'write' }))
        taskId = requireTask(write.taskId)
        directory = join(root, 'artifacts', taskId)
        assert.equal(
          existingTaskArtifacts(root, taskId),
          undefined,
          'absent directories are not advertised'
        )
        mkdirSync(directory, { recursive: true })
        writeFileSync(join(directory, 'handoff.md'), 'handoff\n')
        assert.equal(existingTaskArtifacts(root, taskId), directory)
      } finally {
        await owner.close()
      }
      const views = reservedViews(await lifecycle.inspect({ taskId }))
      const plan = releasePlan(taskId, views, existingTaskArtifacts(root, taskId))
      assert.ok(
        plan.includes(
          `task artifacts at ${directory}: the directory and everything in it are deleted`
        ),
        plan
      )
      const results = await lifecycle.release(taskId)
      assert.deepEqual(outcomes(results), [[write.workspaceId, 'released']])
      const artifacts = results.find(result => result.kind === 'task-artifacts')
      assert.deepEqual(
        [artifacts?.taskId, artifacts?.path, artifacts?.outcome],
        [taskId, directory, 'removed'],
        JSON.stringify(results)
      )
      assert.equal(existsSync(directory), false)
      assert.equal(releaseExitCode(results), 0)
      assert.ok(formatReleaseResults(taskId, results).includes(`task artifacts at ${directory}`))
      assert.deepEqual(await lifecycle.release(taskId), [], 'a repeated release finds nothing')
    }
  )

  await claim(
    'a running conversation that left a pre-existing checkout whose reservation was then released can return to that checkout and leave it again: its pruned settled use is not a lost use',
    async () => {
      const roundTripRepo = join(sandbox, 'round-trip-repo')
      initRepository(roundTripRepo)
      const traveller = await lifecycle.attach({ conversation: conversation(), cwd: roundTripRepo })
      try {
        const origin = ready(await traveller.authorize({ kind: 'write' }))
        const originTask = requireTask(origin.taskId)
        const allocator = await lifecycle.attach({
          conversation: conversation(),
          cwd: roundTripRepo,
        })
        let managed: ReturnType<typeof ready>
        try {
          managed = ready(await allocator.authorize({ kind: 'delegated-write' }))
        } finally {
          await allocator.close()
        }
        const managedSelection = {
          taskId: requireTask(managed.taskId),
          workspaceId: managed.workspaceId,
        }
        await traveller.handoff(await traveller.select(managedSelection), async () => 'confirmed')
        assert.equal(traveller.binding.workspaceId, managed.workspaceId)

        assert.equal(
          only(await lifecycle.check(originTask), origin.workspaceId).origin,
          'pre-existing'
        )
        const released = await lifecycle.release(originTask)
        assert.deepEqual(outcomes(released), [[origin.workspaceId, 'released']])
        assert.ok(
          (await lifecycle.inspect({ cwd: roundTripRepo }))
            .flatMap(view => view.uses)
            .every(use => use.id !== origin.useId),
          'the release pruned the settled use the conversation still remembers'
        )

        const reserver = await lifecycle.attach({
          conversation: conversation(),
          cwd: roundTripRepo,
        })
        let reserved: ReturnType<typeof ready>
        try {
          reserved = ready(await reserver.authorize({ kind: 'write' }))
          assert.equal(reserved.workspaceId, origin.workspaceId)
        } finally {
          await reserver.close()
        }
        await traveller.handoff(
          await traveller.select({
            taskId: requireTask(reserved.taskId),
            workspaceId: reserved.workspaceId,
          }),
          async () => 'confirmed'
        )
        assert.equal(traveller.binding.workspaceId, origin.workspaceId)

        await traveller.handoff(await traveller.select(managedSelection), async () => 'confirmed')
        assert.equal(traveller.binding.workspaceId, managed.workspaceId)
        ready(await traveller.authorize({ kind: 'write' }))
      } finally {
        await traveller.close()
      }
    }
  )

  await claim(
    'dev workspace release of a pre-existing checkout also deletes read uses recorded before its reservation, including one an ended session left unsettled, and its sweep release prunes settled ones',
    async () => {
      const readRoot = join(sandbox, 'read-before-reservation-authority')
      const readRepo = join(sandbox, 'read-before-reservation-repo')
      initRepository(readRepo)
      const killed = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
            import { openLifecycle } from ${JSON.stringify(new URL('./workspace-test-lifecycle.ts', import.meta.url).href)}
            const lifecycle = await openLifecycle({ root: ${JSON.stringify(readRoot)} })
            const attachment = await lifecycle.attach({ conversation: ${JSON.stringify(conversation())}, cwd: ${JSON.stringify(readRepo)} })
            const execution = { sessionId: 'killed', taskKey: 'killed-task', attemptId: 'killed-attempt', generation: '1' }
            const read = await attachment.authorize({ kind: 'read', execution })
            await attachment.reportExecution(read.grant, { kind: 'launch-intent', execution })
            process.kill(process.pid, 'SIGKILL')
          `,
        ],
        { encoding: 'utf8' }
      )
      assert.equal(killed.signal, 'SIGKILL', killed.stderr)
      const readLifecycle = await openLifecycle({ root: readRoot })
      try {
        const settledReader = await readLifecycle.attach({
          conversation: conversation(),
          cwd: readRepo,
        })
        let read: ReturnType<typeof ready>
        try {
          read = ready(await settledReader.authorize({ kind: 'read' }))
        } finally {
          await settledReader.close()
        }
        const writer = await readLifecycle.attach({ conversation: conversation(), cwd: readRepo })
        let written: ReturnType<typeof ready>
        try {
          written = ready(await writer.authorize({ kind: 'write' }))
        } finally {
          await writer.close()
        }
        const before = await readLifecycle.inspect({ cwd: readRepo })
        assert.equal(before[0]?.outcome, 'blocked', 'the abandoned read blocks the checkout')
        assert.ok(
          before[0]?.uses.some(use => use.id === read.useId),
          'the settled read is recorded'
        )
        const released = await readLifecycle.release(requireTask(written.taskId))
        assert.deepEqual(outcomes(released), [[written.workspaceId, 'released']])
        const after = await readLifecycle.inspect({ cwd: readRepo })
        assert.deepEqual(after[0]?.uses, [], 'no use of the released checkout remains')
        assert.notEqual(after[0]?.outcome, 'blocked')

        const sweptReader = await readLifecycle.attach({
          conversation: conversation(),
          cwd: readRepo,
        })
        let sweptRead: ReturnType<typeof ready>
        try {
          sweptRead = ready(await sweptReader.authorize({ kind: 'read' }))
        } finally {
          await sweptReader.close()
        }
        const sweptWriter = await readLifecycle.attach({
          conversation: conversation(),
          cwd: readRepo,
        })
        let sweptWrite: ReturnType<typeof ready>
        try {
          sweptWrite = ready(await sweptWriter.authorize({ kind: 'write' }))
        } finally {
          await sweptWriter.close()
        }
        const receipt = await readLifecycle.sweep({
          moment: 'quit',
          anchorWorkspaceId: sweptWrite.workspaceId,
          delegatedCwds: [],
          occupiedPaths: [],
        })
        assert.ok(
          receipt.rows.some(row => row.kind === 'workspace' && row.outcome === 'released'),
          JSON.stringify(receipt.rows)
        )
        assert.ok(
          (await readLifecycle.inspect({ cwd: readRepo }))
            .flatMap(view => view.uses)
            .every(use => use.id !== sweptRead.useId),
          'the sweep release prunes the settled read recorded before the reservation'
        )
      } finally {
        await readLifecycle.close()
      }
    }
  )

  await claim(
    'dev workspace release removes a managed worktree deleted outside dev after another release removed their emptied repository directory',
    async () => {
      const emptiedRoot = join(sandbox, 'emptied-parent-authority')
      const emptiedRepo = join(sandbox, 'emptied-parent-repo')
      const linked = join(sandbox, 'emptied-parent-linked')
      initRepository(emptiedRepo)
      git(['worktree', 'add', '--quiet', '-b', 'emptied-parent', linked, 'main'], emptiedRepo)
      const emptied = await openLifecycle({ root: emptiedRoot })
      try {
        const managedFrom = async (cwd: string) => {
          const owner = await emptied.attach({ conversation: conversation(), cwd })
          try {
            const taskId = requireTask(ready(await owner.authorize({ kind: 'write' })).taskId)
            const managed = ready(await owner.authorize({ kind: 'delegated-write' }))
            return { taskId, worktree: managed }
          } finally {
            await owner.close()
          }
        }
        const deleted = await managedFrom(emptiedRepo)
        writeFileSync(join(deleted.worktree.checkout, 'pending.txt'), 'keeps it from the sweep\n')
        const other = await managedFrom(linked)
        rmSync(deleted.worktree.checkout, { recursive: true, force: true })
        const otherReleased = await emptied.release(other.taskId)
        assert.equal(resultOf(otherReleased, other.worktree.workspaceId).outcome, 'removed')
        assert.ok(!existsSync(dirname(deleted.worktree.checkout)), 'the emptied directory is gone')
        const released = await emptied.release(deleted.taskId)
        assert.equal(resultOf(released, deleted.worktree.workspaceId).outcome, 'removed')
      } finally {
        await emptied.close()
      }
    }
  )

  await claim(
    'quit sweep deletes the uses ended sessions left on an unreserved pre-existing checkout, keeps those of a running session, and leaves reserved checkouts untouched',
    async () => {
      const unreservedRoot = join(sandbox, 'unreserved-checkout-authority')
      const unreservedRepo = join(sandbox, 'unreserved-checkout-repo')
      initRepository(unreservedRepo)
      const killed = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
            import { openLifecycle } from ${JSON.stringify(new URL('./workspace-test-lifecycle.ts', import.meta.url).href)}
            const lifecycle = await openLifecycle({ root: ${JSON.stringify(unreservedRoot)} })
            const attachment = await lifecycle.attach({ conversation: ${JSON.stringify(conversation())}, cwd: ${JSON.stringify(unreservedRepo)} })
            const execution = { sessionId: 'killed', taskKey: 'killed-task', attemptId: 'killed-attempt', generation: '1' }
            const read = await attachment.authorize({ kind: 'read', execution })
            await attachment.reportExecution(read.grant, { kind: 'launch-intent', execution })
            process.kill(process.pid, 'SIGKILL')
          `,
        ],
        { encoding: 'utf8' }
      )
      assert.equal(killed.signal, 'SIGKILL', killed.stderr)
      const unreserved = await openLifecycle({ root: unreservedRoot })
      try {
        const settledReader = await unreserved.attach({
          conversation: conversation(),
          cwd: unreservedRepo,
        })
        try {
          ready(await settledReader.authorize({ kind: 'read' }))
        } finally {
          await settledReader.close()
        }
        const liveReader = await unreserved.attach({
          conversation: conversation(),
          cwd: unreservedRepo,
        })
        let live: ReturnType<typeof ready>
        try {
          live = ready(await liveReader.authorize({ kind: 'read' }))
          const [before] = await unreserved.inspect({ cwd: unreservedRepo })
          assert.equal(before?.outcome, 'blocked', 'the abandoned read blocks the checkout')
          assert.equal(before.taskId, undefined, 'no task reserves the checkout')
          assert.equal(before.uses.length, 4, 'the killed read and its launched run stay recorded')

          const receipt = await unreserved.sweep({
            moment: 'quit',
            anchorWorkspaceId: live.workspaceId,
            delegatedCwds: [],
            occupiedPaths: [],
          })
          assert.deepEqual(receipt.rows, [], 'ended-use GC adds no noise to the quit receipt')
          const [after] = await unreserved.inspect({ cwd: unreservedRepo })
          assert.deepEqual(
            after?.uses.map(use => use.id),
            [live.useId],
            'only the running session keeps its use'
          )
          assert.equal(after.outcome, 'active')
        } finally {
          await liveReader.close()
        }
        const writer = await unreserved.attach({
          conversation: conversation(),
          cwd: unreservedRepo,
        })
        let written: ReturnType<typeof ready>
        try {
          written = ready(await writer.authorize({ kind: 'write' }))
          writeFileSync(join(unreservedRepo, 'uncommitted.txt'), 'keep me\n')
        } finally {
          await writer.close()
        }
        await unreserved.sweep({
          moment: 'quit',
          anchorWorkspaceId: live.workspaceId,
          delegatedCwds: [],
          occupiedPaths: [],
        })
        const [reservedView] = await unreserved.inspect({ taskId: requireTask(written.taskId) })
        assert.equal(
          reservedView?.reservationId,
          written.reservationId,
          'the dirty reservation stays'
        )
        assert.ok(
          reservedView.uses.some(use => use.id === written.useId),
          'reserved checkout uses stay untouched'
        )
        assert.equal(
          readFileSync(join(unreservedRepo, 'uncommitted.txt'), 'utf8'),
          'keep me\n',
          'uncommitted files stay untouched'
        )
      } finally {
        await unreserved.close()
      }
    }
  )

  await claim(
    'an unreserved pre-existing checkout deleted outside dev is reported missing, and quit sweep forgets it so the path registers afresh',
    async () => {
      const missingRoot = join(sandbox, 'missing-checkout-authority')
      const missingRepo = join(sandbox, 'missing-checkout-repo')
      const linked = join(sandbox, 'missing-checkout-linked')
      initRepository(missingRepo)
      git(['worktree', 'add', '--quiet', '--detach', linked, 'HEAD'], missingRepo)
      const missing = await openLifecycle({ root: missingRoot })
      try {
        const anchor = await missing.attach({ conversation: conversation(), cwd: missingRepo })
        let anchorId: WorkspaceId
        let read: ReturnType<typeof ready>
        try {
          anchorId = anchor.binding.workspaceId
          const visitor = await missing.attach({ conversation: conversation(), cwd: linked })
          try {
            read = ready(await visitor.authorize({ kind: 'read' }))
            rmSync(linked, { recursive: true, force: true })
            git(['worktree', 'prune'], missingRepo)
            assert.throws(() => gitResult(linked, ['status']), /Directory does not exist/)

            const guarded = await missing.sweep({
              moment: 'quit',
              anchorWorkspaceId: anchorId,
              delegatedCwds: [],
              occupiedPaths: [],
            })
            assert.deepEqual(guarded.rows, [])
            assert.ok(
              (await missing.inspect({ cwd: missingRepo })).some(
                entry => entry.workspaceId === read.workspaceId
              ),
              'a missing checkout with a live conversation binding is not forgotten during sweep'
            )
          } finally {
            await visitor.close()
          }
          const listed = await missing.inspect({ cwd: missingRepo })
          const view = listed.find(entry => entry.workspaceId === read.workspaceId)
          assert.equal(view?.outcome, 'review-required')
          assert.equal(view.directoryMissing, true)
          assert.equal(view.reason, 'The checkout directory no longer exists.')
          assert.equal(
            terminalNextText(view.nextAction),
            'Quit dev in this repository to forget the missing checkout.'
          )
        } finally {
          await anchor.close()
        }
        const receipt = await missing.sweep({
          moment: 'quit',
          anchorWorkspaceId: anchorId,
          delegatedCwds: [],
          occupiedPaths: [],
        })
        assert.deepEqual(receipt.rows, [])
        assert.ok(
          (await missing.inspect({ cwd: missingRepo })).every(
            entry => entry.workspaceId !== read.workspaceId
          ),
          'the forgotten checkout is no longer listed'
        )

        git(['worktree', 'add', '--quiet', '--detach', linked, 'HEAD'], missingRepo)
        const returning = await missing.attach({ conversation: conversation(), cwd: linked })
        let again: ReturnType<typeof ready>
        try {
          again = ready(await returning.authorize({ kind: 'read' }))
        } finally {
          await returning.close()
        }
        assert.notEqual(again.workspaceId, read.workspaceId, 'the recreated path registers afresh')
      } finally {
        await missing.close()
      }
    }
  )

  await claim(
    'check and quit sweep retain identity-unverifiable worktrees, unknown uses, merge conflicts as evidence-blocked, and unreadable pre-existing checkouts without deleting anything',
    async () => {
      const assessRoot = join(sandbox, 'assessment-blockers-authority')
      const assessRepo = join(sandbox, 'assessment-blockers-repo')
      initRepository(assessRepo)
      const assessLc = await openLifecycle({ root: assessRoot })
      try {
        const identityTask = await allocateManaged(assessLc, userCheckout(assessRepo))
        rmSync(identityTask.managed.checkout, { recursive: true, force: true })
        mkdirSync(identityTask.managed.checkout, { recursive: true })
        writeFileSync(join(identityTask.managed.checkout, 'foreign.txt'), 'not a git worktree\n')
        const identityCheck = only(
          await assessLc.check(identityTask.taskId),
          identityTask.managed.workspaceId
        )
        assert.equal(verdictName(identityCheck.completion), 'retained:identity-unverifiable')
        const identitySweep = await assessLc.sweep({
          moment: 'quit',
          anchorWorkspaceId: identityTask.repoWorkspaceId,
          delegatedCwds: [],
          occupiedPaths: [],
        })
        const identityRow = identitySweep.rows.find(
          row => row.kind === 'workspace' && row.workspaceId === identityTask.managed.workspaceId
        )
        assert.ok(identityRow?.kind === 'workspace')
        assert.deepEqual(
          [identityRow.outcome, verdictName(identityRow.verdict)],
          ['retained', 'retained:identity-unverifiable']
        )
        assert.equal(
          readFileSync(join(identityTask.managed.checkout, 'foreign.txt'), 'utf8'),
          'not a git worktree\n'
        )
        await assessLc.release(identityTask.taskId)

        const unknownOwner = await assessLc.attach({
          conversation: conversation(),
          cwd: userCheckout(assessRepo),
        })
        let unknownAnchor: ReturnType<typeof ready>
        let unknownManaged: ReturnType<typeof ready>
        try {
          unknownAnchor = ready(await unknownOwner.authorize({ kind: 'write' }))
          const execution = {
            sessionId: 'unknown-use',
            taskKey: newId(),
            attemptId: newId(),
            generation: '1',
          }
          unknownManaged = ready(
            await unknownOwner.authorize({ kind: 'delegated-write', execution })
          )
          await unknownOwner.reportExecution(unknownManaged, {
            kind: 'launch-intent',
            execution,
          })
          await unknownOwner.reportExecution(unknownManaged, {
            kind: 'unknown',
            reason: 'process tracking lost',
          })
        } finally {
          await unknownOwner.close()
        }
        const unknownTaskId = requireTask(unknownManaged.taskId)
        const unknownCheck = only(await assessLc.check(unknownTaskId), unknownManaged.workspaceId)
        assert.equal(verdictName(unknownCheck.completion), 'retained:use-unknown')
        const unknownSweep = await assessLc.sweep({
          moment: 'quit',
          anchorWorkspaceId: unknownAnchor.workspaceId,
          delegatedCwds: [],
          occupiedPaths: [],
        })
        const unknownRow = unknownSweep.rows.find(
          row => row.kind === 'workspace' && row.workspaceId === unknownManaged.workspaceId
        )
        assert.ok(unknownRow?.kind === 'workspace')
        assert.deepEqual(
          [unknownRow.outcome, verdictName(unknownRow.verdict)],
          ['retained', 'retained:use-unknown']
        )
        assert.ok(existsSync(unknownManaged.checkout))
        await assessLc.release(unknownTaskId)

        const conflictTask = await allocateManaged(assessLc, userCheckout(assessRepo))
        git(['switch', '--quiet', '-c', 'conflict-left'], conflictTask.managed.checkout)
        writeFileSync(join(conflictTask.managed.checkout, 'tracked.txt'), 'left side\n')
        git(['add', 'tracked.txt'], conflictTask.managed.checkout)
        git(['commit', '--quiet', '-m', 'left'], conflictTask.managed.checkout)
        git(['switch', '--quiet', '-c', 'conflict-right', 'main'], conflictTask.managed.checkout)
        writeFileSync(join(conflictTask.managed.checkout, 'tracked.txt'), 'right side\n')
        git(['add', 'tracked.txt'], conflictTask.managed.checkout)
        git(['commit', '--quiet', '-m', 'right'], conflictTask.managed.checkout)
        const mergeResult = spawnSync('git', ['merge', 'conflict-left'], {
          cwd: conflictTask.managed.checkout,
          encoding: 'utf8',
        })
        assert.notEqual(mergeResult.status, 0, 'conflicting merge must stop with unmerged paths')
        const conflictCheck = only(
          await assessLc.check(conflictTask.taskId),
          conflictTask.managed.workspaceId
        )
        assert.equal(conflictCheck.evidence?.verdict, 'invalid')
        assert.equal(verdictName(conflictCheck.completion), 'retained:evidence-blocked')
        assert.ok(
          conflictCheck.evidence?.reasons.some(reason =>
            reason.includes('Unresolved conflict: tracked.txt')
          ),
          JSON.stringify(conflictCheck.evidence?.reasons)
        )
        const conflictSweep = await assessLc.sweep({
          moment: 'quit',
          anchorWorkspaceId: conflictTask.repoWorkspaceId,
          delegatedCwds: [],
          occupiedPaths: [],
        })
        const conflictRow = conflictSweep.rows.find(
          row => row.kind === 'workspace' && row.workspaceId === conflictTask.managed.workspaceId
        )
        assert.ok(conflictRow?.kind === 'workspace')
        assert.deepEqual(
          [conflictRow.outcome, verdictName(conflictRow.verdict)],
          ['retained', 'retained:evidence-blocked']
        )
        assert.ok(existsSync(conflictTask.managed.checkout))
        await assessLc.release(conflictTask.taskId)

        const unreadableRepo = join(sandbox, 'unreadable-preexisting-repo')
        initRepository(unreadableRepo)
        const unreadableOwner = await assessLc.attach({
          conversation: conversation(),
          cwd: unreadableRepo,
        })
        let unreadableWrite: ReturnType<typeof ready>
        try {
          unreadableWrite = ready(await unreadableOwner.authorize({ kind: 'write' }))
        } finally {
          await unreadableOwner.close()
        }
        const unreadableTaskId = requireTask(unreadableWrite.taskId)
        const indexPath = join(unreadableRepo, '.git', 'index')
        const indexMode = statSync(indexPath).mode
        chmodSync(indexPath, 0o000)
        try {
          const [unreadableCheck] = await assessLc.check(unreadableTaskId)
          assert.ok(unreadableCheck !== undefined)
          assert.equal(verdictName(unreadableCheck.completion), 'retained:residue-unreadable')
          const unreadableSweep = await assessLc.sweep({
            moment: 'quit',
            anchorWorkspaceId: unreadableWrite.workspaceId,
            delegatedCwds: [],
            occupiedPaths: [],
          })
          const unreadableRow = unreadableSweep.rows.find(
            row => row.kind === 'workspace' && row.workspaceId === unreadableWrite.workspaceId
          )
          assert.ok(unreadableRow?.kind === 'workspace')
          assert.deepEqual(
            [unreadableRow.outcome, verdictName(unreadableRow.verdict)],
            ['retained', 'retained:residue-unreadable']
          )
          assert.equal(readFileSync(join(unreadableRepo, 'tracked.txt'), 'utf8'), 'tracked\n')
        } finally {
          chmodSync(indexPath, indexMode)
        }
        await assessLc.release(unreadableTaskId)
      } finally {
        await assessLc.close()
      }
    }
  )

  await claim(
    'retentionFacts retains conversations for open allocations, open releases, and active unreserved uses, releases them once settled, and conversationInUse fails closed on unsafe locks',
    async () => {
      const retentionRoot = join(sandbox, 'retention-facts-authority')
      const retentionRepo = join(sandbox, 'retention-facts-repo')
      initRepository(retentionRepo)
      const retentionLc = await openLifecycle({ root: retentionRoot })
      const authority = new WorkspaceAuthority(retentionRoot)
      try {
        const reservedConv = conversation()
        const reservedOwner = await retentionLc.attach({
          conversation: reservedConv,
          cwd: retentionRepo,
        })
        let reservedWrite: ReturnType<typeof ready>
        let reservedManaged: ReturnType<typeof ready>
        try {
          reservedWrite = ready(await reservedOwner.authorize({ kind: 'write' }))
          reservedManaged = ready(await reservedOwner.authorize({ kind: 'delegated-write' }))
        } finally {
          await reservedOwner.close()
        }
        const reservedIdentity = conversationRecord(reservedConv)
        assert.equal(retentionFacts(authority).retains(reservedIdentity), true)
        assert.equal(
          withDisposableConversation(authority, reservedConv, () => 'disposed'),
          undefined
        )

        const allocOnlyConv = conversation()
        const allocOnlyIdentity = conversationRecord(allocOnlyConv)
        const allocOp: AllocationOperationRecord = {
          id: newId(),
          kind: 'allocation',
          phase: 'started',
          reason: 'delegated-writer',
          repositoryId: reservedWrite.repositoryId,
          workspaceId: newId(),
          taskId: newId(),
          reservationId: newId(),
          sourceRepositoryId: reservedWrite.repositoryId,
          sourceWorkspaceId: reservedWrite.workspaceId,
          sourcePath: retentionRepo,
          targetPath: join(retentionRoot, 'worktrees', reservedWrite.repositoryId, newId()),
          conversationKey: allocOnlyIdentity.key,
          expectedBindingRevision: 0,
          createdAt: Date.now(),
        }
        inDb(authority, reservedWrite.repositoryId, db => {
          putOperation(db, allocOp)
        })
        assert.equal(
          retentionFacts(authority).retains(allocOnlyIdentity),
          true,
          'open allocation retains conversation by key even with no binding or reservation'
        )
        assert.equal(
          withDisposableConversation(authority, allocOnlyConv, () => 'disposed'),
          undefined
        )
        inDb(authority, reservedWrite.repositoryId, db => {
          db.prepare('DELETE FROM operations WHERE id = ?').run(allocOp.id)
        })
        assert.equal(retentionFacts(authority).retains(allocOnlyIdentity), false)
        assert.equal(
          withDisposableConversation(authority, allocOnlyConv, () => 'disposed'),
          'disposed'
        )

        git(
          ['worktree', 'lock', '--reason', 'hold release open', reservedManaged.checkout],
          retentionRepo
        )
        try {
          const partial = await retentionLc.release(requireTask(reservedWrite.taskId))
          assert.equal(resultOf(partial, reservedManaged.workspaceId).outcome, 'failed')
          assert.equal(resultOf(partial, reservedWrite.workspaceId).outcome, 'released')
        } finally {
          git(['worktree', 'unlock', reservedManaged.checkout], retentionRepo)
        }
        assert.equal(
          retentionFacts(authority).retains(reservedIdentity),
          true,
          'open release-review operation retains bound conversation'
        )
        const savedReservation = inDb(authority, reservedWrite.repositoryId, db => {
          const row = db
            .prepare(
              'SELECT id,repository_id,workspace_id,task_id,acquisition_id,revision,payload FROM reservations WHERE workspace_id = ?'
            )
            .get(reservedManaged.workspaceId) as {
            readonly id: string
            readonly repository_id: string
            readonly workspace_id: string
            readonly task_id: string
            readonly acquisition_id: string | null
            readonly revision: number
            readonly payload: string
          }
          db.prepare('DELETE FROM reservations WHERE workspace_id = ?').run(
            reservedManaged.workspaceId
          )
          return row
        })
        try {
          assert.equal(
            retentionFacts(authority).retains(reservedIdentity),
            true,
            'open release-review operation alone retains bound conversation even without a reservation row'
          )
          assert.equal(
            withDisposableConversation(authority, reservedConv, () => 'disposed'),
            undefined
          )
        } finally {
          inDb(authority, reservedWrite.repositoryId, db => {
            db.prepare(
              'INSERT INTO reservations(id,repository_id,workspace_id,task_id,acquisition_id,revision,payload) VALUES(?,?,?,?,?,?,?)'
            ).run(
              savedReservation.id,
              savedReservation.repository_id,
              savedReservation.workspace_id,
              savedReservation.task_id,
              savedReservation.acquisition_id,
              savedReservation.revision,
              savedReservation.payload
            )
          })
        }
        const settled = await retentionLc.release(requireTask(reservedWrite.taskId))
        assert.equal(resultOf(settled, reservedManaged.workspaceId).outcome, 'removed')
        assert.equal(
          retentionFacts(authority).retains(reservedIdentity),
          false,
          'confirmed release stops retaining the conversation'
        )
        assert.equal(
          withDisposableConversation(authority, reservedConv, () => 'disposed'),
          'disposed'
        )

        const unreservedConv = conversation()
        const unreservedIdentity = conversationRecord(unreservedConv)
        const reader = await retentionLc.attach({
          conversation: unreservedConv,
          cwd: retentionRepo,
        })
        try {
          const execution = {
            sessionId: 'retention-unknown',
            taskKey: newId(),
            attemptId: newId(),
            generation: '1',
          }
          const readGrant = ready(await reader.authorize({ kind: 'read', execution }))
          await reader.reportExecution(readGrant, { kind: 'launch-intent', execution })
          await reader.reportExecution(readGrant, { kind: 'unknown', reason: 'lost track' })
        } finally {
          await reader.close()
        }
        assert.equal(
          retentionFacts(authority).retains(unreservedIdentity),
          true,
          'active non-quiescent use on an unreserved checkout retains bound conversation'
        )
        assert.equal(
          withDisposableConversation(authority, unreservedConv, () => 'disposed'),
          undefined
        )

        const probeConv = conversation()
        const probeIdentity = conversationRecord(probeConv)
        assert.equal(conversationInUse(authority, probeIdentity), false)
        const heldFile = acquireConversationFileGate(
          authority.paths,
          probeIdentity.conversation.sessionFile,
          false,
          true
        )
        try {
          assert.equal(conversationInUse(authority, probeIdentity), true)
        } finally {
          heldFile()
        }
        assert.equal(conversationInUse(authority, probeIdentity), false)

        const unsafeConv = conversation()
        const unsafeIdentity = conversationRecord(unsafeConv)
        const heldTarget = acquireConversationGate(authority.paths, unsafeIdentity.identity, 0)
        heldTarget()
        const convLockFile = join(
          authority.paths.gates,
          'conversations',
          hash(unsafeIdentity.identity),
          'conversation.lock'
        )
        const outsideTarget = join(sandbox, 'unsafe-lock-target')
        writeFileSync(outsideTarget, 'target\n')
        rmSync(convLockFile)
        symlinkSync(outsideTarget, convLockFile)
        try {
          assert.equal(
            conversationInUse(authority, unsafeIdentity),
            true,
            'conversationInUse fails closed when a lock file is unsafe'
          )
        } finally {
          rmSync(convLockFile)
        }
      } finally {
        authority.close()
        await retentionLc.close()
      }
    }
  )

  await claim(
    'withBatchedDisposableConversations skips busy peers without leaking partial locks and revalidates retention under lock against concurrent updates',
    async () => {
      const batchRoot = join(sandbox, 'retention-batch-authority')
      const batchRepo = join(sandbox, 'retention-batch-repo')
      initRepository(batchRepo)
      const batchLc = await openLifecycle({ root: batchRoot })
      const authority = new WorkspaceAuthority(batchRoot)
      try {
        const seedOwner = await batchLc.attach({ conversation: conversation(), cwd: batchRepo })
        let seedWrite: ReturnType<typeof ready>
        try {
          seedWrite = ready(await seedOwner.authorize({ kind: 'write' }))
        } finally {
          await seedOwner.close()
        }
        await batchLc.release(requireTask(seedWrite.taskId))

        const sharedDataHome = join(sandbox, 'batch-shared-data-home')
        mkdirSync(sharedDataHome, { recursive: true })
        const makeCandidate = (name: string) => {
          const sessionFile = join(sharedDataHome, `${name}.jsonl`)
          writeFileSync(sessionFile, '{}\n', { mode: 0o600 })
          const conv = { sessionId: name, sessionFile, dataHome: sharedDataHome }
          return { name, conv, identity: conversationRecord(conv) }
        }
        const busyFile = makeCandidate('busy-file')
        const busyConv = makeCandidate('busy-conv')
        const freePeer = makeCandidate('free-peer')

        const releaseFileLock = acquireConversationFileGate(
          authority.paths,
          busyFile.identity.conversation.sessionFile,
          false,
          true
        )
        const releaseConvLock = acquireConversationGate(
          authority.paths,
          busyConv.identity.identity,
          0
        )
        const admittedBusy: string[] = []
        try {
          withBatchedDisposableConversations(authority, sharedDataHome, disposeIdentities => {
            disposeIdentities([busyFile, busyConv, freePeer], disposable => {
              admittedBusy.push(...disposable.map(item => item.name))
            })
          })
        } finally {
          releaseConvLock()
          releaseFileLock()
        }
        assert.deepEqual(admittedBusy, ['free-peer'])
        assert.equal(
          conversationFileHeld(authority.paths, busyConv.identity.conversation.sessionFile),
          false,
          'partial file gate for busy-conv was released when conversation gate acquisition failed'
        )

        const raced = makeCandidate('raced-under-lock')
        const safe = makeCandidate('safe-peer')
        const addon = native() as { flockAcquire: DevNative['flockAcquire'] }
        const origAcquire = addon.flockAcquire
        let injectedRetention = false
        const racedOpId = newId()
        addon.flockAcquire = (path, shared, waitMs, create) => {
          const result = origAcquire(path, shared, waitMs, create)
          if (
            !injectedRetention &&
            result.ok &&
            path.endsWith('conversation.lock') &&
            path.includes(join(authority.paths.gates, 'conversations'))
          ) {
            injectedRetention = true
            inDb(authority, seedWrite.repositoryId, db => {
              putOperation(db, {
                id: racedOpId,
                kind: 'allocation',
                phase: 'started',
                reason: 'delegated-writer',
                repositoryId: seedWrite.repositoryId,
                workspaceId: newId(),
                taskId: newId(),
                reservationId: newId(),
                sourceRepositoryId: seedWrite.repositoryId,
                sourceWorkspaceId: seedWrite.workspaceId,
                sourcePath: batchRepo,
                targetPath: join(batchRoot, 'worktrees', seedWrite.repositoryId, newId()),
                conversationKey: raced.identity.key,
                expectedBindingRevision: 0,
                createdAt: Date.now(),
              })
            })
          }
          return result
        }
        const admittedRaced: string[] = []
        try {
          withBatchedDisposableConversations(authority, sharedDataHome, disposeIdentities => {
            disposeIdentities([raced, safe], disposable => {
              admittedRaced.push(...disposable.map(item => item.name))
            })
          })
        } finally {
          addon.flockAcquire = origAcquire
          inDb(authority, seedWrite.repositoryId, db => {
            db.prepare('DELETE FROM operations WHERE id = ?').run(racedOpId)
          })
        }
        assert.equal(injectedRetention, true, 'under-lock TOCTOU retention injection fired')
        assert.deepEqual(
          admittedRaced,
          ['safe-peer'],
          'under-lock retention revalidation filtered out the concurrently retained candidate'
        )
      } finally {
        authority.close()
        await batchLc.close()
      }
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
  if (topLifecycle !== undefined) await topLifecycle.close()
  rmSync(sandbox, { recursive: true, force: true })
}
