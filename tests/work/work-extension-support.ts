import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type * as Pi from '@earendil-works/pi-coding-agent'
import * as Schema from 'effect/Schema'
import { createWorkExtension, type WorkExtensionOptions } from '../../src/work/extension.ts'
import type { WorkspaceAttachment } from '../../src/workspace/domain.ts'
import { WORK_VIEW_EVENT, type WorkView } from '../../src/work/view.ts'
import {
  makeOfflineModel,
  toolCall,
  type loadInstalledPi,
  type ScriptedContent,
  type StreamSimple,
} from '../workspace/workspace-check-support.ts'
import { waitFor } from '../wait.ts'
import type { openWorkFixture } from './work-check-support.ts'
import { makeScriptedAgentHost } from './work-child-model.ts'

type WorkFixture = Awaited<ReturnType<typeof openWorkFixture>>
type InstalledPi = Awaited<ReturnType<typeof loadInstalledPi>>
type BoundSession = Parameters<ReturnType<typeof createWorkExtension>['bindSession']>[0]
type SendCustomMessage = BoundSession['sendCustomMessage']

const POLL = { attempts: 12_000, intervalMs: 5 }

export interface LeadRequest {
  readonly context: Parameters<StreamSimple>[1]
  reply(content: ScriptedContent): void
  fail(errorMessage: string): void
}

interface Notice {
  readonly message: string
  readonly level: string | undefined
}

let sequence = 0

export const openLead = async (
  installed: InstalledPi,
  fixture: WorkFixture,
  options: {
    readonly send?: (deliver: SendCustomMessage) => SendCustomMessage
    readonly notify?: (notice: Notice) => void
    readonly tools?: readonly string[]
    readonly codemode?: boolean
    readonly children?: boolean
    readonly onReactivationChange?: () => void
    readonly quietAfterMs?: number
    readonly now?: () => number
    readonly isWorkspaceParked?: () => boolean
    readonly wrapAttachment?: (base: WorkspaceAttachment) => WorkspaceAttachment
    readonly requestHandoff?: Extract<
      WorkExtensionOptions['workspace'],
      { readonly attachment: WorkspaceAttachment }
    >['requestHandoff']
    readonly onToolResult?: (event: {
      readonly toolName: string
      readonly isError?: boolean
      readonly structuredContent?: unknown
    }) => void
  } = {}
) => {
  const { pi, importFromPi } = installed
  const requests: LeadRequest[] = []
  const offline = await makeOfflineModel({
    pi,
    importFromPi,
    fixture: fixture.dataHome,
    id: `work-extension-${++sequence}`,
    stream: parts => (_model, context, requestOptions) => {
      const stream = parts.eventStreams.createAssistantMessageEventStream()
      let open = true
      const end = (event: Parameters<typeof stream.push>[0]): void => {
        if (!open) return
        open = false
        stream.push(event)
        stream.end()
      }
      requestOptions?.signal?.addEventListener(
        'abort',
        () =>
          end({ type: 'error', reason: 'aborted', error: parts.assistantMessage([], 'aborted') }),
        { once: true }
      )
      requests.push({
        context,
        reply: content => {
          const reason = content.some(part => part.type === 'toolCall') ? 'toolUse' : 'stop'
          end({ type: 'done', reason, message: parts.assistantMessage(content, reason) })
        },
        fail: errorMessage =>
          end({
            type: 'error',
            reason: 'error',
            error: { ...parts.assistantMessage([], 'error'), errorMessage },
          }),
      })
      return stream
    },
  })
  const manager = pi.SessionManager.inMemory(fixture.repository)
  const settingsManager = pi.SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
    cacheWarming: 'off',
  })
  const work = createWorkExtension({
    dataHome: fixture.dataHome,
    profile: fixture.profiles.defaultProfile,
    workspace: {
      lifecycle: fixture.lifecycle.effect,
      attachment: options.wrapAttachment?.(fixture.attachment.effect) ?? fixture.attachment.effect,
      requestHandoff:
        options.requestHandoff ??
        (() => {
          throw new Error('no work extension check expects a workspace handoff')
        }),
    },
    isWorkspaceParked: options.isWorkspaceParked ?? (() => false),
    workspaceBlockedAccess: didNotRun => `blocked; ${didNotRun}`,
    ...(options.onReactivationChange === undefined
      ? {}
      : { onReactivationChange: options.onReactivationChange }),
    ...(options.children === true ? { host: makeScriptedAgentHost() } : {}),
    ...(options.quietAfterMs === undefined ? {} : { quietAfterMs: options.quietAfterMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  const views: WorkView[] = []
  const services = await pi.createAgentSessionServices({
    cwd: fixture.repository,
    agentDir: fixture.agentDir,
    modelRuntime: offline.modelRuntime,
    settingsManager,
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [
        work.factory,
        api => {
          api.events.on(WORK_VIEW_EVENT, view => views.push(view as WorkView))
          api.on('tool_result', event => {
            options.onToolResult?.(event)
            return undefined
          })
        },
        ...(options.codemode === true ? [pi.createCodemodeExtension({ mode: 'on' })] : []),
      ],
    },
  })
  const { session } = await pi.createAgentSessionFromServices({
    services,
    sessionManager: manager,
    model: offline.model,
    tools: [...(options.tools ?? ['work'])],
  })
  const deliver: SendCustomMessage = (message, sendOptions) =>
    session.sendCustomMessage(message, sendOptions)
  const send = options.send?.(deliver) ?? deliver
  work.bindSession({
    sendCustomMessage: send,
    settingsManager: session.settingsManager,
    sessionManager: session.sessionManager,
    subscribe: listener => session.subscribe(listener),
    get isIdle() {
      return session.isIdle
    },
    get isStreaming() {
      return session.isStreaming
    },
  })
  const notices: Notice[] = []
  const handlerErrors: string[] = []
  const terminal: ((data: string) => unknown)[] = []
  await session.bindExtensions({
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      notify: (message, level) => {
        options.notify?.({ message, level })
        notices.push({ message, level })
      },
      onTerminalInput: handler => {
        terminal.push(handler)
        return () => {
          const index = terminal.indexOf(handler)
          if (index !== -1) terminal.splice(index, 1)
        }
      },
    },
    onError: error => {
      handlerErrors.push(`${error.event}: ${error.error}`)
    },
  })
  const runtime = new pi.AgentSessionRuntime(session, services, async () => {
    throw new Error('This work extension fixture does not replace sessions')
  })

  const request = (index: number): Promise<LeadRequest> =>
    waitFor(`lead model request ${index}`, () => requests[index], POLL)
  const customMessages = (customType: string): Pi.CustomMessageEntry[] =>
    manager
      .getBranch()
      .flatMap(entry =>
        entry.type === 'custom_message' && entry.customType === customType ? [entry] : []
      )
  const viewAt = (
    what: string,
    done: (current: WorkView) => boolean,
    from = 0
  ): Promise<{ readonly view: WorkView; readonly index: number }> =>
    waitFor(
      `work view: ${what}`,
      () => {
        for (let index = Math.max(0, from); index < views.length; index += 1) {
          const current = views[index]
          if (current !== undefined && done(current)) return { view: current, index }
        }
        return undefined
      },
      POLL
    )
  const view = (what: string, done: (current: WorkView) => boolean, from = 0): Promise<WorkView> =>
    waitFor(
      `work view: ${what}`,
      () => {
        const current = views.at(-1)
        return views.length > from && current !== undefined && done(current) ? current : undefined
      },
      POLL
    )
  const idle = (): Promise<true> =>
    waitFor('the lead to be idle', () => (session.isIdle ? true : undefined), POLL)

  return {
    session,
    manager,
    work,
    requests,
    views,
    notices,
    handlerErrors,
    request,
    customMessages,
    view,
    viewAt,
    idle,
    wait: <A>(what: string, probe: () => A | undefined | Promise<A | undefined>): Promise<A> =>
      waitFor(what, probe, POLL),
    typeTerminal: (data: string): void => {
      for (const handler of terminal) handler(data)
    },
    close: () => runtime.dispose(),
  }
}

export type Lead = Awaited<ReturnType<typeof openLead>>

export const OUTCOME = 'dev/work-result'

const ModelAttemptSchema = Schema.Struct({
  id: Schema.String,
  taskId: Schema.String,
  kind: Schema.Literals(['process', 'agent']),
  status: Schema.String,
  exitCode: Schema.optionalKey(Schema.Int),
  error: Schema.optionalKey(Schema.String),
  worktree: Schema.optionalKey(Schema.Struct({ path: Schema.String, cleanup: Schema.String })),
})

export const decodeModelAttempt = Schema.decodeUnknownSync(
  Schema.fromJsonString(ModelAttemptSchema),
  { onExcessProperty: 'error' }
)

export const decodeDelivered = Schema.decodeUnknownSync(
  Schema.Struct({ attempts: Schema.Array(Schema.String) })
)

export const text = (value: string): ScriptedContent => [{ type: 'text', text: value }]

export const seen = (request: LeadRequest): string =>
  JSON.stringify(request.context.messages.at(-1))

export const toolResults = (request: LeadRequest): string[] =>
  request.context.messages.flatMap(message => {
    if (message.role !== 'toolResult' || typeof message.content === 'string') return []
    return [message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('\n')]
  })

export const modelEntries = (content: string): unknown =>
  JSON.parse(content.slice(content.indexOf('\n') + 1))

export const delivered = (lead: Lead): string[] =>
  lead.customMessages(OUTCOME).flatMap(entry => decodeDelivered(entry.details).attempts)

export const launch = async (lead: Lead, index: number, commands: readonly string[]) => {
  const from = lead.views.length
  const run = lead.session.prompt('start background work')
  const first = await lead.request(index)
  first.reply(
    commands.map((command, position) =>
      toolCall(`launch-${index}-${position}`, 'work', {
        action: 'process',
        taskId: `task-${index}-${position}`,
        command,
      })
    )
  )
  const next = await lead.request(index + 1)
  const started = toolResults(next)
    .slice(-commands.length)
    .map(result => decodeModelAttempt(result))
  return { run, next, started, from }
}

export const readOutcomes = async (lead: Lead, from: number, expected: number): Promise<void> => {
  const settled = () => delivered(lead).length >= expected && lead.session.isIdle
  for (let index = from; ; index += 1) {
    const request = await lead.wait(
      'a continuation or every outcome delivered',
      () => lead.requests[index] ?? (settled() ? null : undefined)
    )
    if (request === null) break
    request.reply(text('outcome read'))
  }
}

export const userTurn = async (lead: Lead, index: number, prompt: string): Promise<void> => {
  const run = lead.session.prompt(prompt)
  const request = await lead.request(index)
  assert.ok(
    seen(request).includes(prompt),
    `request ${index} is not the user turn: ${seen(request)}`
  )
  request.reply(text('acknowledged'))
  await run
  await lead.idle()
}

export const makeExtensionHelpers = (installed: InstalledPi, fixture: WorkFixture) => {
  let gates = 0
  const gate = () => {
    const path = join(fixture.root, `gate-${++gates}`)
    return {
      path,
      command: `while [ ! -e '${path}' ]; do sleep 0.05; done`,
      open: () => writeFileSync(path, ''),
    }
  }
  const withLead = async <A>(
    options: Parameters<typeof openLead>[2],
    body: (lead: Lead) => Promise<A>
  ): Promise<A> => {
    const lead = await openLead(installed, fixture, options)
    let succeeded = false
    try {
      const result = await body(lead)
      assert.deepEqual(lead.handlerErrors, [])
      succeeded = true
      return result
    } finally {
      await lead.close()
      if (succeeded) assert.deepEqual(lead.handlerErrors, [])
    }
  }
  return { gate, withLead }
}
