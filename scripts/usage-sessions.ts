import { join } from 'node:path'
import {
  BACKGROUND_COMPACTION_USAGE,
  COMPACTION_OBSERVATION,
  decodeCompactionObservation,
  decodePreparationId,
  type CompactionObservation,
} from '../src/compaction/observation.ts'
import {
  BASH_QUIET_ENTRY,
  classifyQuietActivity,
  type BashQuietOutcome,
  type QuietClassification,
} from '../src/core/quiet.ts'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { publicUrl } from '../src/work/child-activity.ts'

const TokenCount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

const TokensSchema = Schema.Struct({
  input: TokenCount,
  output: TokenCount,
  cacheRead: TokenCount,
  cacheWrite: TokenCount,
  reasoning: Schema.optional(TokenCount),
})
export type Tokens = typeof TokensSchema.Type
export type Usage = Tokens | 'unknown'

const decodeTokens = Schema.decodeUnknownOption(TokensSchema)
const usageOf = (value: unknown): Usage =>
  Option.getOrElse(decodeTokens(value), (): Usage => 'unknown')

const Timestamp = Schema.DateTimeUtcFromString
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

const decodeHeader = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal('session'),
    timestamp: Timestamp,
    cwd: Schema.optional(Schema.String),
    parentSession: Schema.optional(Schema.String),
  })
)

const decodeEnvelope = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.String,
    id: Schema.String,
    parentId: Schema.NullOr(Schema.String),
    timestamp: Timestamp,
  })
)

const decodeRole = Schema.decodeUnknownOption(
  Schema.Struct({ message: Schema.Struct({ role: Schema.String }) })
)

const decodeAssistant = Schema.decodeUnknownOption(
  Schema.Struct({
    message: Schema.Struct({
      timestamp: Schema.Finite,
      provider: Schema.optional(Schema.String),
      model: Schema.optional(Schema.String),
      thinkingLevel: Schema.optional(Schema.String),
      stopReason: Schema.optional(Schema.String),
      usage: Schema.optional(Schema.Unknown),
      content: Schema.Array(Schema.Unknown),
    }),
  })
)

const decodeToolCall = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal('toolCall'),
    id: Schema.String,
    name: Schema.String,
    arguments: Schema.optional(Schema.Unknown),
  })
)

const decodeText = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal('text'), text: Schema.String })
)

const decodeToolResult = Schema.decodeUnknownOption(
  Schema.Struct({
    message: Schema.Struct({
      toolCallId: Schema.String,
      toolName: Schema.String,
      content: Schema.Array(Schema.Unknown),
      details: Schema.optional(Schema.Unknown),
      nestedCalls: Schema.optional(Schema.Unknown),
      usage: Schema.optional(Schema.Unknown),
      isError: Schema.Boolean,
    }),
  })
)

const MessageContent = Schema.Union([Schema.String, Schema.Array(Schema.Unknown)])

const decodeUser = Schema.decodeUnknownOption(
  Schema.Struct({ message: Schema.Struct({ content: MessageContent }) })
)

const decodeCompaction = Schema.decodeUnknownOption(
  Schema.Struct({
    summary: Schema.optional(Schema.String),
    tokensBefore: Schema.optional(Schema.Finite),
    usage: Schema.optional(Schema.Unknown),
  })
)

const decodeSummary = Schema.decodeUnknownOption(
  Schema.Struct({ usage: Schema.optional(Schema.Unknown) })
)

const decodeStandaloneUsage = Schema.decodeUnknownOption(
  Schema.Struct({
    usage: Schema.Unknown,
    provider: Schema.optional(Schema.String),
    model: Schema.optional(Schema.String),
    kind: Schema.optional(Schema.Unknown),
    note: Schema.optional(Schema.Unknown),
  })
)

const decodeObservationEntry = Schema.decodeUnknownOption(
  Schema.Struct({ customType: Schema.String, data: Schema.optional(Schema.Unknown) })
)

const decodeThinkingLevel = Schema.decodeUnknownOption(
  Schema.Struct({ thinkingLevel: Schema.String })
)

const decodeImage = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal('image'), data: Schema.String })
)

const decodeCustomMessage = Schema.decodeUnknownOption(
  Schema.Struct({ customType: Schema.String, details: Schema.optional(Schema.Unknown) })
)

const QuietActivityFields = Schema.Struct({
  cpuSeconds: Schema.Finite,
  readBytes: Schema.Finite,
  writeBytes: Schema.Finite,
  networkSockets: Schema.Finite,
})

const decodeWorkQuietDetails = Schema.decodeUnknownOption(
  Schema.Struct({
    quiet: Schema.Array(
      Schema.Struct({
        activity: Schema.optional(QuietActivityFields),
      })
    ),
  })
)

const decodeBashQuietObservation = Schema.decodeUnknownOption(
  Schema.Struct({
    source: Schema.Literal('bash'),
    classification: Schema.Literals(['parked', 'busy', 'unknown']),
    hasNetworkSockets: Schema.Boolean,
    outcome: Schema.Literals(['resumed', 'completed', 'cancelled', 'timeout']),
    activity: Schema.optional(QuietActivityFields),
  })
)

const OptionalText = Schema.optional(Schema.NullOr(Schema.String))

const LineNumber = Schema.optional(
  Schema.NullOr(Schema.Union([Schema.Finite, Schema.FiniteFromString]))
)
const decodeLineRange = Schema.decodeUnknownOption(
  Schema.Struct({ offset: LineNumber, limit: LineNumber })
)
const decodePathInput = Schema.decodeUnknownOption(Schema.Struct({ path: Schema.String }))
const decodeGrepInput = Schema.decodeUnknownOption(Schema.Struct({ path: OptionalText }))
const decodeBashInput = Schema.decodeUnknownOption(Schema.Struct({ command: OptionalText }))
const decodeScriptInput = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }))
const decodeWorkInput = Schema.decodeUnknownOption(
  Schema.Struct({ action: OptionalText, access: OptionalText })
)
const decodeWorkspaceInput = Schema.decodeUnknownOption(Schema.Struct({ action: OptionalText }))
const decodeReadUrlInput = Schema.decodeUnknownOption(
  Schema.Struct({ render: OptionalText, continuation: OptionalText })
)

const OPTIONS_PREFIX = '// @options:'
const decodeScriptOptions = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      max_output_tokens: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      timeout_ms: Schema.optional(
        Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(2_147_483_647))
      ),
    })
  ),
  { onExcessProperty: 'error' }
)

const declaredOutputLimit = (code: string): number | undefined => {
  const [first = '', ...rest] = code.split('\n')
  const options = first.replace(/\r$/, '').trimStart()
  if (
    !options.startsWith(OPTIONS_PREFIX) ||
    rest.join('\n').trim() === '' ||
    rest.some(line => line.trimStart().startsWith(OPTIONS_PREFIX))
  )
    return undefined
  return Option.getOrUndefined(
    Option.flatMap(decodeScriptOptions(options.slice(OPTIONS_PREFIX.length).trim()), decoded =>
      Option.fromUndefinedOr(decoded.max_output_tokens)
    )
  )
}

const decodeSummaryFields = Schema.decodeUnknownOption(
  Schema.Struct({
    action: OptionalText,
    operation: OptionalText,
    path: OptionalText,
    url: OptionalText,
    command: OptionalText,
    skill: OptionalText,
    taskId: OptionalText,
  })
)

const AttemptRecord = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(['agent', 'process']),
  sessionFile: Schema.optional(Schema.String),
})
export type AttemptRecord = typeof AttemptRecord.Type

const decodeAttempt = Schema.decodeUnknownOption(AttemptRecord)
const decodeAttemptResult = Schema.decodeUnknownOption(
  Schema.Struct({ kind: Schema.Literal('run'), run: AttemptRecord })
)
const decodeOutcomeChildren = Schema.decodeUnknownOption(
  Schema.Struct({ children: Schema.Array(Schema.Unknown) })
)

const TruncationSchema = Schema.Struct({
  truncated: Schema.Boolean,
  truncatedBy: Schema.NullOr(Schema.Literals(['lines', 'bytes'])),
  outputLines: Schema.Finite,
  firstLineExceedsLimit: Schema.Boolean,
})
export type TruncationDetails = typeof TruncationSchema.Type
const decodeTruncation = Schema.decodeUnknownOption(TruncationSchema)
const decodeSavedOutput = Schema.decodeUnknownOption(
  Schema.Struct({ fullOutputPath: Schema.NonEmptyString })
)

export type ToolInput =
  | {
      readonly kind: 'read'
      readonly path: string
      readonly range:
        | { readonly offset: number | undefined; readonly limit: number | undefined }
        | 'undecodable'
    }
  | { readonly kind: 'script'; readonly declaredLimit: number | undefined }
  | {
      readonly kind: 'work'
      readonly action: string | undefined
      readonly access: string | undefined
    }
  | { readonly kind: 'workspace'; readonly action: string | undefined }
  | {
      readonly kind: 'read-url'
      readonly mode: 'auto' | 'browser' | 'continuation' | 'other'
    }
  | { readonly kind: 'grep'; readonly path: string | undefined }
  | { readonly kind: 'bash'; readonly command: string | undefined }
  | { readonly kind: 'other' }

export interface ToolCall {
  readonly id: string
  readonly name: string
  readonly input: ToolInput
  readonly argumentSummary: string
}

export interface NestedCall {
  readonly name: string
  readonly status: 'ok' | 'error' | 'unfinished'
  readonly durationMs: number | undefined
  readonly error: string | undefined
  readonly argumentsOmitted: boolean
  readonly input: ToolInput
}

export type NestedCalls =
  | 'missing'
  | 'malformed'
  | {
      readonly complete: boolean
      readonly malformedCalls: number
      readonly calls: readonly NestedCall[]
    }

export type Block =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image' }
  | { readonly type: 'other' }

type Payload =
  | {
      readonly kind: 'request'
      readonly usage: Usage
      readonly model: string | undefined
      readonly effort: string | undefined
      readonly stopReason: string | undefined
      readonly latencyMs: number
      readonly calls: readonly ToolCall[]
      readonly text: string
    }
  | {
      readonly kind: 'result'
      readonly callId: string
      readonly tool: string
      readonly isError: boolean
      readonly blocks: readonly Block[]
      readonly nestedCalls: NestedCalls
      readonly truncation: TruncationDetails | 'malformed' | undefined
      readonly fullOutputSaved: boolean
      readonly cutByTool: boolean
      readonly bytes: number
      readonly attempt: AttemptRecord | undefined
      readonly usage: Usage | undefined
    }
  | {
      readonly kind: 'user'
      readonly skill: string | undefined
      readonly text: string
    }
  | { readonly kind: 'system' }
  | {
      readonly kind: 'compaction'
      readonly summaryBytes: number | undefined
      readonly hasArchiveHint: boolean
      readonly tokensBefore: number | undefined
      readonly usage: Usage
    }
  | { readonly kind: 'branch-summary'; readonly usage: Usage }
  | {
      readonly kind: 'standalone'
      readonly usage: Usage
      readonly model: string | undefined
      readonly usageKind: typeof BACKGROUND_COMPACTION_USAGE | undefined
      readonly usageNote: string | undefined
    }
  | { readonly kind: 'observation'; readonly value: CompactionObservation }
  | { readonly kind: 'observation-invalid' }
  | { readonly kind: 'thinking-level'; readonly level: string }
  | { readonly kind: 'outcome'; readonly attempts: readonly AttemptRecord[] }
  | { readonly kind: 'quiet'; readonly episodes: readonly QuietEpisodeRecord[] }
  | { readonly kind: 'other' }

export interface QuietEpisodeRecord {
  readonly source: 'bash' | 'work'
  readonly classification: QuietClassification
  readonly hasNetworkSockets: boolean
  readonly outcome?: BashQuietOutcome
}

export type Entry = Payload & {
  readonly id: string
  readonly parentId: string | null
  readonly at: number
  readonly copied: boolean
}

export interface SessionRecord {
  readonly ref: string
  readonly name: string
  readonly scope: 'lead' | 'child'
  readonly started: number | undefined
  readonly cwd: string | undefined
  readonly entries: readonly Entry[]
  readonly byId: ReadonlyMap<string, Entry>
  readonly undecodable: number
}

const modelName = (provider: string | undefined, model: string | undefined) => {
  if (model === undefined || provider === undefined) return model
  return `${provider}/${model}`
}

const SKILL_BLOCK = /^<skill name="([^"]+)" location="/
const SKILL_MESSAGE =
  /^<skill name="[^"]+" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/
const OTHER_INPUT: ToolInput = { kind: 'other' }

const textOf = (blocks: readonly unknown[]): string =>
  blocks.flatMap(block => Option.toArray(decodeText(block)).map(({ text }) => text)).join('\n')

const userPayload = (content: typeof MessageContent.Type): Payload => {
  if (typeof content === 'string') {
    const skill = SKILL_BLOCK.exec(content)?.[1]
    return {
      kind: 'user',
      skill,
      text: skill === undefined ? content : (SKILL_MESSAGE.exec(content)?.[1] ?? ''),
    }
  }
  let first: string | undefined
  const texts: string[] = []
  for (let index = 0; index < content.length; index++) {
    const decoded = decodeText(content[index])
    if (Option.isSome(decoded)) {
      if (index === 0) first = decoded.value.text
      texts.push(decoded.value.text)
    }
  }
  const text = texts.join('\n')
  const skill = SKILL_BLOCK.exec(first ?? '')?.[1]
  return {
    kind: 'user',
    skill,
    text: skill === undefined ? text : (SKILL_MESSAGE.exec(text)?.[1] ?? ''),
  }
}

const urlSummary = (value: string): string =>
  publicUrl(value) ?? (URL.canParse(value) ? `${new URL(value).protocol} URL` : 'unparsable URL')

const summaryOf = (args: unknown): string =>
  Option.match(decodeSummaryFields(args), {
    onNone: () => '',
    onSome: fields => {
      const label = fields.skill ?? fields.taskId
      return [
        fields.action ?? fields.operation,
        fields.path ??
          (fields.url === undefined || fields.url === null ? undefined : urlSummary(fields.url)) ??
          fields.command?.split('\n', 1)[0],
        label === undefined || label === null ? undefined : `(${label})`,
      ]
        .filter(part => typeof part === 'string' && part !== '')
        .join(' ')
    },
  })

const readUrlModeOf = (
  render: string | null | undefined,
  continuation: string | null | undefined
): 'auto' | 'browser' | 'continuation' | 'other' => {
  if (typeof continuation === 'string' && continuation !== '') return 'continuation'
  if (render === 'browser') return 'browser'
  if (render === undefined || render === null || render === 'auto') return 'auto'
  return 'other'
}

const inputOf = (name: string, args: unknown): ToolInput => {
  switch (name) {
    case 'read':
      return Option.match(decodePathInput(args), {
        onNone: () => OTHER_INPUT,
        onSome: ({ path }) => ({
          kind: 'read',
          path,
          range: Option.match(decodeLineRange(args), {
            onNone: () => 'undecodable' as const,
            onSome: ({ offset, limit }) => ({
              offset: offset ?? undefined,
              limit: limit ?? undefined,
            }),
          }),
        }),
      })
    case 'codemode':
      return Option.match(decodeScriptInput(args), {
        onNone: () => OTHER_INPUT,
        onSome: ({ code }) => ({
          kind: 'script',
          declaredLimit: declaredOutputLimit(code),
        }),
      })
    case 'work':
      return Option.match(decodeWorkInput(args), {
        onNone: () => OTHER_INPUT,
        onSome: ({ action, access }) => ({
          kind: 'work',
          action: action ?? undefined,
          access: access ?? undefined,
        }),
      })
    case 'workspace':
      return Option.match(decodeWorkspaceInput(args), {
        onNone: () => OTHER_INPUT,
        onSome: ({ action }) => ({
          kind: 'workspace',
          action: action ?? undefined,
        }),
      })
    case 'read_url':
      return Option.match(decodeReadUrlInput(args), {
        onNone: () => OTHER_INPUT,
        onSome: ({ render, continuation }) => ({
          kind: 'read-url',
          mode: readUrlModeOf(render, continuation),
        }),
      })
    case 'grep':
      return Option.match(decodeGrepInput(args), {
        onNone: () => OTHER_INPUT,
        onSome: ({ path }) => ({
          kind: 'grep',
          path: path ?? undefined,
        }),
      })
    case 'bash':
      return Option.match(decodeBashInput(args), {
        onNone: () => OTHER_INPUT,
        onSome: ({ command }) => ({
          kind: 'bash',
          command: command ?? undefined,
        }),
      })
    default:
      return OTHER_INPUT
  }
}

const decodeNestedEnvelope = Schema.decodeUnknownOption(
  Schema.Struct({
    calls: Schema.Array(Schema.Unknown),
    complete: Schema.Boolean,
  })
)

const decodeNestedCall = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.NonEmptyString,
    name: Schema.NonEmptyString,
    status: Schema.Literals(['ok', 'error', 'unfinished']),
    durationMs: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
    error: Schema.optional(Schema.String),
    arguments: Schema.optional(Schema.Unknown),
    argumentsBytes: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  })
)

const decodeNestedCalls = (value: unknown): NestedCalls => {
  if (value === undefined) return 'missing'
  const envelope = decodeNestedEnvelope(value)
  if (Option.isNone(envelope)) return 'malformed'
  const calls = envelope.value.calls.flatMap(call =>
    Option.match(decodeNestedCall(call), {
      onNone: () => [],
      onSome: (decoded): NestedCall[] => [
        {
          name: decoded.name,
          status: decoded.status,
          durationMs: decoded.durationMs,
          error: decoded.error,
          argumentsOmitted: decoded.argumentsBytes !== undefined,
          input: inputOf(decoded.name, decoded.arguments),
        },
      ],
    })
  )
  return {
    complete: envelope.value.complete,
    malformedCalls: envelope.value.calls.length - calls.length,
    calls,
  }
}

const attemptsIn = (values: readonly unknown[]): AttemptRecord[] =>
  values.flatMap(value => Option.toArray(decodeAttempt(value)))

const CUT_FLAGS = ['matchLimitReached', 'resultLimitReached', 'entryLimitReached'] as const

const cutByTool = (details: unknown): boolean =>
  Predicate.isObject(details) &&
  ((Predicate.hasProperty(details, 'linesTruncated') && details.linesTruncated === true) ||
    CUT_FLAGS.some(
      flag => Predicate.hasProperty(details, flag) && typeof details[flag] === 'number'
    ))

const truncationOf = (details: unknown): TruncationDetails | 'malformed' | undefined =>
  Predicate.hasProperty(details, 'truncation')
    ? Option.getOrElse(decodeTruncation(details.truncation), () => 'malformed' as const)
    : undefined

const outcomeAttempts = (details: unknown): AttemptRecord[] =>
  Option.match(decodeOutcomeChildren(details), {
    onNone: () => [],
    onSome: outcome => attemptsIn(outcome.children),
  })

const resultPayload = (value: unknown): Payload | undefined =>
  Option.getOrUndefined(
    Option.map(decodeToolResult(value), ({ message }): Payload => {
      const work = message.toolName === 'work'
      return {
        kind: 'result',
        callId: message.toolCallId,
        tool: message.toolName,
        isError: message.isError,
        blocks: message.content.map(block =>
          Option.match(decodeText(block), {
            onNone: (): Block =>
              Option.isSome(decodeImage(block)) ? { type: 'image' } : { type: 'other' },
            onSome: ({ text }): Block => ({ type: 'text', text }),
          })
        ),
        nestedCalls:
          message.toolName === 'codemode' ? decodeNestedCalls(message.nestedCalls) : 'missing',
        truncation: truncationOf(message.details),
        fullOutputSaved: Option.isSome(decodeSavedOutput(message.details)),
        cutByTool: cutByTool(message.details),
        bytes: message.content.reduce<number>(
          (total, block) =>
            total +
            Option.match(decodeText(block), {
              onNone: () =>
                Option.match(decodeImage(block), {
                  onNone: () => 0,
                  onSome: ({ data }) => Buffer.byteLength(data, 'base64'),
                }),
              onSome: ({ text }) => Buffer.byteLength(text, 'utf8'),
            }),
          0
        ),
        attempt: work
          ? Option.getOrUndefined(
              Option.map(decodeAttemptResult(message.details), result => result.run)
            )
          : undefined,
        usage: message.usage === undefined ? undefined : usageOf(message.usage),
      }
    })
  )

const messagePayload = (value: unknown, at: number): Payload | undefined => {
  const role = Option.getOrUndefined(decodeRole(value))?.message.role
  switch (role) {
    case 'assistant':
      return Option.getOrUndefined(
        Option.map(decodeAssistant(value), ({ message }): Payload => ({
          kind: 'request',
          usage: usageOf(message.usage),
          model: modelName(message.provider, message.model),
          effort: message.thinkingLevel,
          stopReason: message.stopReason,
          latencyMs: at - message.timestamp,
          calls: message.content.flatMap(block =>
            Option.match(decodeToolCall(block), {
              onNone: () => [],
              onSome: call => [
                {
                  id: call.id,
                  name: call.name,
                  input: inputOf(call.name, call.arguments),
                  argumentSummary: summaryOf(call.arguments),
                },
              ],
            })
          ),
          text: textOf(message.content),
        }))
      )
    case 'toolResult':
      return resultPayload(value)
    case 'user':
      return Option.getOrUndefined(
        Option.map(decodeUser(value), ({ message }) => userPayload(message.content))
      )
    case 'system':
      return { kind: 'system' }
    case undefined:
      return undefined
    default:
      return { kind: 'other' }
  }
}

const customMessagePayload = (value: unknown): Payload | undefined =>
  Option.getOrUndefined(
    Option.map(decodeCustomMessage(value), (entry): Payload => {
      if (entry.customType === 'dev/work-result')
        return { kind: 'outcome', attempts: outcomeAttempts(entry.details) }
      if (entry.customType === 'dev/work-quiet') {
        const decoded = Option.getOrUndefined(decodeWorkQuietDetails(entry.details))
        if (decoded === undefined || decoded.quiet.length === 0) return { kind: 'other' }
        const episodes: QuietEpisodeRecord[] = decoded.quiet.map(item => {
          const activity =
            item.activity === undefined
              ? undefined
              : { ...item.activity, processCount: 0, processes: [] }
          return {
            source: 'work',
            classification: classifyQuietActivity(activity),
            hasNetworkSockets: (item.activity?.networkSockets ?? 0) > 0,
          }
        })
        return { kind: 'quiet', episodes }
      }
      return { kind: 'other' }
    })
  )

const payloadOf = (type: string, value: unknown, at: number): Payload | undefined => {
  switch (type) {
    case 'message':
      return messagePayload(value, at)
    case 'compaction':
      return Option.getOrUndefined(
        Option.map(decodeCompaction(value), entry => ({
          kind: 'compaction',
          summaryBytes:
            entry.summary === undefined ? undefined : Buffer.byteLength(entry.summary, 'utf8'),
          hasArchiveHint:
            entry.summary !== undefined && entry.summary.includes('<compaction-archive>'),
          tokensBefore: entry.tokensBefore,
          usage: usageOf(entry.usage),
        }))
      )
    case 'branch_summary':
      return Option.getOrUndefined(
        Option.map(decodeSummary(value), entry => ({
          kind: 'branch-summary',
          usage: usageOf(entry.usage),
        }))
      )
    case 'usage':
      return Option.getOrUndefined(
        Option.map(decodeStandaloneUsage(value), entry => ({
          kind: 'standalone',
          usage: usageOf(entry.usage),
          model: modelName(entry.provider, entry.model),
          usageKind:
            entry.kind === BACKGROUND_COMPACTION_USAGE ? BACKGROUND_COMPACTION_USAGE : undefined,
          usageNote:
            entry.kind === BACKGROUND_COMPACTION_USAGE
              ? Option.getOrUndefined(decodePreparationId(entry.note))
              : undefined,
        }))
      )
    case 'thinking_level_change':
      return Option.getOrUndefined(
        Option.map(decodeThinkingLevel(value), entry => ({
          kind: 'thinking-level',
          level: entry.thinkingLevel,
        }))
      )
    case 'custom': {
      const entry = Option.getOrUndefined(decodeObservationEntry(value))
      if (entry?.customType === BASH_QUIET_ENTRY) {
        const decoded = Option.getOrUndefined(decodeBashQuietObservation(entry.data))
        if (decoded === undefined) return { kind: 'other' }
        return {
          kind: 'quiet',
          episodes: [
            {
              source: 'bash',
              classification: decoded.classification,
              hasNetworkSockets: decoded.hasNetworkSockets,
              outcome: decoded.outcome,
            },
          ],
        }
      }
      if (entry?.customType !== COMPACTION_OBSERVATION) return { kind: 'other' }
      return Option.match(decodeCompactionObservation(entry.data), {
        onNone: (): Payload => ({ kind: 'observation-invalid' }),
        onSome: (observation): Payload => ({ kind: 'observation', value: observation }),
      })
    }
    case 'custom_message':
      return customMessagePayload(value)
    default:
      return { kind: 'other' }
  }
}

interface DecodedLines {
  readonly header: boolean
  readonly started: number | undefined
  readonly cwd: string | undefined
  readonly forkedAt: number | undefined
  readonly undecodable: number
  readonly entries: Entry[]
}

const noLines = (): DecodedLines => ({
  header: false,
  started: undefined,
  cwd: undefined,
  forkedAt: undefined,
  undecodable: 0,
  entries: [],
})

const decodeLine = (session: DecodedLines, line: string): DecodedLines => {
  if (line.trim() === '') return session
  if (!session.header) {
    const header = Option.getOrUndefined(Option.flatMap(decodeJson(line), decodeHeader))
    return {
      header: true,
      started: header === undefined ? undefined : DateTime.toEpochMillis(header.timestamp),
      cwd: header?.cwd,
      forkedAt:
        header?.parentSession === undefined ? undefined : DateTime.toEpochMillis(header.timestamp),
      undecodable: header === undefined ? 1 : 0,
      entries: session.entries,
    }
  }
  const value = decodeJson(line)
  const envelope = Option.getOrUndefined(Option.flatMap(value, decodeEnvelope))
  if (envelope === undefined) return { ...session, undecodable: session.undecodable + 1 }
  const at = DateTime.toEpochMillis(envelope.timestamp)
  const payload = payloadOf(envelope.type, Option.getOrUndefined(value), at)
  session.entries.push({
    ...(payload ?? { kind: 'other' }),
    id: envelope.id,
    parentId: envelope.parentId,
    at,
    copied: session.forkedAt !== undefined && at < session.forkedAt,
  })
  return payload === undefined ? { ...session, undecodable: session.undecodable + 1 } : session
}

function* ancestors(session: SessionRecord, entry: Entry): Generator<Entry> {
  const visited = new Set([entry.id])
  let parent = entry.parentId === null ? undefined : session.byId.get(entry.parentId)
  while (parent !== undefined && !visited.has(parent.id)) {
    visited.add(parent.id)
    yield parent
    parent = parent.parentId === null ? undefined : session.byId.get(parent.parentId)
  }
}

export const walkBranches = <S>(
  session: SessionRecord,
  initial: S,
  enter: (inherited: S, ancestor: Entry) => S,
  observe: (inherited: S, entry: Entry) => void
): void => {
  const children = new Map<Entry, Entry[]>()
  const pending: [Entry, S][] = []
  for (const entry of session.entries) {
    if (session.byId.get(entry.id) !== entry) continue
    const parent = entry.parentId === null ? undefined : session.byId.get(entry.parentId)
    if (parent === undefined) pending.push([entry, initial])
    else {
      const siblings = children.get(parent)
      if (siblings === undefined) children.set(parent, [entry])
      else siblings.push(entry)
    }
  }
  const observed = new Set<Entry>()
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [entry, inherited] = next
    observe(inherited, entry)
    observed.add(entry)
    const own = enter(inherited, entry)
    for (const child of children.get(entry) ?? []) pending.push([child, own])
  }
  for (const entry of session.entries)
    if (!observed.has(entry))
      observe(
        [...ancestors(session, entry)].reduceRight(
          (inherited, ancestor) => enter(inherited, ancestor),
          initial
        ),
        entry
      )
}

export const sessionNames = Effect.fn('sessionNames')(function* (
  dataHome: string,
  directory: string
) {
  const fs = yield* FileSystem.FileSystem
  const path = join(dataHome, directory)
  if (!(yield* fs.exists(path))) return []
  return (yield* fs.readDirectory(path)).filter(name => name.endsWith('.jsonl')).toSorted()
})

export const readSession = Effect.fn('readSession')(function* (
  dataHome: string,
  directory: string,
  scope: SessionRecord['scope'],
  name: string
) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.stream(join(dataHome, directory, name)).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runFold(noLines, decodeLine),
    Effect.map(({ started, cwd, entries, undecodable }): SessionRecord | undefined => ({
      ref: `${directory}/${name}`,
      name,
      scope,
      started,
      cwd,
      entries,
      byId: new Map(entries.map(entry => [entry.id, entry])),
      undecodable,
    })),
    Effect.catchIf(
      error => error.reason._tag === 'NotFound',
      () => Effect.undefined
    )
  )
})

export const readSessions = Effect.fn('readSessions')(function* <A>(
  dataHome: string,
  directory: string,
  scope: SessionRecord['scope'],
  project: (session: SessionRecord) => A
) {
  const names = yield* sessionNames(dataHome, directory)
  return yield* Effect.forEach(
    names,
    name =>
      readSession(dataHome, directory, scope, name).pipe(
        Effect.map(session => (session === undefined ? [] : [project(session)]))
      ),
    { concurrency: 16 }
  ).pipe(Effect.map(results => results.flat()))
})
