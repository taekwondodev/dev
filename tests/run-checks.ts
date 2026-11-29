import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import type { CheckOutcome } from '../scripts/upgrade-checks.ts'
import { linkPiDeclarationsSync } from '../scripts/resolve-pi.ts'

interface Job {
  readonly suite: string
  readonly label: string
  readonly argv: readonly [string, ...string[]]
  readonly command?: string
}

interface Outcome extends Job {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly output: string
  readonly ms: number
}

const checkout = fileURLToPath(new URL('..', import.meta.url))
const probeRunner = 'tests/workspace/run-workspace-pty-probes.py'

const files =
  (...paths: string[]) =>
  () =>
    paths.map(path => ({ label: path, argv: [process.execPath, path] as const }))
const suites: Record<string, () => readonly Omit<Job, 'suite'>[]> = {
  lint: () => [
    {
      label: 'npm run lint',
      command: 'npm run lint',
      argv: [process.execPath, 'scripts/lint.ts', '--skip-types-pi'] as const,
    },
  ],
  'format:check': () => [
    {
      label: 'npm run format:check',
      command: 'npm run format:check',
      argv: [join(checkout, 'node_modules', '.bin', 'oxfmt'), '--check', '.'] as const,
    },
  ],
  smoke: files(
    'tests/code-policy-check.ts',
    'tests/install-check.ts',
    'tests/launcher-cache-check.ts',
    'tests/model-text-check.ts',
    'tests/smoke.ts',
    'tests/upgrade-check.ts',
    'tests/upgrade-checks-check.ts'
  ),
  'cleanup:check': files(
    'tests/preference-cleanup-check.ts',
    'tests/conversation-cleanup-check.ts',
    'tests/cleanup-process-check.ts',
    'tests/usage-sessions-check.ts'
  ),
  'profile:check': files('tests/usage-profile-check.ts'),
  'workspace:check': files(
    'tests/workspace/workspace-completion-check.ts',
    'tests/workspace/workspace-git-check.ts',
    'tests/workspace/quit-display-check.ts',
    'tests/workspace/quit-scene-check.ts',
    'tests/workspace/workspace-authority-check.ts',
    'tests/workspace/workspace-release-check.ts',
    'tests/workspace/workspace-sweep-check.ts',
    'tests/workspace/workspace-model-text-check.ts',
    'tests/workspace/workspace-sweep-recovery-check.ts',
    'tests/workspace/workspace-process-check.ts',
    'tests/workspace/workspace-host-contract-check.ts',
    'tests/workspace/workspace-host-session-check.ts',
    'tests/workspace/workspace-launcher-check.ts',
    'tests/workspace/repository-picker-check.ts'
  ),
  'workspace:tui': () =>
    execFileSync('python3', [probeRunner, '--list'], { cwd: checkout, encoding: 'utf8' })
      .split('\n')
      .filter(name => name !== '')
      .map(name => ({ label: `pty probe ${name}`, argv: ['python3', probeRunner, name] as const })),
  'work:check': files(
    'tests/compaction-check.ts',
    'tests/native-check.ts',
    'tests/process-family-check.ts',
    'tests/work/work-dispatch-check.ts',
    'tests/work/work-view-check.ts',
    'tests/work/program-status-check.ts',
    'tests/work/work-quiet-check.ts',
    'tests/work/work-model-text-check.ts',
    'tests/work/work-child-activity-check.ts',
    'tests/work/git-inspect-check.ts',
    'tests/work/codemode-output-limit-check.ts',
    'tests/work/work-store-check.ts',
    'tests/work/work-skill-check.ts',
    'tests/work/work-nested-check.ts',
    'tests/work/work-cancel-check.ts',
    'tests/work/work-compaction-check.ts',
    'tests/work/work-extension-check.ts'
  ),
  'web:check': files(
    'tests/web/web-read-check.ts',
    'tests/web/web-owner-rendering-check.ts',
    'tests/web/web-owner-recovery-check.ts',
    'tests/web/web-host-check.ts'
  ),
  'orb:check': files(
    'tests/orb/orb-check.ts',
    'tests/orb/orb-spare-check.ts',
    'tests/orb/orb-quit-check.ts',
    'tests/orb/orb-start-check.ts',
    'tests/orb/orb-reader-check.ts',
    'tests/orb/orb-pager-check.ts',
    'tests/orb/orb-reachability-check.ts'
  ),
  'workspace:github': files('tests/workspace/workspace-github-reader-check.ts'),
}

const externalServiceSuites = new Set(['workspace:github'])
const recurringSuites = Object.keys(suites).filter(suite => !externalServiceSuites.has(suite))

const cacheDirectory = `${checkout}node_modules/.cache/dev-checks`
const durationsPath = `${cacheDirectory}/durations.json`
const readDurations = (): Record<string, number> => {
  try {
    return JSON.parse(readFileSync(durationsPath, 'utf8')) as Record<string, number>
  } catch {
    return {}
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const ramDiskPrefix = 'dev-checks-'
const ramDiskName = new RegExp(`^${ramDiskPrefix}(\\d+)$`)
const ramDiskSectors = 4 * 1024 * 1024
const diskutil = (...args: string[]): string =>
  execFileSync('diskutil', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const ejectRamDisk = (mountPoint: string): void => {
  try {
    diskutil('eject', 'force', mountPoint)
  } catch (cause) {
    process.stderr.write(`Cannot eject the check RAM disk ${mountPoint}: ${String(cause)}\n`)
  }
}
const mountRamDisk = (onDevice: (device: string | undefined) => void): string | undefined => {
  if (process.platform !== 'darwin') return undefined
  const name = `${ramDiskPrefix}${process.pid}`
  try {
    for (const volume of readdirSync('/Volumes')) {
      const owner = ramDiskName.exec(volume)?.[1]
      if (owner !== undefined && !alive(Number(owner))) ejectRamDisk(join('/Volumes', volume))
    }
    const device = diskutil('image', 'attach', '--noMount', `ram://${ramDiskSectors}`)
      .trim()
      .split(/\s+/)[0]!
    onDevice(device)
    try {
      diskutil('erasevolume', 'APFS', name, device)
    } catch (cause) {
      diskutil('eject', device)
      onDevice(undefined)
      throw cause
    }
    onDevice(undefined)
    return join('/Volumes', name)
  } catch (cause) {
    process.stderr.write(
      `RAM disk unavailable, checks use the default temporary directory: ${String(cause)}\n`
    )
    return undefined
  }
}

const running = new Set<ChildProcess>()
const run = (job: Job, env: NodeJS.ProcessEnv): Promise<Outcome> =>
  new Promise((resolveRun, rejectRun) => {
    const startedAt = performance.now()
    const chunks: Buffer[] = []
    const [file, ...args] = job.argv
    const child = spawn(file, args, {
      cwd: checkout,
      detached: true,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    running.add(child)
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.on('error', rejectRun)
    child.on('close', (code, signal) => {
      running.delete(child)
      resolveRun({
        ...job,
        code,
        signal,
        output: Buffer.concat(chunks).toString('utf8'),
        ms: performance.now() - startedAt,
      })
    })
  })

const { values: options, positionals: selected } = parseArgs({
  allowPositionals: true,
  options: { all: { type: 'boolean', default: false }, report: { type: 'string' } },
})
const unknown = selected.filter(suite => !(suite in suites))
if (unknown.length > 0)
  throw new Error(
    `unknown suite(s) ${unknown.join(', ')}; choose from ${Object.keys(suites).join(', ')}`
  )
if (options.all && selected.length > 0) throw new Error('--all takes no suite names')
const everySuite = options.all ? Object.keys(suites) : recurringSuites
const chosen = selected.length > 0 ? selected : everySuite

linkPiDeclarationsSync()
const durations = readDurations()
const jobs = chosen.flatMap(suite =>
  suites[suite]!().map(({ label, argv, command }) => ({ suite, label, argv, command }))
)
const unmeasured = Number.MAX_SAFE_INTEGER
const queue = jobs.toSorted(
  (left, right) => (durations[right.label] ?? unmeasured) - (durations[left.label] ?? unmeasured)
)
let attachedDevice: string | undefined
let ramDisk: string | undefined
const terminateChild = (child: ChildProcess): void => {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGTERM')
      return
    } catch {}
  }
  child.kill('SIGTERM')
}
const stopOnSignal = (exitCode: number) => () => {
  for (const child of running) terminateChild(child)
  if (ramDisk !== undefined) ejectRamDisk(ramDisk)
  else if (attachedDevice !== undefined) ejectRamDisk(attachedDevice)
  process.exit(exitCode)
}
process.once('SIGINT', stopOnSignal(130))
process.once('SIGTERM', stopOnSignal(143))
const skipRamDiskSuites = new Set(['lint', 'format:check', 'smoke', 'profile:check'])
const needsRamDisk = (suite: string): boolean => !skipRamDiskSuites.has(suite)
if (chosen.some(needsRamDisk))
  ramDisk = mountRamDisk(device => {
    attachedDevice = device
  })
const env = {
  ...process.env,
  NODE_COMPILE_CACHE: `${cacheDirectory}/compile`,
  ...(ramDisk === undefined ? {} : { TMPDIR: `${ramDisk}/` }),
}
const maxConcurrentWeb = 2
let webInFlight = 0
const waiters: (() => void)[] = []
const notifyWaiters = (): void => {
  while (waiters.length > 0) waiters.shift()?.()
}
const nextJob = async (): Promise<Job | undefined> => {
  while (queue.length > 0) {
    const index = queue.findIndex(
      job => job.suite !== 'web:check' || webInFlight < maxConcurrentWeb
    )
    if (index !== -1) {
      const [job] = queue.splice(index, 1)
      if (job?.suite === 'web:check') webInFlight += 1
      return job
    }
    await new Promise<void>(resolve => {
      waiters.push(resolve)
    })
  }
  return undefined
}
const outcomes: Outcome[] = []
const worker = async () => {
  while (true) {
    const job = await nextJob()
    if (job === undefined) return
    try {
      outcomes.push(await run(job, env))
    } finally {
      if (job.suite === 'web:check') {
        webInFlight -= 1
        notifyWaiters()
      }
    }
  }
}
try {
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), jobs.length) }, worker))
} finally {
  if (ramDisk !== undefined) ejectRamDisk(ramDisk)
}

mkdirSync(dirname(durationsPath), { recursive: true })
const durationsDraft = `${durationsPath}.${process.pid}`
writeFileSync(
  durationsDraft,
  JSON.stringify({
    ...durations,
    ...Object.fromEntries(outcomes.map(outcome => [outcome.label, outcome.ms])),
  })
)
renameSync(durationsDraft, durationsPath)
const ordered = outcomes.toSorted(
  (left, right) =>
    jobs.findIndex(job => job.label === left.label) -
    jobs.findIndex(job => job.label === right.label)
)
for (const outcome of ordered) process.stdout.write(outcome.output)
const passing = ordered.filter(outcome => outcome.code === 0)
const failing = ordered.filter(outcome => outcome.code !== 0)
for (const outcome of [...passing, ...failing]) {
  const status =
    outcome.code === 0 ? 'passed' : `failed (${outcome.signal ?? `exit ${String(outcome.code)}`})`
  process.stdout.write(
    `${outcome.suite} ${outcome.label}: ${status} [${Math.round(outcome.ms)} ms]\n`
  )
}
process.stdout.write(`Checks: ${passing.length} passed, ${failing.length} failed\n`)
if (options.report !== undefined)
  writeFileSync(
    options.report,
    JSON.stringify(
      ordered.map(({ suite, command, argv: [file, ...args], code, ms, output }): CheckOutcome => ({
        suite,
        command: command ?? [file === process.execPath ? 'node' : file, ...args].join(' '),
        passed: code === 0,
        ms,
        output,
      }))
    )
  )
process.exitCode = failing.length === 0 ? 0 : 1
