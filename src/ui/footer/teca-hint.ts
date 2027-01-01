import type { EntryRenderer, Theme } from '@earendil-works/pi-coding-agent'
import { isBashSandboxHint, type BashSandboxHint } from '../../core/bash-tool.ts'
import type { TerminalModule } from '../../core/terminal-module.ts'

export const formatTecaHintText = (hint: BashSandboxHint, theme: Theme): string => {
  const pill = theme.fg('warning', `[teca: ${hint.label}]`)
  const summary = theme.fg('dim', hint.summary)
  const headerLine = `  ${pill}  ${summary}`
  if (hint.suggestedCommand === undefined) return headerLine
  return `${headerLine}\n  ${theme.fg('accent', hint.suggestedCommand)}`
}

export const createTecaHintEntryRenderer =
  (tui: TerminalModule): EntryRenderer =>
  (entry, _options, theme) => {
    if (!isBashSandboxHint(entry.data)) return undefined
    return new tui.Text(formatTecaHintText(entry.data, theme), 0, 0)
  }
