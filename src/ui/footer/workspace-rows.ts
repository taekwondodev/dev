import type {
  EntryRenderer,
  MessageRenderer,
  Theme,
  ThemeColor,
  ToolRenderers,
} from '@earendil-works/pi-coding-agent'
import type { Component } from '@earendil-works/pi-tui'
import type { TerminalModule } from '../../core/terminal-module.ts'
import {
  EXPAND,
  type Fields,
  type Hints,
  isObject,
  objects,
  oneLine,
  plain,
  shortPath,
  text,
} from '../shared.ts'
import { cause, hinted, panel, plainDeep, toolBackdrop } from './header.ts'
import { ErrorRow } from './error-row.ts'

const shortId = (id: unknown): string => (typeof id === 'string' ? id.slice(0, 8) : '')

const place = (theme: Theme, fields: Fields): string => {
  const id = shortId(fields.workspaceId)
  const path = text(fields.path)
  if (fields.origin === 'managed' || path === undefined)
    return `${theme.fg('text', 'worktree')} ${theme.fg('muted', id)}`
  return `${theme.fg('text', shortPath(path))} ${theme.fg('dim', id)}`
}

const BRANCH = '\u{f418}'
const SHORT_COMMIT = 7

const head = (theme: Theme, value: unknown): string => {
  if (typeof value === 'string') {
    const described = text(value)
    if (described === undefined) return ''
    return described.startsWith('detached ')
      ? theme.fg('muted', described)
      : `${theme.fg('accent', BRANCH)} ${theme.fg('text', described)}`
  }
  if (!isObject(value)) return ''
  const name = value.kind === 'branch' ? text(value.name) : undefined
  if (name !== undefined) return `${theme.fg('accent', BRANCH)} ${theme.fg('text', name)}`
  const commit = value.kind === 'detached' ? text(value.commit) : undefined
  return commit === undefined ? '' : theme.fg('muted', `detached ${commit.slice(0, SHORT_COMMIT)}`)
}

const task = (theme: Theme, taskId: unknown): string =>
  typeof taskId === 'string'
    ? theme.fg('dim', `task ${shortId(taskId)}`)
    : theme.fg('dim', 'no task')

const LABEL_WIDTH = 9
const labelColumn = (theme: Theme, word: string): string =>
  theme.fg('dim', word.padEnd(LABEL_WIDTH))

interface Hanging {
  readonly lead: string
  readonly text: string
  readonly color: ThemeColor
  readonly path?: true
}

interface Header {
  readonly left: string
  readonly hint: string
}

type Line = Header | Hanging

const GAP = '  '
const INDENT = '  '

const labelled = (theme: Theme, label: string, fact: Omit<Hanging, 'lead'>): Hanging => ({
  lead: `${INDENT}${labelColumn(theme, label)}${GAP}`,
  ...fact,
})

const joined = (parts: readonly string[]): string => parts.filter(part => part !== '').join(GAP)

const pathLine = (theme: Theme, label: string, path: string): Hanging =>
  labelled(theme, label, { text: shortPath(path), color: 'muted', path: true })

const managedPlace = (
  theme: Theme,
  workspaceId: unknown,
  path: string | undefined
): { readonly where: string; readonly worktree?: string } => {
  const worktree =
    path !== undefined &&
    typeof workspaceId === 'string' &&
    workspaceId !== '' &&
    path.split('/').includes(workspaceId)
      ? path
      : undefined
  return {
    where: place(theme, {
      workspaceId,
      path,
      origin: worktree === undefined ? undefined : 'managed',
    }),
    ...(worktree === undefined ? {} : { worktree }),
  }
}

const header = (theme: Theme, titleText: string, rest: string, hint: string): Header => ({
  left: `${theme.bold(theme.fg('toolTitle', titleText))}  ${rest}`,
  hint: hint === '' ? '' : theme.fg('dim', hint),
})

const hintOf = (expanded: boolean, hints: Hints): string =>
  expanded ? '' : `${hints.keyText(EXPAND)} per i dettagli`

const HANGING_MIN = 24

const pathRows = (tui: TerminalModule, path: string, room: number): string[] => {
  const rows: string[] = []
  let row = ''
  let rowWidth = 0
  for (const segment of path.split(/(?<=\/)/)) {
    const segWidth = tui.visibleWidth(segment)
    if (rowWidth + segWidth <= room) {
      row += segment
      rowWidth += segWidth
      continue
    }
    if (row !== '') rows.push(row)
    row = segment
    rowWidth = segWidth
    while (rowWidth > room) {
      const strict = tui.sliceByColumn(row, 0, room, true)
      const strictWidth = tui.visibleWidth(strict)
      const cut = strictWidth === 0 ? tui.sliceByColumn(row, 0, room) : strict
      const cutWidth = strictWidth === 0 ? tui.visibleWidth(cut) : strictWidth
      if (cutWidth === 0) break
      const rest = tui.sliceByColumn(row, cutWidth, rowWidth - cutWidth)
      const restWidth = tui.visibleWidth(rest)
      if (restWidth >= rowWidth) break
      rows.push(cut)
      row = rest
      rowWidth = restWidth
    }
  }
  return row === '' ? rows : [...rows, row]
}

const hangingLines = (
  tui: TerminalModule,
  theme: Theme,
  item: Hanging,
  width: number,
  expanded: boolean
): string[] => {
  if (!expanded)
    return [tui.truncateToWidth(item.lead + theme.fg(item.color, item.text), width, '…')]
  const room = width - tui.visibleWidth(item.lead)
  if (room < HANGING_MIN)
    return tui.wrapTextWithAnsi(item.lead + theme.fg(item.color, item.text), Math.max(1, width))
  const rows =
    item.path === true ? pathRows(tui, item.text, room) : tui.wrapTextWithAnsi(item.text, room)
  const under = ' '.repeat(tui.visibleWidth(item.lead))
  return rows.map((row, index) => (index === 0 ? item.lead : under) + theme.fg(item.color, row))
}

const fitted = (tui: TerminalModule, line: string, width: number, expanded: boolean): string[] =>
  expanded ? tui.wrapTextWithAnsi(line, width) : [tui.truncateToWidth(line, width, '…')]

const bounded = (tui: TerminalModule, line: string, width: number): string =>
  tui.visibleWidth(line) > width ? tui.truncateToWidth(line, width, '…') : line

const shownLines = (
  tui: TerminalModule,
  theme: Theme,
  lines: readonly Line[],
  expanded: boolean,
  width: number
): string[] =>
  lines
    .flatMap(line => {
      if ('hint' in line) {
        return line.hint === ''
          ? fitted(tui, line.left, width, expanded)
          : [hinted(tui, line.left, line.hint, width)]
      }
      return hangingLines(tui, theme, line, width, expanded)
    })
    .map(line => bounded(tui, line, width))

const prewrapped = (lines: string[]): Component => ({
  render: () => lines,
  invalidate: () => {},
})

class Rows implements Component {
  private readonly tui: TerminalModule
  private readonly lines: readonly Line[]
  private readonly expanded: boolean
  private readonly theme: Theme
  private cache: { readonly width: number; readonly lines: string[] } | undefined

  constructor(tui: TerminalModule, lines: readonly Line[], expanded: boolean, theme: Theme) {
    this.tui = tui
    this.lines = lines
    this.expanded = expanded
    this.theme = theme
  }

  render(width: number): string[] {
    if (this.cache?.width === width) return this.cache.lines
    const box = new this.tui.Box(1, 1, panel(this.theme))
    box.addChild(
      prewrapped(
        shownLines(this.tui, this.theme, this.lines, this.expanded, Math.max(1, width - 2))
      )
    )
    const lines = [...box.render(width)]
    this.cache = { width, lines }
    return lines
  }

  invalidate(): void {
    this.cache = undefined
  }
}

const rows = (
  tui: TerminalModule,
  lines: readonly Line[],
  expanded: boolean,
  theme: Theme
): Component | undefined => (lines.length === 0 ? undefined : new Rows(tui, lines, expanded, theme))

const facts = (value: unknown): unknown => plainDeep(value, oneLine)

const contentText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : objects(content)
        .flatMap(part => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
        .join('\n')

const refusalLines = (theme: Theme, refusal: Fields, expanded: boolean, hints: Hints): Line[] => {
  const reason = text(refusal.reason)
  if (reason === undefined) return []
  const effect = refusal.endedTurn === true ? 'turn ended' : 'command not run'
  const next = text(refusal.next)
  return [
    header(
      theme,
      'checkout refusal',
      `${theme.fg('error', 'review required')}${theme.fg('muted', ` · ${effect}`)}`,
      hintOf(expanded, hints)
    ),
    { lead: INDENT, text: expanded ? oneLine(reason) : cause(reason), color: 'muted' },
    ...(next === undefined
      ? []
      : [{ lead: INDENT, text: `next: ${oneLine(next)}`, color: 'dim' } satisfies Hanging]),
  ]
}

export const createRefusalEntryRenderer =
  (tui: TerminalModule): EntryRenderer =>
  (entry, options, theme) => {
    const data = facts(entry.data)
    if (!isObject(data) || data.kind !== 'refusal') return undefined
    return rows(tui, refusalLines(theme, data, options.expanded, options), options.expanded, theme)
  }

const inlineCause = (reason: string): string => {
  const first = cause(reason)
  return first.charAt(0).toLowerCase() + first.slice(1)
}

const switchLines = (theme: Theme, details: Fields, expanded: boolean, hints: Hints): Line[] => {
  const reason = text(details.reason)
  const artifacts = text(details.artifactsPath)
  const { where, worktree } = managedPlace(theme, details.workspaceId, text(details.cwd))
  const why = reason === undefined ? '' : theme.fg('muted', ` · ${inlineCause(reason)}`)
  const more: Line[] = [
    ...(worktree === undefined ? [] : [pathLine(theme, 'path', worktree)]),
    ...(artifacts === undefined ? [] : [pathLine(theme, 'artifacts', artifacts)]),
    ...(reason === undefined
      ? []
      : [labelled(theme, 'reason', { text: oneLine(reason), color: 'muted' })]),
  ]
  const label = details.resumed === true ? 'checkout resumed' : 'checkout switched'
  return [
    header(
      theme,
      label,
      joined([where, head(theme, details.head)]) + why,
      more.length === 0 ? '' : hintOf(expanded, hints)
    ),
    ...(expanded ? more : []),
  ]
}

export const createHandoffRenderer =
  (tui: TerminalModule): MessageRenderer =>
  (message, options, theme) => {
    const details = facts(message.details)
    if (!isObject(details) || details.kind !== 'switch') return undefined
    return rows(
      tui,
      switchLines(theme, details, options.expanded, options),
      options.expanded,
      theme
    )
  }

class ToolRows implements Component {
  private readonly tui: TerminalModule
  private readonly lines: readonly Line[]
  private readonly expanded: boolean
  private readonly theme: Theme
  private readonly backdrop: (line: string) => string
  private cache: { readonly width: number; readonly lines: string[] } | undefined

  constructor(
    tui: TerminalModule,
    lines: readonly Line[],
    expanded: boolean,
    theme: Theme,
    backdrop: (line: string) => string
  ) {
    this.tui = tui
    this.lines = lines
    this.expanded = expanded
    this.theme = theme
    this.backdrop = backdrop
  }

  render(width: number): string[] {
    if (this.cache?.width === width) return this.cache.lines
    const lines = shownLines(
      this.tui,
      this.theme,
      this.lines,
      this.expanded,
      Math.max(1, width)
    ).map(this.backdrop)
    this.cache = { width, lines }
    return lines
  }

  invalidate(): void {
    this.cache = undefined
  }
}

const branchName = (theme: Theme, name: string): string =>
  `${theme.fg('accent', BRANCH)} ${theme.fg('text', name)}`

const toolCallLine = (theme: Theme, input: Fields): string => {
  const action = text(input.action) ?? ''
  const parts: string[] = []
  if (action === 'resume') {
    if (text(input.taskId) !== undefined) parts.push(task(theme, input.taskId))
    if (text(input.workspaceId) !== undefined)
      parts.push(theme.fg('dim', `checkout ${shortId(input.workspaceId)}`))
  } else if (action === 'isolate') {
    const branch = text(input.branch)
    const newBranch = text(input.newBranch)
    const from = text(input.from)
    if (branch !== undefined) parts.push(branchName(theme, branch))
    else if (newBranch !== undefined) {
      parts.push(
        `${theme.fg('dim', 'new')} ${branchName(theme, newBranch)}${from === undefined ? '' : theme.fg('dim', ` from ${from}`)}`
      )
    } else if (from !== undefined) parts.push(theme.fg('muted', `detached at ${from}`))
  }
  const toolName = 'workspace'
  const name = action === '' ? toolName : [toolName, action].join(' ')
  return `${theme.fg('toolTitle', theme.bold(name))}${parts.length === 0 ? '' : `  ${parts.join(GAP)}`}`
}

const SWITCH = 'switch at turn end →'

const statusLines = (
  theme: Theme,
  details: Fields
): { readonly summary: string; readonly more: Line[] } => {
  const cwd = text(details.cwd)
  const where = place(theme, {
    workspaceId: details.workspaceId,
    path: cwd,
    origin: details.origin,
  })
  const paused = objects(details.paused)
  const artifacts = text(details.artifactsPath)
  const summary = joined([
    where,
    head(theme, details.head),
    task(theme, details.taskId),
    paused.length === 0 ? '' : theme.fg('muted', `${paused.length} paused`),
  ])
  const more: Line[] = [
    ...(details.origin === 'managed' && cwd !== undefined ? [pathLine(theme, 'path', cwd)] : []),
    ...(artifacts === undefined ? [] : [pathLine(theme, 'artifacts', artifacts)]),
    ...paused.map(entry => {
      const entryPath = text(entry.path)
      return labelled(theme, 'paused', {
        text: [
          entryPath === undefined ? `checkout ${shortId(entry.workspaceId)}` : shortPath(entryPath),
          text(entry.head),
          typeof entry.taskId === 'string' ? `task ${shortId(entry.taskId)}` : undefined,
        ]
          .filter(part => part !== undefined)
          .join(GAP),
        color: 'muted',
      })
    }),
  ]
  return { summary, more }
}

const resumeLines = (
  theme: Theme,
  details: Fields
): { readonly summary: string; readonly more: Line[] } => {
  const { where, worktree } = managedPlace(theme, details.workspaceId, text(details.path))
  const lead =
    details.resumed === 'already-here'
      ? theme.fg('muted', 'already here')
      : theme.fg('accent', SWITCH)
  return {
    summary: joined([
      lead,
      details.resumed === 'already-here' ? '' : where,
      task(theme, details.taskId),
    ]),
    more: worktree === undefined ? [] : [pathLine(theme, 'path', worktree)],
  }
}

const MANAGED_WORKTREE_ID =
  /\/worktrees\/[^/]+\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\/|$)/i

const isolateLines = (
  theme: Theme,
  details: Fields
): { readonly summary: string; readonly more: Line[]; readonly always: Line[] } => {
  const path = text(details.path)
  const already = details.isolated === 'already-isolated'
  const alreadyId = already && path !== undefined ? MANAGED_WORKTREE_ID.exec(path)?.[1] : undefined
  let resolvedPlace: { readonly where: string; readonly worktree?: string }
  if (already) {
    resolvedPlace =
      alreadyId === undefined
        ? {
            where: path === undefined ? '' : theme.fg('text', shortPath(path)),
            worktree: undefined,
          }
        : managedPlace(theme, alreadyId, path)
  } else {
    resolvedPlace = managedPlace(theme, details.workspaceId, path)
  }
  const { where, worktree } = resolvedPlace
  const dirty = isObject(details.sourceDirty) ? details.sourceDirty : undefined
  const dirtyPath = dirty === undefined ? undefined : text(dirty.path)
  const always: Line[] =
    dirty === undefined
      ? []
      : [
          {
            lead: INDENT,
            text: `uncommitted changes not copied: ${String(dirty.tracked ?? 0)} tracked, ${String(dirty.untracked ?? 0)} untracked${dirtyPath === undefined ? '' : ` stay in ${shortPath(dirtyPath)}`}`,
            color: 'warning',
          },
        ]
  return {
    summary: joined([
      already ? theme.fg('muted', 'already isolated') : theme.fg('accent', SWITCH),
      where,
      head(theme, details.head),
    ]),
    more: worktree === undefined ? [] : [pathLine(theme, 'path', worktree)],
    always,
  }
}

const artifactsLines = (
  theme: Theme,
  details: Fields
): { readonly summary: string; readonly more: Line[] } => {
  const path = text(details.path)
  if (details.artifacts === 'ready') {
    return {
      summary: joined([
        path === undefined ? '' : theme.fg('text', shortPath(path)),
        task(theme, details.taskId),
      ]),
      more: [],
    }
  }
  if (details.artifacts !== 'switch-requested') return { summary: '', more: [] }
  const reason = text(details.reason)
  return {
    summary: joined([
      theme.fg('accent', 'switch at turn end first'),
      reason === undefined ? '' : theme.fg('muted', inlineCause(reason)),
    ]),
    more:
      reason === undefined
        ? []
        : [labelled(theme, 'reason', { text: oneLine(reason), color: 'muted' })],
  }
}

const toolResultLines = (
  theme: Theme,
  action: unknown,
  details: Fields,
  expanded: boolean,
  hints: Hints
): Line[] => {
  let shape:
    | { readonly summary: string; readonly more: Line[]; readonly always?: Line[] }
    | undefined
  if (
    typeof details.workspaceId === 'string' &&
    (action === 'status' || Array.isArray(details.paused))
  )
    shape = statusLines(theme, details)
  else if (typeof details.resumed === 'string') shape = resumeLines(theme, details)
  else if (typeof details.isolated === 'string') shape = isolateLines(theme, details)
  else if (typeof details.artifacts === 'string') shape = artifactsLines(theme, details)
  if (shape === undefined || shape.summary === '') return []
  const hint = shape.more.length === 0 ? '' : hintOf(expanded, hints)
  return [
    { left: shape.summary, hint: hint === '' ? '' : theme.fg('dim', hint) },
    ...(shape.always ?? []),
    ...(expanded ? shape.more : []),
  ]
}

class CallLine implements Component {
  private readonly tui: TerminalModule
  private readonly line: string
  private readonly backdrop: (line: string) => string
  private cache: { readonly width: number; readonly lines: string[] } | undefined

  constructor(tui: TerminalModule, line: string, backdrop: (line: string) => string) {
    this.tui = tui
    this.line = line
    this.backdrop = backdrop
  }

  render(width: number): string[] {
    if (this.cache?.width === width) return this.cache.lines
    const lines = [this.backdrop(this.tui.truncateToWidth(this.line, width, '…'))]
    this.cache = { width, lines }
    return lines
  }

  invalidate(): void {
    this.cache = undefined
  }
}

export const workspaceRenderers = (tui: TerminalModule): ToolRenderers => ({
  renderCall: (args, theme, context) => {
    const input = facts(args)
    return new CallLine(
      tui,
      toolCallLine(theme, isObject(input) ? input : {}),
      toolBackdrop(theme, context)
    )
  },
  renderResult: (result, options, theme, context) => {
    if (context.isError) {
      return new ErrorRow(
        tui,
        plain(contentText(result.content)),
        options.expanded,
        theme,
        context,
        toolBackdrop(theme, context)
      )
    }
    const details = facts(result.details)
    const input = facts(context.args)
    const action = isObject(input) ? input.action : undefined
    const lines = isObject(details)
      ? toolResultLines(theme, action, details, options.expanded, context)
      : []
    return new ToolRows(tui, lines, options.expanded, theme, toolBackdrop(theme, context))
  },
})
