import type { Theme, ThemeBg, ThemeColor } from '@earendil-works/pi-coding-agent'
import type { TerminalModule } from '../../core/terminal-module.ts'
import type { WorkStatus } from '../../work/domain.ts'
import { oneLine, plain } from '../shared.ts'

export type Status = WorkStatus

export const STATUSES: ReadonlySet<string> = new Set<Status>([
  'running',
  'waiting',
  'completed',
  'failed',
  'cancelled',
  'unknown',
])

export const statusOf = (value: unknown): Status =>
  typeof value === 'string' && STATUSES.has(value) ? (value as Status) : 'unknown'

export const SPINNER = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
export const SPINNER_INTERVAL_MS = 100

export interface Role {
  readonly skill?: string
  readonly access?: string
}

export const plainWidth = (tui: TerminalModule, value: string): number => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code > 0x7e) return tui.visibleWidth(value)
  }
  return value.length
}

export const cause = (value: string): string => {
  const whole = oneLine(value).trim()
  const end = whole.search(/[.;](?=\s|$)/)
  const sentence = end === -1 ? whole : whole.slice(0, end)
  const colon = sentence.indexOf(': ')
  const why = (colon === -1 ? sentence : sentence.slice(colon + 2)).trim()
  return why === '' ? whole : why
}

const RESET = `${String.fromCharCode(0x1b)}[0m`

export const panel =
  (theme: Theme) =>
  (line: string): string =>
    theme.bg('customMessageBg', line.replaceAll(RESET, RESET + theme.getBgAnsi('customMessageBg')))

export const toolBackdrop = (
  theme: Theme,
  state: { readonly isPartial: boolean; readonly isError: boolean }
) => {
  let color: ThemeBg = 'toolSuccessBg'
  if (state.isPartial) color = 'toolPendingBg'
  else if (state.isError) color = 'toolErrorBg'
  const open = theme.getBgAnsi(color)
  return (line: string): string => line.replaceAll(RESET, RESET + open)
}

export const hinted = (tui: TerminalModule, left: string, hint: string, width: number): string => {
  if (hint === '') return left
  const summary = tui.truncateToWidth(left, Math.max(1, width - tui.visibleWidth(hint) - 3), '…')
  const pad = Math.max(3, width - tui.visibleWidth(summary) - tui.visibleWidth(hint))
  return tui.truncateToWidth(`${summary}${' '.repeat(pad)}${hint}`, width, '…')
}

const setOwn = (target: Record<string, unknown>, key: string, value: unknown): void => {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

export const plainDeep = (value: unknown, clean: (value: string) => string = plain): unknown => {
  if (typeof value === 'string') return clean(value)
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined
    for (let index = 0; index < value.length; index += 1) {
      const item: unknown = value[index]
      const cleaned = plainDeep(item, clean)
      if (copy !== undefined) {
        copy[index] = cleaned
      } else if (cleaned !== item) {
        copy = value.slice(0, index)
        copy.push(cleaned)
      }
    }
    return copy ?? value
  }
  if (typeof value !== 'object' || value === null) return value
  const record = value as Record<string, unknown>
  let copy: Record<string, unknown> | undefined
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue
    const item = record[key]
    const cleanedKey = clean(key)
    const cleanedItem = plainDeep(item, clean)
    if (copy !== undefined) {
      setOwn(copy, cleanedKey, cleanedItem)
    } else if (cleanedKey !== key || cleanedItem !== item) {
      copy = {}
      for (const prev in record) {
        if (!Object.hasOwn(record, prev)) continue
        if (prev === key) break
        setOwn(copy, prev, record[prev])
      }
      setOwn(copy, cleanedKey, cleanedItem)
    }
  }
  return copy ?? value
}

export const title = (role: Role): string =>
  role.skill ?? (role.access === 'write' ? 'writer' : 'reader')

export const taskText = (taskId: string): string => taskId.replaceAll('-', ' ')

export const shortModel = (model: string): string =>
  model.slice(model.indexOf('/') + 1).replace(/^claude-/, '')

const GLYPH: Record<Status, readonly [string, ThemeColor]> = {
  running: ['⠹', 'accent'],
  waiting: ['◌', 'dim'],
  completed: ['✓', 'success'],
  failed: ['✗', 'error'],
  cancelled: ['⊘', 'dim'],
  unknown: ['?', 'dim'],
}

export const glyph = (theme: Theme, status: Status, frame = 1): string => {
  const [mark, color] = GLYPH[status]
  const spinnerChar = SPINNER.charAt(frame % SPINNER.length)
  return theme.fg(color, status === 'running' ? spinnerChar : mark)
}

export const duration = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = String(seconds % 60).padStart(2, '0')
  return hours > 0 ? `${hours}h ${String(minutes).padStart(2, '0')}m` : `${minutes}m ${rest}s`
}

export const shortDuration = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1000))
  return seconds < 60 ? `${seconds}s` : duration(ms)
}

export const tokens = (count: number): string => {
  if (count >= 1e6) return `${(count / 1e6).toFixed(2)}M`
  if (count >= 1e3) return `${(count / 1e3).toFixed(1)}k`
  return `${count}`
}

export const contextColor = (percent: number): ThemeColor | undefined => {
  if (percent >= 85) return 'error'
  if (percent >= 60) return 'warning'
  return undefined
}

export const STATUS_WORDS: Record<Status, string> = {
  running: 'running',
  waiting: 'waiting',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
  unknown: 'unknown',
}

export const STATUS_ORDER: Record<Status, number> = {
  running: 0,
  waiting: 1,
  failed: 2,
  cancelled: 3,
  unknown: 4,
  completed: 5,
}

export const agentHeader = (theme: Theme, role: Role, taskId: string): string =>
  `${theme.bold(theme.fg('accent', title(role)))}  ${theme.fg('text', taskText(taskId))}`

export const effortText = (theme: Theme, effort: string): string =>
  theme.getThinkingBorderColor(effort as Parameters<Theme['getThinkingBorderColor']>[0])(effort)
