import type { EditOperations, EditToolOptions } from '@earendil-works/pi-coding-agent'
import type { PiApi } from './pi-runtime.ts'
import { EDIT_MAX_BYTES, formatByteLimit, normalizeToolPath } from './tool-limits.ts'

type EditDefinition = ReturnType<PiApi['createEditToolDefinition']>
type EditExecute = EditDefinition['execute']
type EditResult = Awaited<ReturnType<EditExecute>>

export interface EditHunk {
  readonly startLine: number
  readonly endLine: number
  readonly newLines?: readonly string[]
  readonly newText?: string
}

interface TextReplacementEdit {
  readonly oldText: string
  readonly newText: string
}

interface DevEditInput {
  readonly path: string
  readonly hunks?: readonly EditHunk[]
  readonly edits?: readonly TextReplacementEdit[]
}

const LINE_PREFIX = /^\d+\| /
const LEADING_INDENT = /^[ \t]*/
const MAX_HUNK_CONTEXT_LINES = 6
const EDIT_LIMIT_LABEL = formatByteLimit(EDIT_MAX_BYTES)
const hunkMutationQueues = new Map<string, Promise<void>>()

class EditSizeLimitError extends Error {
  readonly size: number
  constructor(size: number) {
    super(`File exceeds edit limit (${size} bytes)`)
    this.size = size
  }
}

const editExceedsError = (path: string, size: number): Error =>
  new Error(
    `edit did not run: ${path} is ${formatByteLimit(size)}, which exceeds edit's ${EDIT_LIMIT_LABEL} limit. Use bash to modify larger files.`
  )

const assertLocalFileWithinEditLimit = async (
  absolutePath: string,
  displayPath: string
): Promise<void> => {
  const fsPromises = process.getBuiltinModule('node:fs/promises')
  let stats: Awaited<ReturnType<typeof fsPromises.stat>>
  try {
    stats = await fsPromises.stat(absolutePath)
  } catch {
    return
  }
  if (stats.isFile() && stats.size > EDIT_MAX_BYTES) {
    throw editExceedsError(displayPath, stats.size)
  }
}

const noop = (): void => undefined

const withLocalMutationQueue = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
  const previous = hunkMutationQueues.get(key) ?? Promise.resolve()
  let release: () => void = noop
  const current = new Promise<void>(resolveQueue => {
    release = resolveQueue
  })
  const tail = previous.then(() => current)
  hunkMutationQueues.set(key, tail)
  await previous
  try {
    return await work()
  } finally {
    release()
    if (hunkMutationQueues.get(key) === tail) hunkMutationQueues.delete(key)
  }
}

const editParameters = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'Path to the file to edit (relative or absolute)' },
    hunks: {
      type: 'array',
      description:
        'Line-range replacements using 1-indexed line numbers from read (preferred when editing numbered lines). Set endLine to startLine - 1 to insert before startLine.',
      items: {
        type: 'object',
        properties: {
          startLine: { type: 'integer', minimum: 1, description: '1-indexed inclusive start line' },
          endLine: {
            type: 'integer',
            minimum: 0,
            description:
              '1-indexed inclusive end line (or startLine - 1 to insert before startLine)',
          },
          newLines: {
            type: 'array',
            items: { type: 'string' },
            description: String.raw`Replacement lines joined with \n (preferred to avoid multiline escaping)`,
          },
          newText: {
            type: 'string',
            description:
              'Replacement text when newLines is omitted (empty string deletes the range)',
          },
        },
        required: ['startLine', 'endLine'],
      },
    },
    edits: {
      type: 'array',
      description:
        'One or more targeted exact text replacements matched against the original file. Do not overlap edits.',
      items: {
        type: 'object',
        properties: {
          oldText: {
            type: 'string',
            description: 'Exact unique text in the original file to replace.',
          },
          newText: { type: 'string', description: 'Replacement text for this targeted edit.' },
        },
        required: ['oldText', 'newText'],
      },
    },
  },
  required: ['path'],
} as unknown as EditDefinition['parameters']

const getLocalEditOperations = (): EditOperations => {
  const fsPromises = process.getBuiltinModule('node:fs/promises')
  return {
    readFile: path => fsPromises.readFile(path),
    writeFile: (path, content) => fsPromises.writeFile(path, content, 'utf8'),
    access: path => fsPromises.access(path),
  }
}

const normalizeToLF = (text: string): string => text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')

const normalizeForFuzzyUniqueness = (text: string): string =>
  text
    .normalize('NFKC')
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ')

const detectLineEnding = (content: string): '\r\n' | '\n' => {
  const crlf = content.indexOf('\r\n')
  const lf = content.indexOf('\n')
  if (lf === -1 || crlf === -1) return '\n'
  return crlf < lf ? '\r\n' : '\n'
}

const splitBom = (text: string): { readonly bom: string; readonly body: string } =>
  text.startsWith('\uFEFF') ? { bom: '\uFEFF', body: text.slice(1) } : { bom: '', body: text }

export const stripLineNumberPrefixes = (text: string): string => {
  const lines = text.split('\n')
  const nonEmpty = lines.filter(line => line.trim() !== '')
  if (nonEmpty.length === 0) return text
  const prefixed = nonEmpty.filter(line => LINE_PREFIX.test(line)).length
  if (prefixed === 0 || prefixed * 2 < nonEmpty.length) return text
  return lines.map(line => line.replace(LINE_PREFIX, '')).join('\n')
}

const isUniqueIn = (content: string, needle: string): boolean => {
  if (needle === '') return false
  const first = content.indexOf(needle)
  return first !== -1 && !content.includes(needle, first + 1)
}

const unescapeTemplateDelimiters = (text: string): string =>
  text.replaceAll('\\`', '`').replaceAll(String.raw`\${`, `\${`)

type UniformIndentShift =
  | { readonly kind: 'add'; readonly prefix: string }
  | { readonly kind: 'remove'; readonly prefix: string }
  | { readonly kind: 'none' }

const detectUniformIndentShift = (
  oldLines: readonly string[],
  matchedLines: readonly string[]
): UniformIndentShift | undefined => {
  let detected: UniformIndentShift | undefined
  for (let index = 0; index < oldLines.length; index += 1) {
    const oldLine = oldLines[index] ?? ''
    const matchedLine = matchedLines[index] ?? ''
    if (oldLine.trim() === '' && matchedLine.trim() === '') continue
    const oldIndent = LEADING_INDENT.exec(oldLine)?.[0] ?? ''
    const matchedIndent = LEADING_INDENT.exec(matchedLine)?.[0] ?? ''
    let step: UniformIndentShift
    if (oldIndent === matchedIndent) {
      step = { kind: 'none' }
    } else if (matchedIndent.startsWith(oldIndent)) {
      step = { kind: 'add', prefix: matchedIndent.slice(oldIndent.length) }
    } else if (oldIndent.startsWith(matchedIndent)) {
      step = { kind: 'remove', prefix: oldIndent.slice(matchedIndent.length) }
    } else {
      return undefined
    }
    if (detected === undefined) {
      detected = step
    } else if (
      detected.kind !== step.kind ||
      (detected.kind !== 'none' && step.kind !== 'none' && detected.prefix !== step.prefix)
    ) {
      return undefined
    }
  }
  return detected ?? { kind: 'none' }
}

const applyIndentShift = (text: string, shift: UniformIndentShift): string => {
  if (shift.kind === 'none') return text
  return text
    .split('\n')
    .map(line => {
      if (line.trim() === '') return line
      if (shift.kind === 'add') return `${shift.prefix}${line}`
      return line.startsWith(shift.prefix) ? line.slice(shift.prefix.length) : line
    })
    .join('\n')
}

export const tryEscapeAndIndentRepair = (
  content: string,
  oldText: string,
  newText: string
): { readonly oldText: string; readonly newText: string } | undefined => {
  const normalizedOld = normalizeToLF(oldText)
  const normalizedNew = normalizeToLF(newText)

  const strippedOld = stripLineNumberPrefixes(normalizedOld)
  if (strippedOld !== normalizedOld) {
    const strippedNew = stripLineNumberPrefixes(normalizedNew)
    if (isUniqueIn(content, strippedOld)) {
      return { oldText: strippedOld, newText: strippedNew }
    }
    const strippedUnescapedOld = unescapeTemplateDelimiters(strippedOld)
    if (strippedUnescapedOld !== strippedOld && isUniqueIn(content, strippedUnescapedOld)) {
      return {
        oldText: strippedUnescapedOld,
        newText: unescapeTemplateDelimiters(strippedNew),
      }
    }
  }

  const unescapedOld = unescapeTemplateDelimiters(normalizedOld)
  if (unescapedOld !== normalizedOld && isUniqueIn(content, unescapedOld)) {
    return {
      oldText: unescapedOld,
      newText: unescapeTemplateDelimiters(normalizedNew),
    }
  }

  const oldLines = normalizedOld.split('\n')
  if (oldLines.length < 2) return undefined
  const fileLines = content.split('\n')
  const trimmedOld = oldLines.map(line => line.trim())
  const matches: number[] = []
  for (let start = 0; start <= fileLines.length - oldLines.length; start += 1) {
    let matched = true
    for (let offset = 0; offset < oldLines.length; offset += 1) {
      if (fileLines[start + offset]?.trim() !== trimmedOld[offset]) {
        matched = false
        break
      }
    }
    if (matched) matches.push(start)
  }
  if (matches.length !== 1) return undefined
  const start = matches[0]
  if (start === undefined) return undefined
  const matchedLines = fileLines.slice(start, start + oldLines.length)
  const shift = detectUniformIndentShift(oldLines, matchedLines)
  if (shift === undefined) return undefined
  return {
    oldText: matchedLines.join('\n'),
    newText: applyIndentShift(normalizedNew, shift),
  }
}

export const findBestMatchDiagnostic = (content: string, oldText: string): string => {
  const fileLines = content.split('\n')
  const needleLines = normalizeToLF(oldText)
    .split('\n')
    .filter(line => line.trim() !== '')
  const firstNeedle = needleLines[0]?.trim() ?? ''
  if (firstNeedle === '') return ''
  const tokens = firstNeedle.split(/[^A-Za-z0-9_]+/).filter(token => token.length >= 1)
  let bestIndex = -1
  let bestScore = 0
  for (let index = 0; index < fileLines.length; index += 1) {
    const trimmed = fileLines[index]?.trim() ?? ''
    if (trimmed === '') continue
    let score = 0
    if (trimmed === firstNeedle) score += 100
    else if (trimmed.includes(firstNeedle) || firstNeedle.includes(trimmed)) score += 50
    for (const token of tokens) {
      if (trimmed.includes(token)) score += token.length >= 2 ? 5 : 2
    }
    if (score > bestScore) {
      bestScore = score
      bestIndex = index
    }
  }
  if (bestIndex === -1 || bestScore < 5) return ''
  const from = Math.max(0, bestIndex - 2)
  const to = Math.min(fileLines.length, bestIndex + Math.max(needleLines.length + 2, 5))
  const snippet = fileLines
    .slice(from, to)
    .map((line, index) => `  L${from + index + 1}: ${JSON.stringify(line)}`)
    .join('\n')
  const firstRawLine = normalizeToLF(oldText).split('\n')[0] ?? ''
  return `\nClosest region in file (JSON-escaped to reveal exact escapes and whitespace):\n${snippet}\nYour first oldText line (JSON-escaped): ${JSON.stringify(firstRawLine)}`
}

interface NormalizedHunk {
  readonly startLine: number
  readonly endLine: number
  readonly replacement: readonly string[]
}

const normalizeHunks = (
  hunks: readonly EditHunk[],
  totalLines: number
): readonly NormalizedHunk[] => {
  const normalized: NormalizedHunk[] = hunks.map((hunk, index) => {
    const { startLine, endLine, newLines, newText } = hunk
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine)) {
      throw new Error(`hunks[${index}] startLine and endLine must be integers.`)
    }
    const isAppend = startLine === totalLines + 1 && endLine === totalLines
    if (startLine < 1 || (!isAppend && startLine > totalLines)) {
      throw new Error(
        `hunks[${index}] startLine ${startLine} is out of bounds (file has ${totalLines} lines).`
      )
    }
    if (endLine < startLine - 1 || endLine > totalLines) {
      throw new Error(
        `hunks[${index}] endLine ${endLine} is out of bounds for startLine ${startLine} (file has ${totalLines} lines).`
      )
    }
    if (newLines !== undefined && newText !== undefined) {
      throw new Error(`hunks[${index}] must specify either newLines or newText, not both.`)
    }
    let replacement: readonly string[]
    if (newLines !== undefined) {
      if (!Array.isArray(newLines) || !newLines.every(line => typeof line === 'string')) {
        throw new Error(`hunks[${index}].newLines must be an array of strings.`)
      }
      replacement = newLines
    } else if (newText === undefined) {
      replacement = []
    } else {
      if (typeof newText !== 'string') {
        throw new Error(`hunks[${index}].newText must be a string.`)
      }
      replacement = newText === '' ? [] : normalizeToLF(newText).split('\n')
    }
    return { startLine, endLine, replacement }
  })

  normalized.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)
  for (let index = 1; index < normalized.length; index += 1) {
    const previous = normalized[index - 1]
    const current = normalized[index]
    if (previous === undefined || current === undefined) continue
    const sameInsertPoint =
      previous.endLine < previous.startLine &&
      current.endLine < current.startLine &&
      previous.startLine === current.startLine
    if (previous.endLine >= current.startLine || sameInsertPoint) {
      throw new Error(
        `Overlapping hunks: lines ${previous.startLine}-${previous.endLine} and ${current.startLine}-${current.endLine}.`
      )
    }
  }
  return normalized
}

const deriveUniqueEditsFromHunks = (
  normalizedContent: string,
  fuzzyContent: string,
  lines: readonly string[],
  hunks: readonly NormalizedHunk[]
): readonly TextReplacementEdit[] | undefined => {
  const expanded: {
    readonly from: number
    readonly to: number
    readonly oldText: string
    readonly newText: string
  }[] = []

  for (const hunk of hunks) {
    if (hunk.endLine < hunk.startLine) return undefined
    let found:
      | {
          readonly from: number
          readonly to: number
          readonly oldText: string
          readonly newText: string
        }
      | undefined
    for (let pad = 0; pad <= MAX_HUNK_CONTEXT_LINES; pad += 1) {
      const from = Math.max(1, hunk.startLine - pad)
      const to = Math.min(lines.length, hunk.endLine + pad)
      const oldSlice = lines.slice(from - 1, to)
      const oldText = oldSlice.join('\n')
      if (
        !isUniqueIn(normalizedContent, oldText) ||
        !isUniqueIn(fuzzyContent, normalizeForFuzzyUniqueness(oldText))
      ) {
        continue
      }
      const beforeContext = lines.slice(from - 1, hunk.startLine - 1)
      const afterContext = lines.slice(hunk.endLine, to)
      const replaced = [...beforeContext, ...hunk.replacement, ...afterContext]
      if (replaced.length === 0 && (from > 1 || to < lines.length)) continue
      found = { from, to, oldText, newText: replaced.join('\n') }
      break
    }
    if (found === undefined) return undefined
    expanded.push(found)
  }

  for (let index = 1; index < expanded.length; index += 1) {
    const previous = expanded[index - 1]
    const current = expanded[index]
    if (previous !== undefined && current !== undefined && previous.to >= current.from) {
      return undefined
    }
  }
  return expanded.map(({ oldText, newText }) => ({ oldText, newText }))
}

const renderUnifiedHunkPatch = (
  path: string,
  lines: readonly string[],
  hunks: readonly NormalizedHunk[]
): { readonly diff: string; readonly patch: string } => {
  let lineDelta = 0
  const displayParts: string[] = []
  const patchParts: string[] = [`--- a/${path}`, `+++ b/${path}`]
  for (const hunk of hunks) {
    const oldCount = Math.max(0, hunk.endLine - hunk.startLine + 1)
    const newCount = hunk.replacement.length
    const newStart = hunk.startLine + lineDelta
    const removed = oldCount > 0 ? lines.slice(hunk.startLine - 1, hunk.endLine) : []
    displayParts.push(
      [
        ...removed.map((line, index) => `-${hunk.startLine + index} ${line}`),
        ...hunk.replacement.map((line, index) => `+${newStart + index} ${line}`),
      ].join('\n')
    )
    patchParts.push(`@@ -${hunk.startLine},${oldCount} +${newStart},${newCount} @@`)
    for (const line of removed) patchParts.push(`-${line}`)
    for (const line of hunk.replacement) patchParts.push(`+${line}`)
    lineDelta += newCount - oldCount
  }
  return { diff: displayParts.join('\n...\n'), patch: patchParts.join('\n') }
}

const prepareDevEditArguments = (
  basePrepare: EditDefinition['prepareArguments'],
  input: unknown
): unknown => {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return basePrepare === undefined ? input : basePrepare(input)
  }
  const record = { ...(input as Record<string, unknown>) }
  if (typeof record.hunks === 'string') {
    try {
      const parsed: unknown = JSON.parse(record.hunks)
      if (Array.isArray(parsed)) record.hunks = parsed
    } catch {}
  }
  return basePrepare === undefined ? record : basePrepare(record)
}

export const createDevEditToolDefinition = (
  api: Pick<PiApi, 'createEditToolDefinition'>,
  cwd: string,
  options?: EditToolOptions
): EditDefinition => {
  const rawOps = options?.operations ?? getLocalEditOperations()
  const ops: EditOperations = {
    ...rawOps,
    readFile: async targetPath => {
      const buffer = await rawOps.readFile(targetPath)
      if (buffer.byteLength > EDIT_MAX_BYTES) {
        throw new EditSizeLimitError(buffer.byteLength)
      }
      return buffer
    },
  }
  const base = api.createEditToolDefinition(cwd, { ...options, operations: ops })

  const execute: EditExecute = async (toolCallId, rawParams, signal, onUpdate, ctx) => {
    const params = rawParams as unknown as DevEditInput
    const hasHunks = Array.isArray(params.hunks) && params.hunks.length > 0
    const hasEdits = Array.isArray(params.edits) && params.edits.length > 0
    if (hasHunks && hasEdits) {
      throw new Error('Edit tool input cannot combine hunks and edits in the same call.')
    }

    const absolutePath = normalizeToolPath(params.path, ctx?.cwd || cwd)
    if (options?.operations === undefined) {
      await assertLocalFileWithinEditLimit(absolutePath, params.path)
    }

    try {
      if (hasHunks && params.hunks !== undefined) {
        if (signal?.aborted) throw new Error('Operation aborted')
        await ops.access(absolutePath)
        if (signal?.aborted) throw new Error('Operation aborted')
        const rawContent = (await ops.readFile(absolutePath)).toString('utf8')
        if (signal?.aborted) throw new Error('Operation aborted')
        const { body } = splitBom(rawContent)
        const normalized = normalizeToLF(body)
        const fuzzy = normalizeForFuzzyUniqueness(normalized)
        const lines = normalized.split('\n')
        const hunks = normalizeHunks(params.hunks, lines.length)

        const derivedEdits = deriveUniqueEditsFromHunks(normalized, fuzzy, lines, hunks)
        if (derivedEdits !== undefined) {
          return await base.execute(
            toolCallId,
            { path: params.path, edits: [...derivedEdits] },
            signal,
            onUpdate,
            ctx
          )
        }

        return await withLocalMutationQueue(absolutePath, async () => {
          if (signal?.aborted) throw new Error('Operation aborted')
          await ops.access(absolutePath)
          if (signal?.aborted) throw new Error('Operation aborted')
          const currentRaw = (await ops.readFile(absolutePath)).toString('utf8')
          if (signal?.aborted) throw new Error('Operation aborted')
          const currentSplit = splitBom(currentRaw)
          const lineEnding = detectLineEnding(currentSplit.body)
          const currentNormalized = normalizeToLF(currentSplit.body)
          const currentLines = currentNormalized.split('\n')
          const currentHunks = normalizeHunks(params.hunks ?? [], currentLines.length)
          const nextLines = [...currentLines]
          for (let index = currentHunks.length - 1; index >= 0; index -= 1) {
            const hunk = currentHunks[index]
            if (hunk === undefined) continue
            const deleteCount = Math.max(0, hunk.endLine - hunk.startLine + 1)
            nextLines.splice(hunk.startLine - 1, deleteCount, ...hunk.replacement)
          }
          const nextNormalized = nextLines.join('\n')
          if (nextNormalized === currentNormalized) {
            throw new Error(
              `No changes made to ${params.path}. The hunks produced identical content.`
            )
          }
          const finalBody =
            lineEnding === '\n' ? nextNormalized : nextNormalized.replaceAll('\n', lineEnding)
          await ops.writeFile(absolutePath, `${currentSplit.bom}${finalBody}`)
          const { diff, patch } = renderUnifiedHunkPatch(params.path, currentLines, currentHunks)
          const firstChangedLine = currentHunks[0]?.startLine
          return {
            content: [
              {
                type: 'text',
                text: `Successfully applied ${currentHunks.length} hunk(s) to ${params.path} (${currentLines.length} -> ${nextLines.length} lines).`,
              },
            ],
            details: {
              diff,
              patch,
              ...(firstChangedLine === undefined ? {} : { firstChangedLine }),
            },
          } as EditResult
        })
      }

      if (!hasEdits || params.edits === undefined) {
        return await base.execute(toolCallId, rawParams, signal, onUpdate, ctx)
      }

      const rawEdits = params.edits as readonly TextReplacementEdit[]

      try {
        return await base.execute(
          toolCallId,
          { path: params.path, edits: [...rawEdits] },
          signal,
          onUpdate,
          ctx
        )
      } catch (error) {
        if (error instanceof EditSizeLimitError) throw error
        const message = error instanceof Error ? error.message : String(error)
        if (!/Could not find/.test(message)) throw error
        let fileText: string
        try {
          fileText = normalizeToLF(
            splitBom((await ops.readFile(absolutePath)).toString('utf8')).body
          )
        } catch {
          throw error
        }
        let repairedAny = false
        const repairedEdits = rawEdits.map(edit => {
          if (fileText.includes(normalizeToLF(edit.oldText))) return edit
          const repaired = tryEscapeAndIndentRepair(fileText, edit.oldText, edit.newText)
          if (repaired === undefined) return edit
          repairedAny = true
          return repaired
        })
        if (repairedAny) {
          try {
            return await base.execute(
              toolCallId,
              { path: params.path, edits: repairedEdits },
              signal,
              onUpdate,
              ctx
            )
          } catch {}
        }
        const failing = rawEdits.find(edit => !fileText.includes(normalizeToLF(edit.oldText)))
        const diagnostic =
          failing === undefined ? '' : findBestMatchDiagnostic(fileText, failing.oldText)
        throw diagnostic === '' ? error : new Error(`${message}${diagnostic}`)
      }
    } catch (error) {
      if (error instanceof EditSizeLimitError) {
        throw editExceedsError(params.path, error.size)
      }
      throw error
    }
  }

  return {
    ...base,
    description: `Edit a single file (up to ${EDIT_LIMIT_LABEL}) using line-range \`hunks\` (\`startLine\`, \`endLine\`, \`newLines\`; preferred with numbered \`read\` output) or exact-text \`edits\` (\`oldText\`, \`newText\`). Prefer \`hunks\` with \`newLines\` to avoid multiline escaping errors.`,
    parameters: editParameters,
    prepareArguments: input =>
      prepareDevEditArguments(base.prepareArguments, input) as Parameters<EditExecute>[1],
    execute,
  }
}
