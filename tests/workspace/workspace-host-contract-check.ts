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
import * as Queue from 'effect/Queue'
import * as Stream from 'effect/Stream'
import { keptConversationGuidance } from '../../src/workspace/host.ts'
import { makeUnboundHost } from '../../src/workspace/unbound-host.ts'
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
    'unbound host permits non-Git writes and edits, refuses Git repository writes, and preserves symlink/hardlink/private-storage/recheck guards',
    async () => {
      const unboundRoot = join(fixture, 'unbound-area')
      const authorityRoot = join(fixture, 'unbound-authority')
      const notesDir = join(unboundRoot, 'notes')
      const repoDir = join(unboundRoot, 'project')
      mkdirSync(notesDir, { recursive: true })
      mkdirSync(join(repoDir, '.git'), { recursive: true })
      mkdirSync(join(authorityRoot, 'worktrees', 'r', 'w'), { recursive: true })
      const repoExisting = join(repoDir, 'existing.ts')
      writeFileSync(repoExisting, 'before\n')

      const unboundHost = makeUnboundHost({ authorityRoot })
      type ToolCallHandler = (
        event: { readonly toolName: string; readonly toolCallId: string; readonly input: unknown },
        context: { readonly cwd: string }
      ) => Promise<ToolCallEventResult | undefined> | ToolCallEventResult | undefined
      type ToolEndHandler = (event: { readonly toolCallId: string }) => Promise<void> | void
      let onToolCall: ToolCallHandler | undefined
      let onToolEnd: ToolEndHandler | undefined
      unboundHost.extensionFactory({
        on(event: string, handler: unknown) {
          if (event === 'tool_call') onToolCall = handler as ToolCallHandler
          if (event === 'tool_execution_end') onToolEnd = handler as ToolEndHandler
        },
      } as unknown as ExtensionAPI)
      assert.ok(onToolCall !== undefined && onToolEnd !== undefined)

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
      const hardRefused = await onToolCall(
        { toolName: 'write', toolCallId: 'u-hard', input: { path: hardPath } },
        { cwd: unboundRoot }
      )
      assert.equal(hardRefused?.block, true)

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

      await Effect.runPromise(unboundHost.close)
      const afterClose = await onToolCall(
        { toolName: 'write', toolCallId: 'u-closed', input: { path: join(notesDir, 'after.txt') } },
        { cwd: unboundRoot }
      )
      assert.equal(afterClose?.block, true)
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
