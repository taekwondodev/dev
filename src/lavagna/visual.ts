import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants as fsConstants,
  type Dirent,
  type Stats,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from 'node:fs'
import { basename, extname, isAbsolute, join, posix, relative, resolve } from 'node:path'
import type { FrameBundle, VisualAsset, VisualItem } from './types.ts'

export const MAX_VISUAL_BYTES = 16 * 1024 * 1024
export const MAX_BUNDLE_BYTES = 16 * 1024 * 1024
export const MAX_BUNDLE_FILE_COUNT = 64

const ALLOWED_BUNDLE_TYPES = new Map<string, string>([
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
])

const IMAGE_MIME_BY_EXT = new Map<string, string>([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
])

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff])
const GIF87_MAGIC = Buffer.from('GIF87a', 'ascii')
const GIF89_MAGIC = Buffer.from('GIF89a', 'ascii')
const RIFF_MAGIC = Buffer.from('RIFF', 'ascii')
const WEBP_MAGIC = Buffer.from('WEBP', 'ascii')

const detectImageMime = (buf: Buffer): string | undefined => {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) return 'image/png'
  if (buf.length >= 3 && buf.subarray(0, 3).equals(JPEG_MAGIC)) return 'image/jpeg'
  if (
    buf.length >= 6 &&
    (buf.subarray(0, 6).equals(GIF87_MAGIC) || buf.subarray(0, 6).equals(GIF89_MAGIC))
  ) {
    return 'image/gif'
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).equals(RIFF_MAGIC) &&
    buf.subarray(8, 12).equals(WEBP_MAGIC)
  ) {
    return 'image/webp'
  }
  return undefined
}

const displayPath = (cwd: string, absPath: string): string => {
  const rel = relative(cwd, absPath)
  if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) {
    return rel.replaceAll('\\', '/')
  }
  return absPath
}

const encodePathSegments = (relPath: string): string =>
  relPath
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/')

export function isVisualPath(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase()
  return ext === '.svg' || ext === '.html' || ext === '.htm' || IMAGE_MIME_BY_EXT.has(ext)
}

export interface LoadedVisuals {
  readonly visuals: VisualItem[]
  readonly assets: Map<string, VisualAsset>
  readonly frames: Map<string, FrameBundle>
}

interface TargetSpec {
  readonly abs: string
  readonly disp: string
  readonly info: Stats
  readonly isVariantDir: boolean
  group: string
}

interface DirOption {
  readonly name: string
  readonly fullPath: string
  readonly kind: 'html' | 'image' | 'bundle'
}

const lstatIfExists = (filePath: string): Stats | undefined => {
  try {
    return lstatSync(filePath)
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    if (code === 'ENOENT') return undefined
    throw error
  }
}

export function loadVisualTargets(targets: readonly string[], cwd: string): LoadedVisuals {
  const visuals: VisualItem[] = []
  const assets = new Map<string, VisualAsset>()
  const frames = new Map<string, FrameBundle>()
  let nextId = 1

  const addImageOrSvg = (absPath: string, displayName: string, group: string): void => {
    const info = lstatSync(absPath)
    if (!info.isFile()) {
      throw new Error(`visual "${displayName}" must be a regular file`)
    }
    if (info.size > MAX_VISUAL_BYTES) {
      throw new Error(`visual "${displayName}" exceeds ${MAX_VISUAL_BYTES} bytes`)
    }
    const ext = extname(absPath).toLowerCase()
    let kind: 'image' | 'svg' = 'image'
    let contentType: string
    if (ext === '.svg') {
      kind = 'svg'
      contentType = 'image/svg+xml'
    } else {
      const want = IMAGE_MIME_BY_EXT.get(ext)
      if (want === undefined) {
        throw new Error(`visual "${displayName}" is not a valid PNG, JPEG, WebP, GIF, or SVG`)
      }
      const head = Buffer.alloc(16)
      const fd = openSync(absPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
      let bytesRead = 0
      try {
        bytesRead = readSync(fd, head, 0, 16, 0)
      } finally {
        closeSync(fd)
      }
      const detected = detectImageMime(head.subarray(0, bytesRead))
      if (detected !== want) {
        throw new Error(`visual "${displayName}" is not a valid PNG, JPEG, WebP, GIF, or SVG`)
      }
      contentType = detected
    }
    const id = `v-${nextId}`
    nextId += 1
    assets.set(id, { path: absPath, contentType })
    const item: {
      id: string
      name: string
      path: string
      kind: 'image' | 'svg'
      url: string
      group?: string
    } = {
      id,
      name: basename(displayName),
      path: displayName,
      kind,
      url: `visual/${id}`,
    }
    if (group !== '') item.group = group
    visuals.push(item)
  }

  const addSingleHtml = (absPath: string, displayName: string, group: string): void => {
    const info = lstatSync(absPath)
    if (!info.isFile()) {
      throw new Error(`visual "${displayName}" must be a regular file`)
    }
    if (info.size > MAX_VISUAL_BYTES) {
      throw new Error(`visual "${displayName}" exceeds ${MAX_VISUAL_BYTES} bytes`)
    }
    const data = readFileSync(absPath)
    const entry = basename(absPath)
    const id = `v-${nextId}`
    nextId += 1
    const key = randomBytes(16).toString('hex')
    const files = new Map<string, VisualAsset>([
      [entry, { path: absPath, contentType: 'text/html; charset=utf-8', data }],
    ])
    frames.set(id, { key, entry, files })
    const item: {
      id: string
      name: string
      path: string
      kind: 'html'
      url: string
      frameUrl: string
      group?: string
    } = {
      id,
      name: entry,
      path: displayName,
      kind: 'html',
      url: '',
      frameUrl: `/f/${key}/${encodePathSegments(entry)}`,
    }
    if (group !== '') item.group = group
    visuals.push(item)
  }

  const addHtmlBundle = (
    dir: string,
    entryRel: string,
    displayName: string,
    group: string
  ): void => {
    const files = new Map<string, VisualAsset>()
    let totalBytes = 0

    const walk = (currentDir: string): void => {
      const entries: Dirent[] = readdirSync(currentDir, { withFileTypes: true })
      for (const entry of entries) {
        const fullPath = join(currentDir, entry.name)
        if (entry.isSymbolicLink()) {
          throw new Error(`symlinks are not allowed in visual bundle "${displayName}"`)
        }
        if (entry.isDirectory()) {
          if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
          walk(fullPath)
          continue
        }
        if (!entry.isFile()) continue
        const ext = extname(fullPath).toLowerCase()
        const contentType = ALLOWED_BUNDLE_TYPES.get(ext)
        if (contentType === undefined) continue
        if (files.size >= MAX_BUNDLE_FILE_COUNT) {
          throw new Error(`visual bundle "${displayName}" exceeds ${MAX_BUNDLE_FILE_COUNT} files`)
        }
        const info = lstatSync(fullPath)
        totalBytes += info.size
        if (totalBytes > MAX_BUNDLE_BYTES) {
          throw new Error(`visual bundle "${displayName}" exceeds ${MAX_BUNDLE_BYTES} bytes`)
        }
        const data = readFileSync(fullPath)
        const rel = posix.normalize(relative(dir, fullPath).replaceAll('\\', '/'))
        files.set(rel, { path: fullPath, contentType, data })
      }
    }

    walk(dir)
    if (!files.has(entryRel)) {
      throw new Error(`entry file "${entryRel}" not found in "${displayName}"`)
    }
    const id = `v-${nextId}`
    nextId += 1
    const key = randomBytes(16).toString('hex')
    frames.set(id, { key, entry: entryRel, files })
    const item: {
      id: string
      name: string
      path: string
      kind: 'html'
      url: string
      frameUrl: string
      group?: string
    } = {
      id,
      name: basename(displayName),
      path: displayName,
      kind: 'html',
      url: '',
      frameUrl: `/f/${key}/${encodePathSegments(entryRel)}`,
    }
    if (group !== '') item.group = group
    visuals.push(item)
  }

  const specs: TargetSpec[] = []
  let variantDirCount = 0
  const baseCounts = new Map<string, number>()

  for (const target of targets) {
    const abs = isAbsolute(target) ? target : resolve(cwd, target)
    const info = lstatSync(abs)
    const disp = displayPath(cwd, abs)
    if (info.isSymbolicLink()) {
      throw new Error(`symlinks are not allowed as visual targets: "${disp}"`)
    }
    let isVariantDir = false
    if (info.isDirectory()) {
      const idx = lstatIfExists(join(abs, 'index.html'))
      if (idx === undefined || !idx.isFile()) {
        isVariantDir = true
        variantDirCount += 1
        const name = basename(abs)
        baseCounts.set(name, (baseCounts.get(name) ?? 0) + 1)
      }
    }
    specs.push({ abs, disp, info, isVariantDir, group: '' })
  }

  if (variantDirCount >= 2) {
    const usedGroups = new Set<string>()
    for (const spec of specs) {
      if (!spec.isVariantDir) continue
      const base = basename(spec.abs)
      let name =
        base === '.' || base === '/' || (baseCounts.get(base) ?? 0) > 1
          ? spec.disp.replaceAll('\\', '/')
          : base
      if (usedGroups.has(name)) {
        const prefix = name
        let n = 2
        while (usedGroups.has(name)) {
          name = `${prefix}#${n}`
          n += 1
        }
      }
      spec.group = name
      usedGroups.add(name)
    }
    let looseGroup = 'Other'
    while (usedGroups.has(looseGroup)) looseGroup += '+'
    for (const spec of specs) {
      if (!spec.isVariantDir) spec.group = looseGroup
    }
  }

  for (const spec of specs) {
    if (spec.info.isDirectory()) {
      if (!spec.isVariantDir) {
        addHtmlBundle(spec.abs, 'index.html', spec.disp, spec.group)
        continue
      }
      const entries: Dirent[] = readdirSync(spec.abs, { withFileTypes: true })
      const found: DirOption[] = []
      for (const entry of entries) {
        const { name } = entry
        if (name.startsWith('.') || name === 'node_modules') continue
        const fullPath = join(spec.abs, name)
        if (entry.isSymbolicLink()) {
          throw new Error(`symlinks are not allowed in visual directory "${spec.disp}"`)
        }
        if (entry.isDirectory()) {
          const idx = lstatIfExists(join(fullPath, 'index.html'))
          if (idx !== undefined && idx.isSymbolicLink()) {
            throw new Error(`symlinks are not allowed in visual directory "${spec.disp}"`)
          }
          if (idx !== undefined && idx.isFile()) {
            found.push({ name, fullPath, kind: 'bundle' })
          }
          continue
        }
        const ext = extname(name).toLowerCase()
        if (ext === '.html' || ext === '.htm') {
          found.push({ name, fullPath, kind: 'html' })
        } else if (ext === '.svg' || IMAGE_MIME_BY_EXT.has(ext)) {
          found.push({ name, fullPath, kind: 'image' })
        }
      }
      found.sort((a, b) => a.name.localeCompare(b.name))
      if (found.length === 0) {
        throw new Error(
          `directory "${spec.disp}" contains no index.html, HTML files, images, or SVGs`
        )
      }
      for (const opt of found) {
        const optDisp = displayPath(cwd, opt.fullPath)
        if (opt.kind === 'bundle') addHtmlBundle(opt.fullPath, 'index.html', optDisp, spec.group)
        else if (opt.kind === 'html') addSingleHtml(opt.fullPath, optDisp, spec.group)
        else addImageOrSvg(opt.fullPath, optDisp, spec.group)
      }
      continue
    }

    const ext = extname(spec.abs).toLowerCase()
    if (ext === '.html' || ext === '.htm') addSingleHtml(spec.abs, spec.disp, spec.group)
    else addImageOrSvg(spec.abs, spec.disp, spec.group)
  }

  if (visuals.length === 0) {
    throw new Error('no visual artifacts loaded')
  }
  return { visuals, assets, frames }
}
