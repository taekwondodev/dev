import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import type * as Pi from '@earendil-works/pi-coding-agent'
import { CODEMODE_TOOL, isIntegratedCodemode } from '../core/integrated-tools.ts'
import {
  getCachedPiCodemodeParser,
  loadPiCodemodeParser,
  type ParseCodemodeSource,
  type ParsedCodemodeSource,
} from '../core/pi-internals.ts'
import type { PiApi, PiError } from '../core/pi-runtime.ts'

export type { ParseCodemodeSource } from '../core/pi-internals.ts'

export const CODEMODE_OUTPUT_TOKENS = 12_000

export const withOutputLimit = (parse: ParseCodemodeSource, source: string): string => {
  let parsed: ParsedCodemodeSource
  try {
    parsed = parse(source)
  } catch {
    return source
  }
  const { maxOutputTokens, timeoutMs } = parsed.options
  if (maxOutputTokens !== undefined) return source
  const options = JSON.stringify({
    ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
    max_output_tokens: CODEMODE_OUTPUT_TOKENS,
  })
  const line = `// @options: ${options}`
  return parsed.code === source ? `${line}\n${source}` : `${line}${parsed.code}`
}

const PI_EXAMPLE = '"max_output_tokens": 10000'

export const EDIT_BATCH_GUIDANCE =
  'Do not wrap tools.edit or tools.write in Promise.all: if one call fails, sibling calls are reported cancelled while their writes may still finish on disk. Use sequential await or Promise.allSettled instead.'

const withLimitExample = (description: string): string =>
  description.replace(PI_EXAMPLE, `"max_output_tokens": ${CODEMODE_OUTPUT_TOKENS}`)

const withCodemodeDescription = (description: string): string => {
  const updated = withLimitExample(description)
  return updated.includes(EDIT_BATCH_GUIDANCE)
    ? updated
    : `${updated.trimEnd()}\n\n${EDIT_BATCH_GUIDANCE}`
}

const showingOutputLimit =
  (codemode: Pi.ExtensionFactory): Pi.ExtensionFactory =>
  pi =>
    codemode({
      ...pi,
      registerTool: tool =>
        pi.registerTool(
          tool.name === CODEMODE_TOOL
            ? { ...tool, description: withCodemodeDescription(tool.description) }
            : tool
        ),
    })

export const createCodemodeExtension = (
  api: Pick<PiApi, 'createCodemodeExtension'>,
  options?: { readonly models?: boolean }
): Pi.ExtensionFactory =>
  showingOutputLimit(
    api.createCodemodeExtension({
      mode: 'only',
      ...(options?.models === undefined ? {} : { models: options.models }),
    })
  )

const CUT_HEADER =
  /^Warning: truncated output \(original token count: (\d+)\)\nTotal output lines: (\d+)\n\n/
const OMISSION = /…(\d+) tokens truncated…/y
const CHARS_PER_TOKEN = 4
const READ_MAX_BYTES = 50 * 1024

const lineBreaksBetween = (text: string, start: number, end: number): number => {
  let count = 0
  let pos = start
  while (pos < end) {
    const next = text.indexOf('\n', pos)
    if (next === -1 || next >= end) break
    count += 1
    pos = next + 1
  }
  return count
}

const keptLengthMatches = (keptLength: number, half: number): boolean =>
  keptLength === half || keptLength === half - 1

export const withRecoveryHint = (text: string, path: string): string => {
  const cut = CUT_HEADER.exec(text)
  if (cut === null) return text
  const [header, tokens, total] = cut
  const noteAt = text.lastIndexOf(`\n\n[Full output: ${path} (read with offset/limit)]`)
  if (noteAt < header.length) return text
  const shownStart = header.length
  const totalTokens = Number(tokens)
  let headEnd = -1
  let tailStart = -1
  let omittedTokens = 0
  let searchFrom = shownStart
  while (searchFrom < noteAt) {
    const at = text.indexOf('…', searchFrom)
    if (at === -1 || at >= noteAt) break
    OMISSION.lastIndex = at
    const match = OMISSION.exec(text)
    if (match === null) {
      searchFrom = at + 1
      continue
    }
    const end = at + match[0].length
    if (end > noteAt) break
    const omitted = Number(match[1])
    const half = ((totalTokens - omitted) * CHARS_PER_TOKEN) / 2
    if (keptLengthMatches(at - shownStart, half) && keptLengthMatches(noteAt - end, half)) {
      headEnd = at
      tailStart = end
      omittedTokens = omitted
      break
    }
    searchFrom = end
  }
  if (headEnd === -1) return text
  const first = lineBreaksBetween(text, shownStart, headEnd) + 1
  const last = Number(total) - lineBreaksBetween(text, tailStart, noteAt)
  let hint: string
  if (first === last) {
    const lineStart = Math.max(shownStart, text.lastIndexOf('\n', headEnd - 1) + 1)
    const lineEndBreak = text.indexOf('\n', tailStart)
    const lineEnd = lineEndBreak === -1 || lineEndBreak > noteAt ? noteAt : lineEndBreak
    const keptCodeUnits = headEnd - lineStart + (lineEnd - tailStart)
    const keptUtf8Bytes =
      Buffer.byteLength(text.slice(lineStart, headEnd), 'utf8') +
      Buffer.byteLength(text.slice(tailStart, lineEnd), 'utf8')
    const bytesPerCodeUnit = keptCodeUnits > 0 ? Math.max(1, keptUtf8Bytes / keptCodeUnits) : 1
    const estimatedLineBytes =
      keptUtf8Bytes + Math.ceil(omittedTokens * CHARS_PER_TOKEN * bytesPerCodeUnit)
    hint =
      estimatedLineBytes > READ_MAX_BYTES
        ? `Line ${first} of ${total} exceeds read's 50 KB limit. The full output is saved in ${path}; if you have bash, slice or filter that file there, otherwise rerun with filtering or multi-line formatting.`
        : `The missing text is in line ${first} of ${total}. The full output is saved in ${path}; to see that line without running the script again, read that file with offset ${first} and limit 1.`
  } else {
    hint = `The missing text is in lines ${first}-${last} of ${total}. The full output is saved in ${path}; to see those lines without running the script again, read that file with offset ${first} and limit ${last - first + 1}.`
  }
  return `${header.slice(0, -1)}${hint}\n\n${text.slice(shownStart)}`
}

const savedOutputPath = (details: unknown): string | undefined =>
  Predicate.isObject(details) && typeof details.fullOutputPath === 'string'
    ? details.fullOutputPath
    : undefined

const FAILURE_CALLS_PREFIX = '\n\nTool calls made before the failure (they are not undone): '
const CANCELLED_WRITE_WARNING =
  'Cancelled edit/write calls may have already written to disk; verify those files with tools.read or git status before retrying.'
const LEADING_PATH_FIELD = /^\{\s*"path"\s*:\s*("(?:[^"\\]|\\.)*")/

interface CodemodeCallSummary {
  readonly name: string
  readonly status: string
  readonly args?: unknown
}

const isMutatingFileTool = (name: string): boolean => name === 'edit' || name === 'write'

const callPath = (args: unknown): string | undefined => {
  if (Predicate.isObject(args) && typeof args.path === 'string') {
    return args.path.trim() === '' ? undefined : args.path
  }
  if (typeof args !== 'string') return undefined
  try {
    const parsed: unknown = JSON.parse(args)
    if (Predicate.isObject(parsed) && typeof parsed.path === 'string') {
      return parsed.path.trim() === '' ? undefined : parsed.path
    }
  } catch {
    const match = LEADING_PATH_FIELD.exec(args)
    if (match?.[1] !== undefined) {
      try {
        const parsed: unknown = JSON.parse(match[1])
        if (typeof parsed === 'string' && parsed.trim() !== '') return parsed
      } catch {
        return undefined
      }
    }
  }
  return undefined
}

const failureCalls = (details: unknown): readonly CodemodeCallSummary[] | undefined => {
  if (!Predicate.isObject(details) || !Array.isArray(details.calls) || details.calls.length === 0) {
    return undefined
  }
  const calls: CodemodeCallSummary[] = []
  for (const item of details.calls) {
    if (
      !Predicate.isObject(item) ||
      typeof item.name !== 'string' ||
      typeof item.status !== 'string'
    ) {
      return undefined
    }
    calls.push({ name: item.name, status: item.status, args: item.args })
  }
  return calls
}

export const withFailureCallSummary = (text: string, details: unknown): string => {
  const calls = failureCalls(details)
  if (calls === undefined) return text
  if (!calls.some(call => isMutatingFileTool(call.name))) return text
  const expected = `${FAILURE_CALLS_PREFIX}${calls.map(call => `${call.name} (${call.status})`).join(', ')}`
  if (!text.endsWith(expected)) return text
  let changed = false
  let cancelledWrite = false
  const formatted = calls.map(call => {
    if (!isMutatingFileTool(call.name)) return `${call.name} (${call.status})`
    if (call.status === 'cancelled') cancelledWrite = true
    const path = callPath(call.args)
    if (path === undefined) return `${call.name} (${call.status})`
    changed = true
    return `${call.name} ${path} (${call.status})`
  })
  if (!changed && !cancelledWrite) return text
  const warning = cancelledWrite ? `\n${CANCELLED_WRITE_WARNING}` : ''
  return `${text.slice(0, -expected.length)}${FAILURE_CALLS_PREFIX}${formatted.join(', ')}${warning}`
}

export const loadCodemodeOutputLimit = (
  packageRoot: string
): Effect.Effect<Pi.ExtensionFactory, PiError> => {
  let loadedParser: ParseCodemodeSource | undefined = getCachedPiCodemodeParser(packageRoot)
  const factory: Pi.ExtensionFactory = pi => {
    pi.on('tool_call', event => {
      if (event.toolName !== CODEMODE_TOOL) return undefined
      const tool = pi.getAllTools().find(candidate => candidate.name === event.toolName)
      const { code } = event.input
      if (!isIntegratedCodemode(tool) || typeof code !== 'string') return undefined
      if (loadedParser !== undefined) {
        event.input.code = withOutputLimit(loadedParser, code)
        return undefined
      }
      return loadPiCodemodeParser(packageRoot).then(parseCodemodeSource => {
        loadedParser = parseCodemodeSource
        event.input.code = withOutputLimit(parseCodemodeSource, code)
        return undefined
      })
    })
    pi.on('tool_result', event => {
      if (event.toolName !== CODEMODE_TOOL) return undefined
      const path = savedOutputPath(event.details)
      const hasFailureCalls = event.isError && failureCalls(event.details) !== undefined
      if (path === undefined && !hasFailureCalls) return undefined
      const tool = pi.getAllTools().find(candidate => candidate.name === event.toolName)
      if (!isIntegratedCodemode(tool)) return undefined
      let changed = false
      const content = event.content.map(item => {
        if (item.type !== 'text') return item
        let text = path === undefined ? item.text : withRecoveryHint(item.text, path)
        if (hasFailureCalls) text = withFailureCallSummary(text, event.details)
        changed ||= text !== item.text
        return { ...item, text }
      })
      if (!changed) return undefined
      return event.structuredContent === undefined
        ? { content }
        : { content, structuredContent: event.structuredContent }
    })
  }
  return Effect.succeed(factory)
}
