import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { nativeLintFlags, nativeSourcePath, nodeIncludeDirectory } from '../src/native.ts'

const THREAD_UNSAFE_CALLS =
  /\b(?:strerror|strtok|gmtime|localtime|asctime|ctime|readdir|rand|srand|ttyname|getpwnam|getpwuid|getgrnam|getgrgid|getlogin|getenv|setenv|unsetenv|putenv)\s*\(/g
const UNBOUNDED_STRING_CALLS = /\b(?:strcpy|strcat|sprintf|vsprintf|gets)\s*\(/g
const SYMLINK_FOLLOWING_CALLS = /\b(?:chmod|utime|utimes)\s*\(/g
const PATH_CLONEFILE_CALLS = /\bclonefile(?:at)?\s*\(/g
const OPEN_CALLS = /\bopen(?:at)?\s*\(([^;{}]+)\)/g
const NOFOLLOW_AT_CALLS = /\b(?:fchmodat|utimensat)\s*\(([^;{}]+)\)/g
const FCLONEFILEAT_CALLS = /\bfclonefileat\s*\(([^;{}]+)\)/g
const C_STRING_OR_PATH_CONSUMERS =
  /\b(?:strcmp|strncmp|strchr|strlen|strtoull|strtoll|open|openat|lstat|stat|fstatat|realpath|unlink|unlinkat|mkdir|mkdirat|rmdir)\s*\(([^;{}]+)\)/g

interface ParsedFunction {
  readonly name: string
  readonly header: string
  readonly body: string
  readonly rawBody: string
}

const stripCommentsAndStrings = (input: string): string =>
  input.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, match => {
    if (match === String.raw`'\0'`) return "'NUL'"
    if (match.startsWith('"')) return '""'
    if (match.startsWith("'")) return "''"
    return match.replace(/[^\n]/g, ' ')
  })

const extractFunctions = (stripped: string, raw: string): ParsedFunction[] => {
  const functions: ParsedFunction[] = []
  let depth = 0
  let headerStart = 0
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]
    if (ch === ';') {
      if (depth === 0) headerStart = i + 1
      continue
    }
    if (ch === '{') {
      if (depth === 0) {
        const header = stripped.slice(headerStart, i).trim()
        const isFunction =
          header.includes('(') &&
          !header.startsWith('typedef') &&
          !header.startsWith('#') &&
          !/\b(?:struct|enum|union)\s+\w*\s*$/.test(header) &&
          !/=\s*$/.test(header)
        const bodyStart = i + 1
        depth = 1
        let j = i + 1
        while (j < stripped.length && depth > 0) {
          if (stripped[j] === '{') depth += 1
          else if (stripped[j] === '}') depth -= 1
          j += 1
        }
        const bodyEnd = j - 1
        if (isFunction) {
          const nameMatch = /([A-Za-z_]\w*)\s*\([^()]*\)\s*$/.exec(header)
          const name = nameMatch?.[1] ?? 'anonymous'
          functions.push({
            name,
            header,
            body: stripped.slice(bodyStart, bodyEnd),
            rawBody: raw.slice(bodyStart, bodyEnd),
          })
        }
        i = bodyEnd
        headerStart = j
      } else {
        depth += 1
      }
      continue
    }
    if (ch === '}') {
      if (depth > 0) depth -= 1
      if (depth === 0) headerStart = i + 1
    }
  }
  return functions
}

const splitTopLevelArgs = (input: string): string[] => {
  const args: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (ch === ',' && depth === 0) {
      args.push(input.slice(start, i).trim())
      start = i + 1
    }
  }
  args.push(input.slice(start).trim())
  return args
}

const findBalancedCalls = (
  text: string,
  callee: string
): readonly { readonly index: number; readonly args: string }[] => {
  const results: { readonly index: number; readonly args: string }[] = []
  const pattern = new RegExp(`\\b${callee}\\s*\\(`, 'g')
  for (const match of text.matchAll(pattern)) {
    const openIdx = match.index + match[0].length - 1
    let depth = 1
    let i = openIdx + 1
    while (i < text.length && depth > 0) {
      if (text[i] === '(') depth += 1
      else if (text[i] === ')') depth -= 1
      i += 1
    }
    if (depth === 0) results.push({ index: match.index, args: text.slice(openIdx + 1, i - 1) })
  }
  return results
}

const checkNapiStringReads = (fn: ParsedFunction, path: string, errors: string[]): void => {
  const calls = findBalancedCalls(fn.body, 'napi_get_value_string_utf8')
  if (calls.length === 0) return
  let probeCount = 0
  let copyCount = 0
  const copiedBuffers: string[] = []
  for (const call of calls) {
    const args = splitTopLevelArgs(call.args)
    const bufArg = args[2] ?? ''
    const capArg = args[3] ?? ''
    if (bufArg === 'NULL' && capArg === '0') {
      probeCount += 1
    } else {
      copyCount += 1
      if (probeCount < copyCount)
        errors.push(
          `napi_get_value_string_utf8() copy without preceding (NULL, 0) length probe in ${fn.name} (${path}). Probe true UTF-8 length first to prevent silent truncation.`
        )
      const rootIdent = /^([A-Za-z_]\w*)/.exec(bufArg)?.[1]
      if (rootIdent !== undefined) copiedBuffers.push(rootIdent)
    }
  }
  const hasNulCheck = /\bmemchr\s*\([^,]+,\s*'NUL'\s*,/.test(fn.body)
  if (hasNulCheck) return
  for (const buf of copiedBuffers) {
    const digitValidated = new RegExp(`\\b${buf}\\s*\\[[^\\]]+\\]\\s*<\\s*'0'`).test(fn.rawBody)
    if (digitValidated) continue
    const consumerPattern = new RegExp(C_STRING_OR_PATH_CONSUMERS.source, 'g')
    for (const consumer of fn.body.matchAll(consumerPattern)) {
      const consumerArgs = consumer[1] ?? ''
      if (new RegExp(`\\b${buf}\\b`).test(consumerArgs)) {
        errors.push(
          `napi_get_value_string_utf8() buffer "${buf}" passed to NUL-terminated consumer without memchr(..., '\\0', ...) check in ${fn.name} (${path}).`
        )
        break
      }
    }
  }
}

const applyReleases = (line: string, held: Set<string>): void => {
  for (const m of line.matchAll(/\b(?:close|free)\s*\(\s*([A-Za-z_]\w*)\s*\)/g)) held.delete(m[1]!)
  for (const m of line.matchAll(/\b\w+_free\s*\(\s*&([A-Za-z_]\w*)\s*\)/g)) held.delete(m[1]!)
  for (const m of line.matchAll(/\b([A-Za-z_]\w*)\s*=\s*(?:NULL|-1)\s*;/g)) held.delete(m[1]!)
  for (const m of line.matchAll(/\bnapi_set_instance_data\s*\([^,]+,\s*([A-Za-z_]\w*)\s*,/g))
    held.delete(m[1]!)
  for (const m of line.matchAll(
    /->\s*(?:entries\s*\[[^\]]+\]\.fd|procs|flock_fds|watchers)\s*=\s*([A-Za-z_]\w*)\s*;/g
  ))
    held.delete(m[1]!)
}

const checkRequireResourceLeaks = (fn: ParsedFunction, path: string, errors: string[]): void => {
  if (!/\bREQUIRE\s*\(/.test(fn.body)) return
  const lines = fn.body.split('\n')
  const scopeStack: { readonly held: Set<string>; readonly isBranch: boolean }[] = [
    { held: new Set<string>(), isBranch: false },
  ]
  const currentHeld = (): Set<string> => scopeStack[scopeStack.length - 1]!.held

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const opens = (line.match(/\{/g) ?? []).length
    const closes = (line.match(/\}/g) ?? []).length
    const isConditionalOpen =
      opens > closes && /^\s*(?:else\s+)?(?:if|for|while|switch)\b|^\s*else\s*\{/.test(line)

    if (closes > 0 && line.startsWith('}')) {
      for (let c = 0; c < closes; c += 1) {
        if (scopeStack.length > 1) scopeStack.pop()
      }
    }

    const held = currentHeld()

    if (opens > closes && isConditionalOpen) {
      const branchHeld = new Set(held)
      for (const m of line.matchAll(/\bif\s*\([^)]*\b([A-Za-z_]\w*)\s*(?:<\s*0|==\s*NULL)\b/g))
        branchHeld.delete(m[1]!)
      applyReleases(line, branchHeld)
      if (/\bREQUIRE\s*\(/.test(line) && branchHeld.size > 0)
        errors.push(
          `REQUIRE() called while local resource (${[...branchHeld].join(', ')}) is still held in ${fn.name} (${path}). Check N-API status explicitly and release resources before returning.`
        )
      scopeStack.push({ held: branchHeld, isBranch: true })
      continue
    }

    if (/\bif\s*\([^)]*\b([A-Za-z_]\w*)\s*(?:<\s*0|==\s*NULL)\b/.test(line) && opens === 0) {
      const tempHeld = new Set(held)
      for (const m of line.matchAll(/\bif\s*\([^)]*\b([A-Za-z_]\w*)\s*(?:<\s*0|==\s*NULL)\b/g))
        tempHeld.delete(m[1]!)
      applyReleases(line, tempHeld)
      if (/\bREQUIRE\s*\(/.test(line) && tempHeld.size > 0)
        errors.push(
          `REQUIRE() called while local resource (${[...tempHeld].join(', ')}) is still held in ${fn.name} (${path}). Check N-API status explicitly and release resources before returning.`
        )
      continue
    }

    applyReleases(line, held)

    if (/\bREQUIRE\s*\(/.test(line) && held.size > 0)
      errors.push(
        `REQUIRE() called while local resource (${[...held].join(', ')}) is still held in ${fn.name} (${path}). Check N-API status explicitly and release resources before returning.`
      )

    for (const m of line.matchAll(
      /\b([A-Za-z_]\w*)\s*=\s*(?:open|openat|kqueue|malloc|calloc|realloc)\s*\(/g
    ))
      held.add(m[1]!)
    for (const m of line.matchAll(/\bparent_cache_init\s*\(\s*&([A-Za-z_]\w*)\b/g)) held.add(m[1]!)
    for (const call of findBalancedCalls(line, 'read_dir_bulk')) {
      const outIdent = /^&\s*([A-Za-z_]\w*)$/.exec(splitTopLevelArgs(call.args)[3] ?? '')?.[1]
      if (outIdent !== undefined) held.add(outIdent)
    }
    for (const call of findBalancedCalls(line, 'read_session_dir_bulk')) {
      const outIdent = /^&\s*([A-Za-z_]\w*)$/.exec(splitTopLevelArgs(call.args)[2] ?? '')?.[1]
      if (outIdent !== undefined) held.add(outIdent)
    }

    if (opens > closes && !isConditionalOpen) {
      for (let o = 0; o < opens - closes; o += 1)
        scopeStack.push({ held: new Set(held), isBranch: false })
    } else if (closes > opens && !line.startsWith('}')) {
      for (let c = 0; c < closes - opens; c += 1) {
        if (scopeStack.length > 1) scopeStack.pop()
      }
    }
  }
}

const checkFlockUnlockBeforeClose = (fn: ParsedFunction, path: string, errors: string[]): void => {
  const hasLockUn = /\bflock\s*\([^;{}]*\bLOCK_UN\b/.test(fn.body)
  if (hasLockUn && !/\bEINTR\b/.test(fn.body))
    errors.push(
      `flock(..., LOCK_UN) in ${fn.name} (${path}) must retry on EINTR so unlocking cannot be skipped by a signal.`
    )

  const lines = fn.body.split('\n').map(line => line.trim())
  const hasPrecedingUnlock = (index: number, target: string): boolean => {
    const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
    const unlockPattern = new RegExp(
      `\\b(?:unlock_flock_fd\\s*\\(\\s*${escaped}\\s*\\)|flock\\s*\\(\\s*${escaped}\\s*,\\s*LOCK_UN\\s*\\))`
    )
    for (let back = index; back >= Math.max(0, index - 3); back -= 1) {
      const candidate = lines[back] ?? ''
      if (unlockPattern.test(candidate)) return true
      if (back < index && candidate.length > 0 && !candidate.endsWith('{')) break
    }
    return false
  }

  let lockedDepth: number | undefined
  let breakLoopDepth: number | undefined
  let postBreakLockedDepth: number | undefined
  let depth = 0
  const isFlockReleaseFn =
    fn.name === 'flock_release' || /\bstate_untrack_flock_fd\s*\(/.test(fn.body)

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (line.length === 0) continue
    const opens = (line.match(/\{/g) ?? []).length
    const closes = (line.match(/\}/g) ?? []).length

    if (/\bif\s*\(\s*flock\s*\([^)]+\)\s*==\s*0\s*\)\s*break\s*;/.test(line)) {
      breakLoopDepth = depth
    } else if (/\bif\s*\(\s*flock\s*\([^)]+\)\s*==\s*0\s*\)\s*\{/.test(line)) {
      lockedDepth = depth + opens - closes
    }

    for (const match of line.matchAll(/\bclose\s*\(\s*([^)]+?)\s*\)/g)) {
      const target = match[1]!.trim()
      const closingTrackedFlock = /\bflock_fds\s*\[/.test(target)
      const inLockedRegion =
        closingTrackedFlock ||
        isFlockReleaseFn ||
        (postBreakLockedDepth !== undefined && depth >= postBreakLockedDepth) ||
        (lockedDepth !== undefined && depth >= lockedDepth)
      if (inLockedRegion && !hasPrecedingUnlock(i, target))
        errors.push(
          `close(${target}) on an flock-held descriptor without preceding unlock_flock_fd(${target}) or flock(${target}, LOCK_UN) in ${fn.name} (${path}). Unlock before close so a concurrently forked pre-exec child cannot hold the open file description locked.`
        )
    }

    depth += opens - closes
    if (lockedDepth !== undefined && depth < lockedDepth) lockedDepth = undefined
    if (breakLoopDepth !== undefined && depth < breakLoopDepth) {
      postBreakLockedDepth = depth
      breakLoopDepth = undefined
    } else if (postBreakLockedDepth !== undefined && depth < postBreakLockedDepth) {
      postBreakLockedDepth = undefined
    }
  }
}

const checkPathBoundaryGuards = (fn: ParsedFunction, path: string, errors: string[]): void => {
  if (fn.name === 'remove_path_recursive' && !/\bpath_ends_with_dot_segment\s*\(/.test(fn.body))
    errors.push(
      `remove_path_recursive() must reject '.' and '..' path endings with path_ends_with_dot_segment() in ${path}.`
    )
  const isNapiCallback = /\bnapi_callback_info\b/.test(fn.header)
  if (!isNapiCallback) return
  if (
    /\bremove_path_recursive\s*\(/.test(fn.body) &&
    !/\b(?:read_nonroot_path|read_absolute_normalized_path)\s*\(/.test(fn.body)
  )
    errors.push(
      `N-API callback ${fn.name} calls remove_path_recursive() without validating path via read_nonroot_path() or read_absolute_normalized_path() in ${path}.`
    )
  if (
    /\b(?:canonicalize_allowing_missing|mkdir_p_missing|ensure_work_dir)\s*\(/.test(fn.body) &&
    !/\bread_absolute_normalized_path\s*\(/.test(fn.body)
  )
    errors.push(
      `N-API callback ${fn.name} calls canonicalize_allowing_missing/mkdir_p_missing/ensure_work_dir without validating paths via read_absolute_normalized_path() in ${path}.`
    )
}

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
  for (const fn of extractFunctions(source, rawSource)) {
    checkNapiStringReads(fn, path, errors)
    checkRequireResourceLeaks(fn, path, errors)
    checkFlockUnlockBeforeClose(fn, path, errors)
    checkPathBoundaryGuards(fn, path, errors)
  }
  return errors
}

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
    const child = spawn('clang', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    active.add(child)
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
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
  const draft = `${stampPath}.${process.pid}`
  writeFileSync(draft, `${JSON.stringify({ key })}\n`)
  renameSync(draft, stampPath)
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

const isEntrypoint = (): boolean => {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntrypoint()) {
  const rawSource = readFileSync(nativeSourcePath, 'utf8')
  const invariantErrors = checkNativeSource(rawSource, nativeSourcePath)
  if (invariantErrors.length > 0) {
    for (const message of invariantErrors) process.stderr.write(`${message}\n`)
    process.exit(1)
  }

  const include = nodeIncludeDirectory()
  if (!existsSync(join(include, 'node_api.h'))) {
    process.stderr.write(`Missing Node headers at ${join(include, 'node_api.h')}\n`)
    process.exit(1)
  }

  const clangVersion = readClangVersion()
  const key = nativeLintCacheKey({
    source: rawSource,
    script: readFileSync(fileURLToPath(import.meta.url), 'utf8'),
    flags: nativeLintFlags,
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
      const results = await Promise.all([
        runClangAsync(
          'clang syntax check',
          ['-fsyntax-only', ...nativeLintFlags, `-I${include}`, nativeSourcePath],
          active
        ),
        runClangAsync(
          'clang static analyzer',
          [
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
          ],
          active
        ),
      ]).finally(() => {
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
