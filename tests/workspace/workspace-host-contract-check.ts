import { installProfileFixture } from '../profile-fixture.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as Stream from 'effect/Stream'
import { keptConversationGuidance } from '../../src/workspace/host.ts'
import { makeUnboundHost } from '../../src/workspace/unbound-host.ts'
import { checkNonGitResumeTarget, makeRuntimeFactory } from '../../src/launcher/runtime.ts'
import { createSessionGuard } from '../../src/launcher/session-guard.ts'
import { gitRoot } from '../../src/launcher/preferences.ts'
import { makeLeadProgramStatus } from '../../src/core/program-status.ts'
import { makeTerminalModuleSource } from '../../src/core/terminal-module.ts'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import type { ExtensionAPI, ToolCallEventResult } from '@earendil-works/pi-coding-agent'
import {
  WorkspaceError,
  type SweepReceipt,
  type WorkspaceAttachment,
  type WorkspaceLifecycle,
  type WorkspaceSelection,
} from '../../src/workspace/domain.ts'
import {
  loadInstalledPi,
  makeClaims,
  makeOfflineModel,
  openHostRuntime,
  replay,
  toolCall,
  type ScriptedContent,
} from './workspace-check-support.ts'
import {
  fixtureId,
  makeFixtureBinding,
  makeFixtureReceipt,
  type FixtureDescriptor,
} from './workspace-host-fixture-shapes.ts'

const { pi, packageInfo, importFromPi } = await loadInstalledPi()
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'dev-workspace-host-contract-')))
const sessionDir = join(fixture, 'sessions')
const agentDir = join(fixture, 'agent')
const dataHome = join(fixture, 'data')
const descriptor = (
  origin: FixtureDescriptor['origin'],
  task: number,
  workspace: number
): FixtureDescriptor => ({
  repoId: fixtureId(41),
  taskId: fixtureId(task),
  workspaceId: fixtureId(workspace),
  path: join(fixture, 'projects', `${origin}-${workspace}`),
  origin,
  label: 'contract-check',
})
const current = descriptor('pre-existing', 1, 11)
const swept = descriptor('managed', 3, 13)
for (const path of [sessionDir, agentDir, current.path, join(fixture, 'home', '.agents', 'skills')])
  mkdirSync(path, { recursive: true })
mkdirSync(dataHome, { mode: 0o700 })
process.env.HOME = join(fixture, 'home')
installProfileFixture(join(fixture, 'profiles'))
process.env.PI_CODING_AGENT_DIR = agentDir
process.env.PI_OFFLINE = '1'
process.env.PI_TELEMETRY_DISABLED = '1'

const { claim, passed } = makeClaims()
const manager = pi.SessionManager.create(current.path, sessionDir)
const sessionFile = manager.getSessionFile()
if (sessionFile === undefined) throw new Error('Pi did not name the session file')
await claim(
  'workspace refusal guidance reports the current file state without inferring lost history or turning conversation-specific refusals into checkout-wide blocks',
  () => {
    assert.ok(
      !existsSync(sessionFile),
      'Pi has not created the session file before a message is delivered'
    )
    const unwritten = keptConversationGuidance(sessionFile)
    assert.match(unwritten, /No conversation file currently exists at:/)
    assert.ok(unwritten.includes(sessionFile))
    assert.match(unwritten, /A new conversation does not bypass repository identity checks/)
    assert.ok(!unwritten.includes('will reach the same refusal'))
    assert.ok(!unwritten.includes('Pi has not written'))
    assert.ok(!unwritten.includes('dev --cwd PATH'))

    const transcript = join(fixture, 'existing-transcript.jsonl')
    const original = Buffer.from('{"type":"message","message":{"role":"user"}}\n')
    writeFileSync(transcript, original)
    const existing = keptConversationGuidance(transcript)
    assert.match(existing, /existing conversation file and its saved history were not modified/)
    assert.match(existing, /Resolve the reported refusal before retrying this conversation/)
    assert.ok(!existing.includes('will reach the same refusal'))
    assert.deepEqual(readFileSync(transcript), original)

    rmSync(transcript)
    const removed = keptConversationGuidance(transcript)
    assert.match(removed, /No conversation file currently exists at:/)
    assert.ok(removed.includes(transcript))
    assert.ok(!removed.includes('Pi has not written'))
  }
)
const conversation = {
  sessionId: manager.getSessionId(),
  sessionFile,
  dataHome,
}
const selections: WorkspaceSelection[] = []
const refused = new WorkspaceError({
  outcome: 'blocked',
  message: 'not used by this check',
})
let admissionFailure = refused
const receipt: SweepReceipt = makeFixtureReceipt({
  moment: 'allocation',
  rows: [
    {
      descriptor: swept,
      outcome: 'removed',
      verdict: {
        kind: 'finished',
        role: 'agent',
        rule: 'agent-delivered',
        reason: 'fixture pull request descends from the base',
      },
      reason:
        'The managed worktree, its Git registration and its reservation were verified removed.',
    },
  ],
})
const unchanged: SweepReceipt = makeFixtureReceipt({
  moment: 'allocation',
  rows: [
    {
      descriptor: current,
      outcome: 'skipped',
      verdict: {
        kind: 'retained',
        role: 'pre-existing',
        retained: 'excluded',
        reason: 'The conversation allocating a worktree is working in it.',
      },
      reason: 'The conversation allocating a worktree is working in it.',
    },
  ],
})
const receipts = await Effect.runPromise(Queue.make<SweepReceipt, Cause.Done>())
const authorized: string[] = []
const refuseAdmission: WorkspaceAttachment['authorize'] = operation => {
  authorized.push(operation.kind)
  if (operation.kind === 'write') {
    Queue.offerUnsafe(receipts, receipt)
    Queue.offerUnsafe(receipts, unchanged)
  }
  return Effect.fail(admissionFailure)
}
const attachment: WorkspaceAttachment = {
  binding: makeFixtureBinding({ conversation, descriptor: current }),
  delegatedCwds: [],
  authorize: refuseAdmission,
  authorizeWriter: refuseAdmission,
  select: selection => {
    selections.push(selection)
    return Effect.fail(refused)
  },
  isolate: () => Effect.fail(refused),
  reportExecution: () => Effect.succeed({}),
  handoff: () => Effect.void,
  canContinue: Effect.void,
  sweeps: Stream.fromQueue(receipts),
  close: Effect.void,
}
const lifecycle: WorkspaceLifecycle = {
  root: join(fixture, 'authority'),
  attach: () => Effect.fail(refused),
  inspect: () => Effect.succeed([]),
  validate: () => Effect.void,
  check: () => Effect.fail(refused),
  release: () => Effect.fail(refused),
  releasePreExisting: () => Effect.fail(refused),
  sweep: () => Effect.fail(refused),
  recordTarget: () => Effect.fail(refused),
  recordPublication: () => Effect.fail(refused),
}
execFileSync('git', ['init', '--quiet', current.path])
execFileSync('git', [
  '-C',
  current.path,
  '-c',
  'user.name=Host Contract',
  '-c',
  'user.email=host-contract@example.invalid',
  'commit',
  '--quiet',
  '--allow-empty',
  '-m',
  'fixture',
])
const foreignCheckout = join(fixture, 'projects', 'linked-worktree')
execFileSync('git', [
  '-C',
  current.path,
  'worktree',
  'add',
  '--quiet',
  '--detach',
  foreignCheckout,
  'HEAD',
])
writeFileSync(join(current.path, 'lead-edit.txt'), 'bound copy\n')
const foreignFile = join(foreignCheckout, 'lead-edit.txt')
const steps: readonly ScriptedContent[] = [
  [
    toolCall('work-allocation', 'work', {
      action: 'process',
      taskId: 'tests',
      command: 'true',
    }),
  ],
  [
    toolCall('foreign-write', 'write', {
      path: foreignFile,
      content: 'forbidden',
    }),
  ],
]
const laterSteps: ScriptedContent[] = []
let calls = 0
const offline = await makeOfflineModel({
  pi,
  importFromPi,
  fixture,
  id: 'host-contract',
  stream: replay(() => steps[calls++] ?? laterSteps.shift() ?? [{ type: 'text', text: 'done' }]),
})

let opened: Awaited<ReturnType<typeof openHostRuntime>> | undefined
try {
  opened = await openHostRuntime({
    coordination: {
      installationPath: fixture,
      namespacePath: join(fixture, 'authority'),
    },
    pi,
    packageRoot: packageInfo.root,
    lifecycle,
    attachment,
    dataHome,
    sessionDir,
    agentDir,
    manager,
    cwd: current.path,
    repositoryRoot: cwd => Effect.succeed(cwd),
    offline,
  })
  const { host, runtime } = opened
  const notices: {
    readonly message: string
    readonly level: string | undefined
  }[] = []
  const handlerErrors: string[] = []
  await runtime.session.bindExtensions({
    uiContext: {
      ...runtime.session.extensionRunner.getUIContext(),
      notify: (message, level) => {
        notices.push({ message, level })
      },
    },
    onError: error => {
      handlerErrors.push(error.error)
    },
  })
  const displayed = () =>
    runtime.session.sessionManager
      .getEntries()
      .flatMap(entry =>
        entry.type === 'custom_message' && entry.customType === 'dev/workspace'
          ? [String(entry.content)]
          : []
      )

  await claim('/workspace offers exactly the verbs it accepts, each explained', async () => {
    const complete = runtime.session.extensionRunner.getCommand('workspace')?.getArgumentCompletions
    assert.ok(complete)
    const items = (await complete('')) ?? []
    assert.deepEqual(
      items.map(item => item.value.trim()),
      ['list', 'resume', 'inspect', 'check', 'release']
    )
    assert.ok(items.every(item => (item.description ?? '').length > 0))
    assert.deepEqual(
      ((await complete('re')) ?? []).map(item => item.label),
      ['resume [task-id]', 'release <task-id>']
    )
  })
  await claim('a malformed /workspace command is shown with its usage', async () => {
    await runtime.session.prompt('/workspace switch')
    assert.deepEqual(displayed(), [
      'Unknown workspace command "switch". Use list, inspect <task-id>, check <task-id>, release <task-id> or release pre-existing.',
    ])
  })
  await claim(
    '/workspace release pre-existing names its terminal command, what it clears and when it is safe to run',
    async () => {
      const before = displayed().length
      await runtime.session.prompt('/workspace release pre-existing')
      assert.deepEqual(displayed().slice(before), [
        "Release runs only from a terminal. Once nothing that ended sessions started still works in this repository's pre-existing checkouts, the user may run dev workspace release pre-existing in this repository, which clears the records of ended sessions in all its pre-existing checkouts that no task keeps and keeps their files.",
      ])
    }
  )
  await claim(
    'sweep receipts the authority delivers while a work tool admission allocates reach the model only when they change something, and the TUI receives every receipt with its facts',
    async () => {
      const before = displayed().length
      await runtime.session.prompt('start the fixture work')
      const shown = displayed().slice(before)
      assert.deepEqual(
        shown,
        [
          `Automatic cleanup before creating a worktree: ${JSON.stringify([
            {
              taskId: swept.taskId,
              workspaceId: swept.workspaceId,
              path: swept.path,
              result: 'removed',
            },
          ])}`,
        ],
        'the model reads the removed workspace without the verdict or the skipped row'
      )
      const entries = runtime.session.sessionManager.getEntries()
      assert.deepEqual(
        entries.flatMap(entry =>
          entry.type === 'custom_message' &&
          entry.customType === 'dev/workspace' &&
          entry.details !== undefined
            ? [entry.details]
            : []
        ),
        [{ kind: 'sweep', receipt }]
      )
      assert.deepEqual(
        entries.flatMap(entry =>
          entry.type === 'custom' && entry.customType === 'dev/workspace-receipt'
            ? [entry.data]
            : []
        ),
        [{ kind: 'sweep', receipt: unchanged }],
        'a receipt that changes nothing is a session entry outside the model context'
      )
      const context = JSON.stringify(runtime.session.sessionManager.buildSessionContext().messages)
      assert.ok(context.includes(swept.workspaceId), 'the changed receipt is in the model context')
      assert.ok(
        !context.includes('The conversation allocating a worktree is working in it.'),
        'the unchanged receipt is not'
      )
    }
  )
  await claim(
    'a native write from the lead into another worktree of its repository is refused before any workspace admission and names the same file in the bound workspace',
    async () => {
      const before = authorized.length
      await runtime.session.prompt('write into the other checkout')
      const result = runtime.session.sessionManager
        .getEntries()
        .flatMap(entry =>
          entry.type === 'message' &&
          entry.message.role === 'toolResult' &&
          entry.message.toolCallId === 'foreign-write'
            ? [entry.message]
            : []
        )
        .at(0)
      assert.ok(result !== undefined, 'the refused write has no tool result')
      assert.equal(result.isError, true)
      const text = result.content
        .flatMap(part => (part.type === 'text' ? [part.text] : []))
        .join('\n')
      assert.match(text, /another worktree of this repository/)
      assert.ok(text.includes(`instead: ${join(current.path, 'lead-edit.txt')}`), text)
      assert.equal(existsSync(foreignFile), false)
      assert.equal(readFileSync(join(current.path, 'lead-edit.txt'), 'utf8'), 'bound copy\n')
      assert.deepEqual(authorized.slice(before), [], 'the refusal reached workspace admission')
    }
  )
  await claim(
    "none of these commands selected a workspace, parked the host or rejected Pi's handler",
    () => {
      assert.deepEqual(selections, [])
      assert.equal(host.isParked(), false)
      assert.deepEqual(handlerErrors, [])
      assert.deepEqual(notices, [])
    }
  )
  await claim(
    'an admission that requires review ends the turn on the refused call even beside a completed sibling call and records its reason as a workspace refusal entry, while a blocked admission returns to the model in the same turn without one',
    async () => {
      const resultText = (toolCallId: string) =>
        runtime.session.sessionManager
          .getEntries()
          .flatMap(entry =>
            entry.type === 'message' &&
            entry.message.role === 'toolResult' &&
            entry.message.toolCallId === toolCallId
              ? entry.message.content.flatMap(part => (part.type === 'text' ? [part.text] : []))
              : []
          )
          .join('\n')
      admissionFailure = new WorkspaceError({
        outcome: 'review-required',
        message: 'fixture allocation did not finish',
      })
      laterSteps.push([
        toolCall('review-sibling', 'work', { action: 'list' }),
        toolCall('review-write', 'write', { path: 'review.txt', content: 'refused' }),
      ])
      const beforeReview = calls
      await runtime.session.prompt('write while the authority requires review')
      assert.equal(
        calls - beforeReview,
        1,
        'the model is not called again, although a sibling call of the batch completed'
      )
      assert.notEqual(resultText('review-sibling'), '', 'the sibling call ran')
      assert.equal(
        resultText('review-write'),
        'The call did not run: fixture allocation did not finish'
      )
      const refusals = () =>
        runtime.session.sessionManager
          .getEntries()
          .flatMap(entry =>
            entry.type === 'custom' && entry.customType === 'dev/workspace-refusal'
              ? [entry.data]
              : []
          )
      assert.deepEqual(
        refusals(),
        [
          {
            kind: 'refusal',
            reason: 'fixture allocation did not finish',
            endedTurn: true,
            next: '/workspace shows the state and its next action.',
          },
        ],
        'the refusal is a session entry outside the model context, drawn by the workspace renderer'
      )
      assert.deepEqual(notices, [], 'the refusal is not also a Pi notice')

      admissionFailure = new WorkspaceError({ outcome: 'blocked', message: 'fixture contention' })
      laterSteps.push([
        toolCall('blocked-write', 'write', { path: 'blocked.txt', content: 'refused' }),
      ])
      const beforeBlocked = calls
      await runtime.session.prompt('write while another session holds the checkout')
      assert.equal(calls - beforeBlocked, 2, 'the model answers the refusal in the same turn')
      assert.equal(refusals().length, 1, 'a blocked admission adds no refusal entry')
    }
  )

  await claim(
    'unbound host permits non-Git writes and edits, refuses Git repository writes, and preserves symlink/private-storage/recheck guards',
    async () => {
      const unboundRoot = join(fixture, 'unbound-area')
      const authorityRoot = join(fixture, 'unbound-authority')
      const unboundDataHome = join(fixture, 'unbound-data')
      const notesDir = join(unboundRoot, 'notes')
      const repoDir = join(unboundRoot, 'project')
      mkdirSync(notesDir, { recursive: true })
      mkdirSync(join(repoDir, '.git'), { recursive: true })
      mkdirSync(join(authorityRoot, 'worktrees', 'r', 'w'), { recursive: true })
      mkdirSync(unboundDataHome, { recursive: true, mode: 0o700 })
      const repoExisting = join(repoDir, 'existing.ts')
      writeFileSync(repoExisting, 'before\n')

      const unboundHost = makeUnboundHost({ authorityRoot, dataHome: unboundDataHome })
      type ToolCallHandler = (
        event: { readonly toolName: string; readonly toolCallId: string; readonly input: unknown },
        context: { readonly cwd: string }
      ) => Promise<ToolCallEventResult | undefined> | ToolCallEventResult | undefined
      type ToolEndHandler = (event: { readonly toolCallId: string }) => Promise<void> | void
      type ShutdownHandler = () => Promise<void> | void
      let onToolCall: ToolCallHandler | undefined
      let onToolEnd: ToolEndHandler | undefined
      let onShutdown: ShutdownHandler | undefined
      unboundHost.extensionFactory({
        on(event: string, handler: unknown) {
          if (event === 'tool_call') onToolCall = handler as ToolCallHandler
          if (event === 'tool_execution_end') onToolEnd = handler as ToolEndHandler
          if (event === 'session_shutdown') onShutdown = handler as ShutdownHandler
        },
      } as unknown as ExtensionAPI)
      assert.ok(onToolCall !== undefined && onToolEnd !== undefined && onShutdown !== undefined)

      const notePath = join(notesDir, 'todo.txt')
      const allowed = await onToolCall(
        { toolName: 'write', toolCallId: 'u-write', input: { path: notePath } },
        { cwd: unboundRoot }
      )
      assert.equal(allowed, undefined)
      await unboundHost.writeOperations.writeFile(notePath, 'hello\n')
      await onToolEnd({ toolCallId: 'u-write' })
      assert.equal(readFileSync(notePath, 'utf8'), 'hello\n')

      const allowedEdit = await onToolCall(
        { toolName: 'edit', toolCallId: 'u-edit', input: { path: notePath } },
        { cwd: unboundRoot }
      )
      assert.equal(allowedEdit, undefined)
      await unboundHost.editOperations.writeFile(notePath, 'edited\n')
      await onToolEnd({ toolCallId: 'u-edit' })
      assert.equal(readFileSync(notePath, 'utf8'), 'edited\n')

      const repoRefused = await onToolCall(
        { toolName: 'write', toolCallId: 'u-repo', input: { path: join(repoDir, 'new.ts') } },
        { cwd: unboundRoot }
      )
      assert.equal(repoRefused?.block, true)
      assert.ok(
        (repoRefused?.reason ?? '').includes(`Git repository ${repoDir}`),
        repoRefused?.reason
      )
      assert.match(repoRefused?.reason ?? '', /dev --cwd/)
      assert.equal(existsSync(join(repoDir, 'new.ts')), false)

      const repoEditRefused = await onToolCall(
        { toolName: 'edit', toolCallId: 'u-repo-edit', input: { path: repoExisting } },
        { cwd: unboundRoot }
      )
      assert.equal(repoEditRefused?.block, true)
      assert.equal(readFileSync(repoExisting, 'utf8'), 'before\n')

      const privateRefused = await onToolCall(
        { toolName: 'write', toolCallId: 'u-priv', input: { path: join(authorityRoot, 'x.db') } },
        { cwd: unboundRoot }
      )
      assert.equal(privateRefused?.block, true)

      const worktreeRefused = await onToolCall(
        {
          toolName: 'write',
          toolCallId: 'u-wt',
          input: { path: join(authorityRoot, 'worktrees', 'r', 'w', 'a.ts') },
        },
        { cwd: unboundRoot }
      )
      assert.equal(worktreeRefused?.block, true)

      const linkPath = join(notesDir, 'link.txt')
      symlinkSync(notePath, linkPath)
      const linkRefused = await onToolCall(
        { toolName: 'write', toolCallId: 'u-link', input: { path: linkPath } },
        { cwd: unboundRoot }
      )
      assert.equal(linkRefused?.block, true)

      const hardPath = join(notesDir, 'hard.txt')
      linkSync(notePath, hardPath)
      const hardAllowed = await onToolCall(
        { toolName: 'write', toolCallId: 'u-hard', input: { path: hardPath } },
        { cwd: unboundRoot }
      )
      assert.equal(hardAllowed, undefined)
      await unboundHost.writeOperations.writeFile(hardPath, 'via-hardlink\n')
      await onToolEnd({ toolCallId: 'u-hard' })
      assert.equal(readFileSync(notePath, 'utf8'), 'via-hardlink\n')

      const lateRepoDir = join(unboundRoot, 'late-repo')
      mkdirSync(lateRepoDir, { recursive: true })
      const lateFile = join(lateRepoDir, 'note.txt')
      const beforeInit = await onToolCall(
        { toolName: 'write', toolCallId: 'u-late', input: { path: lateFile } },
        { cwd: unboundRoot }
      )
      assert.equal(beforeInit, undefined)
      mkdirSync(join(lateRepoDir, '.git'), { recursive: true })
      await assert.rejects(
        () => unboundHost.writeOperations.writeFile(lateFile, 'blocked\n'),
        /Write destination now resolves elsewhere/
      )
      await onToolEnd({ toolCallId: 'u-late' })
      assert.equal(existsSync(lateFile), false)

      const dataHomeRefused = await onToolCall(
        {
          toolName: 'write',
          toolCallId: 'u-data',
          input: { path: join(unboundDataHome, 'sessions', 'x.jsonl') },
        },
        { cwd: unboundRoot }
      )
      assert.equal(dataHomeRefused?.block, true)
      assert.match(dataHomeRefused?.reason ?? '', /Dev private storage is not writable/)

      const orphanPath = join(notesDir, 'orphan.txt')
      const orphanAdmitted = await onToolCall(
        { toolName: 'write', toolCallId: 'u-orphan', input: { path: orphanPath } },
        { cwd: unboundRoot }
      )
      assert.equal(orphanAdmitted, undefined)
      await onShutdown()
      const afterShutdown = await onToolCall(
        { toolName: 'write', toolCallId: 'u-after-shutdown', input: { path: orphanPath } },
        { cwd: unboundRoot }
      )
      assert.equal(afterShutdown, undefined)
      await unboundHost.writeOperations.writeFile(orphanPath, 'settled\n')
      await onToolEnd({ toolCallId: 'u-after-shutdown' })
      assert.equal(readFileSync(orphanPath, 'utf8'), 'settled\n')

      await Effect.runPromise(unboundHost.close)
      const afterClose = await onToolCall(
        { toolName: 'write', toolCallId: 'u-closed', input: { path: join(notesDir, 'after.txt') } },
        { cwd: unboundRoot }
      )
      assert.equal(afterClose?.block, true)
    }
  )

  await claim(
    'non-Git Pi runtime omits workspace tool, supports /new and /fork, and cancels /resume into live or deleted-checkout Git conversations without tearing down the active session or mutating the target file',
    async () => {
      const nonGitArea = join(fixture, 'non-git-runtime-area')
      const nonGitData = join(fixture, 'non-git-runtime-data')
      const nonGitSessions = join(nonGitData, 'sessions')
      const nonGitAuthority = join(fixture, 'non-git-runtime-authority')
      mkdirSync(nonGitArea, { recursive: true })
      mkdirSync(nonGitSessions, { recursive: true, mode: 0o700 })
      mkdirSync(nonGitAuthority, { recursive: true, mode: 0o700 })

      const liveGitSession = join(nonGitSessions, 'live-git.jsonl')
      const liveGitBefore = `${[
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'live-git-id',
          timestamp: '2026-01-01T00:00:00Z',
          cwd: current.path,
        }),
        JSON.stringify({
          type: 'custom',
          id: 'lg1',
          parentId: null,
          timestamp: '2026-01-01T00:00:01Z',
          customType: 'dev/profile',
          data: { profile: 'general', source: 'configured default' },
        }),
      ].join('\n')}\n`
      writeFileSync(liveGitSession, liveGitBefore, { mode: 0o600 })

      const deletedGitSession = join(nonGitSessions, 'deleted-git.jsonl')
      const deletedGitBefore = `${[
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'deleted-git-id',
          timestamp: '2026-01-01T00:00:00Z',
          cwd: join(fixture, 'removed-checkout'),
        }),
        JSON.stringify({
          type: 'custom',
          id: 'dg1',
          parentId: null,
          timestamp: '2026-01-01T00:00:01Z',
          customType: 'dev/profile',
          data: { profile: 'general', source: 'configured default' },
        }),
      ].join('\n')}\n`
      writeFileSync(deletedGitSession, deletedGitBefore, { mode: 0o600 })

      const unboundHost = makeUnboundHost({
        authorityRoot: nonGitAuthority,
        dataHome: nonGitData,
        canResumeSession: target =>
          checkNonGitResumeTarget(target, gitRoot).pipe(Effect.provide(NodeFileSystem.layer)),
      })
      const noopLease = {
        prepare: Effect.void,
        creating: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        navigate: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
        protect: () => Effect.void,
        release: Effect.void,
      }
      const guard = createSessionGuard(noopLease)
      const sessionManager = pi.SessionManager.create(nonGitArea, nonGitSessions)
      const nonGitOffline = await makeOfflineModel({
        pi,
        importFromPi,
        fixture,
        id: 'non-git-contract',
        stream: replay(() => [{ type: 'text', text: 'non-git reply' }]),
      })
      const factory = await Effect.runPromise(
        makeRuntimeFactory({
          api: pi,
          packageRoot: packageInfo.root,
          packageVersion: packageInfo.version,
          dataHome: nonGitData,
          profile: {
            name: 'general',
            skillPaths: [],
            soulPath: join(fixture, 'SOUL.md'),
            guidance: '',
          },
          guard,
          unboundHost,
          authorityRoot: nonGitAuthority,
          webReader: {
            read: () => Effect.die('unused'),
            endSession: () => Effect.void,
          },
          terminalModule: makeTerminalModuleSource(),
          programStatus: makeLeadProgramStatus(),
          modelRuntime: Effect.succeed(nonGitOffline.modelRuntime),
          model: nonGitOffline.model,
        }).pipe(Effect.provide(NodeFileSystem.layer))
      )
      const nonGitRuntime = await pi.createAgentSessionRuntime(factory, {
        cwd: nonGitArea,
        agentDir: join(fixture, 'non-git-agent'),
        sessionManager,
      })
      try {
        guard.bind(nonGitRuntime)
        const toolNames = nonGitRuntime.session.getAllTools().map(tool => tool.name)
        assert.ok(
          !toolNames.includes('workspace'),
          `unexpected workspace tool: ${toolNames.join(',')}`
        )
        assert.ok(toolNames.includes('work'))
        assert.ok(toolNames.includes('read_url'))

        const activeIdBeforeSwitch = nonGitRuntime.session.sessionManager.getSessionId()
        const switchLive = await nonGitRuntime.switchSession(liveGitSession)
        assert.equal(switchLive.cancelled, true)
        assert.equal(nonGitRuntime.session.sessionManager.getSessionId(), activeIdBeforeSwitch)

        const switchDeleted = await nonGitRuntime.switchSession(deletedGitSession)
        assert.equal(switchDeleted.cancelled, true)
        assert.equal(nonGitRuntime.session.sessionManager.getSessionId(), activeIdBeforeSwitch)
        assert.equal(
          readFileSync(deletedGitSession, 'utf8'),
          deletedGitBefore,
          'deleted-checkout Git session file was not mutated'
        )

        const renewed = await nonGitRuntime.newSession()
        assert.equal(renewed.cancelled, false)
        assert.notEqual(nonGitRuntime.session.sessionManager.getSessionId(), activeIdBeforeSwitch)

        await nonGitRuntime.session.prompt('hello outside git')
        const userEntry = nonGitRuntime.session.sessionManager
          .getEntries()
          .find(entry => entry.type === 'message' && entry.message.role === 'user')
        assert.ok(userEntry !== undefined)
        const forked = await nonGitRuntime.fork(userEntry.id)
        assert.equal(forked.cancelled, false)
        assert.ok(
          !nonGitRuntime.session
            .getAllTools()
            .map(tool => tool.name)
            .includes('workspace')
        )
      } finally {
        await nonGitRuntime.dispose()
        await Effect.runPromise(unboundHost.close)
      }

      const crlfNonGit = join(nonGitSessions, 'crlf-non-git.jsonl')
      writeFileSync(
        crlfNonGit,
        `${[
          JSON.stringify({
            type: 'session',
            version: 3,
            id: 'crlf',
            timestamp: '2026-01-01T00:00:00Z',
            cwd: nonGitArea,
            padding: 'p'.repeat(5000),
          }),
          JSON.stringify({
            type: 'message',
            message: { role: 'user', content: 'mentions customType in noise' },
          }),
          JSON.stringify({
            type: 'custom',
            customType: 'dev/profile',
            data: { profile: 'general' },
          }),
          JSON.stringify({ type: 'custom', customType: 'dev/mode', data: { mode: 'non-git' } }),
        ].join('\r\n')}\r\n`
      )
      assert.equal(
        await Effect.runPromise(
          checkNonGitResumeTarget(crlfNonGit, gitRoot).pipe(Effect.provide(NodeFileSystem.layer))
        ),
        undefined
      )

      const revokedMode = join(nonGitSessions, 'revoked-mode.jsonl')
      writeFileSync(
        revokedMode,
        `${[
          JSON.stringify({
            type: 'session',
            version: 3,
            id: 'revoked',
            timestamp: '2026-01-01T00:00:00Z',
            cwd: nonGitArea,
          }),
          JSON.stringify({
            type: 'custom',
            customType: 'dev/profile',
            data: { profile: 'general' },
          }),
          JSON.stringify({ type: 'custom', customType: 'dev/mode', data: { mode: 'non-git' } }),
          JSON.stringify({ type: 'custom', customType: 'dev/mode', data: { mode: 'git' } }),
        ].join('\n')}\n`
      )
      assert.ok(
        (
          await Effect.runPromise(
            checkNonGitResumeTarget(revokedMode, gitRoot).pipe(Effect.provide(NodeFileSystem.layer))
          )
        )?.includes('Git-repository conversation')
      )

      const legacyValid = join(nonGitSessions, 'legacy-valid.jsonl')
      writeFileSync(
        legacyValid,
        `${JSON.stringify({ type: 'session', version: 3, id: 'leg', cwd: nonGitArea })}\n`
      )
      assert.equal(
        await Effect.runPromise(
          checkNonGitResumeTarget(legacyValid, gitRoot).pipe(Effect.provide(NodeFileSystem.layer))
        ),
        undefined
      )

      const legacyMissing = join(nonGitSessions, 'legacy-missing.jsonl')
      writeFileSync(
        legacyMissing,
        `${JSON.stringify({ type: 'session', version: 3, id: 'leg-miss', cwd: join(fixture, 'gone-dir') })}\n`
      )
      assert.ok(
        (
          await Effect.runPromise(
            checkNonGitResumeTarget(legacyMissing, gitRoot).pipe(
              Effect.provide(NodeFileSystem.layer)
            )
          )
        )?.includes('Git-repository conversation')
      )

      assert.ok(
        (
          await Effect.runPromise(
            checkNonGitResumeTarget(join(nonGitSessions, 'does-not-exist.jsonl'), gitRoot).pipe(
              Effect.provide(NodeFileSystem.layer)
            )
          )
        )?.includes('Cannot inspect')
      )

      const corruptHeader = join(nonGitSessions, 'corrupt-header.jsonl')
      writeFileSync(corruptHeader, '{ not valid json\n')
      assert.ok(
        (
          await Effect.runPromise(
            checkNonGitResumeTarget(corruptHeader, gitRoot).pipe(
              Effect.provide(NodeFileSystem.layer)
            )
          )
        )?.includes('Cannot inspect')
      )

      const emptySession = join(nonGitSessions, 'empty.jsonl')
      writeFileSync(emptySession, '')
      assert.ok(
        (
          await Effect.runPromise(
            checkNonGitResumeTarget(emptySession, gitRoot).pipe(
              Effect.provide(NodeFileSystem.layer)
            )
          )
        )?.includes('Cannot inspect')
      )

      const shortReadPayload = Buffer.from(
        `${[
          JSON.stringify({
            type: 'session',
            version: 3,
            id: 'short-read',
            timestamp: '2026-01-01T00:00:00Z',
            cwd: nonGitArea,
          }),
          JSON.stringify({
            type: 'custom',
            customType: 'dev/profile',
            data: { profile: 'general' },
          }),
          JSON.stringify({ type: 'custom', customType: 'dev/mode', data: { mode: 'non-git' } }),
          JSON.stringify({ type: 'custom', customType: 'dev/mode', data: { mode: 'git' } }),
        ].join('\n')}\n`,
        'utf8'
      )
      const shortReadFs = FileSystem.makeNoop({
        open: () => {
          let offset = 0
          return Effect.succeed({
            readAlloc: (size: Parameters<FileSystem.File['readAlloc']>[0]) =>
              Effect.sync(() => {
                if (offset >= shortReadPayload.byteLength) return Option.none()
                const step = Math.min(17, Number(size), shortReadPayload.byteLength - offset)
                const slice = shortReadPayload.subarray(offset, offset + step)
                offset += step
                return Option.some(slice)
              }),
          } as unknown as FileSystem.File)
        },
      })
      assert.ok(
        (
          await Effect.runPromise(
            checkNonGitResumeTarget('/virtual/short-read.jsonl', gitRoot).pipe(
              Effect.provideService(FileSystem.FileSystem, shortReadFs)
            )
          )
        )?.includes('Git-repository conversation')
      )
    }
  )
} finally {
  await opened?.close()
  rmSync(fixture, { recursive: true, force: true })
}

console.log(
  JSON.stringify(
    {
      result: 'passed',
      checks: passed,
      limitation:
        'Command answers and receipt delivery through a headless Pi session with a stub lifecycle; the stub attachment delivers the receipt as the worker does during an allocating admission. The sweep check exercises real allocations.',
    },
    null,
    2
  )
)
