import type { Theme } from '@earendil-works/pi-coding-agent'
import {
  compactQuietStatus,
  quietMinuteBucket,
  type BashQuietCommand,
  type QuietCompactStatus,
} from '../../core/quiet.ts'
import type { TerminalModule } from '../../core/terminal-module.ts'
import type { WorkChildView, WorkView } from '../../work/view.ts'
import { oneLine } from '../shared.ts'
import {
  contextColor,
  duration,
  glyph,
  plainWidth,
  shortModel,
  SPINNER,
  STATUS_ORDER,
  STATUS_WORDS,
  type Status,
  taskText,
  title,
} from './header.ts'

export const LIST_ROWS = 5
const LIST_PAD_X = 1
const LIST_PAD = ' '.repeat(LIST_PAD_X)
const NARROW = 100
const TASK_COLUMNS = { wide: 34, narrow: 18 } as const
const MIN_TASK = 8
const MIN_NOTE = 6
const NOTE_RESERVE = 14

export const isActiveAgent = (agent: WorkChildView): boolean =>
  agent.status === 'running' || agent.status === 'waiting'

const byStatus = (left: WorkChildView, right: WorkChildView): number =>
  STATUS_ORDER[left.status] - STATUS_ORDER[right.status] ||
  (isActiveAgent(left)
    ? left.startedAt - right.startedAt
    : (right.completedAt ?? right.startedAt) - (left.completedAt ?? left.startedAt))

export interface OrderedRow {
  readonly agent: WorkChildView
  readonly live: boolean
}

export const ordered = (agents: readonly WorkChildView[]): OrderedRow[] =>
  agents.toSorted(byStatus).map(agent => ({ agent, live: isActiveAgent(agent) }))

const elapsed = (agent: WorkChildView, now: number): number =>
  (agent.completedAt ?? now) - agent.startedAt

interface Cell {
  readonly text: string
  readonly width: number
}

const rightColumn = (
  tui: TerminalModule,
  theme: Theme,
  agent: WorkChildView,
  narrow: boolean,
  now: number,
  dot: string
): Cell => {
  let content = ''
  let width = 0
  const append = (part: string, partWidth: number): void => {
    if (width > 0) {
      content += dot
      width += 3
    }
    content += part
    width += partWidth
  }
  if (!narrow && agent.model !== undefined) {
    const model = oneLine(shortModel(agent.model))
    append(theme.fg('muted', model), plainWidth(tui, model))
  }
  const turns = `↻ ${agent.turns}`
  append(theme.fg('muted', turns), turns.length)
  const percent = agent.context?.percent
  if (!narrow && typeof percent === 'number') {
    const color = agent.status === 'running' ? contextColor(percent) : undefined
    const label = `${Math.round(percent)}%`
    append(theme.fg(color ?? 'muted', label), label.length)
  }
  const time = duration(elapsed(agent, now))
  append(theme.fg('muted', time), time.length)
  return { text: content, width }
}

const fitPlain = (tui: TerminalModule, value: string, textWidth: number, limit: number): Cell => {
  if (textWidth <= limit) return { text: value, width: textWidth }
  const cut = tui.truncateToWidth(value, limit, '…')
  return { text: cut, width: plainWidth(tui, cut) }
}

const noteOf = (
  tui: TerminalModule,
  theme: Theme,
  agent: WorkChildView
):
  | { readonly text: string; readonly width: number; readonly paint: (value: string) => string }
  | undefined => {
  if (agent.status === 'running' && agent.activity?.kind === 'retrying') {
    const detail = oneLine(agent.activity.message).trim()
    const noteText = detail === '' ? 'retrying' : `retrying: ${detail}`
    return {
      text: noteText,
      width: plainWidth(tui, noteText),
      paint: value => theme.fg('warning', value),
    }
  }
  if (agent.status === 'failed') {
    return {
      text: STATUS_WORDS.failed,
      width: STATUS_WORDS.failed.length,
      paint: value => theme.fg('error', value),
    }
  }
  return undefined
}

interface Columns {
  readonly lead: number
  readonly task: number
}

type RowTemplate =
  | { readonly kind: 'static'; readonly line: string }
  | { readonly kind: 'spinner'; readonly before: string; readonly after: string }
  | {
      readonly kind: 'truncated-spinner'
      readonly before: string
      readonly after: string
      readonly width: number
    }

const compileAgentRow = (
  tui: TerminalModule,
  theme: Theme,
  row: { readonly agent: WorkChildView },
  columns: Columns,
  width: number,
  pad: string,
  now: number,
  dot: string
): RowTemplate => {
  const { agent } = row
  const narrow = width < NARROW
  const agentTitle = oneLine(title(agent))
  const titleWidth = plainWidth(tui, agentTitle)
  const rawLeadWidth = 3 + titleWidth
  const leadPad = rawLeadWidth < columns.lead ? ' '.repeat(columns.lead - rawLeadWidth) : ''
  const leadWidth = rawLeadWidth + leadPad.length
  const leadAfterGlyph = `  ${theme.bold(theme.fg(isActiveAgent(agent) ? 'accent' : 'muted', agentTitle))}${leadPad}`

  const right = rightColumn(tui, theme, agent, narrow, now, dot)
  const room = width - right.width - 2 - leadWidth
  const task = oneLine(taskText(agent.taskId))
  const taskW = plainWidth(tui, task)
  const note = noteOf(tui, theme, agent)
  let middle = ''
  let leftWidth = leadWidth
  if (note === undefined) {
    const taskColumns = Math.min(taskW, Math.max(0, room - 2))
    if (taskColumns > 0) {
      const fitted = fitPlain(tui, task, taskW, taskColumns)
      middle = `  ${theme.fg('muted', fitted.text)}`
      leftWidth += 2 + fitted.width
    }
  } else {
    const noteNeed = 3 + Math.min(NOTE_RESERVE, note.width)
    let taskColumns = Math.min(columns.task, taskW)
    if (2 + taskColumns + noteNeed > room) taskColumns = Math.max(0, room - 2 - noteNeed)
    if (taskColumns < MIN_TASK) taskColumns = Math.min(taskW, MIN_TASK, Math.max(0, room - 2))
    const aligned = 2 + columns.task + noteNeed <= room ? columns.task : taskColumns
    let used = 0
    if (taskColumns > 0) {
      const fitted = fitPlain(tui, task, taskW, taskColumns)
      const taskPad = aligned > fitted.width ? ' '.repeat(aligned - fitted.width) : ''
      middle = `  ${theme.fg('muted', fitted.text + taskPad)}`
      leftWidth += 2 + fitted.width + taskPad.length
      used = 2 + Math.max(aligned, taskColumns)
    }
    const noteRoom = room - used - 3
    if (noteRoom >= Math.min(MIN_NOTE, note.width)) {
      const fittedNote = fitPlain(tui, note.text, note.width, noteRoom)
      middle += `   ${note.paint(fittedNote.text)}`
      leftWidth += 3 + fittedNote.width
    }
  }
  const gap = Math.max(2, width - leftWidth - right.width)
  const tail = `${leadAfterGlyph}${middle}${' '.repeat(gap)}${right.text}`
  const fits = leftWidth + gap + right.width <= width

  if (agent.status === 'running') {
    return fits
      ? { kind: 'spinner', before: pad, after: tail }
      : { kind: 'truncated-spinner', before: pad, after: tail, width: width + pad.length }
  }
  const line = `${glyph(theme, agent.status, 0)}${tail}`
  return {
    kind: 'static',
    line: pad + (fits ? line : tui.truncateToWidth(line, width, '…')),
  }
}

const renderTemplate = (
  tui: TerminalModule,
  template: RowTemplate,
  spinnerGlyph: string
): string => {
  if (template.kind === 'static') return template.line
  const line = template.before + spinnerGlyph + template.after
  return template.kind === 'spinner' ? line : tui.truncateToWidth(line, template.width, '…')
}

const overflowRow = (theme: Theme, hidden: readonly WorkChildView[]): string => {
  const counts = new Map<Status, number>()
  for (const agent of hidden) counts.set(agent.status, (counts.get(agent.status) ?? 0) + 1)
  const words = [...counts]
    .toSorted(([left], [right]) => STATUS_ORDER[left] - STATUS_ORDER[right])
    .map(([status, count]) => `${count} ${STATUS_WORDS[status]}`)
  return (
    theme.bold(theme.fg('muted', `+${hidden.length}`)) + theme.fg('dim', `  ${words.join(' · ')}`)
  )
}

const notice = (theme: Theme, value: string): string =>
  theme.fg('warning', `${theme.bold('!')}  ${value}`)

interface QuietDisplayItem {
  readonly label: string
  readonly since: number
  readonly status?: QuietCompactStatus
}

const QUIET_STATUS_PRIORITY: Readonly<Record<QuietCompactStatus, number>> = {
  idle: 0,
  busy: 2,
  net: 3,
}

const quietStatusPriority = (status: QuietCompactStatus | undefined): number =>
  status === undefined ? 1 : QUIET_STATUS_PRIORITY[status]

const byQuietSuspicion = (left: QuietDisplayItem, right: QuietDisplayItem): number =>
  quietStatusPriority(left.status) - quietStatusPriority(right.status) || left.since - right.since

const quietDuration = (since: number, now: number): string => {
  const minutes = quietMinuteBucket(since, now)
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours}h` : `${hours}h${rest}m`
}

const formatQuietItem = (item: QuietDisplayItem, now: number): string => {
  const dur = quietDuration(item.since, now)
  const detail = item.status === undefined ? dur : `${dur} · ${item.status}`
  return `${item.label} (${detail})`
}

const formatQuietSummary = (
  tui: TerminalModule,
  items: readonly QuietDisplayItem[],
  now: number,
  availableWidth: number
): string => {
  const sorted = items.toSorted(byQuietSuspicion)
  const formatted = sorted.map(item => formatQuietItem(item, now))
  if (availableWidth <= 0) return formatted.join(', ')
  const full = formatted.join(', ')
  if (plainWidth(tui, full) <= availableWidth) return full

  let result = ''
  let shown = 0
  for (let index = 0; index < formatted.length; index += 1) {
    const candidate = formatted[index]
    if (candidate === undefined) break
    const remaining = formatted.length - index - 1
    const suffix = remaining > 0 ? ` +${remaining}` : ''
    const next = shown === 0 ? candidate : `${result}, ${candidate}`
    if (plainWidth(tui, next + suffix) <= availableWidth) {
      result = next
      shown += 1
    } else {
      break
    }
  }

  if (shown > 0) {
    const remaining = formatted.length - shown
    return remaining > 0 ? `${result} +${remaining}` : result
  }

  const first = sorted[0]
  if (first === undefined) return ''
  const remaining = sorted.length - 1
  const suffix = remaining > 0 ? ` +${remaining}` : ''
  const dur = quietDuration(first.since, now)
  const detail = first.status === undefined ? ` (${dur})` : ` (${dur} · ${first.status})`
  const tail = `${detail}${suffix}`
  const tailWidth = plainWidth(tui, tail)
  if (tailWidth + 2 <= availableWidth) {
    const cutLabel = tui.truncateToWidth(first.label, availableWidth - tailWidth, '…')
    return `${cutLabel}${tail}`
  }
  return tui.truncateToWidth(`${formatted[0] ?? ''}${suffix}`, availableWidth, '…')
}

const commandsRow = (
  tui: TerminalModule,
  theme: Theme,
  commands: WorkView['commands'],
  width: number,
  now: number
): string => {
  const { running, quiet, previews } = commands
  const lead = `${running} ${running === 1 ? 'command' : 'commands'} running`
  let row = theme.fg('muted', lead)
  let usedWidth = plainWidth(tui, lead)
  if (previews !== undefined && previews.length > 0) {
    const urls = previews.flatMap(entry => entry.urls).map(oneLine)
    if (urls.length > 0) {
      const previewText = urls.join(', ')
      row += theme.fg('dim', ' · ') + theme.fg('accent', previewText)
      usedWidth += plainWidth(tui, ` · ${previewText}`)
    }
  }
  if (quiet.length === 0) return row
  const prefixWidth = usedWidth + plainWidth(tui, ' · quiet: ')
  const items: QuietDisplayItem[] = quiet.map(command => {
    const label = oneLine(taskText(command.taskId))
    return command.status === undefined
      ? { label, since: command.since }
      : { label, since: command.since, status: command.status }
  })
  const silent = formatQuietSummary(tui, items, now, width - prefixWidth)
  return row + theme.fg('dim', ' · ') + theme.fg('warning', `quiet: ${silent}`)
}

const bashQuietRow = (
  tui: TerminalModule,
  theme: Theme,
  commands: readonly BashQuietCommand[],
  width: number,
  now: number
): string => {
  const prefixWidth = plainWidth(tui, '!  quiet bash: ')
  const items: QuietDisplayItem[] = commands.map(item => {
    const label = oneLine(item.command || 'bash')
    const status = compactQuietStatus(item.activity)
    return status === undefined
      ? { label, since: item.since }
      : { label, since: item.since, status }
  })
  const summary = formatQuietSummary(tui, items, now, width - prefixWidth)
  return notice(theme, `quiet bash: ${summary}`)
}

const clampLine = (tui: TerminalModule, line: string, width: number): string =>
  tui.visibleWidth(line) <= width ? line : tui.truncateToWidth(line, width, '…')

const compileTemplates = (
  tui: TerminalModule,
  theme: Theme,
  view: WorkView | undefined,
  width: number,
  now: number,
  rows: readonly OrderedRow[],
  bashQuiet: readonly BashQuietCommand[]
): RowTemplate[] => {
  const padX = width > LIST_PAD_X * 2 ? LIST_PAD_X : 0
  const pad = padX > 0 ? LIST_PAD : ''
  const innerWidth = Math.max(0, width - padX * 2)
  const shown = rows.slice(0, LIST_ROWS)
  const hidden = rows.slice(LIST_ROWS).map(row => row.agent)
  let maxLead = 0
  let maxTask = 0
  for (const { agent } of shown) {
    const lead = 3 + plainWidth(tui, oneLine(title(agent)))
    if (lead > maxLead) maxLead = lead
    const task = plainWidth(tui, oneLine(taskText(agent.taskId)))
    if (task > maxTask) maxTask = task
  }
  const columns: Columns = {
    lead: maxLead,
    task: Math.min(innerWidth < NARROW ? TASK_COLUMNS.narrow : TASK_COLUMNS.wide, maxTask),
  }
  const dot = theme.fg('dim', ' · ')
  const templates: RowTemplate[] = shown.map(row =>
    compileAgentRow(tui, theme, row, columns, innerWidth, pad, now, dot)
  )
  const commands = view?.commands.running ?? 0
  if (view !== undefined && commands > 0) {
    const firstSettled = shown.findIndex(row => !row.live)
    templates.splice(firstSettled === -1 ? shown.length : firstSettled, 0, {
      kind: 'static',
      line:
        pad + clampLine(tui, commandsRow(tui, theme, view.commands, innerWidth, now), innerWidth),
    })
  }
  if (bashQuiet.length > 0) {
    templates.push({
      kind: 'static',
      line: pad + clampLine(tui, bashQuietRow(tui, theme, bashQuiet, innerWidth, now), innerWidth),
    })
  }
  if (hidden.length > 0)
    templates.push({
      kind: 'static',
      line: pad + clampLine(tui, overflowRow(theme, hidden), innerWidth),
    })
  if (view?.blocks.agentsBlocked)
    templates.push({
      kind: 'static',
      line:
        pad +
        clampLine(tui, notice(theme, 'subscription exhausted: new agents blocked'), innerWidth),
    })
  if (view?.blocks.reactivationSuspended)
    templates.push({
      kind: 'static',
      line:
        pad +
        clampLine(
          tui,
          notice(theme, 'conversation failed: automatic reactivation suspended'),
          innerWidth
        ),
    })
  return templates
}

const NO_BASH_QUIET: readonly BashQuietCommand[] = []

export const listRows = (
  tui: TerminalModule,
  theme: Theme,
  view: WorkView | undefined,
  width: number,
  now: number,
  frame = 0,
  preordered?: readonly OrderedRow[],
  bashQuiet: readonly BashQuietCommand[] = NO_BASH_QUIET
): string[] => {
  if ((view === undefined && bashQuiet.length === 0) || width <= 0) return []
  const rows = preordered ?? (view === undefined ? [] : ordered(view.children))
  const templates = compileTemplates(tui, theme, view, width, now, rows, bashQuiet)
  const spinnerGlyph = theme.fg('accent', SPINNER.charAt(frame % SPINNER.length))
  return templates.map(template => renderTemplate(tui, template, spinnerGlyph))
}

export const createListRenderer = (
  tui: TerminalModule
): {
  render(
    theme: Theme,
    view: WorkView | undefined,
    width: number,
    now: number,
    frame: number,
    second: number,
    preordered?: readonly OrderedRow[],
    bashQuiet?: readonly BashQuietCommand[]
  ): string[]
  invalidate(): void
} => {
  let cachedTheme: Theme | undefined
  let spinnerGlyphs: readonly string[] = []
  let cachedView: WorkView | undefined
  let cachedBashQuiet: readonly BashQuietCommand[] = NO_BASH_QUIET
  let cachedWidth = -1
  let cachedSecond = -2
  let templates: readonly RowTemplate[] | undefined
  let cachedFrame = -2
  let cachedLines: string[] | undefined

  return {
    invalidate(): void {
      cachedView = undefined
      cachedBashQuiet = NO_BASH_QUIET
      cachedWidth = -1
      cachedSecond = -2
      templates = undefined
      cachedFrame = -2
      cachedLines = undefined
    },
    render(
      theme: Theme,
      view: WorkView | undefined,
      width: number,
      now: number,
      frame: number,
      second: number,
      preordered?: readonly OrderedRow[],
      bashQuiet: readonly BashQuietCommand[] = NO_BASH_QUIET
    ): string[] {
      if (
        cachedLines !== undefined &&
        cachedTheme === theme &&
        cachedView === view &&
        cachedBashQuiet === bashQuiet &&
        cachedWidth === width &&
        cachedSecond === second &&
        cachedFrame === frame
      ) {
        return cachedLines
      }
      if (theme !== cachedTheme || spinnerGlyphs.length === 0) {
        cachedTheme = theme
        spinnerGlyphs = Array.from(SPINNER, ch => theme.fg('accent', ch))
        templates = undefined
      }
      if ((view === undefined && bashQuiet.length === 0) || width <= 0) {
        cachedView = view
        cachedBashQuiet = bashQuiet
        cachedWidth = width
        cachedSecond = second
        cachedFrame = frame
        templates = undefined
        cachedLines = []
        return cachedLines
      }
      if (
        templates === undefined ||
        cachedView !== view ||
        cachedBashQuiet !== bashQuiet ||
        cachedWidth !== width ||
        cachedSecond !== second
      ) {
        const rows = preordered ?? (view === undefined ? [] : ordered(view.children))
        templates = compileTemplates(tui, theme, view, width, now, rows, bashQuiet)
        cachedView = view
        cachedBashQuiet = bashQuiet
        cachedWidth = width
        cachedSecond = second
      }
      const glyphStr = spinnerGlyphs[(frame < 0 ? 0 : frame) % SPINNER.length] ?? ''
      const lines: string[] = []
      for (const template of templates) lines.push(renderTemplate(tui, template, glyphStr))
      cachedFrame = frame
      cachedLines = lines
      return lines
    },
  }
}

export const animates = (view: WorkView | undefined): boolean =>
  view !== undefined && view.children.some(isActiveAgent)
