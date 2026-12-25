import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { errorText, hasErrorCode } from '../../core/error-text.ts'

export const HUSH_PREFERENCE_FILE_NAME = 'dev-hush'

export const hushPreferencePath = (agentDir: string): string =>
  join(agentDir, HUSH_PREFERENCE_FILE_NAME)

export const loadHushPreference = (agentDir: string): boolean => {
  try {
    return readFileSync(hushPreferencePath(agentDir), 'utf8').trim() === 'on'
  } catch (cause) {
    if (
      hasErrorCode(cause, 'ENOENT') ||
      hasErrorCode(cause, 'EACCES') ||
      hasErrorCode(cause, 'EISDIR')
    )
      return false
    return false
  }
}

export const persistHushPreference = (agentDir: string, active: boolean): void => {
  const path = hushPreferencePath(agentDir)
  try {
    mkdirSync(dirname(path), { recursive: true })
    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporaryPath, active ? 'on\n' : 'off\n', {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      })
      renameSync(temporaryPath, path)
    } finally {
      rmSync(temporaryPath, { force: true })
    }
  } catch (cause) {
    throw new Error(`Could not persist hush preference to ${path}: ${errorText(cause)}`, { cause })
  }
}
