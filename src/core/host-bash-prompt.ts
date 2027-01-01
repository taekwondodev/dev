import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type * as PiTui from '@earendil-works/pi-tui'
import { displayPath } from './display-text.ts'
import { errorText } from './error-text.ts'
import { menuHeader, menuHints, menuList } from './menu.ts'
import { loadPiPickerModules } from './pi-internals.ts'

export interface FormattedApprovalCommand {
  readonly text: string
  readonly hasEscapedControls: boolean
}

export interface HostBashApprovalOptions {
  readonly command: string
  readonly cwd: string
  readonly ctx: ExtensionContext | undefined
  readonly packageRoot: string
  readonly signal?: AbortSignal
}

export interface HostBashApprovalDecision {
  readonly approved: boolean
  readonly reason?: string
}

const formatCommand = (
  command: string,
  styleEscaped?: (value: string) => string,
  styleText?: (value: string) => string
): FormattedApprovalCommand & { readonly styled: string } => {
  let text = ''
  let styled = ''
  let normalRun = ''
  let hasEscapedControls = false
  const flushNormal = () => {
    if (normalRun === '') return
    styled += styleText === undefined ? normalRun : styleText(normalRun)
    normalRun = ''
  }
  for (let index = 0; index < command.length; index += 1) {
    const ch = command.charAt(index)
    const code = command.charCodeAt(index)
    if (ch === '\n') {
      flushNormal()
      text += '\n'
      styled += '\n'
    } else if (ch === '\t') {
      text += '  '
      normalRun += '  '
    } else if (ch === '\r') {
      flushNormal()
      hasEscapedControls = true
      const escaped = String.raw`\r`
      text += escaped
      styled += styleEscaped === undefined ? escaped : styleEscaped(escaped)
    } else if (code === 0x1b) {
      flushNormal()
      hasEscapedControls = true
      const escaped = String.raw`\x1b`
      text += escaped
      styled += styleEscaped === undefined ? escaped : styleEscaped(escaped)
    } else if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      flushNormal()
      hasEscapedControls = true
      const escaped = `\\x${code.toString(16).padStart(2, '0')}`
      text += escaped
      styled += styleEscaped === undefined ? escaped : styleEscaped(escaped)
    } else {
      text += ch
      normalRun += ch
    }
  }
  flushNormal()
  return { text, styled, hasEscapedControls }
}

export const formatCommandForApproval = (command: string): FormattedApprovalCommand => {
  const { text, hasEscapedControls } = formatCommand(command)
  return { text, hasEscapedControls }
}

const matchesKey = (
  keybindings: PiTui.KeybindingsManager | undefined,
  data: string,
  action: 'tui.select.pageUp' | 'tui.select.pageDown'
): boolean => keybindings?.matches?.(data, action) === true

export const requestHostBashApproval = async (
  options: HostBashApprovalOptions
): Promise<HostBashApprovalDecision> => {
  const { command, cwd, ctx, packageRoot, signal } = options
  if (ctx === undefined || !ctx.hasUI || ctx.mode !== 'tui') {
    return {
      approved: false,
      reason: 'Host bash execution requires interactive TUI approval in the main conversation.',
    }
  }
  if (signal?.aborted) {
    return { approved: false, reason: 'Host bash approval was cancelled.' }
  }
  try {
    const modules = await loadPiPickerModules(packageRoot)
    if (signal?.aborted) {
      return { approved: false, reason: 'Host bash approval was cancelled.' }
    }
    const choice = await ctx.ui.custom<string | undefined>(
      (screen, activeTheme, keybindings, done) => {
        const uiModules = {
          tui: modules.tui,
          theme: { ...modules.theme, theme: activeTheme },
        }
        const muted = (value: string) => activeTheme.fg('muted', value)
        const formatted = formatCommand(
          command,
          value => activeTheme.fg('warning', value),
          value => activeTheme.fg('text', value)
        )
        const header = menuHeader(uiModules, '\u{f489}', displayPath(cwd), ' · run on macOS host?')
        const items: readonly PiTui.SelectItem[] = [
          {
            value: 'run',
            label: 'Run on host',
            description: muted('execute once outside the teca VM'),
          },
          {
            value: 'cancel',
            label: "Don't run",
            description: muted('cancel without running'),
          },
        ]
        const list = menuList(uiModules, items, items.length)
        const hints = menuHints(uiModules, [
          ['↑↓', 'select'],
          ['enter', 'confirm'],
          ['esc', 'cancel'],
        ])

        let settled = false
        let scrollOffset = 0
        let lastWidth = 80
        let cachedWidth = -1
        let cachedWrapped: string[] = []
        const getViewportRows = () => Math.max(4, (screen.terminal?.rows ?? 24) - 9)
        const wrapCommand = (width: number) => {
          const safeWidth = Math.max(1, width - 2)
          if (cachedWidth !== safeWidth) {
            cachedWidth = safeWidth
            cachedWrapped = modules.tui.wrapTextWithAnsi(formatted.styled, safeWidth)
          }
          return cachedWrapped
        }

        const commandPreview: PiTui.Component = {
          render: width => {
            lastWidth = width
            const safeLineWidth = Math.max(1, width)
            const wrapped = wrapCommand(width)
            const total = wrapped.length
            const viewportRows = getViewportRows()
            const maxScroll = Math.max(0, total - viewportRows)
            scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll))
            const start = scrollOffset
            const end = Math.min(total, start + viewportRows)
            const lines = wrapped.slice(start, end).map(line => `  ${line}`)
            if (formatted.hasEscapedControls) {
              lines.push(
                modules.tui.truncateToWidth(
                  `  ${activeTheme.fg('warning', 'contains escaped control characters')}`,
                  safeLineWidth
                )
              )
            }
            if (total > viewportRows) {
              lines.push(
                modules.tui.truncateToWidth(
                  `  ${activeTheme.fg('dim', `lines ${start + 1}-${end} of ${total} · PgUp/PgDn scroll`)}`,
                  safeLineWidth
                )
              )
            }
            return lines
          },
          invalidate: () => {
            cachedWidth = -1
            cachedWrapped = []
          },
        }

        const root = new modules.tui.Container()
        root.addChild(header)
        root.addChild(new modules.tui.Spacer(1))
        root.addChild(commandPreview)
        root.addChild(new modules.tui.Spacer(1))
        root.addChild(list)
        root.addChild(new modules.tui.Spacer(1))
        root.addChild(hints)

        const finish = (value: string | undefined) => {
          if (settled) return
          settled = true
          signal?.removeEventListener('abort', onAbort)
          done(value)
        }
        const onAbort = () => finish(undefined)
        list.onSelect = item => finish(item.value)
        list.onCancel = () => finish(undefined)

        if (signal?.aborted) {
          finish(undefined)
        } else {
          signal?.addEventListener('abort', onAbort, { once: true })
        }

        const scrollBy = (delta: number) => {
          const total = wrapCommand(lastWidth).length
          const maxScroll = Math.max(0, total - getViewportRows())
          if (maxScroll === 0) return false
          const next = Math.max(0, Math.min(maxScroll, scrollOffset + delta))
          if (next === scrollOffset) return false
          scrollOffset = next
          return true
        }

        return {
          render: width => root.render(width),
          invalidate: () => root.invalidate(),
          handleInput: data => {
            if (data === '\x1b[5~' || matchesKey(keybindings, data, 'tui.select.pageUp')) {
              if (scrollBy(-getViewportRows())) screen.requestRender()
              return
            }
            if (data === '\x1b[6~' || matchesKey(keybindings, data, 'tui.select.pageDown')) {
              if (scrollBy(getViewportRows())) screen.requestRender()
              return
            }
            list.handleInput(data)
            screen.requestRender()
          },
          dispose: () => {
            settled = true
            signal?.removeEventListener('abort', onAbort)
          },
        }
      },
      { blocked: { kind: 'permission', message: 'Approve host bash command' } }
    )
    if (choice === 'run') return { approved: true }
    return {
      approved: false,
      reason: signal?.aborted
        ? 'Host bash approval was cancelled.'
        : 'User declined host bash approval.',
    }
  } catch (cause) {
    return {
      approved: false,
      reason: `Host bash approval failed: ${errorText(cause)}`,
    }
  }
}
