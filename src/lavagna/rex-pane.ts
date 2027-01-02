import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, statSync } from 'node:fs'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import { lavagnaPanePath } from '../core/native.ts'

const ID_PATTERN = /^(session|block|window|client):[0-9a-zA-Z-]{8,64}$/
const PAGE_PATH_PATTERN = /^\/s\/[0-9a-f]{64}\/$/

const isExecutableFile = (filePath: string): boolean => {
  if (!isAbsolute(filePath) || filePath.includes('\0')) return false
  try {
    const info = statSync(filePath)
    if (!info.isFile()) return false
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

const lookPath = (pathEnv: string, name: string): string | undefined => {
  for (const dir of pathEnv.split(delimiter)) {
    if (!isAbsolute(dir)) continue
    const candidate = join(dir, name)
    if (isExecutableFile(candidate)) return candidate
  }
  return undefined
}

const isCustomBrowser = (browser: string): boolean => {
  const fields = browser.trim().split(/\s+/).filter(Boolean)
  if (fields.length === 0) return false
  const [first, second] = fields
  if (fields.length === 1 && basename(first ?? '') === 'rex-open') return false
  if (fields.length === 2 && basename(first ?? '') === 'rex' && second === 'open') return false
  return true
}

const validateLoopbackUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl)
    if (
      parsed.protocol !== 'http:' ||
      parsed.hostname !== '127.0.0.1' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.search !== '' ||
      parsed.hash !== '' ||
      !PAGE_PATH_PATTERN.test(parsed.pathname)
    ) {
      return false
    }
    const port = Number.parseInt(parsed.port, 10)
    return Number.isInteger(port) && port >= 1 && port <= 65535
  } catch {
    return false
  }
}

interface RexContext {
  readonly rex: string
  readonly server: string
  readonly anchor: string
  readonly pane: string
}

const captureRexContext = (): RexContext | undefined => {
  if (isCustomBrowser(process.env.BROWSER ?? '')) return undefined
  const server = process.env.REX_SERVER ?? ''
  const anchor = process.env.REX_BLOCK ?? ''
  if (!anchor.startsWith('block:') || !ID_PATTERN.test(anchor)) return undefined
  let parsedServer: URL
  try {
    parsedServer = new URL(server)
  } catch {
    return undefined
  }
  if (
    parsedServer.protocol !== 'unix:' ||
    parsedServer.hostname !== '' ||
    parsedServer.username !== '' ||
    parsedServer.search !== '' ||
    parsedServer.hash !== '' ||
    !isAbsolute(parsedServer.pathname) ||
    parsedServer.pathname.includes('\0')
  ) {
    return undefined
  }
  const binDir = process.env.REX_BIN_DIR ?? ''
  const rex =
    (binDir !== '' && isExecutableFile(join(binDir, 'rex')) ? join(binDir, 'rex') : undefined) ??
    lookPath(process.env.PATH ?? '', 'rex')
  if (rex === undefined) return undefined
  if (!isExecutableFile(lavagnaPanePath)) return undefined
  return { rex, server, anchor, pane: lavagnaPanePath }
}

const panelLabel = (pageUrl: string): string =>
  `lavagna-${createHash('sha256').update(pageUrl).digest('hex').slice(0, 16)}`

const runRex = (
  ctx: RexContext,
  args: readonly string[]
): { readonly ok: boolean; readonly stdout: string } => {
  const base = ['--server', ctx.server, '--autostart=false', '--timeout', '3s']
  const res = spawnSync(ctx.rex, [...base, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (res.error !== undefined || res.status !== 0) {
    return { ok: false, stdout: '' }
  }
  return { ok: true, stdout: res.stdout ?? '' }
}

export interface LavagnaPaneOptions {
  readonly title?: string
  readonly noOsc7501?: boolean
  readonly signal?: AbortSignal
}

export interface LavagnaPaneHandle {
  readonly mode: 'rex' | 'browser'
  readonly close: () => Promise<void>
  readonly exited: Promise<void>
}

export async function openLavagnaPane(
  url: string,
  options?: LavagnaPaneOptions
): Promise<LavagnaPaneHandle> {
  if (!validateLoopbackUrl(url)) {
    throw new Error('lavagna pane requires a valid loopback session URL')
  }

  const rexCtx = captureRexContext()
  if (rexCtx !== undefined) {
    const label = panelLabel(url)
    const paneArgs = [rexCtx.pane, url]
    if (options?.title !== undefined && options.title !== '') {
      paneArgs.push('--title', options.title)
    }
    if (options?.noOsc7501 === true) paneArgs.push('--no-osc7501')

    const splitRes = runRex(rexCtx, [
      'split',
      '-s',
      rexCtx.anchor,
      '-b',
      rexCtx.anchor,
      '--split=right',
      '--ratio',
      '55',
      '--label',
      label,
      '--focus=true',
      '--shell=none',
      '--json',
      '--',
      ...paneArgs,
    ])

    let blockId: string | undefined
    if (splitRes.ok) {
      try {
        const parsed: unknown = JSON.parse(splitRes.stdout)
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          'block_ids' in parsed &&
          Array.isArray(parsed.block_ids) &&
          typeof parsed.block_ids[0] === 'string'
        ) {
          blockId = parsed.block_ids[0]
        }
      } catch {
        blockId = undefined
      }
    }

    if (blockId !== undefined && ID_PATTERN.test(blockId)) {
      let closed = false
      const waiter = spawn(
        rexCtx.rex,
        ['--server', rexCtx.server, '--autostart=false', 'wait', '-s', rexCtx.anchor, blockId],
        { stdio: 'ignore' }
      )
      waiter.unref()

      let resolveExited!: () => void
      const exited = new Promise<void>(res => {
        resolveExited = res
      })

      const finish = (): void => {
        resolveExited()
      }

      waiter.once('exit', () => {
        closed = true
        finish()
      })
      waiter.once('error', () => {
        closed = true
        finish()
      })

      const close = (): Promise<void> => {
        if (!closed) {
          closed = true
          runRex(rexCtx, ['block', 'close', '-s', rexCtx.anchor, blockId])
        }
        try {
          waiter.kill('SIGTERM')
        } catch {}
        finish()
        return Promise.resolve()
      }

      if (options?.signal !== undefined) {
        if (options.signal.aborted) {
          await close()
        } else {
          options.signal.addEventListener(
            'abort',
            () => {
              void close()
            },
            { once: true }
          )
        }
      }

      return { mode: 'rex', close, exited }
    }
  }

  const child = spawn('open', [url], {
    stdio: 'ignore',
    detached: true,
  })
  child.unref()
  const exited = new Promise<void>(res => {
    child.once('exit', () => res())
    child.once('error', () => res())
  })
  return {
    mode: 'browser',
    close: () => Promise.resolve(),
    exited,
  }
}
