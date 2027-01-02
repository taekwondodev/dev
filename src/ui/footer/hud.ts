import type { Theme, ThemeColor } from '@earendil-works/pi-coding-agent'
import type { TerminalModule } from '../../core/terminal-module.ts'
import { oneLine } from '../shared.ts'
import { contextColor, plainWidth } from './header.ts'
import type { Diff, PullRequest, PullRequestState } from './repo.ts'

export const ICON = {
  folder: '\u{f07b}',
  branch: '\u{f418}',
  pullRequest: '\u{f407}',
  worktrees: '\u{f0645}',
  context: '\u{ee9c}',
  warm: '\u{f0954}',
  cold: '\u{f0717}',
  yolo: '\u{f0498}',
} as const

const ICON_GAP = ' '
const ICON_WIDTH = 2
const MODEL_GAP = '  '
const MODEL_GAP_WIDTH = 2
const GROUP_GAP = '   '
const GROUP_GAP_WIDTH = 3
const HUD_PAD_X = 1
const HUD_PAD = ' '.repeat(HUD_PAD_X)
const SPARK_LEVELS = '⡀⣀⣄⣤⣦⣶⣷⣿'
const BAR = { full: '━', empty: '─' } as const
const NARROW = 100
const CALM: ThemeColor = 'syntaxType'
export const CACHE_EXPIRING_MS = 60_000
const PULL_REQUEST_COLOR: Record<PullRequestState, ThemeColor> = {
  open: 'warning',
  draft: 'muted',
  merged: 'syntaxKeyword',
  closed: 'error',
}

export interface Place {
  readonly folder: string
  readonly branch?: string
  readonly pullRequest?: PullRequest
  readonly diff?: Diff
  readonly worktrees: number
  readonly session?: string
  readonly model?: string
  readonly thinking?: string
  readonly yolo?: boolean
}

export type CacheClock = { readonly remainingMs: number } | 'cold' | undefined

export interface Telemetry {
  readonly context?: { readonly percent: number | null }
  readonly cost: number
  readonly cacheHit?: number
  readonly clock: CacheClock
  readonly runs: readonly number[]
}

interface Cell {
  readonly text: string
  readonly width: number
}

const EMPTY_CELL: Cell = { text: '', width: 0 }

interface Detail {
  readonly secondary: boolean
  readonly pullRequest: boolean
  readonly cacheHit: boolean
  readonly spark: boolean
  readonly gauge: number
  readonly cost: boolean
  readonly diff: boolean
  readonly thinking: boolean
}

const FULL: Detail = {
  secondary: true,
  pullRequest: true,
  cacheHit: true,
  spark: true,
  gauge: 10,
  cost: true,
  diff: true,
  thinking: true,
}
const COMPACT: Detail = {
  ...FULL,
  secondary: false,
  pullRequest: false,
  cacheHit: false,
  spark: false,
  gauge: 6,
}
const DETAILS: readonly Detail[] = [
  FULL,
  COMPACT,
  { ...COMPACT, cost: false },
  { ...COMPACT, cost: false, diff: false },
  { ...COMPACT, cost: false, diff: false, gauge: 0 },
  { ...COMPACT, cost: false, diff: false, gauge: 0, thinking: false },
]

export const formatClock = (ms: number): string => {
  const seconds = Math.ceil(ms / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

const link = (tui: TerminalModule, value: string, url: string, linked: boolean): string =>
  linked ? tui.hyperlink(value, url) : value

const icon = (theme: Theme, mark: string, color: ThemeColor = CALM): string =>
  theme.fg(color, mark) + ICON_GAP

const spreadWidth = (leftWidth: number, rightWidth: number, width: number): number => {
  if (rightWidth === 0) return leftWidth
  return leftWidth + Math.max(2, width - leftWidth - rightWidth) + rightWidth
}

const spread = (left: Cell, right: Cell, width: number): string => {
  if (right.width === 0) return left.text
  return left.text + ' '.repeat(Math.max(2, width - left.width - right.width)) + right.text
}

export const contextTone = contextColor

export const contextBar = (theme: Theme, percent: number, cells: number): string => {
  const filled = Math.round((Math.min(100, Math.max(0, percent)) / 100) * cells)
  return (
    theme.fg(contextTone(percent) ?? CALM, BAR.full.repeat(filled)) +
    theme.fg('border', BAR.empty.repeat(cells - filled))
  )
}

export const sparkline = (theme: Theme, runs: readonly number[]): string => {
  let peak = 0
  for (const run of runs) if (run > peak) peak = run
  const lastIndex = runs.length - 1
  const scale = SPARK_LEVELS.length - 1
  let head = ''
  for (let index = 0; index < lastIndex; index += 1) {
    const value = runs[index] ?? 0
    head += SPARK_LEVELS.charAt(peak === 0 ? 0 : Math.round((value / peak) * scale))
  }
  const lastValue = runs[lastIndex] ?? 0
  const tail = SPARK_LEVELS.charAt(peak === 0 ? 0 : Math.round((lastValue / peak) * scale))
  return theme.fg('muted', head) + theme.fg('success', tail)
}

const joinCells = (parts: readonly Cell[], gap: string, gapWidth: number): Cell => {
  const first = parts[0]
  if (first === undefined) return EMPTY_CELL
  if (parts.length === 1) return first
  let combined = first.text
  let { width } = first
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index]
    if (part === undefined) continue
    combined += gap + part.text
    width += gapWidth + part.width
  }
  return { text: combined, width }
}

const placeLeft = (
  tui: TerminalModule,
  theme: Theme,
  place: Place,
  detail: Detail,
  linked: boolean
): Cell => {
  const parts: Cell[] = [
    {
      text: icon(theme, ICON.folder) + theme.bold(theme.fg('text', place.folder)),
      width: ICON_WIDTH + plainWidth(tui, place.folder),
    },
  ]
  if (place.branch !== undefined) {
    parts.push({
      text: icon(theme, ICON.branch, 'accent') + theme.fg('text', place.branch),
      width: ICON_WIDTH + plainWidth(tui, place.branch),
    })
  }
  const pr = place.pullRequest
  if (detail.pullRequest && pr !== undefined) {
    const color = PULL_REQUEST_COLOR[pr.state]
    const label = `#${pr.number}`
    parts.push({
      text: link(
        tui,
        icon(theme, ICON.pullRequest, color) + theme.fg(color, label),
        pr.url,
        linked
      ),
      width: ICON_WIDTH + label.length,
    })
  }
  const { diff } = place
  if (detail.diff && diff !== undefined && (diff.added > 0 || diff.removed > 0)) {
    const plus = `+${diff.added}`
    const minus = `−${diff.removed}`
    parts.push({
      text: `${theme.fg('toolDiffAdded', plus)} ${theme.fg('toolDiffRemoved', minus)}`,
      width: plus.length + 1 + minus.length,
    })
  }
  return joinCells(parts, GROUP_GAP, GROUP_GAP_WIDTH)
}

const placeRight = (tui: TerminalModule, theme: Theme, place: Place, detail: Detail): Cell => {
  const modelParts: Cell[] = []
  if (place.model !== undefined)
    modelParts.push({ text: theme.fg('text', place.model), width: plainWidth(tui, place.model) })
  if (detail.thinking && place.thinking !== undefined) {
    modelParts.push({
      text: theme.getThinkingBorderColor(
        place.thinking as Parameters<Theme['getThinkingBorderColor']>[0]
      )(place.thinking),
      width: plainWidth(tui, place.thinking),
    })
  }
  const modelGroup = joinCells(modelParts, MODEL_GAP, MODEL_GAP_WIDTH)
  if (!place.yolo) return modelGroup
  const yoloBadge: Cell = {
    text: icon(theme, ICON.yolo, 'warning') + theme.bold(theme.fg('warning', 'yolo')),
    width: ICON_WIDTH + 4,
  }
  return modelGroup.width === 0
    ? yoloBadge
    : joinCells([yoloBadge, modelGroup], GROUP_GAP, GROUP_GAP_WIDTH)
}

const secondaryLeft = (tui: TerminalModule, theme: Theme, place: Place, detail: Detail): Cell => {
  if (!detail.secondary) return EMPTY_CELL
  const parts: Cell[] = []
  if (place.session !== undefined) {
    parts.push({
      text: theme.italic(theme.fg('muted', place.session)),
      width: plainWidth(tui, place.session),
    })
  }
  if (place.worktrees > 0) {
    const count = `${place.worktrees}`
    parts.push({
      text: icon(theme, ICON.worktrees) + theme.fg('muted', count),
      width: ICON_WIDTH + count.length,
    })
  }
  return joinCells(parts, GROUP_GAP, GROUP_GAP_WIDTH)
}

const clockCell = (theme: Theme, clock: CacheClock): Cell | undefined => {
  if (clock === undefined) return undefined
  if (clock === 'cold')
    return { text: icon(theme, ICON.cold, 'dim') + theme.fg('dim', 'stale'), width: ICON_WIDTH + 5 }
  const tone = clock.remainingMs < CACHE_EXPIRING_MS ? 'warning' : 'success'
  const label = formatClock(clock.remainingMs)
  return {
    text: icon(theme, ICON.warm, tone) + theme.fg('muted', label),
    width: ICON_WIDTH + label.length,
  }
}

interface TelemetryParts {
  readonly prefix: Cell
  readonly clock: Cell | undefined
  readonly suffix: Cell
  readonly combined: Cell
}

const telemetryRightParts = (
  theme: Theme,
  telemetry: Telemetry,
  detail: Detail
): TelemetryParts => {
  const before: Cell[] = []
  const percent = telemetry.context?.percent
  if (telemetry.context !== undefined) {
    let group = icon(theme, ICON.context)
    let width = ICON_WIDTH
    if (detail.gauge > 0) {
      group += `${contextBar(theme, percent ?? 0, detail.gauge)} `
      width += detail.gauge + 1
    }
    if (percent === null || percent === undefined) {
      group += theme.fg('dim', '  ?')
      width += 3
    } else {
      const label = `${Math.round(percent)}%`.padStart(3)
      group += theme.fg(contextTone(percent) ?? 'text', label)
      width += label.length
    }
    before.push({ text: group, width })
  }
  if (detail.cost && telemetry.cost > 0) {
    const label = `$${telemetry.cost.toFixed(2)}`
    before.push({ text: theme.fg('text', label), width: label.length })
  }
  if (detail.cacheHit && telemetry.cacheHit !== undefined) {
    const label = `${telemetry.cacheHit.toFixed(1)}%`
    before.push({ text: theme.fg('muted', label), width: label.length })
  }
  const prefix = joinCells(before, GROUP_GAP, GROUP_GAP_WIDTH)
  const clock = clockCell(theme, telemetry.clock)
  const suffix: Cell =
    detail.spark && telemetry.runs.length > 0
      ? { text: sparkline(theme, telemetry.runs), width: telemetry.runs.length }
      : EMPTY_CELL

  const groups: Cell[] = []
  if (prefix.width > 0) groups.push(prefix)
  if (clock !== undefined) groups.push(clock)
  if (suffix.width > 0) groups.push(suffix)
  return { prefix, clock, suffix, combined: joinCells(groups, GROUP_GAP, GROUP_GAP_WIDTH) }
}

export const sanitizePlace = (place: Place): Place => ({
  folder: oneLine(place.folder),
  ...(place.branch === undefined ? {} : { branch: oneLine(place.branch) }),
  ...(place.pullRequest === undefined
    ? {}
    : {
        pullRequest: {
          number: place.pullRequest.number,
          url: oneLine(place.pullRequest.url),
          state: place.pullRequest.state,
        },
      }),
  ...(place.diff === undefined ? {} : { diff: place.diff }),
  worktrees: place.worktrees,
  ...(place.session === undefined ? {} : { session: oneLine(place.session) }),
  ...(place.model === undefined ? {} : { model: oneLine(place.model) }),
  ...(place.thinking === undefined ? {} : { thinking: oneLine(place.thinking) }),
  ...(place.yolo ? { yolo: true } : {}),
})

export const hudRows = (
  tui: TerminalModule,
  theme: Theme,
  untrusted: Place,
  telemetry: Telemetry,
  width: number,
  linked = true,
  sanitized = false
): string[] => {
  const place = sanitized ? untrusted : sanitizePlace(untrusted)
  const padX = width > HUD_PAD_X * 2 ? HUD_PAD_X : 0
  const pad = padX > 0 ? HUD_PAD : ''
  const innerWidth = Math.max(0, width - padX * 2)
  const startIndex = innerWidth < NARROW ? 1 : 0
  let lastR1L: Cell = EMPTY_CELL
  let lastR1R: Cell = EMPTY_CELL
  let lastR2L: Cell = EMPTY_CELL
  let lastR2R: Cell = EMPTY_CELL
  for (let index = startIndex; index < DETAILS.length; index += 1) {
    const detail = DETAILS[index]
    if (detail === undefined) continue
    const r1L = placeLeft(tui, theme, place, detail, linked)
    const r1R = placeRight(tui, theme, place, detail)
    const r2L = secondaryLeft(tui, theme, place, detail)
    const r2R = telemetryRightParts(theme, telemetry, detail).combined
    if (
      spreadWidth(r1L.width, r1R.width, innerWidth) <= innerWidth &&
      spreadWidth(r2L.width, r2R.width, innerWidth) <= innerWidth
    ) {
      return ['', pad + spread(r1L, r1R, innerWidth), pad + spread(r2L, r2R, innerWidth)]
    }
    lastR1L = r1L
    lastR1R = r1R
    lastR2L = r2L
    lastR2R = r2R
  }
  const r1 = pad + tui.truncateToWidth(spread(lastR1L, lastR1R, innerWidth), innerWidth, '…')
  const r2 = pad + tui.truncateToWidth(spread(lastR2L, lastR2R, innerWidth), innerWidth, '…')
  return ['', r1, r2]
}

interface ClockFastPath {
  readonly theme: Theme
  readonly width: number
  readonly innerWidth: number
  readonly pad: string
  readonly place: Place
  readonly contextPercent: number | null | undefined
  readonly hasContext: boolean
  readonly cost: number
  readonly cacheHit: number | undefined
  readonly runs: readonly number[]
  readonly row1: string
  readonly secLeft: Cell
  readonly prefix: string
  readonly suffix: string
  readonly fixedRightWidth: number
  readonly clockWidth: number
}

export const createHudRenderer = (
  tui: TerminalModule
): {
  render(theme: Theme, place: Place, telemetry: Telemetry, width: number): string[]
  invalidate(): void
} => {
  let fast: ClockFastPath | undefined
  return {
    invalidate(): void {
      fast = undefined
    },
    render(theme: Theme, place: Place, telemetry: Telemetry, width: number): string[] {
      const hasContext = telemetry.context !== undefined
      const contextPercent = telemetry.context?.percent
      if (
        fast !== undefined &&
        fast.theme === theme &&
        fast.width === width &&
        fast.place === place &&
        fast.hasContext === hasContext &&
        fast.contextPercent === contextPercent &&
        fast.cost === telemetry.cost &&
        fast.cacheHit === telemetry.cacheHit &&
        fast.runs === telemetry.runs &&
        telemetry.clock !== undefined
      ) {
        const nextClock = clockCell(theme, telemetry.clock)
        if (nextClock !== undefined && nextClock.width === fast.clockWidth) {
          const right: Cell = {
            text: fast.prefix + nextClock.text + fast.suffix,
            width: fast.fixedRightWidth + nextClock.width,
          }
          return ['', fast.row1, fast.pad + spread(fast.secLeft, right, fast.innerWidth)]
        }
      }

      const padX = width > HUD_PAD_X * 2 ? HUD_PAD_X : 0
      const pad = padX > 0 ? HUD_PAD : ''
      const innerWidth = Math.max(0, width - padX * 2)
      const startIndex = innerWidth < NARROW ? 1 : 0
      let lastR1L: Cell = EMPTY_CELL
      let lastR1R: Cell = EMPTY_CELL
      let lastR2L: Cell = EMPTY_CELL
      let lastR2R: Cell = EMPTY_CELL
      for (let index = startIndex; index < DETAILS.length; index += 1) {
        const detail = DETAILS[index]
        if (detail === undefined) continue
        const r1L = placeLeft(tui, theme, place, detail, true)
        const r1R = placeRight(tui, theme, place, detail)
        const r2L = secondaryLeft(tui, theme, place, detail)
        const tele = telemetryRightParts(theme, telemetry, detail)
        if (
          spreadWidth(r1L.width, r1R.width, innerWidth) <= innerWidth &&
          spreadWidth(r2L.width, tele.combined.width, innerWidth) <= innerWidth
        ) {
          const row1 = pad + spread(r1L, r1R, innerWidth)
          const row2 = pad + spread(r2L, tele.combined, innerWidth)
          if (tele.clock === undefined) {
            fast = undefined
          } else {
            const prefix = tele.prefix.width > 0 ? tele.prefix.text + GROUP_GAP : ''
            const suffix = tele.suffix.width > 0 ? GROUP_GAP + tele.suffix.text : ''
            const fixedRightWidth =
              (tele.prefix.width > 0 ? tele.prefix.width + GROUP_GAP_WIDTH : 0) +
              (tele.suffix.width > 0 ? GROUP_GAP_WIDTH + tele.suffix.width : 0)
            fast = {
              theme,
              width,
              innerWidth,
              pad,
              place,
              contextPercent,
              hasContext,
              cost: telemetry.cost,
              cacheHit: telemetry.cacheHit,
              runs: telemetry.runs,
              row1,
              secLeft: r2L,
              prefix,
              suffix,
              fixedRightWidth,
              clockWidth: tele.clock.width,
            }
          }
          return ['', row1, row2]
        }
        lastR1L = r1L
        lastR1R = r1R
        lastR2L = r2L
        lastR2R = tele.combined
      }
      fast = undefined
      return [
        '',
        pad + tui.truncateToWidth(spread(lastR1L, lastR1R, innerWidth), innerWidth, '…'),
        pad + tui.truncateToWidth(spread(lastR2L, lastR2R, innerWidth), innerWidth, '…'),
      ]
    },
  }
}
