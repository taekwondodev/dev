import type * as PiTui from '@earendil-works/pi-tui'
import type { PiPickerModules } from './pi-internals.ts'

export type MenuHint = readonly [key: string, action: string]

const tailToWidth = (text: string, budget: number, width: (text: string) => number): string => {
  if (width(text) <= budget) return text
  const kept: string[] = []
  let used = width('…')
  for (const character of [...text].toReversed()) {
    used += width(character)
    if (used > budget) break
    kept.unshift(character)
  }
  return `…${kept.join('')}`
}

export const menuHeader = (
  { tui, theme: { theme } }: PiPickerModules,
  icon: string,
  subject: string,
  heading: string
): PiTui.Component => ({
  render: width => {
    const lead = `${icon} `
    const budget = width - tui.visibleWidth(lead) - tui.visibleWidth(heading)
    const fitted = tailToWidth(subject, budget, tui.visibleWidth)
    return [
      tui.truncateToWidth(
        `${theme.bold(theme.fg('syntaxType', `${lead}${fitted}`))}${theme.fg('muted', heading)}`,
        width
      ),
    ]
  },
  invalidate: () => undefined,
})

export const menuHints = (
  { tui, theme: { theme } }: PiPickerModules,
  hints: readonly MenuHint[]
): PiTui.Component =>
  new tui.TruncatedText(
    hints.map(([key, action]) => theme.fg('dim', key) + theme.fg('muted', ` ${action}`)).join('  '),
    0,
    0
  )

export const menuList = (
  { tui, theme: themes }: PiPickerModules,
  items: readonly PiTui.SelectItem[],
  visible: number,
  columnItems: readonly PiTui.SelectItem[] = items
): PiTui.SelectList =>
  new tui.SelectList(
    [...items],
    visible,
    { ...themes.getSelectListTheme(), description: (text: string) => text },
    {
      minPrimaryColumnWidth: 12,
      maxPrimaryColumnWidth: Math.max(...columnItems.map(item => item.label.length)) + 3,
    }
  )
