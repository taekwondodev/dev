import * as Effect from 'effect/Effect'
import type {
  EditOperations,
  ExtensionAPI,
  ToolCallEventResult,
  WriteOperations,
} from '@earendil-works/pi-coding-agent'
import { errorText } from '../core/error-text.ts'
import { defaultAuthorityRoot } from './authority-root.ts'
import { WorkspaceError } from './domain.ts'
import { makeNativeWrites } from './native-write.ts'
import { classifyWriteDestination, decodeWriteOperand, type WriteScope } from './paths.ts'

export const NON_GIT_SESSION_GUIDANCE =
  'This conversation started outside a Git repository. You can read files anywhere, edit non-Git files, read web pages, and run background commands or read-only delegated agents. Write and edit calls cannot modify files inside a Git repository; ask the user to open dev inside that repository when they want to change a repository.'

export interface UnboundHostOptions {
  readonly authorityRoot?: string
}

export interface UnboundHost {
  readonly extensionFactory: (api: ExtensionAPI) => void
  readonly writeOperations: WriteOperations
  readonly editOperations: EditOperations
  readonly close: Effect.Effect<void>
}

const isNativeWriteTool = (toolName: string): boolean => toolName === 'write' || toolName === 'edit'

export const makeUnboundHost = (options: UnboundHostOptions = {}): UnboundHost => {
  const scope: WriteScope = {
    checkout: undefined,
    authorityRoot: options.authorityRoot ?? defaultAuthorityRoot(),
  }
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
    },
  }
}
