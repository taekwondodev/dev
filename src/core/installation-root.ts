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

export const INSTALLATION_ROOT = runningFromDist ? dirname(grandParentDir) : grandParentDir

export const RUNTIME_ENTRIES = {
  'launcher-runtime': 'launcher/runtime.ts',
  'workspace-worker': 'workspace/worker.ts',
  'cleanup-runtime': 'launcher/cleanup-runtime.ts',
  'web-browser-owner': 'web/browser-owner.ts',
  'web-extract-worker': 'web/extract-worker.ts',
  'web-profile-worker': 'web/profile-worker.ts',
} as const

export type RuntimeEntryName = keyof typeof RUNTIME_ENTRIES

export const runtimeEntryUrl = (name: RuntimeEntryName): URL =>
  pathToFileURL(
    runningFromDist
      ? join(currentDir, `${name}.mjs`)
      : join(INSTALLATION_ROOT, 'src', RUNTIME_ENTRIES[name])
  )

export const isMainEntry = (name: RuntimeEntryName): boolean => {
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
