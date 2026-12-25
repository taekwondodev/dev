import type { Theme, ToolRenderers } from '@earendil-works/pi-coding-agent'
import type { Component } from '@earendil-works/pi-tui'
import type { TerminalModule } from '../../core/terminal-module.ts'
import {
  EXPAND,
  type Fields,
  isObject,
  number,
  oneLine,
  plain,
  text as rawText,
} from '../shared.ts'
import { hinted, tokens, toolBackdrop } from './header.ts'
import { ErrorRow } from './error-row.ts'

const text = (value: unknown): string | undefined => {
  const valueText = rawText(value)
  return valueText === undefined ? undefined : oneLine(valueText)
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.flatMap(item => text(item) ?? []) : []

interface ReadState {
  source?: string
}

const hostOf = (url: string): string | undefined =>
  URL.canParse(url) ? new URL(url).host : undefined

const address = (tui: TerminalModule, theme: Theme, url: string): string => {
  const label = theme.fg('accent', url.replace(/^https:\/\//, ''))
  if (!URL.canParse(url)) return label
  const target = new URL(url)
  return target.protocol === 'https:' || target.protocol === 'http:'
    ? tui.hyperlink(label, target.href)
    : label
}

const resumeText = (continuation: string): string => {
  const match = /@(\d+)$/.exec(continuation)
  return match === null ? 'continuazione' : `da ${tokens(Number(match[1]))}`
}

class CallRow implements Component {
  private readonly tui: TerminalModule
  private readonly theme: Theme
  private readonly url: string | undefined
  private readonly notes: readonly string[]
  private readonly expanded: boolean
  private readonly state: ReadState
  private readonly backdrop: (line: string) => string
  private cache:
    | { readonly width: number; readonly source: string | undefined; readonly lines: string[] }
    | undefined

  constructor(
    tui: TerminalModule,
    theme: Theme,
    url: string | undefined,
    notes: readonly string[],
    expanded: boolean,
    state: ReadState,
    backdrop: (line: string) => string
  ) {
    this.tui = tui
    this.theme = theme
    this.url = url
    this.notes = notes
    this.expanded = expanded
    this.state = state
    this.backdrop = backdrop
  }

  render(width: number): string[] {
    const source = this.url ?? this.state.source
    if (this.cache?.width === width && this.cache.source === source) return this.cache.lines
    const { theme } = this
    const parts = [
      ...(source === undefined ? [] : [address(this.tui, theme, source)]),
      ...this.notes.map(note => theme.fg('dim', note)),
    ]
    const line = `${theme.fg('toolTitle', theme.bold('read url'))}  ${parts.join(theme.fg('dim', ' · '))}`
    const rows = this.expanded
      ? this.tui.wrapTextWithAnsi(line, Math.max(1, width))
      : [this.tui.truncateToWidth(line, width, '…')]
    const lines = rows.map(this.backdrop)
    this.cache = { width, source, lines }
    return lines
  }

  invalidate(): void {
    this.cache = undefined
  }
}

const TITLE_MIN = 12
const GAP = '  '

class FactsRow implements Component {
  private readonly tui: TerminalModule
  private readonly theme: Theme
  private readonly title: string | undefined
  private readonly facts: string
  private readonly hint: string
  private readonly backdrop: (line: string) => string
  private readonly hintWidth: number
  private readonly factsWidth: number
  private cache: { readonly width: number; readonly lines: string[] } | undefined

  constructor(
    tui: TerminalModule,
    theme: Theme,
    title: string | undefined,
    facts: string,
    hint: string,
    backdrop: (line: string) => string
  ) {
    this.tui = tui
    this.theme = theme
    this.title = title
    this.facts = facts
    this.hint = hint
    this.backdrop = backdrop
    this.hintWidth = tui.visibleWidth(hint)
    this.factsWidth = tui.visibleWidth(facts)
  }

  render(width: number): string[] {
    if (this.cache?.width === width) return this.cache.lines
    const room = width - this.hintWidth - 3 - this.factsWidth - GAP.length
    const titlePart =
      this.title === undefined || room < TITLE_MIN
        ? ''
        : this.theme.fg('muted', this.tui.truncateToWidth(this.title, room, '…')) + GAP
    const lines = [
      this.backdrop(
        this.tui.truncateToWidth(
          hinted(this.tui, titlePart + this.facts, this.hint, width),
          width,
          '…'
        )
      ),
    ]
    this.cache = { width, lines }
    return lines
  }

  invalidate(): void {
    this.cache = undefined
  }
}

const range = (details: Fields): string | undefined => {
  const end = number(details.end)
  const total = number(details.totalChars)
  if (end === undefined || total === undefined) return undefined
  const offset = number(details.offset) ?? 0
  return offset === 0 && end === total
    ? `${tokens(total)} caratteri`
    : `${tokens(offset)}–${tokens(end)} di ${tokens(total)} caratteri`
}

const factsLine = (
  theme: Theme,
  asked: string | undefined,
  details: Fields,
  limitations: readonly string[]
): string => {
  const dim = (value: string) => theme.fg('dim', value)
  const final = text(details.finalUrl)
  const moved =
    final !== undefined && asked !== undefined && hostOf(final) !== hostOf(asked)
      ? hostOf(final)
      : undefined
  const status = number(details.status)
  const method = text(details.method)
  const span = range(details)
  const more = text(details.continuation) !== undefined
  const last = details.complete === true && (number(details.offset) ?? 0) > 0
  let completeness: string[]
  if (more) completeness = [dim('continua')]
  else if (details.complete === true) completeness = last ? [dim('fine')] : []
  else completeness = [theme.fg('warning', 'tagliata')]

  return [
    ...(moved === undefined ? [] : [dim(`→ ${moved}`)]),
    ...(method === undefined ? [] : [dim(method)]),
    ...(status === undefined || (status >= 200 && status < 300)
      ? []
      : [theme.fg('warning', `HTTP ${status}`)]),
    ...(span === undefined ? [] : [dim(span)]),
    ...completeness,
    ...(limitations.length === 0
      ? []
      : [dim(`${limitations.length} ${limitations.length === 1 ? 'limite' : 'limiti'}`)]),
  ].join(dim(' · '))
}

const expandedLines = (
  tui: TerminalModule,
  theme: Theme,
  asked: string | undefined,
  details: Fields,
  limitations: readonly string[]
): string[] => {
  const title = text(details.title)
  const final = text(details.finalUrl)
  const facts = factsLine(theme, asked, details, limitations)
  const lines = [title === undefined ? facts : `${theme.fg('muted', title)}${GAP}${facts}`]
  if (final !== undefined && asked !== undefined && final !== asked)
    lines.push(`${theme.fg('dim', '  source  ')}${address(tui, theme, final)}`)
  for (const limitation of limitations) lines.push(theme.fg('dim', `  limite  ${limitation}`))
  const page = typeof details.text === 'string' ? plain(details.text).trimEnd() : ''
  if (page !== '') lines.push('', ...page.split('\n').map(row => theme.fg('toolOutput', row)))
  return lines
}

const failure = (
  details: Fields,
  content: readonly { readonly type: string; readonly text?: string }[]
): string => {
  const error = typeof details.error === 'string' ? details.error : undefined
  if (error === undefined) {
    return plain(
      content
        .flatMap(part => (part.type === 'text' && part.text !== undefined ? [part.text] : []))
        .join('\n')
    )
  }
  const limitations = Array.isArray(details.limitations)
    ? details.limitations.filter((item): item is string => typeof item === 'string')
    : []
  return plain([error, ...limitations].join('\n'))
}

export const readUrlRenderers = (tui: TerminalModule): ToolRenderers => ({
  renderCall: (args, theme, context) => {
    const input = isObject(args) ? args : {}
    const continuation = text(input.continuation)
    const notes = [
      ...(continuation === undefined ? [] : [resumeText(continuation)]),
      ...(input.render === 'browser' ? ['browser'] : []),
    ]
    return new CallRow(
      tui,
      theme,
      text(input.url),
      notes,
      context.expanded,
      context.state as ReadState,
      toolBackdrop(theme, context)
    )
  },
  renderResult: (result, options, theme, context) => {
    const details = isObject(result.details) ? result.details : {}
    if (context.isError || details.outcome === 'failed') {
      return new ErrorRow(
        tui,
        failure(details, result.content),
        options.expanded,
        theme,
        context,
        toolBackdrop(theme, context)
      )
    }
    const state = context.state as ReadState
    const source = text(details.finalUrl) ?? text(details.requestedUrl)
    if (source !== undefined) state.source = source
    const asked = isObject(context.args) ? text(context.args.url) : undefined
    const limitations = strings(details.limitations)
    if (options.expanded) {
      return new tui.Text(expandedLines(tui, theme, asked, details, limitations).join('\n'), 0, 0)
    }
    const hint = theme.fg('dim', `${context.keyText(EXPAND)} per leggere`)
    return new FactsRow(
      tui,
      theme,
      text(details.title),
      factsLine(theme, asked, details, limitations),
      hint,
      toolBackdrop(theme, context)
    )
  },
})
