import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_REX_THEME,
  contrastRatio,
  deriveLavagnaTokens,
  type LavagnaTokenName,
  type RexTheme,
} from '../src/lavagna/theme.ts'

const REX_THEMES: readonly (readonly [string, RexTheme])[] = [
  [
    'Tokyo Night',
    {
      fg: '#c0caf5',
      bg: '#1a1b26',
      isDark: true,
      ansi: {
        red: '#f7768e',
        green: '#9ece6a',
        yellow: '#e0af68',
        blue: '#7aa2f7',
        magenta: '#bb9af7',
        cyan: '#7dcfff',
      },
    },
  ],
  [
    'Ghostty Dark',
    {
      fg: '#d4d4d4',
      bg: '#282c34',
      isDark: true,
      ansi: {
        red: '#e06c75',
        green: '#98c379',
        yellow: '#e5c07b',
        blue: '#61afef',
        magenta: '#c678dd',
        cyan: '#56b6c2',
      },
    },
  ],
  [
    'Catppuccin Mocha',
    {
      fg: '#cdd6f4',
      bg: '#1e1e2e',
      isDark: true,
      ansi: {
        red: '#f38ba8',
        green: '#a6e3a1',
        yellow: '#f9e2af',
        blue: '#89b4fa',
        magenta: '#cba6f7',
        cyan: '#94e2d5',
      },
    },
  ],
  [
    'Solarized Dark',
    {
      fg: '#839496',
      bg: '#002b36',
      isDark: true,
      ansi: {
        red: '#dc322f',
        green: '#859900',
        yellow: '#b58900',
        blue: '#268bd2',
        magenta: '#d33682',
        cyan: '#2aa198',
      },
    },
  ],
  [
    'GitHub Light',
    {
      fg: '#24292f',
      bg: '#ffffff',
      isDark: false,
      ansi: {
        red: '#cf222e',
        green: '#116329',
        yellow: '#9a6700',
        blue: '#0969da',
        magenta: '#8250df',
        cyan: '#1b7c83',
      },
    },
  ],
  [
    'Solarized Light',
    {
      fg: '#657b83',
      bg: '#fdf6e3',
      isDark: false,
      ansi: {
        red: '#dc322f',
        green: '#859900',
        yellow: '#b58900',
        blue: '#268bd2',
        magenta: '#d33682',
        cyan: '#2aa198',
      },
    },
  ],
]

const CONTRAST_PAIRS: readonly (readonly [LavagnaTokenName, LavagnaTokenName])[] = [
  ['--ink', '--bg'],
  ['--ink', '--surface'],
  ['--ink', '--surface-2'],
  ['--muted', '--bg'],
  ['--muted', '--surface'],
  ['--muted', '--surface-2'],
  ['--accent', '--bg'],
  ['--accent', '--surface'],
  ['--accent', '--surface-2'],
  ['--accent', '--accent-soft'],
  ['--on-accent', '--accent'],
  ['--warn', '--bg'],
  ['--warn', '--surface'],
  ['--warn', '--warn-soft'],
  ['--on-warn', '--warn-fill'],
  ['--danger', '--bg'],
  ['--danger', '--surface'],
  ['--danger', '--danger-soft'],
  ['--on-danger', '--danger'],
  ['--add-ink', '--bg'],
  ['--add-ink', '--surface'],
  ['--add-ink', '--add-bg'],
  ['--add-ink', '--add-gutter'],
  ['--del-ink', '--bg'],
  ['--del-ink', '--surface'],
  ['--del-ink', '--del-bg'],
  ['--del-ink', '--del-gutter'],
  ['--hunk-ink', '--hunk-bg'],
  ['--hl-k', '--surface'],
  ['--hl-k', '--add-bg'],
  ['--hl-k', '--del-bg'],
  ['--hl-s', '--surface'],
  ['--hl-s', '--add-bg'],
  ['--hl-s', '--del-bg'],
  ['--hl-c', '--surface'],
  ['--hl-n', '--surface'],
  ['--hl-l', '--surface'],
  ['--hl-f', '--surface'],
  ['--toast-ink', '--toast-bg'],
  ['--toast-action', '--toast-bg'],
]

const verifyTheme = (name: string, theme: RexTheme): number => {
  const tokens = deriveLavagnaTokens(theme)
  assert.equal(tokens['--bg'], theme.bg.toLowerCase(), `${name}: --bg must match theme.bg 1:1`)
  let worst = Number.POSITIVE_INFINITY
  for (const [fgName, bgName] of CONTRAST_PAIRS) {
    const fg = tokens[fgName]
    const bg = tokens[bgName]
    const ratio = contrastRatio(fg, bg)
    if (ratio < worst) worst = ratio
    assert.ok(
      ratio >= 4.5,
      `${name}: ${fgName} (${fg}) on ${bgName} (${bg}) ratio ${ratio.toFixed(2)} < 4.5`
    )
  }
  return worst
}

const summary: string[] = []
verifyTheme('Default Fallback', DEFAULT_REX_THEME)
for (const [name, theme] of REX_THEMES) {
  const worst = verifyTheme(name, theme)
  summary.push(`${name}: min=${worst.toFixed(2)}:1`)
}

const htmlPath = fileURLToPath(new URL('../src/lavagna/assets/workbench.html', import.meta.url))
const jsPath = fileURLToPath(new URL('../src/lavagna/assets/workbench.js', import.meta.url))
const html = readFileSync(htmlPath, 'utf8')
const js = readFileSync(jsPath, 'utf8')

assert.ok(!html.includes('theme-toggle'), 'workbench.html must not contain #theme-toggle')
assert.ok(
  !html.includes('Switch light / dark theme'),
  'workbench.html must not list theme shortcut'
)
assert.ok(!js.includes('theme-toggle'), 'workbench.js must not reference theme-toggle')
assert.ok(
  !js.includes('localStorage'),
  'workbench.js must not use localStorage for theme switching'
)
assert.ok(
  !js.includes('prefers-color-scheme'),
  'workbench.js must not listen to prefers-color-scheme'
)
assert.ok(
  js.includes('__lavagnaRexTheme'),
  'workbench.js must read injected window.__lavagnaRexTheme'
)

const syntax = spawnSync(process.execPath, ['--check', jsPath], { encoding: 'utf8' })
assert.equal(syntax.status, 0, `workbench.js syntax check failed: ${syntax.stderr}`)

process.stdout.write(`lavagna-theme-check passed (${summary.join(', ')})\n`)
