import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { errorText } from '../src/core/error-text.ts'
import { INSTALLATION_ROOT } from '../src/core/installation-root.ts'
import { lavagnaPaneCompileFlags, lavagnaPaneFrameworks } from '../src/core/native.ts'
import { isEntrypoint } from './entrypoint.ts'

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

const formatClangFailure = (outcome: ClangOutcome): string => {
  if (outcome.stderr.length > 0) return outcome.stderr
  if (outcome.error !== undefined) return errorText(outcome.error)
  if (outcome.signal !== null) return `clang terminated by ${outcome.signal}`
  return `clang exited with status ${String(outcome.status)}`
}

class SignalCancelledError extends Error {
  readonly signal: NodeJS.Signals
  constructor(signal: NodeJS.Signals) {
    super(`Lavagna pane build interrupted by ${signal}`)
    this.signal = signal
  }
}

export const buildLavagnaPane = async (root: string = INSTALLATION_ROOT): Promise<string> => {
  const sourcePath = join(root, 'src', 'native', 'lavagna-pane', 'main.m')
  const nativeDir = join(root, '.dev', 'native')
  const outputPath = join(nativeDir, 'dev-lavagna-pane')
  mkdirSync(nativeDir, { recursive: true, mode: 0o700 })

  const staging = join(nativeDir, `.build-pane-${randomUUID()}`)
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
    const tempOutput = join(staging, 'dev-lavagna-pane')
    const frameworkArgs = lavagnaPaneFrameworks.flatMap(name => ['-framework', name])
    const outcome = await runClang(
      [...lavagnaPaneCompileFlags, ...frameworkArgs, sourcePath, '-o', tempOutput],
      active
    )
    if (receivedSignal !== undefined) throw new SignalCancelledError(receivedSignal)
    if (outcome.error !== undefined || outcome.status !== 0) {
      throw new Error(
        `Cannot build the lavagna pane binary with the system clang; install the Xcode Command Line Tools with xcode-select --install: ${formatClangFailure(outcome)}`
      )
    }
    chmodSync(tempOutput, 0o700)
    renameSync(tempOutput, outputPath)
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
    const built = await buildLavagnaPane()
    process.stdout.write(`lavagna pane ready at ${built}\n`)
  } catch (error) {
    if (error instanceof SignalCancelledError) {
      process.exitCode = error.signal === 'SIGINT' ? 130 : 143
    } else {
      throw error
    }
  }
}
