import { closeSync, openSync, readSync } from 'node:fs'
import { join, posix } from 'node:path'
import type { DiffFile, Risk } from './types.ts'

const MAX_RULES_BYTES = 128 * 1024

const DEPENDENCY_FILES = new Set([
  'go.mod',
  'go.sum',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'cargo.toml',
  'cargo.lock',
  'pyproject.toml',
  'uv.lock',
  'poetry.lock',
  'gemfile',
  'gemfile.lock',
  'requirements.txt',
])

interface CompiledGlob {
  readonly why: string
  readonly pattern: string
  readonly prefix: string
  readonly suffix: string
  readonly regex?: RegExp
  readonly namesTests: boolean
  readonly isDir: boolean
  readonly isTree: boolean
  readonly isDoubleStar: boolean
  readonly hasSlash: boolean
}

const normalizeRelPath = (filePath: string): string => {
  let clean = posix.normalize(filePath.replaceAll('\\', '/').trim())
  while (clean.startsWith('./')) clean = clean.slice(2)
  return clean
}

const globToRegExp = (pattern: string): RegExp => {
  let regex = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] ?? ''
    if (ch === '*') regex += '[^/]*'
    else if (ch === '?') regex += '[^/]'
    else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1)
      if (end > i + 1) {
        let cls = pattern.slice(i + 1, end)
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`
        regex += `[${cls}]`
        i = end
      } else {
        regex += String.raw`\[`
      }
    } else if (String.raw`.+^$`.includes(ch) || '{}()|[]\\'.includes(ch)) regex += `\\${ch}`
    else regex += ch
  }
  regex += '$'
  return new RegExp(regex)
}

const compileGlobRegExp = (pattern: string): RegExp | undefined => {
  try {
    return globToRegExp(pattern)
  } catch {
    return undefined
  }
}

const globNamesTests = (pattern: string): boolean => {
  const lower = pattern.replaceAll('\\', '/').toLowerCase()
  if (lower.includes('_test') || lower.includes('.test.') || lower.includes('.spec.')) {
    return true
  }
  return lower.split('/').some(seg => seg === 'test' || seg === 'tests' || seg === '__tests__')
}

const compileCriticalGlobs = (raw: readonly string[]): CompiledGlob[] => {
  const out: CompiledGlob[] = []
  for (const pat of raw) {
    const why = pat.trim()
    let p = pat.replaceAll('\\', '/').trim()
    while (p.startsWith('./')) p = p.slice(2)
    if (p === '') continue
    const namesTests = globNamesTests(pat)
    const hasSlash = p.includes('/')
    if (p.endsWith('/')) {
      out.push({
        why,
        pattern: p,
        prefix: '',
        suffix: '',
        namesTests,
        isDir: true,
        isTree: false,
        isDoubleStar: false,
        hasSlash,
      })
    } else if (p.endsWith('/**')) {
      out.push({
        why,
        pattern: p,
        prefix: p.slice(0, -3),
        suffix: '',
        namesTests,
        isDir: false,
        isTree: true,
        isDoubleStar: false,
        hasSlash,
      })
    } else if (p.includes('**')) {
      const parts = p.split('**')
      const [rawPrefix, rawSuffix] = parts
      const isDoubleStar = parts.length === 2
      const suffix = isDoubleStar ? (rawSuffix ?? '').replace(/^\/+/, '') : ''
      const regex = isDoubleStar && suffix !== '' ? compileGlobRegExp(suffix) : compileGlobRegExp(p)
      out.push({
        why,
        pattern: p,
        prefix: isDoubleStar ? (rawPrefix ?? '') : '',
        suffix,
        ...(regex === undefined ? {} : { regex }),
        namesTests,
        isDir: false,
        isTree: false,
        isDoubleStar,
        hasSlash,
      })
    } else {
      const regex = compileGlobRegExp(p)
      out.push({
        why,
        pattern: p,
        prefix: '',
        suffix: '',
        ...(regex === undefined ? {} : { regex }),
        namesTests,
        isDir: false,
        isTree: false,
        isDoubleStar: false,
        hasSlash,
      })
    }
  }
  return out
}

const matchesGlob = (glob: CompiledGlob, target: string): boolean => {
  if (glob.isDir) return target.startsWith(glob.pattern)
  if (glob.isTree) return target === glob.prefix || target.startsWith(`${glob.prefix}/`)
  if (glob.isDoubleStar) {
    if (!target.startsWith(glob.prefix)) return false
    const rem = target.slice(glob.prefix.length)
    if (glob.suffix === '') return true
    if (
      glob.regex !== undefined &&
      (glob.regex.test(rem) || glob.regex.test(posix.basename(rem)))
    ) {
      return true
    }
    return rem.endsWith(`/${glob.suffix}`) || rem === glob.suffix
  }
  if (glob.regex === undefined) return false
  if (glob.regex.test(target)) return true
  if (!glob.hasSlash) return glob.regex.test(posix.basename(target))
  return false
}

const loadCriticalPathGlobs = (rulesPath: string): string[] => {
  let fd: number
  try {
    fd = openSync(rulesPath, 'r')
  } catch {
    return []
  }
  try {
    const buf = Buffer.alloc(MAX_RULES_BYTES + 1)
    let offset = 0
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, null)
      if (n <= 0) break
      offset += n
    }
    if (offset > MAX_RULES_BYTES) return []
    const parsed: unknown = JSON.parse(buf.subarray(0, offset).toString('utf8'))
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'critical_paths' in parsed &&
      Array.isArray(parsed.critical_paths)
    ) {
      return parsed.critical_paths.filter((item): item is string => typeof item === 'string')
    }
    return []
  } catch {
    return []
  } finally {
    closeSync(fd)
  }
}

const firstContained = (value: string, subs: readonly string[]): string => {
  for (const sub of subs) {
    if (value.includes(sub)) return sub
  }
  return ''
}

const inPath = (sub: string): string => `path has "${sub.replace(/\/$/, '')}"`

const contractReason = (clean: string, lower: string, base: string): string => {
  if (clean === 'main.go' || clean === 'Makefile') return 'entry point'
  if (lower.startsWith('.github/workflows/')) return 'CI workflow'
  if (base.includes('openapi') || base.includes('swagger')) return 'API spec'
  for (const dir of ['cmd/', 'api/', 'proto/']) {
    if (lower.startsWith(dir)) return `under ${dir}`
  }
  return ''
}

const classifyPath = (filePath: string, configured: readonly CompiledGlob[]): Risk[] => {
  const clean = normalizeRelPath(filePath)
  const lower = clean.toLowerCase()
  const base = posix.basename(lower)
  const isTest =
    base.endsWith('_test.go') ||
    base.includes('.test.') ||
    base.includes('.spec.') ||
    lower.startsWith('tests/') ||
    lower.startsWith('test/')

  const risks: Risk[] = []
  for (const glob of configured) {
    if (isTest && !glob.namesTests) continue
    if (matchesGlob(glob, clean)) {
      risks.push({ tag: 'critical-path', why: glob.why })
      break
    }
  }

  if (DEPENDENCY_FILES.has(base) || (base.startsWith('requirements') && base.endsWith('.txt'))) {
    risks.push({ tag: 'dependency', why: 'manifest' })
  }
  if (isTest) return risks

  if (base === 'security.md') {
    risks.push({ tag: 'security', why: 'security policy' })
  } else {
    const secSub = firstContained(lower, [
      'auth',
      'security',
      'crypto',
      'token',
      'perm',
      'policy',
      'sandbox',
      'gate',
    ])
    if (secSub !== '') risks.push({ tag: 'security', why: inPath(secSub) })
  }

  if (base.endsWith('.sql')) {
    risks.push({ tag: 'persistence', why: 'SQL file' })
  } else {
    const persistSub = firstContained(lower, ['schema', 'migrat', 'persist', 'storage', 'store/'])
    if (persistSub !== '') risks.push({ tag: 'persistence', why: inPath(persistSub) })
  }

  const contractWhy = contractReason(clean, lower, base)
  if (contractWhy !== '') risks.push({ tag: 'contract', why: contractWhy })
  return risks
}

export function classifyDiffFiles(cwd: string, files: readonly DiffFile[]): DiffFile[] {
  if (files.length === 0) return []
  const configured =
    cwd === ''
      ? []
      : compileCriticalGlobs(
          loadCriticalPathGlobs(join(cwd, 'docs', 'agents', 'review-rules.json'))
        )
  return files.map(file => {
    const risks = classifyPath(file.path, configured)
    return {
      ...file,
      risks,
      critical: risks.length > 0,
    }
  })
}
