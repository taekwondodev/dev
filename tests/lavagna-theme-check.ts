import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import {
  DEFAULT_REX_THEME,
  deriveLavagnaTokens,
  type LavagnaTokenName,
  type LavagnaTokens,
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

const wcagChannel = (byte: number): number => {
  const s = byte / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

const wcagLuminance = (hex: string): number => {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  assert.ok(match !== null, `expected #rrggbb hex color, got ${hex}`)
  const r = Number.parseInt(match[1]!, 16)
  const g = Number.parseInt(match[2]!, 16)
  const b = Number.parseInt(match[3]!, 16)
  return 0.2126 * wcagChannel(r) + 0.7152 * wcagChannel(g) + 0.0722 * wcagChannel(b)
}

const wcagContrastRatio = (fg: string, bg: string): number => {
  const l1 = wcagLuminance(fg)
  const l2 = wcagLuminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

assert.ok(Math.abs(wcagContrastRatio('#000000', '#ffffff') - 21) < 1e-6)
assert.ok(wcagContrastRatio('#767676', '#ffffff') >= 4.5)
assert.ok(wcagContrastRatio('#777777', '#ffffff') < 4.5)

const htmlPath = fileURLToPath(new URL('../src/lavagna/assets/workbench.html', import.meta.url))
const jsPath = fileURLToPath(new URL('../src/lavagna/assets/workbench.js', import.meta.url))
const html = readFileSync(htmlPath, 'utf8')
const js = readFileSync(jsPath, 'utf8')

const themeStart = js.indexOf('  const DEFAULT_REX_THEME = {')
const themeEnd = js.indexOf('  function initTheme() {', themeStart)
assert.ok(
  themeStart !== -1 && themeEnd > themeStart,
  'workbench.js must define DEFAULT_REX_THEME through resolveRexTheme'
)
const workbenchThemeSnippet = js.slice(themeStart, themeEnd)

const loadWorkbenchTheme = (injected?: unknown, cssVars: Readonly<Record<string, string>> = {}) => {
  const ctx = runInNewContext(
    `${workbenchThemeSnippet}\n;({ DEFAULT_REX_THEME, deriveLavagnaTokens, resolveRexTheme })`,
    {
      window: { __lavagnaRexTheme: injected },
      document: { documentElement: {} },
      getComputedStyle: () => ({
        getPropertyValue: (name: string) => cssVars[name] ?? '',
      }),
    }
  ) as {
    readonly DEFAULT_REX_THEME: RexTheme
    readonly deriveLavagnaTokens: (theme: RexTheme) => LavagnaTokens
    readonly resolveRexTheme: () => RexTheme
  }
  return {
    DEFAULT_REX_THEME: structuredClone(ctx.DEFAULT_REX_THEME),
    deriveLavagnaTokens: (theme: RexTheme) => structuredClone(ctx.deriveLavagnaTokens(theme)),
    resolveRexTheme: () => structuredClone(ctx.resolveRexTheme()),
  }
}

const wbTheme = loadWorkbenchTheme()
assert.deepEqual(
  wbTheme.DEFAULT_REX_THEME,
  DEFAULT_REX_THEME,
  'workbench.js DEFAULT_REX_THEME must match src/lavagna/theme.ts'
)

const verifyTheme = (name: string, theme: RexTheme): number => {
  const tokens = wbTheme.deriveLavagnaTokens(theme)
  const tsTokens = deriveLavagnaTokens(theme)
  assert.deepEqual(
    tokens,
    tsTokens,
    `${name}: workbench.js deriveLavagnaTokens must match src/lavagna/theme.ts`
  )
  assert.equal(tokens['--bg'], theme.bg.toLowerCase(), `${name}: --bg must match theme.bg 1:1`)
  let worst = Number.POSITIVE_INFINITY
  for (const [fgName, bgName] of CONTRAST_PAIRS) {
    const fg = tokens[fgName]
    const bg = tokens[bgName]
    const ratio = wcagContrastRatio(fg, bg)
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

assert.deepEqual(
  loadWorkbenchTheme({
    bg: '#FFFFFF',
    fg: '#111111',
    ansi: { red: '#cf222e' },
  }).resolveRexTheme(),
  {
    bg: '#ffffff',
    fg: '#111111',
    isDark: false,
    ansi: { ...DEFAULT_REX_THEME.ansi, red: '#cf222e' },
  },
  'resolveRexTheme normalizes injected window.__lavagnaRexTheme and infers isDark'
)
assert.deepEqual(
  loadWorkbenchTheme(undefined, {
    '--rex-bg': '#fdf6e3',
    '--rex-fg': '#657b83',
    '--rex-cyan': '#2aa198',
  }).resolveRexTheme(),
  {
    bg: '#fdf6e3',
    fg: '#657b83',
    isDark: false,
    ansi: { ...DEFAULT_REX_THEME.ansi, cyan: '#2aa198' },
  },
  'resolveRexTheme falls back to --rex-* CSS variables when __lavagnaRexTheme is absent'
)
assert.deepEqual(
  loadWorkbenchTheme({ bg: 'not-a-color', fg: '#fff' }).resolveRexTheme(),
  DEFAULT_REX_THEME,
  'resolveRexTheme falls back to DEFAULT_REX_THEME on invalid injected values'
)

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
