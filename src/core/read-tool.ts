import type { ExtensionFactory, ReadToolOptions } from '@earendil-works/pi-coding-agent'
import type { PiApi } from './pi-runtime.ts'

type ReadDefinition = ReturnType<PiApi['createReadToolDefinition']>
type ReadExecute = ReadDefinition['execute']
type ReadResult = Awaited<ReturnType<ReadExecute>>

const SHOWING_FOOTER =
  /\n\n\[Showing lines (\d+)-(\d+) of (\d+)(?: \([^)]+\))?\. Use offset=(\d+) to continue\.\]$/
const MORE_LINES_FOOTER = /\n\n\[(\d+) more lines in file\. Use offset=(\d+) to continue\.\]$/
const FIRST_LINE_EXCEEDS = /^\[Line \d+ is .+, exceeds .+ limit\. Use bash:/
const IMAGE_READ_NOTICE = /^Read image file /
const BEYOND_EOF_ERROR = /^Offset \S+ is beyond end of file \((\d+) lines total\)$/
const CLAMPED_TAIL_LINES = 40

const readParameters = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'Path to the file to read (relative or absolute)' },
    offset: { type: 'number', description: 'Line number to start reading from (1-indexed)' },
    limit: { type: 'number', description: 'Maximum number of lines to read' },
    raw: {
      type: 'boolean',
      description: 'Return raw unnumbered text without the line header or line-number prefixes',
    },
  },
  required: ['path'],
} as unknown as ReadDefinition['parameters']

const isImageStructuredContent = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  'type' in value &&
  (value as { readonly type?: unknown }).type === 'image'

const textOfResult = (result: ReadResult): string | undefined => {
  if (result.content.some(item => item.type !== 'text')) return undefined
  if (isImageStructuredContent(result.structuredContent)) return undefined
  if (typeof result.structuredContent === 'string') return result.structuredContent
  const texts = result.content.flatMap(item => (item.type === 'text' ? [item.text] : []))
  return texts.length > 0 ? texts.join('\n') : undefined
}

export const parseOutOfBoundsTotal = (message: string): number | undefined => {
  const match = BEYOND_EOF_ERROR.exec(message)
  if (match?.[1] === undefined) return undefined
  const total = Number(match[1])
  return Number.isInteger(total) && total >= 1 ? total : undefined
}

export const formatNumberedReadOutput = (
  text: string,
  path: string,
  requestedOffset: number | undefined,
  clampedFromOffset?: number
): string => {
  if (FIRST_LINE_EXCEEDS.test(text)) return text
  const startLine =
    typeof requestedOffset === 'number' && Number.isFinite(requestedOffset) && requestedOffset >= 1
      ? Math.trunc(requestedOffset)
      : 1

  let body = text
  let footer = ''
  let totalLines: number | undefined

  const showingMatch = SHOWING_FOOTER.exec(text)
  if (showingMatch === null) {
    const moreMatch = MORE_LINES_FOOTER.exec(text)
    if (moreMatch !== null) {
      body = text.slice(0, moreMatch.index)
      footer = text.slice(moreMatch.index + 2)
      totalLines = Number(moreMatch[2]) - 1 + Number(moreMatch[1])
    }
  } else {
    body = text.slice(0, showingMatch.index)
    footer = text.slice(showingMatch.index + 2)
    totalLines = Number(showingMatch[3])
  }

  const lines = body.split('\n')
  const endLine = startLine + lines.length - 1
  const total = totalLines ?? endLine
  const header =
    clampedFromOffset === undefined
      ? `[${path}: lines ${startLine}-${endLine} of ${total}]`
      : `[${path}: offset ${clampedFromOffset} is past end of file (${total} lines total; offset is 1-indexed line number); showing lines ${startLine}-${endLine} of ${total}]`
  const numbered = lines.map((line, index) => `${startLine + index}| ${line}`).join('\n')
  return footer === '' ? `${header}\n${numbered}` : `${header}\n${numbered}\n\n${footer}`
}

type DevReadInput = Parameters<ReadExecute>[1] & { readonly raw?: boolean }

export const createDevReadToolDefinition = (
  api: Pick<PiApi, 'createReadToolDefinition'>,
  cwd: string,
  options?: ReadToolOptions
): ReadDefinition => {
  const base = api.createReadToolDefinition(cwd, options)
  const execute: ReadExecute = async (toolCallId, rawParams, signal, onUpdate, ctx) => {
    const params = rawParams as DevReadInput
    const baseParams = {
      path: params.path,
      ...(params.offset === undefined ? {} : { offset: params.offset }),
      ...(params.limit === undefined ? {} : { limit: params.limit }),
    }
    let result: ReadResult
    let effectiveOffset = params.offset
    let clampedFromOffset: number | undefined

    try {
      result = await base.execute(toolCallId, baseParams, signal, onUpdate, ctx)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const total = parseOutOfBoundsTotal(message)
      if (total === undefined) throw error
      const clampedStart = Math.max(1, total - CLAMPED_TAIL_LINES + 1)
      effectiveOffset = clampedStart
      clampedFromOffset = params.offset
      result = await base.execute(
        toolCallId,
        { path: params.path, offset: clampedStart, limit: CLAMPED_TAIL_LINES },
        signal,
        onUpdate,
        ctx
      )
    }

    if (params.raw === true) return result

    const text = textOfResult(result)
    if (text === undefined || IMAGE_READ_NOTICE.test(text)) return result
    const formatted = formatNumberedReadOutput(
      text,
      params.path,
      effectiveOffset,
      clampedFromOffset
    )
    return {
      ...result,
      content: [{ type: 'text', text: formatted }],
      structuredContent: formatted,
    }
  }

  return {
    ...base,
    description:
      'Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). For text files, output is truncated to 2000 lines or 50KB (whichever is hit first) and starts with `[<path>: lines <start>-<end> of <total>]` followed by `<line>| <content>` numbered lines (pass `raw: true` for unprefixed text). Out-of-bounds offsets clamp to the end of the file.',
    parameters: readParameters,
    execute,
  }
}

export const createDevReadExtension =
  (
    api: Pick<PiApi, 'createReadToolDefinition'>,
    cwd: string,
    options?: ReadToolOptions
  ): ExtensionFactory =>
  pi => {
    pi.registerTool(createDevReadToolDefinition(api, cwd, options))
  }
