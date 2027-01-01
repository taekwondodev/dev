import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as Effect from 'effect/Effect'
import type * as Pi from '@earendil-works/pi-coding-agent'
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import type * as PiTui from '@earendil-works/pi-tui'
import {
  filterLegacyVisualExtensions,
  isLegacyVisualExtensionPath,
  isLegacyVisualPackageSpecifier,
} from '../../src/core/legacy-visual-packages.ts'
import { importPiModule, resolvePiPackage } from '../../src/core/pi-runtime.ts'
import { makeLeadProgramStatus } from '../../src/core/program-status.ts'
import type { TerminalModule } from '../../src/core/terminal-module.ts'
import { createHeaderExtension } from '../../src/ui/header.ts'
import { resolveProjectTitle } from '../../src/ui/shared.ts'
import { createTerminalTitleExtension } from '../../src/ui/title.ts'
import { makeClaims } from '../workspace/workspace-check-support.ts'

interface KeybindingsModule {
  readonly KeybindingsManager: {
    new (overrides?: Record<string, string>): PiTui.KeybindingsManager
    create(): PiTui.KeybindingsManager
  }
}

interface ThemeModule {
  readonly getThemeByName: (name: string) => Theme
}

interface TerminalImageModule {
  readonly setCapabilities: (caps: {
    readonly images: 'kitty' | 'iterm2' | null
    readonly trueColor: boolean
    readonly hyperlinks: boolean
  }) => void
  readonly setCellDimensions: (dims: {
    readonly widthPx: number
    readonly heightPx: number
  }) => void
  readonly getKittyImagePlacement: (
    sequence: string
  ) => { readonly transmissionGeneration: number } | undefined
}

const { claim, passed } = makeClaims()
const checkout = fileURLToPath(new URL('../..', import.meta.url))
const logoPath = join(checkout, 'src', 'ui', 'assets', 'logo.png')

const { root: piRoot } = await Effect.runPromise(resolvePiPackage)
const modulesRoot = join(piRoot, '..')
const [pi, { KeybindingsManager }, { getThemeByName }, tui, tuiImage] = await Promise.all([
  importPiModule<typeof Pi>(join(piRoot, 'dist', 'index.js')),
  importPiModule<KeybindingsModule>(join(piRoot, 'dist', 'core', 'keybindings.js')),
  importPiModule<ThemeModule>(join(piRoot, 'dist', 'modes', 'interactive', 'theme', 'theme.js')),
  importPiModule<typeof PiTui>(join(modulesRoot, 'pi-tui', 'dist', 'index.js')),
  importPiModule<TerminalImageModule>(join(modulesRoot, 'pi-tui', 'dist', 'terminal-image.js')),
])

pi.initTheme('dark', false)
const theme = getThemeByName('dark')
const lightTheme = getThemeByName('light')
tui.setKeybindings(KeybindingsManager.create())
tuiImage.setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: true })
tuiImage.setCellDimensions({ widthPx: 9, heightPx: 18 })

const ESC = String.fromCharCode(0x1b)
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

type HeaderComponentFactory = (
  tuiArg: unknown,
  themeArg: Theme
) => { render(width: number): string[]; invalidate(): void }

await claim('logo.png is a valid 160x160 8-bit RGBA PNG', () => {
  const png = readFileSync(logoPath)
  assert.equal(png.readUInt32BE(16), 160)
  assert.equal(png.readUInt32BE(20), 160)
  assert.equal(png[25], 6)
})

await claim(
  'header loads logo lazily, caches Kitty placements across resizes, respects cell aspect and theme invalidation',
  async () => {
    let logoReads = 0
    const originalReadFileSync = fs.readFileSync
    mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]).endsWith('assets/logo.png')) logoReads += 1
      return originalReadFileSync.apply(fs, args)
    })
    syncBuiltinESMExports()
    try {
      const handlers = new Map<string, (...args: unknown[]) => unknown>()
      const fakePi = {
        on: (name: string, handler: (...args: unknown[]) => unknown) => {
          handlers.set(name, handler)
        },
      } as unknown as ExtensionAPI

      createHeaderExtension({
        version: pi.VERSION,
        terminalModule: () => tui as unknown as TerminalModule,
        logoPath,
      })(fakePi)
      assert.equal(logoReads, 0)

      const slot: { factory: HeaderComponentFactory | undefined } = { factory: undefined }
      const requireFactory = (): HeaderComponentFactory => {
        assert.ok(slot.factory !== undefined)
        return slot.factory
      }
      const makeCtx = (
        mode: string,
        entries: readonly unknown[] = [
          { type: 'custom', customType: 'dev/profile', data: { profile: 'dev' } },
        ]
      ) =>
        ({
          mode,
          sessionManager: { getEntries: () => entries },
          ui: {
            setHeader: (factory: HeaderComponentFactory | undefined) => {
              slot.factory = factory
            },
          },
        }) as unknown as ExtensionContext

      const onStart = handlers.get('session_start')
      assert.ok(onStart !== undefined)

      await onStart({}, makeCtx('print'))
      assert.equal(slot.factory, undefined)
      assert.equal(logoReads, 0)

      tuiImage.setCapabilities({ images: null, trueColor: true, hyperlinks: true })
      await onStart({}, makeCtx('tui'))
      const textOnly = requireFactory()({}, theme).render(120)
      assert.equal(textOnly.length, 2)
      assert.equal(stripAnsi(textOnly[0] ?? ''), `dev dev · Pi ${pi.VERSION}`)
      assert.equal(logoReads, 0)

      tuiImage.setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: true })
      await onStart({}, makeCtx('tui'))
      const kittyHeader = requireFactory()({}, theme)
      assert.equal(logoReads, 0)

      const firstRender = kittyHeader.render(120)
      assert.equal(logoReads, 1)
      assert.equal(firstRender.length, 4)
      assert.ok((firstRender[0] ?? '').startsWith(`${ESC}_G`))
      const firstPlacement = tuiImage.getKittyImagePlacement(firstRender[0] ?? '')
      assert.ok(firstPlacement !== undefined)
      assert.equal(stripAnsi(firstRender[1] ?? ''), `          dev dev · Pi ${pi.VERSION}`)
      assert.equal(
        stripAnsi(firstRender[2] ?? ''),
        '          escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · /hotkeys all keys'
      )
      assert.equal(firstRender[3], '')
      assert.equal(kittyHeader.render(120), firstRender)

      const resized = kittyHeader.render(140)
      assert.notEqual(resized, firstRender)
      assert.equal(resized[0], firstRender[0])
      assert.equal(
        tuiImage.getKittyImagePlacement(resized[0] ?? '')?.transmissionGeneration,
        firstPlacement.transmissionGeneration
      )
      assert.equal(logoReads, 1)

      let activeTheme = theme
      const swappableTheme = {
        fg: (color: Parameters<Theme['fg']>[0], value: string) => activeTheme.fg(color, value),
        bold: (value: string) => activeTheme.bold(value),
      } as unknown as Theme
      const themedHeader = requireFactory()({}, swappableTheme)
      const themedFirst = themedHeader.render(120)
      const themedFirstPlacement = tuiImage.getKittyImagePlacement(themedFirst[0] ?? '')
      assert.ok(themedFirstPlacement !== undefined)
      activeTheme = lightTheme
      assert.equal(themedHeader.render(140)[1], themedFirst[1])
      themedHeader.invalidate()
      const themedAfterInv = themedHeader.render(140)
      assert.notEqual(themedAfterInv[1], themedFirst[1])
      assert.equal(
        tuiImage.getKittyImagePlacement(themedAfterInv[0] ?? '')?.transmissionGeneration,
        themedFirstPlacement.transmissionGeneration
      )

      tuiImage.setCellDimensions({ widthPx: 16, heightPx: 46 })
      const tallRender = themedHeader.render(140)
      assert.equal(tallRender.length, 3)
      assert.match(tallRender[0] ?? '', /\bc=8,r=3\b/)
      assert.notEqual(
        tuiImage.getKittyImagePlacement(tallRender[0] ?? '')?.transmissionGeneration,
        themedFirstPlacement.transmissionGeneration
      )

      tuiImage.setCellDimensions({ widthPx: 9, heightPx: 18 })
      kittyHeader.invalidate()
      const ultraNarrow = kittyHeader.render(25)
      assert.equal(ultraNarrow.length, 2)
      assert.ok(
        tui.visibleWidth(ultraNarrow[0] ?? '') <= 25 && tui.visibleWidth(ultraNarrow[1] ?? '') <= 25
      )

      await onStart({}, makeCtx('tui', []))
      const noProfile = requireFactory()({}, theme).render(120)
      assert.equal(stripAnsi(noProfile[1] ?? ''), `          dev · Pi ${pi.VERSION}`)

      tui.setKeybindings(new KeybindingsManager({ 'app.interrupt': 'alt+x' }))
      const altHeader = requireFactory()({}, theme)
      assert.match(stripAnsi(altHeader.render(120)[2] ?? ''), /^          option\+x interrupt · /)
      tui.setKeybindings(KeybindingsManager.create())

      const makeModeHeader = async (sandboxMode: 'teca' | 'no-sandbox' | 'broad-root') => {
        const modeHandlers = new Map<string, (...args: unknown[]) => unknown>()
        const modePi = {
          on: (name: string, handler: (...args: unknown[]) => unknown) => {
            modeHandlers.set(name, handler)
          },
        } as unknown as ExtensionAPI
        createHeaderExtension({
          version: pi.VERSION,
          terminalModule: () => tui as unknown as TerminalModule,
          logoPath,
          sandboxMode,
        })(modePi)
        const modeSlot: { factory: HeaderComponentFactory | undefined } = { factory: undefined }
        await modeHandlers.get('session_start')?.({}, {
          mode: 'tui',
          sessionManager: {
            getEntries: () => [
              { type: 'custom', customType: 'dev/profile', data: { profile: 'dev' } },
            ],
          },
          ui: {
            setHeader: (factory: HeaderComponentFactory | undefined) => {
              modeSlot.factory = factory
            },
          },
        } as unknown as ExtensionContext)
        assert.ok(modeSlot.factory !== undefined)
        return modeSlot.factory({}, theme)
      }

      tuiImage.setCapabilities({ images: null, trueColor: true, hyperlinks: true })
      const tecaHeader = await makeModeHeader('teca')
      const tecaLines = tecaHeader.render(120)
      assert.equal(stripAnsi(tecaLines[0] ?? ''), `dev dev · Pi ${pi.VERSION} · teca`)
      assert.equal(
        stripAnsi(tecaLines[1] ?? ''),
        'escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! host · /hotkeys all keys'
      )
      const tecaNarrow = tecaHeader.render(22)
      assert.ok(
        tui.visibleWidth(tecaNarrow[0] ?? '') <= 22 && tui.visibleWidth(tecaNarrow[1] ?? '') <= 22
      )

      const noSandboxHeader = await makeModeHeader('no-sandbox')
      const noSandboxLines = noSandboxHeader.render(120)
      assert.equal(stripAnsi(noSandboxLines[0] ?? ''), `dev dev · Pi ${pi.VERSION} · no sandbox`)
      assert.ok((noSandboxLines[0] ?? '').includes(theme.fg('warning', 'no sandbox')))
      assert.equal(
        stripAnsi(noSandboxLines[1] ?? ''),
        'escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash · /hotkeys all keys'
      )
      const noSandboxNarrow = noSandboxHeader.render(22)
      assert.ok(
        tui.visibleWidth(noSandboxNarrow[0] ?? '') <= 22 &&
          tui.visibleWidth(noSandboxNarrow[1] ?? '') <= 22
      )

      const broadRootHeader = await makeModeHeader('broad-root')
      const broadRootLines = broadRootHeader.render(120)
      assert.equal(stripAnsi(broadRootLines[0] ?? ''), `dev dev · Pi ${pi.VERSION} · no vm`)
      assert.equal(
        stripAnsi(broadRootLines[1] ?? ''),
        'escape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! host · /hotkeys all keys'
      )
    } finally {
      mock.restoreAll()
      syncBuiltinESMExports()
    }
  }
)

await claim(
  'terminal title extension resolves repo/worktree/~ paths and coordinates with LeadProgramStatus',
  () => {
    const fixture = mkdtempSync(join(tmpdir(), 'dev-ui-title-'))
    const repo = join(fixture, 'project')
    const worktree = join(fixture, 'b54948d0-67d0-4dd6-a7de-b6f95973a859')
    const nested = join(worktree, 'nested')
    const plainDir = join(fixture, 'notes')
    const inbox = join(plainDir, 'inbox')
    try {
      execFileSync('git', ['init', repo], { cwd: fixture, stdio: 'ignore' })
      execFileSync(
        'git',
        [
          '-C',
          repo,
          '-c',
          'user.name=Title Test',
          '-c',
          'user.email=title@example.invalid',
          '-c',
          'core.hooksPath=/dev/null',
          'commit',
          '--allow-empty',
          '-m',
          'fixture',
        ],
        { cwd: fixture, stdio: 'ignore' }
      )
      execFileSync(
        'git',
        ['-C', repo, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', worktree],
        { cwd: fixture, stdio: 'ignore' }
      )
      mkdirSync(nested)
      mkdirSync(inbox, { recursive: true })

      for (const candidate of [repo, `${repo}/`, worktree, nested]) {
        assert.equal(resolveProjectTitle(candidate, fixture), 'project')
      }
      assert.equal(resolveProjectTitle(fixture, fixture), '~')
      assert.equal(resolveProjectTitle(inbox, fixture), '~/notes/inbox')
      assert.equal(resolveProjectTitle(`${inbox}/`, fixture), '~/notes/inbox')
      assert.equal(resolveProjectTitle(plainDir, '/other/home'), 'notes')

      const titles: string[] = []
      const programStatus = makeLeadProgramStatus()
      const terminal = programStatus.attach({
        setProgramStatus: (_status: PiTui.ProgramStatus) => undefined,
        setTitle: (title: string) => {
          titles.push(title)
        },
      })
      const handlers = new Map<string, (...args: unknown[]) => unknown>()
      let sessionName: string | undefined
      createTerminalTitleExtension(programStatus)({
        on: (name: string, handler: (...args: unknown[]) => unknown) => {
          handlers.set(name, handler)
        },
        getSessionName: () => sessionName,
      } as unknown as ExtensionAPI)

      const fire = (name: string, event: unknown = {}, cwd = worktree, mode = 'tui') =>
        handlers.get(name)?.(event, { mode, cwd })

      fire('session_start', {}, worktree, 'print')
      assert.deepEqual(titles, [])

      fire('session_start', {}, worktree, 'tui')
      assert.deepEqual(titles, ['○ | project'])

      terminal.setTitle?.('π - overridden-by-pi')
      assert.deepEqual(titles, ['○ | project'])

      terminal.setProgramStatus({ state: 'working', app: 'pi' })
      assert.deepEqual(titles, ['○ | project', '● | project'])

      fire('session_info_changed', { name: 'bad\x07\x1bname\nwith\tcontrols' })
      assert.equal(titles.at(-1), '● | bad name with controls')

      fire('session_info_changed', { name: 'a'.repeat(50) })
      assert.equal(titles.at(-1), `● | ${'a'.repeat(37)}...`)

      fire('session_info_changed', { name: '   ' })
      assert.equal(titles.at(-1), '● | project')

      sessionName = 'Manual title'
      fire('session_shutdown')
      fire('session_start', {}, worktree, 'tui')
      assert.equal(titles.at(-1), '● | Manual title')

      fire('session_shutdown')
      terminal.setTitle?.('plain-after-shutdown')
      assert.equal(titles.at(-1), 'plain-after-shutdown')
    } finally {
      rmSync(fixture, { recursive: true, force: true })
    }
  }
)

await claim(
  'legacy visual package matching normalizes Git specifiers and filters shadowed extensions',
  () => {
    for (const specifier of [
      'git:github.com/taekwondodev/dev-footer',
      'git:github.com/taekwondodev/dev-header@v1.2.3',
      'https://github.com/taekwondodev/dev-hush.git',
      'https://github.com/taekwondodev/dev-hush.git@main',
      'ssh://git@github.com/taekwondodev/terminal-status-title.git',
      'git@github.com:taekwondodev/dev-footer.git',
    ]) {
      assert.equal(isLegacyVisualPackageSpecifier(specifier), true, specifier)
    }
    for (const specifier of [
      'npm:pi-claude-bridge',
      'git:github.com/taekwondodev/dev',
      'git:github.com/other/dev-footer',
      '/local/path/dev-footer',
    ]) {
      assert.equal(isLegacyVisualPackageSpecifier(specifier), false, specifier)
    }

    const legacyPath =
      '/Users/tester/.pi/agent/git/github.com/taekwondodev/dev-footer/extensions/index.ts'
    const keepPath = '/Users/tester/.pi/agent/npm/node_modules/pi-claude-bridge/index.js'
    assert.equal(isLegacyVisualExtensionPath(legacyPath), true)
    assert.equal(isLegacyVisualExtensionPath(keepPath), false)

    const filtered = filterLegacyVisualExtensions({
      extensions: [
        {
          path: legacyPath,
          resolvedPath: legacyPath,
          sourceInfo: { source: 'auto', scope: 'user', origin: 'package', path: legacyPath },
        },
        {
          path: keepPath,
          resolvedPath: keepPath,
          sourceInfo: {
            source: 'npm:pi-claude-bridge',
            scope: 'user',
            origin: 'package',
            path: keepPath,
          },
        },
        {
          path: '<inline:dev:ui-footer>',
          resolvedPath: '<inline:dev:ui-footer>',
          sourceInfo: {
            source: 'sdk',
            scope: 'temporary',
            origin: 'top-level',
            path: '<inline:dev:ui-footer>',
          },
        },
      ],
      errors: [
        { path: '<inline:dev:ui-footer>', error: `Command "/footer" conflicts with ${legacyPath}` },
        { path: keepPath, error: 'unrelated error' },
      ],
      warnings: [],
      runtime: {} as never,
    } as never)
    assert.deepEqual(
      filtered.extensions.map(ext => ext.path),
      [keepPath, '<inline:dev:ui-footer>']
    )
    assert.deepEqual(filtered.errors, [{ path: keepPath, error: 'unrelated error' }])
  }
)

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
