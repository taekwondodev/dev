import type { ExtensionContext, ToolDefinition } from '@earendil-works/pi-coding-agent'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import type * as JsonSchema from 'effect/JsonSchema'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import {
  AbsolutePath,
  GitHubRepositorySchema,
  GitRefOperand,
  RelativeFilePath,
  TaskTargetSchema,
  WorkspaceId,
  type WorkspaceAttachment,
  type WorkspaceHandoff,
  type WorkspaceLifecycle,
} from './domain.ts'
import type { SwitchRequest } from './model-text.ts'

const isRelativeFile = Schema.is(RelativeFilePath)
const isAbsolutePath = Schema.is(AbsolutePath)

const InputFields = {
  taskId: WorkspaceId,
  workspaceId: WorkspaceId,
  branch: GitRefOperand,
  newBranch: GitRefOperand,
  from: GitRefOperand,
  target: TaskTargetSchema,
  path: Schema.String.check(
    Schema.makeFilter(value =>
      isRelativeFile(value) || isAbsolutePath(value)
        ? undefined
        : 'must be a normalized relative path inside the checkout or an absolute path'
    )
  ),
  destination: Schema.Struct({
    repository: GitHubRepositorySchema,
    number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    commentId: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
}

export const WorkspaceToolInputSchema = Schema.Union([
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
  Schema.Struct({
    action: Schema.Literal('set-target'),
    taskId: Schema.optional(InputFields.taskId),
    target: InputFields.target,
  }),
  Schema.Struct({
    action: Schema.Literal('record-publication'),
    taskId: Schema.optional(InputFields.taskId),
    path: InputFields.path,
    destination: InputFields.destination,
  }),
  Schema.Struct({ action: Schema.Literal('artifacts') }),
])
export type WorkspaceToolInput = typeof WorkspaceToolInputSchema.Type

const ToolParametersSchema = Schema.Struct({
  action: Schema.Literals(['resume', 'isolate', 'set-target', 'record-publication', 'artifacts']),
  taskId: Schema.optionalKey(InputFields.taskId),
  workspaceId: Schema.optionalKey(InputFields.workspaceId),
  branch: Schema.optionalKey(InputFields.branch),
  newBranch: Schema.optionalKey(InputFields.newBranch),
  from: Schema.optionalKey(InputFields.from),
  target: Schema.optionalKey(InputFields.target),
  path: Schema.optionalKey(InputFields.path),
  destination: Schema.optionalKey(InputFields.destination),
})

const fieldDescriptions: { readonly [Field in keyof typeof InputFields]: string } = {
  taskId:
    "Saved task ID. Required for resume; set-target and record-publication default to this conversation's task.",
  workspaceId: 'resume only: checkout ID, required if several are paused.',
  branch:
    'isolate only: existing local branch to check out directly in the new worktree. Cannot be combined with newBranch or from.',
  newBranch:
    'isolate only: new local branch to create and check out in the new worktree, starting at from (or current HEAD). Cannot be combined with branch.',
  from: 'isolate only: commit or ref (such as origin/main) to start from, used with newBranch or alone for a detached worktree. Cannot be combined with branch.',
  target:
    'set-target only, required: a destination of kind local, remote or github with a full ref like refs/heads/main, not a bare branch. github also accepts a source repository and PR number.',
  path: 'record-publication only, required: published file, relative to the checkout or absolute inside the folder returned by artifacts.',
  destination:
    'record-publication only, required: GitHub issue or PR containing the file; set commentId for a comment.',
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

export interface PublicationDestinationReader {
  body(
    repository: string,
    number: number,
    commentId: number | undefined
  ): Effect.Effect<{ readonly body: string; readonly url: string }, WorkspaceToolError>
  attachment(url: string): Effect.Effect<Uint8Array, WorkspaceToolError>
}

let toolExecuteModule: Promise<typeof import('./tool-execute.ts')> | undefined
const loadToolExecute = () => (toolExecuteModule ??= import('./tool-execute.ts'))

export class PublicationDestinations extends Context.Service<
  PublicationDestinations,
  PublicationDestinationReader
>()('dev/workspace-tool/PublicationDestinations') {
  static readonly layer = Layer.succeed(
    PublicationDestinations,
    PublicationDestinations.of({
      body: (repository, number, commentId) =>
        Effect.promise(loadToolExecute).pipe(
          Effect.flatMap(mod => mod.readDestinationBody(repository, number, commentId))
        ),
      attachment: url =>
        Effect.promise(loadToolExecute).pipe(Effect.flatMap(mod => mod.readAttachment(url))),
    })
  )
}

export type ToolSwitchOrigin = 'tool-resume' | 'tool-isolate' | 'tool-artifacts'

export interface WorkspaceToolOptions {
  readonly lifecycle: WorkspaceLifecycle
  readonly attachment: () => WorkspaceAttachment
  readonly runPromise: <A>(effect: Effect.Effect<A, never, PublicationDestinations>) => Promise<A>
  readonly requestSwitch: (
    handoff: WorkspaceHandoff,
    origin: ToolSwitchOrigin,
    source: WorkspaceAttachment,
    context: ExtensionContext
  ) => SwitchRequest
  readonly declinedSwitch: (
    source: WorkspaceAttachment
  ) => Exclude<SwitchRequest, 'requested'> | undefined
}

export const WORKSPACE_TOOL_DESCRIPTION =
  "Manage this conversation's checkout and task. isolate moves this conversation into its own new worktree at turn end without copying uncommitted files; pass branch for an existing local branch, newBranch (with optional from) to create a branch, or from alone to detach there. artifacts returns a folder outside Git for PR text, reports, logs or notes; if dev must switch checkouts first, it creates the folder once the switch completes and reports its path there. Dev deletes the folder when the last checkout kept for the task is freed or removed. resume asks dev to switch to a paused checkout at turn end; dev reports where this conversation works once the switch completes. set-target sets the destination branch instead of inferring it from origin. record-publication verifies a file already posted to a GitHub issue or PR (complete text or an exact uploaded file), and saves the proof. Nothing is uploaded or released. Dev checks for automatic cleanup at quit or before creating a worktree."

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
