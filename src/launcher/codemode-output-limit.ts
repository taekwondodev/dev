import * as Predicate from 'effect/Predicate'
import type * as Pi from '@earendil-works/pi-coding-agent'
import { CODEMODE_TOOL, isIntegratedCodemode } from '../core/integrated-tools.ts'
import type { PiApi } from '../core/pi-runtime.ts'
import {
  CODEMODE_OUTPUT_TOKENS,
  formatByteLimit,
  READ_DEFAULT_MAX_BYTES,
  READ_DEFAULT_MAX_LINES,
  READ_RAW_MAX_BYTES,
} from '../core/tool-limits.ts'

export { CODEMODE_OUTPUT_TOKENS } from '../core/tool-limits.ts'

const READ_DEFAULT_BYTES_LABEL = formatByteLimit(READ_DEFAULT_MAX_BYTES)
const READ_RAW_BYTES_LABEL = formatByteLimit(READ_RAW_MAX_BYTES)

export const EDIT_BATCH_GUIDANCE = [
  'Do not wrap tools.edit or tools.write in Promise.all: if one call fails, sibling calls are reported cancelled while their writes may still finish on disk. Use sequential await or Promise.allSettled instead.',
  'Batch independent tools.read calls freely, but mutate at most one file per codemode script.',
  `tools.read returns numbered lines capped at ${READ_DEFAULT_MAX_LINES} lines or ${READ_DEFAULT_BYTES_LABEL}; pass \`raw: true\` (without \`offset\` or \`limit\`) for the complete unmodified file up to ${READ_RAW_BYTES_LABEL}. Prefer \`tools.edit({ path, hunks: [{ startLine, endLine, newLines: [...] }] })\` for targeted edits, and avoid backtick template literals for code containing backticks, \`\${...}\`, or literal \`\\n\` (use \`newLines\` or \`["..."].join("\\n")\` with quotes instead).`,
].join('\n')

export const createCodemodeExtension = (
  api: Pick<PiApi, 'createCodemodeExtension'>,
  options?: { readonly models?: boolean }
): Pi.ExtensionFactory =>
  api.createCodemodeExtension({
    mode: 'only',
    defaultMaxOutputTokens: CODEMODE_OUTPUT_TOKENS,
    descriptionSuffix: EDIT_BATCH_GUIDANCE,
    ...(options?.models === undefined ? {} : { models: options.models }),
  })

const CUT_HEADER =
  /^Warning: truncated output \(original token count: (\d+)\)\nTotal output lines: (\d+)\n\n/
const OMISSION = /…(\d+) tokens truncated…/y
const CHARS_PER_TOKEN = 4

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
    const headerAndPrefixOverhead =
      Buffer.byteLength(`[${path}: lines ${first}-${first} of ${total}]\n${first}| `, 'utf8') +
      (first < Number(total)
        ? Buffer.byteLength(
            `\n\n[${Number(total) - first} more lines in file. Use offset=${first + 1} to continue.]`,
            'utf8'
          )
        : 0)
    hint =
      estimatedLineBytes + headerAndPrefixOverhead > READ_DEFAULT_MAX_BYTES
        ? `Line ${first} of ${total} exceeds read's ${READ_DEFAULT_BYTES_LABEL} limit. The full output is saved in ${path}; if you have bash, slice or filter that file there, otherwise rerun with filtering or multi-line formatting.`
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

const EMPTY_COMPLETED_OUTPUT = /^Script completed\nWall time [^\n]+\nOutput:\n\s*$/
const EMPTY_OUTPUT_WARNING = '[No script output: use return or text(...) to return data.]'

export const withEmptyOutputWarning = (text: string): string =>
  EMPTY_COMPLETED_OUTPUT.test(text) ? `${text.trimEnd()}\n${EMPTY_OUTPUT_WARNING}` : text

export const codemodeOutputLimitExtension: Pi.ExtensionFactory = pi => {
  pi.on('tool_result', event => {
    if (event.toolName !== CODEMODE_TOOL) return undefined
    const path = savedOutputPath(event.details)
    const hasFailureCalls = event.isError && failureCalls(event.details) !== undefined
    const isEmptyCompleted =
      !event.isError &&
      event.content.length > 0 &&
      event.content.every(item => item.type === 'text') &&
      EMPTY_COMPLETED_OUTPUT.test(
        event.content.flatMap(item => (item.type === 'text' ? [item.text] : [])).join('\n')
      )
    if (path === undefined && !hasFailureCalls && !isEmptyCompleted) return undefined
    const tool = pi.getAllTools().find(candidate => candidate.name === event.toolName)
    if (!isIntegratedCodemode(tool)) return undefined
    if (isEmptyCompleted) {
      const content =
        event.content.length === 1 && event.content[0]?.type === 'text'
          ? [{ ...event.content[0], text: withEmptyOutputWarning(event.content[0].text) }]
          : [...event.content, { type: 'text' as const, text: EMPTY_OUTPUT_WARNING }]
      return event.structuredContent === undefined
        ? { content }
        : { content, structuredContent: event.structuredContent }
    }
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
