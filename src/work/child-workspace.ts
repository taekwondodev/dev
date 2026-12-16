import * as Effect from 'effect/Effect'
import type * as Pi from '@earendil-works/pi-coding-agent'
import { WorkspaceError, type WorkspaceGrant } from '../workspace/domain.ts'
import { classifyWriteDestination, decodeWriteOperand } from '../workspace/paths.ts'
import type { NativeWrites } from '../workspace/native-write.ts'
import { errorText } from '../core/error-text.ts'
import { isIntegratedCodemode, isIntegratedReader } from '../core/integrated-tools.ts'

const readTools = new Set(['read', 'grep', 'find', 'ls'])

export type ChildWorkspaceOperation =
  | 'read'
  | 'write'
  | { readonly kind: 'foreign-write'; readonly checkout: string }

export type CheckChildWorkspace = (
  operation: ChildWorkspaceOperation
) => Effect.Effect<void, WorkspaceError>

export type ChildWorkspaceTarget =
  | { readonly kind: 'bound'; readonly grant: WorkspaceGrant }
  | { readonly kind: 'unbound'; readonly cwd: string; readonly hasGit: boolean }

export const childWorkspaceExtension =
  (
    target: WorkspaceGrant | ChildWorkspaceTarget,
    authorityRoot: string,
    nativeWrites: NativeWrites,
    checkWorkspace: CheckChildWorkspace
  ): Pi.ExtensionFactory =>
  pi => {
    let grant: WorkspaceGrant | undefined
    if ('kind' in target) grant = target.kind === 'bound' ? target.grant : undefined
    else grant = target
    const access = grant === undefined ? 'read' : grant.access
    const hasGit =
      grant !== undefined || ('kind' in target && target.kind === 'unbound' && target.hasGit)
    const scope =
      grant === undefined
        ? undefined
        : {
            checkout: grant.checkout,
            authorityRoot,
            ...(grant.taskId === undefined ? {} : { taskId: grant.taskId }),
          }
    const findTool = (name: string) => {
      for (const candidate of pi.getAllTools()) {
        if (candidate.name === name) return candidate
      }
      return undefined
    }
    const admittedWrites = new Set<string>()
    pi.on('tool_result', event => {
      if (!admittedWrites.delete(event.toolCallId)) return undefined
      return Effect.runPromise(nativeWrites.finish(event.toolCallId))
    })
    pi.on('session_shutdown', () => {
      admittedWrites.clear()
      return Effect.runPromise(nativeWrites.settle)
    })
    pi.on('tool_call', event =>
      Effect.runPromise(
        Effect.gen(function* () {
          const tool = findTool(event.toolName)
          const builtin = tool?.sourceInfo.source === 'builtin'
          const nativeWrite =
            (event.toolName === 'write' || event.toolName === 'edit') &&
            (builtin ||
              (tool?.sourceInfo.source === 'sdk' &&
                tool.sourceInfo.path === `<sdk:${event.toolName}>`))
          const reviewGit =
            access === 'read' &&
            hasGit &&
            event.toolName === 'git_inspect' &&
            tool?.sourceInfo.source === 'sdk'
          const coordination = event.toolName === 'work' && tool?.sourceInfo.source === 'sdk'
          if (isIntegratedReader(tool) || isIntegratedCodemode(tool)) return undefined
          const read = (builtin && readTools.has(event.toolName)) || reviewGit || coordination
          if (!read && access !== 'write')
            return yield* new WorkspaceError({
              outcome: 'blocked',
              message: 'This agent has read-only access',
            })
          if (nativeWrite && grant !== undefined && scope !== undefined) {
            const destination = yield* Effect.try({
              try: () =>
                classifyWriteDestination(scope, grant.cwd, decodeWriteOperand(event.input)),
              catch: cause =>
                new WorkspaceError({
                  outcome: 'invalid',
                  message: `${event.toolName} did not run: ${errorText(cause)}`,
                }),
            })
            yield* destination.kind === 'foreign'
              ? checkWorkspace({ kind: 'foreign-write', checkout: destination.checkout })
              : checkWorkspace('write')
            yield* nativeWrites.admit({
              toolCallId: event.toolCallId,
              scope,
              destination,
              lifecycle: { kind: 'local', validate: Effect.void },
            })
            admittedWrites.add(event.toolCallId)
            return undefined
          }
          yield* checkWorkspace(read ? 'read' : 'write')
          return undefined
        }).pipe(Effect.catch(error => Effect.succeed({ block: true, reason: error.message })))
      )
    )
  }
