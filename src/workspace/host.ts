import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import * as Effect from 'effect/Effect'
import type * as Scope from 'effect/Scope'
import type {
  BashOperations,
  EditOperations,
  ExtensionAPI,
  SessionManager,
  ToolCallEventResult,
  WriteOperations,
} from '@earendil-works/pi-coding-agent'
import type { BashQuietObserver } from '../core/bash-quiet.ts'
import { USER_BASH_DONE_EVENT } from '../core/bash-tool.ts'
import { errorText } from '../core/error-text.ts'
import { resolveIdentityGit } from '../core/git-env.ts'
import { PI_VIRTUAL_MODEL_API } from '../core/pi-internals.ts'
import type { TecaSession } from '../core/teca-client.ts'
import { defaultAuthorityRoot } from './authority-root.ts'
import { WorkspaceError, type RepositoryRoot } from './domain.ts'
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
  makeHostState,
  notify,
  type WorkspaceHost,
  type WorkspaceHostOptions,
} from './host/state.ts'
import { makeNativeWrites } from './native-write.ts'
import { makeLocalQuietShell, makeWorkspaceShell } from './shell.ts'
import { makeTecaLocalQuietShell, makeTecaWorkspaceShell } from './teca-shell.ts'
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

export { USER_BASH_DONE_EVENT } from '../core/bash-tool.ts'

const isAllowedWhileBlocked = (command: string): boolean =>
  command === '/quit' || command === '/exit'

export const makeWorkspaceHost = Effect.fnUntraced(function* (
  options: WorkspaceHostOptions
): Effect.fn.Return<WorkspaceHost, never, Scope.Scope | RepositoryRoot> {
  resolveIdentityGit()
  const state = yield* makeHostState(options)
  const nativeWrites = makeNativeWrites({
    runPromise: state.runPromise,
    onError: message => notify(state.currentContext, message, 'error'),
    onWriteComplete: (path, checkout) => {
      options.sandbox?.recordDirtyPath(checkout ?? state.activeAttachment.binding.checkout, path)
    },
  })
  const pendingShells = makePendingShellQueue(state)
  const shellAuthorizer = makeShellAuthorizer(state, pendingShells)
  const nativeShell = yield* makeWorkspaceShell(shellAuthorizer)
  const shell =
    options.sandbox === undefined
      ? nativeShell
      : yield* makeTecaWorkspaceShell(shellAuthorizer, options.sandbox)
  const stopShells =
    options.sandbox === undefined
      ? nativeShell.stop
      : Effect.all([shell.stop, nativeShell.stop], { concurrency: 'unbounded', discard: true })
  const handoff = makeHostHandoff(state, {
    stopShell: stopShells,
    settleAllPendingShells: pendingShells.settleAll,
  })
  const admission = yield* makeHostAdmission(state, {
    nativeWrites,
    shell,
    userShell: nativeShell,
    pendingShells,
    requestHandoff: handoff.requestHandoff,
    onUserBash: () => {
      options.sandbox?.invalidateDirtyPaths()
      state.currentApi?.events.emit(USER_BASH_DONE_EVENT, undefined)
    },
  })
  const runtimeLifecycle = makeHostRuntime(state, {
    settleNativeWrites: nativeWrites.settle,
    stopShell: stopShells,
    settleAllPendingShells: pendingShells.settleAll,
  })

  return {
    get attachment() {
      return state.activeAttachment
    },
    get delegatedCwds() {
      return state.delegatedCwds()
    },
    shellOperations: shell.operations,
    hostShellOperations: nativeShell.operations,
    setBashQuietObserver: observer => {
      shell.setQuietObserver(observer)
      if (nativeShell !== shell) nativeShell.setQuietObserver(observer)
    },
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

      api.registerTool(
        makeWorkspaceTool({
          lifecycle: state.authority,
          attachment: () => state.activeAttachment,
          runPromise: state.runPromise,
          requestSwitch: (nextHandoff, origin, source, context) =>
            handoff.requestHandoff(nextHandoff, origin, context, false, source),
          declinedSwitch: state.declinedSwitch,
          ...(options.sandbox === undefined ? {} : { sandboxed: true }),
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
  readonly cwd?: string
  readonly canResumeSession?: (targetSessionFile: string) => Effect.Effect<string | undefined>
  readonly sandbox?: TecaSession
  readonly shellOperations?: BashOperations
}

export interface UnboundHost {
  readonly extensionFactory: (api: ExtensionAPI) => void
  readonly shellOperations: BashOperations
  readonly hostShellOperations: BashOperations
  readonly setBashQuietObserver: (observer: BashQuietObserver | undefined) => void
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
  let currentContext:
    | { readonly hasUI: boolean; readonly ui: { notify(message: string, type: 'error'): void } }
    | undefined
  let localShell
  if (options.shellOperations !== undefined) {
    localShell = { operations: options.shellOperations, setQuietObserver: () => undefined }
  } else if (options.sandbox === undefined) {
    localShell = makeLocalQuietShell()
  } else {
    localShell = makeTecaLocalQuietShell(options.sandbox)
  }
  let quietObserver: BashQuietObserver | undefined
  let hostShell: ReturnType<typeof makeLocalQuietShell> | undefined
  const getHostShell = () => {
    if (hostShell === undefined) {
      hostShell = makeLocalQuietShell()
      if (quietObserver !== undefined) hostShell.setQuietObserver(quietObserver)
    }
    return hostShell
  }
  const hostShellOperations: BashOperations = {
    exec: (command, cwd, execOptions) => getHostShell().operations.exec(command, cwd, execOptions),
  }
  const unboundRoot = options.cwd ?? options.sandbox?.primaryWorkspace
  const nativeWrites = makeNativeWrites({
    runPromise: Effect.runPromise,
    onError: message => {
      if (currentContext?.hasUI) currentContext.ui.notify(message, 'error')
    },
    onWriteComplete: (path, checkout) => {
      const root = checkout ?? unboundRoot
      if (root !== undefined) options.sandbox?.recordDirtyPath(root, path)
    },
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
    shellOperations: localShell.operations,
    hostShellOperations,
    setBashQuietObserver: observer => {
      quietObserver = observer
      localShell.setQuietObserver(observer)
      hostShell?.setQuietObserver(observer)
    },
    writeOperations: nativeWrites.writeOperations,
    editOperations: nativeWrites.editOperations,
    close: Effect.suspend(() => {
      closed = true
      return nativeWrites.settle
    }),
    extensionFactory(api) {
      api.on('session_start', (_event, context) => {
        currentContext = context
      })
      api.on('tool_call', (event, context) => {
        currentContext = context
        if (!isNativeWriteTool(event.toolName)) return undefined
        return Effect.runPromise(handleWriteCall(event.toolCallId, context.cwd, event.input))
      })
      api.on('user_bash', () => ({
        operations: {
          exec: async (command, cwd, execOptions) => {
            try {
              return await getHostShell().operations.exec(command, cwd, execOptions)
            } finally {
              options.sandbox?.invalidateDirtyPaths()
              api.events.emit(USER_BASH_DONE_EVENT, undefined)
            }
          },
        },
      }))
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
      api.on('session_shutdown', () => {
        currentContext = undefined
        return Effect.runPromise(nativeWrites.settle)
      })
    },
  }
}
