import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, join } from 'node:path'
import { errorText } from '../src/core/error-text.ts'
import { INSTALLATION_ROOT } from '../src/core/installation-root.ts'
import {
  nativeBuildFlags,
  nativeSourceFileNames,
  nodeIncludeDirectory,
} from '../src/core/native.ts'
import { isEntrypoint } from './entrypoint.ts'

const LEGACY_HASHED_ADDON = /^dev-native-[0-9a-f]{16}\.node$/

interface ClangOutcome {
  readonly status: number | null
  readonly signal: NodeJS.Signals | null
  readonly stderr: string
  readonly error: Error | undefined
}

const runClang = (args: readonly string[], active: Set<ChildProcess>): Promise<ClangOutcome> =>
  new Promise(resolve => {
    const chunks: Buffer[] = []
    let settled = false
    const finish = (outcome: ClangOutcome) => {
      if (settled) return
      settled = true
      active.delete(child)
      resolve(outcome)
    }
    let child: ChildProcess
    try {
      child = spawn('clang', args, { stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (error) {
      settled = true
      resolve({
        status: null,
        signal: null,
        stderr: '',
        error: error instanceof Error ? error : new Error(errorText(error)),
      })
      return
    }
    active.add(child)
    child.stderr?.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.once('error', error => finish({ status: null, signal: null, stderr: '', error }))
    child.once('close', (status, signal) =>
      finish({
        status,
        signal,
        stderr: Buffer.concat(chunks).toString('utf8').trim(),
        error: undefined,
      })
    )
  })

const runBounded = async <T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> => {
  let next = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      await worker(items[index]!, index)
    }
  })
  await Promise.all(runners)
}

const formatClangFailure = (outcome: ClangOutcome): string => {
  if (outcome.stderr.length > 0) return outcome.stderr
  if (outcome.error !== undefined) return errorText(outcome.error)
  if (outcome.signal !== null) return `clang terminated by ${outcome.signal}`
  return `clang exited with status ${String(outcome.status)}`
}

const pruneLegacyAddons = (addonDir: string): void => {
  let entries: string[]
  try {
    entries = readdirSync(addonDir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!LEGACY_HASHED_ADDON.test(entry)) continue
    try {
      rmSync(join(addonDir, entry), { force: true })
    } catch {}
  }
}

class SignalCancelledError extends Error {
  readonly signal: NodeJS.Signals
  constructor(signal: NodeJS.Signals) {
    super(`Native addon build interrupted by ${signal}`)
    this.signal = signal
  }
}

export const buildNativeAddon = async (root: string = INSTALLATION_ROOT): Promise<string> => {
  const include = nodeIncludeDirectory()
  if (!existsSync(join(include, 'node_api.h')))
    throw new Error(
      `Cannot build the dev native addon: Node headers are missing at ${join(include, 'node_api.h')}. Use a Node.js installation that ships its include directory.`
    )

  const sourceDir = join(root, 'src', 'native')
  const addonDir = join(root, '.dev', 'native')
  const outputPath = join(addonDir, 'dev-native.node')
  mkdirSync(addonDir, { recursive: true, mode: 0o700 })

  const staging = join(addonDir, `.build-${randomUUID()}`)
  mkdirSync(staging, { recursive: true, mode: 0o700 })

  const active = new Set<ChildProcess>()
  let receivedSignal: NodeJS.Signals | undefined
  const terminate = (signal: NodeJS.Signals) => {
    receivedSignal ??= signal
    for (const child of active) child.kill(signal)
  }
  const onSigint = () => terminate('SIGINT')
  const onSigterm = () => terminate('SIGTERM')
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)

  try {
    const objects: string[] = Array.from({ length: nativeSourceFileNames.length })
    const concurrency = Math.max(1, availableParallelism())
    let firstFailure: string | undefined

    await runBounded(nativeSourceFileNames, concurrency, async (fileName, index) => {
      if (firstFailure !== undefined || receivedSignal !== undefined) return
      const sourcePath = join(sourceDir, fileName)
      const objectPath = join(staging, `${basename(fileName, '.c')}.o`)
      objects[index] = objectPath
      const outcome = await runClang(
        [...nativeBuildFlags, `-I${sourceDir}`, `-I${include}`, '-c', sourcePath, '-o', objectPath],
        active
      )
      if (receivedSignal !== undefined) return
      if (outcome.error !== undefined || outcome.status !== 0) {
        firstFailure ??= formatClangFailure(outcome)
      }
    })

    if (receivedSignal !== undefined) throw new SignalCancelledError(receivedSignal)

    if (firstFailure !== undefined) {
      throw new Error(
        `Cannot build the dev native addon with the system clang; install the Xcode Command Line Tools with xcode-select --install: ${firstFailure}`
      )
    }

    const tempOutput = join(staging, 'dev-native.node')
    const link = await runClang(
      ['-flto=thin', '-bundle', '-undefined', 'dynamic_lookup', ...objects, '-o', tempOutput],
      active
    )
    if (receivedSignal !== undefined) throw new SignalCancelledError(receivedSignal)
    if (link.error !== undefined || link.status !== 0) {
      throw new Error(
        `Cannot build the dev native addon with the system clang; install the Xcode Command Line Tools with xcode-select --install: ${formatClangFailure(link)}`
      )
    }

    chmodSync(tempOutput, 0o700)
    renameSync(tempOutput, outputPath)
    pruneLegacyAddons(addonDir)
    return outputPath
  } finally {
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    try {
      rmSync(staging, { recursive: true, force: true })
    } catch {}
  }
}

if (isEntrypoint(import.meta.url)) {
  try {
    const built = await buildNativeAddon()
    process.stdout.write(`native addon ready at ${built}\n`)
  } catch (error) {
    if (error instanceof SignalCancelledError) {
      process.exitCode = error.signal === 'SIGINT' ? 130 : 143
    } else {
      throw error
    }
  }
}
