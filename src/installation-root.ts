import { realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DIST_HASH = /^[0-9a-f]{16}$/
const currentDir = dirname(fileURLToPath(import.meta.url))
const parentDir = dirname(currentDir)
const grandParentDir = dirname(parentDir)

export const runningFromDist =
  DIST_HASH.test(basename(currentDir)) &&
  basename(parentDir) === 'dist' &&
  basename(grandParentDir) === '.dev'

export const INSTALLATION_ROOT = runningFromDist ? dirname(grandParentDir) : parentDir

export const runtimeEntryUrl = (name: string): URL =>
  pathToFileURL(
    runningFromDist ? join(currentDir, `${name}.mjs`) : join(INSTALLATION_ROOT, 'src', `${name}.ts`)
  )

export const isMainEntry = (name: string): boolean => {
  const [, argument] = process.argv
  if (argument === undefined) return false
  const expected = fileURLToPath(runtimeEntryUrl(name))
  if (argument === expected) return true
  try {
    return realpathSync.native(expected) === realpathSync.native(argument)
  } catch {
    return false
  }
}
