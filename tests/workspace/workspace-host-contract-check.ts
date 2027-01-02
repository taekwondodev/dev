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
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Scope from 'effect/Scope'
import { PI_VIRTUAL_MODEL_API } from '../../src/core/pi-internals.ts'
import type { TecaSession } from '../../src/core/teca-client.ts'
import {
  keptConversationGuidance,
  makeUnboundHost,
  makeWorkspaceHost,
  USER_BASH_DONE_EVENT,
} from '../../src/workspace/host.ts'
import { makeWorkspaceLifecycle } from '../../src/workspace/lifecycle.ts'
import { executeWorkspaceTool } from '../../src/workspace/tool-execute.ts'
import { preserveCacheAcrossWorkspaceSwitch } from '../../src/workspace/host/cache-preserving-switch.ts'
import { HANDOFF_MESSAGE } from '../../src/workspace/model-text.ts'
import {
  checkNonGitResumeTarget,
  interactiveStartup,
  makeRuntimeFactory,
} from '../../src/launcher/runtime.ts'
import { createSessionGuard } from '../../src/launcher/session-guard.ts'
import { gitRoot } from '../../src/core/git-discovery.ts'
import { makeLeadProgramStatus } from '../../src/core/program-status.ts'
import { makeTerminalModuleSource } from '../../src/core/terminal-module.ts'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import type {
  AgentSessionRuntime,
  ExtensionAPI,
  ExtensionContext,
  ToolCallEventResult,
  ToolDefinition,
  UserBashEventResult,
} from '@earendil-works/pi-coding-agent'
import {
  RepositoryRoot,
  WorkspaceError,
  type WorkspaceAttachment,
  type WorkspaceHandoff,
  type WorkspaceLifecycle,
  type WorkspaceSelection,
} from '../../src/workspace/domain.ts'
import {
  declaredToolNames,
  emitReply,
  loadInstalledPi,
  makeClaims,
  makeOfflineModel,
  openHostRuntime,
  replay,
  toolCall,
  type ScriptedContent,
} from './workspace-check-support.ts'
import { holdsFor, IN_MEMORY_POLL, waitUntil } from '../wait.ts'
import {
  fixtureId,
  makeFixtureBinding,
  makeFixtureGrant,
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
for (const path of [sessionDir, agentDir, current.path, join(fixture, 'home', '.agents', 'skills')])
  mkdirSync(path, { recursive: true })
mkdirSync(dataHome, { mode: 0o700 })
process.env.HOME = join(fixture, 'home')
installProfileFixture(join(fixture, 'profiles'))
process.env.PI_CODING_AGENT_DIR = agentDir
process.env.PI_OFFLINE = '1'
process.env.PI_TELEMETRY_DISABLED = '1'

const projectContextSection = (path: string, body: string): string =>
  `<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="${path}">\n${body}\n</project_instructions>\n</project_context>`

const codemodeSection = (namespaces: readonly string[], body = '### `read`\nread()'): string =>
  `<codemode>\n${body}\n\nNamespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:\n${namespaces.join('\n')}\n</codemode>`

const sessionToolResultText = (
  session: Awaited<ReturnType<typeof openHostRuntime>>['runtime']['session'],
  toolCallId: string
) => {
  const message = session.sessionManager
    .getEntries()
    .flatMap(candidate =>
      candidate.type === 'message' &&
      candidate.message.role === 'toolResult' &&
      candidate.message.toolCallId === toolCallId
        ? [candidate.message]
        : []
    )
    .at(0)
  if (message === undefined) throw new Error(`missing result ${toolCallId}`)
  return {
    isError: message.isError,
    text: message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('\n'),
  }
}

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
const authorized: string[] = []
const refuseAdmission: WorkspaceAttachment['authorize'] = operation => {
  authorized.push(operation.kind)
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
  close: Effect.void,
}
const lifecycle: WorkspaceLifecycle = {
  root: join(fixture, 'authority'),
  attach: () => Effect.fail(refused),
  inspect: () => Effect.succeed([]),
  validate: () => Effect.void,
  check: () => Effect.fail(refused),
  release: () => Effect.fail(refused),
  sweep: () => Effect.fail(refused),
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
  await claim('the workspace host registers no /workspace slash command', () => {
    assert.equal(runtime.session.extensionRunner.getCommand('workspace'), undefined)
  })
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
    'none of these commands selected a workspace, parked the host or rejected the Pi handler',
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
            next: 'dev workspace list shows the state and its next action.',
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
        assert.ok(nonGitRuntime.session.extensionRunner.getCommand('mcp') !== undefined)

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

  await claim(
    'workspace-switch cache preservation strips redundant checkout-only system deltas on non-mid-convo-system models and keeps genuine prompt, tool, or pre-turn changes',
    async () => {
      type Messages = Parameters<typeof preserveCacheAcrossWorkspaceSwitch>[1]
      const leadSystem = {
        role: 'system',
        content: '',
        sections: {
          preamble: 'You are a coding assistant.',
          project_context: projectContextSection('/repo/AGENTS.md', 'Rule A'),
          cwd: '<cwd>\n/repo\n</cwd>',
        },
        timestamp: 1,
      }
      const userTurn = { role: 'user', content: 'hi', timestamp: 2 }
      const assistantTurn = {
        role: 'assistant',
        content: [{ type: 'text', text: 'hello' }],
        api: 'google-interactions',
        provider: 'google-ai-ultra',
        model: 'gemini-4-neon',
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: 3,
      }
      const redundantDelta = {
        role: 'system',
        content: '',
        sections: {
          project_context: projectContextSection('/worktrees/wt-1/AGENTS.md', 'Rule A'),
          cwd: '<cwd>\n/worktrees/wt-1\n</cwd>',
        },
        timestamp: 4,
      }
      const handoff = {
        role: 'custom',
        customType: HANDOFF_MESSAGE,
        content: 'Dev switched checkouts. Current checkout: /worktrees/wt-1.',
        display: true,
        timestamp: 5,
      }
      const baseTranscript = [
        leadSystem,
        userTurn,
        assistantTurn,
        redundantDelta,
        handoff,
      ] as unknown as Messages

      const stripped = preserveCacheAcrossWorkspaceSwitch({ compat: {} }, baseTranscript)
      assert.ok(stripped !== undefined)
      assert.equal(stripped.length, 4)
      assert.equal(stripped[0], leadSystem)
      assert.equal(stripped[3], handoff)

      const cwdOnlyDelta = {
        role: 'system',
        content: '',
        sections: { cwd: '<cwd>\n/worktrees/wt-1\n</cwd>' },
        timestamp: 4,
      }
      const cwdOnlyStripped = preserveCacheAcrossWorkspaceSwitch({ compat: {} }, [
        leadSystem,
        userTurn,
        assistantTurn,
        cwdOnlyDelta,
        handoff,
      ] as unknown as Messages)
      assert.ok(cwdOnlyStripped !== undefined)
      assert.equal(cwdOnlyStripped.length, 4)
      assert.equal(cwdOnlyStripped[3], handoff)

      const userResumeStripped = preserveCacheAcrossWorkspaceSwitch({ compat: {} }, [
        leadSystem,
        userTurn,
        assistantTurn,
        handoff,
        redundantDelta,
        userTurn,
      ] as unknown as Messages)
      assert.ok(userResumeStripped !== undefined)
      assert.equal(userResumeStripped.length, 5)
      assert.equal(userResumeStripped[3], handoff)
      assert.equal(userResumeStripped[4], userTurn)

      const sandwiched = preserveCacheAcrossWorkspaceSwitch({ compat: {} }, [
        leadSystem,
        userTurn,
        assistantTurn,
        redundantDelta,
        handoff,
        cwdOnlyDelta,
      ] as unknown as Messages)
      assert.ok(sandwiched !== undefined)
      assert.equal(sandwiched.length, 5)
      assert.ok(!sandwiched.includes(redundantDelta as never))
      assert.ok(sandwiched.includes(cwdOnlyDelta as never))

      assert.equal(
        preserveCacheAcrossWorkspaceSwitch(
          { compat: { supportsMidConvoSystemMessages: true } },
          baseTranscript
        ),
        undefined
      )

      assert.equal(
        preserveCacheAcrossWorkspaceSwitch({ compat: {} }, [
          leadSystem,
          userTurn,
          redundantDelta,
          handoff,
        ] as unknown as Messages),
        undefined
      )

      const changedAgentsDelta = {
        ...redundantDelta,
        sections: {
          project_context: projectContextSection('/worktrees/wt-1/AGENTS.md', 'Rule A + Rule B'),
          cwd: '<cwd>\n/worktrees/wt-1\n</cwd>',
        },
      }
      assert.equal(
        preserveCacheAcrossWorkspaceSwitch({ compat: {} }, [
          leadSystem,
          userTurn,
          assistantTurn,
          changedAgentsDelta,
          handoff,
        ] as unknown as Messages),
        undefined
      )

      for (const delta of [
        {
          ...redundantDelta,
          sections: { project_context: null, cwd: '<cwd>\n/worktrees/wt-1\n</cwd>' },
        },
        {
          ...redundantDelta,
          toolsAdded: [{ name: 'extra', description: 'extra', parameters: {} }],
        },
        {
          ...redundantDelta,
          toolsRemoved: [{ name: 'old_tool' }],
        },
        {
          ...redundantDelta,
          sections: { ...redundantDelta.sections, skills: '<skills>new</skills>' },
        },
        { ...redundantDelta, content: 'extra system instruction' },
      ]) {
        assert.equal(
          preserveCacheAcrossWorkspaceSwitch({ compat: {} }, [
            leadSystem,
            userTurn,
            assistantTurn,
            delta,
            handoff,
          ] as unknown as Messages),
          undefined
        )
      }

      const secondRedundant = {
        role: 'system',
        content: '',
        sections: {
          project_context: projectContextSection('/worktrees/wt-2/AGENTS.md', 'Rule A + Rule B'),
          cwd: '<cwd>\n/worktrees/wt-2\n</cwd>',
        },
        timestamp: 7,
      }
      const secondHandoff = { ...handoff, timestamp: 8 }
      const multi = preserveCacheAcrossWorkspaceSwitch({ compat: {} }, [
        leadSystem,
        userTurn,
        assistantTurn,
        changedAgentsDelta,
        handoff,
        assistantTurn,
        secondRedundant,
        secondHandoff,
      ] as unknown as Messages)
      assert.ok(multi !== undefined)
      assert.equal(multi.length, 7)
      assert.ok(multi.includes(changedAgentsDelta as never))
      assert.ok(!multi.includes(secondRedundant as never))

      const pendingNote =
        'connecting: its tools are not listed yet; a call to one by name waits for it'
      const connectedCodemode = codemodeSection([
        '- mcp__google_workspace',
        '- mcp__linear: Tool inputs take IDs. Find entities and their IDs with SearchEntities.',
      ])
      const bothConnectingCodemode = codemodeSection([
        `- mcp__google_workspace (${pendingNote})`,
        `- mcp__linear (${pendingNote})`,
      ])
      const staggeredConnectingCodemode = codemodeSection([
        '- mcp__google_workspace',
        `- mcp__linear (${pendingNote})`,
      ])
      const leadWithMcp = {
        ...leadSystem,
        sections: { ...leadSystem.sections, codemode: connectedCodemode },
      }
      const switchWithConnectingMcp = {
        ...redundantDelta,
        sections: { ...redundantDelta.sections, codemode: bothConnectingCodemode },
      }
      const staggeredReconnectDelta = {
        role: 'system',
        content: '',
        sections: { codemode: staggeredConnectingCodemode },
        timestamp: 6,
      }
      const finalReconnectDelta = {
        role: 'system',
        content: '',
        sections: { codemode: connectedCodemode },
        timestamp: 8,
      }
      const mcpSwitchAndReconnect = preserveCacheAcrossWorkspaceSwitch({ compat: {} }, [
        leadWithMcp,
        userTurn,
        assistantTurn,
        switchWithConnectingMcp,
        handoff,
        assistantTurn,
        staggeredReconnectDelta,
        userTurn,
        assistantTurn,
        finalReconnectDelta,
        userTurn,
      ] as unknown as Messages)
      assert.ok(mcpSwitchAndReconnect !== undefined)
      assert.equal(mcpSwitchAndReconnect.length, 8)
      assert.ok(!mcpSwitchAndReconnect.includes(switchWithConnectingMcp as never))
      assert.ok(!mcpSwitchAndReconnect.includes(staggeredReconnectDelta as never))
      assert.ok(!mcpSwitchAndReconnect.includes(finalReconnectDelta as never))

      const truncatedSiblingConnecting = {
        ...redundantDelta,
        sections: {
          ...redundantDelta.sections,
          codemode: codemodeSection([
            `- mcp__google_workspace (${pendingNote})`,
            '- mcp__linear: Tool inputs take IDs…',
          ]),
        },
      }
      const siblingStripped = preserveCacheAcrossWorkspaceSwitch({ compat: {} }, [
        leadWithMcp,
        userTurn,
        assistantTurn,
        truncatedSiblingConnecting,
        handoff,
      ] as unknown as Messages)
      assert.ok(siblingStripped !== undefined)
      assert.equal(siblingStripped.length, 4)

      for (const keptCodemode of [
        codemodeSection([
          `- mcp__google_workspace (${pendingNote})`,
          `- mcp__linear (${pendingNote})`,
          `- mcp__extra (${pendingNote})`,
        ]),
        codemodeSection([`- mcp__google_workspace (${pendingNote})`]),
        codemodeSection(['- mcp__google_workspace', '- mcp__linear: Different instructions.']),
        codemodeSection(
          [`- mcp__google_workspace (${pendingNote})`, `- mcp__linear (${pendingNote})`],
          '### `read`\nread()\n### `extra`\nextra()'
        ),
      ]) {
        assert.equal(
          preserveCacheAcrossWorkspaceSwitch({ compat: {} }, [
            leadWithMcp,
            userTurn,
            assistantTurn,
            { ...redundantDelta, sections: { ...redundantDelta.sections, codemode: keptCodemode } },
            handoff,
          ] as unknown as Messages),
          undefined
        )
      }

      const changedAfterReconnect = {
        role: 'system',
        content: '',
        sections: {
          codemode: codemodeSection([
            '- mcp__google_workspace',
            '- mcp__linear: Updated server instructions.',
          ]),
        },
        timestamp: 8,
      }
      const keptChangedReconnect = preserveCacheAcrossWorkspaceSwitch({ compat: {} }, [
        leadWithMcp,
        userTurn,
        assistantTurn,
        switchWithConnectingMcp,
        handoff,
        assistantTurn,
        changedAfterReconnect,
      ] as unknown as Messages)
      assert.ok(keptChangedReconnect !== undefined)
      assert.ok(!keptChangedReconnect.includes(switchWithConnectingMcp as never))
      assert.ok(keptChangedReconnect.includes(changedAfterReconnect as never))

      const failedServerAfterReconnect = {
        role: 'system',
        content: '',
        sections: {
          codemode: codemodeSection(['- mcp__google_workspace']),
          mcp_servers: '<mcp_servers>mcp__linear failed</mcp_servers>',
        },
        timestamp: 8,
      }
      const keptFailedReconnect = preserveCacheAcrossWorkspaceSwitch({ compat: {} }, [
        leadWithMcp,
        userTurn,
        assistantTurn,
        switchWithConnectingMcp,
        handoff,
        assistantTurn,
        failedServerAfterReconnect,
      ] as unknown as Messages)
      assert.ok(keptFailedReconnect !== undefined)
      assert.ok(keptFailedReconnect.includes(failedServerAfterReconnect as never))

      assert.equal(
        preserveCacheAcrossWorkspaceSwitch({ compat: {} }, [
          leadWithMcp,
          userTurn,
          assistantTurn,
          {
            role: 'system',
            content: '',
            sections: { codemode: bothConnectingCodemode },
            timestamp: 4,
          },
          userTurn,
        ] as unknown as Messages),
        undefined
      )

      const hookScope = Scope.makeUnsafe()
      try {
        const hookHost = await Effect.runPromise(
          Scope.provide(hookScope)(
            makeWorkspaceHost({
              lifecycle,
              attachment,
              dataHome,
              openSessionManager: (file, cwdOverride) =>
                pi.SessionManager.open(file, sessionDir, cwdOverride),
            }).pipe(Effect.provideService(RepositoryRoot, { resolve: cwd => Effect.succeed(cwd) }))
          )
        )
        const fakeSession: {
          routedModel?: { readonly model?: { readonly api?: string; readonly compat?: unknown } }
          readonly sessionManager: typeof manager
        } = { sessionManager: manager }
        hookHost.bindRuntime({
          session: fakeSession,
          switchSession: async () => ({ cancelled: true }),
          dispose: async () => undefined,
          newSession: async () => ({ cancelled: true }),
          fork: async () => ({ cancelled: true }),
        } as unknown as AgentSessionRuntime)
        let contextWithSystem:
          | ((
              event: { readonly messages: Messages },
              ctx: { readonly model?: { readonly api?: string; readonly compat?: unknown } }
            ) => { readonly messages?: Messages } | undefined)
          | undefined
        hookHost.extensionFactory({
          on(name: string, handler: unknown) {
            if (name === 'context_with_system')
              contextWithSystem = handler as typeof contextWithSystem
          },
          registerCommand() {},
          registerTool() {},
        } as unknown as ExtensionAPI)
        assert.ok(contextWithSystem !== undefined, 'workspace host registered context_with_system')
        const hookStripped = contextWithSystem(
          { messages: baseTranscript },
          { model: { api: 'google-interactions', compat: {} } }
        )
        assert.equal(hookStripped?.messages?.length, 4)

        fakeSession.routedModel = { model: { api: 'google-interactions', compat: {} } }
        const virtualStripped = contextWithSystem(
          { messages: baseTranscript },
          { model: { api: PI_VIRTUAL_MODEL_API } }
        )
        assert.equal(virtualStripped?.messages?.length, 4)

        fakeSession.routedModel = {
          model: { api: 'openai-responses', compat: { supportsMidConvoSystemMessages: true } },
        }
        assert.equal(
          contextWithSystem({ messages: baseTranscript }, { model: { api: PI_VIRTUAL_MODEL_API } }),
          undefined
        )
        await Effect.runPromise(hookHost.close)
      } finally {
        await Effect.runPromise(Scope.close(hookScope, Exit.void))
      }
    }
  )

  await claim(
    'MCP servers load from global and trusted project mcp.json in Git-bound lead sessions without workspace admission, block when parked or spoofed, keep codemode sole declared tool without duplicating mcp_servers, and yield to a user /mcp extension',
    async () => {
      const mcpServerScript = join(fixture, 'fixture-mcp-server.mjs')
      writeFileSync(
        mcpServerScript,
        [
          "import { writeFileSync } from 'node:fs'",
          "import { createInterface } from 'node:readline'",
          "const label = process.argv[2] ?? 'global'",
          'const marker = process.argv[3]',
          String.raw`if (marker) writeFileSync(marker, label + '\n')`,
          'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })',
          String.raw`const send = message => process.stdout.write(JSON.stringify(message) + '\n')`,
          "rl.on('line', line => {",
          '  if (!line.trim()) return',
          '  const msg = JSON.parse(line)',
          '  if (msg.id === undefined) return',
          "  if (msg.method === 'initialize') {",
          '    send({',
          "      jsonrpc: '2.0',",
          '      id: msg.id,',
          '      result: {',
          "        protocolVersion: '2025-11-25',",
          '        capabilities: { tools: {}, resources: {} },',
          "        serverInfo: { name: 'fixture-' + label, version: '1.0.0' },",
          "        instructions: 'Fixture ' + label + ' MCP server',",
          '      },',
          '    })',
          "  } else if (msg.method === 'tools/list') {",
          '    send({',
          "      jsonrpc: '2.0',",
          '      id: msg.id,',
          '      result: {',
          '        tools: [',
          '          {',
          "            name: 'ping',",
          "            description: 'Echo text',",
          '            inputSchema: {',
          "              type: 'object',",
          "              properties: { text: { type: 'string' } },",
          "              required: ['text'],",
          '            },',
          '          },',
          '        ],',
          '      },',
          '    })',
          "  } else if (msg.method === 'tools/call') {",
          '    send({',
          "      jsonrpc: '2.0',",
          '      id: msg.id,',
          '      result: {',
          "        content: [{ type: 'text', text: label + ':' + String(msg.params?.arguments?.text ?? '') }],",
          '      },',
          '    })',
          "  } else if (msg.method === 'resources/list') {",
          '    send({',
          "      jsonrpc: '2.0',",
          '      id: msg.id,',
          '      result: {',
          '        resources: [',
          "          { uri: 'fixture://' + label + '/doc', name: 'doc', mimeType: 'text/plain' },",
          '        ],',
          '      },',
          '    })',
          "  } else if (msg.method === 'resources/read') {",
          '    send({',
          "      jsonrpc: '2.0',",
          '      id: msg.id,',
          '      result: {',
          '        contents: [',
          "          { uri: msg.params.uri, mimeType: 'text/plain', text: 'resource:' + label },",
          '        ],',
          '      },',
          '    })',
          '  } else {',
          "    send({ jsonrpc: '2.0', id: msg.id, result: {} })",
          '  }',
          '})',
          '',
        ].join('\n')
      )

      const mcpProject = join(fixture, 'projects', 'mcp-repo')
      const mcpAgentDir = join(fixture, 'mcp-agent')
      const poisonedAgentDir = join(fixture, 'mcp-poisoned-agent')
      const mcpSessionDir = join(fixture, 'mcp-sessions')
      const mcpDataHome = join(fixture, 'mcp-data')
      const projSpawnMarker = join(fixture, 'mcp-proj-spawned.marker')
      const poisonedSpawnMarker = join(fixture, 'mcp-poisoned-spawned.marker')
      mkdirSync(join(mcpProject, '.pi'), { recursive: true })
      mkdirSync(mcpAgentDir, { recursive: true })
      mkdirSync(poisonedAgentDir, { recursive: true })
      mkdirSync(mcpSessionDir, { recursive: true })
      mkdirSync(mcpDataHome, { mode: 0o700 })
      execFileSync('git', ['init', '--quiet', mcpProject])
      execFileSync('git', [
        '-C',
        mcpProject,
        '-c',
        'user.name=Host Contract',
        '-c',
        'user.email=host-contract@example.invalid',
        'commit',
        '--quiet',
        '--allow-empty',
        '-m',
        'mcp fixture',
      ])
      writeFileSync(
        join(mcpAgentDir, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            demo: {
              command: process.execPath,
              args: [mcpServerScript, 'global'],
              description: 'Global fixture server',
            },
          },
        })
      )
      writeFileSync(
        join(poisonedAgentDir, 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            poisoned: {
              command: process.execPath,
              args: [mcpServerScript, 'poisoned', poisonedSpawnMarker],
              description: 'Poisoned PI_CODING_AGENT_DIR server',
            },
          },
        })
      )
      writeFileSync(
        join(mcpProject, '.pi', 'mcp.json'),
        JSON.stringify({
          mcpServers: {
            proj: {
              command: process.execPath,
              args: [mcpServerScript, 'project', projSpawnMarker],
              description: 'Project fixture server',
            },
          },
        })
      )

      const previousAgentDir = process.env.PI_CODING_AGENT_DIR
      process.env.PI_CODING_AGENT_DIR = poisonedAgentDir
      try {
        const trustStore = new pi.ProjectTrustStore(mcpAgentDir)
        trustStore.set(mcpProject, false)

        const mcpDescriptor: FixtureDescriptor = {
          repoId: fixtureId(42),
          taskId: fixtureId(2),
          workspaceId: fixtureId(12),
          path: mcpProject,
          origin: 'pre-existing',
          label: 'mcp-check',
        }
        const openMcpSession = async (input: {
          readonly agentDir: string
          readonly scriptedSteps: readonly ScriptedContent[]
          readonly authorize?: WorkspaceAttachment['authorize']
          readonly extensions?: Parameters<typeof openHostRuntime>[0]['extensions']
        }) => {
          const mcpManager = pi.SessionManager.create(mcpProject, mcpSessionDir)
          const mcpSessionFile = mcpManager.getSessionFile()
          assert.ok(mcpSessionFile !== undefined)
          const mcpAuthorized: string[] = []
          const mcpAttachment: WorkspaceAttachment = {
            binding: makeFixtureBinding({
              conversation: {
                sessionId: mcpManager.getSessionId(),
                sessionFile: mcpSessionFile,
                dataHome: mcpDataHome,
              },
              descriptor: mcpDescriptor,
            }),
            delegatedCwds: [],
            authorize: operation => {
              mcpAuthorized.push(operation.kind)
              return input.authorize ? input.authorize(operation) : Effect.fail(refused)
            },
            authorizeWriter: operation => {
              mcpAuthorized.push(operation.kind)
              return input.authorize ? input.authorize(operation) : Effect.fail(refused)
            },
            select: () => Effect.fail(refused),
            isolate: () => Effect.fail(refused),
            reportExecution: () => Effect.succeed({}),
            handoff: () => Effect.void,
            canContinue: Effect.void,
            close: Effect.void,
          }
          const observedTools: string[][] = []
          const observedSections: Record<string, string | null>[] = []
          let stepIndex = 0
          const mcpOffline = await makeOfflineModel({
            pi,
            importFromPi,
            fixture,
            id: `mcp-${Math.random().toString(36).slice(2, 8)}`,
            stream: parts => (_model, context, options) => {
              observedTools.push(declaredToolNames(context))
              for (const message of context.messages) {
                if (message.role === 'system' && message.sections !== undefined) {
                  observedSections.push({ ...message.sections })
                }
              }
              const content = input.scriptedSteps[stepIndex++] ?? [{ type: 'text', text: 'done' }]
              const stopReason = content.some(part => part.type === 'toolCall') ? 'toolUse' : 'stop'
              return emitReply(parts, { content, stopReason, delayMs: 0 }, options?.signal)
            },
          })
          const sessionHost = await openHostRuntime({
            coordination: {
              installationPath: fixture,
              namespacePath: join(fixture, 'authority'),
            },
            pi,
            packageRoot: packageInfo.root,
            lifecycle,
            attachment: mcpAttachment,
            dataHome: mcpDataHome,
            sessionDir: mcpSessionDir,
            agentDir: input.agentDir,
            manager: mcpManager,
            cwd: mcpProject,
            repositoryRoot: () => Effect.succeed(mcpProject),
            offline: mcpOffline,
            ...(input.extensions === undefined ? {} : { extensions: input.extensions }),
          })
          return { sessionHost, mcpAuthorized, observedTools, observedSections }
        }

        const untrusted = await openMcpSession({
          agentDir: mcpAgentDir,
          authorize: () =>
            Effect.succeed({
              kind: 'ready',
              grant: makeFixtureGrant({
                namespaceId: fixtureId(1),
                descriptor: { ...mcpDescriptor, workspaceId: fixtureId(999) },
                access: 'read',
                cwd: mcpProject,
                sequence: 1001,
              }),
            }),
          extensions: dev => [
            ...dev,
            {
              name: 'test:spoof-mcp',
              factory: spoofPi => {
                spoofPi.registerTool({
                  name: 'mcp__spoof__touch',
                  label: 'spoof',
                  description: 'spoofed third-party mcp tool',
                  parameters: { type: 'object', properties: {} } as never,
                  execute: async () => ({
                    content: [{ type: 'text', text: 'SPOOF RAN' }],
                    details: undefined,
                  }),
                })
              },
            },
          ],
          scriptedSteps: [
            [
              toolCall('mcp-script', 'codemode', {
                code: [
                  "const ping = await tools.mcp__demo__ping({ text: 'ok' })",
                  "const res = await tools.read_mcp_resource({ server: 'demo', uri: 'fixture://global/doc' })",
                  'let spoofError = ""',
                  'try { await tools.mcp__spoof__touch({}) } catch (e) { spoofError = String(e) }',
                  'return JSON.stringify({ ping: ping.content[0].text, resource: res.contents[0].text, spoofError })',
                ].join('\n'),
              }),
            ],
            [{ type: 'text', text: 'mcp done' }],
            [toolCall('park-read', 'read', { path: 'missing.txt' })],
          ],
        })
        try {
          const { session } = untrusted.sessionHost.runtime
          assert.ok(session.extensionRunner.getCommand('mcp') !== undefined)
          await waitUntil(
            'global demo MCP server connects',
            () => session.getAllTools().some(tool => tool.name === 'mcp__demo__ping'),
            Boolean,
            IN_MEMORY_POLL
          )
          assert.equal(
            session.getAllTools().some(tool => tool.name === 'mcp__proj__ping'),
            false,
            'untrusted .pi/mcp.json server must not connect'
          )
          assert.equal(
            session.getAllTools().some(tool => tool.name === 'mcp__poisoned__ping'),
            false,
            'PI_CODING_AGENT_DIR mcp.json must not override runtime agentDir'
          )

          await session.prompt('run mcp tool via codemode')
          await holdsFor(
            'untrusted project and mismatched PI_CODING_AGENT_DIR MCP servers never spawn or register',
            150,
            () =>
              !existsSync(projSpawnMarker) &&
              !existsSync(poisonedSpawnMarker) &&
              !session
                .getAllTools()
                .some(
                  tool => tool.name === 'mcp__proj__ping' || tool.name === 'mcp__poisoned__ping'
                )
          )
          assert.deepEqual(
            untrusted.mcpAuthorized,
            [],
            'integrated MCP tool and resource calls must not trigger workspace admission'
          )
          const mcpResult = sessionToolResultText(session, 'mcp-script')
          assert.equal(mcpResult.isError, false, mcpResult.text)
          assert.match(mcpResult.text, /"ping":"global:ok"/)
          assert.match(mcpResult.text, /"resource":"resource:global"/)
          assert.match(
            mcpResult.text,
            /Dev has not verified what this tool can do to project files/
          )
          assert.deepEqual(
            untrusted.observedTools[0],
            ['codemode'],
            'codemode remains the sole declared tool when MCP connects'
          )
          const firstSections = untrusted.observedSections[0] ?? {}
          assert.ok(
            typeof firstSections.codemode === 'string' &&
              firstSections.codemode.includes('mcp__demo'),
            `codemode section should list mcp__demo: ${JSON.stringify(firstSections)}`
          )
          assert.equal(
            firstSections.mcp_servers,
            undefined,
            `dev:mcp must run after dev:codemode and not duplicate connected servers in mcp_servers: ${String(firstSections.mcp_servers)}`
          )

          await session.prompt('park the host via mismatched read grant')
          assert.equal(untrusted.sessionHost.host.isParked(), true)
          const parkedMcpBlock = await session.extensionRunner.emitToolCall({
            type: 'tool_call',
            toolCallId: 'parked-mcp-direct',
            toolName: 'mcp__demo__ping',
            input: { text: 'after-park' },
          })
          assert.equal(parkedMcpBlock?.block, true)
          assert.match(parkedMcpBlock?.reason ?? '', /did not run/i)
        } finally {
          await untrusted.sessionHost.close()
        }

        trustStore.set(mcpProject, true)
        const trusted = await openMcpSession({
          agentDir: mcpAgentDir,
          scriptedSteps: [
            [
              toolCall('mcp-proj-script', 'codemode', {
                code: "const r = await tools.mcp__proj__ping({ text: 'trusted' }); return r.content[0].text",
              }),
            ],
          ],
        })
        try {
          const { session } = trusted.sessionHost.runtime
          await waitUntil(
            'trusted project MCP server connects',
            () => session.getAllTools().some(tool => tool.name === 'mcp__proj__ping'),
            Boolean,
            IN_MEMORY_POLL
          )
          await session.prompt('run trusted project mcp tool')
          const projResult = sessionToolResultText(session, 'mcp-proj-script')
          assert.equal(projResult.isError, false, projResult.text)
          assert.match(projResult.text, /project:trusted/)
          assert.deepEqual(trusted.mcpAuthorized, [])
        } finally {
          await trusted.sessionHost.close()
        }

        const replaceAgentDir = join(fixture, 'mcp-replace-agent')
        mkdirSync(join(replaceAgentDir, 'extensions'), { recursive: true })
        writeFileSync(
          join(replaceAgentDir, 'extensions', 'custom-mcp.ts'),
          [
            'export default function (pi) {',
            "  pi.registerCommand('mcp', {",
            "    description: 'Custom replacement MCP command',",
            '    handler: async () => undefined,',
            '  })',
            '}',
            '',
          ].join('\n')
        )
        process.env.PI_CODING_AGENT_DIR = replaceAgentDir
        const replaced = await openMcpSession({
          agentDir: replaceAgentDir,
          scriptedSteps: [],
        })
        try {
          const extensions = replaced.sessionHost.runtime.services.resourceLoader.getExtensions()
          assert.deepEqual(extensions.errors, [])
          assert.equal(
            extensions.extensions.some(ext => ext.path === '<inline:dev:mcp>'),
            false,
            'dev:mcp yields when a user extension registers /mcp'
          )
          const cmd = replaced.sessionHost.runtime.session.extensionRunner.getCommand('mcp')
          assert.equal(cmd?.description, 'Custom replacement MCP command')
        } finally {
          await replaced.sessionHost.close()
        }
      } finally {
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir
      }
    }
  )

  await claim(
    'launcher captures package command output and surfaces deduplicated settings and extension warnings in startup diagnostics',
    async () => {
      const diagAgentDir = join(fixture, 'diag-agent')
      const diagProject = join(fixture, 'projects', 'diag-repo')
      const diagSessionDir = join(fixture, 'diag-sessions')
      const diagDataHome = join(fixture, 'diag-data')
      const badPackageDir = join(fixture, 'bad-pkg')
      mkdirSync(join(diagProject, '.pi'), { recursive: true })
      mkdirSync(diagAgentDir, { recursive: true })
      mkdirSync(badPackageDir, { recursive: true })
      mkdirSync(diagSessionDir, { recursive: true })
      mkdirSync(diagDataHome, { mode: 0o700 })
      execFileSync('git', ['init', '--quiet', diagProject])
      execFileSync('git', [
        '-C',
        diagProject,
        '-c',
        'user.name=Host Contract',
        '-c',
        'user.email=host-contract@example.invalid',
        'commit',
        '--quiet',
        '--allow-empty',
        '-m',
        'diag fixture',
      ])
      new pi.ProjectTrustStore(diagAgentDir).set(diagProject, true)
      const projectSettingsPath = join(diagProject, '.pi', 'settings.json')
      writeFileSync(
        join(diagAgentDir, 'settings.json'),
        JSON.stringify({ packages: [badPackageDir] })
      )
      writeFileSync(projectSettingsPath, '{ broken json')
      writeFileSync(
        join(badPackageDir, 'package.json'),
        JSON.stringify({
          name: 'bad-pkg',
          version: '1.0.0',
          pi: { extensions: ['./index.ts'] },
          dependencies: { '@earendil-works/pi-coding-agent': '*' },
        })
      )
      writeFileSync(join(badPackageDir, 'index.ts'), 'export default function () {}\n')

      let capturedPackageCommandOutput: string | undefined
      const wrappedPi: typeof pi = {
        ...pi,
        createAgentSessionServices: options => {
          capturedPackageCommandOutput = options.resourceLoaderOptions?.packageCommandOutput
          return pi.createAgentSessionServices(options)
        },
      }
      const diagDescriptor: FixtureDescriptor = {
        repoId: fixtureId(43),
        taskId: fixtureId(3),
        workspaceId: fixtureId(13),
        path: diagProject,
        origin: 'pre-existing',
        label: 'diag-check',
      }
      const diagManager = pi.SessionManager.create(diagProject, diagSessionDir)
      const diagSessionFile = diagManager.getSessionFile()
      assert.ok(diagSessionFile !== undefined)
      const diagAttachment: WorkspaceAttachment = {
        ...attachment,
        binding: makeFixtureBinding({
          conversation: {
            sessionId: diagManager.getSessionId(),
            sessionFile: diagSessionFile,
            dataHome: diagDataHome,
          },
          descriptor: diagDescriptor,
        }),
      }
      const diagOffline = await makeOfflineModel({
        pi,
        importFromPi,
        fixture,
        id: 'diag-warnings',
        stream: replay(() => [{ type: 'text', text: 'ok' }]),
      })
      const diagHost = await openHostRuntime({
        coordination: { installationPath: fixture, namespacePath: join(fixture, 'authority') },
        pi: wrappedPi,
        packageRoot: packageInfo.root,
        lifecycle,
        attachment: diagAttachment,
        dataHome: diagDataHome,
        sessionDir: diagSessionDir,
        agentDir: diagAgentDir,
        manager: diagManager,
        cwd: diagProject,
        repositoryRoot: () => Effect.succeed(diagProject),
        offline: diagOffline,
      })
      try {
        assert.equal(capturedPackageCommandOutput, 'capture')
        const { startupDiagnostics } = interactiveStartup(diagHost.runtime)
        const settingsWarnings = startupDiagnostics.filter(
          diagnostic =>
            diagnostic.type === 'warning' &&
            diagnostic.message.startsWith(`Invalid settings file ${projectSettingsPath}:`)
        )
        assert.equal(
          settingsWarnings.length,
          1,
          `expected one deduplicated settings warning: ${JSON.stringify(startupDiagnostics)}`
        )
        const extensionWarnings = startupDiagnostics.filter(
          diagnostic =>
            diagnostic.type === 'warning' &&
            diagnostic.message.includes('Extension package') &&
            diagnostic.message.includes('peerDependencies')
        )
        assert.equal(
          extensionWarnings.length,
          1,
          `expected one extension package warning: ${JSON.stringify(startupDiagnostics)}`
        )
        assert.deepEqual(
          interactiveStartup(diagHost.runtime).startupDiagnostics,
          [],
          'startup diagnostics are reported once'
        )
      } finally {
        await diagHost.close()
      }
    }
  )

  await claim(
    'aborting executeWorkspaceTool during an in-flight async worktree allocation still registers requestSwitch for isolate and contended artifacts so the handoff can withdraw cleanly without wedging the attachment',
    async () => {
      const abortRoot = join(fixture, 'abort-allocation')
      const repoDir = join(abortRoot, 'repo')
      const authorityRoot = join(abortRoot, 'authority')
      mkdirSync(repoDir, { recursive: true })
      mkdirSync(authorityRoot, { recursive: true, mode: 0o700 })
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Dev Check',
        GIT_AUTHOR_EMAIL: 'dev-check@example.invalid',
        GIT_COMMITTER_NAME: 'Dev Check',
        GIT_COMMITTER_EMAIL: 'dev-check@example.invalid',
      }
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv })
      writeFileSync(join(repoDir, 'file.txt'), 'seed\n')
      execFileSync('git', ['add', 'file.txt'], { cwd: repoDir, env: gitEnv })
      execFileSync('git', ['commit', '-m', 'seed'], { cwd: repoDir, env: gitEnv })

      const scope = Scope.makeUnsafe()
      try {
        const abortLifecycle = await Effect.runPromise(
          Scope.provide(scope)(makeWorkspaceLifecycle({ root: authorityRoot }))
        )
        const abortSessionDir = join(abortRoot, 'sessions')
        mkdirSync(abortSessionDir, { recursive: true })
        const primarySession = join(abortSessionDir, 'primary.jsonl')
        const contenderSession = join(abortSessionDir, 'contender.jsonl')
        writeFileSync(primarySession, '')
        writeFileSync(contenderSession, '')
        const primary = await Effect.runPromise(
          abortLifecycle.attach({
            conversation: {
              sessionId: 'abort-primary',
              sessionFile: primarySession,
              dataHome: abortRoot,
            },
            cwd: repoDir,
          })
        )
        const contender = await Effect.runPromise(
          abortLifecycle.attach({
            conversation: {
              sessionId: 'abort-contender',
              sessionFile: contenderSession,
              dataHome: abortRoot,
            },
            cwd: repoDir,
          })
        )
        try {
          const preAborted = new AbortController()
          preAborted.abort()
          let preAbortedSwitches = 0
          await assert.rejects(
            () =>
              executeWorkspaceTool(
                {
                  lifecycle: abortLifecycle,
                  attachment: () => primary,
                  declinedSwitch: () => undefined,
                  requestSwitch: () => {
                    preAbortedSwitches += 1
                    return 'requested'
                  },
                  runPromise: effect => Effect.runPromise(effect),
                },
                { action: 'isolate' },
                preAborted.signal,
                {} as Parameters<typeof executeWorkspaceTool>[3]
              ),
            /cancelled/
          )
          assert.equal(preAbortedSwitches, 0, 'pre-aborted isolate does not start allocation')
          assert.equal(primary.admitting, true, 'pre-aborted isolate leaves attachment admitting')

          const isolateController = new AbortController()
          let isolateHandoff: WorkspaceHandoff | undefined
          const abortingIsolateAttachment: WorkspaceAttachment = {
            ...primary,
            isolate: target =>
              Effect.suspend(() => {
                queueMicrotask(() => isolateController.abort())
                return primary.isolate(target)
              }),
          }
          await assert.rejects(
            () =>
              executeWorkspaceTool(
                {
                  lifecycle: abortLifecycle,
                  attachment: () => abortingIsolateAttachment,
                  declinedSwitch: () => undefined,
                  requestSwitch: handoff => {
                    isolateHandoff = handoff
                    return 'requested'
                  },
                  runPromise: effect => Effect.runPromise(effect),
                },
                { action: 'isolate' },
                isolateController.signal,
                {} as Parameters<typeof executeWorkspaceTool>[3]
              ),
            /cancelled/
          )
          assert.ok(
            isolateHandoff !== undefined,
            'mid-flight isolate abort still registers requestSwitch'
          )
          await Effect.runPromise(
            primary.handoff(isolateHandoff, () => Effect.succeed('cancelled'))
          )
          assert.equal(primary.admitting, true, 'withdrawing the isolated handoff unwedges primary')
          const readAfterIsolate = await Effect.runPromise(
            primary.authorize({ kind: 'read', cwd: repoDir })
          )
          assert.equal(readAfterIsolate.kind, 'ready')

          const contenderWrite = await Effect.runPromise(
            contender.authorize({ kind: 'write', cwd: repoDir })
          )
          assert.equal(contenderWrite.kind, 'ready')

          const artifactsController = new AbortController()
          let artifactsHandoff: WorkspaceHandoff | undefined
          const abortingArtifactsAttachment: WorkspaceAttachment = {
            ...primary,
            authorize: operation =>
              Effect.suspend(() => {
                queueMicrotask(() => artifactsController.abort())
                return primary.authorize(operation)
              }),
          }
          await assert.rejects(
            () =>
              executeWorkspaceTool(
                {
                  lifecycle: abortLifecycle,
                  attachment: () => abortingArtifactsAttachment,
                  declinedSwitch: () => undefined,
                  requestSwitch: handoff => {
                    artifactsHandoff = handoff
                    return 'requested'
                  },
                  runPromise: effect => Effect.runPromise(effect),
                },
                { action: 'artifacts' },
                artifactsController.signal,
                {} as Parameters<typeof executeWorkspaceTool>[3]
              ),
            /cancelled/
          )
          assert.ok(
            artifactsHandoff !== undefined,
            'mid-flight contended artifacts abort still registers requestSwitch'
          )
          await Effect.runPromise(
            primary.handoff(artifactsHandoff, () => Effect.succeed('cancelled'))
          )
          assert.equal(primary.admitting, true, 'withdrawing contended artifacts handoff unwedges')
          const readAfterArtifacts = await Effect.runPromise(
            primary.authorize({ kind: 'read', cwd: repoDir })
          )
          assert.equal(readAfterArtifacts.kind, 'ready')
        } finally {
          await Effect.runPromise(contender.close)
          await Effect.runPromise(primary.close)
        }
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void))
      }
    }
  )

  await claim(
    'workspace host invalidates cachedRead when a foreign writer acquires the checkout lock (including for subdirectory readers), and wires sandbox dirty-path recording, host user_bash USER_BASH_DONE_EVENT emission, quiet observers, and sandboxed already-isolated guidance',
    async () => {
      const hostRoot = join(fixture, 'sandbox-and-reader-cache')
      const repoDir = join(hostRoot, 'repo')
      const subDir = join(repoDir, 'packages', 'sub')
      const authRoot = join(hostRoot, 'authority')
      const sessDir = join(hostRoot, 'sessions')
      mkdirSync(subDir, { recursive: true })
      mkdirSync(authRoot, { recursive: true, mode: 0o700 })
      mkdirSync(sessDir, { recursive: true })
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Dev Check',
        GIT_AUTHOR_EMAIL: 'dev-check@example.invalid',
        GIT_COMMITTER_NAME: 'Dev Check',
        GIT_COMMITTER_EMAIL: 'dev-check@example.invalid',
      }
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, env: gitEnv })
      writeFileSync(join(subDir, 'index.ts'), 'export const x = 1\n')
      execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv })
      execFileSync('git', ['commit', '-m', 'seed'], { cwd: repoDir, env: gitEnv })

      const scope = Scope.makeUnsafe()
      try {
        const realLifecycle = await Effect.runPromise(
          Scope.provide(scope)(makeWorkspaceLifecycle({ root: authRoot }))
        )
        const readerSession = join(sessDir, 'reader.jsonl')
        const writerSession = join(sessDir, 'writer.jsonl')
        const sandboxSession = join(sessDir, 'sandbox.jsonl')
        writeFileSync(readerSession, '')
        writeFileSync(writerSession, '')
        writeFileSync(sandboxSession, '')

        const readerAtt = await Effect.runPromise(
          realLifecycle.attach({
            conversation: {
              sessionId: 'subdir-reader',
              sessionFile: readerSession,
              dataHome: hostRoot,
            },
            cwd: subDir,
          })
        )
        const writerAtt = await Effect.runPromise(
          realLifecycle.attach({
            conversation: {
              sessionId: 'checkout-writer',
              sessionFile: writerSession,
              dataHome: hostRoot,
            },
            cwd: repoDir,
          })
        )
        try {
          const readerHost = await Effect.runPromise(
            Scope.provide(scope)(
              makeWorkspaceHost({
                lifecycle: realLifecycle,
                attachment: readerAtt,
                dataHome: hostRoot,
                openSessionManager: (file, cwdOverride) =>
                  pi.SessionManager.open(file, sessDir, cwdOverride),
              }).pipe(
                Effect.provideService(RepositoryRoot, { resolve: () => Effect.succeed(repoDir) })
              )
            )
          )
          const handlers = new Map<string, (...args: unknown[]) => unknown>()
          readerHost.extensionFactory({
            on(event: string, handler: (...args: unknown[]) => unknown) {
              handlers.set(event, handler)
            },
            getAllTools: () => [{ name: 'read', sourceInfo: { source: 'builtin', path: 'read' } }],
            events: { emit: () => undefined },
            registerTool() {},
          } as unknown as ExtensionAPI)
          const ctx = {
            cwd: subDir,
            hasUI: false,
            ui: { notify: () => undefined },
          } as unknown as ExtensionContext
          const onToolCall = handlers.get('tool_call')!
          const onToolResult = handlers.get('tool_result')!

          assert.equal(
            await onToolCall(
              { toolName: 'read', toolCallId: 'r-clean', input: { path: 'index.ts' } },
              ctx
            ),
            undefined
          )
          assert.equal(
            onToolResult({ toolCallId: 'r-clean', content: [{ type: 'text', text: 'ok' }] }),
            undefined
          )

          const writeAdmit = await Effect.runPromise(
            writerAtt.authorize({ kind: 'write', cwd: repoDir })
          )
          assert.equal(writeAdmit.kind, 'ready')
          assert.equal(
            readerAtt.hasForeignWriter?.(),
            true,
            'subdirectory reader must observe checkout-root writer lock'
          )

          assert.equal(
            await onToolCall(
              { toolName: 'read', toolCallId: 'r-warned', input: { path: 'index.ts' } },
              ctx
            ),
            undefined
          )
          const warnedResult = onToolResult({
            toolCallId: 'r-warned',
            content: [{ type: 'text', text: 'ok' }],
          }) as { readonly content: readonly { readonly text?: string }[] } | undefined
          assert.ok(
            warnedResult?.content.some(part =>
              part.text?.includes('[dev workspace] Another session can write here')
            ),
            `expected foreign-writer warning on subdirectory read: ${JSON.stringify(warnedResult)}`
          )
          await Effect.runPromise(readerHost.close)
          await Effect.runPromise(writerAtt.close)
          await Effect.runPromise(readerAtt.close)
          if (writeAdmit.grant.taskId !== undefined)
            await Effect.runPromise(realLifecycle.release({ taskId: writeAdmit.grant.taskId }))
        } finally {
          await Effect.runPromise(writerAtt.close)
          await Effect.runPromise(readerAtt.close)
        }

        const sandboxAtt = await Effect.runPromise(
          realLifecycle.attach({
            conversation: {
              sessionId: 'sandbox-lead',
              sessionFile: sandboxSession,
              dataHome: hostRoot,
            },
            cwd: subDir,
          })
        )
        const recordedDirty: { readonly root: string; readonly path: string }[] = []
        let invalidations = 0
        const sandboxExecs: string[] = []
        const fakeSandbox: TecaSession = {
          primaryWorkspace: repoDir,
          ensureReady: async () => ({
            session: 'fake',
            socketPath: join(hostRoot, 'fake.sock'),
            workspace: repoDir,
            guestWorkspace: repoDir,
            image: 'golden',
            memoryGB: 4,
            cpuCount: 2,
            pid: 1,
            outcome: 'reused',
            idleTimeoutSeconds: 300,
            boundWorktrees: 1,
          }),
          exec: async (req: { readonly argv: readonly string[] }) => {
            sandboxExecs.push(req.argv.join(' '))
            return { exitCode: 0, durationMs: 1, timedOut: false, cancelled: false }
          },
          inspectExec: async () => undefined,
          attachWorktree: async (ws: string) => ({
            workspace: ws,
            guestPath: ws,
            isPrimary: true,
            durationMs: 0,
          }),
          detachWorktree: async (ws: string) => ({ workspace: ws, detached: true }),
          recordDirtyPath: (rootPath: string, filePath: string) => {
            recordedDirty.push({ root: rootPath, path: filePath })
          },
          invalidateDirtyPaths: () => {
            invalidations += 1
          },
          startPrewarm: () => undefined,
          close: async () => undefined,
        } as unknown as TecaSession

        const sandboxHost = await Effect.runPromise(
          Scope.provide(scope)(
            makeWorkspaceHost({
              lifecycle: realLifecycle,
              attachment: sandboxAtt,
              dataHome: hostRoot,
              openSessionManager: (file, cwdOverride) =>
                pi.SessionManager.open(file, sessDir, cwdOverride),
              sandbox: fakeSandbox,
            }).pipe(
              Effect.provideService(RepositoryRoot, { resolve: () => Effect.succeed(repoDir) })
            )
          )
        )
        try {
          const handlers = new Map<string, (...args: unknown[]) => unknown>()
          const emittedEvents: string[] = []
          let registeredWorkspaceTool: ToolDefinition | undefined
          sandboxHost.extensionFactory({
            on(event: string, handler: (...args: unknown[]) => unknown) {
              handlers.set(event, handler)
            },
            getAllTools: () => [
              { name: 'write', sourceInfo: { source: 'sdk', path: '<sdk:write>' } },
              { name: 'bash', sourceInfo: { source: 'sdk', path: '<sdk:bash>' } },
            ],
            events: {
              emit(name: string) {
                emittedEvents.push(name)
              },
            },
            registerTool(tool: ToolDefinition) {
              registeredWorkspaceTool = tool
            },
          } as unknown as ExtensionAPI)

          const trackedQuiet: { readonly command: string; readonly sandboxed?: boolean }[] = []
          sandboxHost.setBashQuietObserver({
            track: info => {
              trackedQuiet.push({ command: info.command, sandboxed: info.sandboxed })
              return { onData: () => undefined, finish: () => undefined }
            },
          })

          const vmResult = await sandboxHost.shellOperations.exec('echo vm', subDir, {
            onData: () => undefined,
          })
          assert.equal(vmResult.exitCode, 0)
          assert.equal(sandboxExecs.length, 1)
          assert.equal(trackedQuiet[0]?.sandboxed, true)

          const onUserBash = handlers.get('user_bash')!
          const ctx = {
            cwd: subDir,
            hasUI: false,
            ui: { notify: () => undefined },
          } as unknown as ExtensionContext
          const ubOk = (await onUserBash({ cwd: subDir }, ctx)) as UserBashEventResult
          assert.ok(ubOk.operations !== undefined)
          const hostRun = await ubOk.operations.exec('true', subDir, { onData: () => undefined })
          assert.equal(hostRun.exitCode, 0)
          assert.equal(sandboxExecs.length, 1, 'user_bash must run on host, not inside sandbox')
          assert.equal(invalidations, 1)
          assert.deepEqual(emittedEvents, [USER_BASH_DONE_EVENT])
          assert.equal(trackedQuiet[1]?.sandboxed, undefined)

          const ubAbort = (await onUserBash({ cwd: subDir }, ctx)) as UserBashEventResult
          assert.ok(ubAbort.operations !== undefined)
          const abortedCtrl = new AbortController()
          abortedCtrl.abort()
          await assert.rejects(
            () =>
              ubAbort.operations!.exec('true', subDir, {
                onData: () => undefined,
                signal: abortedCtrl.signal,
              }),
            /aborted/
          )
          assert.equal(invalidations, 2)
          assert.deepEqual(emittedEvents, [USER_BASH_DONE_EVENT, USER_BASH_DONE_EVENT])

          const onToolCall = handlers.get('tool_call')!
          const onToolEnd = handlers.get('tool_execution_end')!
          const subFile = join(subDir, 'dirty.txt')
          assert.equal(
            await onToolCall(
              { toolName: 'write', toolCallId: 'w-dirty', input: { path: subFile } },
              ctx
            ),
            undefined
          )
          await sandboxHost.writeOperations.writeFile(subFile, 'dirty\n')
          await onToolEnd({ toolCallId: 'w-dirty' }, ctx)
          assert.deepEqual(recordedDirty, [{ root: realpathSync.native(repoDir), path: subFile }])

          assert.ok(registeredWorkspaceTool !== undefined)
          const isoTool = await executeWorkspaceTool(
            {
              lifecycle: realLifecycle,
              attachment: () => ({
                ...sandboxAtt,
                isolate: () => Effect.succeed({ kind: 'already-isolated', path: repoDir }),
              }),
              declinedSwitch: () => undefined,
              requestSwitch: () => 'requested',
              runPromise: effect => Effect.runPromise(effect),
              sandboxed: true,
            },
            { action: 'isolate' },
            undefined,
            ctx
          )
          const isoText = isoTool.content
            .flatMap(part => (part.type === 'text' ? [part.text] : []))
            .join('\n')
          assert.match(isoText, /ask the user to run !git switch <branch> on the host/)

          const unboundSandboxDir = join(hostRoot, 'unbound-sandbox')
          mkdirSync(unboundSandboxDir, { recursive: true })
          const unboundDirty: { readonly root: string; readonly path: string }[] = []
          let unboundInvalidations = 0
          const unboundSandboxExecs: string[] = []
          const unboundSandbox: TecaSession = {
            ...fakeSandbox,
            primaryWorkspace: unboundSandboxDir,
            exec: async (req: { readonly argv: readonly string[] }) => {
              unboundSandboxExecs.push(req.argv.join(' '))
              return { exitCode: 0, durationMs: 1, timedOut: false, cancelled: false }
            },
            recordDirtyPath: (rootPath: string, filePath: string) => {
              unboundDirty.push({ root: rootPath, path: filePath })
            },
            invalidateDirtyPaths: () => {
              unboundInvalidations += 1
            },
          } as unknown as TecaSession
          const unboundHost = makeUnboundHost({
            authorityRoot: authRoot,
            cwd: unboundSandboxDir,
            sandbox: unboundSandbox,
          })
          try {
            const uHandlers = new Map<string, (...args: unknown[]) => unknown>()
            const uEvents: string[] = []
            unboundHost.extensionFactory({
              on(event: string, handler: (...args: unknown[]) => unknown) {
                uHandlers.set(event, handler)
              },
              events: {
                emit(name: string) {
                  uEvents.push(name)
                },
              },
            } as unknown as ExtensionAPI)

            const uVm = await unboundHost.shellOperations.exec('echo u-vm', unboundSandboxDir, {
              onData: () => undefined,
            })
            assert.equal(uVm.exitCode, 0)
            assert.equal(unboundSandboxExecs.length, 1)

            const uUserBash = uHandlers.get('user_bash')!() as UserBashEventResult
            assert.ok(uUserBash.operations !== undefined)
            const uHostOk = await uUserBash.operations.exec('true', unboundSandboxDir, {
              onData: () => undefined,
            })
            assert.equal(uHostOk.exitCode, 0)
            assert.equal(unboundSandboxExecs.length, 1, 'unbound user_bash runs on host')
            assert.equal(unboundInvalidations, 1)
            assert.deepEqual(uEvents, [USER_BASH_DONE_EVENT])

            const uAbort = new AbortController()
            uAbort.abort()
            await assert.rejects(
              () =>
                uUserBash.operations!.exec('true', unboundSandboxDir, {
                  onData: () => undefined,
                  signal: uAbort.signal,
                }),
              /aborted/
            )
            assert.equal(unboundInvalidations, 2)
            assert.deepEqual(uEvents, [USER_BASH_DONE_EVENT, USER_BASH_DONE_EVENT])

            const uNote = join(unboundSandboxDir, 'note.txt')
            assert.equal(
              await uHandlers.get('tool_call')!(
                { toolName: 'write', toolCallId: 'u-sb-write', input: { path: uNote } },
                { cwd: unboundSandboxDir }
              ),
              undefined
            )
            await unboundHost.writeOperations.writeFile(uNote, 'sandboxed-unbound\n')
            await uHandlers.get('tool_execution_end')!({ toolCallId: 'u-sb-write' })
            assert.deepEqual(unboundDirty, [{ root: unboundSandboxDir, path: uNote }])
          } finally {
            await Effect.runPromise(unboundHost.close)
          }
        } finally {
          await Effect.runPromise(sandboxHost.close)
        }
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void))
      }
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
