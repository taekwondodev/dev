import type { ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type * as Effect from 'effect/Effect'
import type * as JsonSchema from 'effect/JsonSchema'
import * as Schema from 'effect/Schema'
import {
  GitRefOperand,
  type WorkspaceAttachment,
  type WorkspaceHandoff,
  type WorkspaceLifecycle,
} from './domain.ts'
import type { SwitchRequest } from './model-text.ts'

const IdOperand = Schema.NonEmptyString.check(
  Schema.makeFilter(value =>
    value.length <= 36 &&
    /^[0-9a-fA-F][0-9a-fA-F-]*$/.test(value) &&
    value.replace(/-/g, '').length >= 6
      ? undefined
      : 'must be a full ID or at least 6 hex characters'
  )
)

const InputFields = {
  taskId: IdOperand,
  workspaceId: IdOperand,
  branch: GitRefOperand,
  newBranch: GitRefOperand,
  from: GitRefOperand,
}

export const WorkspaceToolInputSchema = Schema.Union([
  Schema.Struct({ action: Schema.Literal('status') }),
  Schema.Struct({
    action: Schema.Literal('resume'),
    taskId: InputFields.taskId,
    workspaceId: Schema.optional(InputFields.workspaceId),
  }),
  Schema.Struct({
    action: Schema.Literal('isolate'),
    branch: Schema.optional(InputFields.branch),
    newBranch: Schema.optional(InputFields.newBranch),
    from: Schema.optional(InputFields.from),
  }).check(
    Schema.makeFilter(value =>
      value.branch !== undefined && (value.newBranch !== undefined || value.from !== undefined)
        ? 'cannot combine branch with newBranch or from'
        : undefined
    )
  ),
  Schema.Struct({ action: Schema.Literal('artifacts') }),
])
export type WorkspaceToolInput = typeof WorkspaceToolInputSchema.Type

const ToolParametersSchema = Schema.Struct({
  action: Schema.Literals(['status', 'resume', 'isolate', 'artifacts']),
  taskId: Schema.optionalKey(InputFields.taskId),
  workspaceId: Schema.optionalKey(InputFields.workspaceId),
  branch: Schema.optionalKey(InputFields.branch),
  newBranch: Schema.optionalKey(InputFields.newBranch),
  from: Schema.optionalKey(InputFields.from),
})

const fieldDescriptions: { readonly [Field in keyof typeof InputFields]: string } = {
  taskId: 'resume: saved task ID or unambiguous prefix of at least 6 hex characters.',
  workspaceId: 'resume: checkout ID (or prefix) when several are paused.',
  branch: 'isolate: existing local branch (exclusive of newBranch/from).',
  newBranch: 'isolate: new local branch from `from` or HEAD (exclusive of branch).',
  from: 'isolate: start commit/ref for newBranch or detached worktree (exclusive of branch).',
}

const describeFields = (schema: JsonSchema.JsonSchema): JsonSchema.JsonSchema => {
  const properties = Schema.decodeUnknownSync(
    Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))
  )(schema.properties)
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(properties).map(([field, property]) => [
        field,
        Object.hasOwn(fieldDescriptions, field)
          ? { description: fieldDescriptions[field as keyof typeof fieldDescriptions], ...property }
          : property,
      ])
    ),
  }
}

export const workspaceToolParameters = describeFields(
  Schema.toJsonSchemaDocument(ToolParametersSchema, { onExcessProperty: 'error' }).schema
)

export class WorkspaceToolError extends Schema.TaggedError<
  WorkspaceToolError,
  { readonly brand: unique symbol }
>()('WorkspaceToolError', { message: Schema.String }) {}

let toolExecuteModule: Promise<typeof import('./tool-execute.ts')> | undefined
const loadToolExecute = () => (toolExecuteModule ??= import('./tool-execute.ts'))

export type ToolSwitchOrigin = 'tool-resume' | 'tool-isolate' | 'tool-artifacts'

export interface WorkspaceToolOptions {
  readonly lifecycle: WorkspaceLifecycle
  readonly attachment: () => WorkspaceAttachment
  readonly runPromise: <A>(effect: Effect.Effect<A>) => Promise<A>
  readonly requestSwitch: (
    handoff: WorkspaceHandoff,
    origin: ToolSwitchOrigin,
    source: WorkspaceAttachment,
    context: ExtensionContext
  ) => SwitchRequest
  readonly declinedSwitch: (
    source: WorkspaceAttachment
  ) => Exclude<SwitchRequest, 'requested'> | undefined
  readonly sandboxed?: boolean
}

export const WORKSPACE_TOOL_DESCRIPTION =
  "Manage this conversation's checkout and task. status reports this conversation's current checkout, task, artifacts folder, and paused tasks in this repository. isolate moves this conversation into its own new worktree at turn end without copying uncommitted files; pass branch for an existing local branch, newBranch (with optional from) to create a branch, or from alone to detach there. artifacts returns a host-only folder outside Git (use read/edit/write; not visible inside sandboxed bash) for PR text, reports, logs or notes; if dev must switch checkouts first, it creates the folder once the switch completes and reports its path there. Dev deletes the folder when the last checkout kept for the task is freed or removed. resume asks dev to switch to a paused checkout at turn end; dev reports where this conversation works once the switch completes."

export const makeWorkspaceTool = (options: WorkspaceToolOptions): ToolDefinition => ({
  name: 'workspace',
  label: 'Workspace',
  description: WORKSPACE_TOOL_DESCRIPTION,
  parameters: workspaceToolParameters,
  async execute(_toolCallId, input, signal, _onUpdate, context) {
    if (signal?.aborted) throw new Error('The tool call was cancelled')
    const { executeWorkspaceTool } = await loadToolExecute()
    if (signal?.aborted) throw new Error('The tool call was cancelled')
    return executeWorkspaceTool(options, input, signal, context)
  },
})
