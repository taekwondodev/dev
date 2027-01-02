import { homedir } from 'node:os'
import { resolve } from 'node:path'

export const READ_DEFAULT_MAX_LINES = 1_500
export const READ_DEFAULT_MAX_BYTES = 56 * 1024
export const READ_RAW_MAX_BYTES = 1024 * 1024
export const CODEMODE_OUTPUT_TOKENS = 16_000
export const WRITE_MAX_BYTES = 2 * 1024 * 1024
export const EDIT_MAX_BYTES = 4 * 1024 * 1024
export const AGENT_INLINE_RESULT_LIMIT = 16_384
export const AGENT_PREVIEW_RESULT_LIMIT = 8_192

export const formatByteLimit = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024
    return Number.isInteger(kb) ? `${kb} KB` : `${kb.toFixed(1)} KB`
  }
  const mb = bytes / (1024 * 1024)
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`
}

export const normalizeToolPath = (rawPath: string, cwd: string): string => {
  const withoutAt = rawPath.startsWith('@') ? rawPath.slice(1) : rawPath
  if (withoutAt === '~') return homedir()
  if (withoutAt.startsWith('~/')) return resolve(homedir(), withoutAt.slice(2))
  return resolve(cwd, withoutAt)
}

export const countTextLines = (text: string): number => {
  if (text.length === 0) return 0
  const lines = text.split('\n').length
  return text.endsWith('\n') ? lines - 1 : lines
}

export const countBufferLines = (buffer: Uint8Array): number => {
  if (buffer.byteLength === 0) return 0
  let newlines = 0
  for (let index = 0; index < buffer.byteLength; index += 1) {
    if (buffer[index] === 0x0a) newlines += 1
  }
  return buffer[buffer.byteLength - 1] === 0x0a ? newlines : newlines + 1
}
