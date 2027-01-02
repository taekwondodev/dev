import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import { INSTALLATION_ROOT } from '../core/installation-root.ts'
import type { TerminalModule } from '../core/terminal-module.ts'
import { isObject } from './shared.ts'

const DEFAULT_LOGO_PATH = join(INSTALLATION_ROOT, 'src', 'ui', 'assets', 'logo.png')
const HEADER_PAD_X = 1
const HEADER_PAD = ' '.repeat(HEADER_PAD_X)
const LOGO_ROWS = 4
const LOGO_MAX_WIDTH = 16
const LOGO_GAP = 2
const MIN_TEXT_COLUMNS = 20
const PROFILE_COLOR = 'syntaxNumber'
const HINTS_WIDTH = 30
const NON_PRINTABLE_ASCII = /[^\x20-\x7e]/

interface LogoAsset {
  readonly base64: string
  readonly size: {
    readonly widthPx: number
    readonly heightPx: number
  }
}

interface HeaderTextCache {
  readonly line0: string
  readonly line1: string
  readonly width0: number
  readonly width1: number
}

interface ImageCache {
  readonly widthPx: number
  readonly heightPx: number
  readonly sequence: string
  readonly indent: number
  readonly pad: string
  readonly top: number
  readonly totalRows: number
}

interface RenderCache {
  readonly width: number
  readonly images: string | null
  readonly widthPx: number
  readonly heightPx: number
  readonly lines: string[]
}

const devProfile = (ctx: ExtensionContext): string | undefined => {
  const entries = ctx.sessionManager.getEntries()
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry?.type === 'custom' && entry.customType === 'dev/profile') {
      if (isObject(entry.data) && typeof entry.data.profile === 'string') return entry.data.profile
      return undefined
    }
  }
  return undefined
}

const buildText = (
  theme: Theme,
  profile: string | undefined,
  sandboxMode: 'teca' | 'no-sandbox' | 'broad-root' | undefined
): HeaderTextCache => {
  const dim = (value: string): string => theme.fg('dim', value)
  const muted = (value: string): string => theme.fg('muted', value)
  let sandboxSuffix = ''
  let sandboxWidth = 0
  if (sandboxMode === 'teca') {
    sandboxSuffix = dim(' · teca')
    sandboxWidth = 7
  } else if (sandboxMode === 'broad-root') {
    sandboxSuffix = dim(' · no vm')
    sandboxWidth = 8
  } else if (sandboxMode === 'no-sandbox') {
    sandboxSuffix = dim(' · ') + theme.fg('warning', 'yolo')
    sandboxWidth = 7
  }
  const identity =
    theme.bold(theme.fg('accent', 'dev')) +
    (profile === undefined ? '' : theme.fg(PROFILE_COLOR, ` ${profile}`)) +
    sandboxSuffix
  let identityWidth: number
  if (profile === undefined) identityWidth = 3 + sandboxWidth
  else if (NON_PRINTABLE_ASCII.test(profile)) identityWidth = Number.POSITIVE_INFINITY
  else identityWidth = 4 + profile.length + sandboxWidth

  const bangHint =
    sandboxMode === 'teca' || sandboxMode === 'broad-root' ? muted(' host · ') : muted(' bash · ')
  const hints = dim('/') + muted(' commands · ') + dim('!') + bangHint + dim('/hotkeys')

  return {
    line0: identity,
    line1: hints,
    width0: identityWidth,
    width1: HINTS_WIDTH,
  }
}

const fitLine = (
  tui: TerminalModule,
  line: string,
  lineWidth: number,
  avail: number,
  pad: string
): string => (avail >= lineWidth ? pad + line : pad + tui.truncateToWidth(line, avail))

const renderTextOnly = (tui: TerminalModule, text: HeaderTextCache, width: number): string[] => {
  const padX = width > HEADER_PAD_X * 2 ? HEADER_PAD_X : 0
  const pad = padX > 0 ? HEADER_PAD : ''
  const avail = Math.max(0, width - padX * 2)
  return [
    fitLine(tui, text.line0, text.width0, avail, pad),
    fitLine(tui, text.line1, text.width1, avail, pad),
  ]
}

const createHeaderComponent = (
  theme: Theme,
  tui: TerminalModule,
  profile: string | undefined,
  sandboxMode: 'teca' | 'no-sandbox' | 'broad-root' | undefined,
  loadLogo: () => LogoAsset
) => {
  let imageId: number | undefined
  let imageCache: ImageCache | undefined
  let textCache: HeaderTextCache | undefined
  let cached: RenderCache | undefined

  const render = (
    width: number,
    images: string | null,
    cell: { readonly widthPx: number; readonly heightPx: number }
  ): string[] => {
    textCache ??= buildText(theme, profile, sandboxMode)

    if (images !== 'kitty') return renderTextOnly(tui, textCache, width)

    if (
      imageCache === undefined ||
      imageCache.widthPx !== cell.widthPx ||
      imageCache.heightPx !== cell.heightPx
    ) {
      imageId ??= tui.allocateImageId()
      const asset = loadLogo()
      const image = tui.renderImage(asset.base64, asset.size, {
        maxHeightCells: LOGO_ROWS,
        maxWidthCells: LOGO_MAX_WIDTH,
        moveCursor: false,
        imageId,
      })
      if (image === null) return renderTextOnly(tui, textCache, width)
      const indent = HEADER_PAD_X + image.columns + LOGO_GAP
      const top = Math.max(1, (image.rows - 2) >> 1)
      imageCache = {
        widthPx: cell.widthPx,
        heightPx: cell.heightPx,
        sequence: HEADER_PAD + image.sequence,
        indent,
        pad: ' '.repeat(indent),
        top,
        totalRows: Math.max(image.rows, top + 2),
      }
    }

    const avail = width - imageCache.indent - HEADER_PAD_X
    if (avail < MIN_TEXT_COLUMNS) return renderTextOnly(tui, textCache, width)

    const rowA = fitLine(tui, textCache.line0, textCache.width0, avail, imageCache.pad)
    const rowB = fitLine(tui, textCache.line1, textCache.width1, avail, imageCache.pad)
    if (imageCache.totalRows === 4 && imageCache.top === 1) {
      return [imageCache.sequence, rowA, rowB, '']
    }
    const rows = Array.from<string>({ length: imageCache.totalRows }).fill('')
    rows[0] = imageCache.sequence
    rows[imageCache.top] = rowA
    rows[imageCache.top + 1] = rowB
    return rows
  }

  return {
    render: (width: number): string[] => {
      const { images } = tui.getCapabilities()
      const cell = tui.getCellDimensions()
      if (
        cached === undefined ||
        cached.width !== width ||
        cached.images !== images ||
        cached.widthPx !== cell.widthPx ||
        cached.heightPx !== cell.heightPx
      ) {
        cached = {
          width,
          images,
          widthPx: cell.widthPx,
          heightPx: cell.heightPx,
          lines: render(width, images, cell),
        }
      }
      return cached.lines
    },
    invalidate: (): void => {
      cached = undefined
      textCache = undefined
    },
  }
}

export interface HeaderExtensionOptions {
  readonly terminalModule: () => TerminalModule | undefined
  readonly logoPath?: string
  readonly sandboxMode?: 'teca' | 'no-sandbox' | 'broad-root'
}

export const createHeaderExtension = (options: HeaderExtensionOptions) => {
  const logoPath = options.logoPath ?? DEFAULT_LOGO_PATH
  let logo: LogoAsset | undefined

  const loadLogo = (): LogoAsset => {
    if (logo === undefined) {
      const buffer = readFileSync(logoPath)
      logo = {
        base64: buffer.toString('base64'),
        size: {
          widthPx: buffer.readUInt32BE(16),
          heightPx: buffer.readUInt32BE(20),
        },
      }
    }
    return logo
  }

  return (pi: ExtensionAPI): void => {
    pi.on('session_start', (_event, ctx) => {
      if (ctx.mode !== 'tui') return
      const tui = options.terminalModule()
      if (tui === undefined) return
      const profile = devProfile(ctx)
      ctx.ui.setHeader((_tui, theme) =>
        createHeaderComponent(theme, tui, profile, options.sandboxMode, loadLogo)
      )
    })
  }
}
