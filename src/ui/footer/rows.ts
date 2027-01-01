import type { MessageRenderer, Theme, ToolRenderers } from '@earendil-works/pi-coding-agent'
import type { Component } from '@earendil-works/pi-tui'
import type { TerminalModule } from '../../core/terminal-module.ts'
import { EXPAND, type Fields, type Hints, isObject, number, plain, text } from '../shared.ts'
import { ErrorRow } from './error-row.ts'
import {
  agentHeader,
  cause,
  effortText,
  glyph,
  hinted,
  panel,
  plainDeep,
  type Role,
  shortDuration,
  shortModel,
  type Status,
  STATUS_ORDER,
  STATUS_WORDS,
  statusOf,
  taskText,
  title,
  tokens,
  toolBackdrop,
} from './header.ts'
import { cachedSession, sessionRead, type SessionWindow } from './session.ts'

const ANSWER_LINES = 22

interface Known {
  readonly role: Role
  readonly taskId: string
  readonly process?: true
  readonly command?: string
  readonly active?: boolean
}

const known = new Map<string, Known>()
const KNOWN_RUNS = 512

export const forgetRuns = (): void => {
  known.clear()
}

const remember = (id: string, value: Known): void => {
  known.delete(id)
  known.set(id, value)
  while (known.size > KNOWN_RUNS) {
    const oldest = known.keys().next().value
    if (oldest === undefined) break
    known.delete(oldest)
  }
}

const firstLine = (value: string): string =>
  value
    .split('\n')
    .find(line => line.trim() !== '')
    ?.trim() ?? ''

const invokedSkill = (prompt: unknown): string | undefined => {
  const match = typeof prompt === 'string' ? /^\s*\/skill:(\S+)/.exec(prompt) : null
  return match?.[1]
}

const roleOf = (fields: Fields): Role => {
  const skill = text(fields.invokedSkill)
  const access = text(fields.access)
  return {
    ...(skill === undefined ? {} : { skill }),
    ...(access === undefined ? {} : { access }),
  }
}

const isActiveStatus = (status: unknown): boolean => status === 'running' || status === 'waiting'

const knownOf = (run: Fields, command?: string): Known => {
  const resolvedCommand = command ?? text(run.command)
  return {
    role: roleOf(run),
    taskId: text(run.taskId) ?? '',
    ...(run.kind === 'process' || resolvedCommand !== undefined ? { process: true } : {}),
    ...(resolvedCommand === undefined ? {} : { command: resolvedCommand }),
    ...(typeof run.status === 'string' ? { active: isActiveStatus(run.status) } : {}),
  }
}

const rememberRun = (run: Fields, command?: string): void => {
  const id = text(run.id)
  if (id === undefined) return
  const prev = known.get(id)
  const fresh = knownOf(run, command)
  const skill = fresh.role.skill ?? prev?.role.skill
  const access = fresh.role.access ?? prev?.role.access
  const role: Role = {
    ...(skill === undefined ? {} : { skill }),
    ...(access === undefined ? {} : { access }),
  }
  const resolvedCommand = fresh.command ?? prev?.command
  const resolvedActive = fresh.active ?? prev?.active
  remember(id, {
    role,
    taskId: fresh.taskId || prev?.taskId || '',
    ...(fresh.process === true || prev?.process === true ? { process: true } : {}),
    ...(resolvedCommand === undefined ? {} : { command: resolvedCommand }),
    ...(resolvedActive === undefined ? {} : { active: resolvedActive }),
  })
}

const HEX_REF = /^[0-9a-f][0-9a-f-]*$/i
const UUID_PREFIX =
  /^[0-9a-f]{6,8}$|^[0-9a-f]{8}-(?:[0-9a-f]{0,4}|[0-9a-f]{4}-(?:[0-9a-f]{0,4}|[0-9a-f]{4}-(?:[0-9a-f]{0,4}|[0-9a-f]{4}-[0-9a-f]{0,12})))$/i

const idPrefix = (ref: string): string | undefined =>
  ref.length <= 36 && HEX_REF.test(ref) && ref.replaceAll('-', '').length >= 6
    ? ref.toLowerCase()
    : undefined

const lookupRun = (
  ref: unknown,
  preferActive = false
): { readonly id: string; readonly entry: Known } | undefined => {
  if (typeof ref !== 'string') return undefined
  const trimmed = ref.trim()
  if (trimmed === '') return undefined
  const exact = known.get(trimmed)
  if (exact !== undefined) return { id: trimmed, entry: exact }
  const prefix = idPrefix(trimmed)
  const matches: { readonly id: string; readonly entry: Known }[] = []
  for (const [id, entry] of known) {
    if (entry.taskId !== trimmed && (prefix === undefined || !id.startsWith(prefix))) continue
    matches.push({ id, entry })
  }
  if (preferActive) {
    const activeMatches = matches.filter(({ entry }) => entry.active === true)
    if (activeMatches.length === 1) return activeMatches[0]
    if (activeMatches.length > 1) return undefined
  }
  return matches.length === 1 ? matches[0] : undefined
}

const unknownRun = (ref: unknown): string => {
  if (typeof ref !== 'string') return ''
  const trimmed = ref.trim()
  return UUID_PREFIX.test(trimmed) ? trimmed.slice(0, 8) : taskText(trimmed)
}

const subject = (theme: Theme, entry: Known | undefined, id: unknown): string => {
  if (entry === undefined) return theme.fg('muted', unknownRun(id))
  if (entry.command !== undefined) return theme.fg('muted', `$ ${firstLine(entry.command)}`)
  if (entry.process === true) return theme.fg('muted', `$ ${taskText(entry.taskId)}`)
  return `${theme.fg('accent', title(entry.role))} ${theme.fg('muted', taskText(entry.taskId))}`
}

const named = (theme: Theme, ref: unknown, preferActive = false): string =>
  subject(theme, lookupRun(ref, preferActive)?.entry, ref)

const callLine = (theme: Theme, action: string, rest = ''): string =>
  theme.fg('toolTitle', theme.bold(`work ${action}`)) + (rest === '' ? '' : `  ${rest}`)

const counts = (statuses: readonly Status[]): string => {
  const byStatus = new Map<Status, number>()
  for (const status of statuses) byStatus.set(status, (byStatus.get(status) ?? 0) + 1)
  return [...byStatus]
    .toSorted(([left], [right]) => STATUS_ORDER[left] - STATUS_ORDER[right])
    .map(([status, count]) => `${count} ${STATUS_WORDS[status]}`)
    .join(' · ')
}

const kilobytes = (value: string): string => `${(Buffer.byteLength(value) / 1024).toFixed(1)} KB`

interface CallState {
  launch?: string
  runId?: string
}

class LaunchRow implements Component {
  private readonly tui: TerminalModule
  private readonly header: string
  private readonly state: CallState
  private readonly backdrop: ((line: string) => string) | undefined
  private cache:
    | { readonly width: number; readonly launch: string | undefined; readonly lines: string[] }
    | undefined

  constructor(
    tui: TerminalModule,
    header: string,
    state: CallState,
    backdrop?: (line: string) => string
  ) {
    this.tui = tui
    this.header = header
    this.state = state
    this.backdrop = backdrop
  }

  render(width: number): string[] {
    const { launch } = this.state
    if (this.cache?.width === width && this.cache.launch === launch) return this.cache.lines
    const line = launch === undefined ? this.header : `${this.header}   ${launch}`
    const cut = this.tui.truncateToWidth(line, width, '…')
    const lines = [this.backdrop === undefined ? cut : this.backdrop(cut)]
    this.cache = { width, launch, lines }
    return lines
  }

  invalidate(): void {
    this.cache = undefined
  }
}

class RefRow implements Component {
  private readonly tui: TerminalModule
  private readonly theme: Theme
  private readonly action: string
  private readonly ref: unknown
  private readonly suffix: string
  private readonly state: CallState
  private readonly preferActive: boolean
  private readonly backdrop: ((line: string) => string) | undefined
  private cache:
    | { readonly width: number; readonly runId: string | undefined; readonly lines: string[] }
    | undefined

  constructor(
    tui: TerminalModule,
    theme: Theme,
    action: string,
    ref: unknown,
    suffix: string,
    state: CallState,
    preferActive = false,
    backdrop?: (line: string) => string
  ) {
    this.tui = tui
    this.theme = theme
    this.action = action
    this.ref = ref
    this.suffix = suffix
    this.state = state
    this.preferActive = preferActive
    this.backdrop = backdrop
  }

  render(width: number): string[] {
    const { runId } = this.state
    if (this.cache?.width === width && this.cache.runId === runId) return this.cache.lines
    const resolved = runId === undefined ? undefined : known.get(runId)
    const who =
      resolved === undefined
        ? named(this.theme, this.ref, this.preferActive)
        : subject(this.theme, resolved, runId)
    const cut = this.tui.truncateToWidth(
      callLine(this.theme, this.action, who + this.suffix),
      width,
      '…'
    )
    const lines = [this.backdrop === undefined ? cut : this.backdrop(cut)]
    this.cache = { width, runId, lines }
    return lines
  }

  invalidate(): void {
    this.cache = undefined
  }
}

const renderCall = (
  tui: TerminalModule,
  args: unknown,
  theme: Theme,
  state: CallState,
  backdrop?: (line: string) => string
): Component => {
  const input = isObject(args) ? args : {}
  const action = text(input.action) ?? 'work'
  switch (action) {
    case 'delegate': {
      const skill = text(input.skill) ?? invokedSkill(input.prompt)
      const role: Role = {
        ...(skill === undefined ? {} : { skill }),
        access: text(input.access) ?? 'read-only',
      }
      const continues = text(input.continueId)
      const header = agentHeader(theme, role, text(input.taskId) ?? '')
      return new LaunchRow(
        tui,
        continues === undefined
          ? header
          : `${header}  ${theme.fg('dim', 'continua')} ${named(theme, continues)}`,
        state,
        backdrop
      )
    }
    case 'process':
      return new LaunchRow(
        tui,
        `${theme.fg('toolTitle', theme.bold(`$ ${firstLine(text(input.command) ?? '')}`))}  ${theme.fg('muted', taskText(text(input.taskId) ?? ''))}`,
        state,
        backdrop
      )
    case 'inspect': {
      const stream = text(input.stream)
      const at =
        stream === undefined ? '' : theme.fg('dim', ` · ${stream} da ${number(input.offset) ?? 0}`)
      return new RefRow(tui, theme, 'inspect', input.id, at, state, false, backdrop)
    }
    case 'cancel':
      return input.id === undefined
        ? new tui.Text(callLine(theme, 'cancel', theme.fg('muted', 'tutto')), 0, 0)
        : new RefRow(tui, theme, 'cancel', input.id, '', state, true, backdrop)
    default:
      return new tui.Text(callLine(theme, action), 0, 0)
  }
}

const runState = (theme: Theme, run: Fields): string => {
  const status = statusOf(run.status)
  const exitCode = number(run.exitCode)
  const parts = [STATUS_WORDS[status]]
  if (exitCode !== undefined) parts.push(`exit ${exitCode}`)
  const error = text(run.error)
  return `${glyph(theme, status)} ${theme.fg('dim', parts.join(' · '))}${error === undefined ? '' : `  ${theme.fg('muted', cause(error))}`}`
}

const launchMeta = (theme: Theme, run: Fields): string => {
  const requested = isObject(run.requested) ? run.requested : {}
  const model = text(requested.model) ?? text(run.model)
  const effort = text(requested.effort)
  const access = text(run.access)
  const parts = [
    ...(model === undefined ? [] : [theme.fg('dim', shortModel(model))]),
    ...(effort === undefined ? [] : [effortText(theme, effort)]),
    ...(access === undefined ? [] : [theme.fg('dim', access)]),
  ]
  return parts.join(theme.fg('dim', ' · '))
}

const outputOf = (entry: Fields): { readonly stream: string; readonly text: string }[] =>
  (Array.isArray(entry.logs) ? entry.logs.filter(isObject) : []).flatMap(log =>
    log.available === true && typeof log.text === 'string' && log.text !== ''
      ? [{ stream: String(log.stream), text: log.text }]
      : []
  )

const resultLines = (
  args: Fields,
  details: Fields,
  expanded: boolean,
  theme: Theme,
  hints: Hints,
  state: CallState
): string[] => {
  const action = text(args.action)
  const expand = theme.fg('dim', `   ${hints.keyText(EXPAND)} per leggere`)
  const expandDetails = theme.fg('dim', `   ${hints.keyText(EXPAND)} per i dettagli`)
  if (details.kind === 'run' && isObject(details.run)) {
    const { run } = details
    const id = text(run.id)
    rememberRun(run, action === 'process' ? text(args.command) : undefined)
    if (id !== undefined && action === 'cancel') state.runId = id
    if (action === 'delegate') {
      state.launch = launchMeta(theme, run)
      return []
    }
    if (action === 'process') return []
    return [runState(theme, run)]
  }
  if (details.kind === 'runs' && isObject(details.runs)) {
    const records = Array.isArray(details.runs.records) ? details.runs.records.filter(isObject) : []
    for (const record of records) rememberRun(record)
    const summary =
      records.length === 0 ? 'no runs' : counts(records.map(record => statusOf(record.status)))
    const blocked =
      details.runs.agentsBlocked === true ? theme.fg('warning', ' · new agents blocked') : ''
    const lines = [theme.fg('dim', summary) + blocked]
    if (expanded) {
      for (const record of records) {
        lines.push(
          `  ${glyph(theme, statusOf(record.status))} ${subject(theme, known.get(String(record.id)) ?? knownOf(record), record.id)}`
        )
      }
    }
    return lines
  }
  if (
    details.kind === 'inspection' &&
    isObject(details.inspection) &&
    isObject(details.inspection.run)
  ) {
    const inspection = details.inspection.run
    const id = text(inspection.id)
    rememberRun(inspection)
    if (id !== undefined) state.runId = id
    const meta: (readonly [string, string])[] = []
    const previews = Array.isArray(inspection.previewUrls)
      ? inspection.previewUrls.filter((item): item is string => typeof item === 'string')
      : []
    for (const [label, value] of [
      ['preview', previews.length > 0 ? previews.join(', ') : undefined],
      ['task', text(inspection.workflowTaskId)],
      ['worktree', isObject(inspection.worktree) ? text(inspection.worktree.path) : undefined],
      ['cwd', text(inspection.cwd)],
    ] as const) {
      if (value !== undefined) meta.push([label, value])
    }
    const logs = outputOf(details.inspection)
    const hasDetails = meta.length > 0 || logs.length > 0
    const lines = [runState(theme, inspection) + (!expanded && hasDetails ? expandDetails : '')]
    if (expanded) {
      for (const [label, value] of meta) lines.push(theme.fg('dim', `  ${label}  ${value}`))
      for (const log of logs) {
        const preview = log.text.trimEnd().split('\n')
        const shown = preview.slice(0, ANSWER_LINES).map(row => theme.fg('toolOutput', `  ${row}`))
        if (preview.length > ANSWER_LINES)
          shown.push(theme.fg('dim', `  … ${preview.length - ANSWER_LINES} righe in più`))
        lines.push('', theme.fg('muted', `  ${log.stream}`), ...shown)
      }
    }
    return lines
  }
  if (details.kind === 'log' && isObject(details.log)) {
    const { log } = details
    if (log.available !== true) return [theme.fg('dim', text(log.reason) ?? 'log unavailable')]
    const page = typeof log.text === 'string' ? log.text : ''
    const next = number(log.nextOffset)
    const line = theme.fg(
      'dim',
      `${kilobytes(page)} letti · ${next === undefined ? 'fine' : `continua da ${next}`}`
    )
    return expanded
      ? [line, '', ...page.split('\n').map(row => theme.fg('toolOutput', row))]
      : [line + expand]
  }
  if (details.kind === 'dispatch' && isObject(details.dispatch)) {
    const { dispatch } = details
    const fallback = isObject(dispatch.default) ? text(dispatch.default.model) : undefined
    const rules = isObject(dispatch.rules) ? Object.entries(dispatch.rules) : []
    const lines = [
      theme.fg(
        'dim',
        `default ${fallback === undefined ? 'Pi' : shortModel(fallback)} · ${rules.length} regole`
      ),
    ]
    if (expanded) {
      for (const [name, rule] of rules) {
        const model = isObject(rule) ? text(rule.model) : undefined
        const effort = isObject(rule) ? text(rule.effort) : undefined
        lines.push(
          theme.fg(
            'dim',
            `  ${name}  ${[model === undefined ? undefined : shortModel(model), effort].filter(Boolean).join(' · ')}`
          )
        )
      }
    }
    return lines
  }
  return []
}

export const workRenderers = (tui: TerminalModule): ToolRenderers => ({
  renderCall: (args, theme, context) =>
    renderCall(
      tui,
      plainDeep(args),
      theme,
      context.state as CallState,
      toolBackdrop(theme, context)
    ),
  renderResult: (result, options, theme, context) => {
    if (context.isError) {
      const message = plain(
        result.content.flatMap(part => (part.type === 'text' ? [part.text] : [])).join('\n')
      )
      return new ErrorRow(
        tui,
        message,
        options.expanded,
        theme,
        context,
        toolBackdrop(theme, context)
      )
    }
    const args = plainDeep(context.args)
    const details = plainDeep(result.details)
    const lines = resultLines(
      isObject(args) ? args : {},
      isObject(details) ? details : {},
      options.expanded,
      theme,
      context,
      context.state as CallState
    )
    return new tui.Text(lines.join('\n'), 0, 0)
  },
})

export const resultSummary = (answer: string): string => {
  const fenced = /^```json\n([\s\S]*?)\n```/.exec(answer.trimStart())
  const jsonText = fenced?.[1]
  if (jsonText !== undefined) {
    try {
      const value: unknown = JSON.parse(jsonText)
      if (isObject(value) && text(value.format) !== undefined && text(value.status) !== undefined) {
        const lists = Object.entries(value)
          .filter(([, item]) => Array.isArray(item))
          .map(([key, item]) => `${(item as unknown[]).length} ${key}`)
        return plain([value.format, value.status, ...lists].join(' · '))
      }
    } catch {}
  }
  return firstLine(answer)
}

interface ResultItem {
  readonly entry: Fields
  readonly facts: Fields
}

const resultsOf = (details: unknown): ResultItem[] => {
  if (!isObject(details) || !Array.isArray(details.outcomes)) return []
  const factsById = new Map<unknown, Fields>()
  if (Array.isArray(details.children))
    for (const item of details.children)
      if (isObject(item) && !factsById.has(item.id)) factsById.set(item.id, item)
  return details.outcomes
    .filter(isObject)
    .map(entry => ({ entry, facts: factsById.get(entry.id) ?? {} }))
}

const windowOf = (facts: Fields): SessionWindow => {
  const since = number(facts.startedAt)
  const until = number(facts.completedAt)
  return {
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
  }
}

const resultLog = (entry: Fields): Fields | undefined =>
  (Array.isArray(entry.logs) ? entry.logs.filter(isObject) : []).find(
    log => log.stream === 'result' && log.available === true
  )

const answerOf = (item: ResultItem): string | undefined => {
  const log = resultLog(item.entry)
  const inline =
    log !== undefined && typeof log.text === 'string' && log.text.trim() !== ''
      ? log.text
      : undefined
  if (inline !== undefined && log?.truncated !== true) return inline
  const path = text(item.facts.sessionFile)
  if (path !== undefined) {
    const read = cachedSession(path, windowOf(item.facts))
    if (read?.state === 'ready' && read.answer !== undefined) return read.answer
  }
  return inline
}

const needsSession = (item: ResultItem, expanded: boolean): boolean => {
  if (item.entry.kind !== 'agent') return false
  if (expanded) return true
  const log = resultLog(item.entry)
  return log === undefined || typeof log.text !== 'string' || log.text.trim() === ''
}

const metaLine = (theme: Theme, { entry, facts }: ResultItem): string => {
  const usage = isObject(entry.usage) ? number(entry.usage.total) : undefined
  const started = number(facts.startedAt)
  const completed = number(facts.completedAt)
  const turns = number(facts.turns)
  const toolUses = number(facts.toolUses)
  const model = text(entry.model)
  const effort = text(facts.effort)
  const muted = (value: string) => theme.fg('muted', value)
  const parts = [
    ...(model === undefined ? [] : [muted(shortModel(model))]),
    ...(effort === undefined ? [] : [effortText(theme, effort)]),
    ...(turns === undefined ? [] : [muted(`${turns} ${turns === 1 ? 'turn' : 'turns'}`)]),
    ...(toolUses === undefined || toolUses === 0
      ? []
      : [muted(`${toolUses} ${toolUses === 1 ? 'call' : 'calls'}`)]),
    ...(usage === undefined ? [] : [muted(`${tokens(usage)} tokens`)]),
    ...(started === undefined || completed === undefined
      ? []
      : [muted(shortDuration(completed - started))]),
  ]
  return parts.join(muted(' · '))
}

const trailLines = (theme: Theme, item: ResultItem): string[] => {
  const path = text(item.facts.sessionFile)
  const read = path === undefined ? undefined : cachedSession(path, windowOf(item.facts))
  if (read === undefined || read.state === 'missing')
    return [theme.fg('dim', 'agent session unavailable')]
  if (read.state === 'loading') return [theme.fg('dim', '…')]
  if (read.state === 'oversized')
    return [
      theme.fg('dim', `agent session too large (${(read.bytes / 1024 / 1024).toFixed(1)} MB)`),
    ]
  if (read.trail.length === 0) return [theme.fg('dim', 'no tools used')]
  return read.trail.map((calls, index) =>
    theme.fg('dim', `${String(index + 1).padEnd(4)}${calls.join(' · ')}`)
  )
}

const agentBlock = (
  tui: TerminalModule,
  theme: Theme,
  item: ResultItem,
  expanded: boolean,
  hints: Hints,
  width: number
): Component[] => {
  const { entry } = item
  const status = statusOf(entry.status)
  const name = `${glyph(theme, status)} ${agentHeader(theme, roleOf(entry), text(entry.taskId) ?? '')}`
  const meta = `  ${metaLine(theme, item)}`
  const error = text(entry.error)
  const answer = answerOf(item)
  const failure = status === 'failed' ? error : undefined
  if (!expanded) {
    let tail: string
    if (failure !== undefined) tail = theme.fg('muted', cause(failure))
    else if (answer === undefined) tail = theme.fg('dim', error === undefined ? '…' : cause(error))
    else tail = theme.fg('muted', resultSummary(answer))
    const header = hinted(
      tui,
      name,
      theme.fg('dim', `${hints.keyText(EXPAND)} per i dettagli`),
      width
    )
    const summary = tui.truncateToWidth(`${theme.fg('dim', '└ ')}${tail}`, width, '…')
    return [new tui.Text([header, meta, summary].join('\n'), 0, 0)]
  }
  const parts: Component[] = [new tui.Text([name, meta].join('\n'), 0, 0), new tui.Spacer(1)]
  if (text(item.facts.sessionFile) !== undefined) {
    parts.push(
      new tui.Text(theme.fg('muted', 'Agent work'), 2, 0),
      new tui.Text(trailLines(theme, item).join('\n'), 2, 0),
      new tui.Spacer(1)
    )
  }
  if (answer !== undefined) {
    const lines = answer.split('\n')
    const shown = lines.slice(0, ANSWER_LINES).map(line => theme.fg('text', line))
    if (lines.length > ANSWER_LINES)
      shown.push(theme.fg('dim', `… ${lines.length - ANSWER_LINES} righe in più`))
    parts.push(
      new tui.Text(theme.fg('muted', 'Answer'), 2, 0),
      new tui.Text(shown.join('\n'), 2, 0)
    )
  }
  if (error !== undefined) {
    if (answer !== undefined) parts.push(new tui.Spacer(1))
    parts.push(
      new tui.Text(theme.fg('muted', 'Error'), 2, 0),
      new tui.Text(theme.fg('text', error.trim()), 2, 0)
    )
  }
  if (answer === undefined && error === undefined) {
    parts.push(
      new tui.Text(theme.fg('muted', 'Answer'), 2, 0),
      new tui.Text(theme.fg('dim', '…'), 2, 0)
    )
  }
  return parts
}

const commandName = (entry: Fields): string => {
  const direct = text(entry.command)
  if (direct !== undefined && direct.trim() !== '') return `$ ${firstLine(direct)}`
  const id = text(entry.id)
  const command = id === undefined ? undefined : known.get(id)?.command
  return command === undefined
    ? `$ ${taskText(text(entry.taskId) ?? '')}`
    : `$ ${firstLine(command)}`
}

class CommandRow implements Component {
  private readonly tui: TerminalModule
  private readonly left: string
  private readonly hint: string
  private readonly details: Component
  private cache: { readonly width: number; readonly lines: string[] } | undefined

  constructor(
    tui: TerminalModule,
    theme: Theme,
    mark: string,
    entry: Fields,
    meta: readonly string[],
    expanded: boolean,
    hints: Hints
  ) {
    this.tui = tui
    const output = outputOf(entry)
    const error = text(entry.error)
    this.left = `${mark} ${theme.fg('toolTitle', theme.bold(commandName(entry)))}${meta.length === 0 ? '' : theme.fg('dim', `  ${meta.join(' · ')}`)}`
    this.hint =
      expanded || (output.length === 0 && error === undefined)
        ? ''
        : theme.fg('dim', `${hints.keyText(EXPAND)} per l'output`)
    const lines: string[] = []
    if (error !== undefined) {
      lines.push(
        `${theme.fg('dim', '└ ')}${expanded ? theme.fg('text', error.trim()) : theme.fg('muted', cause(error))}`
      )
    }
    if (expanded) {
      for (const log of output) {
        lines.push(
          '',
          theme.fg('muted', `  ${log.stream}`),
          ...log.text
            .trimEnd()
            .split('\n')
            .map(row => theme.fg('toolOutput', `  ${row}`))
        )
      }
    }
    this.details = new tui.Text(lines.join('\n'), 0, 0)
  }

  render(width: number): string[] {
    if (this.cache?.width === width) return this.cache.lines
    const header =
      this.hint === ''
        ? this.tui.wrapTextWithAnsi(this.left, Math.max(1, width))
        : [hinted(this.tui, this.left, this.hint, width)]
    const lines = [...header, ...this.details.render(width)]
    this.cache = { width, lines }
    return lines
  }

  invalidate(): void {
    this.cache = undefined
    this.details.invalidate()
  }
}

const commandRow = (
  tui: TerminalModule,
  theme: Theme,
  { entry, facts }: ResultItem,
  expanded: boolean,
  hints: Hints
): Component => {
  const status = statusOf(entry.status)
  const exitCode = number(entry.exitCode)
  const failed = status === 'failed' || (exitCode !== undefined && exitCode !== 0)
  const mark = status === 'completed' && failed ? theme.fg('error', '✗') : glyph(theme, status)
  const started = number(facts.startedAt)
  const completed = number(facts.completedAt)
  const meta = [
    ...(exitCode === undefined ? [] : [`exit ${exitCode}`]),
    ...(started === undefined || completed === undefined
      ? []
      : [shortDuration(completed - started)]),
  ]
  return new CommandRow(tui, theme, mark, entry, meta, expanded, hints)
}

const quietRow = (
  tui: TerminalModule,
  theme: Theme,
  entry: Fields,
  quietSeconds: number,
  expanded: boolean,
  hints: Hints
): Component => {
  const running = number(entry.runningSeconds)
  const meta = [
    `quiet ${shortDuration(quietSeconds * 1000)}`,
    ...(running === undefined ? [] : [`running ${shortDuration(running * 1000)}`]),
  ]
  return new CommandRow(
    tui,
    theme,
    theme.fg('warning', theme.bold('!')),
    entry,
    meta,
    expanded,
    hints
  )
}

class ResultView implements Component {
  private readonly tui: TerminalModule
  private readonly items: readonly ResultItem[]
  private readonly expanded: boolean
  private readonly theme: Theme
  private readonly hints: Hints
  private cache:
    | { readonly width: number; readonly key: string; readonly lines: string[] }
    | undefined

  constructor(
    tui: TerminalModule,
    items: readonly ResultItem[],
    expanded: boolean,
    theme: Theme,
    hints: Hints
  ) {
    this.tui = tui
    this.items = items
    this.expanded = expanded
    this.theme = theme
    this.hints = hints
  }

  private key(): string {
    return this.items
      .map(item => {
        const path = text(item.facts.sessionFile)
        return path === undefined ? '' : (cachedSession(path, windowOf(item.facts))?.state ?? '')
      })
      .join('|')
  }

  render(width: number): string[] {
    const key = this.key()
    if (this.cache?.width === width && this.cache.key === key) return this.cache.lines
    const box = new this.tui.Box(1, 1, panel(this.theme))
    this.items.forEach((item, index) => {
      if (index > 0) box.addChild(new this.tui.Spacer(1))
      if (item.entry.kind === 'process')
        box.addChild(commandRow(this.tui, this.theme, item, this.expanded, this.hints))
      else {
        for (const part of agentBlock(
          this.tui,
          this.theme,
          item,
          this.expanded,
          this.hints,
          width - 2
        ))
          box.addChild(part)
      }
    })
    const lines = [...box.render(width)]
    this.cache = { width, key, lines }
    return lines
  }

  invalidate(): void {
    this.cache = undefined
  }
}

export const createOutcomeRenderer =
  (tui: TerminalModule): MessageRenderer =>
  (message, options, theme) => {
    const items = resultsOf(plainDeep(message.details))
    if (items.length === 0) return undefined
    for (const item of items) {
      rememberRun(item.entry)
      const path = text(item.facts.sessionFile)
      if (path !== undefined && needsSession(item, options.expanded))
        sessionRead(path, windowOf(item.facts))
    }
    return new ResultView(tui, items, options.expanded, theme, options)
  }

const quietOf = (details: unknown): { readonly entry: Fields; readonly quietSeconds: number }[] => {
  if (!isObject(details) || !Array.isArray(details.quiet)) return []
  const out: { readonly entry: Fields; readonly quietSeconds: number }[] = []
  for (const item of details.quiet) {
    if (!isObject(item)) continue
    const quietSeconds = number(item.quietSeconds)
    if (quietSeconds !== undefined) out.push({ entry: item, quietSeconds })
  }
  return out
}

export const createQuietRenderer =
  (tui: TerminalModule): MessageRenderer =>
  (message, options, theme) => {
    const quiet = quietOf(plainDeep(message.details))
    if (quiet.length === 0) return undefined
    const box = new tui.Box(1, 1, panel(theme))
    quiet.forEach(({ entry, quietSeconds }, index) => {
      rememberRun(entry)
      if (index > 0) box.addChild(new tui.Spacer(1))
      box.addChild(quietRow(tui, theme, entry, quietSeconds, options.expanded, options))
    })
    return box
  }

class PanelRow implements Component {
  private readonly tui: TerminalModule
  private readonly header: string
  private readonly hint: string
  private readonly lines: readonly string[]
  private readonly theme: Theme
  private cache: { readonly width: number; readonly lines: string[] } | undefined

  constructor(
    tui: TerminalModule,
    header: string,
    hint: string,
    lines: readonly string[],
    theme: Theme
  ) {
    this.tui = tui
    this.header = header
    this.hint = hint
    this.lines = lines
    this.theme = theme
  }

  render(width: number): string[] {
    if (this.cache?.width === width) return this.cache.lines
    const box = new this.tui.Box(1, 1, panel(this.theme))
    box.addChild(
      new this.tui.Text(
        [hinted(this.tui, this.header, this.hint, Math.max(1, width - 2)), ...this.lines].join(
          '\n'
        ),
        0,
        0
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

export const createRecoveryRenderer =
  (tui: TerminalModule): MessageRenderer =>
  (message, options, theme) => {
    const details = plainDeep(message.details)
    if (!isObject(details)) return undefined
    const runs = Array.isArray(details.attempts)
      ? details.attempts.filter((id): id is string => typeof id === 'string')
      : []
    if (Array.isArray(details.runs)) {
      for (const entry of details.runs) if (isObject(entry)) rememberRun(entry)
    }
    const unreadable = Array.isArray(details.unavailable)
      ? details.unavailable.filter(isObject)
      : []
    if (runs.length === 0 && unreadable.length === 0) return undefined
    const summary = [
      ...(runs.length === 0 ? [] : [`${runs.length} saved ${runs.length === 1 ? 'run' : 'runs'}`]),
      ...(unreadable.length === 0 ? [] : [`${unreadable.length} unreadable`]),
      'none restarted',
    ].join(' · ')
    const lines = options.expanded
      ? [
          ...runs.map(id => `  ${subject(theme, known.get(id), id)}`),
          ...unreadable.map(
            entry =>
              `  ${theme.fg('error', '✗')} ${theme.fg('muted', String(entry.id ?? '').slice(0, 8))}  ${theme.fg('dim', cause(text(entry.error) ?? ''))}`
          ),
        ]
      : []
    const hint = options.expanded
      ? ''
      : theme.fg('dim', `${options.keyText(EXPAND)} per i dettagli`)
    return new PanelRow(
      tui,
      callLine(theme, 'recovery', theme.fg('muted', summary)),
      hint,
      lines,
      theme
    )
  }
