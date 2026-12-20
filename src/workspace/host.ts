import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import type * as Scope from 'effect/Scope'
import type {
  EditOperations,
  ExtensionAPI,
  ExtensionCommandContext,
  SessionManager,
  ToolCallEventResult,
  WriteOperations,
} from '@earendil-works/pi-coding-agent'
import { verbCompletions } from '../core/command-completions.ts'
import { errorText } from '../core/error-text.ts'
import { resolveIdentityGit } from '../core/git-env.ts'
import { PI_VIRTUAL_MODEL_API } from '../core/pi-internals.ts'
import { defaultAuthorityRoot } from './authority-root.ts'
import type { ResumeCandidate, WorkspaceCommandError } from './command.ts'
import {
  WorkspaceError,
  type RepositoryRoot,
  type WorkspaceAttachment,
  type WorkspaceBinding,
  type WorkspaceId,
} from './domain.ts'
import { classifyWriteDestination, decodeWriteOperand, isWithin, type WriteScope } from './paths.ts'
import {
  isFastPassToolEffect,
  makeHostAdmission,
  makePendingShellQueue,
  makeShellAuthorizer,
  resolveToolEffect,
} from './host/admission.ts'
import { preserveCacheAcrossWorkspaceSwitch } from './host/cache-preserving-switch.ts'
import { makeHostHandoff } from './host/handoff.ts'
import { makeHostRuntime } from './host/runtime.ts'
import {
  CONVERSATION_NOT_SWITCHED,
  display,
  makeHostState,
  notify,
  piCall,
  type WorkspaceHost,
  type WorkspaceHostOptions,
} from './host/state.ts'
import { notDoneWhileBlocked } from './model-text.ts'
import { makeNativeWrites } from './native-write.ts'
import { makeWorkspaceShell } from './shell.ts'
import { makeWorkspaceTool } from './tool.ts'

export {
  keptConversationGuidance,
  noUiTrustContext,
  sameConversation,
  WorkspaceHostError,
  type RuntimeWorkspace,
  type WorkspaceHost,
  type WorkspaceHostOptions,
} from './host/state.ts'

const alreadyWorksFor = (taskId: WorkspaceId, binding: WorkspaceBinding): string =>
  `This conversation already works for task ${taskId} in ${binding.cwd}.`

const isAllowedWhileBlocked = (command: string): boolean =>
  command === '/workspace' ||
  command === '/workspace list' ||
  command.startsWith('/workspace inspect ') ||
  command.startsWith('/workspace check ') ||
  command === '/quit' ||
  command === '/exit'

export const makeWorkspaceHost = Effect.fnUntraced(function* (
  options: WorkspaceHostOptions
): Effect.fn.Return<WorkspaceHost, never, Scope.Scope | RepositoryRoot> {
  resolveIdentityGit()
  const state = yield* makeHostState(options)
  const nativeWrites = makeNativeWrites({
    runPromise: state.runPromise,
    onError: message => notify(state.currentContext, message, 'error'),
  })
  const pendingShells = makePendingShellQueue(state)
  const shell = yield* makeWorkspaceShell(makeShellAuthorizer(state, pendingShells))
  const handoff = makeHostHandoff(state, {
    stopShell: shell.stop,
    settleAllPendingShells: pendingShells.settleAll,
  })
  const admission = yield* makeHostAdmission(state, {
    nativeWrites,
    shell,
    pendingShells,
    requestHandoff: handoff.requestHandoff,
  })
  const runtimeLifecycle = makeHostRuntime(state, {
    settleNativeWrites: nativeWrites.settle,
    stopShell: shell.stop,
    settleAllPendingShells: pendingShells.settleAll,
  })

  const resumeChoice = Effect.fnUntraced(function* (
    taskId: WorkspaceId | undefined,
    binding: WorkspaceBinding,
    context: ExtensionCommandContext
  ): Effect.fn.Return<ResumeCandidate | string | undefined, WorkspaceError> {
    const { notResumableText, resumableRowText, resumableWorkspaces } = yield* state.loadCommand
    let candidates: readonly ResumeCandidate[]
    if (taskId === undefined) {
      if (!context.hasUI)
        return 'The list of paused work needs an interactive session; name the task instead: /workspace resume <task-id>.'
      const root = yield* state.repositoryRoot.resolve(context.cwd)
      if (root === undefined) return '/workspace resume requires a Git repository.'
      const views = yield* state.authority.inspect({ cwd: root })
      candidates = resumableWorkspaces(views)
      if (candidates.length === 0) return notResumableText({ repositoryRoot: root }, views)
    } else {
      const views = yield* state.authority.inspect({ taskId })
      candidates = resumableWorkspaces(views)
      const [only] = candidates
      if (only === undefined)
        return binding.taskId === taskId
          ? alreadyWorksFor(taskId, binding)
          : notResumableText({ taskId }, views)
      if (candidates.length === 1) return only
      if (!context.hasUI)
        return `Task ${taskId} retains several checkouts; choosing one needs an interactive session.`
    }
    const now = yield* Clock.currentTimeMillis
    const rows = candidates.map(candidate => resumableRowText(candidate, now))
    const choice = yield* piCall(() => context.ui.select('Resume paused work in:', rows))
    return choice === undefined ? undefined : candidates[rows.indexOf(choice)]
  })

  const resumeRefusal = (
    context: ExtensionCommandContext,
    source: WorkspaceAttachment
  ): string | undefined => {
    const cause = state.blockCause(source)
    if (cause !== undefined) return notDoneWhileBlocked(cause, CONVERSATION_NOT_SWITCHED)
    if (!context.isIdle())
      return 'A turn is still running, so the conversation was not switched; run /workspace resume again once it ends.'
    return undefined
  }

  const resumeCommand = Effect.fnUntraced(function* (
    api: ExtensionAPI,
    args: readonly string[],
    context: ExtensionCommandContext
  ): Effect.fn.Return<void, WorkspaceCommandError> {
    const { idRef, resolveTaskId, WorkspaceCommandError: CommandError } = yield* state.loadCommand
    const say = (text: string): void => display(api, context, { text })
    if (args.length > 1)
      return yield* new CommandError({
        message: 'Usage: /workspace resume [task-id]',
        exitCode: 2,
      })
    const rawTaskRef = args[0] === undefined ? undefined : yield* idRef(args[0], 'Task')
    const attachment = state.activeAttachment
    const busy = resumeRefusal(context, attachment)
    if (busy !== undefined) return say(busy)
    const requested = yield* Effect.gen(function* () {
      const taskId =
        rawTaskRef === undefined ? undefined : yield* resolveTaskId(state.authority, rawTaskRef)
      const chosen = yield* resumeChoice(taskId, attachment.binding, context)
      if (chosen === undefined) return undefined
      const late = resumeRefusal(context, attachment)
      if (late !== undefined) return late
      if (typeof chosen === 'string') return chosen
      const { binding } = attachment
      if (
        chosen.view.workspaceId === binding.workspaceId &&
        chosen.selection.taskId === binding.taskId
      )
        return alreadyWorksFor(chosen.selection.taskId, binding)
      const request = handoff.requestHandoff(
        yield* attachment.select(chosen.selection),
        'user-resume',
        context,
        true,
        attachment
      )
      return request === 'requested'
        ? undefined
        : notDoneWhileBlocked(request, CONVERSATION_NOT_SWITCHED)
    }).pipe(
      Effect.catch(error => Effect.succeed(`The conversation was not switched: ${error.message}`))
    )
    if (requested !== undefined) say(requested)
  })

  const workspaceCommand = Effect.fnUntraced(
    function* (api: ExtensionAPI, args: string, context: ExtensionCommandContext) {
      const tokens = args.trim() ? args.trim().split(/\s+/) : []
      if (tokens[0] === 'resume') return yield* resumeCommand(api, tokens.slice(1), context)
      const {
        isReleaseCommand,
        parseWorkspaceCommand,
        releaseRedirect,
        runReadOnlyWorkspaceCommand,
      } = yield* state.loadCommand
      const command = yield* parseWorkspaceCommand(tokens)
      if (isReleaseCommand(command)) {
        display(api, context, {
          text: releaseRedirect(command),
        })
        return
      }
      const { binding } = state.activeAttachment
      const result = yield* runReadOnlyWorkspaceCommand(Effect.succeed(state.authority), command, {
        repositoryRoot: state.repositoryRoot.resolve(context.cwd),
        current: {
          workspaceId: binding.workspaceId,
          ...(binding.taskId === undefined ? {} : { taskId: binding.taskId }),
          effectiveCwd: context.cwd,
          conversation: binding.conversation,
        },
      })
      display(api, context, result)
    },
    (effect, api, _args, context) =>
      effect.pipe(
        Effect.catchTag('WorkspaceCommandError', error =>
          Effect.sync(() => display(api, context, { text: error.message }))
        )
      )
  )

  return {
    get attachment() {
      return state.activeAttachment
    },
    get delegatedCwds() {
      return state.delegatedCwds()
    },
    shellOperations: shell.operations,
    writeOperations: nativeWrites.writeOperations,
    editOperations: nativeWrites.editOperations,
    isParked: state.isBlocked,
    blockedAccess: didNotRun => state.blockedNow(didNotRun),
    isDetached: () => state.isDetached(),
    requestHandoff: (nextHandoff, source, context) =>
      handoff.requestHandoff(nextHandoff, 'tool-call', context, false, source),
    prepareRuntime: runtimeLifecycle.prepareRuntime,
    commitRuntime: runtimeLifecycle.commitRuntime,
    bindRuntime: runtimeLifecycle.bindRuntime,
    close: runtimeLifecycle.close,
    extensionFactory(api) {
      state.currentApi = api
      api.on('session_start', (_event, context) => {
        state.currentContext = context
        if (
          state.activeAttachment.binding.conversation.sessionId ===
          context.sessionManager.getSessionId()
        )
          state.activeManager = context.sessionManager as SessionManager
      })

      api.on('context_with_system', (event, context) => {
        const selected = context.model
        const activeModel =
          selected && selected.api === PI_VIRTUAL_MODEL_API
            ? state.runtime?.session.routedModel?.model
            : selected
        const messages = preserveCacheAcrossWorkspaceSwitch(activeModel, event.messages)
        return messages === undefined ? undefined : { messages }
      })

      api.on('tool_call', (event, context) => {
        if (!state.isBlocked() && isFastPassToolEffect(resolveToolEffect(api, event.toolName)))
          return undefined
        return state.runPromise(admission.safeToolCall(api, event, context))
      })

      api.on('tool_execution_end', (event, context) => {
        if (!nativeWrites.has(event.toolCallId) && !pendingShells.hasAny()) {
          admission.clearReaderWarning(event.toolCallId)
          state.flushArmedTurnEnds(context)
          return undefined
        }
        return state.runPromise(
          nativeWrites.finish(event.toolCallId).pipe(
            Effect.andThen(pendingShells.settleUnconsumed(event.toolCallId, context)),
            Effect.ensuring(
              Effect.sync(() => {
                admission.clearReaderWarning(event.toolCallId)
                state.flushArmedTurnEnds(context)
              })
            )
          )
        )
      })

      api.on('tool_result', event => {
        const warning = admission.takeReaderWarning(event.toolCallId)
        if (warning === undefined) return
        return {
          content: [...event.content, { type: 'text', text: `[dev workspace] ${warning}` }],
          ...(event.structuredContent === undefined
            ? {}
            : { structuredContent: event.structuredContent }),
        }
      })

      api.on('user_bash', (event, context) =>
        state.runPromise(admission.handleUserBash(event, context))
      )

      api.on('turn_end', (event, context) => handoff.handleTurnEnd(event, context))

      api.on('agent_before_settle', event => {
        if (!state.isBlocked()) return
        return { entries: event.entries, continue: false }
      })

      api.on('input', (event, _context) => {
        if (!state.isBlocked() || event.source === 'extension') return
        if (isAllowedWhileBlocked(event.text.trim())) return
        state.preserveUserInput(event.text)
        return { action: 'handled' }
      })

      api.on('session_shutdown', event =>
        state.runPromise(
          runtimeLifecycle.sessionShutdown(event.reason).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                state.currentContext = undefined
              })
            )
          )
        )
      )

      api.registerCommand('workspace', {
        description: 'Show checkouts, or resume, inspect or check a task',
        getArgumentCompletions: verbCompletions([
          {
            verb: 'list',
            description: "This repository's tasks and where this conversation works (default)",
          },
          {
            verb: 'resume',
            arguments: '[task-id]',
            description: 'Continue paused work here: its files and task, not its old chat',
          },
          {
            verb: 'inspect',
            arguments: '<task-id>',
            description: "A task's checkouts and next safe action",
          },
          {
            verb: 'check',
            arguments: '<task-id>',
            description: 'Whether a task is finished: destination branch, blockers and evidence',
          },
          {
            verb: 'release',
            arguments: '<task-id>',
            description: "Show the terminal command that discards a task's checkouts",
          },
        ]),
        handler: (args, context) => state.runPromise(workspaceCommand(api, args, context)),
      })

      api.registerTool(
        makeWorkspaceTool({
          lifecycle: state.authority,
          attachment: () => state.activeAttachment,
          runPromise: state.runPromise,
          requestSwitch: (nextHandoff, origin, source, context) =>
            handoff.requestHandoff(nextHandoff, origin, context, false, source),
          declinedSwitch: state.declinedSwitch,
        })
      )
    },
  }
})

export const NON_GIT_SESSION_GUIDANCE =
  'This conversation started outside a Git repository. You can read files anywhere, edit non-Git files, read web pages, and run background commands or read-only delegated agents. Write and edit calls cannot modify files inside a Git repository; ask the user to open dev inside that repository when they want to change a repository.'

export interface UnboundHostOptions {
  readonly authorityRoot?: string
  readonly dataHome?: string
  readonly canResumeSession?: (targetSessionFile: string) => Effect.Effect<string | undefined>
}

export interface UnboundHost {
  readonly extensionFactory: (api: ExtensionAPI) => void
  readonly writeOperations: WriteOperations
  readonly editOperations: EditOperations
  readonly close: Effect.Effect<void>
}

const isNativeWriteTool = (toolName: string): boolean => toolName === 'write' || toolName === 'edit'

const canonicalDirOrResolved = (path: string): string => {
  const resolved = resolve(path)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

export const makeUnboundHost = (options: UnboundHostOptions = {}): UnboundHost => {
  const scope: WriteScope = {
    checkout: undefined,
    authorityRoot: options.authorityRoot ?? defaultAuthorityRoot(),
  }
  const protectedDataHome =
    options.dataHome === undefined ? undefined : canonicalDirOrResolved(options.dataHome)
  const { canResumeSession } = options
  let closed = false
  const nativeWrites = makeNativeWrites({
    runPromise: Effect.runPromise,
    onError: () => undefined,
  })
  const validate = Effect.suspend(() =>
    closed
      ? Effect.fail(
          new WorkspaceError({
            outcome: 'blocked',
            message: 'This conversation is closing',
          })
        )
      : Effect.void
  )

  const handleWriteCall = (
    toolCallId: string,
    cwd: string,
    input: unknown
  ): Effect.Effect<ToolCallEventResult | undefined> =>
    Effect.gen(function* () {
      if (closed)
        return {
          block: true,
          reason: 'This conversation is closing; no file changed.',
        }
      const path = yield* Effect.try({
        try: () => decodeWriteOperand(input),
        catch: cause => errorText(cause),
      })
      const destination = yield* Effect.try({
        try: () => classifyWriteDestination(scope, cwd, path),
        catch: cause => errorText(cause),
      })
      if (destination.kind === 'foreign')
        return {
          block: true,
          reason: `Cannot modify files inside Git repository ${destination.checkout} from a conversation started outside Git. Nothing changed. Open dev inside that repository instead (for example: dev --cwd ${destination.checkout}).`,
        }
      if (destination.kind !== 'external')
        return {
          block: true,
          reason: `Cannot write ${path}: only regular files outside Git repositories can be modified in this conversation. Nothing changed.`,
        }
      if (protectedDataHome !== undefined && isWithin(protectedDataHome, destination.path))
        return {
          block: true,
          reason: 'Dev private storage is not writable. Choose a file outside it. Nothing changed.',
        }
      yield* nativeWrites
        .admit({
          toolCallId,
          scope,
          destination,
          lifecycle: { kind: 'local', validate },
        })
        .pipe(Effect.mapError(error => error.message))
      return undefined
    }).pipe(
      Effect.catch(reason =>
        Effect.succeed<ToolCallEventResult>({
          block: true,
          reason: `The file did not change: ${reason}`,
        })
      )
    )

  return {
    writeOperations: nativeWrites.writeOperations,
    editOperations: nativeWrites.editOperations,
    close: Effect.suspend(() => {
      closed = true
      return nativeWrites.settle
    }),
    extensionFactory(api) {
      api.on('tool_call', (event, context) => {
        if (!isNativeWriteTool(event.toolName)) return undefined
        return Effect.runPromise(handleWriteCall(event.toolCallId, context.cwd, event.input))
      })
      api.on('tool_execution_end', event => {
        if (!nativeWrites.has(event.toolCallId)) return undefined
        return Effect.runPromise(nativeWrites.finish(event.toolCallId))
      })
      api.on('session_before_switch', async (event, context) => {
        if (
          event.reason !== 'resume' ||
          event.targetSessionFile === undefined ||
          canResumeSession === undefined
        )
          return undefined
        const refusal = await Effect.runPromise(canResumeSession(event.targetSessionFile))
        if (refusal === undefined) return undefined
        if (context.hasUI) context.ui.notify(refusal, 'warning')
        return { cancel: true }
      })
      api.on('session_shutdown', () => Effect.runPromise(nativeWrites.settle))
    },
  }
}
