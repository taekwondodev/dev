import * as Schema from 'effect/Schema'
import {
  AttemptInspectionSchema,
  READ_ONLY_CHILD_CAPABILITIES,
  WorkAccessSchema,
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
  id: text('Run ID for inspect or cancel.'),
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
  cwd: text(
    'Working directory. With process, omit it or name a directory inside this checkout; the command can cd elsewhere itself. With delegate, another Git checkout uses its own instructions and delivery rules. Your write and edit calls cannot change a checkout dev keeps for another task.'
  ),
  coordinate: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Allow delegation within the agent's access; only its final report reaches you.",
    })
  ),
  ...sharedWorkInput,
})

export const CoordinatorWorkInputSchema = Schema.Struct({
  action: Schema.Literals(['delegate', 'dispatch', 'list', 'inspect', 'cancel']).annotate({
    description:
      'delegate: agent; dispatch: configured model and effort; list; inspect; cancel (all if no id).',
  }),
  ...sharedWorkInput,
})

export type WorkInput = typeof LeadWorkInputSchema.Type

export const workResultOutputSchema = Schema.toJsonSchemaDocument(
  Schema.Struct({
    ...WorkResultFields.fields,
    runs: Schema.optionalKey(
      Schema.Struct({
        ...WorkSnapshotViewSchema.fields,
        records: Schema.Array(Schema.JsonObject).annotate({
          description: 'Each has the same fields as the top-level run.',
        }),
      })
    ),
    inspection: Schema.optionalKey(
      Schema.Struct({
        ...AttemptInspectionSchema.fields,
        run: Schema.JsonObject.annotate({ description: 'Same fields as the top-level run.' }),
      })
    ),
  }),
  { onExcessProperty: 'error' }
).schema
