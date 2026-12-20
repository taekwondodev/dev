import { installProfileFixture } from '../profile-fixture.ts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { mock } from 'node:test'
import type * as Pi from '@earendil-works/pi-coding-agent'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import {
  WorkspaceError,
  type WorkspaceAttachment,
  type WorkspaceAuthorization,
  type WorkspaceId,
  type WorkspaceLifecycle,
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
  clockAdvanced,
  holdsFor,
  IN_MEMORY_POLL,
  waitFor,
  type WaitTiming,
  within,
} from '../wait.ts'
import { INTERNAL } from '../../scripts/model-text-terms.ts'
import { classifyError, sessionFacts } from '../../scripts/usage-facts.ts'
import { readSessions } from '../../scripts/usage-sessions.ts'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { switchNotRequested } from '../../src/workspace/model-text.ts'
import { interactiveStartup } from '../../src/launcher/runtime.ts'
import { authorityPaths } from '../../src/workspace/authority-root.ts'
import { acquirePathGates, releaseGates } from '../../src/workspace/runtime-coordination.ts'
import { openLifecycle } from './workspace-test-lifecycle.ts'

const { pi, packageInfo, importFromPi } = await loadInstalledPi()
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'dev-workspace-host-session-')))
const lead = join(fixture, 'lead')
const sessionDir = join(fixture, 'sessions-link')
const agentDir = join(fixture, 'agent')
const dataHome = join(fixture, 'data')
for (const path of [
  lead,
  join(fixture, 'sessions'),
  agentDir,
  join(fixture, 'home', '.agents', 'skills'),
])
  mkdirSync(path, { recursive: true })
symlinkSync(join(fixture, 'sessions'), sessionDir)
mkdirSync(dataHome, { mode: 0o700 })
process.env.HOME = join(fixture, 'home')
installProfileFixture(join(fixture, 'profiles'))
process.env.PI_CODING_AGENT_DIR = agentDir
process.env.PI_OFFLINE = '1'
process.env.PI_TELEMETRY_DISABLED = '1'
const git = (args: readonly string[], cwd = lead) =>
  execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim()
git(['init', '--quiet', '-b', 'main'])
git(['config', 'user.email', 'host-session@example.invalid'])
git(['config', 'user.name', 'host session check'])
writeFileSync(join(lead, 'AGENTS.md'), 'host session check\n')
git(['add', 'AGENTS.md'])
git(['commit', '--quiet', '-m', 'host session fixture'])
const leadCommit = git(['rev-parse', 'HEAD'])
const repositoryRoot = (cwd: string) =>
  Effect.sync(() => {
    try {
      return git(['rev-parse', '--show-toplevel'], cwd)
    } catch {
      return undefined
    }
  })

const scripted = (steps: readonly ScriptedContent[]) => {
  let calls = 0
  return {
    calls: () => calls,
    next: (): ScriptedContent => steps[calls++] ?? [{ type: 'text', text: 'done' }],
  }
}
type OfflineModel = Awaited<ReturnType<typeof makeOfflineModel>>
const offlineScript = async (id: string, steps: readonly ScriptedContent[]) => {
  const script = scripted(steps)
  const offline = await makeOfflineModel({
    pi,
    importFromPi,
    fixture,
    id,
    stream: replay(script.next),
  })
  return { script, offline }
}
const workProcess = toolCall('work-process', 'work', {
  action: 'process',
  taskId: 'tests',
  command: 'true',
})
const storedConversation = (offline: OfflineModel, cwd: string, directory = sessionDir) => {
  const manager = pi.SessionManager.create(cwd, directory)
  manager.appendMessage(offline.assistantMessage([{ type: 'text', text: 'stored' }], 'stop'))
  const file = manager.getSessionFile()
  if (file === undefined) throw new Error('Pi did not persist the stored conversation')
  return { manager, file }
}
const decodeHeader = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
)
const rewriteHeader = (
  file: string,
  edit: (header: Record<string, unknown>) => Record<string, unknown>,
  target = file
) => {
  const [header = '', ...rest] = readFileSync(file, 'utf8').split('\n')
  writeFileSync(target, [JSON.stringify(edit(decodeHeader(header))), ...rest].join('\n'))
}

const orphanFork = (file: string) =>
  rewriteHeader(file, header => ({
    ...header,
    parentSession: join(fixture, 'elsewhere', 'sessions', 'parent.jsonl'),
  }))
const resultsIn = (manager: Pick<Pi.SessionManager, 'getEntries'>) => (toolCallId: string) => {
  const found = manager
    .getEntries()
    .flatMap(entry =>
      entry.type === 'message' && entry.message.role === 'toolResult' ? [entry.message] : []
    )
    .find(message => message.toolCallId === toolCallId)
  return {
    isError: found?.isError,
    text: (found?.content ?? [])
      .flatMap(part => (part.type === 'text' ? [part.text] : []))
      .join('\n'),
  }
}
const toolResults = (runtime: Pi.AgentSessionRuntime) => (toolCallId: string) =>
  resultsIn(runtime.session.sessionManager)(toolCallId)

const handoffText = (entry: Pi.SessionEntry): string | undefined => {
  if (entry.type === 'custom_message' && entry.customType === 'dev/workspace-switch')
    return String(entry.content)
  if (
    entry.type === 'message' &&
    entry.message.role === 'custom' &&
    entry.message.customType === 'dev/workspace-switch'
  )
    return String(entry.message.content)
  return undefined
}

const { claim, passed } = makeClaims()
const lifecycle = await openLifecycle({ root: join(fixture, 'authority') })
const squatterFile = join(dataHome, 'squatter.jsonl')
writeFileSync(squatterFile, '{}\n', { mode: 0o600 })
const squatter = await lifecycle.attach({
  conversation: { sessionId: 'host-session-squatter', sessionFile: squatterFile, dataHome },
  cwd: lead,
})
assert.equal((await squatter.authorize({ kind: 'write' })).kind, 'ready')
const conversationAt = (manager: Pi.SessionManager) => {
  const sessionFile = manager.getSessionFile()
  if (sessionFile === undefined) throw new Error('Pi did not name the session file')
  return { sessionId: manager.getSessionId(), sessionFile, dataHome }
}
const openLeadHost = (input: {
  readonly attachment: WorkspaceAttachment
  readonly manager: Pi.SessionManager
  readonly offline: OfflineModel
  readonly restoreModel?: true
  readonly lifecycle?: WorkspaceLifecycle
  readonly dataHome?: string
  readonly cwd?: string
  readonly ui?: Partial<Pi.ExtensionUIContext>
  readonly extensions?: readonly { readonly name: string; readonly factory: Pi.ExtensionFactory }[]
  readonly reopening?: (sessionFile: string) => void
  readonly onParkingChange?: () => void
}) =>
  openHostRuntime({
    coordination: { installationPath: fixture, namespacePath: join(fixture, 'authority') },
    pi,
    packageRoot: packageInfo.root,
    sessionDir,
    agentDir,
    cwd: input.cwd ?? lead,
    repositoryRoot,
    attachment: input.attachment,
    manager: input.manager,
    offline: input.offline,
    ...(input.restoreModel === undefined ? {} : { restoreModel: input.restoreModel }),
    lifecycle: input.lifecycle ?? lifecycle.effect,
    dataHome: input.dataHome ?? dataHome,
    ...(input.ui === undefined ? {} : { ui: input.ui }),
    ...(input.extensions === undefined
      ? {}
      : { extensions: dev => [...dev, ...(input.extensions ?? [])] }),
    ...(input.reopening === undefined ? {} : { reopening: input.reopening }),
    ...(input.onParkingChange === undefined ? {} : { onParkingChange: input.onParkingChange }),
  })
const overriding = <T extends object>(target: T, overrides: Partial<T>): T =>
  new Proxy(target, {
    get: (source, key) =>
      Object.hasOwn(overrides, key) ? overrides[key as keyof T] : Reflect.get(source, key, source),
  })
const attachLeadConversation = async () => {
  const manager = pi.SessionManager.create(lead, sessionDir)
  const conversation = conversationAt(manager)
  const attached = await lifecycle.attach({ conversation, cwd: lead })
  return { manager, conversation, attached }
}
const unparked = (
  host: { readonly isParked: () => boolean },
  what: string,
  timing: WaitTiming = { attempts: 40, intervalMs: 50 }
) => waitFor(what, () => (host.isParked() ? undefined : true), timing)
const pendingAtLead = async () =>
  (await lifecycle.inspect({ cwd: lead })).flatMap(view => view.pending)

const CONTINUE_HERE = 'Continue that task here'
const RESUME_LIST = 'Resume paused work in:'
const UNRESOLVED_NOTICE =
  'Dev cannot confirm an earlier checkout switch or session change, so its tools stay blocked and the session was not replaced. Quit and reopen this conversation.'
const UNRESOLVED_RESUME =
  'Dev cannot confirm an earlier checkout switch or session change, so its tools stay blocked and the conversation was not switched. Quit and reopen this conversation.'
const MISMATCH_RESUME =
  "This conversation's permission no longer matches it, so its tools stay blocked and the conversation was not switched. Quit and reopen this conversation."
const pausedCheckout = async (name: string) => {
  const checkout = join(fixture, name)
  mkdirSync(checkout)
  git(['init', '--quiet', '-b', 'main'], checkout)
  git(['config', 'user.email', 'host-session@example.invalid'], checkout)
  git(['config', 'user.name', 'host session check'], checkout)
  writeFileSync(join(checkout, 'AGENTS.md'), `${name}\n`)
  git(['add', 'AGENTS.md'], checkout)
  git(['commit', '--quiet', '-m', 'paused fixture'], checkout)
  const commit = git(['rev-parse', 'HEAD'], checkout)
  git(['switch', '--quiet', '-c', `feat/${name}`], checkout)
  writeFileSync(join(checkout, 'draft.txt'), 'uncommitted work\n')
  const seed = await lifecycle.attach({
    conversation: conversationAt(pi.SessionManager.create(checkout, sessionDir)),
    cwd: checkout,
  })
  const admitted = await seed.authorize({ kind: 'write' })
  if (admitted.kind !== 'ready' || admitted.grant.taskId === undefined)
    throw new Error('the fixture requires a task that wrote the checkout')
  await seed.close()
  const manager = pi.SessionManager.create(checkout, sessionDir)
  const attached = await lifecycle.attach({ conversation: conversationAt(manager), cwd: checkout })
  return { checkout, commit, taskId: admitted.grant.taskId, manager, attached }
}
type Answer = (title: string, options: readonly string[]) => string | undefined
const interactive = (answer: Answer) => {
  const asked: { readonly title: string; readonly options: readonly string[] }[] = []
  const notices: string[] = []
  const ui: Partial<Pi.ExtensionUIContext> = {
    select: async (title, options) => {
      asked.push({ title, options })
      return answer(title, options)
    },
    notify: message => {
      notices.push(message)
    },
  }
  return { asked, notices, ui }
}
const shown = (runtime: Pi.AgentSessionRuntime): string[] =>
  runtime.session.sessionManager
    .getEntries()
    .flatMap(entry =>
      entry.type === 'custom_message' && entry.customType === 'dev/workspace'
        ? [String(entry.content)]
        : []
    )
const shownDetails = (runtime: Pi.AgentSessionRuntime): unknown[] =>
  runtime.session.sessionManager
    .getEntries()
    .flatMap(entry =>
      entry.type === 'custom_message' && entry.customType === 'dev/workspace' ? [entry.details] : []
    )
const lifecycleEntries = (manager: Pi.SessionManager): unknown[] =>
  manager
    .getEntries()
    .flatMap(entry =>
      entry.type === 'custom' && entry.customType === 'test/lifecycle' ? [entry.data] : []
    )
const handoffTexts = (runtime: Pi.AgentSessionRuntime): string[] =>
  runtime.session.sessionManager.getEntries().flatMap(entry => {
    const text = handoffText(entry)
    return text === undefined ? [] : [text]
  })

try {
  await claim(
    'a permission for the same path but another checkout ID blocks a native write and a native read with an ID-specific refusal, ends the turn and keeps later calls blocked without running them; /workspace resume keeps the mismatch and says to quit rather than to wait',
    async () => {
      const other = '00000000-0000-4000-8000-0000000000ff' as WorkspaceId
      const target = join(lead, 'wrong-checkout.txt')
      const wrongId = (attached: WorkspaceAttachment): WorkspaceAttachment => {
        const authorize: WorkspaceAttachment['authorize'] = operation =>
          Effect.map(
            attached.authorize({ kind: 'read', cwd: lead }),
            (admitted): WorkspaceAuthorization =>
              admitted.kind === 'ready'
                ? {
                    kind: 'ready',
                    grant: {
                      ...admitted.grant,
                      access: operation.kind === 'write' ? 'write' : 'read',
                      workspaceId: other,
                    },
                  }
                : admitted
          )
        return overriding(attached, {
          authorize,
          authorizeWriter: operation => authorize(operation),
        })
      }
      for (const [name, call] of [
        ['write', toolCall('wrong-id-write', 'write', { path: target, content: 'no' })],
        ['read', toolCall('wrong-id-read', 'read', { path: join(lead, 'README.md') })],
      ] as const) {
        const { offline, script } = await offlineScript(`wrong-id-${name}`, [
          [call],
          [{ type: 'text', text: 'done' }],
        ])
        const { manager, attached } = await attachLeadConversation()
        const opened = await openLeadHost({
          attachment: wrongId(attached.effect),
          manager,
          offline,
          ui: interactive(() => undefined).ui,
        })
        try {
          await opened.runtime.session.prompt(`Use ${name} once.`)
          await opened.runtime.session.waitForIdle()
          const result = toolResults(opened.runtime)(`wrong-id-${name}`)
          assert.equal(result.isError, true, result.text)
          assert.equal(
            result.text,
            `Permission was for checkout ${other}, not ${opened.host.attachment.binding.workspaceId}. The call did not run, and checkout access stays blocked. Ask the user to quit and reopen this conversation.`
          )
          assert.equal(script.calls(), 1, `the ${name} refusal ended the turn`)
          assert.equal(opened.host.isParked(), true, 'later calls stay blocked')
          const later = await opened.runtime.session.extensionRunner.emitToolCall({
            type: 'tool_call',
            toolName: 'read',
            toolCallId: `after-${name}`,
            input: { path: join(lead, 'README.md') },
          })
          assert.equal(later?.block, true)
          assert.match(
            String(later?.reason),
            /^Checkout access is blocked because this conversation's permission no longer matches it; the tool did not run\. Ask the user to quit and reopen this conversation\.$/
          )
          const typed = await opened.runtime.session.extensionRunner.emitUserBash({
            type: 'user_bash',
            command: 'true',
            excludeFromContext: false,
            cwd: lead,
          })
          assert.equal(
            typed?.result?.output,
            "This conversation's permission no longer matches it, so its tools stay blocked and the command did not run. Quit and reopen this conversation.",
            'a command the user types is refused in words for the user'
          )
          await opened.runtime.session.prompt('/workspace resume')
          assert.equal(
            shown(opened.runtime).at(-1),
            MISMATCH_RESUME,
            'with no switch pending, resume names the mismatch instead of a switch to wait for'
          )
          assert.equal(opened.host.isParked(), true, 'resume does not clear the mismatch')
          for (const emitted of [
            result.text,
            String(later?.reason),
            shown(opened.runtime).at(-1) ?? '',
            opened.host.blockedAccess('nothing ran'),
          ])
            assert.doesNotMatch(emitted, INTERNAL, 'emitted refusals use outward wording')
          for (const [tool, emitted] of [
            [name, result.text],
            ['read', String(later?.reason)],
            ['work', opened.host.blockedAccess('no background work started')],
          ] as const)
            assert.equal(classifyError(tool, emitted), 'blocked', `the profiler reads ${emitted}`)
        } finally {
          await opened.close()
        }
      }
      assert.ok(!existsSync(target), 'the refused write wrote nothing')
    }
  )
  await claim(
    'a conversation whose model is gone continues on another one with a warning; the interactive start takes that warning, so resuming another such conversation reports the switch without repeating it',
    async () => {
      const { offline } = await offlineScript('restore-fallback', [])
      const withGoneModel = (manager: Pi.SessionManager) => {
        manager.appendMessage({
          ...offline.assistantMessage([{ type: 'text', text: 'stored' }], 'stop'),
          provider: 'gone-provider',
          model: 'gone-model',
        })
        return manager
      }
      const { manager, attached } = await attachLeadConversation()
      const opened = await openLeadHost({
        attachment: attached.effect,
        manager: withGoneModel(manager),
        offline,
        restoreModel: true,
      })
      try {
        const warning = {
          type: 'warning',
          message: `Could not restore model gone-provider/gone-model. Using ${offline.model.provider}/${offline.model.id}`,
        }
        assert.equal(opened.runtime.session.model?.id, offline.model.id)
        const startup = interactiveStartup(opened.runtime)
        assert.deepEqual(startup.startupDiagnostics, [warning])
        assert.equal('modelFallbackMessage' in startup, false, 'the warning is not shown twice')
        const other = withGoneModel(pi.SessionManager.create(lead, sessionDir)).getSessionFile()
        if (other === undefined) throw new Error('Pi did not persist the other conversation')
        assert.deepEqual(await opened.runtime.switchSession(other), { cancelled: false })
        assert.deepEqual(
          opened.runtime.diagnostics,
          [warning],
          'the resumed conversation switched too'
        )
        assert.deepEqual(
          opened.runtime.takeUnreportedDiagnostics(),
          [],
          'Pi, which takes the diagnostics after a resume, does not repeat what the start showed'
        )
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    '/new keeps the active model and thinking level when available, falls back when auth is removed, and does not override /resume',
    async () => {
      const { offline } = await offlineScript('new-preserves-model', [])
      const alternateModel = {
        ...offline.model,
        id: 'new-preserves-model-alt',
        name: 'Alternate offline model',
        provider: 'offline-alt',
        reasoning: true,
      }
      offline.modelRuntime.registerProvider(alternateModel.provider, {
        name: alternateModel.name,
        api: alternateModel.api,
        baseUrl: alternateModel.baseUrl,
        authHeader: false,
        models: [{ ...alternateModel }],
      })
      await offline.modelRuntime.setRuntimeApiKey(alternateModel.provider, 'offline')
      const resolvedAlternate = offline.modelRuntime.getModel(
        alternateModel.provider,
        alternateModel.id
      )
      assert.ok(resolvedAlternate !== undefined, 'alternate model is registered')

      const { manager, attached } = await attachLeadConversation()
      const opened = await openLeadHost({
        attachment: attached.effect,
        manager,
        offline,
        restoreModel: true,
      })
      try {
        assert.equal(opened.runtime.session.model?.id, offline.model.id)
        await opened.runtime.session.setModel(resolvedAlternate)
        opened.runtime.session.setThinkingLevel('high')
        assert.equal(opened.runtime.session.model?.id, alternateModel.id)
        assert.equal(opened.runtime.session.thinkingLevel, 'high')

        assert.deepEqual(await opened.runtime.newSession(), { cancelled: false })
        assert.equal(opened.runtime.session.model?.provider, alternateModel.provider)
        assert.equal(opened.runtime.session.model?.id, alternateModel.id)
        assert.equal(opened.runtime.session.thinkingLevel, 'high')

        assert.deepEqual(await opened.runtime.newSession(), { cancelled: false })
        assert.equal(opened.runtime.session.model?.id, alternateModel.id)
        assert.equal(opened.runtime.session.thinkingLevel, 'high')

        const otherManager = pi.SessionManager.create(lead, sessionDir)
        otherManager.appendMessage({
          ...offline.assistantMessage([{ type: 'text', text: 'stored' }], 'stop'),
          provider: offline.model.provider,
          model: offline.model.id,
        })
        const otherFile = otherManager.getSessionFile()
        if (otherFile === undefined) throw new Error('Pi did not persist the other conversation')
        assert.deepEqual(await opened.runtime.switchSession(otherFile), { cancelled: false })
        assert.equal(
          opened.runtime.session.model?.id,
          offline.model.id,
          '/resume restores the resumed conversation model instead of carrying the outgoing model'
        )

        await opened.runtime.session.setModel(resolvedAlternate)
        opened.runtime.session.setThinkingLevel('high')
        await offline.modelRuntime.removeRuntimeApiKey(alternateModel.provider)
        assert.deepEqual(await opened.runtime.newSession(), { cancelled: false })
        assert.equal(
          opened.runtime.session.model?.id,
          offline.model.id,
          '/new falls back to the default model when the outgoing model loses auth'
        )
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    'a permission mismatch recorded while a session change is under way stays when that change is cancelled',
    async () => {
      const other = '00000000-0000-4000-8000-0000000000fe' as WorkspaceId
      const { offline } = await offlineScript('mismatch-during-change', [])
      const { manager, attached } = await attachLeadConversation()
      let trapped = false
      let entered = false
      const gate: { open?: () => void } = {}
      const released = new Promise<void>(open => {
        gate.open = open
      })
      const authorize: WorkspaceAttachment['authorize'] = operation =>
        trapped && operation.kind === 'read'
          ? Effect.sync(() => {
              entered = true
            }).pipe(
              Effect.andThen(Effect.promise(() => released)),
              Effect.andThen(attached.effect.authorize(operation)),
              Effect.map((admitted): WorkspaceAuthorization =>
                admitted.kind === 'ready'
                  ? { kind: 'ready', grant: { ...admitted.grant, workspaceId: other } }
                  : admitted
              )
            )
          : attached.effect.authorize(operation)
      let stale: Promise<unknown> | undefined
      const opened = await openLeadHost({
        attachment: overriding(attached.effect, { authorize }),
        manager,
        offline,
        ui: interactive(() => undefined).ui,
        extensions: [
          {
            name: 'test:mismatch-during-change',
            factory: api => {
              api.on('session_before_switch', async () => {
                gate.open?.()
                await stale
                return { cancel: true }
              })
            },
          },
        ],
      })
      try {
        trapped = true
        stale = opened.runtime.session.extensionRunner.emitToolCall({
          type: 'tool_call',
          toolName: 'read',
          toolCallId: 'stale-read',
          input: { path: join(lead, 'README.md') },
        })
        await waitFor('the stale read to wait', () => (entered ? true : undefined), IN_MEMORY_POLL)
        assert.equal(opened.host.isParked(), false, 'the read is still being admitted')
        const elsewhere = storedConversation(offline, lead)
        assert.deepEqual(await opened.runtime.switchSession(elsewhere.file), { cancelled: true })
        const refused = (await stale) as { readonly block?: boolean; readonly reason?: string }
        assert.equal(refused.block, true)
        assert.match(String(refused.reason), /^Permission was for checkout /)
        assert.equal(opened.host.isParked(), true, 'the cancelled change keeps the mismatch')
        assert.match(
          opened.host.blockedAccess('nothing ran'),
          /^Checkout access is blocked because this conversation's permission no longer matches it; nothing ran\. Ask the user to quit/
        )
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    'a checkout switch whose handoff fails before Pi replaces the session leaves the conversation blocked as unconfirmed: blocked calls, /workspace resume and other session changes say to quit, not to wait',
    async () => {
      const paused = await pausedCheckout('ask-unconfirmed')
      const { offline: model } = await offlineScript('ask-unconfirmed', [])
      const dialog = interactive(() => undefined)
      const opened = await openLeadHost({
        attachment: overriding(paused.attached.effect, {
          handoff: () =>
            Effect.fail(
              new WorkspaceError({
                outcome: 'unavailable',
                message: 'handoff refused by the probe',
              })
            ),
        }),
        manager: paused.manager,
        offline: model,
        cwd: paused.checkout,
        ui: dialog.ui,
      })
      const output = mock.method(process.stderr, 'write')
      const reported = () => output.mock.calls.map(call => String(call.arguments[0])).join('')
      try {
        await opened.runtime.session.prompt(`/workspace resume ${paused.taskId}`)
        await waitFor(
          'the failed cancellation to be reported',
          () =>
            reported().includes('Dev could not cancel the switch. Checkout access is blocked.')
              ? true
              : undefined,
          IN_MEMORY_POLL
        )
        assert.equal(opened.host.isParked(), true, 'access stays blocked')
        assert.match(
          opened.host.blockedAccess('nothing ran'),
          /^Checkout access is blocked because dev cannot confirm an earlier checkout switch or session change; nothing ran\. Ask the user to quit and reopen this conversation\.$/
        )
        await opened.runtime.session.prompt(`/workspace resume ${paused.taskId}`)
        assert.equal(shown(opened.runtime).at(-1), UNRESOLVED_RESUME)
        assert.deepEqual(await opened.runtime.newSession(), { cancelled: true })
        assert.equal(dialog.notices.at(-1), UNRESOLVED_NOTICE)
        assert.equal(opened.host.isParked(), true, 'the refused /new leaves the block')
      } finally {
        output.mock.restore()
        await opened.close()
      }
    }
  )
  await claim(
    'a /new whose next conversation cannot attach after Pi closed the current one stays blocked as unconfirmed, also over a permission mismatch recorded meanwhile, and refuses another session change',
    async () => {
      const other = '00000000-0000-4000-8000-0000000000fb' as WorkspaceId
      const { offline } = await offlineScript('new-attach-fails-mismatch', [])
      const { manager, attached } = await attachLeadConversation()
      const dialog = interactive(() => undefined)
      const gate: { open?: () => void } = {}
      const released = new Promise<void>(open => {
        gate.open = open
      })
      let trapped = false
      let entered = false
      let blockedBeforeAttach: string | undefined
      let hostRef: { readonly blockedAccess: (didNotRun: string) => string } | undefined
      let refuseAttach = false
      let stale: Promise<unknown> | undefined
      const authorize: WorkspaceAttachment['authorize'] = operation =>
        trapped && operation.kind === 'read'
          ? Effect.sync(() => {
              entered = true
            }).pipe(
              Effect.andThen(Effect.promise(() => released)),
              Effect.andThen(attached.effect.authorize(operation)),
              Effect.map((admitted): WorkspaceAuthorization =>
                admitted.kind === 'ready'
                  ? { kind: 'ready', grant: { ...admitted.grant, workspaceId: other } }
                  : admitted
              )
            )
          : attached.effect.authorize(operation)
      const attach: WorkspaceLifecycle['attach'] = input =>
        refuseAttach
          ? Effect.fail(
              new WorkspaceError({
                outcome: 'unavailable',
                message: 'attach refused by the probe',
              })
            )
          : lifecycle.effect.attach(input)
      const opened = await openLeadHost({
        attachment: overriding(attached.effect, { authorize }),
        lifecycle: overriding(lifecycle.effect, { attach }),
        manager,
        offline,
        ui: dialog.ui,
        extensions: [
          {
            name: 'test:attach-after-teardown',
            factory: api => {
              api.on('session_before_switch', async () => {
                gate.open?.()
                await stale
                blockedBeforeAttach = hostRef?.blockedAccess('nothing ran')
                refuseAttach = true
                return undefined
              })
            },
          },
        ],
      })
      hostRef = opened.host
      try {
        trapped = true
        stale = opened.runtime.session.extensionRunner.emitToolCall({
          type: 'tool_call',
          toolName: 'read',
          toolCallId: 'stale-read',
          input: { path: join(lead, 'README.md') },
        })
        await waitFor('the stale read to wait', () => (entered ? true : undefined), IN_MEMORY_POLL)
        const failed = await opened.runtime.newSession().then(
          () => 'replaced',
          (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
        )
        assert.match(
          failed,
          /attach refused by the probe/,
          'the /new could not attach its conversation'
        )
        assert.match(
          String(((await stale) as { readonly reason?: string }).reason),
          /^Permission was for checkout /,
          'the stale read was refused for its mismatched permission'
        )
        assert.match(
          String(blockedBeforeAttach),
          /^Checkout access is blocked because this conversation's permission no longer matches it/,
          'the mismatch held before the next conversation failed to attach'
        )
        assert.equal(opened.host.isParked(), true, 'access stays blocked')
        assert.match(
          opened.host.blockedAccess('nothing ran'),
          /^Checkout access is blocked because dev cannot confirm an earlier checkout switch or session change/
        )
        refuseAttach = false
        const output = mock.method(process.stderr, 'write')
        try {
          assert.deepEqual(await opened.runtime.newSession(), { cancelled: true })
        } finally {
          output.mock.restore()
        }
        assert.ok(
          output.mock.calls.some(call => String(call.arguments[0]).includes(UNRESOLVED_NOTICE)),
          'with the closed conversation gone, the refusal reaches the terminal'
        )
      } finally {
        await opened.close().catch(() => undefined)
      }
    }
  )
  await claim(
    'a permission mismatch recorded while /workspace resume looks up the task is reported instead of saying the conversation already works there',
    async () => {
      const paused = await pausedCheckout('ask-late')
      const other = '00000000-0000-4000-8000-0000000000fd' as WorkspaceId
      await paused.attached.close()
      const bound = await lifecycle.attach({
        conversation: conversationAt(paused.manager),
        cwd: paused.checkout,
        selection: { taskId: paused.taskId, workspaceId: paused.attached.binding.workspaceId },
      })
      assert.equal((await bound.authorize({ kind: 'write' })).kind, 'ready')
      const { offline: model } = await offlineScript('ask-late', [])
      let wrong = false
      let trapped = false
      const authorize: WorkspaceAttachment['authorize'] = operation =>
        Effect.map(bound.effect.authorize(operation), (admitted): WorkspaceAuthorization =>
          wrong && admitted.kind === 'ready'
            ? { kind: 'ready', grant: { ...admitted.grant, workspaceId: other } }
            : admitted
        )
      let opened: Awaited<ReturnType<typeof openLeadHost>> | undefined
      const recordMismatch = Effect.promise(async () => {
        trapped = false
        wrong = true
        await opened?.runtime.session.extensionRunner.emitToolCall({
          type: 'tool_call',
          toolName: 'read',
          toolCallId: 'mismatch-read',
          input: { path: join(paused.checkout, 'AGENTS.md') },
        })
        wrong = false
      })
      const inspect: WorkspaceLifecycle['inspect'] = input =>
        trapped
          ? recordMismatch.pipe(Effect.andThen(lifecycle.effect.inspect(input)))
          : lifecycle.effect.inspect(input)
      opened = await openLeadHost({
        attachment: overriding(bound.effect, { authorize }),
        lifecycle: overriding(lifecycle.effect, { inspect }),
        manager: paused.manager,
        offline: model,
        cwd: paused.checkout,
        ui: interactive(() => undefined).ui,
      })
      try {
        assert.equal(opened.host.attachment.binding.taskId, paused.taskId)
        trapped = true
        await opened.runtime.session.prompt(`/workspace resume ${paused.taskId}`)
        assert.equal(trapped, false, 'the lookup recorded the mismatch')
        assert.equal(shown(opened.runtime).at(-1), MISMATCH_RESUME)
        assert.equal(opened.host.isParked(), true)
      } finally {
        await opened.close()
        await bound.close()
      }
    }
  )
  await claim(
    'a permission mismatch recorded while /workspace resume selects the checkout is reported, the selection is withdrawn and the conversation stays where it was',
    async () => {
      const paused = await pausedCheckout('ask-select')
      const other = '00000000-0000-4000-8000-0000000000fc' as WorkspaceId
      const { offline: model } = await offlineScript('ask-select', [])
      let wrong = false
      let trapped = false
      const authorize: WorkspaceAttachment['authorize'] = operation =>
        Effect.map(
          paused.attached.effect.authorize(operation),
          (admitted): WorkspaceAuthorization =>
            wrong && admitted.kind === 'ready'
              ? { kind: 'ready', grant: { ...admitted.grant, workspaceId: other } }
              : admitted
        )
      let opened: Awaited<ReturnType<typeof openLeadHost>> | undefined
      const recordMismatch = Effect.promise(async () => {
        trapped = false
        wrong = true
        await opened?.runtime.session.extensionRunner.emitToolCall({
          type: 'tool_call',
          toolName: 'read',
          toolCallId: 'mismatch-read',
          input: { path: join(paused.checkout, 'AGENTS.md') },
        })
        wrong = false
      })
      const pendingOfTask = async () =>
        (await lifecycle.inspect({ taskId: paused.taskId })).flatMap(view =>
          view.pending.map(operation => operation.id)
        )
      let selected:
        | { readonly operation: string; readonly checkout: string; readonly pending: string[] }
        | undefined
      const select: WorkspaceAttachment['select'] = selection =>
        trapped
          ? recordMismatch.pipe(
              Effect.andThen(paused.attached.effect.select(selection)),
              Effect.tap(handoff =>
                Effect.promise(async () => {
                  selected = {
                    operation: handoff.operationId,
                    checkout: handoff.target.workspaceId,
                    pending: await pendingOfTask(),
                  }
                })
              )
            )
          : paused.attached.effect.select(selection)
      opened = await openLeadHost({
        attachment: overriding(paused.attached.effect, { authorize, select }),
        manager: paused.manager,
        offline: model,
        cwd: paused.checkout,
        ui: interactive(() => undefined).ui,
      })
      const keptByTask = async () =>
        (await lifecycle.inspect({ taskId: paused.taskId })).map(view => ({
          checkout: view.workspaceId,
          path: view.path,
          reservation: view.reservationId,
        }))
      try {
        assert.equal(opened.host.attachment.binding.taskId, undefined)
        const before = await keptByTask()
        assert.deepEqual(
          before.map(kept => [kept.path, kept.reservation !== undefined]),
          [[paused.checkout, true]],
          'the task keeps its one checkout before the command'
        )
        trapped = true
        await opened.runtime.session.prompt(`/workspace resume ${paused.taskId}`)
        assert.equal(trapped, false, 'the selection recorded the mismatch')
        assert.equal(shown(opened.runtime).at(-1), MISMATCH_RESUME)
        assert.equal(opened.host.isParked(), true)
        assert.equal(opened.host.attachment.binding.taskId, undefined)
        assert.equal(handoffTexts(opened.runtime).length, 0, 'no switch was announced')
        assert.deepEqual(
          selected?.pending,
          [selected?.operation],
          'the selection recorded its switch as the one pending operation'
        )
        await waitFor(
          'the selection to be withdrawn',
          async () => ((await pendingOfTask()).length === 0 ? true : undefined),
          IN_MEMORY_POLL
        )
        assert.equal(
          selected?.checkout,
          before[0]?.checkout,
          'the selection targeted the checkout the task already kept'
        )
        assert.deepEqual(await keptByTask(), before, 'the task keeps the same checkout')
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    'native external write/edit preserves checkout contention without allocating a workspace or a handoff',
    async () => {
      mkdirSync(join(fixture, 'configuration'))
      symlinkSync(join(fixture, 'configuration'), join(fixture, 'configuration-alias'))
      const paths = [
        join(fixture, 'external-tmp', 'git-repro.py'),
        join(fixture, 'configuration-alias', '.pi', 'agent', 'extensions', 'calm', 'index.ts'),
      ]
      const { offline, script } = await offlineScript('external-native', [
        paths.map((path, i) => toolCall(`external-write-${i}`, 'write', { path, content: 'one' })),
        paths.map((path, i) =>
          toolCall(`external-edit-${i}`, 'edit', { path, oldText: 'one', newText: 'two' })
        ),
      ])
      const { manager, attached } = await attachLeadConversation()
      const before = await lifecycle.inspect({ cwd: lead })
      const opened = await openLeadHost({ attachment: attached.effect, manager, offline })
      try {
        await opened.runtime.session.prompt('Write and edit both external fixture files.')
        await opened.runtime.session.waitForIdle()
        for (const [i, path] of paths.entries()) {
          for (const operation of ['write', 'edit']) {
            const result = toolResults(opened.runtime)(`external-${operation}-${i}`)
            assert.equal(result.isError, false, result.text)
          }
          assert.equal(readFileSync(path, 'utf8'), 'two')
        }
        assert.equal(script.calls(), 3)
        assert.equal(opened.runtime.cwd, lead)
        assert.equal(opened.host.isParked(), false)
        assert.deepEqual(await lifecycle.inspect({ cwd: lead }), before)
        assert.deepEqual(await pendingAtLead(), [])
        await Effect.runPromise(opened.host.close)
        const latePath = join(fixture, 'after-quit.txt')
        const late = await opened.runtime.session.extensionRunner.emitToolCall({
          type: 'tool_call',
          toolName: 'write',
          toolCallId: 'after-quit',
          input: { path: latePath, content: 'forbidden' },
        })
        assert.equal(late?.block, true)
        await assert.rejects(
          opened.host.writeOperations.writeFile(latePath, 'forbidden'),
          /No write permission for/
        )
        assert.ok(!existsSync(latePath))
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    'native write/edit into a sibling or nested repository, including inside the lead managed workspace, reserves that checkout and writes in place without another worktree or handoff',
    async () => {
      for (const placement of ['sibling', 'nested', 'managed-nested']) {
        const { manager, attached } = await attachLeadConversation()
        if (placement === 'managed-nested') {
          const decision = await attached.authorize({ kind: 'write' })
          assert.equal(decision.kind, 'handoff')
          if (decision.kind !== 'handoff') throw new Error('Expected managed isolation')
          await attached.handoff(decision.handoff, async () => 'confirmed')
        }
        const { cwd } = attached.binding
        const other = join(placement === 'sibling' ? fixture : cwd, `${placement}-repo`)
        mkdirSync(other)
        git(['init', '--quiet', '-b', 'main'], other)
        git(['config', 'user.email', 'host-session@example.invalid'], other)
        git(['config', 'user.name', 'host session check'], other)
        writeFileSync(join(other, 'README.md'), 'other repository\n')
        git(['add', 'README.md'], other)
        git(['commit', '--quiet', '-m', 'other fixture'], other)
        const target = join(other, 'notes', 'lead.txt')
        const { offline, script } = await offlineScript('foreign-native', [
          [toolCall('foreign-write', 'write', { path: target, content: 'one' })],
          [toolCall('foreign-edit', 'edit', { path: target, oldText: 'one', newText: 'two' })],
        ])
        if (placement === 'managed-nested')
          manager.appendMessage(
            offline.assistantMessage([{ type: 'text', text: 'isolated' }], 'stop')
          )
        const before = await lifecycle.inspect({ cwd })
        const opened = await openLeadHost({ attachment: attached.effect, manager, offline, cwd })
        try {
          await opened.runtime.session.prompt('Write and edit the file in the other repository.')
          await opened.runtime.session.waitForIdle()
          for (const id of ['foreign-write', 'foreign-edit']) {
            const result = toolResults(opened.runtime)(id)
            assert.equal(result.isError, false, result.text)
          }
          assert.equal(readFileSync(target, 'utf8'), 'two')
          assert.equal(script.calls(), 3)
          assert.equal(opened.runtime.cwd, cwd)
          assert.equal(opened.host.isParked(), false)
          assert.deepEqual(attached.binding.cwd, cwd)
          assert.deepEqual(await lifecycle.inspect({ cwd }), before)
          const views = await lifecycle.inspect({ cwd: other })
          assert.ok(
            views.every(view => view.origin === 'pre-existing'),
            `no worktree was allocated: ${JSON.stringify(views)}`
          )
          assert.ok(
            views.some(
              view =>
                view.path === other && view.reservationId !== undefined && view.taskId !== undefined
            ),
            JSON.stringify(views)
          )
          assert.deepEqual(attached.effect.delegatedCwds, [other])
        } finally {
          await opened.close()
        }
      }
    }
  )
  await claim(
    'a native artifact write requires writer admission: a bound task with another writer is refused without touching the file, and retry succeeds once that writer closes',
    async () => {
      const checkout = join(fixture, 'artifact-checkout')
      git(['worktree', 'add', '--quiet', '--detach', checkout, 'HEAD'])
      const seedManager = pi.SessionManager.create(checkout, sessionDir)
      const seed = await lifecycle.attach({
        conversation: conversationAt(seedManager),
        cwd: checkout,
      })
      const grant = await seed.authorize({ kind: 'write' })
      assert.equal(grant.kind, 'ready')
      if (grant.kind !== 'ready' || grant.grant.taskId === undefined)
        throw new Error('the fixture requires an admitted task')
      const { taskId } = grant.grant
      const selection = { taskId, workspaceId: grant.grant.workspaceId }
      await seed.close()
      const manager = pi.SessionManager.create(checkout, sessionDir)
      const attached = await lifecycle.attach({
        conversation: conversationAt(manager),
        cwd: checkout,
        selection,
      })
      const holderManager = pi.SessionManager.create(checkout, sessionDir)
      const holder = await lifecycle.attach({
        conversation: conversationAt(holderManager),
        cwd: checkout,
        selection,
      })
      const path = join(fixture, 'authority', 'artifacts', taskId, 'handoff.md')
      const steps: ScriptedContent[] = [
        [toolCall('artifact-blocked', 'write', { path, content: 'blocked bytes' })],
      ]
      const { offline, script } = await offlineScript('artifact-native', steps)
      const opened = await openLeadHost({
        attachment: attached.effect,
        manager,
        offline,
        cwd: checkout,
      })
      try {
        assert.equal((await holder.authorize({ kind: 'write' })).kind, 'ready')
        await opened.runtime.session.prompt('Write the task handoff.')
        await opened.runtime.session.waitForIdle()
        const blocked = toolResults(opened.runtime)('artifact-blocked')
        assert.equal(blocked.isError, true, blocked.text)
        assert.match(blocked.text, /cannot confirm the previous writer stopped/)
        assert.equal(existsSync(path), false, 'refused admission must not write artifact bytes')
        assert.equal(opened.runtime.cwd, checkout)
        await holder.close()
        steps[script.calls()] = [
          toolCall('artifact-retry', 'write', { path, content: 'admitted bytes' }),
        ]
        await opened.runtime.session.prompt(
          'Retry the task handoff now that its writer has closed.'
        )
        await opened.runtime.session.waitForIdle()
        const retried = toolResults(opened.runtime)('artifact-retry')
        assert.equal(retried.isError, false, retried.text)
        assert.equal(readFileSync(path, 'utf8'), 'admitted bytes')
        assert.equal(attached.binding.taskId, taskId)
        assert.equal(opened.runtime.cwd, checkout)
      } finally {
        await holder.close()
        await opened.close()
      }
    }
  )
  await claim(
    'a handoff inside a mixed tool batch ends the run: the admitted sibling read is cancelled unexecuted, Pi spends no request in the old context, and the handoff message tells the model which call was refused and which were cancelled',
    async () => {
      const { offline: mixed, script } = await offlineScript('mixed-batch', [
        [
          toolCall('mixed-read', 'read', { path: 'AGENTS.md' }),
          toolCall('mixed-bash', 'bash', { command: 'touch mixed-batch.txt' }),
        ],
        [toolCall('mixed-after', 'write', { path: 'mixed-after.txt', content: 'after\n' })],
      ])
      const { manager, attached } = await attachLeadConversation()
      const opened = await openLeadHost({ attachment: attached.effect, manager, offline: mixed })
      try {
        await opened.runtime.session.prompt('Read the guide and touch a file.')
        await waitFor(
          'the scripted turns',
          () => (script.calls() >= 3 ? true : undefined),
          IN_MEMORY_POLL
        )
        await opened.runtime.session.waitForIdle()
        const result = toolResults(opened.runtime)
        assert.equal(script.calls(), 3, 'no model request was spent in the old context')
        assert.equal(result('mixed-bash').isError, true)
        assert.match(
          result('mixed-bash').text,
          /^The call did not run: .*Dev requested a checkout switch and reports/,
          'the refused call keeps its reason'
        )
        assert.deepEqual(result('mixed-read'), { isError: true, text: 'Operation aborted' })
        assert.ok(!existsSync(join(lead, 'mixed-batch.txt')), 'the held checkout was not touched')
        assert.notEqual(
          resolve(opened.runtime.cwd),
          resolve(lead),
          'the lead left the held checkout'
        )
        assert.equal(result('mixed-after').isError, false, result('mixed-after').text)
        assert.equal(readFileSync(join(opened.runtime.cwd, 'mixed-after.txt'), 'utf8'), 'after\n')
        const entries = opened.runtime.session.sessionManager.getEntries()
        const handoffs = entries.flatMap(entry => {
          const text = handoffText(entry)
          return text === undefined ? [] : [text]
        })
        assert.equal(handoffs.length, 1)
        assert.match(
          handoffs[0] ?? '',
          /^Dev switched checkouts and ended that turn\. .*\. Current checkout: .*\. The blocked call did not run\. Check this checkout before deciding whether to retry\. Other calls of that batch reporting "Operation aborted" or "No result provided" were cancelled before running and may be issued again if still needed\.$/
        )
        const endedTurns = entries.flatMap(entry =>
          entry.type === 'message' &&
          entry.message.role === 'assistant' &&
          entry.message.stopReason !== 'toolUse' &&
          entry.message.stopReason !== 'stop'
            ? [entry.message]
            : []
        )
        assert.equal(
          endedTurns.length,
          1,
          'the ended run persisted one assistant turn, as an Escape would'
        )
        assert.match(endedTurns[0]?.errorMessage ?? '', /aborted/i)
        assert.equal(opened.host.isParked(), false, 'the host completed the switch')
        assert.deepEqual(await pendingAtLead(), [])
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    'with a UI, the first write in a checkout a paused task holds asks once before isolating: continuing runs that call in the same session and checkout for that task without sending any model message',
    async () => {
      const paused = await pausedCheckout('ask-continue')
      const script = scripted([
        [
          toolCall('ask-write', 'write', { path: 'asked.txt', content: 'continued\n' }),
          toolCall('ask-bash', 'bash', { command: 'cat draft.txt > seen.txt' }),
        ],
      ])
      const requests: string[] = []
      const model = await makeOfflineModel({
        pi,
        importFromPi,
        fixture,
        id: 'ask-continue',
        stream: parts => {
          const reply = replay(script.next)(parts)
          return (requested, context, options) => {
            requests.push(JSON.stringify(context.messages))
            return reply(requested, context, options)
          }
        },
      })
      const dialog = interactive((_title, options) => options[0])
      const opened = await openLeadHost({
        attachment: paused.attached.effect,
        manager: paused.manager,
        offline: model,
        cwd: paused.checkout,
        ui: dialog.ui,
      })
      try {
        const sessionId = opened.runtime.session.sessionManager.getSessionId()
        await opened.runtime.session.prompt('Write the file and read the draft.')
        await opened.runtime.session.waitForIdle()
        const result = toolResults(opened.runtime)
        assert.equal(result('ask-write').isError, false, result('ask-write').text)
        assert.equal(result('ask-bash').isError, false, result('ask-bash').text)
        assert.equal(readFileSync(join(paused.checkout, 'asked.txt'), 'utf8'), 'continued\n')
        assert.equal(
          readFileSync(join(paused.checkout, 'seen.txt'), 'utf8'),
          'uncommitted work\n',
          'the uncommitted files stayed with the conversation'
        )
        assert.equal(dialog.asked.length, 1, JSON.stringify(dialog.asked))
        assert.match(
          dialog.asked[0]?.title ?? '',
          /^This checkout holds a paused task on feat\/ask-continue \(1 changed file, last used 1m ago\)\. Continue it, or work separately\?$/
        )
        assert.equal(dialog.asked[0]?.options[0], CONTINUE_HERE)
        assert.equal(dialog.asked[0]?.options.length, 2)
        assert.deepEqual(shown(opened.runtime), [], 'continuing sends no dev/workspace message')
        assert.deepEqual(shownDetails(opened.runtime), [])
        assert.deepEqual(dialog.notices, [])
        assert.ok(
          !requests.some(request => request.includes('The user chose to continue it here')),
          'no join announcement reached the model'
        )
        assert.ok(!result('ask-write').text.includes(paused.taskId), result('ask-write').text)
        assert.equal(opened.runtime.cwd, paused.checkout)
        assert.equal(opened.runtime.session.sessionManager.getSessionId(), sessionId)
        assert.equal(opened.host.attachment.binding.taskId, paused.taskId)
        assert.equal(opened.host.isParked(), false)
        assert.equal(script.calls(), 2, 'the turn went on after the admitted batch')
        assert.deepEqual(handoffTexts(opened.runtime), [], 'joining records no handoff')
        assert.deepEqual(
          (await lifecycle.inspect({ cwd: paused.checkout })).map(view => view.origin),
          ['pre-existing'],
          'no worktree was allocated'
        )
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    'a second writer admitted while the question is open waits for the answer: a ! command asks nothing more, runs for the continued task, and no join message is sent',
    async () => {
      const paused = await pausedCheckout('ask-overlap')
      const { offline: model } = await offlineScript('ask-overlap', [
        [toolCall('overlap-write', 'write', { path: 'asked.txt', content: 'continued\n' })],
      ])
      const asked: string[] = []
      let answer: (() => void) | undefined
      const opened = await openLeadHost({
        attachment: paused.attached.effect,
        manager: paused.manager,
        offline: model,
        cwd: paused.checkout,
        ui: {
          select: (title, options) => {
            asked.push(title)
            if (asked.length > 1) return Promise.resolve(options[0])
            return new Promise(resolveChoice => {
              answer = () => resolveChoice(options[0])
            })
          },
          notify: () => undefined,
        },
      })
      try {
        const turn = opened.runtime.session.prompt('Write the file.')
        await waitFor(
          'the question of the tool call',
          () => (asked.length === 1 ? true : undefined),
          IN_MEMORY_POLL
        )
        let commandSettled = false
        const command = opened.runtime.session.extensionRunner
          .emitUserBash({
            type: 'user_bash',
            command: 'true',
            excludeFromContext: false,
            cwd: paused.checkout,
          })
          .finally(() => {
            commandSettled = true
          })
        await holdsFor(
          'the ! command waits for the pending answer',
          250,
          () => !commandSettled && asked.length === 1
        )
        answer?.()
        const admitted = await command
        if (admitted?.operations === undefined)
          throw new Error(`the ! command was refused: ${admitted?.result?.output}`)
        const ran = await admitted.operations.exec('true', paused.checkout, {
          onData: () => undefined,
        })
        assert.equal(ran.exitCode, 0)
        await turn
        await opened.runtime.session.waitForIdle()
        assert.equal(asked.length, 1, 'one answer admitted both writers')
        assert.equal(opened.host.attachment.binding.taskId, paused.taskId)
        assert.equal(readFileSync(join(paused.checkout, 'asked.txt'), 'utf8'), 'continued\n')
        assert.deepEqual(shown(opened.runtime), [])
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    'working separately ends the turn and moves the lead to an exact-commit worktree as an unasked isolation does; /workspace resume <task-id> is refused while a shell of the conversation is live, then moves it back onto the paused checkout without starting a model turn and records its handoff for the next one, whose write lands there unasked',
    async () => {
      const paused = await pausedCheckout('ask-separate')
      const { offline: model, script } = await offlineScript('ask-separate', [
        [toolCall('separate-write', 'write', { path: 'asked.txt', content: 'held\n' })],
        [
          toolCall('separate-shell', 'bash', {
            command: 'sleep 600 >/dev/null 2>&1 & echo $! > shell.pid',
          }),
        ],
        [{ type: 'text', text: 'isolated' }],
        [toolCall('back-write', 'write', { path: 'back.txt', content: 'back\n' })],
      ])
      const dialog = interactive((_title, options) => options[1])
      const opened = await openLeadHost({
        attachment: paused.attached.effect,
        manager: paused.manager,
        offline: model,
        cwd: paused.checkout,
        ui: dialog.ui,
      })
      let shellPid: number | undefined
      try {
        await opened.runtime.session.prompt('Write the file.')
        await waitFor(
          'the turns after the isolation',
          () => (script.calls() >= 3 ? true : undefined),
          IN_MEMORY_POLL
        )
        await opened.runtime.session.waitForIdle()
        const result = toolResults(opened.runtime)
        assert.equal(dialog.asked.length, 1, JSON.stringify(dialog.asked))
        assert.equal(result('separate-write').isError, true)
        assert.match(
          result('separate-write').text,
          /^The call did not run: Another task uses or needs.*Dev requested a checkout switch/
        )
        assert.ok(!existsSync(join(paused.checkout, 'asked.txt')), 'the paused checkout was kept')
        const isolated = opened.runtime.cwd
        assert.notEqual(resolve(isolated), resolve(paused.checkout))
        assert.equal(git(['rev-parse', 'HEAD'], isolated), paused.commit)
        assert.ok(!existsSync(join(isolated, 'draft.txt')), 'uncommitted files were not copied')
        assert.notEqual(opened.host.attachment.binding.taskId, paused.taskId)
        assert.equal(handoffTexts(opened.runtime).length, 1)
        assert.equal(result('separate-shell').isError, false, result('separate-shell').text)
        shellPid = Number(readFileSync(join(isolated, 'shell.pid'), 'utf8'))

        await opened.runtime.session.prompt(`/workspace resume ${paused.taskId}`)
        assert.match(
          shown(opened.runtime).at(-1) ?? '',
          /^The conversation was not switched: Cannot be switched while a bash command may still be running here\. Wait for it, or ask the user to stop it; work cancel stops only background runs\./
        )
        assert.equal(opened.runtime.cwd, isolated)
        assert.equal(opened.host.isParked(), false)

        process.kill(shellPid)
        shellPid = undefined
        await waitFor(
          'the resume once the shell is gone',
          async () => {
            await opened.runtime.session.prompt(`/workspace resume ${paused.taskId}`)
            await unparked(opened.host, 'the resume to settle')
            return resolve(opened.runtime.cwd) === resolve(paused.checkout) ? true : undefined
          },
          { attempts: 40, intervalMs: 250 }
        )
        assert.equal(opened.host.attachment.binding.taskId, paused.taskId)
        assert.equal(script.calls(), 3, 'the user-initiated switch started no model turn')
        assert.equal(dialog.asked.length, 1, 'an exact task id selects without a list')
        assert.match(
          handoffTexts(opened.runtime).at(-1) ?? '',
          /^The user chose \/workspace resume\. Using the selected checkout and its files\. Nothing is copied\. Current checkout: .*\.$/
        )

        await opened.runtime.session.prompt('Write the file now.')
        await opened.runtime.session.waitForIdle()
        const back = toolResults(opened.runtime)('back-write')
        assert.equal(back.isError, false, back.text)
        assert.equal(readFileSync(join(paused.checkout, 'back.txt'), 'utf8'), 'back\n')
        assert.equal(dialog.asked.length, 1, 'the resumed task writes its checkout unasked')
      } finally {
        if (shellPid !== undefined) process.kill(shellPid)
        await opened.close()
      }
    }
  )
  await claim(
    'dismissing the question blocks the call, ends the turn before the rest of its batch is asked or run and without another model request, and leaves every record unchanged; the next write asks again',
    async () => {
      const paused = await pausedCheckout('ask-dismiss')
      const { offline: model, script } = await offlineScript('ask-dismiss', [
        [
          toolCall('dismissed-write', 'write', { path: 'asked.txt', content: 'never\n' }),
          toolCall('dismissed-bash', 'bash', { command: 'touch bash.txt' }),
        ],
        [toolCall('asked-again', 'write', { path: 'asked.txt', content: 'second answer\n' })],
      ])
      const answers: (0 | undefined)[] = [undefined, 0]
      const dialog = interactive((_title, options) => {
        const index = answers.shift()
        return index === undefined ? undefined : options[index]
      })
      const before = await lifecycle.inspect({ cwd: paused.checkout })
      const opened = await openLeadHost({
        attachment: paused.attached.effect,
        manager: paused.manager,
        offline: model,
        cwd: paused.checkout,
        ui: dialog.ui,
      })
      try {
        await opened.runtime.session.prompt('Write the file and touch another.')
        await opened.runtime.session.waitForIdle()
        const result = toolResults(opened.runtime)
        assert.equal(dialog.asked.length, 1, 'the batch asked once')
        assert.equal(result('dismissed-write').isError, true)
        assert.equal(
          result('dismissed-write').text,
          'The question about the paused task in this checkout was dismissed, so the operation was not executed and nothing changed. The next write asks again.'
        )
        assert.notEqual(result('dismissed-bash').isError, false, 'the sibling call did not run')
        assert.equal(script.calls(), 1, 'the dismissal ended the turn')
        assert.ok(!existsSync(join(paused.checkout, 'asked.txt')))
        assert.ok(!existsSync(join(paused.checkout, 'bash.txt')))
        assert.equal(opened.runtime.cwd, paused.checkout)
        assert.equal(opened.host.isParked(), false)
        assert.equal(opened.host.attachment.binding.taskId, undefined)
        assert.deepEqual(await lifecycle.inspect({ cwd: paused.checkout }), before)
        assert.deepEqual(handoffTexts(opened.runtime), [])

        await opened.runtime.session.prompt('Write the file after all.')
        await opened.runtime.session.waitForIdle()
        assert.equal(dialog.asked.length, 2, 'the next write asked again')
        const second = toolResults(opened.runtime)('asked-again')
        assert.equal(second.isError, false, second.text)
        assert.equal(readFileSync(join(paused.checkout, 'asked.txt'), 'utf8'), 'second answer\n')
        assert.equal(opened.host.attachment.binding.taskId, paused.taskId)
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    'without a UI nothing is asked: the first write in a checkout a paused task holds isolates as before',
    async () => {
      const paused = await pausedCheckout('ask-headless')
      const { offline: model, script } = await offlineScript('ask-headless', [
        [toolCall('headless-write', 'write', { path: 'asked.txt', content: 'isolated\n' })],
      ])
      const opened = await openLeadHost({
        attachment: paused.attached.effect,
        manager: paused.manager,
        offline: model,
        cwd: paused.checkout,
      })
      try {
        await opened.runtime.session.prompt('Write the file.')
        await waitFor(
          'the turn after the isolation',
          () => (script.calls() >= 2 ? true : undefined),
          IN_MEMORY_POLL
        )
        await opened.runtime.session.waitForIdle()
        const refused = toolResults(opened.runtime)('headless-write')
        assert.equal(refused.isError, true)
        assert.match(
          refused.text,
          /^The call did not run: Another task uses or needs.*Dev requested a checkout switch/
        )
        assert.doesNotMatch(refused.text, INTERNAL, 'the switch refusal uses outward wording')
        assert.notEqual(resolve(opened.runtime.cwd), resolve(paused.checkout))
        assert.ok(!existsSync(join(paused.checkout, 'asked.txt')))
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    '/workspace resume lists the paused work of the repository with its branch; dismissing the list changes nothing, and a choice moves the conversation onto it without a model turn',
    async () => {
      const paused = await pausedCheckout('ask-list')
      const { offline: model, script } = await offlineScript('ask-list', [])
      const answers: (0 | undefined)[] = [undefined, 0]
      const dialog = interactive((_title, options) => {
        const index = answers.shift()
        return index === undefined ? undefined : options[index]
      })
      const opened = await openLeadHost({
        attachment: paused.attached.effect,
        manager: paused.manager,
        offline: model,
        cwd: paused.checkout,
        ui: dialog.ui,
      })
      try {
        await opened.runtime.session.prompt('/workspace resume')
        assert.equal(dialog.asked.length, 1)
        assert.equal(dialog.asked[0]?.title, RESUME_LIST)
        assert.deepEqual(dialog.asked[0]?.options, [
          `feat/ask-list · 1m ago · ${paused.checkout} · task ${paused.taskId}`,
        ])
        assert.equal(opened.host.isParked(), false)
        assert.equal(opened.host.attachment.binding.taskId, undefined)
        assert.deepEqual(shown(opened.runtime), [], 'a dismissed list says nothing')

        await opened.runtime.session.prompt('/workspace resume')
        await waitFor(
          'the switch onto the chosen workspace',
          () => (opened.host.attachment.binding.taskId === paused.taskId ? true : undefined),
          IN_MEMORY_POLL
        )
        await unparked(opened.host, 'the resume to settle')
        assert.equal(opened.runtime.cwd, paused.checkout)
        assert.equal(script.calls(), 0, 'no model turn started')
        assert.equal(handoffTexts(opened.runtime).length, 1)

        await opened.runtime.session.prompt(`/workspace resume ${paused.taskId}`)
        assert.equal(
          shown(opened.runtime).at(-1),
          `This conversation already works for task ${paused.taskId} in ${paused.checkout}.`
        )
        await opened.runtime.session.prompt('/workspace resume not-a-task')
        assert.match(
          shown(opened.runtime).at(-1) ?? '',
          /^Task must be an ID or at least 6 hex characters/
        )
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    'a /workspace resume cancelled before Pi replaces a conversation that has no message yet leaves that conversation as it was: no session file is written, its first prompt is saved and answered in the same conversation, and a later resume still switches',
    async () => {
      const paused = await pausedCheckout('ask-cancel')
      const { offline: model, script } = await offlineScript('ask-cancel', [
        [{ type: 'text', text: 'answered in place' }],
      ])
      let cancelNext = true
      const dialog = interactive(() => undefined)
      const opened = await openLeadHost({
        attachment: paused.attached.effect,
        manager: paused.manager,
        offline: model,
        cwd: paused.checkout,
        ui: dialog.ui,
        extensions: [
          {
            name: 'test:cancel-switch',
            factory: api => {
              api.on('session_before_switch', () => {
                if (!cancelNext) return undefined
                cancelNext = false
                return { cancel: true }
              })
            },
          },
        ],
      })
      try {
        const { sessionFile, sessionId } = conversationAt(paused.manager)
        assert.ok(!existsSync(sessionFile), 'Pi has not written the conversation yet')
        await opened.runtime.session.prompt(`/workspace resume ${paused.taskId}`)
        await waitFor(
          'the cancelled switch to be reported',
          () =>
            dialog.notices.includes('Checkout switch cancelled. Still using the previous checkout.')
              ? true
              : undefined,
          IN_MEMORY_POLL
        )
        assert.equal(opened.host.isParked(), false)
        assert.equal(opened.host.attachment.binding.taskId, undefined)
        assert.equal(opened.runtime.cwd, paused.checkout)
        assert.ok(!existsSync(sessionFile), 'a cancelled switch wrote no session file')

        await opened.runtime.session.prompt('Answer in place.')
        await opened.runtime.session.waitForIdle()
        assert.equal(script.calls(), 1, 'the prompt reached the model')
        assert.equal(opened.runtime.session.sessionManager.getSessionId(), sessionId)
        const saved = readFileSync(sessionFile, 'utf8')
        assert.ok(saved.includes('Answer in place.') && saved.includes('answered in place'), saved)
        assert.equal(decodeHeader(saved.split('\n')[0] ?? '{}').id, sessionId)

        await opened.runtime.session.prompt(`/workspace resume ${paused.taskId}`)
        await waitFor(
          'the switch once nothing cancels it',
          () => (opened.host.attachment.binding.taskId === paused.taskId ? true : undefined),
          IN_MEMORY_POLL
        )
        await unparked(opened.host, 'the resume to settle')
        assert.equal(opened.runtime.session.sessionManager.getSessionId(), sessionId)
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    'a resume the model requested through the workspace tool and Pi then cancels is reported only as requested: no switch is announced, the conversation keeps its checkout and its tools work again',
    async () => {
      const paused = await pausedCheckout('tool-resume-cancel')
      const { offline: model, script } = await offlineScript('tool-resume-cancel', [
        [toolCall('tool-resume', 'workspace', { action: 'resume', taskId: paused.taskId })],
        [{ type: 'text', text: 'not reached' }],
      ])
      const dialog = interactive(() => undefined)
      const { manager, attached } = await attachLeadConversation()
      const opened = await openLeadHost({
        attachment: attached.effect,
        manager,
        offline: model,
        ui: dialog.ui,
        extensions: [
          {
            name: 'test:cancel-switch',
            factory: api => {
              api.on('session_before_switch', () => ({ cancel: true }))
            },
          },
        ],
      })
      try {
        await opened.runtime.session.prompt('Resume the paused task.')
        await opened.runtime.session.waitForIdle()
        await waitFor(
          'the cancelled switch to be reported',
          () =>
            dialog.notices.includes('Checkout switch cancelled. Still using the previous checkout.')
              ? true
              : undefined,
          IN_MEMORY_POLL
        )
        const reply = toolResults(opened.runtime)('tool-resume')
        assert.equal(reply.isError, false, reply.text)
        assert.match(reply.text, /"resumed":"requested"/)
        assert.ok(
          reply.text.includes(
            'Dev requested a checkout switch and reports where this conversation works if it completes.'
          ),
          reply.text
        )
        assert.equal(script.calls(), 1, 'the requested switch ended the turn')
        assert.deepEqual(handoffTexts(opened.runtime), [], 'no completed switch is announced')
        assert.equal(opened.host.isParked(), false)
        assert.equal(resolve(opened.runtime.cwd), resolve(lead))
        assert.equal(opened.host.attachment.binding.taskId, attached.binding.taskId)
        const read = await opened.runtime.session.extensionRunner.emitToolCall({
          type: 'tool_call',
          toolName: 'read',
          toolCallId: 'after-cancel',
          input: { path: join(lead, 'README.md') },
        })
        assert.equal(read?.block, undefined, 'a later read is admitted')
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    'a conversation with no message yet keeps, across /workspace resume, the entries extensions append while Pi replaces the session: the replacement and a fresh reopen of its file both hold them',
    async () => {
      const paused = await pausedCheckout('ask-entries')
      const { offline: model } = await offlineScript('ask-entries', [])
      const dialog = interactive(() => undefined)
      const opened = await openLeadHost({
        attachment: paused.attached.effect,
        manager: paused.manager,
        offline: model,
        cwd: paused.checkout,
        ui: dialog.ui,
        extensions: [
          {
            name: 'test:lifecycle-entries',
            factory: api => {
              api.on('session_before_switch', () => {
                api.appendEntry('test/lifecycle', { at: 'before-switch' })
              })
              api.on('session_shutdown', event => {
                if (event.reason !== 'quit') api.appendEntry('test/lifecycle', { at: 'shutdown' })
              })
            },
          },
        ],
      })
      try {
        const { sessionFile, sessionId } = conversationAt(paused.manager)
        await opened.runtime.session.prompt(`/workspace resume ${paused.taskId}`)
        await waitFor(
          'the switch onto the paused task',
          () => (opened.host.attachment.binding.taskId === paused.taskId ? true : undefined),
          IN_MEMORY_POLL
        )
        await unparked(opened.host, 'the resume to settle')
        const expected = [{ at: 'before-switch' }, { at: 'shutdown' }]
        assert.equal(opened.runtime.session.sessionManager.getSessionId(), sessionId)
        assert.deepEqual(lifecycleEntries(opened.runtime.session.sessionManager), expected)
        const reopened = pi.SessionManager.open(sessionFile, sessionDir)
        assert.equal(reopened.getSessionId(), sessionId)
        assert.deepEqual(lifecycleEntries(reopened), expected)
      } finally {
        await opened.close()
      }
    }
  )
  await claim(
    'a conversation with no message yet whose file cannot be reopened during /workspace resume fails the switch: the file written for it is removed again, and the session stays parked with the handoff reported unresolved',
    async () => {
      const paused = await pausedCheckout('ask-unwritable')
      const { offline: model } = await offlineScript('ask-unwritable', [])
      const dialog = interactive(() => undefined)
      const { sessionFile } = conversationAt(paused.manager)
      let written = false
      const opened = await openLeadHost({
        attachment: paused.attached.effect,
        manager: paused.manager,
        offline: model,
        cwd: paused.checkout,
        ui: dialog.ui,
        reopening: file => {
          if (resolve(file) !== resolve(sessionFile)) return
          written = existsSync(sessionFile)
          throw new Error('reopen refused by the probe')
        },
      })
      const output = mock.method(process.stderr, 'write')
      const reported = () => output.mock.calls.map(call => String(call.arguments[0])).join('')
      try {
        await opened.runtime.session.prompt(`/workspace resume ${paused.taskId}`)
        await waitFor(
          'the failed switch to be reported',
          () =>
            reported().includes(
              'Dev cannot confirm the switch finished. Checkout access is blocked.'
            )
              ? true
              : undefined,
          IN_MEMORY_POLL
        )
        assert.ok(written, 'the file existed when Pi was asked to reopen it')
        assert.ok(!existsSync(sessionFile), 'the file written for the switch was removed')
        assert.equal(opened.host.isParked(), true)
        assert.match(
          opened.host.blockedAccess('nothing ran'),
          /^Checkout access is blocked because dev cannot confirm an earlier checkout switch or session change/,
          'the failed switch is unconfirmed, not one to wait for'
        )
      } finally {
        output.mock.restore()
        await opened.close()
      }
    }
  )
  await claim(
    '/workspace resume <task-id> for a task retaining several workspaces lists them most recently used first, whatever their identifiers',
    async () => {
      const paused = await pausedCheckout('ask-order')
      const resumeIn = async (workspaceId: WorkspaceId) => {
        await clockAdvanced()
        const toucher = await lifecycle.attach({
          conversation: conversationAt(pi.SessionManager.create(paused.checkout, sessionDir)),
          cwd: paused.checkout,
          selection: { taskId: paused.taskId, workspaceId },
        })
        assert.equal((await toucher.authorize({ kind: 'write' })).kind, 'ready')
        await toucher.close()
      }
      const checkoutWorkspace = paused.attached.binding.workspaceId
      const owner = await lifecycle.attach({
        conversation: conversationAt(pi.SessionManager.create(paused.checkout, sessionDir)),
        cwd: paused.checkout,
        selection: { taskId: paused.taskId, workspaceId: checkoutWorkspace },
      })
      const child = await owner.authorize({ kind: 'delegated-write' })
      await owner.close()
      if (child.kind !== 'ready') throw new Error('the fixture requires a second workspace')
      assert.equal(child.grant.taskId, paused.taskId)
      const { offline: model } = await offlineScript('ask-order', [])
      const dialog = interactive(() => undefined)
      const opened = await openLeadHost({
        attachment: paused.attached.effect,
        manager: paused.manager,
        offline: model,
        cwd: paused.checkout,
        ui: dialog.ui,
      })
      try {
        const offeredPaths = async () => {
          await opened.runtime.session.prompt(`/workspace resume ${paused.taskId}`)
          return (dialog.asked.at(-1)?.options ?? []).map(option =>
            option.includes(` · ${child.grant.checkout} · `) ? 'worktree' : 'checkout'
          )
        }
        await resumeIn(checkoutWorkspace)
        assert.deepEqual(await offeredPaths(), ['checkout', 'worktree'])
        await resumeIn(child.grant.workspaceId)
        assert.deepEqual(await offeredPaths(), ['worktree', 'checkout'])
        assert.equal(dialog.asked.length, 2)
        assert.ok(dialog.asked.every(question => question.title === RESUME_LIST))
      } finally {
        await opened.close()
      }
    }
  )
  const { script: lead1, offline } = await offlineScript('host-session', [
    [workProcess],
    [
      toolCall('read-after', 'read', { path: 'AGENTS.md' }),
      toolCall('write-after', 'write', { path: 'after.txt', content: 'after the handoff\n' }),
    ],
  ])
  const { manager, attached } = await attachLeadConversation()
  const parking: boolean[] = []
  const opened = await openLeadHost({
    attachment: attached.effect,
    manager,
    offline,
    onParkingChange: () => parking.push(opened.host.isParked()),
  })
  const { host, runtime } = opened
  const result = toolResults(runtime)
  await runtime.session.prompt('Run the tests in the background.')
  await waitFor('the scripted turns', () => (lead1.calls() >= 3 ? true : undefined), IN_MEMORY_POLL)
  await runtime.session.waitForIdle()

  await claim(
    'a work process refused in a checkout another task holds hands its handoff to the host, which moves the lead to an exact-commit managed worktree instead of leaving it parked',
    async () => {
      assert.equal(result('work-process').isError, true)
      assert.match(
        result('work-process').text,
        /^Dev must switch checkouts first: Another task uses or needs the requested checkout/
      )
      assert.notEqual(resolve(runtime.cwd), resolve(lead), 'the lead left the held checkout')
      assert.equal(git(['rev-parse', 'HEAD'], runtime.cwd), leadCommit)
      assert.equal(host.isParked(), false, 'the host completed the switch')
      assert.deepEqual(await pendingAtLead(), [], 'no switch is left pending')
    }
  )
  await claim('the host notifies each time it parks and each time it stops being parked', () => {
    assert.equal(parking[0], true, 'parking for the switch was not notified')
    assert.equal(parking.at(-1), false, 'the completed switch was not notified')
    assert.ok(
      parking.every((state, index) => index === 0 || state !== parking[index - 1]),
      `a notification without a change: ${JSON.stringify(parking)}`
    )
  })
  await claim(
    'the refused work call ends the batch as an error, so Pi makes no request in the old context: the next one reads and writes in the managed worktree',
    () => {
      assert.equal(lead1.calls(), 3, 'no model request was spent in the old context')
      assert.equal(result('read-after').isError, false, result('read-after').text)
      assert.equal(result('write-after').isError, false, result('write-after').text)
      assert.equal(readFileSync(join(runtime.cwd, 'after.txt'), 'utf8'), 'after the handoff\n')
      assert.ok(!existsSync(join(lead, 'after.txt')), 'the held checkout was not written')
    }
  )
  await claim(
    'a fork after the handoff continues in the managed worktree the conversation moved to, not the checkout its copied header names',
    async () => {
      const managedCwd = runtime.cwd
      const parentId = runtime.session.sessionManager.getSessionId()
      const leaf = runtime.session.sessionManager.getLeafId()
      if (leaf === null) throw new Error('The rebound conversation has no leaf to fork')
      assert.equal((await runtime.fork(leaf, { position: 'at' })).cancelled, false)
      assert.notEqual(runtime.session.sessionManager.getSessionId(), parentId)
      assert.equal(resolve(runtime.cwd), resolve(managedCwd))
      assert.equal(resolve(host.attachment.binding.cwd), resolve(managedCwd))
    }
  )
  await claim(
    'resuming a dangling link in the session directory is cancelled and keeps the current session',
    async () => {
      const current = runtime.session.sessionManager.getSessionId()
      const dangling = join(sessionDir, 'dangling.jsonl')
      symlinkSync(join(fixture, 'nowhere.jsonl'), dangling)
      assert.deepEqual(await runtime.switchSession(dangling), { cancelled: true })
      assert.equal(runtime.session.sessionManager.getSessionId(), current)
      assert.equal(host.isParked(), false)
    }
  )
  await claim(
    'a conversation whose header names a parent that does not exist here, such as a fork copied from another machine, can be resumed',
    async () => {
      const stored = storedConversation(offline, lead)
      orphanFork(stored.file)
      assert.deepEqual(await runtime.switchSession(stored.file), { cancelled: false })
      assert.equal(host.attachment.binding.conversation.sessionId, stored.manager.getSessionId())
      await unparked(host, 'the host to leave the parked state')
    }
  )
  await opened.close()
  await claim(
    'dev starts on a conversation whose header names a parent that does not exist here',
    async () => {
      const stored = storedConversation(offline, lead)
      orphanFork(stored.file)
      const reopened = pi.SessionManager.open(stored.file, sessionDir)
      const orphan = await lifecycle.attach({ conversation: conversationAt(reopened), cwd: lead })
      const started = await openLeadHost({
        attachment: orphan.effect,
        manager: reopened,
        offline,
      })
      try {
        assert.equal(started.runtime.session.sessionManager.getSessionId(), reopened.getSessionId())
        assert.equal(started.host.isParked(), false)
      } finally {
        await started.close()
      }
    }
  )

  const stored = storedConversation(offline, lead)
  const respelledFile = join(fixture, 'SESSIONS', basename(stored.file).toUpperCase())
  if (existsSync(respelledFile))
    await claim(
      'on a volume that ignores case, dev opened on another spelling of a conversation file and data home attaches it once, and /resume of either spelling reports it already active',
      async () => {
        const respelledHome = join(fixture, 'DATA')
        const respelledManager = pi.SessionManager.open(respelledFile, sessionDir)
        const respelled = await lifecycle.attach({
          conversation: {
            sessionId: respelledManager.getSessionId(),
            sessionFile: respelledFile,
            dataHome: respelledHome,
          },
          cwd: lead,
        })
        let attaches = 0
        const counting = overriding(lifecycle.effect, {
          attach: input => {
            attaches += 1
            return lifecycle.effect.attach(input)
          },
        })
        const spelled = await openLeadHost({
          attachment: respelled.effect,
          manager: respelledManager,
          offline,
          lifecycle: counting,
          dataHome: respelledHome,
        })
        try {
          assert.equal(attaches, 0, 'the runtime kept the attachment dev opened')
          for (const spelling of [stored.file, respelledFile])
            assert.deepEqual(
              await spelled.runtime.switchSession(spelling),
              { cancelled: true },
              spelling
            )
          assert.equal(attaches, 0, 'neither spelling attached the conversation again')
          assert.equal(
            spelled.runtime.session.sessionManager.getSessionId(),
            respelledManager.getSessionId()
          )
        } finally {
          await spelled.close()
        }
      }
    )

  for (const [replacement, order, withdrawalDelayMs] of [
    ['new', 'before', 0],
    ['resume', 'before', 0],
    ['resume', 'after', 0],
    ['new', 'before', 1500],
  ] as const)
    await claim(
      `a /${replacement} that starts ${order} a contended work call's admission request withdraws the handoff${withdrawalDelayMs > 0 ? ' even when the withdrawal outlasts the replacement' : ''} and tells the old conversation why no switch was requested: the next session stays usable and the old conversation can be resumed`,
      async () => {
        const { script: steps, offline: racing } = await offlineScript(
          `host-session-${replacement}-${order}-${withdrawalDelayMs}`,
          [[workProcess]]
        )
        const other = storedConversation(racing, lead)
        const {
          manager: raceManager,
          conversation: raceConversation,
          attached: raced,
        } = await attachLeadConversation()
        let started: Promise<unknown> | undefined
        let runtimeRef: Pi.AgentSessionRuntime | undefined
        const replacements = {
          new: () => runtimeRef?.newSession(),
          resume: () => runtimeRef?.switchSession(other.file),
        }
        const racingAdmission = {
          before: (authorizing: Effect.Effect<WorkspaceAuthorization, WorkspaceError>) =>
            Effect.sync(() => {
              started = replacements[replacement]()
            }).pipe(Effect.andThen(authorizing.pipe(Effect.delay(150)))),
          after: (authorizing: Effect.Effect<WorkspaceAuthorization, WorkspaceError>) =>
            Effect.promise(async () => {
              const admitted = Effect.runPromise(authorizing)
              await Promise.resolve()
              started = replacements[replacement]()
              return admitted
            }),
        }
        const authorize: WorkspaceAttachment['authorize'] = operation =>
          started === undefined && operation.kind === 'write'
            ? racingAdmission[order](raced.effect.authorize(operation))
            : raced.effect.authorize(operation)

        const slowWithdrawal: WorkspaceAttachment['handoff'] = (transition, replace) =>
          raced.effect.handoff(transition, replace).pipe(Effect.delay(withdrawalDelayMs))
        const race = await openLeadHost({
          attachment: overriding(
            raced.effect,
            withdrawalDelayMs > 0 ? { authorize, handoff: slowWithdrawal } : { authorize }
          ),
          manager: raceManager,
          offline: racing,
        })
        runtimeRef = race.runtime
        try {
          await race.runtime.session.prompt('Run the tests in the background.')
          await waitFor(
            'the replacement to start',
            () => (started === undefined ? undefined : true),
            IN_MEMORY_POLL
          )
          const replacing = started
          assert.ok(replacing)
          assert.deepEqual(await within(replacing, 20000, 'the replacement'), { cancelled: false })
          await unparked(race.host, 'the next session to leave the parked state')
          const refused = resultsIn(
            pi.SessionManager.open(raceConversation.sessionFile, sessionDir)
          )('work-process')
          assert.equal(refused.isError, true, refused.text)
          assert.ok(
            [switchNotRequested('busy'), switchNotRequested('changed')].some(reason =>
              refused.text.endsWith(` No work started. ${reason}`)
            ),
            `the old conversation reads why no switch was requested: ${refused.text}`
          )
          assert.equal(classifyError('work', refused.text), 'blocked', refused.text)
          const before = steps.calls()
          await race.runtime.session.prompt('Are you there?')
          await race.runtime.session.waitForIdle()
          assert.ok(steps.calls() > before, 'a prompt in the next session reaches the model')
          assert.deepEqual(await pendingAtLead(), [], 'the withdrawn switch is not left pending')
          const resumed = await lifecycle.attach({ conversation: raceConversation, cwd: lead })
          assert.equal(resolve(resumed.binding.cwd), resolve(lead))
          await resumed.close()
        } finally {
          await race.close()
        }
      }
    )

  await claim(
    'a /new from a conversation with a task keeps that task, checkout and subdirectory without sweeping, even with a concurrent reader or modified files, and admits the next write without asking or isolating',
    async () => {
      const fresh = join(fixture, 'fresh')
      const subdir = join(fresh, 'packages', 'app')
      mkdirSync(join(fresh, 'scratch'), { recursive: true })
      mkdirSync(subdir, { recursive: true })
      git(['init', '--quiet', '-b', 'main'], fresh)
      git(['config', 'user.email', 'host-session@example.invalid'], fresh)
      git(['config', 'user.name', 'host session check'], fresh)
      writeFileSync(join(fresh, 'AGENTS.md'), 'fresh checkout\n')
      writeFileSync(join(fresh, '.gitignore'), 'scratch/\n')
      writeFileSync(join(subdir, 'index.ts'), 'export const value = 1\n')
      git(['add', 'AGENTS.md', '.gitignore', 'packages/app/index.ts'], fresh)
      git(['commit', '--quiet', '-m', 'fresh fixture'], fresh)
      const scratchWrite = (id: string) =>
        toolCall(id, 'write', { path: join(fresh, 'scratch', `${id}.txt`), content: id })
      const { offline: freshModel, script: freshScript } = await offlineScript(
        'host-session-new-continue',
        [
          [scratchWrite('first-write')],
          [{ type: 'text', text: 'done' }],
          [scratchWrite('next-write')],
          [{ type: 'text', text: 'done' }],
          [scratchWrite('modified-write')],
          [{ type: 'text', text: 'done' }],
        ]
      )
      const dialog = interactive((_title, options) => options[0])
      const freshManager = pi.SessionManager.create(subdir, sessionDir)
      const freshAttached = await lifecycle.attach({
        conversation: conversationAt(freshManager),
        cwd: subdir,
      })
      const freshHost = await openLeadHost({
        attachment: freshAttached.effect,
        manager: freshManager,
        offline: freshModel,
        cwd: subdir,
        ui: dialog.ui,
      })
      const readerManager = pi.SessionManager.create(fresh, sessionDir)
      const concurrentReader = await lifecycle.attach({
        conversation: conversationAt(readerManager),
        cwd: fresh,
      })
      const checkoutView = async () =>
        (await lifecycle.inspect({ cwd: fresh })).find(
          view => resolve(view.path) === resolve(fresh)
        )
      const output = mock.method(process.stderr, 'write')
      const stderrText = () => output.mock.calls.map(call => String(call.arguments[0])).join('')
      const sessionId = () => freshHost.runtime.session.sessionManager.getSessionId()
      const replace = async (what: string) => {
        const previous = sessionId()
        assert.deepEqual(await within(freshHost.runtime.newSession(), 20000, what), {
          cancelled: false,
        })
        await unparked(freshHost.host, `${what} to leave the parked state`)
        assert.notEqual(sessionId(), previous, `${what} started a new conversation`)
      }
      try {
        await freshHost.runtime.session.prompt('Write a scratch file.')
        await freshHost.runtime.session.waitForIdle()
        const first = toolResults(freshHost.runtime)('first-write')
        assert.equal(first.isError, false, first.text)
        const firstTask = (await checkoutView())?.taskId
        assert.ok(firstTask !== undefined, 'the first conversation reserves the checkout')
        assert.equal((await concurrentReader.authorize({ kind: 'read' })).kind, 'ready')

        await replace('the first /new')
        assert.equal(freshHost.host.attachment.binding.taskId, firstTask)
        assert.equal(
          freshHost.host.attachment.binding.workspaceId,
          freshAttached.binding.workspaceId
        )
        assert.equal(resolve(freshHost.host.attachment.binding.cwd), resolve(subdir))
        assert.equal(resolve(freshHost.runtime.cwd), resolve(subdir))
        assert.ok(!stderrText().includes('Automatic cleanup'), stderrText())
        assert.deepEqual(shown(freshHost.runtime), [], 'no receipt or join message is sent')

        await freshHost.runtime.session.prompt('Write another scratch file.')
        await freshHost.runtime.session.waitForIdle()
        const next = toolResults(freshHost.runtime)('next-write')
        assert.equal(next.isError, false, next.text)
        assert.equal(dialog.asked.length, 0, 'continuing via /new asks no question')
        assert.equal(resolve(freshHost.host.attachment.binding.cwd), resolve(subdir))
        assert.equal((await checkoutView())?.taskId, firstTask)
        assert.equal(freshScript.calls(), 4, 'each prompt reached the model once per turn')

        writeFileSync(join(fresh, 'AGENTS.md'), 'modified before the next /new\n')
        await replace('the second /new')
        assert.equal(freshHost.host.attachment.binding.taskId, firstTask)
        assert.equal(resolve(freshHost.host.attachment.binding.cwd), resolve(subdir))
        assert.ok(!stderrText().includes('Automatic cleanup'), stderrText())
        await freshHost.runtime.session.prompt('Write one more scratch file.')
        await freshHost.runtime.session.waitForIdle()
        const modified = toolResults(freshHost.runtime)('modified-write')
        assert.equal(modified.isError, false, modified.text)
        assert.equal(dialog.asked.length, 0)
        assert.equal(resolve(freshHost.host.attachment.binding.cwd), resolve(subdir))
        assert.equal((await checkoutView())?.taskId, firstTask)
        assert.equal(
          readFileSync(join(fresh, 'AGENTS.md'), 'utf8'),
          'modified before the next /new\n'
        )
      } finally {
        output.mock.restore()
        await concurrentReader.close()
        await freshHost.close()
      }
    }
  )

  const makeNewRepo = (name: string) => {
    const dir = join(fixture, name)
    mkdirSync(dir, { recursive: true })
    git(['init', '--quiet', '-b', 'main'], dir)
    git(['config', 'user.email', 'host-session@example.invalid'], dir)
    git(['config', 'user.name', 'host session check'], dir)
    writeFileSync(join(dir, 'AGENTS.md'), `${name}\n`)
    git(['add', 'AGENTS.md'], dir)
    git(['commit', '--quiet', '-m', `${name} fixture`], dir)
    return dir
  }

  const openNewHost = async (input: {
    readonly id: string
    readonly cwd: string
    readonly steps: readonly ScriptedContent[]
    readonly selection?: { readonly taskId: WorkspaceId; readonly workspaceId: WorkspaceId }
    readonly ui?: Partial<Pi.ExtensionUIContext>
  }) => {
    const { script, offline: model } = await offlineScript(input.id, input.steps)
    const sessionManager = pi.SessionManager.create(input.cwd, sessionDir)
    const sessionAttached = await lifecycle.attach({
      conversation: conversationAt(sessionManager),
      cwd: input.cwd,
      ...(input.selection === undefined ? {} : { selection: input.selection }),
    })
    const openedHost = await openLeadHost({
      attachment: sessionAttached.effect,
      manager: sessionManager,
      offline: model,
      cwd: input.cwd,
      ...(input.ui === undefined ? {} : { ui: input.ui }),
    })
    return { ...openedHost, attached: sessionAttached, script }
  }

  await claim(
    'a finished managed worktree is not removed at /new and is still swept at quit, and foreign delegatedCwds from before /new remain tracked on the host',
    async () => {
      const repo = makeNewRepo('finished-managed')
      const foreign = makeNewRepo('foreign-before-new')
      const blocker = await lifecycle.attach({
        conversation: conversationAt(pi.SessionManager.create(repo, sessionDir)),
        cwd: repo,
      })
      assert.equal((await blocker.authorize({ kind: 'write' })).kind, 'ready')
      const managedHost = await openNewHost({
        id: 'host-session-new-managed',
        cwd: repo,
        steps: [
          [toolCall('isolate-write', 'write', { path: 'temp.txt', content: 'temp\n' })],
          [
            toolCall('foreign-write', 'write', {
              path: join(foreign, 'note.txt'),
              content: 'hi\n',
            }),
          ],
          [{ type: 'text', text: 'done' }],
        ],
      })
      try {
        await managedHost.runtime.session.prompt('Write in repo.')
        await unparked(managedHost.host, 'isolation handoff to finish', {
          attempts: 80,
          intervalMs: 100,
        })
        await waitFor(
          'foreign write turn after isolation',
          () => (managedHost.script.calls() >= 3 ? true : undefined),
          IN_MEMORY_POLL
        )
        await managedHost.runtime.session.waitForIdle()
        const managedPath = managedHost.host.attachment.binding.cwd
        const managedWorkspaceId = managedHost.host.attachment.binding.workspaceId
        const managedTaskId = managedHost.host.attachment.binding.taskId
        assert.notEqual(resolve(managedPath), resolve(repo))
        assert.ok(managedTaskId !== undefined)
        assert.equal(readFileSync(join(foreign, 'note.txt'), 'utf8'), 'hi\n')
        assert.ok(
          managedHost.host.delegatedCwds.some(path => resolve(path) === resolve(foreign)),
          'foreign write recorded delegatedCwd before /new'
        )

        rmSync(join(managedPath, 'temp.txt'), { force: true })
        assert.deepEqual(await within(managedHost.runtime.newSession(), 20000, 'managed /new'), {
          cancelled: false,
        })
        await unparked(managedHost.host, 'managed /new to settle')
        assert.equal(existsSync(managedPath), true, 'finished worktree is kept across /new')
        assert.equal(managedHost.host.attachment.binding.taskId, managedTaskId)
        assert.equal(managedHost.host.attachment.binding.workspaceId, managedWorkspaceId)
        assert.ok(
          managedHost.host.delegatedCwds.some(path => resolve(path) === resolve(foreign)),
          'foreign delegatedCwd survives /new for quit sweep'
        )

        const { binding } = managedHost.host.attachment
        const { delegatedCwds } = managedHost.host
        await managedHost.close()
        const receipt = await lifecycle.sweep({
          moment: 'quit',
          anchorWorkspaceId: binding.workspaceId,
          delegatedCwds: [...delegatedCwds],
          occupiedPaths: [binding.conversation.sessionFile],
        })
        const removed = receipt.rows.find(
          row => row.kind === 'workspace' && row.workspaceId === managedWorkspaceId
        )
        assert.equal(removed?.kind === 'workspace' ? removed.outcome : undefined, 'removed')
        assert.equal(existsSync(managedPath), false, 'quit sweep removes the finished worktree')
        const foreignSwept = receipt.rows.find(
          row => row.kind === 'workspace' && resolve(row.path) === resolve(foreign)
        )
        assert.ok(
          foreignSwept !== undefined,
          'quit sweep includes foreign repositories touched before /new'
        )
      } finally {
        await managedHost.close()
        await blocker.close()
      }
    }
  )

  await claim(
    'a /new from a conversation that never wrote starts a new conversation without a task and shows no receipt',
    async () => {
      const idleRepo = makeNewRepo('idle-new')
      const idleHost = await openNewHost({
        id: 'host-session-new-idle',
        cwd: idleRepo,
        steps: [],
      })
      const output = mock.method(process.stderr, 'write')
      try {
        const previous = idleHost.runtime.session.sessionManager.getSessionId()
        assert.equal(idleHost.host.attachment.binding.taskId, undefined)
        assert.deepEqual(await within(idleHost.runtime.newSession(), 20000, 'idle /new'), {
          cancelled: false,
        })
        await unparked(idleHost.host, 'idle /new to settle')
        assert.notEqual(idleHost.runtime.session.sessionManager.getSessionId(), previous)
        assert.equal(idleHost.host.attachment.binding.taskId, undefined)
        assert.equal(resolve(idleHost.host.attachment.binding.cwd), resolve(idleRepo))
        const printed = output.mock.calls.map(call => String(call.arguments[0])).join('')
        assert.ok(!printed.includes('Automatic cleanup'), printed)
      } finally {
        output.mock.restore()
        await idleHost.close()
      }
    }
  )

  await claim(
    'a /new from a deleted subdirectory inside an intact checkout falls back to the checkout root and keeps the current task usable',
    async () => {
      const repo = makeNewRepo('new-deleted-subdir')
      const subdir = join(repo, 'packages', 'api')
      mkdirSync(subdir, { recursive: true })
      const subdirHost = await openNewHost({
        id: 'host-session-new-deleted-subdir',
        cwd: subdir,
        steps: [
          [toolCall('sub-write', 'write', { path: 'first.txt', content: 'first\n' })],
          [{ type: 'text', text: 'wrote first' }],
          [toolCall('root-write', 'write', { path: 'root.txt', content: 'root\n' })],
          [{ type: 'text', text: 'wrote root' }],
        ],
      })
      try {
        await subdirHost.runtime.session.prompt('Write first.txt in the subdirectory.')
        await subdirHost.runtime.session.waitForIdle()
        const first = toolResults(subdirHost.runtime)('sub-write')
        assert.equal(first.isError, false, first.text)
        const { taskId, workspaceId } = subdirHost.host.attachment.binding
        assert.ok(taskId !== undefined)
        const sessionBefore = subdirHost.runtime.session.sessionManager.getSessionId()

        rmSync(subdir, { recursive: true, force: true })
        assert.deepEqual(
          await within(subdirHost.runtime.newSession(), 20000, 'deleted-subdir /new'),
          {
            cancelled: false,
          }
        )
        await unparked(subdirHost.host, 'deleted-subdir /new to settle')
        assert.notEqual(subdirHost.runtime.session.sessionManager.getSessionId(), sessionBefore)
        assert.equal(subdirHost.host.attachment.binding.taskId, taskId)
        assert.equal(subdirHost.host.attachment.binding.workspaceId, workspaceId)
        assert.equal(resolve(subdirHost.host.attachment.binding.cwd), resolve(repo))
        assert.equal(resolve(subdirHost.runtime.cwd), resolve(repo))
        assert.equal(resolve(subdirHost.runtime.session.sessionManager.getCwd()), resolve(repo))

        await subdirHost.runtime.session.prompt('Write root.txt at the checkout root.')
        await subdirHost.runtime.session.waitForIdle()
        const after = toolResults(subdirHost.runtime)('root-write')
        assert.equal(after.isError, false, after.text)
        assert.equal(readFileSync(join(repo, 'root.txt'), 'utf8'), 'root\n')
      } finally {
        await subdirHost.close()
      }
    }
  )

  await claim(
    'a /new whose current task cannot be continued cancels before teardown with a warning and keeps the current session open and usable',
    async () => {
      const releasedRepo = makeNewRepo('new-refused-released')
      const releasedDialog = interactive(() => undefined)
      const releasedHost = await openNewHost({
        id: 'host-session-new-released',
        cwd: releasedRepo,
        steps: [
          [toolCall('w1', 'write', { path: 'a.txt', content: 'a\n' })],
          [{ type: 'text', text: 'done' }],
          [toolCall('r-released', 'read', { path: 'AGENTS.md' })],
          [{ type: 'text', text: 'still usable' }],
        ],
        ui: releasedDialog.ui,
      })
      try {
        await releasedHost.runtime.session.prompt('Write a.txt.')
        await releasedHost.runtime.session.waitForIdle()
        const { taskId } = releasedHost.host.attachment.binding
        assert.ok(taskId !== undefined)
        const sessionBefore = releasedHost.runtime.session.sessionManager.getSessionId()
        await lifecycle.release(taskId)
        assert.deepEqual(await releasedHost.runtime.newSession(), { cancelled: true })
        assert.equal(releasedHost.runtime.session.sessionManager.getSessionId(), sessionBefore)
        assert.equal(releasedHost.host.isParked(), false)
        assert.match(
          releasedDialog.notices.at(-1) ?? '',
          new RegExp(`The session was not replaced: No saved checkout matches task ${taskId}`)
        )
        await releasedHost.runtime.session.prompt('Read AGENTS.md after refused /new.')
        await releasedHost.runtime.session.waitForIdle()
        const afterRead = toolResults(releasedHost.runtime)('r-released')
        assert.equal(afterRead.isError, false, afterRead.text)
        assert.equal(releasedHost.runtime.session.sessionManager.getSessionId(), sessionBefore)
      } finally {
        await releasedHost.close()
      }

      const deletedRepo = makeNewRepo('new-refused-deleted')
      const deletedDialog = interactive(() => undefined)
      const deletedHost = await openNewHost({
        id: 'host-session-new-deleted',
        cwd: deletedRepo,
        steps: [
          [toolCall('w-del', 'write', { path: 'd.txt', content: 'd\n' })],
          [{ type: 'text', text: 'done' }],
          [{ type: 'text', text: 'still open after deleted checkout refusal' }],
        ],
        ui: deletedDialog.ui,
      })
      try {
        await deletedHost.runtime.session.prompt('Write d.txt.')
        await deletedHost.runtime.session.waitForIdle()
        const sessionBefore = deletedHost.runtime.session.sessionManager.getSessionId()
        rmSync(deletedRepo, { recursive: true, force: true })
        assert.deepEqual(await deletedHost.runtime.newSession(), { cancelled: true })
        assert.equal(deletedHost.runtime.session.sessionManager.getSessionId(), sessionBefore)
        assert.equal(deletedHost.host.isParked(), false)
        assert.match(
          deletedDialog.notices.at(-1) ?? '',
          /The session was not replaced: Cannot verify checkout /
        )
        const callsBefore = deletedHost.script.calls()
        await deletedHost.runtime.session.prompt('Confirm session stays open.')
        await deletedHost.runtime.session.waitForIdle()
        assert.equal(deletedHost.script.calls(), callsBefore + 1)
        assert.equal(deletedHost.runtime.session.sessionManager.getSessionId(), sessionBefore)
      } finally {
        await deletedHost.close()
      }

      const reviewRepo = makeNewRepo('new-refused-release-review')
      const reviewBlocker = await lifecycle.attach({
        conversation: conversationAt(pi.SessionManager.create(reviewRepo, sessionDir)),
        cwd: reviewRepo,
      })
      assert.equal((await reviewBlocker.authorize({ kind: 'write' })).kind, 'ready')
      const reviewSetupHost = await openNewHost({
        id: 'host-session-new-review-setup',
        cwd: reviewRepo,
        steps: [
          [toolCall('setup-iso', 'write', { path: 'iso.txt', content: 'iso\n' })],
          [{ type: 'text', text: 'isolated' }],
        ],
      })
      let reviewTaskId: WorkspaceId
      let reviewWorkspaceId: WorkspaceId
      let reviewManagedPath: string
      try {
        await reviewSetupHost.runtime.session.prompt('Write iso.txt.')
        await unparked(reviewSetupHost.host, 'release-review fixture isolation', {
          attempts: 80,
          intervalMs: 100,
        })
        await waitFor(
          'release-review fixture turn to finish',
          () => (reviewSetupHost.script.calls() >= 2 ? true : undefined),
          IN_MEMORY_POLL
        )
        await reviewSetupHost.runtime.session.waitForIdle()
        const { taskId, workspaceId, cwd } = reviewSetupHost.host.attachment.binding
        assert.ok(taskId !== undefined)
        reviewTaskId = taskId
        reviewWorkspaceId = workspaceId
        reviewManagedPath = cwd
      } finally {
        await reviewSetupHost.close()
      }
      const reviewDialog = interactive(() => undefined)
      const reviewHost = await openNewHost({
        id: 'host-session-new-review',
        cwd: reviewManagedPath,
        selection: { taskId: reviewTaskId, workspaceId: reviewWorkspaceId },
        steps: [
          [toolCall('r-review', 'read', { path: 'AGENTS.md' })],
          [{ type: 'text', text: 'read after release-review refusal' }],
        ],
        ui: reviewDialog.ui,
      })
      try {
        git(['worktree', 'lock', '--reason', 'fixture lock', '--', reviewManagedPath], reviewRepo)
        try {
          await lifecycle.release(reviewTaskId)
        } finally {
          git(['worktree', 'unlock', '--', reviewManagedPath], reviewRepo)
        }
        const sessionBefore = reviewHost.runtime.session.sessionManager.getSessionId()
        assert.deepEqual(await reviewHost.runtime.newSession(), { cancelled: true })
        assert.equal(reviewHost.runtime.session.sessionManager.getSessionId(), sessionBefore)
        assert.equal(reviewHost.host.isParked(), false)
        assert.match(
          reviewDialog.notices.at(-1) ?? '',
          /The session was not replaced:.*did not finish on checkout/
        )
        await reviewHost.runtime.session.prompt('Read AGENTS.md after release-review refusal.')
        await reviewHost.runtime.session.waitForIdle()
        const afterReviewRead = toolResults(reviewHost.runtime)('r-review')
        assert.equal(afterReviewRead.isError, false, afterReviewRead.text)
        assert.equal(reviewHost.runtime.session.sessionManager.getSessionId(), sessionBefore)
      } finally {
        await reviewHost.close()
        await reviewBlocker.close()
      }

      const foreignRepo = makeNewRepo('new-refused-foreign-writer')
      const foreignSeed = await lifecycle.attach({
        conversation: conversationAt(pi.SessionManager.create(foreignRepo, sessionDir)),
        cwd: foreignRepo,
      })
      const seedWrite = await foreignSeed.authorize({ kind: 'write' })
      assert.equal(seedWrite.kind, 'ready')
      const { taskId: foreignTaskId, workspaceId: foreignWorkspaceId } = foreignSeed.binding
      assert.ok(foreignTaskId !== undefined)
      await foreignSeed.close()

      const foreignDialog = interactive(() => undefined)
      const foreignHost = await openNewHost({
        id: 'host-session-new-foreign',
        cwd: foreignRepo,
        selection: { taskId: foreignTaskId, workspaceId: foreignWorkspaceId },
        steps: [
          [toolCall('r-foreign', 'read', { path: 'AGENTS.md' })],
          [{ type: 'text', text: 'read after foreign writer refusal' }],
        ],
        ui: foreignDialog.ui,
      })
      const foreignWriter = await lifecycle.attach({
        conversation: conversationAt(pi.SessionManager.create(foreignRepo, sessionDir)),
        cwd: foreignRepo,
        selection: { taskId: foreignTaskId, workspaceId: foreignWorkspaceId },
      })
      try {
        const sessionBefore = foreignHost.runtime.session.sessionManager.getSessionId()
        const heldGate = acquirePathGates(
          authorityPaths(join(fixture, 'authority')),
          foreignRepo,
          'writer'
        )
        try {
          assert.deepEqual(await foreignHost.runtime.newSession(), { cancelled: true })
          assert.equal(foreignHost.runtime.session.sessionManager.getSessionId(), sessionBefore)
          assert.equal(foreignHost.host.isParked(), false)
          assert.match(
            foreignDialog.notices.at(-1) ?? '',
            /The session was not replaced: Write lock is busy:/
          )
        } finally {
          releaseGates(heldGate)
        }

        assert.equal((await foreignWriter.authorize({ kind: 'write' })).kind, 'ready')
        assert.deepEqual(await foreignHost.runtime.newSession(), { cancelled: true })
        assert.equal(foreignHost.runtime.session.sessionManager.getSessionId(), sessionBefore)
        assert.equal(foreignHost.host.isParked(), false)
        assert.match(
          foreignDialog.notices.at(-1) ?? '',
          /The session was not replaced: Dev cannot confirm prior use stopped/
        )
        await foreignHost.runtime.session.prompt('Read AGENTS.md after foreign writer refusal.')
        await foreignHost.runtime.session.waitForIdle()
        const afterForeignRead = toolResults(foreignHost.runtime)('r-foreign')
        assert.equal(afterForeignRead.isError, false, afterForeignRead.text)
        assert.equal(foreignHost.runtime.session.sessionManager.getSessionId(), sessionBefore)
      } finally {
        await foreignWriter.close()
        await foreignHost.close()
      }

      const unknownRepo = makeNewRepo('new-refused-unknown')
      const unknownDialog = interactive(() => undefined)
      const unknownHost = await openNewHost({
        id: 'host-session-new-unknown',
        cwd: unknownRepo,
        steps: [
          [toolCall('w2', 'write', { path: 'b.txt', content: 'b\n' })],
          [{ type: 'text', text: 'done' }],
          [toolCall('r-unknown', 'read', { path: 'AGENTS.md' })],
          [{ type: 'text', text: 'read after unknown refusal' }],
        ],
        ui: unknownDialog.ui,
      })
      try {
        await unknownHost.runtime.session.prompt('Write b.txt.')
        await unknownHost.runtime.session.waitForIdle()
        const admitted = await unknownHost.attached.authorize({ kind: 'write' })
        if (admitted.kind !== 'ready') throw new Error('expected write grant')
        const scoped = await unknownHost.attached.authorize({
          kind: 'native-file-write',
          within: admitted.grant,
          path: 'b.txt',
          cwd: unknownRepo,
        })
        if (scoped.kind !== 'ready') throw new Error('expected scoped grant')
        await unknownHost.attached.reportExecution(scoped.grant, {
          kind: 'unknown',
          reason: 'simulated lost observation',
        })
        const sessionBefore = unknownHost.runtime.session.sessionManager.getSessionId()
        assert.deepEqual(await unknownHost.runtime.newSession(), { cancelled: true })
        assert.equal(unknownHost.runtime.session.sessionManager.getSessionId(), sessionBefore)
        assert.equal(unknownHost.host.isParked(), false)
        assert.match(
          unknownDialog.notices.at(-1) ?? '',
          /The session was not replaced: Dev cannot confirm prior use stopped/
        )
        await unknownHost.runtime.session.prompt('Read AGENTS.md after unknown refusal.')
        await unknownHost.runtime.session.waitForIdle()
        const afterUnknownRead = toolResults(unknownHost.runtime)('r-unknown')
        assert.equal(afterUnknownRead.isError, false, afterUnknownRead.text)
        assert.equal(unknownHost.runtime.session.sessionManager.getSessionId(), sessionBefore)
      } finally {
        await unknownHost.close()
      }
    }
  )

  const quitDuringHandoff = async (
    id: string,
    handoff: (
      quitter: WorkspaceAttachment,
      quitBefore: <A, E>(hostAction: Effect.Effect<A, E>) => Effect.Effect<A, E>
    ) => WorkspaceAttachment['handoff']
  ) => {
    const { offline: quitModel } = await offlineScript(id, [[workProcess]])
    const {
      manager: quitManager,
      conversation: quitConversation,
      attached: quitter,
    } = await attachLeadConversation()
    let disposing: Promise<void> | undefined
    let runtimeRef: Pi.AgentSessionRuntime | undefined
    let closedOnQuit = false
    const quitBefore = <A, E>(hostAction: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.sync(() => {
        disposing = runtimeRef?.dispose()
      }).pipe(Effect.andThen(hostAction))
    const quitting = await openLeadHost({
      attachment: overriding(quitter.effect, {
        close: quitter.effect.close.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              closedOnQuit = true
            })
          )
        ),
        handoff: handoff(quitter.effect, quitBefore),
      }),
      manager: quitManager,
      offline: quitModel,
    })
    runtimeRef = quitting.runtime
    await quitting.runtime.session.prompt('Run the tests in the background.')
    await waitFor(
      'the quit to start',
      () => (disposing === undefined ? undefined : true),
      IN_MEMORY_POLL
    )
    const disposed = disposing
    assert.ok(disposed)
    await within(disposed, 20000, 'the quit')
    assert.ok(closedOnQuit, 'the quit alone closed the attachment')
    await quitting.close()
    assert.deepEqual(await pendingAtLead(), [], 'the switch is settled, not left unknown')
    const resumed = await lifecycle.attach({ conversation: quitConversation, cwd: lead })
    assert.equal(resolve(resumed.binding.cwd), resolve(lead), 'the last binding was kept')
    await resumed.close()
  }
  await claim(
    'a quit that lands after the authority started a switch, before the host acted, records the switch as cancelled and leaves the conversation resumable',
    () =>
      quitDuringHandoff(
        'host-session-quit',
        (quitter, quitBefore) => (transition, replace) =>
          quitter.handoff(transition, grant => quitBefore(replace(grant)))
      )
  )
  await claim(
    'a quit during the authority handoff call that the authority refuses before calling the host back still closes the attachment and leaves the conversation resumable',
    () =>
      quitDuringHandoff(
        'host-session-quit-refused',
        (quitter, quitBefore) => transition =>
          quitBefore(quitter.handoff(transition, () => Effect.succeed('cancelled' as const))).pipe(
            Effect.andThen(
              Effect.fail(
                new WorkspaceError({
                  outcome: 'blocked',
                  message: 'Workspace transition refused before the host acted',
                })
              )
            )
          )
      )
  )
  await claim(
    'a /reload that lands after the authority started a switch, before the host acted, does not leave the switch unknown: it completes in the reloaded session',
    async () => {
      const { offline: reloading } = await offlineScript('host-session-reload', [[workProcess]])
      const { manager: reloadManager, attached: reloader } = await attachLeadConversation()
      let runtimeRef: Pi.AgentSessionRuntime | undefined
      let reloaded = false
      const reload = await openLeadHost({
        attachment: overriding(reloader.effect, {
          handoff: (transition, replace) =>
            reloader.effect.handoff(transition, grant =>
              Effect.promise(async () => {
                await runtimeRef?.session.reload()
                reloaded = true
              }).pipe(Effect.andThen(replace(grant)))
            ),
        }),
        manager: reloadManager,
        offline: reloading,
      })
      runtimeRef = reload.runtime
      try {
        await reload.runtime.session.prompt('Run the tests in the background.')
        await waitFor('the reload', () => (reloaded ? true : undefined), IN_MEMORY_POLL)
        await unparked(reload.host, 'the switch to finish', { attempts: 80, intervalMs: 100 })
        assert.notEqual(resolve(reload.runtime.cwd), resolve(lead), 'the switch completed')
        assert.deepEqual(await pendingAtLead(), [], 'the switch is not left unknown')
      } finally {
        await reload.close()
      }
    }
  )
  await claim(
    'unconsumed pre-admitted bash calls and early-aborted user_bash invocations settle their opaque use on end, abort, and host close without leaking active uses',
    async () => {
      const shellRepo = join(fixture, 'shell-settle')
      mkdirSync(shellRepo)
      git(['init', '--quiet', '-b', 'main'], shellRepo)
      git(['config', 'user.email', 'host-session@example.invalid'], shellRepo)
      git(['config', 'user.name', 'host session check'], shellRepo)
      writeFileSync(join(shellRepo, 'AGENTS.md'), 'shell settle fixture\n')
      git(['add', 'AGENTS.md'], shellRepo)
      git(['commit', '--quiet', '-m', 'shell settle fixture'], shellRepo)
      const { offline: shellModel } = await offlineScript('host-session-shell-settle', [])
      const shellManager = pi.SessionManager.create(shellRepo, sessionDir)
      const shellAttached = await lifecycle.attach({
        conversation: conversationAt(shellManager),
        cwd: shellRepo,
      })
      const openedShell = await openLeadHost({
        attachment: shellAttached.effect,
        manager: shellManager,
        offline: shellModel,
        cwd: shellRepo,
      })
      try {
        const blockedCall = await openedShell.runtime.session.extensionRunner.emitToolCall({
          type: 'tool_call',
          toolName: 'bash',
          toolCallId: 'unconsumed-bash',
          input: { command: 'true' },
        })
        assert.equal(blockedCall?.block, undefined)
        await openedShell.runtime.session.extensionRunner.emit({
          type: 'tool_execution_end',
          toolCallId: 'unconsumed-bash',
          toolName: 'bash',
          result: { content: [], details: undefined },
          isError: true,
        })

        const userBash = await openedShell.runtime.session.extensionRunner.emitUserBash({
          type: 'user_bash',
          command: 'true',
          excludeFromContext: false,
          cwd: shellRepo,
        })
        assert.ok(userBash?.operations !== undefined)
        const aborted = new AbortController()
        aborted.abort()
        await assert.rejects(
          userBash.operations.exec('true', shellRepo, {
            onData: () => undefined,
            signal: aborted.signal,
          }),
          /aborted/
        )

        const danglingCall = await openedShell.runtime.session.extensionRunner.emitToolCall({
          type: 'tool_call',
          toolName: 'bash',
          toolCallId: 'dangling-bash-on-close',
          input: { command: 'true' },
        })
        assert.equal(danglingCall?.block, undefined)
      } finally {
        await openedShell.close()
      }
      const views = await lifecycle.inspect({ cwd: shellRepo })
      assert.equal(views.length, 1)
      const activeScoped = (views[0]?.uses ?? []).filter(
        use => use.effect === 'opaque' && use.stage !== 'quiescent'
      )
      assert.deepEqual(activeScoped, [])
    }
  )
  await claim(
    'workspace isolate lands directly on a requested branch or newBranch from a dirty unreserved checkout, reports head without sibling-cancel noise on solo calls, and returns already-isolated afterward',
    async () => {
      const isoRepo = join(fixture, 'isolate-host-repo')
      mkdirSync(isoRepo)
      git(['init', '--quiet', '-b', 'main'], isoRepo)
      git(['config', 'user.email', 'host-session@example.invalid'], isoRepo)
      git(['config', 'user.name', 'host session check'], isoRepo)
      writeFileSync(join(isoRepo, 'README.md'), 'main copy\n')
      git(['add', 'README.md'], isoRepo)
      git(['commit', '--quiet', '-m', 'main base'], isoRepo)
      git(['switch', '--quiet', '-c', 'pr-423'], isoRepo)
      writeFileSync(join(isoRepo, 'README.md'), 'pr-423 copy\n')
      git(['add', 'README.md'], isoRepo)
      git(['commit', '--quiet', '-m', 'pr 423'], isoRepo)
      git(['switch', '--quiet', 'main'], isoRepo)
      writeFileSync(join(isoRepo, 'outside-agent.txt'), 'uncommitted outside work\n')

      const isoSessionDir = join(fixture, 'sessions')
      const isoManager = pi.SessionManager.create(isoRepo, isoSessionDir)
      const sessionFile = isoManager.getSessionFile()
      assert.ok(sessionFile !== undefined)
      const isoAttached = await lifecycle.attach({
        conversation: {
          sessionId: isoManager.getSessionId(),
          sessionFile,
          dataHome,
        },
        cwd: isoRepo,
      })
      const { offline: isoOffline, script: isoScript } = await offlineScript('host-isolate', [
        [toolCall('iso-1', 'workspace', { action: 'isolate', branch: 'pr-423' })],
        [
          toolCall('iso-write', 'write', { path: 'isolated.txt', content: 'from pr-423\n' }),
          toolCall('iso-repeat', 'workspace', { action: 'isolate', newBranch: 'unused' }),
        ],
      ])
      const isoOpened = await openLeadHost({
        attachment: isoAttached.effect,
        manager: isoManager,
        offline: isoOffline,
        cwd: isoRepo,
      })
      try {
        await isoOpened.runtime.session.prompt('Isolate onto pr-423 and write a file.')
        await waitFor(
          'the isolated turns',
          () => (isoScript.calls() >= 3 ? true : undefined),
          IN_MEMORY_POLL
        )
        await isoOpened.runtime.session.waitForIdle()
        assert.equal(isoScript.calls(), 3)
        assert.notEqual(resolve(isoOpened.runtime.cwd), resolve(isoRepo))
        assert.equal(
          git(['symbolic-ref', '--short', 'HEAD'], isoOpened.runtime.cwd).trim(),
          'pr-423'
        )
        assert.equal(
          readFileSync(join(isoOpened.runtime.cwd, 'isolated.txt'), 'utf8'),
          'from pr-423\n'
        )
        assert.equal(existsSync(join(isoRepo, 'isolated.txt')), false)
        assert.equal(
          readFileSync(join(isoRepo, 'outside-agent.txt'), 'utf8'),
          'uncommitted outside work\n'
        )
        const isoResult = toolResults(isoOpened.runtime)
        assert.equal(isoResult('iso-1').isError, false, isoResult('iso-1').text)
        assert.equal(isoResult('iso-write').isError, false, isoResult('iso-write').text)
        assert.equal(isoResult('iso-repeat').isError, false, isoResult('iso-repeat').text)
        assert.ok(isoResult('iso-repeat').text.includes('"isolated":"already-isolated"'))
        const handoffs = isoOpened.runtime.session.sessionManager.getEntries().flatMap(entry => {
          const text = handoffText(entry)
          return text === undefined ? [] : [text]
        })
        assert.equal(handoffs.length, 1)
        assert.ok(
          handoffs[0]?.includes(`Current checkout: ${isoOpened.runtime.cwd} (on branch pr-423).`),
          handoffs[0]
        )
        assert.equal(
          handoffs[0]?.includes('Other calls of that batch'),
          false,
          'solo isolate omits cancelled-siblings guidance'
        )
      } finally {
        await isoOpened.close()
      }
      const preExisting = (await lifecycle.inspect({ cwd: isoRepo })).filter(
        view => view.origin === 'pre-existing'
      )
      assert.equal(preExisting.length, 1, 'the pre-existing checkout is still listed')
      assert.ok(
        preExisting.every(view => view.reservationId === undefined),
        'explicit isolation never reserved the pre-existing checkout'
      )

      const newBranchManager = pi.SessionManager.create(isoRepo, isoSessionDir)
      const newBranchFile = newBranchManager.getSessionFile()
      assert.ok(newBranchFile !== undefined)
      const newBranchAttached = await lifecycle.attach({
        conversation: {
          sessionId: newBranchManager.getSessionId(),
          sessionFile: newBranchFile,
          dataHome,
        },
        cwd: isoRepo,
      })
      const { offline: newBranchOffline, script: newBranchScript } = await offlineScript(
        'host-isolate-new-branch',
        [
          [
            toolCall('iso-new', 'workspace', {
              action: 'isolate',
              newBranch: 'fix/from-pr-423',
              from: 'pr-423',
            }),
          ],
        ]
      )
      const newBranchOpened = await openLeadHost({
        attachment: newBranchAttached.effect,
        manager: newBranchManager,
        offline: newBranchOffline,
        cwd: isoRepo,
      })
      try {
        await newBranchOpened.runtime.session.prompt('Isolate onto a new branch from pr-423.')
        await waitFor(
          'the new-branch isolated continuation',
          () => (newBranchScript.calls() >= 2 ? true : undefined),
          IN_MEMORY_POLL
        )
        await newBranchOpened.runtime.session.waitForIdle()
        assert.equal(newBranchScript.calls(), 2, 'one switch, then one continuation turn')
        assert.equal(
          git(['symbolic-ref', '--short', 'HEAD'], newBranchOpened.runtime.cwd).trim(),
          'fix/from-pr-423'
        )
        assert.equal(
          readFileSync(join(newBranchOpened.runtime.cwd, 'README.md'), 'utf8'),
          'pr-423 copy\n'
        )
      } finally {
        await newBranchOpened.close()
      }
    }
  )
  await claim(
    'workspace artifacts on a contended checkout creates the task folder once the switch confirms, reports its path in dev/workspace-switch without a second artifacts call, and creates nothing when the switch is cancelled',
    async () => {
      const artAuthorityRoot = join(fixture, 'artifacts-switch-authority')
      const artLifecycle = await openLifecycle({ root: artAuthorityRoot })
      const artSquatterManager = pi.SessionManager.create(lead, sessionDir)
      const artSquatter = await artLifecycle.attach({
        conversation: conversationAt(artSquatterManager),
        cwd: lead,
      })
      try {
        assert.equal((await artSquatter.authorize({ kind: 'write' })).kind, 'ready')

        const cancelManager = pi.SessionManager.create(lead, sessionDir)
        const cancelAttached = await artLifecycle.attach({
          conversation: conversationAt(cancelManager),
          cwd: lead,
        })
        const { offline: cancelOffline } = await offlineScript('host-artifacts-cancel', [
          [toolCall('art-cancel', 'workspace', { action: 'artifacts' })],
        ])
        const cancelDialog = interactive(() => undefined)
        const cancelOpened = await openLeadHost({
          lifecycle: artLifecycle.effect,
          attachment: cancelAttached.effect,
          manager: cancelManager,
          offline: cancelOffline,
          cwd: lead,
          ui: cancelDialog.ui,
          extensions: [
            {
              name: 'cancel-artifacts-switch',
              factory: ext => {
                ext.on('session_before_switch', () => ({ cancel: true }))
              },
            },
          ],
        })
        try {
          await cancelOpened.runtime.session.prompt('Try artifacts when switch is cancelled.')
          await cancelOpened.runtime.session.waitForIdle()
          await waitFor(
            'the cancelled artifacts switch to be reported',
            () =>
              cancelDialog.notices.includes(
                'Checkout switch cancelled. Still using the previous checkout.'
              )
                ? true
                : undefined,
            IN_MEMORY_POLL
          )
          const cancelReply = toolResults(cancelOpened.runtime)('art-cancel')
          assert.equal(cancelReply.isError, false, cancelReply.text)
          assert.match(cancelReply.text, /"artifacts":"switch-requested"/)
          assert.equal(resolve(cancelOpened.runtime.cwd), resolve(lead))
          assert.equal(
            existsSync(join(artAuthorityRoot, 'artifacts')),
            false,
            'a cancelled artifacts switch creates no artifacts directory'
          )
        } finally {
          await cancelOpened.close()
        }

        const artManager = pi.SessionManager.create(lead, sessionDir)
        const artAttached = await artLifecycle.attach({
          conversation: conversationAt(artManager),
          cwd: lead,
        })
        const { offline: artOffline, script: artScript } = await offlineScript(
          'host-artifacts-switch',
          [[toolCall('art-1', 'workspace', { action: 'artifacts' })]]
        )
        const artOpened = await openLeadHost({
          lifecycle: artLifecycle.effect,
          attachment: artAttached.effect,
          manager: artManager,
          offline: artOffline,
          cwd: lead,
        })
        try {
          await artOpened.runtime.session.prompt('Get the task artifacts folder.')
          await waitFor(
            'the artifacts switch continuation',
            () => (artScript.calls() >= 2 ? true : undefined),
            IN_MEMORY_POLL
          )
          await artOpened.runtime.session.waitForIdle()
          assert.equal(artScript.calls(), 2, 'one continuation turn with no second artifacts call')
          const switchedTask = artOpened.host.attachment.binding.taskId
          assert.ok(switchedTask !== undefined)
          const expectedDir = join(artAuthorityRoot, 'artifacts', switchedTask)
          const handoffs = artOpened.runtime.session.sessionManager.getEntries().flatMap(entry => {
            const text = handoffText(entry)
            return text === undefined ? [] : [text]
          })
          assert.equal(handoffs.length, 1, JSON.stringify({ handoffs, switchedTask, expectedDir }))
          assert.ok(
            existsSync(expectedDir),
            `task folder was created after switch confirmation: ${JSON.stringify({ expectedDir, handoffs })}`
          )
          assert.ok(handoffs[0]?.includes(`Task folder: ${expectedDir}.`), handoffs[0])
          assert.ok(handoffs[0]?.includes('(detached at '), handoffs[0])
          assert.equal(
            handoffs[0]?.includes('Other calls of that batch'),
            false,
            'solo artifacts switch omits cancelled-siblings guidance'
          )
        } finally {
          await artOpened.close()
        }
      } finally {
        await artSquatter.close()
        await artLifecycle.close()
      }
    }
  )
  await claim(
    'workspace handoff into a managed worktree inherits persisted project trust without prompting and loads project-local skills and extensions, including when a project_trust handler returns undecided',
    async () => {
      const trustAuthorityRoot = join(fixture, 'trust-handoff-authority')
      const trustRepo = join(fixture, 'trust-handoff-repo')
      const trustAgentDir = join(fixture, 'trust-handoff-agent')
      const trustExtensionMarker = join(fixture, 'trust-handoff-extension-loaded.txt')
      mkdirSync(join(trustRepo, '.pi', 'extensions'), { recursive: true })
      mkdirSync(join(trustRepo, '.agents', 'skills', 'handoff-local-skill'), { recursive: true })
      mkdirSync(trustAgentDir, { recursive: true })
      writeFileSync(join(trustRepo, 'AGENTS.md'), 'trust handoff fixture\n')
      writeFileSync(join(trustRepo, '.pi', 'settings.json'), '{}\n')
      writeFileSync(
        join(trustRepo, '.pi', 'extensions', 'handoff-probe.js'),
        `import { appendFileSync } from 'node:fs'\nexport default (pi) => pi.on('session_start', (_event, ctx) => appendFileSync(${JSON.stringify(trustExtensionMarker)}, ctx.cwd + '\\n'))\n`
      )
      writeFileSync(
        join(trustRepo, '.agents', 'skills', 'handoff-local-skill', 'SKILL.md'),
        [
          '---',
          'name: handoff-local-skill',
          'description: handoff local skill',
          '---',
          'skill',
        ].join('\n')
      )
      git(['init', '--quiet', '-b', 'main'], trustRepo)
      git(['config', 'user.email', 'host-session@example.invalid'], trustRepo)
      git(['config', 'user.name', 'host session check'], trustRepo)
      git(['add', 'AGENTS.md', '.pi', '.agents'], trustRepo)
      git(['commit', '--quiet', '-m', 'trust handoff fixture'], trustRepo)

      const trustStore = new pi.ProjectTrustStore(trustAgentDir)
      const trustLifecycle = await openLifecycle({ root: trustAuthorityRoot })
      try {
        const untrustedPrompts: string[] = []
        const untrustedManager = pi.SessionManager.create(trustRepo, sessionDir)
        const untrustedAttached = await trustLifecycle.attach({
          conversation: conversationAt(untrustedManager),
          cwd: trustRepo,
        })
        const { offline: untrustedOffline, script: untrustedScript } = await offlineScript(
          'host-trust-handoff-untrusted',
          [[toolCall('iso-untrusted', 'workspace', { action: 'isolate' })]]
        )
        const untrustedOpened = await openHostRuntime({
          coordination: { installationPath: fixture, namespacePath: trustAuthorityRoot },
          pi,
          packageRoot: packageInfo.root,
          sessionDir,
          agentDir: trustAgentDir,
          cwd: trustRepo,
          repositoryRoot,
          attachment: untrustedAttached.effect,
          manager: untrustedManager,
          offline: untrustedOffline,
          lifecycle: trustLifecycle.effect,
          dataHome,
          ui: {
            select: async title => {
              untrustedPrompts.push(title)
              return undefined
            },
          },
        })
        try {
          await untrustedOpened.runtime.session.prompt('Isolate while repo is untrusted.')
          await waitFor(
            'untrusted managed worktree handoff continuation',
            () => (untrustedScript.calls() >= 2 ? true : undefined),
            IN_MEMORY_POLL
          )
          await untrustedOpened.runtime.session.waitForIdle()
          assert.equal(
            untrustedPrompts.length,
            1,
            'untrusted repository prompts for trust on managed worktree handoff'
          )
          assert.equal(untrustedOpened.runtime.services.settingsManager.isProjectTrusted(), false)
        } finally {
          await untrustedOpened.close()
        }

        trustStore.set(trustRepo, true)
        for (const withUndecidedHook of [false, true]) {
          const selectPrompts: string[] = []
          const seenHookCwds: string[] = []
          const trustManager = pi.SessionManager.create(trustRepo, sessionDir)
          const trustAttached = await trustLifecycle.attach({
            conversation: conversationAt(trustManager),
            cwd: trustRepo,
          })
          const { offline: trustOffline, script: trustScript } = await offlineScript(
            withUndecidedHook ? 'host-trust-handoff-hook' : 'host-trust-handoff',
            [[toolCall('iso-trust', 'workspace', { action: 'isolate' })]]
          )
          const trustOpened = await openHostRuntime({
            coordination: { installationPath: fixture, namespacePath: trustAuthorityRoot },
            pi,
            packageRoot: packageInfo.root,
            sessionDir,
            agentDir: trustAgentDir,
            cwd: trustRepo,
            repositoryRoot,
            attachment: trustAttached.effect,
            manager: trustManager,
            offline: trustOffline,
            lifecycle: trustLifecycle.effect,
            dataHome,
            ui: {
              select: async title => {
                selectPrompts.push(title)
                return undefined
              },
            },
            ...(withUndecidedHook
              ? {
                  extensions: dev => [
                    ...dev,
                    {
                      name: 'test:undecided-project-trust',
                      factory: api => {
                        api.on('project_trust', event => {
                          seenHookCwds.push(event.cwd)
                          return { trusted: 'undecided' }
                        })
                      },
                    },
                  ],
                }
              : {}),
          })
          try {
            await trustOpened.runtime.session.prompt('Isolate into a managed worktree.')
            await waitFor(
              'managed worktree handoff continuation',
              () => (trustScript.calls() >= 2 ? true : undefined),
              IN_MEMORY_POLL
            )
            await trustOpened.runtime.session.waitForIdle()
            const worktreeCwd = resolve(trustOpened.runtime.cwd)
            assert.notEqual(worktreeCwd, resolve(trustRepo))
            assert.deepEqual(
              selectPrompts,
              [],
              'managed worktree handoff did not show a project trust prompt'
            )
            assert.equal(
              trustOpened.runtime.services.settingsManager.isProjectTrusted(),
              true,
              'managed worktree inherited project trust'
            )
            assert.ok(
              trustOpened.runtime.session.resourceLoader
                .getSkills()
                .skills.some(skill => skill.name === 'handoff-local-skill'),
              'managed worktree loaded project-local skill'
            )
            const loadedCwds = readFileSync(trustExtensionMarker, 'utf8').trim().split('\n')
            assert.ok(
              loadedCwds.some(entry => resolve(entry) === worktreeCwd),
              `managed worktree executed project extension: ${JSON.stringify({ worktreeCwd, loadedCwds })}`
            )
            if (withUndecidedHook)
              assert.ok(
                seenHookCwds.some(entry => resolve(entry) === worktreeCwd),
                'project_trust handler still ran on handoff before falling back to inherited trust'
              )
          } finally {
            await trustOpened.close()
          }
        }
      } finally {
        await trustLifecycle.close()
      }
    }
  )
  await claim(
    'the usage profiler, reading the conversations these probes saved, classifies every tool error dev returned in them',
    async () => {
      const saved = await Effect.runPromise(
        readSessions(fixture, 'sessions', 'lead', session => sessionFacts(session, 'lead')).pipe(
          Effect.provide(NodeServices.layer)
        )
      )
      const calls = saved.flatMap(facts => facts.calls)
      assert.deepEqual(
        calls
          .filter(call => call.outcome === 'unclassified')
          .map(call => `${call.tool} ${call.ref}`),
        []
      )
      assert.ok(
        calls.filter(call => call.outcome === 'blocked').length >= 5,
        `the saved refusals include blocked calls: ${JSON.stringify(calls.map(call => call.outcome))}`
      )
    }
  )
} finally {
  await squatter.close()
  await lifecycle.close()
  rmSync(fixture, { recursive: true, force: true })
}

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
