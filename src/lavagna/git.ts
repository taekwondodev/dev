import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createLineHighlighter, highlightLine } from './highlight.ts'
import {
  type DiffFile,
  type DiffHunk,
  type DiffLine,
  type DiffView,
  MAX_DIFF_BYTES,
  MAX_FILE_BYTES,
  MAX_UNTRACKED,
} from './types.ts'

export type HighlightLineFn = (filePath: string, line: string) => string

export interface GitDiffResult {
  readonly repo?: string
  readonly branch?: string
  readonly gitRoot: string
  readonly diff: DiffView
}

interface GitInfo {
  readonly root: string
  readonly branch: string
}

interface MutableDiffHunk {
  readonly header: string
  readonly oldStart: number
  readonly newStart: number
  readonly lines: DiffLine[]
}

interface MutableDiffFile {
  path: string
  oldPath?: string
  status: 'M' | 'A' | 'D' | 'R'
  adds: number
  dels: number
  binary?: boolean
  truncated?: boolean
  hunks: DiffHunk[]
}

const STRIPPED_GIT_ENV_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_SUPER_PREFIX',
] as const

const GIT_ISOLATION_ARGS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.quotepath=false'] as const

const gitEnvironment = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of STRIPPED_GIT_ENV_VARS) delete env[key]
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

const gitRun = (
  dir: string,
  args: readonly string[]
): { readonly ok: boolean; readonly stdout: Buffer; readonly stderr: string } => {
  const result = spawnSync('git', [...GIT_ISOLATION_ARGS, ...args], {
    cwd: dir,
    env: gitEnvironment(),
    encoding: 'buffer',
    maxBuffer: MAX_DIFF_BYTES * 2,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stdout = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0)
  const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8').trim() : ''
  if (result.error !== undefined) {
    return { ok: false, stdout: Buffer.alloc(0), stderr: result.error.message }
  }
  return { ok: result.status === 0, stdout, stderr }
}

const gitOut = (dir: string, args: readonly string[]): string | undefined => {
  const res = gitRun(dir, args)
  if (!res.ok) return undefined
  const text = res.stdout.toString('utf8').trim()
  return text.length > 0 ? text : undefined
}

const gitBytes = (dir: string, args: readonly string[]): Buffer => {
  const res = gitRun(dir, args)
  if (!res.ok) {
    throw new Error(res.stderr.length > 0 ? res.stderr : `git ${args.join(' ')} failed`)
  }
  return res.stdout
}

export const discoverGitRoot = (cwd: string): string | undefined =>
  gitOut(cwd, ['rev-parse', '--show-toplevel'])

const discoverGit = (cwd: string): GitInfo | undefined => {
  const root = discoverGitRoot(cwd)
  if (root === undefined) return undefined
  const branch = gitOut(root, ['rev-parse', '--abbrev-ref', 'HEAD']) ?? ''
  return { root, branch }
}

const resolveRepoName = (root: string): string => {
  const commonDir = gitOut(root, ['rev-parse', '--git-common-dir'])
  if (commonDir !== undefined) {
    const resolved = resolve(root, commonDir)
    if (basename(resolved) === '.git') {
      return basename(dirname(resolved))
    }
  }
  return basename(root)
}

const detectBranchDiffRange = (root: string, branch: string): string | undefined => {
  if (branch === '' || branch === 'main' || branch === 'master') {
    return undefined
  }
  const headCommit = gitOut(root, ['rev-parse', 'HEAD'])
  if (headCommit === undefined) return undefined
  for (const candidate of ['origin/main', 'main', 'origin/master', 'master']) {
    if (gitOut(root, ['rev-parse', '--verify', candidate]) !== undefined) {
      const mb = gitOut(root, ['merge-base', candidate, 'HEAD'])
      if (mb !== undefined && mb !== headCommit) return `${candidate}...HEAD`
    }
  }
  return undefined
}

const listUntracked = (root: string): string[] => {
  const out = gitOut(root, ['ls-files', '--others', '--exclude-standard'])
  if (out === undefined) return []
  const list: string[] = []
  for (const raw of out.split('\n')) {
    const trimmed = raw.trim()
    if (trimmed.length > 0) list.push(trimmed)
  }
  return list
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

const makeLineHighlighter = (
  highlight: HighlightLineFn,
  filePath: string
): ((line: string) => string) =>
  highlight === highlightLine
    ? createLineHighlighter(filePath)
    : (line: string) => highlight(filePath, line)

const truncateUtf8 = (
  buf: Buffer,
  maxBytes: number
): { readonly buf: Buffer; readonly truncated: boolean } => {
  if (buf.length <= maxBytes) return { buf, truncated: false }
  let cut = maxBytes
  while (cut > 0) {
    const byte = buf[cut]
    if (byte === undefined || (byte & 0xc0) !== 0x80) break
    cut -= 1
  }
  return { buf: buf.subarray(0, cut), truncated: true }
}

const loadUntrackedFiles = (
  root: string,
  existing: readonly DiffFile[],
  untracked: readonly string[],
  highlight?: HighlightLineFn
): DiffFile[] => {
  if (untracked.length === 0) return []
  const seen = new Set(existing.map(file => file.path))
  const added: DiffFile[] = []
  for (const rel of untracked) {
    if (seen.has(rel) || added.length >= MAX_UNTRACKED) continue
    const abs = join(root, ...rel.split('/'))
    let size: number
    try {
      const info = lstatSync(abs)
      if (!info.isFile()) continue
      ;({ size } = info)
    } catch {
      continue
    }
    if (size > MAX_FILE_BYTES) {
      added.push({ path: rel, status: 'A', adds: 0, dels: 0, truncated: true })
      continue
    }
    let data: Buffer
    try {
      data = readFileSync(abs)
    } catch {
      continue
    }
    if (data.includes(0)) {
      added.push({ path: rel, status: 'A', adds: 0, dels: 0, binary: true })
      continue
    }
    let decoded: string
    try {
      decoded = utf8Decoder.decode(data)
    } catch {
      added.push({ path: rel, status: 'A', adds: 0, dels: 0, binary: true })
      continue
    }
    const text = decoded.replace(/\n$/, '')
    if (text === '') {
      added.push({ path: rel, status: 'A', adds: 0, dels: 0 })
      continue
    }
    const hlLine = highlight === undefined ? undefined : makeLineHighlighter(highlight, rel)
    const rawLines = text.split('\n')
    const lines: DiffLine[] = rawLines.map((line, index) =>
      hlLine === undefined
        ? { kind: 'add', newLine: index + 1, raw: line }
        : { kind: 'add', newLine: index + 1, html: hlLine(line) }
    )
    const hunk: DiffHunk = {
      header: `@@ -0,0 +1,${rawLines.length} @@ (new file)`,
      oldStart: 0,
      newStart: 1,
      lines,
    }
    added.push({
      path: rel,
      status: 'A',
      adds: rawLines.length,
      dels: 0,
      hunks: [hunk],
    })
  }
  return added
}

const unquoteGitPath = (input: string): string => {
  if (!input.startsWith('"') || !input.endsWith('"')) return input
  const inner = input.slice(1, -1)
  const bytes: number[] = []
  let i = 0
  while (i < inner.length) {
    const ch = inner[i]
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1] ?? ''
      if (next >= '0' && next <= '7' && i + 3 < inner.length) {
        const oct = inner.slice(i + 1, i + 4)
        if (/^[0-7]{3}$/.test(oct)) {
          bytes.push(Number.parseInt(oct, 8))
          i += 4
          continue
        }
      }
      if (next === 't') bytes.push(9)
      else if (next === 'n') bytes.push(10)
      else if (next === 'r') bytes.push(13)
      else if (next === '"' || next === '\\') bytes.push(next.charCodeAt(0))
      else bytes.push(...Buffer.from(next, 'utf8'))
      i += 2
      continue
    }
    bytes.push(...Buffer.from(ch ?? '', 'utf8'))
    i += 1
  }
  return Buffer.from(bytes).toString('utf8')
}

const cleanPatchPath = (raw: string): string => {
  let p = raw.trim()
  if (p === '/dev/null') return ''
  if (p.startsWith('"') && p.endsWith('"')) p = unquoteGitPath(p)
  if (p.startsWith('a/') || p.startsWith('b/')) return p.slice(2)
  return p
}

const splitQuotedPair = (input: string): string[] => {
  const out: string[] = []
  let rest = input
  while (rest.length > 0) {
    rest = rest.trimStart()
    if (rest === '') break
    if (rest.startsWith('"')) {
      let end = 1
      while (end < rest.length) {
        if (rest[end] === '\\' && end + 1 < rest.length) {
          end += 2
          continue
        }
        if (rest[end] === '"') break
        end += 1
      }
      if (end < rest.length) {
        out.push(unquoteGitPath(rest.slice(0, end + 1)))
        rest = rest.slice(end + 1)
        continue
      }
    }
    const sp = rest.indexOf(' ')
    if (sp === -1) {
      out.push(rest)
      break
    }
    out.push(rest.slice(0, sp))
    rest = rest.slice(sp + 1)
  }
  return out
}

const parseDiffHeaderPaths = (line: string): readonly [string, string] => {
  const rest = line.slice('diff --git '.length)
  if (rest.startsWith('"')) {
    const parts = splitQuotedPair(rest)
    if (parts.length === 2) {
      return [cleanPatchPath(parts[0] ?? ''), cleanPatchPath(parts[1] ?? '')]
    }
  }
  const idx = rest.indexOf(' b/')
  if (idx > 0) {
    return [cleanPatchPath(rest.slice(0, idx)), cleanPatchPath(rest.slice(idx + 1))]
  }
  const fields = rest.split(/\s+/).filter(Boolean)
  if (fields.length >= 2) {
    return [cleanPatchPath(fields[0] ?? ''), cleanPatchPath(fields.at(-1) ?? '')]
  }
  return ['', rest]
}

const parseStartNum = (raw: string): number => {
  const comma = raw.indexOf(',')
  const numPart = comma === -1 ? raw : raw.slice(0, comma)
  const parsed = Number.parseInt(numPart, 10)
  return Number.isNaN(parsed) ? 0 : parsed
}

const parseHunkHeader = (line: string): readonly [number, number] => {
  let rest = line.slice('@@ '.length)
  const end = rest.indexOf(' @@')
  if (end > 0) rest = rest.slice(0, end)
  let oldStart = 0
  let newStart = 0
  for (const part of rest.split(/\s+/)) {
    if (part.startsWith('-')) oldStart = parseStartNum(part.slice(1))
    else if (part.startsWith('+')) newStart = parseStartNum(part.slice(1))
  }
  return [oldStart, newStart]
}

const finalizeFile = (file: MutableDiffFile): DiffFile => {
  const out: {
    path: string
    oldPath?: string
    status: 'M' | 'A' | 'D' | 'R'
    adds: number
    dels: number
    binary?: boolean
    truncated?: boolean
    hunks?: readonly DiffHunk[]
  } = {
    path: file.path,
    status: file.status,
    adds: file.adds,
    dels: file.dels,
  }
  if (file.oldPath !== undefined) out.oldPath = file.oldPath
  if (file.binary === true) out.binary = true
  if (file.truncated === true) out.truncated = true
  if (file.hunks.length > 0) out.hunks = file.hunks
  return out
}

const parseUnifiedDiff = (raw: string, highlight?: HighlightLineFn): DiffFile[] => {
  if (raw.trim() === '') return []
  const lines = raw.split('\n')
  const files: DiffFile[] = []
  let cur: MutableDiffFile | undefined
  let curHunk: MutableDiffHunk | undefined
  let curHighlighter: ((line: string) => string) | undefined
  let oldLine = 0
  let newLine = 0

  const getHighlighter = (filePath: string): ((line: string) => string) => {
    curHighlighter ??= makeLineHighlighter(highlight as HighlightLineFn, filePath)
    return curHighlighter
  }

  const flushHunk = (): void => {
    if (cur !== undefined && curHunk !== undefined) {
      cur.hunks.push({
        header: curHunk.header,
        oldStart: curHunk.oldStart,
        newStart: curHunk.newStart,
        lines: curHunk.lines,
      })
      curHunk = undefined
    }
  }
  const flushFile = (): void => {
    flushHunk()
    if (cur !== undefined) {
      files.push(finalizeFile(cur))
      cur = undefined
      curHighlighter = undefined
    }
  }

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      flushFile()
      const [oldP, newP] = parseDiffHeaderPaths(line)
      cur = { path: newP, status: 'M', adds: 0, dels: 0, hunks: [] }
      if (oldP !== '' && oldP !== newP) cur.oldPath = oldP
      continue
    }
    if (cur === undefined) continue
    if (curHunk === undefined) {
      if (line.startsWith('new file mode ')) cur.status = 'A'
      else if (line.startsWith('deleted file mode ')) cur.status = 'D'
      else if (line.startsWith('rename from ')) {
        cur.status = 'R'
        cur.oldPath = line.slice('rename from '.length)
      } else if (line.startsWith('rename to ')) {
        cur.status = 'R'
        cur.path = line.slice('rename to '.length)
        curHighlighter = undefined
      } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        cur.binary = true
      } else if (line.startsWith('--- ')) {
        const p = cleanPatchPath(line.slice(4))
        if (p !== '' && cur.oldPath === undefined && p !== cur.path) cur.oldPath = p
      } else if (line.startsWith('+++ ')) {
        const p = cleanPatchPath(line.slice(4))
        if (p !== '' && p !== cur.path) {
          cur.path = p
          curHighlighter = undefined
        }
      } else if (line.startsWith('@@ ')) {
        const [os, ns] = parseHunkHeader(line)
        oldLine = os
        newLine = ns
        curHunk = { header: line, oldStart: os, newStart: ns, lines: [] }
      }
      continue
    }
    if (line.startsWith('@@ ')) {
      flushHunk()
      const [os, ns] = parseHunkHeader(line)
      oldLine = os
      newLine = ns
      curHunk = { header: line, oldStart: os, newStart: ns, lines: [] }
      continue
    }
    if (line.startsWith(String.raw`\ No newline at end of file`) || line.length === 0) continue
    const prefix = line[0]
    const content = line.slice(1)
    if (prefix === '+') {
      curHunk.lines.push(
        highlight === undefined
          ? { kind: 'add', newLine, raw: content }
          : { kind: 'add', newLine, html: getHighlighter(cur.path)(content) }
      )
      newLine += 1
      cur.adds += 1
    } else if (prefix === '-') {
      curHunk.lines.push(
        highlight === undefined
          ? { kind: 'del', oldLine, raw: content }
          : { kind: 'del', oldLine, html: getHighlighter(cur.path)(content) }
      )
      oldLine += 1
      cur.dels += 1
    } else if (prefix === ' ') {
      curHunk.lines.push(
        highlight === undefined
          ? { kind: 'ctx', oldLine, newLine, raw: content }
          : { kind: 'ctx', oldLine, newLine, html: getHighlighter(cur.path)(content) }
      )
      oldLine += 1
      newLine += 1
    }
  }
  flushFile()
  return files
}

export function loadGitDiff(
  cwd: string,
  base?: string,
  highlight?: HighlightLineFn
): GitDiffResult {
  const info = discoverGit(cwd)
  if (info === undefined) {
    throw new Error('not inside a git repository; pass a file path or run inside a git repo')
  }

  const diffFlags = [
    'diff',
    '--unified=3',
    '--find-renames',
    '--no-color',
    '--no-ext-diff',
    '--src-prefix=a/',
    '--dst-prefix=b/',
  ]
  let raw: Buffer
  let rangeLabel: string
  let includeNew: boolean
  let untracked: string[] = []
  let untrackedLoaded = false

  if (base !== undefined && base !== '') {
    if (base.startsWith('-')) {
      throw new Error(`invalid git ref "${base}": refs cannot start with '-'`)
    }
    rangeLabel = base
    raw = gitBytes(info.root, [...diffFlags, '--end-of-options', base, '--'])
    includeNew = !base.includes('..')
  } else {
    const hasHead = gitOut(info.root, ['rev-parse', '--verify', 'HEAD']) !== undefined
    if (hasHead) {
      raw = gitBytes(info.root, [...diffFlags, 'HEAD'])
      rangeLabel = 'working tree'
      includeNew = true
    } else {
      raw = gitBytes(info.root, [...diffFlags, '--cached'])
      rangeLabel = 'staged'
      includeNew = true
    }

    untracked = listUntracked(info.root)
    untrackedLoaded = true
    if (raw.length === 0 && untracked.length === 0 && hasHead) {
      const autoRange = detectBranchDiffRange(info.root, info.branch)
      if (autoRange !== undefined) {
        const res = gitRun(info.root, [...diffFlags, autoRange])
        if (res.ok && res.stdout.length > 0) {
          raw = res.stdout
          rangeLabel = autoRange
          includeNew = false
        }
      }
    }
    if (
      raw.length === 0 &&
      untracked.length === 0 &&
      hasHead &&
      gitOut(info.root, ['rev-parse', '--verify', 'HEAD~1']) !== undefined
    ) {
      const res = gitRun(info.root, [...diffFlags, 'HEAD~1..HEAD'])
      if (res.ok && res.stdout.length > 0) {
        raw = res.stdout
        rangeLabel = 'HEAD~1..HEAD'
        includeNew = false
      }
    }
  }

  const sliced = truncateUtf8(raw, MAX_DIFF_BYTES)
  let files = parseUnifiedDiff(sliced.buf.toString('utf8'), highlight)
  if (includeNew) {
    if (!untrackedLoaded) untracked = listUntracked(info.root)
    files = [...files, ...loadUntrackedFiles(info.root, files, untracked, highlight)]
  }

  const diff: DiffView = sliced.truncated
    ? { range: rangeLabel, files, truncated: true }
    : { range: rangeLabel, files }

  const result: { repo?: string; branch?: string; gitRoot: string; diff: DiffView } = {
    repo: resolveRepoName(info.root),
    gitRoot: info.root,
    diff,
  }
  if (info.branch !== '') result.branch = info.branch
  return result
}
