import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import * as Effect from 'effect/Effect'
import { errorText } from '../src/core/error-text.ts'
import { loadPiPackageManager } from '../src/core/pi-internals.ts'
import { resolvePiPackage } from '../src/core/pi-runtime.ts'
import { globalPiAgentDir } from '../src/launcher/preferences.ts'
import { isEntrypoint } from './entrypoint.ts'

export const resolvePiAgentDir = (): string => {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim()
  if (configured === undefined || configured.length === 0) return globalPiAgentDir()
  if (configured === '~') return homedir()
  if (configured.startsWith('~/')) return join(homedir(), configured.slice(2))
  return resolve(configured)
}

const openPackageManager = async (cwd: string = process.cwd()) => {
  const pi = await Effect.runPromise(resolvePiPackage)
  const { DefaultPackageManager, SettingsManager } = await loadPiPackageManager(pi.root)
  const agentDir = resolvePiAgentDir()
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false })
  const manager = new DefaultPackageManager({
    cwd,
    agentDir,
    settingsManager,
    commandOutput: 'inherit',
  })
  return { manager, settingsManager }
}

const flushSettings = async (settingsManager: {
  flush?: () => Promise<void>
  drainErrors?: () => readonly { readonly scope: string; readonly error: Error }[]
}): Promise<void> => {
  if (typeof settingsManager.flush === 'function') await settingsManager.flush()
  const errors =
    typeof settingsManager.drainErrors === 'function' ? settingsManager.drainErrors() : []
  if (errors.length > 0) {
    const detail = errors.map(entry => `${entry.scope}: ${errorText(entry.error)}`).join('; ')
    throw new Error(`Failed to persist Pi settings: ${detail}`)
  }
}

export const installPiPackage = async (source: string, cwd?: string): Promise<void> => {
  const { manager, settingsManager } = await openPackageManager(cwd)
  await flushSettings(settingsManager)
  await manager.installAndPersist(source)
  await flushSettings(settingsManager)
}

export const removePiPackage = async (source: string, cwd?: string): Promise<boolean> => {
  const { manager, settingsManager } = await openPackageManager(cwd)
  await flushSettings(settingsManager)
  const removed = await manager.removeAndPersist(source)
  await flushSettings(settingsManager)
  return removed
}

export const updatePiPackages = async (cwd?: string): Promise<void> => {
  const { manager } = await openPackageManager(cwd)
  await manager.update()
}

if (isEntrypoint(import.meta.url)) {
  const [action, target] = process.argv.slice(2)
  try {
    if (action === 'install' && target !== undefined && target.length > 0) {
      await installPiPackage(target)
    } else if (action === 'remove' && target !== undefined && target.length > 0) {
      await removePiPackage(target)
    } else if (action === 'update' && target === undefined) {
      await updatePiPackages()
    } else {
      process.stderr.write(
        'Usage: node scripts/pi-packages.ts <install SOURCE|remove SOURCE|update>\n'
      )
      process.exitCode = 2
    }
  } catch (cause) {
    process.stderr.write(`${errorText(cause)}\n`)
    process.exitCode = 1
  }
}
