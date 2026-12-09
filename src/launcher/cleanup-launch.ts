import { spawn } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withCompileCache } from '../core/compile-cache.ts'
import { runtimeEntryUrl } from '../core/installation-root.ts'
import { withNativeAddon } from '../core/native.ts'
import type { CoordinationOptions } from '../core/runtime-coordination.ts'

const entry = fileURLToPath(runtimeEntryUrl('cleanup-runtime'))
export const CLEANUP_STAMP_FILE = '.cleanup-last-run'
export const STARTUP_CLEANUP_DEBOUNCE_MS = 24 * 60 * 60 * 1000
const FUTURE_CLOCK_SKEW_MS = 60 * 1000

const startupCleanupRecent = (dataHome: string): boolean => {
  try {
    const info = lstatSync(join(dataHome, CLEANUP_STAMP_FILE))
    if (!info.isFile() || info.isSymbolicLink()) return false
    const age = Date.now() - info.mtimeMs
    return age >= -FUTURE_CLOCK_SKEW_MS && age < STARTUP_CLEANUP_DEBOUNCE_MS
  } catch {
    return false
  }
}

export const requestCleanup = (
  dataHome: string,
  trigger: 'startup' | 'graceful-exit',
  coordination?: CoordinationOptions
): void => {
  if (trigger === 'startup' && startupCleanupRecent(dataHome)) return
  try {
    const child = spawn(
      process.execPath,
      [entry, JSON.stringify({ dataHome, trigger, coordination })],
      {
        detached: true,
        stdio: 'ignore',
        cwd: '/',
        env: withNativeAddon(withCompileCache(process.env)),
      }
    )
    child.on('error', () => {})
    child.unref()
  } catch {}
}
