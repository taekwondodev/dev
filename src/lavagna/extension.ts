import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type * as JsonSchema from 'effect/JsonSchema'
import * as Schema from 'effect/Schema'
import { LAVAGNA_TOOL } from '../core/integrated-tools.ts'
import type { RestingState } from '../core/program-status.ts'
import type { RunLavagnaOptions } from './session.ts'
import type { LavagnaRequest, LavagnaResult } from './types.ts'

const LavagnaModeSchema = Schema.Literals(['review', 'spec', 'view', 'bench'])

const InputSchema = Schema.Struct({
  mode: Schema.optionalKey(LavagnaModeSchema),
  targets: Schema.optionalKey(Schema.Array(Schema.String)),
  base: Schema.optionalKey(Schema.String),
  forceDiff: Schema.optionalKey(Schema.Boolean),
  content: Schema.optionalKey(Schema.String),
  acs: Schema.optionalKey(Schema.Array(Schema.String)),
  findingsPath: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
})

export type LavagnaToolInput = typeof InputSchema.Type

const inputDescriptions: { readonly [Field in keyof LavagnaToolInput]-?: string } = {
  mode: 'review (default, git diff + optional targets) | spec (Markdown) | view (images/SVGs/HTML/dir) | bench (JSON/JSONL/CSV/TSV/go-bench).',
  targets:
    'File or directory paths on the host (or git base ref in review mode). For view with 2+ independent visual forks, pass 1 directory per fork (-> picks).',
  base: 'Git base ref or range for diff (e.g. "main", "origin/main").',
  forceDiff:
    'Set true to include the git diff alongside doc, visual, or bench targets in review mode.',
  content:
    'Inline Markdown (spec: interactive choices use heading + `- [id] Label {recommended}`) or benchmark JSON/CSV/JSONL (bench JSON: `{runs,baseline,winner,metrics:[{id,label,unit,better,target,values}],cases:[{id,label,status}]}`).',
  acs: 'Acceptance criteria checklist items shown to the reviewer.',
  findingsPath: 'Host path to a findings JSON file anchored onto diff lines.',
  title: 'Optional review header title.',
}

const describe = (
  schema: JsonSchema.JsonSchema,
  descriptions: Readonly<Record<string, string>>
): JsonSchema.JsonSchema => {
  const properties = Schema.decodeUnknownSync(
    Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))
  )(schema.properties)
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(properties).map(([field, property]) => [
        field,
        Object.hasOwn(descriptions, field)
          ? { description: descriptions[field], ...property }
          : property,
      ])
    ),
  }
}

export const lavagnaParameters = describe(
  Schema.toJsonSchemaDocument(InputSchema, { onExcessProperty: 'error' }).schema,
  inputDescriptions
)

const DiffCommentSchema = Schema.Struct({
  path: Schema.String,
  side: Schema.optionalKey(Schema.Literals(['new', 'old'])),
  lines: Schema.String,
  tag: Schema.optionalKey(Schema.String),
  comment: Schema.String,
})

const DocCommentSchema = Schema.Struct({
  file: Schema.String,
  lines: Schema.optionalKey(Schema.String),
  quote: Schema.optionalKey(Schema.String),
  tag: Schema.optionalKey(Schema.String),
  comment: Schema.String,
})

const BenchCommentSchema = Schema.Struct({
  metric: Schema.optionalKey(Schema.String),
  run: Schema.optionalKey(Schema.String),
  case: Schema.optionalKey(Schema.String),
  tag: Schema.optionalKey(Schema.String),
  comment: Schema.String,
})

const VisualPinSchema = Schema.Struct({
  target: Schema.String,
  x: Schema.Finite,
  y: Schema.Finite,
  w: Schema.optionalKey(Schema.Finite),
  h: Schema.optionalKey(Schema.Finite),
  selector: Schema.optionalKey(Schema.String),
  tag: Schema.optionalKey(Schema.String),
  comment: Schema.String,
  crop: Schema.optionalKey(Schema.String),
})

const FindingDecisionSchema = Schema.Struct({
  decision: Schema.Literals(['fix', 'waive', 'defer', 'dismiss']),
  note: Schema.optionalKey(Schema.String),
})

const LavagnaOutputSchema = Schema.Struct({
  lavagna: Schema.optionalKey(Schema.Literals(['review', 'cancel', 'timeout'])),
  verdict: Schema.optionalKey(Schema.Literals(['approve', 'changes', 'comment'])),
  note: Schema.optionalKey(Schema.String),
  diff: Schema.optionalKey(Schema.Array(DiffCommentSchema)),
  doc: Schema.optionalKey(Schema.Array(DocCommentSchema)),
  choices: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  visual: Schema.optionalKey(Schema.Array(VisualPinSchema)),
  bench: Schema.optionalKey(Schema.Array(BenchCommentSchema)),
  pick: Schema.optionalKey(Schema.String),
  picks: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  findings: Schema.optionalKey(Schema.Record(Schema.String, FindingDecisionSchema)),
  acs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  error: Schema.optionalKey(Schema.String),
})

export const lavagnaOutputSchema = Schema.toJsonSchemaDocument(LavagnaOutputSchema, {
  onExcessProperty: 'error',
}).schema

export const LAVAGNA_TOOL_DESCRIPTION =
  'Open a blocking host review pane for git diffs (review), Markdown specs (spec), images/HTML prototypes (view), or benchmarks (bench), returning compact user feedback (verdict, notes, choices, pick). Runs natively on the host (reads repo and host-only task artifacts directly). Optional: call only for interactive human review, visual/benchmark comparison, or spec/diff approval, not for routine edits or brief chat replies.'

const decodeInput = Schema.decodeUnknownSync(InputSchema)

const defaultRunSession = async (
  request: LavagnaRequest,
  opts?: RunLavagnaOptions
): Promise<LavagnaResult> => (await import('./session.ts')).runLavagnaSession(request, opts)

const jsonErrorResult = (message: string) => {
  const details = { error: message }
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(details) }],
    details,
    structuredContent: details,
    isError: true,
  }
}

export interface LavagnaExtensionOptions {
  readonly cwd: string
  readonly sandboxed?: boolean
  readonly getCropRootDir?: () => string | undefined
  readonly onActiveChange?: () => void
  readonly runSession?: (
    request: LavagnaRequest,
    opts?: RunLavagnaOptions
  ) => Promise<LavagnaResult>
}

export interface LavagnaExtensionHandle {
  readonly factory: (api: ExtensionAPI) => void
  readonly activeStatus: () => RestingState | undefined
}

export const createLavagnaExtension = (
  options: LavagnaExtensionOptions
): LavagnaExtensionHandle => {
  const runSession = options.runSession ?? defaultRunSession
  let active = false
  let activeTitle: string | undefined
  let activeAbort: AbortController | undefined

  const activeStatus = (): RestingState | undefined => {
    if (!active) return undefined
    const trimmed = activeTitle?.trim() ?? ''
    return {
      state: 'blocked',
      message: trimmed.length > 0 ? `Lavagna review: ${trimmed}` : 'Lavagna review open',
    }
  }

  const clearActive = (): void => {
    if (!active && activeTitle === undefined && activeAbort === undefined) return
    active = false
    activeTitle = undefined
    activeAbort = undefined
    options.onActiveChange?.()
  }

  const makeTool = (): ToolDefinition => ({
    name: LAVAGNA_TOOL,
    label: 'Lavagna',
    description: LAVAGNA_TOOL_DESCRIPTION,
    parameters: lavagnaParameters,
    outputSchema: lavagnaOutputSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    async execute(_toolCallId, input, signal, _onUpdate, ctx) {
      let decoded: LavagnaToolInput
      try {
        decoded = decodeInput(input, { onExcessProperty: 'error' })
      } catch (error) {
        return jsonErrorResult(error instanceof Error ? error.message : String(error))
      }

      if (active) {
        return jsonErrorResult('A lavagna review pane is already open in this conversation.')
      }

      if (signal?.aborted === true) {
        const cancelled: LavagnaResult = { lavagna: 'cancel' }
        const structuredContent: typeof LavagnaOutputSchema.Type = cancelled
        return {
          content: [{ type: 'text', text: JSON.stringify(cancelled) }],
          details: cancelled,
          structuredContent,
        }
      }

      const controller = new AbortController()
      const onExternalAbort = () => controller.abort()
      if (signal !== undefined) {
        signal.addEventListener('abort', onExternalAbort, { once: true })
      }

      active = true
      activeTitle = decoded.title
      activeAbort = controller
      options.onActiveChange?.()

      try {
        const effectiveCwd = ctx?.cwd || options.cwd
        const cropRootDir = options.getCropRootDir?.()
        const request: LavagnaRequest = {
          mode: decoded.mode ?? 'review',
          cwd: effectiveCwd,
          ...(decoded.targets === undefined ? {} : { targets: decoded.targets }),
          ...(decoded.base === undefined ? {} : { base: decoded.base }),
          ...(decoded.forceDiff === undefined ? {} : { forceDiff: decoded.forceDiff }),
          ...(decoded.content === undefined ? {} : { content: decoded.content }),
          ...(decoded.acs === undefined ? {} : { acs: decoded.acs }),
          ...(decoded.findingsPath === undefined ? {} : { findingsPath: decoded.findingsPath }),
          ...(decoded.title === undefined ? {} : { title: decoded.title }),
          ...(cropRootDir === undefined ? {} : { cropRootDir }),
          ...(options.sandboxed === true ? { sandboxed: true } : {}),
        }
        const result = await runSession(request, {
          noOsc7501: true,
          signal: controller.signal,
        })
        const structuredContent: typeof LavagnaOutputSchema.Type = result
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          details: result,
          structuredContent,
        }
      } catch (error) {
        return jsonErrorResult(error instanceof Error ? error.message : String(error))
      } finally {
        if (signal !== undefined) signal.removeEventListener('abort', onExternalAbort)
        if (activeAbort === controller) {
          clearActive()
        }
      }
    },
  })

  return {
    activeStatus,
    factory(api) {
      api.registerTool(makeTool())
      api.on('session_shutdown', () => {
        activeAbort?.abort()
        clearActive()
      })
    },
  }
}
