import { existsSync } from 'node:fs'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import type * as Pi from '@earendil-works/pi-coding-agent'
import type * as CodemodeSource from '../../node_modules/@earendil-works/pi-codemode/dist/source.js'
import { CODEMODE_TOOL, isIntegratedCodemode } from '../core/integrated-tools.ts'
import { PiError, importPiModule } from '../core/pi-runtime.ts'

export const CODEMODE_OUTPUT_TOKENS = 25_000

export type ParseCodemodeSource = typeof CodemodeSource.parseCodemodeSource

export const withOutputLimit = (parse: ParseCodemodeSource, source: string): string => {
  let parsed: CodemodeSource.ParsedCodemodeSource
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

const withLimitExample = (description: string): string =>
  description.replace(PI_EXAMPLE, `"max_output_tokens": ${CODEMODE_OUTPUT_TOKENS}`)

export const showingOutputLimit =
  (codemode: Pi.ExtensionFactory): Pi.ExtensionFactory =>
  pi =>
    codemode({
      ...pi,
      registerTool: tool =>
        pi.registerTool({
          ...tool,
          prepareLoadout: loadout => {
            const changes = tool.prepareLoadout?.(loadout)
            const described = changes?.descriptions?.[CODEMODE_TOOL]
            return changes === undefined || described === undefined
              ? changes
              : {
                  ...changes,
                  descriptions: {
                    ...changes.descriptions,
                    [CODEMODE_TOOL]: withLimitExample(described),
                  },
                }
          },
        }),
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
    const half = ((totalTokens - Number(match[1])) * CHARS_PER_TOKEN) / 2
    if (keptLengthMatches(at - shownStart, half) && keptLengthMatches(noteAt - end, half)) {
      headEnd = at
      tailStart = end
      break
    }
    searchFrom = end
  }
  if (headEnd === -1) return text
  const first = lineBreaksBetween(text, shownStart, headEnd) + 1
  const last = Number(total) - lineBreaksBetween(text, tailStart, noteAt)
  const [where, them] =
    first === last ? [`line ${first}`, 'that line'] : [`lines ${first}-${last}`, 'those lines']
  const hint = `The missing text is in ${where} of ${total}. The full output is saved in ${path}; to see ${them} without running the script again, read that file with offset ${first} and limit ${last - first + 1}.`
  return `${header.slice(0, -1)}${hint}\n\n${text.slice(shownStart)}`
}

const savedOutputPath = (details: unknown): string | undefined =>
  Predicate.isObject(details) && typeof details.fullOutputPath === 'string'
    ? details.fullOutputPath
    : undefined

const cachedParsers = new Map<string, Promise<ParseCodemodeSource>>()

const loadCodemodeParser = (sourcePath: string): Promise<ParseCodemodeSource> => {
  const existing = cachedParsers.get(sourcePath)
  if (existing !== undefined) return existing
  const pending = importPiModule<typeof CodemodeSource>(sourcePath)
    .then(({ parseCodemodeSource }) => {
      if (typeof parseCodemodeSource !== 'function')
        throw new PiError({
          message: 'Installed Pi does not provide codemode source parsing',
        })
      return parseCodemodeSource
    })
    .catch((cause: unknown) => {
      cachedParsers.delete(sourcePath)
      if (cause instanceof PiError) throw cause
      throw new PiError({ message: 'Cannot load Pi codemode source parsing', cause })
    })
  cachedParsers.set(sourcePath, pending)
  return pending
}

export const loadCodemodeOutputLimit = Effect.fnUntraced(function* (packageRoot: string) {
  const sourcePath = join(packageRoot, '../pi-codemode/dist/source.js')
  if (!existsSync(sourcePath))
    return yield* new PiError({ message: 'Cannot load Pi codemode source parsing' })
  let loadedParser: ParseCodemodeSource | undefined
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
      return loadCodemodeParser(sourcePath).then(parseCodemodeSource => {
        loadedParser = parseCodemodeSource
        event.input.code = withOutputLimit(parseCodemodeSource, code)
        return undefined
      })
    })
    pi.on('tool_result', event => {
      if (event.toolName !== CODEMODE_TOOL) return undefined
      const path = savedOutputPath(event.details)
      if (path === undefined) return undefined
      const tool = pi.getAllTools().find(candidate => candidate.name === event.toolName)
      if (!isIntegratedCodemode(tool)) return undefined
      let changed = false
      const content = event.content.map(item => {
        if (item.type !== 'text') return item
        const text = withRecoveryHint(item.text, path)
        changed ||= text !== item.text
        return { ...item, text }
      })
      if (!changed) return undefined
      return event.structuredContent === undefined
        ? { content }
        : { content, structuredContent: event.structuredContent }
    })
  }
  return factory
})
