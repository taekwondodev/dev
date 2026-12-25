import type {
  AssistantMessageComponent as PiAssistantMessageComponent,
  Theme,
} from '@earendil-works/pi-coding-agent'
import type { PiApi } from '../../core/pi-runtime.ts'
import type { TerminalModule } from '../../core/terminal-module.ts'

interface AssistantInternals {
  readonly lastMessage?: { readonly stopReason?: string }
  readonly hasToolCalls: boolean
  readonly isStreaming: boolean
}

const ORIGINAL_RENDER = Symbol.for('dev:hush:final-reply-background')
const SATURATION = 0.08
const LIGHTNESS_LIFT = 0.03
const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)
const OSC_133_PREFIX = `${ESC}]133;`
const CSI_PREFIX = `${ESC}[`
const BG_RESET_SUFFIX = `${ESC}[49m`

type Prototype = typeof PiAssistantMessageComponent.prototype & {
  [ORIGINAL_RENDER]?: (width: number) => readonly string[]
}

interface CachedFinalReply {
  readonly source: readonly string[]
  readonly width: number
  readonly bg: string
  readonly lines: string[]
}

let cachedBg:
  | {
      readonly userMessageBg: Theme['colors']['userMessageBg']
      readonly appearance: Theme['appearance']
      readonly colorMode: ReturnType<Theme['getColorMode']>
      readonly ansi: string
    }
  | undefined

const finalReplyBackground = (tui: TerminalModule, theme: Theme): string => {
  const { userMessageBg } = theme.colors
  const { appearance } = theme
  const colorMode = theme.getColorMode()
  if (
    cachedBg !== undefined &&
    cachedBg.userMessageBg === userMessageBg &&
    cachedBg.appearance === appearance &&
    cachedBg.colorMode === colorMode
  ) {
    return cachedBg.ansi
  }
  const { h, l } = tui.colorToOkhsl(userMessageBg)
  const lift = appearance === 'dark' ? LIGHTNESS_LIFT : -LIGHTNESS_LIFT
  const ansi = tui.backgroundAnsi(tui.okhslColor(h, SATURATION, l + lift), colorMode)
  cachedBg = { userMessageBg, appearance, colorMode, ansi }
  return ansi
}

const leadingZoneMarkersEnd = (line: string): number => {
  let cursor = 0
  while (line.startsWith(OSC_133_PREFIX, cursor)) {
    const kind = line.charAt(cursor + OSC_133_PREFIX.length)
    if (kind !== 'A' && kind !== 'B' && kind !== 'C') break
    const afterKind = cursor + OSC_133_PREFIX.length + 1
    if (line.charAt(afterKind) === BEL) {
      cursor = afterKind + 1
      continue
    }
    if (line.charAt(afterKind) === ESC && line.charAt(afterKind + 1) === '\\') {
      cursor = afterKind + 2
      continue
    }
    break
  }
  return cursor
}

const reopenBackgroundAfterResets = (padded: string, bg: string): string => {
  if (!padded.includes(CSI_PREFIX)) return padded
  let out = ''
  let cursor = 0
  while (cursor < padded.length) {
    const hit = padded.indexOf(CSI_PREFIX, cursor)
    if (hit === -1) {
      out += padded.slice(cursor)
      break
    }
    const bodyStart = hit + 2
    if (padded.charAt(bodyStart) === 'm') {
      out += `${padded.slice(cursor, bodyStart + 1)}${bg}`
      cursor = bodyStart + 1
      continue
    }
    if (padded.charAt(bodyStart) === '0' && padded.charAt(bodyStart + 1) === 'm') {
      out += `${padded.slice(cursor, bodyStart + 2)}${bg}`
      cursor = bodyStart + 2
      continue
    }
    if (
      padded.charAt(bodyStart) === '4' &&
      padded.charAt(bodyStart + 1) === '9' &&
      padded.charAt(bodyStart + 2) === 'm'
    ) {
      out += `${padded.slice(cursor, bodyStart + 3)}${bg}`
      cursor = bodyStart + 3
      continue
    }
    out += padded.slice(cursor, bodyStart)
    cursor = bodyStart
  }
  return out
}

const withBackground = (tui: TerminalModule, line: string, width: number, bg: string): string => {
  const markersEnd = leadingZoneMarkersEnd(line)
  const markers = markersEnd > 0 ? line.slice(0, markersEnd) : ''
  const body = markersEnd > 0 ? line.slice(markersEnd) : line
  const padCount = width - tui.visibleWidth(body)
  const padded = padCount > 0 ? body + ' '.repeat(padCount) : body
  const painted = reopenBackgroundAfterResets(padded, bg)
  return `${markers}${bg}${painted}${BG_RESET_SUFFIX}`
}

export const installFinalReplyBackground = (
  api: Pick<PiApi, 'AssistantMessageComponent'>,
  tui: TerminalModule,
  currentTheme: () => Theme | undefined
): void => {
  const prototype = api.AssistantMessageComponent?.prototype as Prototype | undefined
  const original = prototype?.[ORIGINAL_RENDER] ?? prototype?.render
  if (prototype === undefined || typeof original !== 'function') {
    throw new Error('Hush requires Pi AssistantMessageComponent.render')
  }
  const cache = new WeakMap<PiAssistantMessageComponent, CachedFinalReply>()
  prototype[ORIGINAL_RENDER] = original
  prototype.render = function (
    this: PiAssistantMessageComponent,
    width: number
  ): readonly string[] {
    const lines = original.call(this, width)
    const state = this as unknown as AssistantInternals
    const isFinal =
      !state.isStreaming && !state.hasToolCalls && state.lastMessage?.stopReason === 'stop'
    const theme = isFinal && lines.length > 0 ? currentTheme() : undefined
    if (theme === undefined) return lines

    const bg = finalReplyBackground(tui, theme)
    const cached = cache.get(this)
    if (
      cached !== undefined &&
      cached.source === lines &&
      cached.width === width &&
      cached.bg === bg
    ) {
      return cached.lines
    }
    const styled = lines.map(line => withBackground(tui, line, width, bg))
    cache.set(this, { source: lines, width, bg, lines: styled })
    return styled
  }
}
