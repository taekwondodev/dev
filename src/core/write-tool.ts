import type { WriteToolOptions } from '@earendil-works/pi-coding-agent'
import type { PiApi } from './pi-runtime.ts'
import {
  countBufferLines,
  countTextLines,
  EDIT_MAX_BYTES,
  formatByteLimit,
  normalizeToolPath,
  WRITE_MAX_BYTES,
} from './tool-limits.ts'

type WriteDefinition = ReturnType<PiApi['createWriteToolDefinition']>
type WriteExecute = WriteDefinition['execute']

const WRITE_LIMIT_LABEL = formatByteLimit(WRITE_MAX_BYTES)

const readExistingLineCount = async (absolutePath: string): Promise<number | undefined> => {
  const fs = process.getBuiltinModule('node:fs')
  const fsPromises = process.getBuiltinModule('node:fs/promises')
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  let handle: Awaited<ReturnType<typeof fsPromises.open>> | undefined
  try {
    handle = await fsPromises.open(absolutePath, flags)
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size > EDIT_MAX_BYTES) return undefined
    const buffer = await handle.readFile()
    return countBufferLines(buffer)
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

export const createDevWriteToolDefinition = (
  api: Pick<PiApi, 'createWriteToolDefinition'>,
  cwd: string,
  options?: WriteToolOptions
): WriteDefinition => {
  const base = api.createWriteToolDefinition(cwd, options)

  const execute: WriteExecute = async (toolCallId, params, signal, onUpdate, ctx) => {
    const contentBytes = Buffer.byteLength(params.content, 'utf8')
    if (contentBytes > WRITE_MAX_BYTES) {
      throw new Error(
        `write did not run: content for ${params.path} is ${formatByteLimit(contentBytes)}, which exceeds write's ${WRITE_LIMIT_LABEL} limit. Use edit for targeted changes, or bash for larger files.`
      )
    }

    const absolutePath = normalizeToolPath(params.path, ctx?.cwd || cwd)
    const previousLines = await readExistingLineCount(absolutePath)
    const result = await base.execute(toolCallId, params, signal, onUpdate, ctx)
    const nextLines = countTextLines(params.content)
    const sizeLabel = formatByteLimit(contentBytes)
    const summary =
      previousLines === undefined
        ? `Wrote ${params.path} (${nextLines} lines, ${sizeLabel}).`
        : `Wrote ${params.path} (${previousLines} -> ${nextLines} lines, ${sizeLabel}).`
    return {
      ...result,
      content: [{ type: 'text', text: summary }],
    }
  }

  return {
    ...base,
    description: `Write content to a file (up to ${WRITE_LIMIT_LABEL}). Creates the file if it does not exist, overwrites if it does, and creates parent directories automatically. Reports line and byte counts.`,
    execute,
  }
}
