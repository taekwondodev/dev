import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { nativeLintFlags, nativeSourcePath, nodeIncludeDirectory } from '../src/native.ts'

const THREAD_UNSAFE_CALLS =
  /\b(?:strerror|strtok|gmtime|localtime|asctime|ctime|readdir|rand|srand|ttyname|getpwnam|getpwuid|getgrnam|getgrgid|getlogin|getenv|setenv|unsetenv|putenv)\s*\(/g
const UNBOUNDED_STRING_CALLS = /\b(?:strcpy|strcat|sprintf|vsprintf|gets)\s*\(/g
const OPEN_CALLS = /\bopen(?:at)?\s*\(([^;{}]+)\)/g

const stripCommentsAndStrings = (input: string): string =>
  input.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, match =>
    match.startsWith('"') || match.startsWith("'") ? '""' : ' '
  )

const source = stripCommentsAndStrings(readFileSync(nativeSourcePath, 'utf8'))
const unsafeMatches = [...source.matchAll(THREAD_UNSAFE_CALLS)].map(match => match[0])
if (unsafeMatches.length > 0) {
  process.stderr.write(
    `Thread-unsafe POSIX calls in ${nativeSourcePath}: ${[...new Set(unsafeMatches)].join(', ')}. Use reentrant equivalents.\n`
  )
  process.exit(1)
}
const unboundedMatches = [...source.matchAll(UNBOUNDED_STRING_CALLS)].map(match => match[0])
if (unboundedMatches.length > 0) {
  process.stderr.write(
    `Unbounded C string calls in ${nativeSourcePath}: ${[...new Set(unboundedMatches)].join(', ')}. Use bounded memcpy or snprintf.\n`
  )
  process.exit(1)
}
for (const match of source.matchAll(OPEN_CALLS)) {
  const args = match[1] ?? ''
  if (!args.includes('O_NOFOLLOW') || !args.includes('O_CLOEXEC')) {
    process.stderr.write(
      `open() call missing O_NOFOLLOW or O_CLOEXEC in ${nativeSourcePath}: ${match[0].trim()}\n`
    )
    process.exit(1)
  }
  if (args.includes('O_RDONLY') && !args.includes('O_DIRECTORY') && !args.includes('O_NONBLOCK')) {
    process.stderr.write(
      `O_RDONLY open() without O_DIRECTORY must pass O_NONBLOCK in ${nativeSourcePath}: ${match[0].trim()}\n`
    )
    process.exit(1)
  }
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
  ...nativeLintFlags,
  `-I${include}`,
  nativeSourcePath,
])
runClang('clang static analyzer', [
  '--analyze',
  ...nativeLintFlags,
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
  nativeSourcePath,
])
