import { type ChildProcess, spawn } from 'node:child_process'
import { readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { linkPiDeclarationsSync } from './resolve-pi.ts'

export const OXLINT_FLAGS = ['--disable-nested-config', '--max-warnings=0'] as const

const checkout = fileURLToPath(new URL('..', import.meta.url))
const bin = (name: string): string => join(checkout, 'node_modules', '.bin', name)

interface LintJob {
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
}

const runJob = (
  job: LintJob,
  active: Set<ChildProcess>
): Promise<{
  readonly label: string
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly output: string
}> =>
  new Promise(resolve => {
    const chunks: Buffer[] = []
    let settled = false
    const finish = (result: {
      readonly label: string
      readonly code: number | null
      readonly signal: NodeJS.Signals | null
      readonly output: string
    }) => {
      if (settled) return
      settled = true
      active.delete(child)
      resolve(result)
    }
    const child = spawn(job.command, job.args, {
      cwd: checkout,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    active.add(child)
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.once('error', error => {
      finish({
        label: job.label,
        code: 1,
        signal: null,
        output: `${job.label} failed to spawn: ${error.message}\n`,
      })
    })
    child.once('close', (code, signal) => {
      finish({
        label: job.label,
        code,
        signal,
        output: Buffer.concat(chunks).toString('utf8'),
      })
    })
  })

const shellScripts = (): string[] =>
  readdirSync(join(checkout, 'scripts'))
    .filter(name => !name.startsWith('.') && name.endsWith('.sh'))
    .toSorted()
    .map(name => join('scripts', name))

export const lintJobs = (): readonly LintJob[] => {
  const scripts = shellScripts()
  return [
    ...(scripts.length > 0
      ? [{ label: 'shellcheck', command: 'shellcheck', args: ['-s', 'sh', ...scripts] }]
      : []),
    { label: 'lint:native', command: process.execPath, args: ['scripts/lint-native.ts'] },
    { label: 'tsc', command: bin('tsc'), args: ['--noEmit'] },
    {
      label: 'effect-tsgo',
      command: bin('effect-tsgo'),
      args: ['diagnostics', '--project', 'tsconfig.json', '--strict', '--format', 'text'],
    },
    {
      label: 'oxlint:types',
      command: bin('oxlint'),
      args: ['-c', '.oxlintrc-type-aware.json', ...OXLINT_FLAGS, '.'],
    },
    {
      label: 'oxlint',
      command: bin('oxlint'),
      args: [...OXLINT_FLAGS, '.'],
    },
  ]
}

const runAll = async (): Promise<void> => {
  if (!process.argv.includes('--skip-types-pi')) linkPiDeclarationsSync()
  const jobs = lintJobs()
  const active = new Set<ChildProcess>()
  let receivedSignal: NodeJS.Signals | undefined
  const terminate = (signal: NodeJS.Signals) => {
    receivedSignal = signal
    for (const child of active) child.kill(signal)
  }
  const onSigint = () => terminate('SIGINT')
  const onSigterm = () => terminate('SIGTERM')
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)
  const results = await Promise.all(jobs.map(job => runJob(job, active))).finally(() => {
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
  })
  let failed = false
  for (const result of results) {
    if (result.output.length > 0) process.stdout.write(result.output)
    if (result.code !== 0) {
      failed = true
      process.stderr.write(
        `${result.label} failed (${result.signal ?? `exit ${String(result.code)}`})\n`
      )
    }
  }
  if (receivedSignal !== undefined) process.exitCode = receivedSignal === 'SIGINT' ? 130 : 143
  else if (failed) process.exitCode = 1
}

const isEntrypoint = (): boolean => {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntrypoint()) {
  await runAll()
}
