import type { Theme } from '@earendil-works/pi-coding-agent'
import type { Component, TUI } from '@earendil-works/pi-tui'
import type { TerminalModule } from '../core/terminal-module.ts'
import { oneLine } from './shared.ts'

export type SlashGuardNotice =
  | {
      readonly kind: 'unknown'
      readonly command: string
      readonly suggestion?: string
    }
  | {
      readonly kind: 'takes-no-args'
      readonly command: string
    }

const DISMISS_HINT = 'esc to dismiss'
const HINT_GAP = 3

export const renderSlashGuardNotice = (
  tui: TerminalModule,
  theme: Theme,
  notice: SlashGuardNotice,
  width: number
): string => {
  if (width <= 0) return ''
  const gutter = `${theme.fg('warning', theme.bold('!'))}  `
  const command = oneLine(notice.command)
  let left: string
  if (notice.kind === 'takes-no-args') {
    left = `${gutter}${theme.fg('text', `/${command}`)}${theme.fg('muted', ' takes no arguments')}`
  } else if (notice.suggestion === undefined) {
    left = `${gutter}${theme.fg('muted', 'unknown command ')}${theme.fg('text', `/${command}`)}`
  } else {
    const suggestion = oneLine(notice.suggestion)
    left = `${gutter}${theme.fg('muted', 'unknown command ')}${theme.fg('text', `/${command}`)}${theme.fg('dim', ' · ')}${theme.fg('muted', 'did you mean ')}${theme.fg('accent', `/${suggestion}`)}${theme.fg('muted', '?')}`
  }
  const leftWidth = tui.visibleWidth(left)
  const hint = theme.fg('dim', DISMISS_HINT)
  const pad = width - leftWidth - DISMISS_HINT.length
  if (pad >= HINT_GAP) {
    return `${left}${' '.repeat(pad)}${hint}`
  }
  return leftWidth <= width ? left : tui.truncateToWidth(left, width, '…')
}

export const createSlashGuardWidget =
  (tuiModule: TerminalModule, notice: SlashGuardNotice) =>
  (_tui: TUI, theme: Theme): Component => {
    let cachedWidth = -1
    let cachedLines: string[] | undefined

    return {
      render(width: number): string[] {
        if (cachedLines !== undefined && cachedWidth === width) {
          return cachedLines
        }
        const line = renderSlashGuardNotice(tuiModule, theme, notice, width)
        cachedWidth = width
        cachedLines = width <= 0 ? [] : [line]
        return cachedLines
      },
      invalidate(): void {
        cachedWidth = -1
        cachedLines = undefined
      },
    }
  }
