import type { Theme } from '@earendil-works/pi-coding-agent'
import type { Component } from '@earendil-works/pi-tui'
import type { TerminalModule } from '../../core/terminal-module.ts'
import { EXPAND, type Hints, oneLine } from '../shared.ts'
import { cause, hinted } from './header.ts'

export class ErrorRow implements Component {
  private readonly tui: TerminalModule
  private readonly message: string
  private readonly expanded: boolean
  private readonly theme: Theme
  private readonly hints: Hints
  private readonly backdrop: ((line: string) => string) | undefined
  private readonly short: string
  private readonly hasDetails: boolean
  private cache: { readonly width: number; readonly lines: string[] } | undefined

  constructor(
    tui: TerminalModule,
    message: string,
    expanded: boolean,
    theme: Theme,
    hints: Hints,
    backdrop?: (line: string) => string
  ) {
    this.tui = tui
    this.message = message
    this.expanded = expanded
    this.theme = theme
    this.hints = hints
    this.backdrop = backdrop
    this.short = cause(message)
    this.hasDetails = this.short !== oneLine(message).trim()
  }

  render(width: number): string[] {
    if (this.cache?.width === width) return this.cache.lines
    const mark = `${this.theme.fg('error', '✗')} `
    const apply = (line: string): string =>
      this.backdrop === undefined ? line : this.backdrop(line)
    let lines: string[]
    if (this.expanded) {
      lines = this.tui
        .wrapTextWithAnsi(this.message.trim(), Math.max(1, width - 2))
        .map((row, index) => {
          const line = (index === 0 ? mark : '  ') + this.theme.fg('text', row)
          return apply(
            this.tui.visibleWidth(line) > width ? this.tui.truncateToWidth(line, width, '…') : line
          )
        })
    } else {
      const hint = this.hasDetails
        ? this.theme.fg('dim', `${this.hints.keyText(EXPAND)} per i dettagli`)
        : ''
      lines = [
        apply(
          this.tui.truncateToWidth(
            hinted(this.tui, mark + this.theme.fg('muted', this.short), hint, width),
            width,
            '…'
          )
        ),
      ]
    }
    this.cache = { width, lines }
    return lines
  }

  invalidate(): void {
    this.cache = undefined
  }
}
