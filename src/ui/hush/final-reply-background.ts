import type {
  AssistantMessageComponent as PiAssistantMessageComponent,
  Theme,
} from '@earendil-works/pi-coding-agent'
import type { PiApi } from '../../core/pi-runtime.ts'
import type { TerminalModule } from '../../core/terminal-module.ts'

const SATURATION = 0.08
const LIGHTNESS_LIFT = 0.03
const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)
const OSC_133_PREFIX = `${ESC}]133;`
const CSI_PREFIX = `${ESC}[`
const BG_RESET_SUFFIX = `${ESC}[49m`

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
  const len = padded.length
  let cursor = padded.indexOf(CSI_PREFIX, 0)
  if (cursor === -1) return padded
  let out = ''
  let lastCopy = 0
  while (cursor !== -1 && cursor < len) {
    const bodyStart = cursor + 2
    const c0 = padded.charCodeAt(bodyStart)
    let resetEnd = -1
    if (c0 === 0x6d) {
      resetEnd = bodyStart + 1
    } else if (c0 === 0x30 && padded.charCodeAt(bodyStart + 1) === 0x6d) {
      resetEnd = bodyStart + 2
    } else if (
      c0 === 0x34 &&
      padded.charCodeAt(bodyStart + 1) === 0x39 &&
      padded.charCodeAt(bodyStart + 2) === 0x6d
    ) {
      resetEnd = bodyStart + 3
    }
    if (resetEnd === -1) {
      cursor = padded.indexOf(CSI_PREFIX, bodyStart)
    } else {
      out += padded.slice(lastCopy, resetEnd) + bg
      lastCopy = resetEnd
      cursor = padded.indexOf(CSI_PREFIX, resetEnd)
    }
  }
  return lastCopy === 0 ? padded : out + padded.slice(lastCopy)
}

const fastVisibleWidth = (tui: TerminalModule, text: string): number => {
  const len = text.length
  let width = 0
  let i = 0
  while (i < len) {
    const code = text.charCodeAt(i)
    if (code >= 0x20 && code <= 0x7e) {
      width += 1
      i += 1
      continue
    }
    if (code === 0x1b && i + 1 < len && text.charCodeAt(i + 1) === 0x5b) {
      let j = i + 2
      while (j < len) {
        const p = text.charCodeAt(j)
        if (p >= 0x30 && p <= 0x3b) {
          j += 1
          continue
        }
        break
      }
      if (j < len && text.charCodeAt(j) === 0x6d) {
        i = j + 1
        continue
      }
    }
    return tui.visibleWidth(text)
  }
  return width
}

const sameLines = (a: readonly string[], b: readonly string[]): boolean => {
  const len = a.length
  if (len !== b.length) return false
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

const withBackground = (tui: TerminalModule, line: string, width: number, bg: string): string => {
  const markersEnd = leadingZoneMarkersEnd(line)
  const markers = markersEnd > 0 ? line.slice(0, markersEnd) : ''
  const body = markersEnd > 0 ? line.slice(markersEnd) : line
  const padCount = width - fastVisibleWidth(tui, body)
  const padded = padCount > 0 ? body + ' '.repeat(padCount) : body
  const painted = reopenBackgroundAfterResets(padded, bg)
  return `${markers}${bg}${painted}${BG_RESET_SUFFIX}`
}

export const installFinalReplyBackground = (
  api: Pick<PiApi, 'AssistantMessageComponent'>,
  tui: TerminalModule,
  currentTheme: () => Theme | undefined
): void => {
  const { AssistantMessageComponent } = api
  if (typeof AssistantMessageComponent !== 'function') {
    throw new Error('Hush requires Pi AssistantMessageComponent')
  }
  const cache = new WeakMap<PiAssistantMessageComponent, CachedFinalReply>()
  AssistantMessageComponent.presentationHooks = {
    ...AssistantMessageComponent.presentationHooks,
    transformRender: (lines, state) => {
      const isFinal =
        !state.isStreaming && !state.hasToolCalls && state.lastMessage?.stopReason === 'stop'
      const theme = isFinal && lines.length > 0 ? currentTheme() : undefined
      if (theme === undefined) return lines

      const bg = finalReplyBackground(tui, theme)
      const cached = cache.get(state.component)
      if (
        cached !== undefined &&
        cached.width === state.width &&
        cached.bg === bg &&
        (cached.source === lines || sameLines(cached.source, lines))
      ) {
        return cached.lines
      }
      const styled = lines.map(line => withBackground(tui, line, state.width, bg))
      cache.set(state.component, { source: lines, width: state.width, bg, lines: styled })
      return styled
    },
  }
}
