import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { nativeSourcePath, nativeWarningFlags, nodeIncludeDirectory } from '../src/native.ts'

const THREAD_UNSAFE_CALLS = /\b(?:strerror|strtok|gmtime|localtime|readdir)\s*\(/g
const source = readFileSync(nativeSourcePath, 'utf8')
const unsafeMatches = [...source.matchAll(THREAD_UNSAFE_CALLS)].map(match => match[0])
if (unsafeMatches.length > 0) {
  process.stderr.write(
    `Thread-unsafe POSIX calls in ${nativeSourcePath}: ${[...new Set(unsafeMatches)].join(', ')}. Use reentrant _r equivalents.\n`
  )
  process.exit(1)
}

const include = nodeIncludeDirectory()
if (!existsSync(join(include, 'node_api.h'))) {
  process.stderr.write(`Missing Node headers at ${join(include, 'node_api.h')}\n`)
  process.exit(1)
}

const runClang = (label: string, args: readonly string[]): void => {
  const result = spawnSync('clang', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
  if (result.error !== undefined) {
    process.stderr.write(`${label} failed to run clang: ${result.error.message}\n`)
    process.exit(1)
  }
  if (result.status !== 0 || output.length > 0) {
    process.stderr.write(`${label} failed:\n${output}\n`)
    process.exit(1)
  }
}

runClang('clang syntax check', [
  '-fsyntax-only',
  ...nativeWarningFlags,
  `-I${include}`,
  nativeSourcePath,
])
runClang('clang static analyzer', [
  '--analyze',
  ...nativeWarningFlags,
  `-I${include}`,
  '-Xanalyzer',
  '-analyzer-output=text',
  '-o',
  '/dev/null',
  nativeSourcePath,
])
