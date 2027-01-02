import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as Effect from 'effect/Effect'
import type * as Pi from '@earendil-works/pi-coding-agent'
import type {
  ExtensionAPI,
  ExtensionContext,
  SlashCommandInfo,
  Theme,
} from '@earendil-works/pi-coding-agent'
import type * as PiTui from '@earendil-works/pi-tui'
import { importPiModule, resolvePiPackage } from '../../src/core/pi-runtime.ts'
import type { TerminalModule } from '../../src/core/terminal-module.ts'
import {
  BUILTIN_SLASH_COMMAND_ARGS,
  createSlashGuardExtension,
  evaluateSlashCommand,
  isSlashGuardDismissKey,
  parseSlashCommand,
  SLASH_GUARD_EXTENSION,
  SLASH_GUARD_WIDGET,
  suggestSlashCommand,
} from '../../src/launcher/slash-guard.ts'
import { createSlashGuardWidget, renderSlashGuardNotice } from '../../src/ui/index.ts'
import { makeClaims } from '../workspace/workspace-check-support.ts'

interface ThemeModule {
  readonly getThemeByName: (name: string) => Theme
}

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const { claim, passed } = makeClaims()
const { root: piRoot } = await Effect.runPromise(resolvePiPackage)
const modulesRoot = join(piRoot, '..')
const [pi, { getThemeByName }, rawTui] = await Promise.all([
  importPiModule<typeof Pi>(join(piRoot, 'dist', 'index.js')),
  importPiModule<ThemeModule>(join(piRoot, 'dist', 'modes', 'interactive', 'theme', 'theme.js')),
  importPiModule<typeof PiTui>(join(modulesRoot, 'pi-tui', 'dist', 'index.js')),
])

pi.initTheme('dark', false)
const theme = getThemeByName('dark')
const tui = rawTui as unknown as TerminalModule

const stripAnsi = (value: string): string => {
  let out = ''
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 0x1b && value.charAt(index + 1) === '[') {
      let end = index + 2
      while (end < value.length && value.charAt(end) !== 'm') end += 1
      index = end
      continue
    }
    out += value.charAt(index)
  }
  return out
}

type InputHandler = (
  event: { readonly text: string; readonly source: 'interactive' | 'rpc' | 'extension' },
  ctx: ExtensionContext
) => { readonly action: 'handled' } | undefined
type LifecycleHandler = (event: unknown, ctx: ExtensionContext) => void
type TerminalInputHandler = (data: string) => { consume?: boolean; data?: string } | undefined

interface WidgetRecord {
  readonly key: string
  readonly content: unknown
  readonly options: { readonly placement?: string } | undefined
}

const createHarness = (commands: readonly Pick<SlashCommandInfo, 'name' | 'source'>[]) => {
  const handlers = new Map<string, unknown[]>()
  const widgets: WidgetRecord[] = []
  const editorTexts: string[] = []
  const terminalListeners = new Set<TerminalInputHandler>()
  let commandCalls = 0
  let unsubscribeCount = 0

  const api = {
    on(event: string, handler: unknown) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
    },
    getCommands() {
      commandCalls += 1
      return commands
    },
  } as unknown as ExtensionAPI

  const ui = {
    setEditorText(text: string) {
      editorTexts.push(text)
    },
    setWidget(key: string, content: unknown, options?: { readonly placement?: string }) {
      widgets.push({ key, content, options })
    },
    onTerminalInput(listener: TerminalInputHandler) {
      terminalListeners.add(listener)
      return () => {
        if (terminalListeners.delete(listener)) unsubscribeCount += 1
      }
    },
  }

  const makeCtx = (hasUI: boolean) => ({ hasUI, ui }) as unknown as ExtensionContext

  const factory = createSlashGuardExtension({
    terminalModule: () => tui,
    createWidget: createSlashGuardWidget,
  })
  void factory(api)

  const emitInput = (
    text: string,
    source: 'interactive' | 'rpc' | 'extension' = 'interactive',
    hasUI = true
  ) => {
    const [handler] = (handlers.get('input') ?? []) as InputHandler[]
    assert.ok(handler !== undefined, 'input handler registered')
    return handler({ text, source }, makeCtx(hasUI))
  }

  const emitLifecycle = (event: 'session_start' | 'session_shutdown', hasUI = true) => {
    const [handler] = (handlers.get(event) ?? []) as LifecycleHandler[]
    assert.ok(handler !== undefined, `${event} handler registered`)
    handler({}, makeCtx(hasUI))
  }

  const emitTerminalInput = (data: string) => {
    for (const listener of terminalListeners) listener(data)
  }

  return {
    widgets,
    editorTexts,
    terminalListeners,
    commandCalls: () => commandCalls,
    unsubscribeCount: () => unsubscribeCount,
    emitInput,
    emitLifecycle,
    emitTerminalInput,
  }
}

await claim('AC-2: parseSlashCommand excludes prose, bare /, comments, and paths', () => {
  assert.equal(parseSlashCommand(''), undefined)
  assert.equal(parseSlashCommand('   '), undefined)
  assert.equal(parseSlashCommand('hello world'), undefined)
  assert.equal(parseSlashCommand('/'), undefined)
  assert.equal(parseSlashCommand('/ foo'), undefined)
  assert.equal(parseSlashCommand('// a comment'), undefined)
  assert.equal(parseSlashCommand('/* block comment */'), undefined)
  assert.equal(parseSlashCommand('/*foo*/'), undefined)
  assert.equal(parseSlashCommand('/Users/foo/bar.ts'), undefined)
  assert.equal(parseSlashCommand('/api/v1/users'), undefined)
  assert.equal(parseSlashCommand('/foo/g'), undefined)
  assert.deepEqual(parseSlashCommand('/new'), { command: 'new', hasArgs: false })
  assert.deepEqual(parseSlashCommand('  /new   '), { command: 'new', hasArgs: false })
  assert.deepEqual(parseSlashCommand('/new fix bug'), { command: 'new', hasArgs: true })
  assert.deepEqual(parseSlashCommand('/skill:review diff'), {
    command: 'skill:review',
    hasArgs: true,
  })
  assert.deepEqual(parseSlashCommand('/compact keep\ncontext'), {
    command: 'compact',
    hasArgs: true,
  })
})

await claim('AC-1 & AC-2: blocks unknown interactive input without 2nd-Enter bypass', () => {
  const harness = createHarness([{ name: 'footer', source: 'extension' }])

  assert.equal(harness.emitInput('normal prose prompt'), undefined)
  assert.equal(harness.emitInput('/Users/test/file.ts'), undefined)
  assert.equal(harness.emitInput('// comment'), undefined)
  assert.equal(harness.emitInput('/* comment */'), undefined)
  assert.equal(harness.emitInput('/'), undefined)
  assert.equal(harness.emitInput('/foo', 'rpc'), undefined)
  assert.equal(harness.emitInput('/foo', 'extension'), undefined)
  assert.equal(harness.emitInput('/foo', 'interactive', false), undefined)
  assert.equal(harness.commandCalls(), 0, 'fast exits never call pi.getCommands()')
  assert.equal(harness.widgets.length, 0)
  assert.equal(harness.editorTexts.length, 0)

  const first = harness.emitInput('/foo bar')
  assert.deepEqual(first, { action: 'handled' })
  assert.equal(harness.editorTexts.at(-1), '/foo bar')
  assert.equal(harness.widgets.length, 1)
  assert.equal(harness.widgets.at(-1)?.key, SLASH_GUARD_WIDGET)
  assert.deepEqual(harness.widgets.at(-1)?.options, { placement: 'aboveEditor' })

  const second = harness.emitInput('/foo bar')
  assert.deepEqual(second, { action: 'handled' })
  assert.equal(harness.editorTexts.length, 2)
  assert.equal(harness.editorTexts.at(-1), '/foo bar')
  assert.equal(
    harness.widgets.length,
    2,
    'repeated rejection replaces widget in place without clearing first'
  )
  assert.equal(harness.unsubscribeCount(), 0, 'keeps single terminal input listener across updates')
})

await claim('AC-3: allows known commands and blocks no-arg built-ins with arguments', () => {
  const harness = createHarness([
    { name: 'footer', source: 'extension' },
    { name: 'review', source: 'prompt' },
    { name: 'skill:dev-cycle', source: 'skill' },
  ])

  assert.equal(harness.emitInput('/footer'), undefined)
  assert.equal(harness.emitInput('/review src/index.ts'), undefined)
  assert.equal(harness.emitInput('/skill:dev-cycle plan'), undefined)
  assert.equal(harness.emitInput('/model sonnet'), undefined)
  assert.equal(harness.emitInput('/compact focus on tests'), undefined)
  assert.equal(harness.emitInput('/new'), undefined)
  assert.equal(harness.widgets.length, 0)

  const blocked = harness.emitInput('/new fixa bug')
  assert.deepEqual(blocked, { action: 'handled' })
  assert.equal(harness.editorTexts.at(-1), '/new fixa bug')
  const widgetFactory = harness.widgets.at(-1)?.content as (
    tuiArg: unknown,
    themeArg: Theme
  ) => { render(width: number): string[] }
  const rendered = stripAnsi(widgetFactory({}, theme).render(80).join('\n'))
  assert.match(rendered, /\/new takes no arguments/)
  assert.doesNotMatch(rendered, /unknown command/)
})

await claim('AC-4: suggests closest command for typos and omits distant gibberish', () => {
  const registered = ['footer', 'skill:dev-cycle', 'skill:code-review']
  assert.equal(
    suggestSlashCommand('cop', [...BUILTIN_SLASH_COMMAND_ARGS.keys(), ...registered]),
    'copy'
  )
  assert.equal(
    suggestSlashCommand('mdeol', [...BUILTIN_SLASH_COMMAND_ARGS.keys(), ...registered]),
    'model'
  )
  assert.equal(
    suggestSlashCommand('settngs', [...BUILTIN_SLASH_COMMAND_ARGS.keys(), ...registered]),
    'settings'
  )
  assert.equal(
    suggestSlashCommand('NEW', [...BUILTIN_SLASH_COMMAND_ARGS.keys(), ...registered]),
    'new'
  )
  assert.equal(
    suggestSlashCommand('skil:code-review', [...BUILTIN_SLASH_COMMAND_ARGS.keys(), ...registered]),
    'skill:code-review'
  )
  assert.equal(
    suggestSlashCommand('dev-cycle', [...BUILTIN_SLASH_COMMAND_ARGS.keys(), ...registered]),
    'skill:dev-cycle'
  )
  assert.equal(
    suggestSlashCommand('dev-cycel', [...BUILTIN_SLASH_COMMAND_ARGS.keys(), ...registered]),
    'skill:dev-cycle'
  )
  assert.equal(
    suggestSlashCommand('nw', ['new', 'skill:new']),
    'new',
    'direct command beats skill: suffix on equal edit distance'
  )
  assert.equal(
    suggestSlashCommand('foo', [...BUILTIN_SLASH_COMMAND_ARGS.keys(), ...registered]),
    undefined
  )
  assert.equal(
    suggestSlashCommand('xyzzyplugh', [...BUILTIN_SLASH_COMMAND_ARGS.keys(), ...registered]),
    undefined
  )
  assert.deepEqual(evaluateSlashCommand('/mdeol', registered), {
    kind: 'unknown',
    command: 'mdeol',
    suggestion: 'model',
  })
  assert.deepEqual(evaluateSlashCommand('/xyzzyplugh', registered), {
    kind: 'unknown',
    command: 'xyzzyplugh',
  })
})

await claim('AC-5: widget matches dev styling, caches render, and clamps narrow widths', () => {
  const withSuggestion = renderSlashGuardNotice(
    tui,
    theme,
    { kind: 'unknown', command: 'mdeol', suggestion: 'model' },
    80
  )
  const plainSuggestion = stripAnsi(withSuggestion)
  assert.match(plainSuggestion, /^!  unknown command \/mdeol · did you mean \/model\?/)
  assert.match(plainSuggestion, /esc to dismiss$/)
  assert.equal(tui.visibleWidth(withSuggestion), 80)
  assert.doesNotMatch(plainSuggestion, /[⚠✕]/)

  const withoutSuggestion = stripAnsi(
    renderSlashGuardNotice(tui, theme, { kind: 'unknown', command: 'xyzzy' }, 80)
  )
  assert.match(withoutSuggestion, /^!  unknown command \/xyzzy/)
  assert.doesNotMatch(withoutSuggestion, /did you mean/)
  assert.match(withoutSuggestion, /esc to dismiss$/)

  const noArgs = stripAnsi(
    renderSlashGuardNotice(tui, theme, { kind: 'takes-no-args', command: 'new' }, 80)
  )
  assert.match(noArgs, /^!  \/new takes no arguments/)
  assert.match(noArgs, /esc to dismiss$/)

  const narrow = renderSlashGuardNotice(
    tui,
    theme,
    { kind: 'unknown', command: 'very-long-command-name', suggestion: 'settings' },
    28
  )
  assert.ok(tui.visibleWidth(narrow) <= 28, `narrow width overflowed: ${tui.visibleWidth(narrow)}`)
  assert.doesNotMatch(stripAnsi(narrow), /esc to dismiss/)

  const component = createSlashGuardWidget(tui, {
    kind: 'unknown',
    command: 'mdeol',
    suggestion: 'model',
  })({} as PiTui.TUI, theme)
  const first = component.render(80)
  const second = component.render(80)
  assert.equal(first, second, 'render caches result by theme and width')
  component.invalidate?.()
  const third = component.render(80)
  assert.notEqual(third, first, 'invalidate clears cached render')
})

await claim(
  'AC-5: dismisses on Esc/Ctrl+C/Enter/session lifecycle and preserves Shift+Enter',
  () => {
    assert.equal(isSlashGuardDismissKey('\u001b', tui), true)
    assert.equal(isSlashGuardDismissKey('\u001b[27u', tui), true)
    assert.equal(isSlashGuardDismissKey('\x03', tui), true)
    assert.equal(isSlashGuardDismissKey('\u001b[99;5u', tui), true)
    assert.equal(isSlashGuardDismissKey('\r', tui), true)
    assert.equal(isSlashGuardDismissKey('\u001b[13u', tui), true)
    assert.equal(isSlashGuardDismissKey('\u001b[13;3u', tui), true)
    assert.equal(isSlashGuardDismissKey('a', tui), false)
    assert.equal(isSlashGuardDismissKey('\u001b[13;2u', tui), false)

    rawTui.setKittyProtocolActive(true)
    try {
      assert.equal(
        isSlashGuardDismissKey('\n', tui),
        false,
        String.raw`Ghostty shift+enter (\n under Kitty protocol) does not dismiss the widget`
      )
      assert.equal(
        isSlashGuardDismissKey('\u001b\r', tui),
        false,
        String.raw`Kitty shift+enter (\x1b\r under Kitty protocol) does not dismiss the widget`
      )
      assert.equal(
        isSlashGuardDismissKey('\u001b[13;3u', tui),
        true,
        'Kitty alt+enter (followUp submit) dismisses the widget'
      )
    } finally {
      rawTui.setKittyProtocolActive(false)
    }
    assert.equal(isSlashGuardDismissKey('\u001b\r', tui), true)

    for (const key of ['\u001b', '\x03', '\r']) {
      const harness = createHarness([])
      harness.emitInput('/unknowncmd')
      assert.equal(harness.terminalListeners.size, 1)
      harness.emitTerminalInput('x')
      assert.equal(harness.terminalListeners.size, 1)
      harness.emitTerminalInput('\u001b[13;2u')
      assert.equal(harness.terminalListeners.size, 1)
      harness.emitTerminalInput(key)
      assert.equal(harness.terminalListeners.size, 0)
      assert.equal(harness.widgets.at(-1)?.key, SLASH_GUARD_WIDGET)
      assert.equal(harness.widgets.at(-1)?.content, undefined)
    }

    const lifecycle = createHarness([])
    lifecycle.emitInput('/unknowncmd')
    assert.equal(lifecycle.terminalListeners.size, 1)
    lifecycle.emitLifecycle('session_start')
    assert.equal(lifecycle.terminalListeners.size, 0)
    assert.equal(lifecycle.widgets.at(-1)?.content, undefined)

    lifecycle.emitInput('/unknowncmd')
    assert.equal(lifecycle.terminalListeners.size, 1)
    lifecycle.emitLifecycle('session_shutdown')
    assert.equal(lifecycle.terminalListeners.size, 0)
    assert.equal(lifecycle.widgets.at(-1)?.content, undefined)

    lifecycle.emitInput('/unknowncmd')
    assert.equal(lifecycle.terminalListeners.size, 1)
    lifecycle.emitInput('regular message')
    assert.equal(lifecycle.terminalListeners.size, 0)
    assert.equal(lifecycle.widgets.at(-1)?.content, undefined)
  }
)

await claim(
  'AC-6: built-in table stays synced with vendor/dev-foundation slash-commands and interactive-mode (excluding disabled /bug)',
  () => {
    const slashCommandsSource = readFileSync(
      join(
        repoRoot,
        'vendor',
        'dev-foundation',
        'packages',
        'coding-agent',
        'src',
        'core',
        'slash-commands.ts'
      ),
      'utf8'
    )
    const blockMatch = slashCommandsSource.match(
      /export const BUILTIN_SLASH_COMMANDS[\s\S]*?=\s*\[([\s\S]*?)\];/
    )
    assert.ok(
      blockMatch?.[1] !== undefined,
      'found BUILTIN_SLASH_COMMANDS in vendor/dev-foundation'
    )
    const piBuiltins = [...blockMatch[1].matchAll(/\{\s*name:\s*"([^"]+)"/g)].map(
      match => match[1]!
    )
    assert.ok(piBuiltins.length > 0)

    const interactiveModeSource = readFileSync(
      join(
        repoRoot,
        'vendor',
        'dev-foundation',
        'packages',
        'coding-agent',
        'src',
        'modes',
        'interactive',
        'interactive-mode.ts'
      ),
      'utf8'
    )
    const disabledByDev = new Set(['bug'])
    const actualMap = new Map<string, boolean>()
    for (const name of piBuiltins) {
      if (disabledByDev.has(name)) continue
      const acceptsArgs = interactiveModeSource.includes(`text.startsWith("/${name} ")`)
      const exactMatch = interactiveModeSource.includes(`text === "/${name}"`)
      assert.ok(exactMatch || acceptsArgs, `found handler for /${name} in interactive-mode.ts`)
      actualMap.set(name, acceptsArgs)
    }

    assert.deepEqual(
      [...BUILTIN_SLASH_COMMAND_ARGS.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
      [...actualMap.entries()].toSorted(([a], [b]) => a.localeCompare(b))
    )
    assert.equal(BUILTIN_SLASH_COMMAND_ARGS.has('bug'), false)
  }
)

await claim('AC-6: session-factory registers dev:slash-guard before compaction and work', () => {
  const source = readFileSync(
    join(repoRoot, 'src', 'launcher', 'runtime', 'session-factory.ts'),
    'utf8'
  )
  const guardIndex = source.indexOf('name: SLASH_GUARD_EXTENSION')
  const compactionIndex = source.indexOf('name: sessionModules.BACKGROUND_COMPACTION_EXTENSION')
  const workIndex = source.indexOf('name: sessionModules.WORK_EXTENSION')
  assert.ok(guardIndex > 0, `${SLASH_GUARD_EXTENSION} is registered in session-factory.ts`)
  assert.ok(compactionIndex > guardIndex, 'dev:slash-guard precedes compaction')
  assert.ok(workIndex > guardIndex, 'dev:slash-guard precedes work')
})

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
