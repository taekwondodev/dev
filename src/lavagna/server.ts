import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { extname, join, posix, resolve, sep } from 'node:path'
import { INSTALLATION_ROOT } from '../core/installation-root.ts'
import type {
  BenchComment,
  DiffComment,
  DocComment,
  FindingDecision,
  FrameBundle,
  LavagnaBundle,
  LavagnaResult,
  VisualPin,
} from './types.ts'

const MAX_SUBMIT_BYTES = 256 * 1024
const MAX_CROP_BYTES = 10 * 1024 * 1024
const MAX_DISK_ASSET_BYTES = 16 * 1024 * 1024
const MAX_CROP_FILES = 16
const SHELL_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const FRAME_CSP =
  "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'"
const VISUAL_CSP = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'"
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const ASSETS_DIR = join(INSTALLATION_ROOT, 'src', 'lavagna', 'assets')
const SHELL_ASSET_CACHE = new Map<string, Buffer>()

const readDiskAssetNoFollow = async (filePath: string): Promise<Buffer> => {
  const handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > MAX_DISK_ASSET_BYTES) {
      throw new Error('invalid visual asset')
    }
    const chunks: Buffer[] = []
    let total = 0
    const chunkSize = 64 * 1024
    while (total <= MAX_DISK_ASSET_BYTES) {
      const toRead = Math.min(chunkSize, MAX_DISK_ASSET_BYTES + 1 - total)
      const buf = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await handle.read(buf, 0, toRead, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > MAX_DISK_ASSET_BYTES) {
        throw new Error('invalid visual asset')
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead))
    }
    return chunks.length === 1 && chunks[0] !== undefined ? chunks[0] : Buffer.concat(chunks, total)
  } finally {
    await handle.close()
  }
}

const readCachedAsset = (absPath: string): Buffer => {
  const cached = SHELL_ASSET_CACHE.get(absPath)
  if (cached !== undefined) return cached
  const data = readFileSync(absPath)
  SHELL_ASSET_CACHE.set(absPath, data)
  return data
}

const SUBMIT_KEYS = new Set([
  'verdict',
  'note',
  'diff',
  'doc',
  'choices',
  'visual',
  'bench',
  'pick',
  'picks',
  'findings',
  'acs',
])

const secretHex = (bytes: number): string => randomBytes(bytes).toString('hex')

const safeEqual = (left: string, right: string): boolean => {
  if (left.length === 0 || left.length !== right.length) return false
  return timingSafeEqual(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'))
}

const safeDecodeURIComponent = (value: string): string | undefined => {
  try {
    return decodeURIComponent(value)
  } catch {
    return undefined
  }
}

const assetContentType = (name: string): string => {
  switch (extname(name).toLowerCase()) {
    case '.css':
      return 'text/css; charset=utf-8'
    case '.js':
      return 'text/javascript; charset=utf-8'
    case '.ttf':
      return 'font/ttf'
    case '.svg':
      return 'image/svg+xml'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    case '.gif':
      return 'image/gif'
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8'
    default:
      return 'text/plain; charset=utf-8'
  }
}

const parseMediaType = (header: string | undefined): string => {
  if (header === undefined) return ''
  const [raw] = header.split(';')
  return (raw ?? '').trim().toLowerCase()
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

class PayloadTooLargeError extends Error {
  constructor() {
    super('payload exceeds limit')
  }
}

const readBody = (req: IncomingMessage, maxBytes: number): Promise<Buffer> =>
  new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const fail = (err: Error): void => {
      if (done) return
      done = true
      rejectBody(err)
    }

    req.on('data', (chunk: Buffer) => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        fail(new PayloadTooLargeError())
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) return
      done = true
      resolveBody(Buffer.concat(chunks))
    })
    req.on('error', err => fail(err))
  })

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
  const encoded = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(encoded)
}

const refuse = (res: ServerResponse, status: number, error: string): void => {
  sendJson(res, status, { error })
}

const isPng = (buf: Buffer): boolean => buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)

interface ParsedSubmit {
  readonly verdict: 'approve' | 'changes' | 'comment'
  readonly note: string
  readonly pick: string
  readonly diff: readonly DiffComment[]
  readonly doc: readonly DocComment[]
  readonly bench: readonly BenchComment[]
  readonly visual: readonly VisualPin[]
  readonly choices?: Readonly<Record<string, string>>
  readonly picks?: Readonly<Record<string, string>>
  readonly findings?: Readonly<Record<string, FindingDecision>>
  readonly acs?: Readonly<Record<string, string>>
}

const parseStringRecord = (raw: unknown): Record<string, string> | undefined => {
  if (!isRecord(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') return undefined
    out[k] = v
  }
  return out
}

const parseFindingRecord = (raw: unknown): Record<string, FindingDecision> | undefined => {
  if (!isRecord(raw)) return undefined
  const out: Record<string, FindingDecision> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!isRecord(v) || typeof v.decision !== 'string') return undefined
    if (
      v.decision !== 'fix' &&
      v.decision !== 'waive' &&
      v.decision !== 'defer' &&
      v.decision !== 'dismiss'
    ) {
      return undefined
    }
    const note = typeof v.note === 'string' ? v.note : undefined
    out[k] = note === undefined ? { decision: v.decision } : { decision: v.decision, note }
  }
  return out
}

const parseSubmitBody = (raw: unknown): ParsedSubmit | undefined => {
  if (!isRecord(raw)) return undefined
  for (const key of Object.keys(raw)) {
    if (!SUBMIT_KEYS.has(key)) return undefined
  }
  const { verdict } = raw
  if (verdict !== 'approve' && verdict !== 'changes' && verdict !== 'comment') return undefined
  const note = typeof raw.note === 'string' ? raw.note : ''
  const pick = typeof raw.pick === 'string' ? raw.pick : ''
  const diff = Array.isArray(raw.diff) ? (raw.diff as DiffComment[]) : []
  const doc = Array.isArray(raw.doc) ? (raw.doc as DocComment[]) : []
  const bench = Array.isArray(raw.bench) ? (raw.bench as BenchComment[]) : []
  const visual = Array.isArray(raw.visual) ? (raw.visual as VisualPin[]) : []
  const choices = raw.choices === undefined ? undefined : parseStringRecord(raw.choices)
  const picks = raw.picks === undefined ? undefined : parseStringRecord(raw.picks)
  const findings = raw.findings === undefined ? undefined : parseFindingRecord(raw.findings)
  const acs = raw.acs === undefined ? undefined : parseStringRecord(raw.acs)
  return { verdict, note, pick, diff, doc, bench, visual, choices, picks, findings, acs }
}

const cleanCommentItem = <T extends { readonly comment: string; readonly tag?: string }>(
  item: T
): T | undefined => {
  const comment = (typeof item.comment === 'string' ? item.comment : '').trim()
  if (comment === '') return undefined
  const next: Record<string, unknown> = { ...item, comment }
  if (next.tag === 'fix' || next.tag === '') delete next.tag
  return next as T
}

const buildCompactResult = (parsed: ParsedSubmit, resolvedVisual: VisualPin[]): LavagnaResult => {
  const result: {
    lavagna: 'review'
    verdict: 'approve' | 'changes' | 'comment'
    note?: string
    diff?: DiffComment[]
    doc?: DocComment[]
    choices?: Record<string, string>
    visual?: VisualPin[]
    bench?: BenchComment[]
    pick?: string
    picks?: Record<string, string>
    findings?: Record<string, FindingDecision>
    acs?: Record<string, string>
  } = {
    lavagna: 'review',
    verdict: parsed.verdict,
  }

  const note = parsed.note.trim()
  if (note !== '') result.note = note
  const pick = parsed.pick.trim()
  if (pick !== '') result.pick = pick

  const diff = parsed.diff
    .map(item => cleanCommentItem(item))
    .filter((item): item is DiffComment => item !== undefined)
  if (diff.length > 0) result.diff = diff

  const doc = parsed.doc
    .map(item => cleanCommentItem(item))
    .filter((item): item is DocComment => item !== undefined)
  if (doc.length > 0) result.doc = doc

  const bench = parsed.bench
    .map(item => cleanCommentItem(item))
    .filter((item): item is BenchComment => item !== undefined)
  if (bench.length > 0) result.bench = bench

  if (parsed.picks !== undefined) {
    const clean: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed.picks)) {
      const ck = k.trim()
      const cv = v.trim()
      if (ck !== '' && cv !== '') clean[ck] = cv
    }
    if (Object.keys(clean).length > 0) result.picks = clean
  }

  if (parsed.choices !== undefined) {
    const clean: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed.choices)) {
      const cv = v.trim()
      if (cv !== '') clean[k] = cv
    }
    if (Object.keys(clean).length > 0) result.choices = clean
  }

  if (resolvedVisual.length > 0) {
    const cleanVisual = resolvedVisual.map(pin => {
      const next: Record<string, unknown> = { ...pin }
      if (next.tag === 'fix' || next.tag === '') delete next.tag
      if (next.crop === '') delete next.crop
      return next as unknown as VisualPin
    })
    result.visual = cleanVisual
  }

  if (parsed.findings !== undefined) {
    const clean: Record<string, FindingDecision> = {}
    for (const [k, v] of Object.entries(parsed.findings)) {
      const fNote = v.note?.trim() ?? ''
      clean[k] = fNote === '' ? { decision: v.decision } : { decision: v.decision, note: fNote }
    }
    if (Object.keys(clean).length > 0) result.findings = clean
  }

  if (parsed.acs !== undefined) {
    const clean: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed.acs)) {
      if (v === 'pass' || v === 'fail' || v === 'na') clean[k] = v
    }
    if (Object.keys(clean).length > 0) result.acs = clean
  }

  return result
}

const findFrame = (
  frames: ReadonlyMap<string, FrameBundle>,
  key: string
): FrameBundle | undefined => {
  for (const candidate of frames.values()) {
    if (safeEqual(candidate.key, key)) return candidate
  }
  return undefined
}

const safeRemoveDir = (dir: string): void => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    return
  }
}

const safeUnlink = (filePath: string): void => {
  try {
    unlinkSync(filePath)
  } catch {
    return
  }
}

export interface LavagnaServerHandle {
  readonly url: string
  readonly token: string
  readonly waitResult: (signal?: AbortSignal) => Promise<LavagnaResult>
  readonly close: () => Promise<void>
}

export interface LavagnaServerOptions {
  readonly cropRootDir?: string
}

export function startLavagnaServer(
  bundle: LavagnaBundle,
  options?: LavagnaServerOptions
): Promise<LavagnaServerHandle> {
  const cap = secretHex(32)
  const token = secretHex(16)
  const cropRoot = options?.cropRootDir ?? tmpdir()
  const crops = new Map<string, string>()
  let host = ''
  let cropDir: string | undefined
  let cropCount = 0
  let cachedDataRaw: Buffer | undefined
  let done = false
  let settled = false
  let resolveResult!: (value: LavagnaResult) => void

  const resultPromise = new Promise<LavagnaResult>(res => {
    resolveResult = res
  })

  const finish = (value: LavagnaResult): void => {
    if (settled) return
    settled = true
    resolveResult(value)
  }

  const cleanupAllCrops = (): void => {
    if (cropDir !== undefined) {
      const dir = cropDir
      cropDir = undefined
      safeRemoveDir(dir)
    }
  }

  const cancelFromSignal = (): void => {
    if (!done) {
      done = true
      cleanupAllCrops()
      finish({ lavagna: 'cancel' })
    }
  }

  const waitResult = (signal?: AbortSignal): Promise<LavagnaResult> => {
    if (signal === undefined) return resultPromise
    if (signal.aborted) {
      cancelFromSignal()
      return resultPromise
    }
    return new Promise(resolveWait => {
      signal.addEventListener('abort', cancelFromSignal, { once: true })
      void resultPromise.then(value => {
        signal.removeEventListener('abort', cancelFromSignal)
        resolveWait(value)
      })
    })
  }

  const checkFromPage = (
    req: IncomingMessage,
    res: ServerResponse,
    expectedMediaType: string
  ): boolean => {
    if (req.headers.origin !== `http://${host}`) {
      refuse(res, 403, 'origin')
      return false
    }
    const reqToken = req.headers['lavagna-token']
    if (typeof reqToken !== 'string' || !safeEqual(reqToken, token)) {
      refuse(res, 403, 'token')
      return false
    }
    if (
      expectedMediaType !== '' &&
      parseMediaType(req.headers['content-type']) !== expectedMediaType
    ) {
      refuse(res, 415, 'content type')
      return false
    }
    return true
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')

    if (req.headers.host !== host) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('forbidden')
      return
    }

    const rawUrl = req.url ?? '/'
    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawUrl, `http://${host}`)
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('bad request')
      return
    }

    const { pathname } = parsedUrl
    const method = req.method ?? 'GET'

    if (method === 'GET' && pathname.startsWith('/f/')) {
      const rest = pathname.slice(3)
      const slash = rest.indexOf('/')
      if (slash <= 0) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      const key = rest.slice(0, slash)
      const rawFile = safeDecodeURIComponent(rest.slice(slash + 1))
      if (rawFile === undefined) {
        res.writeHead(400)
        res.end('bad request')
        return
      }
      const fb = findFrame(bundle.frames, key)
      if (fb === undefined) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      let name = posix.normalize(`/${rawFile}`).replace(/^\/+/, '')
      if (name === '' || name === '.') name = fb.entry
      const asset = fb.files.get(name)
      if (asset === undefined) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      let { data } = asset
      if (data === undefined) {
        try {
          data = await readDiskAssetNoFollow(asset.path)
        } catch {
          res.writeHead(404)
          res.end('not found')
          return
        }
      }
      res.writeHead(200, {
        'Content-Security-Policy': FRAME_CSP,
        'Content-Type': asset.contentType,
      })
      res.end(data)
      return
    }

    if (!pathname.startsWith('/s/')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('forbidden')
      return
    }

    const afterSession = pathname.slice(3)
    const capSlash = afterSession.indexOf('/')
    if (capSlash <= 0) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('forbidden')
      return
    }

    const reqCap = afterSession.slice(0, capSlash)
    if (!safeEqual(reqCap, cap)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('forbidden')
      return
    }

    const route = afterSession.slice(capSlash)

    if (method === 'GET' && route === '/') {
      try {
        const html = readCachedAsset(join(ASSETS_DIR, 'workbench.html'))
        res.writeHead(200, {
          'Content-Security-Policy': SHELL_CSP,
          'Content-Type': 'text/html; charset=utf-8',
        })
        res.end(html)
      } catch {
        res.writeHead(500)
        res.end('missing workbench.html')
      }
      return
    }

    if (method === 'GET' && route.startsWith('/assets/')) {
      const rel = safeDecodeURIComponent(route.slice('/assets/'.length))
      if (rel === undefined) {
        res.writeHead(400)
        res.end('bad request')
        return
      }
      const normalized = posix.normalize(`/${rel}`).replace(/^\/+/, '')
      const absPath = resolve(ASSETS_DIR, normalized)
      if (!absPath.startsWith(`${ASSETS_DIR}${sep}`)) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      try {
        const data = readCachedAsset(absPath)
        res.writeHead(200, {
          'Cache-Control': 'private, max-age=300',
          'Content-Type': assetContentType(normalized),
        })
        res.end(data)
      } catch {
        res.writeHead(404)
        res.end('not found')
      }
      return
    }

    if (method === 'GET' && route === '/data') {
      cachedDataRaw ??= Buffer.from(JSON.stringify({ token, payload: bundle.payload }), 'utf8')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(cachedDataRaw)
      return
    }

    if (method === 'GET' && route.startsWith('/visual/')) {
      const id = route.slice('/visual/'.length)
      const asset = bundle.assets.get(id)
      if (asset === undefined) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      let { data } = asset
      if (data === undefined) {
        try {
          data = await readDiskAssetNoFollow(asset.path)
        } catch {
          res.writeHead(404)
          res.end('not found')
          return
        }
      }
      res.writeHead(200, {
        'Cache-Control': 'private, max-age=300',
        'Content-Security-Policy': VISUAL_CSP,
        'Content-Type': asset.contentType,
      })
      res.end(data)
      return
    }

    if (method === 'POST' && route === '/crop') {
      if (!checkFromPage(req, res, 'image/png')) return
      let body: Buffer
      try {
        body = await readBody(req, MAX_CROP_BYTES)
      } catch (err) {
        if (err instanceof PayloadTooLargeError) refuse(res, 413, 'crop exceeds limit')
        else refuse(res, 400, 'malformed crop')
        return
      }
      if (!isPng(body)) {
        refuse(res, 415, 'crop must be PNG')
        return
      }
      if (done) {
        refuse(res, 409, 'review already submitted')
        return
      }
      if (cropCount >= MAX_CROP_FILES) {
        refuse(res, 413, 'too many crop images')
        return
      }
      if (cropDir === undefined) {
        try {
          mkdirSync(cropRoot, { recursive: true, mode: 0o700 })
          cropDir = mkdtempSync(join(cropRoot, 'lavagna-crops-'))
          chmodSync(cropDir, 0o700)
        } catch {
          refuse(res, 500, 'cannot create crop directory')
          return
        }
      }
      cropCount += 1
      const id = `pin-${cropCount}`
      const outPath = join(cropDir, `${id}.png`)
      try {
        writeFileSync(outPath, body, { mode: 0o600 })
      } catch {
        refuse(res, 500, 'cannot save crop')
        return
      }
      crops.set(id, outPath)
      sendJson(res, 201, { id })
      return
    }

    if (method === 'POST' && route === '/submit') {
      if (!checkFromPage(req, res, 'application/json')) return
      let body: Buffer
      try {
        body = await readBody(req, MAX_SUBMIT_BYTES)
      } catch (err) {
        if (err instanceof PayloadTooLargeError) refuse(res, 413, 'review payload too large')
        else refuse(res, 400, 'malformed review payload')
        return
      }
      let decoded: unknown
      try {
        decoded = JSON.parse(body.toString('utf8'))
      } catch {
        refuse(res, 400, 'malformed review payload')
        return
      }
      const parsed = parseSubmitBody(decoded)
      if (parsed === undefined) {
        refuse(res, 400, 'invalid review payload')
        return
      }
      if (done) {
        refuse(res, 409, 'already submitted')
        return
      }

      const usedCrops = new Set<string>()
      const resolvedVisual: VisualPin[] = []
      for (const pin of parsed.visual) {
        if (typeof pin.comment !== 'string' || pin.comment.trim() === '') continue
        const cropId = typeof pin.crop === 'string' ? pin.crop : ''
        const cropPath = cropId === '' ? undefined : crops.get(cropId)
        const next: {
          target: string
          x: number
          y: number
          w?: number
          h?: number
          selector?: string
          tag?: string
          comment: string
          crop?: string
        } = {
          target: pin.target,
          x: pin.x,
          y: pin.y,
          comment: pin.comment.trim(),
        }
        if (pin.w !== undefined) next.w = pin.w
        if (pin.h !== undefined) next.h = pin.h
        if (pin.selector !== undefined) next.selector = pin.selector
        if (pin.tag !== undefined) next.tag = pin.tag
        if (cropPath !== undefined) {
          usedCrops.add(cropId)
          next.crop = cropPath
        }
        resolvedVisual.push(next)
      }

      if (usedCrops.size === 0) {
        cleanupAllCrops()
      } else {
        for (const [id, filePath] of crops.entries()) {
          if (!usedCrops.has(id)) safeUnlink(filePath)
        }
      }

      done = true
      const result = buildCompactResult(parsed, resolvedVisual)
      sendJson(res, 200, { ok: true })
      finish(result)
      return
    }

    if (method === 'POST' && route === '/cancel') {
      if (!checkFromPage(req, res, '')) return
      if (done) {
        refuse(res, 409, 'already completed')
        return
      }
      done = true
      cleanupAllCrops()
      sendJson(res, 200, { ok: true })
      finish({ lavagna: 'cancel' })
      return
    }

    res.writeHead(404)
    res.end('not found')
  }

  const server = createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500)
        res.end('internal error')
      }
    })
  })

  return new Promise((resolveStart, rejectStart) => {
    server.once('error', rejectStart)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectStart)
      const addr = server.address() as AddressInfo
      host = `127.0.0.1:${addr.port}`
      const url = `http://${host}/s/${cap}/`

      const close = (): Promise<void> =>
        new Promise(resolveClose => {
          server.close(() => resolveClose())
          server.closeAllConnections?.()
        })

      resolveStart({ url, token, waitResult, close })
    })
  })
}
