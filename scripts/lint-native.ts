import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMainEntry } from '../src/installation-root.ts'
import { nativeLintFlags, nativeSourcePath, nodeIncludeDirectory } from '../src/native.ts'

const THREAD_UNSAFE_CALLS =
  /\b(?:strerror|strtok|gmtime|localtime|asctime|ctime|readdir|rand|srand|ttyname|getpwnam|getpwuid|getgrnam|getgrgid|getlogin|getenv|setenv|unsetenv|putenv)\s*\(/g
const UNBOUNDED_STRING_CALLS = /\b(?:strcpy|strcat|sprintf|vsprintf|gets)\s*\(/g
const SYMLINK_FOLLOWING_CALLS = /\b(?:chmod|utime|utimes)\s*\(/g
const PATH_CLONEFILE_CALLS = /\bclonefile(?:at)?\s*\(/g
const OPEN_CALLS = /\bopen(?:at)?\s*\(([^;{}]+)\)/g
const NOFOLLOW_AT_CALLS = /\b(?:fchmodat|utimensat)\s*\(([^;{}]+)\)/g
const FCLONEFILEAT_CALLS = /\bfclonefileat\s*\(([^;{}]+)\)/g

const stripCommentsAndStrings = (input: string): string =>
  input.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, match =>
    match.startsWith('"') || match.startsWith("'") ? '""' : ' '
  )

export const checkNativeSource = (rawSource: string, path: string): string[] => {
  const errors: string[] = []
  const source = stripCommentsAndStrings(rawSource)
  const unsafeMatches = [...source.matchAll(THREAD_UNSAFE_CALLS)].map(match => match[0])
  if (unsafeMatches.length > 0)
    errors.push(
      `Thread-unsafe POSIX calls in ${path}: ${[...new Set(unsafeMatches)].join(', ')}. Use reentrant equivalents.`
    )
  const unboundedMatches = [...source.matchAll(UNBOUNDED_STRING_CALLS)].map(match => match[0])
  if (unboundedMatches.length > 0)
    errors.push(
      `Unbounded C string calls in ${path}: ${[...new Set(unboundedMatches)].join(', ')}. Use bounded memcpy or snprintf.`
    )
  const symlinkFollowingMatches = [...source.matchAll(SYMLINK_FOLLOWING_CALLS)].map(
    match => match[0]
  )
  if (symlinkFollowingMatches.length > 0)
    errors.push(
      `Symlink-following POSIX calls in ${path}: ${[...new Set(symlinkFollowingMatches)].join(', ')}. Use fchmod/futimens on an O_NOFOLLOW fd or fchmodat/utimensat with AT_SYMLINK_NOFOLLOW.`
    )
  const pathCloneMatches = [...source.matchAll(PATH_CLONEFILE_CALLS)].map(match => match[0])
  if (pathCloneMatches.length > 0)
    errors.push(
      `Path-based clonefile calls in ${path}: ${[...new Set(pathCloneMatches)].join(', ')}. Open with O_NOFOLLOW, verify fstat(S_ISREG) and use fclonefileat(..., CLONE_NOOWNERCOPY).`
    )
  for (const match of source.matchAll(OPEN_CALLS)) {
    const args = match[1] ?? ''
    if (!args.includes('O_NOFOLLOW') || !args.includes('O_CLOEXEC'))
      errors.push(`open() call missing O_NOFOLLOW or O_CLOEXEC in ${path}: ${match[0].trim()}`)
    if (args.includes('O_RDONLY') && !args.includes('O_DIRECTORY') && !args.includes('O_NONBLOCK'))
      errors.push(
        `O_RDONLY open() without O_DIRECTORY must pass O_NONBLOCK in ${path}: ${match[0].trim()}`
      )
  }
  for (const match of source.matchAll(NOFOLLOW_AT_CALLS)) {
    const args = match[1] ?? ''
    if (!args.includes('AT_SYMLINK_NOFOLLOW'))
      errors.push(`*at() call missing AT_SYMLINK_NOFOLLOW in ${path}: ${match[0].trim()}`)
  }
  for (const match of source.matchAll(FCLONEFILEAT_CALLS)) {
    const args = match[1] ?? ''
    if (!args.includes('CLONE_NOOWNERCOPY'))
      errors.push(`fclonefileat() call missing CLONE_NOOWNERCOPY in ${path}: ${match[0].trim()}`)
  }
  return errors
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

if (isMainEntry(import.meta.url)) {
  const invariantErrors = checkNativeSource(
    readFileSync(nativeSourcePath, 'utf8'),
    nativeSourcePath
  )
  if (invariantErrors.length > 0) {
    for (const message of invariantErrors) process.stderr.write(`${message}\n`)
    process.exit(1)
  }

  const include = nodeIncludeDirectory()
  if (!existsSync(join(include, 'node_api.h'))) {
    process.stderr.write(`Missing Node headers at ${join(include, 'node_api.h')}\n`)
    process.exit(1)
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
}
