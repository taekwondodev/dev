import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  lavagnaPaneCompileFlags,
  lavagnaPaneSourcePath,
  nativeHeaderFileNames,
  nativeLintFlags,
  nativeSourceDir,
  nativeSourceFileNames,
  nodeIncludeDirectory,
} from '../src/core/native.ts'
import { isEntrypoint } from './entrypoint.ts'

interface ClangResult {
  readonly label: string
  readonly status: number | null
  readonly output: string
  readonly error: Error | undefined
}

const runClangAsync = (
  label: string,
  args: readonly string[],
  active: Set<ChildProcess>
): Promise<ClangResult> =>
  new Promise(resolve => {
    const chunks: Buffer[] = []
    let settled = false
    const finish = (result: ClangResult) => {
      if (settled) return
      settled = true
      active.delete(child)
      resolve(result)
    }
    let child: ChildProcess
    try {
      child = spawn('clang', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      settled = true
      resolve({
        label,
        status: null,
        output: '',
        error: error instanceof Error ? error : new Error(String(error)),
      })
      return
    }
    active.add(child)
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.once('error', error => {
      finish({ label, status: null, output: '', error })
    })
    child.once('close', status => {
      finish({
        label,
        status,
        output: Buffer.concat(chunks).toString('utf8').trim(),
        error: undefined,
      })
    })
  })

const runBounded = async <T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> => {
  const results: R[] = Array.from({ length: items.length })
  let next = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await worker(items[index]!)
    }
  })
  await Promise.all(runners)
  return results
}

const readClangVersion = (): string | undefined => {
  const result = spawnSync('clang', ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error !== undefined || result.status !== 0) return undefined
  const version = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
  return version.length > 0 ? version : undefined
}

const NODE_HEADERS = [
  'node_api.h',
  'node_api_types.h',
  'js_native_api.h',
  'js_native_api_types.h',
] as const

const readNodeHeaders = (include: string): readonly (readonly [string, string])[] =>
  NODE_HEADERS.flatMap(name => {
    const full = join(include, name)
    return existsSync(full) ? [[name, readFileSync(full, 'utf8')] as const] : []
  })

export interface NativeLintCacheInput {
  readonly source: string
  readonly script: string
  readonly flags: readonly string[]
  readonly clangVersion: string
  readonly headers: readonly (readonly [string, string])[]
}

export const nativeLintCacheKey = (input: NativeLintCacheInput): string => {
  const hash = createHash('sha256')
  hash.update('source\0').update(input.source).update('\0')
  hash.update('script\0').update(input.script).update('\0')
  hash.update('flags\0').update(JSON.stringify(input.flags)).update('\0')
  hash.update('clang\0').update(input.clangVersion).update('\0')
  for (const [name, content] of input.headers)
    hash.update(name).update('\0').update(content).update('\0')
  return hash.digest('hex')
}

const readCachedKey = (stampPath: string): string | undefined => {
  if (!existsSync(stampPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(stampPath, 'utf8')) as unknown
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'key' in parsed &&
      typeof parsed.key === 'string'
    )
      return parsed.key
    return undefined
  } catch {
    return undefined
  }
}

const writeCachedKey = (stampPath: string, key: string): void => {
  mkdirSync(dirname(stampPath), { recursive: true })
  const draft = `${stampPath}.${randomUUID()}.tmp`
  let fd: number | undefined
  let renamed = false
  try {
    fd = openSync(
      draft,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600
    )
    writeFileSync(fd, `${JSON.stringify({ key })}\n`)
    closeSync(fd)
    fd = undefined
    renameSync(draft, stampPath)
    renamed = true
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
    if (!renamed) {
      try {
        rmSync(draft, { force: true })
      } catch {}
    }
  }
}

export const runWithNativeLintCache = async (options: {
  readonly stampPath: string
  readonly key: string
  readonly bypass: boolean
  readonly run: () => Promise<boolean>
}): Promise<{ readonly cached: boolean; readonly passed: boolean }> => {
  if (!options.bypass && readCachedKey(options.stampPath) === options.key)
    return { cached: true, passed: true }
  const passed = await options.run()
  if (passed) writeCachedKey(options.stampPath, options.key)
  return { cached: false, passed }
}

const checkout = fileURLToPath(new URL('..', import.meta.url))
const defaultStampPath = join(checkout, 'node_modules', '.cache', 'dev-lint-native', 'stamp.json')

const readAllNativeSources = (): string =>
  [
    ...[...nativeHeaderFileNames, ...nativeSourceFileNames].map(
      name => `${name}\0${readFileSync(join(nativeSourceDir, name), 'utf8')}`
    ),
    `lavagna-pane/main.m\0${readFileSync(lavagnaPaneSourcePath, 'utf8')}`,
  ].join('\0')

if (isEntrypoint(import.meta.url)) {
  const rawSource = readAllNativeSources()
  const include = nodeIncludeDirectory()
  if (!existsSync(join(include, 'node_api.h'))) {
    process.stderr.write(`Missing Node headers at ${join(include, 'node_api.h')}\n`)
    process.exit(1)
  }

  const clangVersion = readClangVersion()
  const key = nativeLintCacheKey({
    source: rawSource,
    script: readFileSync(fileURLToPath(import.meta.url), 'utf8'),
    flags: [...nativeLintFlags, ...lavagnaPaneCompileFlags],
    clangVersion: clangVersion ?? 'unavailable',
    headers: readNodeHeaders(include),
  })

  const outcome = await runWithNativeLintCache({
    stampPath: defaultStampPath,
    key,
    bypass: process.env.DEV_NO_LINT_CACHE === '1' || clangVersion === undefined,
    run: async () => {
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
      const tasks = [
        ...nativeSourceFileNames.flatMap(fileName => {
          const filePath = join(nativeSourceDir, fileName)
          return [
            {
              label: `clang syntax check (${fileName})`,
              args: [
                '-fsyntax-only',
                ...nativeLintFlags,
                `-I${nativeSourceDir}`,
                `-I${include}`,
                filePath,
              ],
            },
            {
              label: `clang static analyzer (${fileName})`,
              args: [
                '--analyze',
                ...nativeLintFlags,
                `-I${nativeSourceDir}`,
                `-I${include}`,
                '-Xanalyzer',
                '-analyzer-checker=security.insecureAPI.strcpy',
                '-Xanalyzer',
                '-analyzer-checker=optin.portability.UnixAPI',
                '-Xanalyzer',
                '-analyzer-checker=optin.performance.GCDAntipattern',
                '-Xanalyzer',
                '-analyzer-checker=optin.taint.TaintedAlloc',
                '-Xanalyzer',
                '-analyzer-config',
                '-Xanalyzer',
                'unix.StdCLibraryFunctions:ModelPOSIX=true',
                '-Xanalyzer',
                '-analyzer-output=text',
                '-o',
                '/dev/null',
                filePath,
              ],
            },
          ]
        }),
        {
          label: 'clang syntax check (lavagna-pane/main.m)',
          args: ['-fsyntax-only', ...lavagnaPaneCompileFlags, lavagnaPaneSourcePath],
        },
      ]
      const concurrency = Math.max(1, availableParallelism())
      const results = await runBounded(tasks, concurrency, task =>
        receivedSignal === undefined
          ? runClangAsync(task.label, task.args, active)
          : Promise.resolve({ label: task.label, status: null, output: '', error: undefined })
      ).finally(() => {
        process.off('SIGINT', onSigint)
        process.off('SIGTERM', onSigterm)
      })
      if (receivedSignal !== undefined) {
        process.exitCode = receivedSignal === 'SIGINT' ? 130 : 143
        return false
      }
      for (const result of results) {
        if (result.error !== undefined) {
          process.stderr.write(`${result.label} failed to run clang: ${result.error.message}\n`)
          return false
        }
        if (result.status !== 0 || result.output.length > 0) {
          process.stderr.write(`${result.label} failed:\n${result.output}\n`)
          return false
        }
      }
      return true
    },
  })
  if (!outcome.passed && process.exitCode === undefined) process.exit(1)
}
