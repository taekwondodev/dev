import type {
  ExtensionFactory,
  ReadOperations,
  ReadToolOptions,
} from '@earendil-works/pi-coding-agent'
import type { PiApi } from './pi-runtime.ts'
import {
  formatByteLimit,
  normalizeToolPath,
  READ_DEFAULT_MAX_BYTES,
  READ_DEFAULT_MAX_LINES,
  READ_RAW_MAX_BYTES,
} from './tool-limits.ts'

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
const READ_DEFAULT_BYTES_LABEL = formatByteLimit(READ_DEFAULT_MAX_BYTES)
const READ_RAW_BYTES_LABEL = formatByteLimit(READ_RAW_MAX_BYTES)

const readParameters = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'Path to the file to read (relative or absolute)' },
    offset: {
      type: 'number',
      description: '1-indexed line number to start reading from (numbered reads only)',
    },
    limit: {
      type: 'number',
      description: 'Maximum number of lines to read (numbered reads only)',
    },
    raw: {
      type: 'boolean',
      description: `Return the complete unmodified file text up to ${READ_RAW_BYTES_LABEL} without headers, line numbers, or footers; cannot be combined with offset or limit`,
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

const isImageReadResult = (result: ReadResult): boolean => {
  if (result.content.some(item => item.type !== 'text')) return true
  if (isImageStructuredContent(result.structuredContent)) return true
  const text = textOfResult(result)
  return text !== undefined && IMAGE_READ_NOTICE.test(text)
}

const readUint16LE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] ?? 0) + ((bytes[offset + 1] ?? 0) << 8)

const readUint32LE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] ?? 0) +
  ((bytes[offset + 1] ?? 0) << 8) +
  ((bytes[offset + 2] ?? 0) << 16) +
  (bytes[offset + 3] ?? 0) * 0x1000000

const readUint32BE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] ?? 0) * 0x1000000 +
  ((bytes[offset + 1] ?? 0) << 16) +
  ((bytes[offset + 2] ?? 0) << 8) +
  (bytes[offset + 3] ?? 0)

const isBmpBuffer = (bytes: Uint8Array): boolean => {
  if (bytes.byteLength < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return false
  const declaredFileSize = readUint32LE(bytes, 2)
  const pixelDataOffset = readUint32LE(bytes, 10)
  const dibHeaderSize = readUint32LE(bytes, 14)
  if (declaredFileSize !== 0 && declaredFileSize < 26) return false
  if (pixelDataOffset < 14 + dibHeaderSize) return false
  if (declaredFileSize !== 0 && pixelDataOffset >= declaredFileSize) return false
  let colorPlanes: number
  let bitsPerPixel: number
  if (dibHeaderSize === 12) {
    colorPlanes = readUint16LE(bytes, 22)
    bitsPerPixel = readUint16LE(bytes, 24)
  } else if (dibHeaderSize >= 40 && dibHeaderSize <= 124) {
    if (bytes.byteLength < 30) return false
    colorPlanes = readUint16LE(bytes, 26)
    bitsPerPixel = readUint16LE(bytes, 28)
  } else {
    return false
  }
  return (
    colorPlanes === 1 &&
    (bitsPerPixel === 1 ||
      bitsPerPixel === 4 ||
      bitsPerPixel === 8 ||
      bitsPerPixel === 16 ||
      bitsPerPixel === 24 ||
      bitsPerPixel === 32)
  )
}

const isSupportedImageBuffer = (bytes: Uint8Array): boolean => {
  if (
    bytes.byteLength >= 16 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    readUint32BE(bytes, 8) === 13 &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52
  )
    return true
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    bytes[3] !== 0xf7
  )
    return true
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  )
    return true
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return true
  return isBmpBuffer(bytes)
}

const isEnoent = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { readonly code?: unknown }).code === 'ENOENT'

export const parseOutOfBoundsTotal = (message: string): number | undefined => {
  const match = BEYOND_EOF_ERROR.exec(message)
  if (match?.[1] === undefined) return undefined
  const total = Number(match[1])
  return Number.isInteger(total) && total >= 1 ? total : undefined
}

const buildNumberedHeader = (
  path: string,
  startLine: number,
  endLine: number,
  total: number,
  clampedFromOffset?: number
): string =>
  clampedFromOffset === undefined
    ? `[${path}: lines ${startLine}-${endLine} of ${total}]`
    : `[${path}: offset ${clampedFromOffset} is past end of file (${total} lines total; offset is 1-indexed line number); showing lines ${startLine}-${endLine} of ${total}]`

const buildTruncationFooter = (
  reason: 'bytes' | 'lines' | 'limit' | 'none',
  startLine: number,
  endLine: number,
  total: number
): string => {
  if (reason === 'bytes') {
    return `[Showing lines ${startLine}-${endLine} of ${total} (${READ_DEFAULT_BYTES_LABEL} limit). Use offset=${endLine + 1} to continue.]`
  }
  if (reason === 'lines') {
    return `[Showing lines ${startLine}-${endLine} of ${total}. Use offset=${endLine + 1} to continue.]`
  }
  if (reason === 'limit') {
    return `[${total - endLine} more lines in file. Use offset=${endLine + 1} to continue.]`
  }
  return ''
}

export interface DevReadToolOptions extends ReadToolOptions {
  readonly sandboxed?: boolean
}

const firstLineExceedsMessage = (
  startLine: number,
  firstLineBytes: number,
  path: string,
  sandboxed: boolean
): string =>
  sandboxed
    ? `[Line ${startLine} is ${formatByteLimit(firstLineBytes)}, exceeds ${READ_DEFAULT_BYTES_LABEL} limit. Re-run the producing command with filtering or multi-line formatting; host temp files are not visible inside sandboxed bash.]`
    : `[Line ${startLine} is ${formatByteLimit(firstLineBytes)}, exceeds ${READ_DEFAULT_BYTES_LABEL} limit. Use bash: sed -n '${startLine}p' ${path} | head -c ${READ_DEFAULT_MAX_BYTES}]`

const formatWithinBudget = (
  path: string,
  startLine: number,
  numberedLines: readonly string[],
  totalLines: number,
  initialReason: 'bytes' | 'lines' | 'limit' | 'none',
  clampedFromOffset?: number,
  sandboxed = false
): string => {
  if (numberedLines.length === 0) {
    const header = buildNumberedHeader(
      path,
      startLine,
      startLine - 1,
      totalLines,
      clampedFromOffset
    )
    const footer = buildTruncationFooter(initialReason, startLine, startLine - 1, totalLines)
    return footer === '' ? header : `${header}\n\n${footer}`
  }
  let count = numberedLines.length
  let reason = initialReason
  while (count > 0) {
    const endLine = startLine + count - 1
    const header = buildNumberedHeader(path, startLine, endLine, totalLines, clampedFromOffset)
    const footer = buildTruncationFooter(reason, startLine, endLine, totalLines)
    const body = numberedLines.slice(0, count).join('\n')
    const formatted = footer === '' ? `${header}\n${body}` : `${header}\n${body}\n\n${footer}`
    if (Buffer.byteLength(formatted, 'utf8') <= READ_DEFAULT_MAX_BYTES) return formatted
    count -= 1
    reason = 'bytes'
  }
  const firstLine = numberedLines[0] ?? ''
  const prefixLen = `${startLine}| `.length
  const firstLineBytes = Buffer.byteLength(firstLine.slice(prefixLen), 'utf8')
  return firstLineExceedsMessage(startLine, firstLineBytes, path, sandboxed)
}

export const formatNumberedReadOutput = (
  text: string,
  path: string,
  requestedOffset: number | undefined,
  clampedFromOffset?: number,
  sandboxed = false
): string => {
  if (FIRST_LINE_EXCEEDS.test(text)) return text
  const startLine =
    typeof requestedOffset === 'number' && Number.isFinite(requestedOffset) && requestedOffset >= 1
      ? Math.trunc(requestedOffset)
      : 1

  let body = text
  let reason: 'bytes' | 'lines' | 'limit' | 'none' = 'none'
  let totalLines: number | undefined

  const showingMatch = SHOWING_FOOTER.exec(text)
  if (showingMatch === null) {
    const moreMatch = MORE_LINES_FOOTER.exec(text)
    if (moreMatch !== null) {
      body = text.slice(0, moreMatch.index)
      reason = 'limit'
      totalLines = Number(moreMatch[2]) - 1 + Number(moreMatch[1])
    }
  } else {
    body = text.slice(0, showingMatch.index)
    reason = showingMatch[0].includes('limit)') ? 'bytes' : 'lines'
    totalLines = Number(showingMatch[3])
  }

  const lines = body.split('\n')
  const total = totalLines ?? startLine + lines.length - 1
  const capped =
    lines.length > READ_DEFAULT_MAX_LINES ? lines.slice(0, READ_DEFAULT_MAX_LINES) : lines
  if (capped.length < lines.length) reason = 'lines'
  const numbered = capped.map((line, index) => `${startLine + index}| ${line}`)
  return formatWithinBudget(path, startLine, numbered, total, reason, clampedFromOffset, sandboxed)
}

interface StreamedSelection {
  readonly totalLines: number
  readonly numberedLines: readonly string[]
  readonly truncatedBy: 'bytes' | 'lines' | 'limit' | 'none'
  readonly firstLineExceedsBytes: number | undefined
}

const isStreamableRange = (offset: number | undefined, limit: number | undefined): boolean =>
  (offset === undefined || (Number.isInteger(offset) && offset >= 1)) &&
  (limit === undefined || (Number.isInteger(limit) && limit >= 1))

async function* localFileChunks(absolutePath: string): AsyncIterable<Uint8Array> {
  const fsPromises = process.getBuiltinModule('node:fs/promises')
  const handle = await fsPromises.open(absolutePath, 'r')
  try {
    const stats = await handle.stat()
    const end = stats.isFile() && stats.size > 0 ? stats.size - 1 : undefined
    yield* handle.createReadStream({ end, autoClose: false })
  } finally {
    await handle.close()
  }
}

const selectNumberedLinesFromChunks = async (
  chunks: AsyncIterable<Uint8Array>,
  startLine: number,
  requestedLimit: number | undefined,
  signal: AbortSignal | undefined
): Promise<StreamedSelection> => {
  const maxLines =
    requestedLimit === undefined
      ? READ_DEFAULT_MAX_LINES
      : Math.min(requestedLimit, READ_DEFAULT_MAX_LINES)
  const startIndex = startLine - 1
  const endIndex = startIndex + maxLines
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

  const numberedLines: string[] = []
  let storedBytes = 0
  let stopped = false
  let stoppedByBytes = false
  let firstLineExceedsBytes: number | undefined
  let lineIndex = 0
  let pieces: string[] | undefined = []
  let rawLineBytes = 0

  const appendPiece = (text: string, from: number, to: number) => {
    if (pieces === undefined) return
    const piece = text.slice(from, to)
    if (rawLineBytes <= READ_DEFAULT_MAX_BYTES) pieces.push(piece)
    rawLineBytes += Buffer.byteLength(piece, 'utf8')
  }

  const finishLine = () => {
    const selected = lineIndex >= startIndex && lineIndex < endIndex
    if (selected && !stopped && pieces !== undefined) {
      const lineNumber = lineIndex + 1
      const prefix = `${lineNumber}| `
      const prefixBytes = Buffer.byteLength(prefix, 'utf8')
      const lineBytes = prefixBytes + rawLineBytes + (numberedLines.length > 0 ? 1 : 0)
      if (storedBytes + lineBytes > READ_DEFAULT_MAX_BYTES) {
        if (numberedLines.length === 0) {
          firstLineExceedsBytes = rawLineBytes
        }
        stopped = true
        stoppedByBytes = true
      } else {
        numberedLines.push(`${prefix}${pieces.join('')}`)
        storedBytes += lineBytes
      }
    }
    lineIndex += 1
    pieces = stopped || lineIndex >= endIndex ? undefined : []
    rawLineBytes = 0
  }

  const processText = (text: string) => {
    let position = 0
    while (true) {
      const selected = !stopped && lineIndex >= startIndex && lineIndex < endIndex
      const newline = text.indexOf('\n', position)
      const end = newline === -1 ? text.length : newline
      if (selected && end > position) appendPiece(text, position, end)
      if (newline === -1) break
      finishLine()
      position = newline + 1
    }
  }

  for await (const chunk of chunks) {
    if (signal?.aborted) throw new Error('Operation aborted')
    processText(decoder.decode(chunk, { stream: true }))
  }
  processText(decoder.decode())
  finishLine()

  const totalLines = lineIndex
  if (startIndex >= totalLines) {
    return {
      totalLines,
      numberedLines: [],
      truncatedBy: 'none',
      firstLineExceedsBytes: undefined,
    }
  }
  const endLine = startLine + numberedLines.length - 1
  const hasMore = endLine < totalLines
  let truncatedBy: 'bytes' | 'lines' | 'limit' | 'none' = 'none'
  if (firstLineExceedsBytes !== undefined || stoppedByBytes) {
    truncatedBy = 'bytes'
  } else if (hasMore) {
    truncatedBy =
      requestedLimit !== undefined && requestedLimit <= READ_DEFAULT_MAX_LINES ? 'limit' : 'lines'
  }
  return { totalLines, numberedLines, truncatedBy, firstLineExceedsBytes }
}

const readLocalHeadBytes = async (
  absolutePath: string
): Promise<
  | { readonly kind: 'missing' }
  | { readonly kind: 'non-file' }
  | { readonly kind: 'image'; readonly size: number }
  | { readonly kind: 'file'; readonly size: number }
> => {
  const fsPromises = process.getBuiltinModule('node:fs/promises')
  let handle: Awaited<ReturnType<typeof fsPromises.open>> | undefined
  try {
    handle = await fsPromises.open(absolutePath, 'r')
    const stats = await handle.stat()
    if (!stats.isFile()) return { kind: 'non-file' }
    if (stats.size > 0) {
      const head = Buffer.allocUnsafe(Math.min(30, stats.size))
      const { bytesRead } = await handle.read(head, 0, head.byteLength, 0)
      if (isSupportedImageBuffer(head.subarray(0, bytesRead))) {
        return { kind: 'image', size: stats.size }
      }
    }
    return { kind: 'file', size: stats.size }
  } catch (error) {
    if (isEnoent(error)) return { kind: 'missing' }
    throw error
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

const textResult = (text: string): ReadResult => ({
  content: [{ type: 'text', text }],
  structuredContent: text,
  details: undefined,
})

const rawExceedsError = (path: string, size: number): Error =>
  new Error(
    `read did not run: ${path} is ${formatByteLimit(size)}, which exceeds raw read's ${READ_RAW_BYTES_LABEL} limit. Omit raw and use offset/limit to inspect ranges, or use bash to process larger files.`
  )

const executeRawRead = async (
  base: ReadDefinition,
  customOps: ReadOperations | undefined,
  toolCallId: string,
  params: DevReadInput,
  absolutePath: string,
  signal: AbortSignal | undefined,
  onUpdate: Parameters<ReadExecute>[3],
  ctx: Parameters<ReadExecute>[4]
): Promise<ReadResult> => {
  if (params.offset !== undefined || params.limit !== undefined) {
    throw new Error(
      `read did not run: raw: true returns the complete file and cannot be combined with offset or limit. Omit offset and limit for a full raw read up to ${READ_RAW_BYTES_LABEL}, or omit raw for a numbered line range.`
    )
  }
  if (signal?.aborted) throw new Error('Operation aborted')

  if (customOps !== undefined) {
    try {
      await customOps.access(absolutePath)
    } catch (error) {
      if (isEnoent(error)) {
        return base.execute(toolCallId, { path: params.path }, signal, onUpdate, ctx)
      }
      throw error
    }
    if (customOps.detectImageMimeType !== undefined) {
      const mime = await customOps.detectImageMimeType(absolutePath)
      if (mime) return base.execute(toolCallId, { path: params.path }, signal, onUpdate, ctx)
    }
    const buffer = await customOps.readFile(absolutePath)
    if (signal?.aborted) throw new Error('Operation aborted')
    if (buffer.byteLength > READ_RAW_MAX_BYTES) {
      throw rawExceedsError(params.path, buffer.byteLength)
    }
    return textResult(buffer.toString('utf8'))
  }

  const probe = await readLocalHeadBytes(absolutePath)
  if (signal?.aborted) throw new Error('Operation aborted')
  if (probe.kind === 'image') {
    const imageResult = await base.execute(toolCallId, { path: params.path }, signal, onUpdate, ctx)
    if (isImageReadResult(imageResult)) return imageResult
  }
  if (probe.kind === 'missing' || probe.kind === 'non-file') {
    const fallback = await base.execute(toolCallId, { path: params.path }, signal, onUpdate, ctx)
    if (fallback.details?.truncation?.truncated === true) {
      const { totalBytes } = fallback.details.truncation
      if (totalBytes > READ_RAW_MAX_BYTES) {
        throw rawExceedsError(params.path, totalBytes)
      }
      throw new Error(
        `read did not run: ${params.path} resolved through a fallback path that could not be read verbatim without truncation. Pass the exact filesystem path for raw: true, or omit raw for a numbered read.`
      )
    }
    return fallback
  }
  if (probe.size > READ_RAW_MAX_BYTES) {
    throw rawExceedsError(params.path, probe.size)
  }
  const fsPromises = process.getBuiltinModule('node:fs/promises')
  const buffer = await fsPromises.readFile(absolutePath)
  if (signal?.aborted) throw new Error('Operation aborted')
  if (buffer.byteLength > READ_RAW_MAX_BYTES) {
    throw rawExceedsError(params.path, buffer.byteLength)
  }
  return textResult(buffer.toString('utf8'))
}

type DevReadInput = Parameters<ReadExecute>[1] & { readonly raw?: boolean }

export const createDevReadToolDefinition = (
  api: Pick<PiApi, 'createReadToolDefinition'>,
  cwd: string,
  options?: DevReadToolOptions
): ReadDefinition => {
  const base = api.createReadToolDefinition(cwd, options)
  const customOps = options?.operations
  const sandboxed = options?.sandboxed === true

  const execute: ReadExecute = async (toolCallId, rawParams, signal, onUpdate, ctx) => {
    const params = rawParams as DevReadInput
    const effectiveCwd = ctx?.cwd || cwd
    const absolutePath = normalizeToolPath(params.path, effectiveCwd)

    if (params.raw === true) {
      return executeRawRead(
        base,
        customOps,
        toolCallId,
        params,
        absolutePath,
        signal,
        onUpdate,
        ctx
      )
    }

    if (signal?.aborted) throw new Error('Operation aborted')

    if (isStreamableRange(params.offset, params.limit)) {
      let chunksFactory: (() => AsyncIterable<Uint8Array>) | undefined
      if (customOps === undefined) {
        const probe = await readLocalHeadBytes(absolutePath)
        if (signal?.aborted) throw new Error('Operation aborted')
        if (probe.kind === 'image') {
          const imageResult = await base.execute(
            toolCallId,
            { path: params.path },
            signal,
            onUpdate,
            ctx
          )
          if (isImageReadResult(imageResult)) return imageResult
          chunksFactory = () => localFileChunks(absolutePath)
        } else if (probe.kind === 'file') {
          chunksFactory = () => localFileChunks(absolutePath)
        }
      } else {
        let accessible = true
        try {
          await customOps.access(absolutePath)
        } catch (error) {
          if (isEnoent(error)) accessible = false
          else throw error
        }
        if (accessible) {
          const mime = customOps.detectImageMimeType
            ? await customOps.detectImageMimeType(absolutePath)
            : undefined
          if (mime) {
            return base.execute(toolCallId, { path: params.path }, signal, onUpdate, ctx)
          }
          const { createReadStream } = customOps
          chunksFactory =
            createReadStream === undefined
              ? async function* () {
                  yield await customOps.readFile(absolutePath)
                }
              : () => createReadStream(absolutePath, { signal })
        }
      }

      if (chunksFactory !== undefined) {
        const requestedStart = params.offset ?? 1
        let selected = await selectNumberedLinesFromChunks(
          chunksFactory(),
          requestedStart,
          params.limit,
          signal
        )
        let effectiveStart = requestedStart
        let clampedFromOffset: number | undefined
        if (requestedStart > selected.totalLines) {
          clampedFromOffset = params.offset
          effectiveStart = Math.max(1, selected.totalLines - CLAMPED_TAIL_LINES + 1)
          selected = await selectNumberedLinesFromChunks(
            chunksFactory(),
            effectiveStart,
            CLAMPED_TAIL_LINES,
            signal
          )
        }
        if (selected.firstLineExceedsBytes !== undefined) {
          return textResult(
            firstLineExceedsMessage(
              effectiveStart,
              selected.firstLineExceedsBytes,
              params.path,
              sandboxed
            )
          )
        }
        const formatted = formatWithinBudget(
          params.path,
          effectiveStart,
          selected.numberedLines,
          selected.totalLines,
          selected.truncatedBy,
          clampedFromOffset,
          sandboxed
        )
        return textResult(formatted)
      }
    }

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

    const text = textOfResult(result)
    if (text === undefined || IMAGE_READ_NOTICE.test(text)) return result
    const formatted = formatNumberedReadOutput(
      text,
      params.path,
      effectiveOffset,
      clampedFromOffset,
      sandboxed
    )
    return {
      ...result,
      content: [{ type: 'text', text: formatted }],
      structuredContent: formatted,
    }
  }

  return {
    ...base,
    description: `Read a text file or image (jpg, png, gif, webp, bmp). Text reads return \`[<path>: lines <start>-<end> of <total>]\` followed by \`<line>| <content>\` numbered lines, capped at ${READ_DEFAULT_MAX_LINES} lines or ${READ_DEFAULT_BYTES_LABEL} of formatted output. Pass \`raw: true\` without \`offset\` or \`limit\` to read the complete unmodified file up to ${READ_RAW_BYTES_LABEL} instead.`,
    parameters: readParameters,
    execute,
  }
}

export const createDevReadExtension =
  (
    api: Pick<PiApi, 'createReadToolDefinition'>,
    cwd: string,
    options?: DevReadToolOptions
  ): ExtensionFactory =>
  pi => {
    pi.registerTool(createDevReadToolDefinition(api, cwd, options))
  }
