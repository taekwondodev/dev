import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { errorText } from '../core/error-text.ts'
import { authorityPaths, taskArtifactsPath } from './authority-root.ts'
import {
  checkoutInspectionFailedText,
  existingTaskArtifacts,
  resumableWorkspaces,
  resolveTaskId,
  resumeCandidates,
} from './command.ts'
import type { IsolateTarget, WorkspaceView } from './domain.ts'
import { worktreeStatus } from './git.ts'
import { agentNextText, describedHead } from './labels.ts'
import { SWITCH_REQUESTED, switchNotRequested } from './model-text.ts'
import { privateDirectory } from './platform.ts'
import {
  WorkspaceToolError,
  WorkspaceToolInputSchema,
  type WorkspaceToolInput,
  type WorkspaceToolOptions,
} from './tool.ts'

const decodeInput = Schema.decodeUnknownEffect(WorkspaceToolInputSchema)
const refuse = (message: string) => new WorkspaceToolError({ message })

const viewText = (view: WorkspaceView): string =>
  `${view.workspaceId} at ${view.path} is ${view.outcome}: ${view.reason} ${agentNextText(view.nextAction)}`

interface ToolReply {
  readonly value: object
  readonly model: object
  readonly terminate: boolean
}

const sourceDirtyCounts = (
  cwd: string
): { readonly tracked: number; readonly untracked: number } | undefined => {
  try {
    const status = worktreeStatus(cwd)
    if (status.tracked.length === 0 && status.untracked.length === 0) return undefined
    return { tracked: status.tracked.length, untracked: status.untracked.length }
  } catch {
    return undefined
  }
}

export const executeWorkspaceTool = async (
  options: WorkspaceToolOptions,
  input: unknown,
  signal: AbortSignal | undefined,
  context: ExtensionContext
) => {
  const status = Effect.fnUntraced(function* () {
    const { binding } = options.attachment()
    const views = yield* options.lifecycle
      .inspect({ cwd: binding.cwd })
      .pipe(Effect.mapError(error => refuse(checkoutInspectionFailedText(error.message))))
    const currentView = views.find(view => view.workspaceId === binding.workspaceId)
    const artifactsPath = existingTaskArtifacts(options.lifecycle.root, binding.taskId)
    const paused = resumableWorkspaces(views)
      .filter(candidate => candidate.view.workspaceId !== binding.workspaceId)
      .map(({ view }) => {
        const entry: Record<string, unknown> = {
          taskId: view.taskId,
          workspaceId: view.workspaceId,
          path: view.path,
        }
        if (view.head !== undefined) entry.head = describedHead(view.head)
        return entry
      })
    const value = {
      workspaceId: binding.workspaceId,
      ...(binding.taskId === undefined ? {} : { taskId: binding.taskId }),
      cwd: binding.cwd,
      ...(currentView === undefined
        ? {}
        : {
            origin: currentView.origin,
            ...(currentView.head === undefined ? {} : { head: describedHead(currentView.head) }),
          }),
      ...(artifactsPath === undefined ? {} : { artifactsPath }),
      paused,
    }
    return { value, model: value, terminate: false }
  })

  const resume = Effect.fnUntraced(function* (
    decoded: Extract<WorkspaceToolInput, { readonly action: 'resume' }>
  ) {
    const attachment = options.attachment()
    const taskId = yield* resolveTaskId(options.lifecycle, decoded.taskId).pipe(
      Effect.mapError(error => refuse(error.message))
    )
    const views = yield* options.lifecycle
      .inspect({ taskId })
      .pipe(Effect.mapError(error => refuse(checkoutInspectionFailedText(error.message))))
    const declined = options.declinedSwitch(attachment)
    if (declined !== undefined) return yield* refuse(switchNotRequested(declined))
    const candidates = resumeCandidates(views, taskId)
    const workspacePrefix = decoded.workspaceId?.toLowerCase()
    const matchedCandidates =
      workspacePrefix === undefined
        ? candidates
        : candidates.filter(entry => entry.view.workspaceId.startsWith(workspacePrefix))
    const candidate = matchedCandidates.length === 1 ? matchedCandidates[0] : undefined
    if (candidate === undefined) {
      const resumable = candidates.map(entry => viewText(entry.view)).join(' | ')
      if (candidates.length === 0)
        return yield* refuse(
          `Task ${taskId} has no checkout you can resume: ${views.map(viewText).join(' | ') || 'no saved checkouts'}`
        )
      if (decoded.workspaceId === undefined)
        return yield* refuse(
          `Task ${taskId} has several paused checkouts; pass one workspaceId: ${resumable}`
        )
      if (matchedCandidates.length > 1)
        return yield* refuse(
          `Checkout prefix ${decoded.workspaceId} matches several paused checkouts for task ${taskId}; pass more characters: ${matchedCandidates.map(entry => entry.view.workspaceId).join(', ')}`
        )
      const selected = views
        .filter(view => view.workspaceId.startsWith(workspacePrefix ?? ''))
        .map(viewText)
      return yield* refuse(
        `Checkout ${decoded.workspaceId} is not resumable for task ${taskId}: ${selected.join(' | ') || 'checkout not found'}. Resumable: ${resumable}`
      )
    }
    const { binding } = attachment
    if (candidate.view.workspaceId === binding.workspaceId && binding.taskId === taskId) {
      const value = {
        resumed: 'already-here',
        taskId,
        workspaceId: binding.workspaceId,
      }
      return { value, model: value, terminate: false }
    }
    const { request } = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        if (signal?.aborted) return yield* refuse('The tool call was cancelled')
        const handoff = yield* attachment
          .select(candidate.selection)
          .pipe(Effect.mapError(error => refuse(`Could not switch checkouts: ${error.message}`)))
        const nextRequest = options.requestSwitch(handoff, 'tool-resume', attachment, context)
        return { request: nextRequest }
      })
    )
    if (request !== 'requested') return yield* refuse(switchNotRequested(request))
    const value = {
      resumed: 'requested',
      taskId,
      workspaceId: candidate.view.workspaceId,
      path: candidate.view.path,
    }
    return {
      value,
      model: {
        ...value,
        note: `${SWITCH_REQUESTED} No other calls run meanwhile.`,
      },
      terminate: true,
    }
  })

  const isolate = Effect.fnUntraced(function* (
    decoded: Extract<WorkspaceToolInput, { readonly action: 'isolate' }>
  ) {
    const attachment = options.attachment()
    const declined = options.declinedSwitch(attachment)
    if (declined !== undefined) return yield* refuse(switchNotRequested(declined))
    const sourceCwd = attachment.binding.cwd
    const target: IsolateTarget = {
      ...(decoded.branch === undefined ? {} : { branch: decoded.branch }),
      ...(decoded.newBranch === undefined ? {} : { newBranch: decoded.newBranch }),
      ...(decoded.from === undefined ? {} : { from: decoded.from }),
    }
    const outcome = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        if (signal?.aborted) return yield* refuse('The tool call was cancelled')
        const result = yield* attachment
          .isolate(Object.keys(target).length === 0 ? undefined : target)
          .pipe(Effect.mapError(error => refuse(`Could not isolate checkout: ${error.message}`)))
        if (result.kind === 'already-isolated') return { kind: 'already-isolated' as const, result }
        const sourceDirty = sourceDirtyCounts(sourceCwd)
        const request = options.requestSwitch(result.handoff, 'tool-isolate', attachment, context)
        return { kind: 'handoff' as const, result, sourceDirty, request }
      })
    )
    if (outcome.kind === 'already-isolated') {
      const value = {
        isolated: 'already-isolated',
        path: outcome.result.path,
        ...(outcome.result.head === undefined ? {} : { head: outcome.result.head }),
      }
      return {
        value,
        model: {
          ...value,
          note:
            options.sandboxed === true
              ? 'This conversation already uses its own isolated worktree; ask the user to run !git switch <branch> on the host if you need another branch.'
              : 'This conversation already uses its own isolated worktree; run git switch here directly if you need another branch.',
        },
        terminate: false,
      }
    }
    const { result, sourceDirty, request } = outcome
    if (request !== 'requested') return yield* refuse(switchNotRequested(request))
    const value = {
      isolated: 'requested',
      workspaceId: result.handoff.target.workspaceId,
      path: result.handoff.target.cwd,
      ...(result.handoff.head === undefined ? {} : { head: result.handoff.head }),
      ...(sourceDirty === undefined ? {} : { sourceDirty: { ...sourceDirty, path: sourceCwd } }),
    }
    const dirtyNotice =
      sourceDirty === undefined
        ? ''
        : ` Uncommitted changes (${sourceDirty.tracked} tracked, ${sourceDirty.untracked} untracked) stayed in ${sourceCwd} and were not copied.`
    return {
      value,
      model: {
        ...value,
        note: `${SWITCH_REQUESTED} No other calls run meanwhile.${dirtyNotice}`,
      },
      terminate: true,
    }
  })

  const artifacts = Effect.fnUntraced(function* () {
    const attachment = options.attachment()
    const outcome = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        if (signal?.aborted) return yield* refuse('The tool call was cancelled')
        const admitted = yield* attachment
          .authorize({ kind: 'write', cwd: attachment.binding.cwd })
          .pipe(Effect.mapError(error => refuse(`No permission to write: ${error.message}`)))
        if (admitted.kind === 'handoff') {
          const request = options.requestSwitch(
            admitted.handoff,
            'tool-artifacts',
            attachment,
            context
          )
          return { kind: 'handoff' as const, admitted, request }
        }
        return { kind: 'ready' as const, admitted }
      })
    )
    if (outcome.kind === 'handoff') {
      if (outcome.request !== 'requested')
        return yield* refuse(
          `No directory was created: ${outcome.admitted.handoff.reason}. ${switchNotRequested(outcome.request)}`
        )
      const value = { artifacts: 'switch-requested', reason: outcome.admitted.handoff.reason }
      return {
        value,
        model: {
          ...value,
          note: `${SWITCH_REQUESTED} Dev creates the task folder once the switch completes and reports its path there.`,
        },
        terminate: true,
      }
    }
    const { taskId } = outcome.admitted.grant
    if (taskId === undefined) return yield* refuse('Dev could not find a task for this write')
    const paths = authorityPaths(options.lifecycle.root)
    const path = taskArtifactsPath(paths, taskId)
    yield* Effect.try({
      try: () => {
        privateDirectory(paths.artifacts, true)
        privateDirectory(path, true)
      },
      catch: cause => refuse(`Could not create the task folder: ${errorText(cause)}`),
    })
    return {
      value: { artifacts: 'ready', taskId, path },
      model: { artifacts: 'ready', path },
      terminate: false,
    }
  })

  const run: Effect.Effect<ToolReply, WorkspaceToolError> = decodeInput(input, {
    onExcessProperty: 'error',
  }).pipe(
    Effect.mapError(cause => refuse(cause.message)),
    Effect.flatMap((decoded): Effect.Effect<ToolReply, WorkspaceToolError> => {
      switch (decoded.action) {
        case 'status':
          return status()
        case 'resume':
          return resume(decoded)
        case 'isolate':
          return isolate(decoded)
        case 'artifacts':
          return artifacts()
      }
    })
  )
  const outcome = await options.runPromise(
    Effect.exit(
      signal === undefined
        ? run
        : Effect.raceFirst(
            run,
            Effect.callback<never, WorkspaceToolError>(resumeEffect => {
              const onAbort = () => resumeEffect(Effect.fail(refuse('The tool call was cancelled')))
              if (signal.aborted) {
                onAbort()
                return Effect.void
              }
              signal.addEventListener('abort', onAbort, { once: true })
              return Effect.sync(() => signal.removeEventListener('abort', onAbort))
            })
          )
    )
  )
  if (Exit.isSuccess(outcome))
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(outcome.value.model) }],
      details: outcome.value.value,
      ...(outcome.value.terminate ? { terminate: true } : {}),
    }

  throw new Error(errorText(Cause.squash(outcome.cause)))
}
