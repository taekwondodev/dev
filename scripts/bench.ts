import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Scope from 'effect/Scope'
import { buildDistBundle, distDirectory } from '../src/core/dist-bundle.ts'
import { gitExecutable } from '../src/workspace/git.ts'
import { makeWorkspaceLifecycle } from '../src/workspace/lifecycle.ts'
import { buildNativeAddon } from './build-addon.ts'
import { buildPiBundle, piDevBundleDir } from './build-pi.ts'
import { isEntrypoint } from './entrypoint.ts'

interface TimingSummary {
  readonly samples: number
  readonly medianMs: number
  readonly p90Ms: number
  readonly minMs: number
  readonly maxMs: number
}

interface BenchResult {
  readonly runs: number
  readonly bundles: {
    readonly distBytes: number
    readonly piBundleBytes: number
  }
  readonly startup: {
    readonly help: TimingSummary
    readonly runtimeHelp: TimingSummary
  }
  readonly workspace: {
    readonly attachRead: TimingSummary
    readonly writeAdmission: TimingSummary
    readonly isolate: TimingSummary
    readonly release: TimingSummary
  }
}

const checkout = fileURLToPath(new URL('..', import.meta.url))
const launcher = join(checkout, 'src', 'launcher.mjs')

const percentile = (sorted: readonly number[], rank: number): number => {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * rank) - 1))
  return sorted[index] ?? 0
}

const summarize = (values: readonly number[]): TimingSummary => {
  const sorted = values.toSorted((left, right) => left - right)
  return {
    samples: sorted.length,
    medianMs: percentile(sorted, 0.5),
    p90Ms: percentile(sorted, 0.9),
    minMs: sorted[0] ?? 0,
    maxMs: sorted.at(-1) ?? 0,
  }
}

const directoryBytes = (directory: string): number => {
  if (!existsSync(directory)) return 0
  let total = 0
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name)
    if (entry.isDirectory()) total += directoryBytes(entryPath)
    else if (entry.isFile()) total += statSync(entryPath).size
  }
  return total
}

const runStartup = (args: readonly string[], env: NodeJS.ProcessEnv): number => {
  const startedAt = performance.now()
  execFileSync(process.execPath, [launcher, ...args], {
    cwd: checkout,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  return performance.now() - startedAt
}

const measureStartup = (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  runs: number
): TimingSummary => {
  runStartup(args, env)
  const samples: number[] = []
  for (let index = 0; index < runs; index += 1) samples.push(runStartup(args, env))
  return summarize(samples)
}

const initFixtureRepo = (repo: string, git: string): void => {
  mkdirSync(repo, { recursive: true })
  const runGit = (...args: string[]) =>
    execFileSync(git, args, {
      cwd: repo,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'bench',
        GIT_AUTHOR_EMAIL: 'bench@example.invalid',
        GIT_COMMITTER_NAME: 'bench',
        GIT_COMMITTER_EMAIL: 'bench@example.invalid',
      },
    })
  runGit('init', '--quiet', '-b', 'main')
  writeFileSync(join(repo, 'tracked.txt'), 'bench fixture\n')
  runGit('add', 'tracked.txt')
  runGit('commit', '--quiet', '-m', 'initial')
}

const measureWorkspace = async (
  sandbox: string,
  runs: number
): Promise<BenchResult['workspace']> => {
  const repo = join(sandbox, 'repo')
  const authorityRoot = join(sandbox, 'authority')
  const dataHome = join(sandbox, 'data-home')
  mkdirSync(dataHome, { recursive: true })
  initFixtureRepo(repo, gitExecutable())

  const scope = await Effect.runPromise(Scope.make())
  const lifecycle = await Effect.runPromise(
    Scope.provide(scope)(makeWorkspaceLifecycle({ root: authorityRoot }))
  )
  const attachRead: number[] = []
  const writeAdmission: number[] = []
  const isolate: number[] = []
  const release: number[] = []

  try {
    for (let iteration = 0; iteration <= runs; iteration += 1) {
      const sessionId = `bench-${iteration}-${randomUUID()}`
      const sessionFile = join(dataHome, `${sessionId}.jsonl`)
      writeFileSync(sessionFile, '')
      const conversation = { sessionId, sessionFile, dataHome }

      const attachStart = performance.now()
      const attachment = await Effect.runPromise(lifecycle.attach({ conversation, cwd: repo }))
      const readResult = await Effect.runPromise(attachment.authorize({ kind: 'read' }))
      if (readResult.kind !== 'ready')
        throw new Error(`Expected ready read, got ${readResult.kind}`)
      const attachMs = performance.now() - attachStart

      const trackedFile = join(repo, 'tracked.txt')
      const initialWrite = await Effect.runPromise(
        attachment.authorize({
          kind: 'write',
          scoped: { kind: 'native-file-write', path: trackedFile },
        })
      )
      if (initialWrite.kind !== 'ready')
        throw new Error(`Expected ready initial write, got ${initialWrite.kind}`)

      const writeStart = performance.now()
      const steadyWrite = await Effect.runPromise(
        attachment.authorize({
          kind: 'write',
          scoped: { kind: 'native-file-write', path: trackedFile },
        })
      )
      if (steadyWrite.kind !== 'ready')
        throw new Error(`Expected ready write, got ${steadyWrite.kind}`)
      const writeMs = performance.now() - writeStart

      const isolateStart = performance.now()
      const isolated = await Effect.runPromise(attachment.isolate())
      if (isolated.kind !== 'handoff')
        throw new Error(`Expected isolate handoff, got ${isolated.kind}`)
      await Effect.runPromise(
        attachment.handoff(isolated.handoff, () => Effect.succeed('confirmed' as const))
      )
      const isolateMs = performance.now() - isolateStart

      const { taskId } = isolated.handoff.target
      if (taskId === undefined) throw new Error('Expected taskId on isolated workspace grant')

      const releaseStart = performance.now()
      await Effect.runPromise(attachment.close)
      await Effect.runPromise(lifecycle.release({ taskId }))
      const releaseMs = performance.now() - releaseStart

      if (iteration > 0) {
        attachRead.push(attachMs)
        writeAdmission.push(writeMs)
        isolate.push(isolateMs)
        release.push(releaseMs)
      }
    }
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void))
  }

  return {
    attachRead: summarize(attachRead),
    writeAdmission: summarize(writeAdmission),
    isolate: summarize(isolate),
    release: summarize(release),
  }
}

const formatMs = (value: number): string => `${value.toFixed(1)} ms`
const formatKiB = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KiB`

const formatTable = (result: BenchResult): string => {
  const rows: readonly (readonly [string, TimingSummary])[] = [
    ['startup: dev --help', result.startup.help],
    ['startup: dev --cwd . --help', result.startup.runtimeHelp],
    ['workspace: attach + read', result.workspace.attachRead],
    ['workspace: write admission', result.workspace.writeAdmission],
    ['workspace: isolate worktree', result.workspace.isolate],
    ['workspace: release worktree', result.workspace.release],
  ]
  const labelWidth = Math.max(...rows.map(([label]) => label.length))
  const lines = [
    `Critical-path benchmark (${result.runs} measured runs after 1 warmup)`,
    `Bundles: .dev/dist ${formatKiB(result.bundles.distBytes)}, vendor/dev-foundation runtime bundle ${formatKiB(result.bundles.piBundleBytes)}`,
    '',
    ...rows.map(
      ([label, summary]) =>
        `  ${label.padEnd(labelWidth)}  median ${formatMs(summary.medianMs).padStart(9)}  p90 ${formatMs(summary.p90Ms).padStart(9)}  min ${formatMs(summary.minMs).padStart(9)}  max ${formatMs(summary.maxMs).padStart(9)}`
    ),
  ]
  return `${lines.join('\n')}\n`
}

const parseRuns = (raw: string): number => {
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1)
    throw new Error(`Invalid --runs value "${raw}": expected an integer >= 1`)
  return parsed
}

export const runBench = async (argv: readonly string[]): Promise<BenchResult> => {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      runs: { type: 'string', default: '5' },
      json: { type: 'boolean', default: false },
    },
  })
  const runs = parseRuns(values.runs)
  const piBundleDir = piDevBundleDir(checkout)
  if (!existsSync(join(piBundleDir, 'index.js'))) await buildPiBundle(checkout)
  await Promise.all([buildNativeAddon(), buildDistBundle()])

  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'dev-bench-')))
  try {
    const compileCache = join(sandbox, 'compile-cache')
    const startupDataHome = join(sandbox, 'startup-data-home')
    mkdirSync(compileCache, { recursive: true })
    mkdirSync(startupDataHome, { recursive: true })
    const startupEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_COMPILE_CACHE: compileCache,
      DEV_DATA_HOME: startupDataHome,
    }
    const startup = {
      help: measureStartup(['--help'], startupEnv, runs),
      runtimeHelp: measureStartup(['--cwd', checkout, '--help'], startupEnv, runs),
    }
    const workspace = await measureWorkspace(sandbox, runs)
    const result: BenchResult = {
      runs,
      bundles: {
        distBytes: directoryBytes(distDirectory(checkout)),
        piBundleBytes: directoryBytes(piBundleDir),
      },
      startup,
      workspace,
    }
    process.stdout.write(values.json ? `${JSON.stringify(result, null, 2)}\n` : formatTable(result))
    return result
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
}

if (isEntrypoint(import.meta.url)) {
  await runBench(process.argv.slice(2))
}
