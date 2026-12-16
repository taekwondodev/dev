import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { errorText } from '../core/error-text.ts'
import { resumeCandidates, checkoutInspectionFailedText } from './command.ts'
import { authorityPaths, taskArtifactsPath } from './authority-root.ts'
import type { IsolateTarget, WorkspaceView } from './domain.ts'
import { SWITCH_REQUESTED, switchNotRequested } from './model-text.ts'
import { agentNextText } from './labels.ts'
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

export const executeWorkspaceTool = async (
  options: WorkspaceToolOptions,
  input: unknown,
  signal: AbortSignal | undefined,
  context: ExtensionContext
) => {
  const resume = Effect.fnUntraced(function* (
    decoded: Extract<WorkspaceToolInput, { readonly action: 'resume' }>
  ) {
    const attachment = options.attachment()
    const views = yield* options.lifecycle
      .inspect({ taskId: decoded.taskId })
      .pipe(Effect.mapError(error => refuse(checkoutInspectionFailedText(error.message))))
    const declined = options.declinedSwitch(attachment)
    if (declined !== undefined) return yield* refuse(switchNotRequested(declined))
    const candidates = resumeCandidates(views, decoded.taskId)
    const candidate =
      decoded.workspaceId === undefined
        ? candidates.find(() => candidates.length === 1)
        : candidates.find(entry => entry.view.workspaceId === decoded.workspaceId)
    if (candidate === undefined) {
      const resumable = candidates.map(entry => viewText(entry.view)).join(' | ')
      if (candidates.length === 0)
        return yield* refuse(
          `Task ${decoded.taskId} has no checkout you can resume: ${views.map(viewText).join(' | ') || 'no saved checkouts'}`
        )
      if (decoded.workspaceId === undefined)
        return yield* refuse(
          `Task ${decoded.taskId} has several paused checkouts; pass one workspaceId: ${resumable}`
        )
      const selected = views.filter(view => view.workspaceId === decoded.workspaceId).map(viewText)
      return yield* refuse(
        `Checkout ${decoded.workspaceId} is not resumable for task ${decoded.taskId}: ${selected.join(' | ') || 'checkout not found'}. Resumable: ${resumable}`
      )
    }
    const { binding } = attachment
    if (candidate.view.workspaceId === binding.workspaceId && binding.taskId === decoded.taskId) {
      const value = {
        resumed: 'already-here',
        taskId: decoded.taskId,
        workspaceId: binding.workspaceId,
      }
      return { value, model: value, terminate: false }
    }
    const handoff = yield* attachment
      .select(candidate.selection)
      .pipe(Effect.mapError(error => refuse(`Could not switch checkouts: ${error.message}`)))
    const request = options.requestSwitch(handoff, 'tool-resume', attachment, context)
    if (request !== 'requested') return yield* refuse(switchNotRequested(request))
    const value = {
      resumed: 'requested',
      taskId: decoded.taskId,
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
    const target: IsolateTarget = {
      ...(decoded.branch === undefined ? {} : { branch: decoded.branch }),
      ...(decoded.newBranch === undefined ? {} : { newBranch: decoded.newBranch }),
      ...(decoded.from === undefined ? {} : { from: decoded.from }),
    }
    const result = yield* attachment
      .isolate(Object.keys(target).length === 0 ? undefined : target)
      .pipe(Effect.mapError(error => refuse(`Could not isolate checkout: ${error.message}`)))
    if (result.kind === 'already-isolated') {
      const value = {
        isolated: 'already-isolated',
        path: result.path,
        ...(result.head === undefined ? {} : { head: result.head }),
      }
      return {
        value,
        model: {
          ...value,
          note: 'This conversation already uses its own isolated worktree; run git switch here directly if you need another branch.',
        },
        terminate: false,
      }
    }
    const request = options.requestSwitch(result.handoff, 'tool-isolate', attachment, context)
    if (request !== 'requested') return yield* refuse(switchNotRequested(request))
    const value = {
      isolated: 'requested',
      workspaceId: result.handoff.target.workspaceId,
      path: result.handoff.target.cwd,
      ...(result.handoff.head === undefined ? {} : { head: result.handoff.head }),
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

  const artifacts = Effect.fnUntraced(function* () {
    const attachment = options.attachment()
    const admitted = yield* attachment
      .authorize({ kind: 'write', cwd: attachment.binding.cwd })
      .pipe(Effect.mapError(error => refuse(`No permission to write: ${error.message}`)))
    if (admitted.kind === 'handoff') {
      const request = options.requestSwitch(admitted.handoff, 'tool-artifacts', attachment, context)
      if (request !== 'requested')
        return yield* refuse(
          `No directory was created: ${admitted.handoff.reason}. ${switchNotRequested(request)}`
        )
      const value = { artifacts: 'switch-requested', reason: admitted.handoff.reason }
      return {
        value,
        model: {
          ...value,
          note: `${SWITCH_REQUESTED} Dev creates the task folder once the switch completes and reports its path there.`,
        },
        terminate: true,
      }
    }
    const { taskId } = admitted.grant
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

  const setTarget = Effect.fnUntraced(function* (
    decoded: Extract<WorkspaceToolInput, { readonly action: 'set-target' }>
  ) {
    const { binding } = options.attachment()
    const taskId = decoded.taskId ?? binding.taskId
    if (taskId === undefined)
      return yield* refuse(
        'This conversation gets a task when dev first allows a write. Pass taskId to select another task.'
      )
    yield* options.lifecycle
      .recordTarget({ taskId, target: decoded.target })
      .pipe(
        Effect.mapError(error => refuse(`Could not save the destination branch: ${error.message}`))
      )
    const value = { recorded: 'target', taskId, target: decoded.target }
    return { value, model: value, terminate: false }
  })

  const run: Effect.Effect<ToolReply, WorkspaceToolError> = decodeInput(input, {
    onExcessProperty: 'error',
  }).pipe(
    Effect.mapError(cause => refuse(cause.message)),
    Effect.flatMap((decoded): Effect.Effect<ToolReply, WorkspaceToolError> => {
      switch (decoded.action) {
        case 'resume':
          return resume(decoded)
        case 'isolate':
          return isolate(decoded)
        case 'set-target':
          return setTarget(decoded)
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
