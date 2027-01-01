import * as Schema from 'effect/Schema'
import {
  AttemptSummarySchema,
  LogViewSchema,
  READ_ONLY_CHILD_CAPABILITIES,
  WorkAccessSchema,
  WorkKindSchema,
  WorkResultFields,
  WorkSnapshotViewSchema,
} from './domain.ts'

const text = (description: string) => Schema.optionalKey(Schema.String.annotate({ description }))

const ONLY_WHEN_USER_REQUESTED = 'Only when the user asked for it.'

const sharedWorkInput = {
  taskId: text('Label you choose for process or delegate.'),
  prompt: text('Focused, self-contained assignment, never a transcript.'),
  skill: text(
    'Name the skill to load instead of asking in the prompt. It selects the configured model and effort.'
  ),
  continueId: text(
    'Optional completed agent run ID, unique prefix, or unique taskId to continue in its saved conversation history.'
  ),
  id: text('Run ID, unique ID prefix (6+ hex chars), or unique taskId for inspect or cancel.'),
  access: Schema.optionalKey(
    WorkAccessSchema.annotate({
      description: `read-only (default) or write. ${READ_ONLY_CHILD_CAPABILITIES} Writers get a separate worktree without local changes.`,
    })
  ),
  model: text(ONLY_WHEN_USER_REQUESTED),
  effort: text(ONLY_WHEN_USER_REQUESTED),
  stream: Schema.optionalKey(
    Schema.Literals(['stdout', 'stderr', 'result']).annotate({
      description: "For inspect; result is the agent's answer.",
    })
  ),
  offset: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
      description:
        'Byte offset for a stream or starting index for list. Continue with nextOffset until null.',
    })
  ),
}

export const LeadWorkInputSchema = Schema.Struct({
  action: Schema.Literals([
    'process',
    'delegate',
    'dispatch',
    'list',
    'inspect',
    'cancel',
  ]).annotate({
    description:
      'process: shell; delegate: agent; dispatch: configured model and effort; list; inspect; cancel (all if no id).',
  }),
  command: text('Shell command for process.'),
  daemon: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'For process: true for background servers/watchers expected to run until cancelled (auto-exposes listening ports in the sandbox).',
    })
  ),
  cwd: text(
    'Working directory. With process, omit it or name a directory inside this checkout; the command can cd elsewhere itself. With delegate, another Git checkout uses its own instructions and delivery rules, and read-only delegates may also inspect a non-Git directory outside dev private storage.'
  ),
  ...sharedWorkInput,
})

export type WorkInput = typeof LeadWorkInputSchema.Type

const WorkRunOutputSchema = Schema.Struct({
  id: Schema.String,
  taskId: Schema.String,
  workflowTaskId: AttemptSummarySchema.fields.workflowTaskId,
  workspaceId: Schema.optionalKey(Schema.String),
  cwd: Schema.String,
  kind: WorkKindSchema,
  command: Schema.optionalKey(Schema.String),
  status: AttemptSummarySchema.fields.status,
  access: Schema.optionalKey(WorkAccessSchema),
  model: Schema.optionalKey(Schema.String),
  invokedSkill: Schema.optionalKey(Schema.String),
  worktree: AttemptSummarySchema.fields.worktree,
  exitCode: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  completedAt: Schema.optionalKey(Schema.Finite),
  error: Schema.optionalKey(Schema.String),
  recovery: Schema.optionalKey(Schema.String),
  previewUrls: Schema.optionalKey(Schema.Array(Schema.String)),
})

const WorkLogOutputSchema = Schema.Struct({
  stream: LogViewSchema.fields.stream,
  available: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  truncated: LogViewSchema.fields.truncated,
  nextOffset: Schema.optionalKey(
    Schema.NullOr(Schema.Finite).annotate({
      description: 'Offset of the next page, or null at the end of the stream.',
    })
  ),
})

export const workResultOutputSchema = Schema.toJsonSchemaDocument(
  Schema.Struct({
    kind: WorkResultFields.fields.kind,
    run: Schema.optionalKey(WorkRunOutputSchema),
    runs: Schema.optionalKey(
      Schema.Struct({
        records: Schema.Array(Schema.JsonObject).annotate({
          description: 'Each has the same fields as the top-level run.',
        }),
        unavailable: WorkSnapshotViewSchema.fields.unavailable,
        agentsBlocked: Schema.Boolean,
        total: Schema.Finite,
        nextOffset: Schema.NullOr(Schema.Finite),
        cancellationRequested: Schema.optionalKey(Schema.Boolean),
      })
    ),
    dispatch: Schema.optionalKey(
      Schema.Struct({
        path: Schema.String,
        configured: Schema.Literal(true),
        default: Schema.JsonObject,
        rules: Schema.Record(Schema.String, Schema.JsonObject),
      }).annotate({
        description:
          'Configured model and effort; default and rules map to { harness, model?, effort? }.',
      })
    ),
    inspection: Schema.optionalKey(
      Schema.Struct({
        run: Schema.JsonObject.annotate({ description: 'Same fields as the top-level run.' }),
        logs: Schema.Array(Schema.JsonObject).annotate({
          description: 'Each has the same fields as the top-level log.',
        }),
        record: Schema.JsonObject.annotate({ description: 'Full saved run record.' }),
      })
    ),
    log: Schema.optionalKey(WorkLogOutputSchema),
  }),
  { onExcessProperty: 'error' }
).schema
