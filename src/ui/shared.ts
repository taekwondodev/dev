import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, resolve } from 'node:path'
import { inspectGitDirectory } from '../core/git-discovery.ts'

export type Fields = Record<string, unknown>

export const EXPAND = 'app.tools.expand' as const

export interface Hints {
  readonly keyText: (binding: typeof EXPAND) => string
}

export const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

export const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

export const number = (value: unknown): number | undefined => (finite(value) ? value : undefined)

export const objects = (value: unknown): Fields[] =>
  Array.isArray(value) ? value.filter(isObject) : []

const ONELINE_CONTROL = /\p{Cc}+/gu

const isPlainControl = (code: number): boolean =>
  (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f)

export const plain = (value: string): string => {
  let start = -1
  for (let index = 0; index < value.length; index += 1) {
    if (isPlainControl(value.charCodeAt(index))) {
      start = index
      break
    }
  }
  if (start === -1) return value
  let out = value.slice(0, start)
  let inRun = false
  for (let index = start; index < value.length; index += 1) {
    if (isPlainControl(value.charCodeAt(index))) {
      if (!inRun) {
        out += ' '
        inRun = true
      }
    } else {
      inRun = false
      out += value.charAt(index)
    }
  }
  return out
}

export const oneLine = (value: string): string => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return value.replace(ONELINE_CONTROL, ' ')
    }
  }
  return value
}

const trimTrailingSlashes = (value: string): string => {
  let end = value.length
  while (end > 1 && value.charCodeAt(end - 1) === 47) end -= 1
  return end === value.length ? value : value.slice(0, end)
}

export const shortPath = (path: string, cwd?: string, home = homedir()): string => {
  const cleanPath = trimTrailingSlashes(path)
  if (cwd !== undefined) {
    const cleanCwd = trimTrailingSlashes(cwd)
    if (cleanPath.startsWith(`${cleanCwd}/`)) return cleanPath.slice(cleanCwd.length + 1)
  }
  const cleanHome = trimTrailingSlashes(home)
  if (cleanPath === cleanHome) return '~'
  if (cleanPath.startsWith(`${cleanHome}/`)) return `~${cleanPath.slice(cleanHome.length)}`
  return cleanPath
}

const folderTitle = (cwd: string, home = homedir()): string => {
  const shortened = shortPath(cwd, undefined, home)
  if (shortened === '~' || shortened.startsWith('~/')) return shortened
  const clean = trimTrailingSlashes(cwd)
  return basename(clean) || 'dev'
}

const canonicalDir = (cwd: string): string | undefined => {
  try {
    return realpathSync.native(cwd)
  } catch (cause) {
    return cause instanceof Error ? undefined : undefined
  }
}

export const resolveProjectTitle = (cwd: string, home = homedir()): string => {
  if (cwd === '') return 'dev'
  const resolved = trimTrailingSlashes(resolve(cwd))
  const canonical = canonicalDir(resolved)
  const inspected =
    canonical === undefined
      ? inspectGitDirectory(resolved)
      : inspectGitDirectory(canonical, { canonical: true })
  if (inspected?.kind === 'repo') {
    const commonBase = basename(inspected.commonDir)
    const repoDir = commonBase === '.git' ? dirname(inspected.commonDir) : inspected.root
    return basename(repoDir) || 'dev'
  }
  return folderTitle(resolved, home)
}
