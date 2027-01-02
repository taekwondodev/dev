import assert from 'node:assert/strict'
import {
  EDIT_BATCH_GUIDANCE,
  withEmptyOutputWarning,
  withFailureCallSummary,
  withRecoveryHint,
} from '../src/launcher/codemode-output-limit.ts'
import { createDevEditToolDefinition } from '../src/core/edit-tool.ts'
import { createDevReadToolDefinition } from '../src/core/read-tool.ts'
import { createDevWriteToolDefinition } from '../src/core/write-tool.ts'
import { formatCompactionArchive } from '../src/compaction/index.ts'
import { loadPi } from '../src/core/pi-runtime.ts'
import { childBrief, createReviewGitTool } from '../src/work/pi-child.ts'
import {
  LAVAGNA_TOOL_DESCRIPTION,
  lavagnaOutputSchema,
  lavagnaParameters,
} from '../src/lavagna/index.ts'
import {
  READ_URL_DESCRIPTION,
  readUrlOutputSchema,
  readUrlParameters,
} from '../src/web/extension.ts'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import {
  asAttemptId,
  ATTEMPT_RECORD_KEYS,
  WorkKindSchema,
  WorkStatusSchema,
} from '../src/work/domain.ts'
import { workResultOutputSchema } from '../src/work/tool-schema.ts'
import { outwardRecord } from '../src/work/actions.ts'
import { quietText, workResultText } from '../src/work/model-text.ts'
import { sleepRefusal, waitRefusal } from '../src/work/wait-guard.ts'
import { pendingOperationText, SWEEP_MOMENT_TEXT, verdictLabel } from '../src/workspace/command.ts'
import {
  blockedAccess,
  blockedByMismatch,
  notDoneWhileBlocked,
  SWITCH_REQUESTED,
  switchNotRequested,
} from '../src/workspace/model-text.ts'
import { RETAINED } from '../src/workspace/completion.ts'
import {
  EvidenceVerdictSchema,
  FinishedRuleSchema,
  RetainedReasonSchema,
  SweepOutcomeSchema,
  WorkspaceAccessSchema,
  WorkspaceEffectSchema,
  type WorkspaceId,
  WorkspaceReleaseResultSchema,
  WorkspaceRoleSchema,
  WorkspaceOriginSchema,
  WorkspaceViewSchema,
} from '../src/workspace/domain.ts'
import { assessWorkspace } from '../src/workspace/inspect.ts'
import { agentNextText, checkoutUseStage, releaseNext } from '../src/workspace/labels.ts'
import { OperationPhase, type OperationRecord, UseSchema } from '../src/workspace/records.ts'
import {
  LEAD_OUTCOME_GUIDANCE,
  LEAD_TOOL_DESCRIPTION,
  leadWorkParameters,
  QUIET_GUIDANCE,
} from '../src/work/extension.ts'
import * as Effect from 'effect/Effect'
import { executeWorkspaceTool } from '../src/workspace/tool-execute.ts'
import { WORKSPACE_TOOL_DESCRIPTION, workspaceToolParameters } from '../src/workspace/tool.ts'
import { makeClaims } from './workspace/workspace-check-support.ts'
import { INTERNAL, keyWords } from '../scripts/model-text-terms.ts'

const { claim, passed } = makeClaims()
const { api: loadedPiApi } = await Effect.runPromise(loadPi)

const descriptions = (schema: unknown): string[] => {
  if (Array.isArray(schema)) return schema.flatMap(descriptions)
  if (typeof schema !== 'object' || schema === null) return []
  return Object.entries(schema).flatMap(([key, value]) =>
    key === 'description' && typeof value === 'string' ? [value] : descriptions(value)
  )
}

const toolTexts = (
  tool: Pick<
    ToolDefinition,
    'description' | 'promptSnippet' | 'promptGuidelines' | 'parameters'
  > & { readonly outputSchema?: unknown }
): string[] => [
  tool.description,
  ...(tool.promptSnippet === undefined ? [] : [tool.promptSnippet]),
  ...(tool.promptGuidelines ?? []),
  ...descriptions(tool.parameters),
  ...descriptions(tool.outputSchema),
]

const checkoutStates = [false, true].flatMap(reserved =>
  [
    { missing: true },
    { unresolved: true },
    { unknown: ['use-2'] },
    { abandoned: ['use-1'] },
    { live: true },
    {},
  ].map(fields => {
    const assessed = assessWorkspace({
      identityReason: undefined,
      missing: false,
      pending: undefined,
      unresolved: false,
      unknown: [],
      live: false,
      abandoned: [],
      reserved,
      ...fields,
    })
    return `${assessed.reason} ${agentNextText(assessed.nextAction)}`
  })
)

const run = {
  id: asAttemptId('00000000-0000-0000-0000-000000000001'),
  taskId: 'review',
  workflowTaskId: 'workflow-task',
  workspaceId: 'workspace',
  cwd: '/repo',
  kind: 'agent',
  status: 'completed',
  exitCode: 0,
  completedAt: 10,
  access: 'write',
  lockWarning: 'Dev could not release a lock on the checkout.',
} as const

const recordKeys = (value: unknown, keys: string[] = []): string[] => {
  if (Array.isArray(value)) {
    for (const item of value) recordKeys(item, keys)
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      keys.push(key)
      recordKeys(item, keys)
    }
  }
  return keys
}

const OPERATION_ID = '00000000-0000-4000-8000-000000000001' as WorkspaceId
const OPERATION_KINDS: Record<OperationRecord['kind'], true> = {
  allocation: true,
  handoff: true,
  release: true,
}

const storedValues: readonly string[] = [
  ...FinishedRuleSchema.literals.map(rule =>
    verdictLabel({ kind: 'finished', role: 'branch', rule, reason: 'reason' })
  ),
  ...RetainedReasonSchema.literals.map(retained =>
    verdictLabel({ kind: 'retained', role: 'branch', retained, reason: 'reason' })
  ),
  ...Object.keys(OPERATION_KINDS).flatMap(kind =>
    OperationPhase.literals.map(stage => pendingOperationText({ id: OPERATION_ID, kind, stage }))
  ),
  ...UseSchema.fields.stage.literals.map(checkoutUseStage),
  ...Object.values(SWEEP_MOMENT_TEXT),
  ...WorkspaceViewSchema.fields.outcome.literals,
  ...WorkspaceReleaseResultSchema.members.flatMap(member => member.fields.outcome.literals),
  ...SweepOutcomeSchema.literals,
  ...WorkspaceRoleSchema.literals,
  ...WorkspaceOriginSchema.literals,
  ...WorkspaceAccessSchema.literals,
  ...WorkspaceEffectSchema.literals,
  ...EvidenceVerdictSchema.literals,
  ...WorkStatusSchema.literals,
  ...WorkKindSchema.literals,
]

const surfaces: Record<string, readonly string[]> = {
  'work tool': [LEAD_TOOL_DESCRIPTION, ...descriptions(leadWorkParameters)],
  'work results': descriptions(workResultOutputSchema),
  'result guidance': [LEAD_OUTCOME_GUIDANCE, QUIET_GUIDANCE],
  'delegated agent prompt': [childBrief({ access: 'read-only' }), childBrief({ access: 'write' })],
  'workspace tool': [WORKSPACE_TOOL_DESCRIPTION, ...descriptions(workspaceToolParameters)],
  read_url: [
    READ_URL_DESCRIPTION,
    ...descriptions(readUrlParameters),
    ...descriptions(readUrlOutputSchema),
  ],
  lavagna: [
    LAVAGNA_TOOL_DESCRIPTION,
    ...descriptions(lavagnaParameters),
    ...descriptions(lavagnaOutputSchema),
  ],
  git_inspect: toolTexts(createReviewGitTool(process.cwd())),
  'rendered results': [
    workResultText({ kind: 'run', run }),
    quietText(
      [
        {
          outcome: {
            ...run,
            kind: 'process',
            status: 'running',
            logs: [],
          },
          since: 0,
          quietSeconds: 120,
          runningSeconds: 125,
          activity: {
            processCount: 2,
            processes: ['bash', 'node'],
            cpuSeconds: 0,
            readBytes: 0,
            writeBytes: 0,
            networkSockets: 0,
          },
          outputFiles: [{ path: '/tmp/run.log', sizeBytes: 12, tail: 'hello\n' }],
        },
      ],
      QUIET_GUIDANCE
    ),
    agentNextText(releaseNext('task-1')),
    ...Object.values(RETAINED)
      .flatMap(retained => retained.actions('task-1'))
      .map(agentNextText),
    ...checkoutStates,
  ],
  'stored values interpolated into sentences': storedValues,
  'wait guard and codemode hints': [
    waitRefusal('task-1 running'),
    sleepRefusal(),
    EDIT_BATCH_GUIDANCE,
    withEmptyOutputWarning('Script completed\nWall time 0.1 seconds\nOutput:\n'),
    ...toolTexts(createDevReadToolDefinition(loadedPiApi, process.cwd())),
    ...toolTexts(createDevWriteToolDefinition(loadedPiApi, process.cwd())),
    ...toolTexts(createDevEditToolDefinition(loadedPiApi, process.cwd())),
    withFailureCallSummary(
      'Script error:\nError: Could not find the exact text in src/a.ts.\n\nTool calls made before the failure (they are not undone): edit (cancelled), edit (error)',
      {
        calls: [
          { name: 'edit', status: 'cancelled', args: '{"path":"src/b.ts"}' },
          { name: 'edit', status: 'error', args: '{"path":"src/a.ts"}' },
        ],
      }
    ),
    withRecoveryHint(
      'Warning: truncated output (original token count: 100)\nTotal output lines: 50\n\n0123456789…90 tokens truncated…0123456789\n\n[Full output: /tmp/out.txt (read with offset/limit)]',
      '/tmp/out.txt'
    ),
    withRecoveryHint(
      'Warning: truncated output (original token count: 20000)\nTotal output lines: 1\n\n0123456789…19995 tokens truncated…0123456789\n\n[Full output: /tmp/out.txt (read with offset/limit)]',
      '/tmp/out.txt'
    ),
  ],
  'workspace model notices': [
    SWITCH_REQUESTED,
    blockedAccess('switch', 'the edit did not run'),
    blockedByMismatch('Checkout changed'),
    switchNotRequested('busy'),
    notDoneWhileBlocked('unresolved', 'nothing ran'),
  ],
  'compaction archive notices': [
    formatCompactionArchive('/tmp/session.jsonl', ['bash', 'read']),
    formatCompactionArchive('/tmp/session.jsonl', ['grep', 'read']),
  ],
  'inspected run record keys': recordKeys(
    outwardRecord(
      Object.fromEntries(
        ATTEMPT_RECORD_KEYS.map(key => [
          key,
          key === 'owner' ? { sessionId: 's', taskId: 't', attemptId: 'a', generation: 'g' } : true,
        ])
      )
    )
  ).map(keyWords),
}

await claim(
  'tool declarations, result guidance, stored values that sentences interpolate and sampled results use no dev-internal terms',
  () => {
    for (const [surface, texts] of Object.entries(surfaces))
      assert.ok(
        texts.length > 0 && texts.every(text => text.length > 0),
        `${surface} has an empty text`
      )
    const found = Object.entries(surfaces).flatMap(([surface, texts]) =>
      texts.flatMap(text => {
        const match = INTERNAL.exec(text)
        return match === null ? [] : [`${surface}: "${match[0]}" in ${JSON.stringify(text)}`]
      })
    )
    assert.deepEqual(found, [])
  }
)

const INTERNAL_MODEL_KEY =
  /^(?:timestamp|revision|generation|lease|reservationId|operationId)$|(?:At|Timestamp|Revision|Generation|Lease|ReservationId|OperationId)$/

await claim(
  'rendered work and workspace model JSON never exposes internal timestamps or record IDs',
  async () => {
    const pausedId = '00000000-0000-4000-8000-000000000002' as WorkspaceId
    const workspaceStatus = await executeWorkspaceTool(
      {
        lifecycle: {
          root: '/tmp/model-text-check-authority',
          inspect: () =>
            Effect.succeed([
              {
                repositoryId: OPERATION_ID,
                taskId: OPERATION_ID,
                workspaceId: OPERATION_ID,
                path: '/repo',
                origin: 'managed' as const,
                outcome: 'active' as const,
                reason: 'Active',
                nextAction: releaseNext('task-1'),
                directoryMissing: false,
                uses: [],
                pending: [],
              },
              {
                repositoryId: OPERATION_ID,
                taskId: pausedId,
                workspaceId: pausedId,
                reservationId: pausedId,
                path: '/repo-paused',
                origin: 'managed' as const,
                outcome: 'paused' as const,
                reason: 'Paused',
                nextAction: releaseNext(pausedId),
                lastUsedAt: 100,
                directoryMissing: false,
                uses: [],
                pending: [],
              },
            ]),
        } as unknown as Parameters<typeof executeWorkspaceTool>[0]['lifecycle'],
        attachment: () =>
          ({
            binding: {
              workspaceId: OPERATION_ID,
              taskId: OPERATION_ID,
              cwd: '/repo',
            },
          }) as ReturnType<Parameters<typeof executeWorkspaceTool>[0]['attachment']>,
        runPromise: Effect.runPromise,
        declinedSwitch: () => undefined,
        requestSwitch: () => 'requested',
      },
      { action: 'status' },
      undefined,
      {} as Parameters<typeof executeWorkspaceTool>[3]
    )
    const statusText = workspaceStatus.content[0]
    assert.equal(statusText?.type, 'text')
    const sampleJson: readonly unknown[] = [
      JSON.parse(workResultText({ kind: 'run', run })),
      JSON.parse(
        workResultText({
          kind: 'inspection',
          inspection: { run, logs: [], record: {} },
        })
      ),
      JSON.parse(statusText.text),
    ]
    const leaked = sampleJson
      .flatMap(value => recordKeys(value))
      .filter(key => INTERNAL_MODEL_KEY.test(key))
    assert.deepEqual(leaked, [])
  }
)

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
