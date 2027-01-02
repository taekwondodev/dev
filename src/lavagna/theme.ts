export interface RexThemeAnsi {
  readonly red: string
  readonly green: string
  readonly yellow: string
  readonly blue: string
  readonly magenta: string
  readonly cyan: string
}

export interface RexTheme {
  readonly fg: string
  readonly bg: string
  readonly isDark: boolean
  readonly ansi: RexThemeAnsi
}

export const DEFAULT_REX_THEME: RexTheme = {
  fg: '#e6edf3',
  bg: '#14161c',
  isDark: true,
  ansi: {
    red: '#f7768e',
    green: '#9ece6a',
    yellow: '#e0af68',
    blue: '#7aa2f7',
    magenta: '#bb9af7',
    cyan: '#7dcfff',
  },
}

export type LavagnaTokenName =
  | '--bg'
  | '--surface'
  | '--surface-2'
  | '--surface-hover'
  | '--ink'
  | '--muted'
  | '--line'
  | '--line-soft'
  | '--line-strong'
  | '--accent'
  | '--accent-hover'
  | '--accent-soft'
  | '--on-accent'
  | '--warn'
  | '--warn-soft'
  | '--warn-line'
  | '--warn-fill'
  | '--on-warn'
  | '--danger'
  | '--danger-soft'
  | '--on-danger'
  | '--add-bg'
  | '--add-gutter'
  | '--add-ink'
  | '--del-bg'
  | '--del-gutter'
  | '--del-ink'
  | '--hunk-bg'
  | '--hunk-ink'
  | '--select-bg'
  | '--hl-k'
  | '--hl-s'
  | '--hl-c'
  | '--hl-n'
  | '--hl-l'
  | '--hl-f'
  | '--toast-bg'
  | '--toast-ink'
  | '--toast-action'

export type LavagnaTokens = Readonly<Record<LavagnaTokenName, string>>

type Rgb = readonly [number, number, number]

const HEX_SHORT = /^#([0-9a-f]{3})$/i
const HEX_FULL = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i

export function parseHexColor(raw: string): Rgb | undefined {
  const s = raw.trim()
  const short = HEX_SHORT.exec(s)
  if (short !== null) {
    const h = short[1] ?? ''
    const r = Number.parseInt(h.charAt(0) + h.charAt(0), 16)
    const g = Number.parseInt(h.charAt(1) + h.charAt(1), 16)
    const b = Number.parseInt(h.charAt(2) + h.charAt(2), 16)
    return [r, g, b]
  }
  const full = HEX_FULL.exec(s)
  if (full !== null) {
    const h = full[1] ?? ''
    const r = Number.parseInt(h.slice(0, 2), 16)
    const g = Number.parseInt(h.slice(2, 4), 16)
    const b = Number.parseInt(h.slice(4, 6), 16)
    return [r, g, b]
  }
  return undefined
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)))
}

export function rgbToHex(rgb: Rgb): string {
  const [r, g, b] = rgb
  return `#${clampByte(r).toString(16).padStart(2, '0')}${clampByte(g).toString(16).padStart(2, '0')}${clampByte(b).toString(16).padStart(2, '0')}`
}

function normalizeHex(raw: string, fallback: string): string {
  const parsed = parseHexColor(raw)
  if (parsed !== undefined) return rgbToHex(parsed)
  const fb = parseHexColor(fallback)
  return fb === undefined ? '#000000' : rgbToHex(fb)
}

export function srgbToLinear(channel: number): number {
  const c = Math.max(0, Math.min(1, channel / 255))
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

export function linearToSrgb(channel: number): number {
  const c = Math.max(0, Math.min(1, channel))
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055
  return clampByte(s * 255)
}

export function relativeLuminance(hex: string): number {
  const rgb = parseHexColor(hex) ?? [0, 0, 0]
  const r = srgbToLinear(rgb[0])
  const g = srgbToLinear(rgb[1])
  const b = srgbToLinear(rgb[2])
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex)
  const l2 = relativeLuminance(bgHex)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

export function mixLinear(hexA: string, hexB: string, t: number): string {
  const a = parseHexColor(hexA) ?? [0, 0, 0]
  const b = parseHexColor(hexB) ?? [0, 0, 0]
  const k = Math.max(0, Math.min(1, t))
  const r = linearToSrgb(srgbToLinear(a[0]) * (1 - k) + srgbToLinear(b[0]) * k)
  const g = linearToSrgb(srgbToLinear(a[1]) * (1 - k) + srgbToLinear(b[1]) * k)
  const bl = linearToSrgb(srgbToLinear(a[2]) * (1 - k) + srgbToLinear(b[2]) * k)
  return rgbToHex([r, g, bl])
}

function minContrast(fgHex: string, backgrounds: readonly string[]): number {
  let best = Number.POSITIVE_INFINITY
  for (const bg of backgrounds) {
    const ratio = contrastRatio(fgHex, bg)
    if (ratio < best) best = ratio
  }
  return best
}

function pickExtremeToward(backgrounds: readonly string[], preferred: string): string {
  const prefMin = minContrast(preferred, backgrounds)
  const blackMin = minContrast('#000000', backgrounds)
  const whiteMin = minContrast('#ffffff', backgrounds)
  if (prefMin >= 4.5) return preferred
  return whiteMin >= blackMin ? '#ffffff' : '#000000'
}

export function ensureContrast(
  colorHex: string,
  backgrounds: readonly string[],
  minRatio: number,
  towardHex: string
): string {
  if (minContrast(colorHex, backgrounds) >= minRatio) return colorHex
  const target = pickExtremeToward(backgrounds, towardHex)
  if (minContrast(target, backgrounds) < minRatio) {
    const blackMin = minContrast('#000000', backgrounds)
    const whiteMin = minContrast('#ffffff', backgrounds)
    return whiteMin >= blackMin ? '#ffffff' : '#000000'
  }
  let lo = 0
  let hi = 1
  for (let i = 0; i < 16; i += 1) {
    const mid = (lo + hi) / 2
    const candidate = mixLinear(colorHex, target, mid)
    if (minContrast(candidate, backgrounds) >= minRatio) {
      hi = mid
    } else {
      lo = mid
    }
  }
  return mixLinear(colorHex, target, hi)
}

export function pickOnColor(bgHex: string, darkCandidate: string, lightCandidate: string): string {
  const darkRatio = contrastRatio(darkCandidate, bgHex)
  const lightRatio = contrastRatio(lightCandidate, bgHex)
  const chosen = lightRatio >= darkRatio ? lightCandidate : darkCandidate
  if (contrastRatio(chosen, bgHex) >= 4.5) return chosen
  const extreme =
    contrastRatio('#ffffff', bgHex) >= contrastRatio('#000000', bgHex) ? '#ffffff' : '#000000'
  return ensureContrast(chosen, [bgHex], 4.5, extreme)
}

export function deriveLavagnaTokens(theme: RexTheme): LavagnaTokens {
  const bg = normalizeHex(theme.bg, DEFAULT_REX_THEME.bg)
  const rawFg = normalizeHex(theme.fg, DEFAULT_REX_THEME.fg)
  const { isDark } = theme
  const red = normalizeHex(theme.ansi.red, DEFAULT_REX_THEME.ansi.red)
  const green = normalizeHex(theme.ansi.green, DEFAULT_REX_THEME.ansi.green)
  const yellow = normalizeHex(theme.ansi.yellow, DEFAULT_REX_THEME.ansi.yellow)
  const blue = normalizeHex(theme.ansi.blue, DEFAULT_REX_THEME.ansi.blue)
  const magenta = normalizeHex(theme.ansi.magenta, DEFAULT_REX_THEME.ansi.magenta)
  const cyan = normalizeHex(theme.ansi.cyan, DEFAULT_REX_THEME.ansi.cyan)

  const extremeInk = isDark ? '#ffffff' : '#000000'
  const bgLum = relativeLuminance(bg)

  let surface: string
  let surface2: string
  let surfaceHover: string
  if (isDark) {
    surface = mixLinear(bg, rawFg, 0.035)
    surface2 = mixLinear(bg, rawFg, 0.06)
    surfaceHover = mixLinear(bg, rawFg, 0.095)
  } else if (bgLum > 0.9) {
    surface = mixLinear(bg, rawFg, 0.02)
    surface2 = mixLinear(bg, rawFg, 0.04)
    surfaceHover = mixLinear(bg, rawFg, 0.075)
  } else {
    surface = mixLinear(bg, '#ffffff', 0.45)
    surface2 = mixLinear(bg, rawFg, 0.035)
    surfaceHover = mixLinear(bg, rawFg, 0.07)
  }

  const line = mixLinear(bg, rawFg, isDark ? 0.14 : 0.12)
  const lineSoft = mixLinear(bg, rawFg, isDark ? 0.085 : 0.075)
  const lineStrong = mixLinear(bg, rawFg, isDark ? 0.3 : 0.28)

  const baseBgs = [bg, surface, surface2]
  const ink = ensureContrast(rawFg, baseBgs, 4.5, extremeInk)
  const muted = ensureContrast(mixLinear(bg, rawFg, isDark ? 0.62 : 0.58), baseBgs, 4.5, extremeInk)

  const accentSoft = mixLinear(surface, blue, isDark ? 0.14 : 0.1)
  const accent = ensureContrast(blue, [bg, surface, surface2, accentSoft], 4.5, extremeInk)
  const accentHover = mixLinear(accent, isDark ? '#ffffff' : '#000000', 0.16)
  const onAccent = pickOnColor(accent, bg, rawFg)

  const warnSoft = mixLinear(surface, yellow, isDark ? 0.12 : 0.1)
  const warn = ensureContrast(yellow, [bg, surface, surface2, warnSoft], 4.5, extremeInk)
  const warnLine = mixLinear(surface, yellow, isDark ? 0.58 : 0.52)
  const warnFill = isDark ? yellow : ensureContrast(yellow, [surface, '#ffffff'], 2.4, '#000000')
  const onWarn = pickOnColor(warnFill, isDark ? bg : '#171717', '#ffffff')

  const dangerSoft = mixLinear(surface, red, isDark ? 0.14 : 0.1)
  const danger = ensureContrast(red, [bg, surface, surface2, dangerSoft], 4.5, extremeInk)
  const onDanger = pickOnColor(danger, isDark ? bg : '#171717', '#ffffff')

  const addBg = mixLinear(surface, green, isDark ? 0.11 : 0.1)
  const addGutter = mixLinear(surface, green, isDark ? 0.18 : 0.17)
  const addInk = ensureContrast(green, [bg, surface, addBg, addGutter], 4.5, extremeInk)

  const delBg = mixLinear(surface, red, isDark ? 0.11 : 0.1)
  const delGutter = mixLinear(surface, red, isDark ? 0.18 : 0.17)
  const delInk = ensureContrast(red, [bg, surface, delBg, delGutter], 4.5, extremeInk)

  const hunkBg = mixLinear(surface, rawFg, isDark ? 0.045 : 0.04)
  const hunkInk = ensureContrast(muted, [hunkBg], 4.5, extremeInk)

  const selectBg = mixLinear(surface, blue, isDark ? 0.18 : 0.13)

  const codeBgs = [bg, surface, surface2, addBg, delBg]
  const hlK = ensureContrast(magenta, codeBgs, 4.5, extremeInk)
  const hlS = ensureContrast(cyan, codeBgs, 4.5, extremeInk)
  const hlC = ensureContrast(muted, codeBgs, 4.5, extremeInk)
  const hlN = ensureContrast(yellow, codeBgs, 4.5, extremeInk)
  const hlL = ensureContrast(mixLinear(magenta, blue, 0.4), codeBgs, 4.5, extremeInk)
  const hlF = ensureContrast(blue, codeBgs, 4.5, extremeInk)

  const toastBg = isDark ? mixLinear(bg, rawFg, 0.9) : mixLinear(bg, rawFg, 0.88)
  const toastInk = pickOnColor(toastBg, bg, rawFg)
  const toastAction = ensureContrast(accent, [toastBg], 4.5, isDark ? '#000000' : '#ffffff')

  return {
    '--bg': bg,
    '--surface': surface,
    '--surface-2': surface2,
    '--surface-hover': surfaceHover,
    '--ink': ink,
    '--muted': muted,
    '--line': line,
    '--line-soft': lineSoft,
    '--line-strong': lineStrong,
    '--accent': accent,
    '--accent-hover': accentHover,
    '--accent-soft': accentSoft,
    '--on-accent': onAccent,
    '--warn': warn,
    '--warn-soft': warnSoft,
    '--warn-line': warnLine,
    '--warn-fill': warnFill,
    '--on-warn': onWarn,
    '--danger': danger,
    '--danger-soft': dangerSoft,
    '--on-danger': onDanger,
    '--add-bg': addBg,
    '--add-gutter': addGutter,
    '--add-ink': addInk,
    '--del-bg': delBg,
    '--del-gutter': delGutter,
    '--del-ink': delInk,
    '--hunk-bg': hunkBg,
    '--hunk-ink': hunkInk,
    '--select-bg': selectBg,
    '--hl-k': hlK,
    '--hl-s': hlS,
    '--hl-c': hlC,
    '--hl-n': hlN,
    '--hl-l': hlL,
    '--hl-f': hlF,
    '--toast-bg': toastBg,
    '--toast-ink': toastInk,
    '--toast-action': toastAction,
  }
}
