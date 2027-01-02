import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import type * as Pi from '@earendil-works/pi-coding-agent'
import type { ExtensionAPI, ExtensionContext, Theme } from '@earendil-works/pi-coding-agent'
import type * as PiTui from '@earendil-works/pi-tui'
import { importPiModule, resolvePiPackage } from '../../src/core/pi-runtime.ts'
import { makeLeadProgramStatus } from '../../src/core/program-status.ts'
import type { TerminalModule } from '../../src/core/terminal-module.ts'
import { installHushBuiltInToolShellLayout } from '../../src/ui/hush/built-in-tool-shells.ts'
import { installHushCollapsedThinkingLayout } from '../../src/ui/hush/collapsed-thinking.ts'
import { installHushDevWorkMessageLayout } from '../../src/ui/hush/dev-work-messages.ts'
import {
  failedDevWorkAgents,
  failedDevWorkResultAgents,
  hushAgentFailureNotice,
} from '../../src/ui/hush/dev-work-policy.ts'
import { installFinalReplyBackground } from '../../src/ui/hush/final-reply-background.ts'
import { createHushExtension } from '../../src/ui/hush/index.ts'
import {
  hushPreferencePath,
  loadHushPreference,
  persistHushPreference,
} from '../../src/ui/hush/preference.ts'
import { isHushProviderAlert } from '../../src/ui/hush/provider-errors.ts'
import {
  hushHidesTranscriptChrome,
  hushPresentationIsActive,
  setHushPresentation,
  setHushStockExportRendering,
} from '../../src/ui/hush/visibility.ts'
import {
  createHushWorkingSceneAnimation,
  createHushWorkingSceneWidget,
  HUSH_WORKING_SCENE_ROWS,
  HUSH_WORKING_SCENE_WIDGET_KEY,
  hushWorkingSceneSupported,
} from '../../src/ui/hush/working-scene.ts'
import { makeClaims } from '../workspace/workspace-check-support.ts'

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
}

const { claim, passed } = makeClaims()
const { root: piRoot } = await Effect.runPromise(resolvePiPackage)
const modulesRoot = join(piRoot, '..')
const [pi, { getThemeByName }, rawTui, tuiImage] = await Promise.all([
  importPiModule<typeof Pi>(join(piRoot, 'dist', 'index.js')),
  importPiModule<ThemeModule>(join(piRoot, 'dist', 'modes', 'interactive', 'theme', 'theme.js')),
  importPiModule<typeof PiTui>(join(modulesRoot, 'pi-tui', 'dist', 'index.js')),
  importPiModule<TerminalImageModule>(join(modulesRoot, 'pi-tui', 'dist', 'terminal-image.js')),
])

pi.initTheme('dark', false)
const theme = getThemeByName('dark')
const tui = rawTui as unknown as TerminalModule
const ESC = String.fromCharCode(0x1b)
const BEL = String.fromCharCode(0x07)

await claim('hush preference persists atomically and defaults to off when missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-hush-pref-'))
  try {
    assert.equal(loadHushPreference(dir), false)
    persistHushPreference(dir, true)
    assert.equal(readFileSync(hushPreferencePath(dir), 'utf8'), 'on\n')
    assert.equal(loadHushPreference(dir), true)
    persistHushPreference(dir, false)
    assert.equal(readFileSync(hushPreferencePath(dir), 'utf8'), 'off\n')
    assert.equal(loadHushPreference(dir), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await claim('visibility, provider alerts, and failed work agent policy work accurately', () => {
  setHushPresentation(false)
  setHushStockExportRendering(false)
  assert.equal(hushHidesTranscriptChrome(), false)
  setHushPresentation(true)
  assert.equal(hushHidesTranscriptChrome(), true)
  setHushStockExportRendering(true)
  assert.equal(hushHidesTranscriptChrome(), false)
  setHushStockExportRendering(false)
  setHushPresentation(false)

  assert.equal(isHushProviderAlert('HTTP 429 rate limit exceeded'), true)
  assert.equal(isHushProviderAlert('Quota exceeded for project'), true)
  assert.equal(isHushProviderAlert('normal abort'), false)
  assert.equal(isHushProviderAlert(undefined), false)

  const idA = '11111111-1111-4111-8111-111111111111'
  const idB = '22222222-2222-4222-8222-222222222222'
  assert.deepEqual(
    failedDevWorkAgents({
      kind: 'runs',
      runs: {
        records: [
          { id: idA, kind: 'agent', status: 'failed' },
          { id: idA, kind: 'agent', status: 'failed' },
          { id: idB, kind: 'process', status: 'failed' },
          { id: idB, kind: 'agent', status: 'completed' },
        ],
      },
    }),
    [idA]
  )
  assert.deepEqual(
    failedDevWorkResultAgents({
      outcomes: [{ id: idB, kind: 'agent', status: 'failed' }],
    }),
    [idB]
  )
  assert.ok(
    hushAgentFailureNotice([idA]).includes(`Agent failed: ${idA}. Use /hush to show details.`)
  )
})

await claim(
  'presentation adapters filter thinking/tool chrome, preserve semantic messages, and keep OSC 133 markers ahead of reply background',
  () => {
    const seenMessages: unknown[] = []
    class FakeAssistant {
      static presentationHooks?: {
        transformMessage?: (message: unknown, isStreaming: boolean) => unknown
        transformRender?: (
          lines: readonly string[],
          state: {
            component: FakeAssistant
            width: number
            isStreaming: boolean
            hasToolCalls: boolean
            lastMessage?: unknown
          }
        ) => readonly string[]
      }
      lastMessage: unknown
      hasToolCalls = false
      isStreaming = false
      updateContent(message: unknown): void {
        this.lastMessage = message
        const rendered =
          FakeAssistant.presentationHooks?.transformMessage?.(message, this.isStreaming) ?? message
        seenMessages.push(rendered)
      }
      render(width = 40): readonly string[] {
        const lines = [`${ESC}]133;A${BEL}Hello ${ESC}[0mworld`]
        return (
          FakeAssistant.presentationHooks?.transformRender?.(lines, {
            component: this,
            width,
            isStreaming: this.isStreaming,
            hasToolCalls: this.hasToolCalls,
            lastMessage: this.lastMessage,
          }) ?? lines
        )
      }
    }
    class FakeTool {
      static renderOverride?: (state: {
        component: FakeTool
        toolName: string
        result?: { details?: unknown }
        width: number
      }) => readonly string[] | undefined
      toolName: string
      result?: { details?: unknown }
      constructor(toolName: string, result?: { details?: unknown }) {
        this.toolName = toolName
        this.result = result
      }
      render(width = 40): readonly string[] {
        return (
          FakeTool.renderOverride?.({
            component: this,
            toolName: this.toolName,
            result: this.result,
            width,
          }) ?? ['stock-tool']
        )
      }
    }
    class FakeCustomMessage {
      static renderOverride?: (state: {
        component: FakeCustomMessage
        message: unknown
        width: number
      }) => readonly string[] | undefined
      message: unknown
      constructor(message: unknown) {
        this.message = message
      }
      render(width = 40): readonly string[] {
        return (
          FakeCustomMessage.renderOverride?.({
            component: this,
            message: this.message,
            width,
          }) ?? ['stock-custom']
        )
      }
    }

    installHushCollapsedThinkingLayout({
      AssistantMessageComponent: FakeAssistant as never,
    })
    installHushBuiltInToolShellLayout({ ToolExecutionComponent: FakeTool as never }, tui)
    installHushDevWorkMessageLayout({ CustomMessageComponent: FakeCustomMessage as never }, tui)
    installFinalReplyBackground(
      { AssistantMessageComponent: FakeAssistant as never },
      tui,
      () => theme
    )

    setHushPresentation(true)
    setHushStockExportRendering(false)
    try {
      const assistant = new FakeAssistant()
      const semantic = {
        content: [
          { type: 'thinking', thinking: 'secret' },
          { type: 'text', text: 'visible' },
        ],
        stopReason: 'stop',
      }
      assistant.updateContent(semantic)
      assert.equal(assistant.lastMessage, semantic)
      assert.deepEqual((seenMessages.at(-1) as { content: unknown[] }).content, [
        { type: 'text', text: 'visible' },
      ])

      const styled = assistant.render()
      assert.equal(styled.length, 1)
      assert.ok((styled[0] ?? '').startsWith(`${ESC}]133;A${BEL}${ESC}[48;`))
      assert.ok((styled[0] ?? '').endsWith(`${ESC}[49m`))

      const bashRow = new FakeTool('bash')
      assert.deepEqual(bashRow.render(), [])

      const blockedBashRow = new FakeTool('bash', {
        details: {
          sandboxHint: {
            kind: 'git-ro',
            label: '.git ro',
            summary: 'run on host:',
            suggestedCommand: '!git commit -m "fix"',
            modelText: '[sandbox hint] .git is read-only inside the VM sandbox.',
          },
        },
      })
      assert.deepEqual(blockedBashRow.render(80), [])

      const noCmdBashRow = new FakeTool('bash', {
        details: {
          sandboxHint: {
            kind: 'toolchain',
            label: 'no xcodebuild',
            summary: 'xcodebuild missing in VM (.teca.toml or --yolo)',
            modelText: '[sandbox hint] Tool `xcodebuild` is not installed in the VM sandbox.',
          },
        },
      })
      assert.deepEqual(noCmdBashRow.render(80), [])

      const idA = '11111111-1111-4111-8111-111111111111'
      const workRow = new FakeTool('work', {
        details: { kind: 'run', run: { id: idA, kind: 'agent', status: 'failed' } },
      })
      assert.ok(workRow.render().join('\n').includes(idA))

      const lavagnaRunning = new FakeTool('lavagna')
      const lavagnaRunningText = lavagnaRunning.render(80).join('\n')
      assert.ok(lavagnaRunningText.includes('Lavagna review open…'))

      const lavagnaErrorDetails = new FakeTool('lavagna', {
        details: { error: 'browser launch failed' },
      })
      const lavagnaErrorDetailsText = lavagnaErrorDetails.render(80).join('\n')
      assert.ok(
        lavagnaErrorDetailsText.includes(
          'Lavagna failed: browser launch failed. Use /hush to show details.'
        )
      )

      const lavagnaIsError = new FakeTool('lavagna', {
        isError: true,
      } as { details?: unknown })
      assert.ok(
        lavagnaIsError
          .render(80)
          .join('\n')
          .includes('Lavagna failed: unknown error. Use /hush to show details.')
      )

      const lavagnaOk = new FakeTool('lavagna', { details: { verdict: 'approve' } })
      assert.deepEqual(lavagnaOk.render(80), [])

      const customOk = new FakeCustomMessage({
        role: 'custom',
        display: true,
        customType: 'dev/work-result',
        details: { outcomes: [{ id: idA, kind: 'agent', status: 'completed' }] },
      })
      assert.deepEqual(customOk.render(), [])

      const customFail = new FakeCustomMessage({
        role: 'custom',
        display: true,
        customType: 'dev/work-result',
        details: { outcomes: [{ id: idA, kind: 'agent', status: 'failed' }] },
      })
      assert.ok(customFail.render().join('\n').includes(idA))
    } finally {
      setHushPresentation(false)
      FakeAssistant.presentationHooks = undefined
      FakeTool.renderOverride = undefined
      FakeCustomMessage.renderOverride = undefined
    }
  }
)

await claim(
  'working scene renders backdrop, advances ticks, restores placements atomically, and unhooks terminal.write on dispose',
  () => {
    tuiImage.setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: true })
    tuiImage.setCellDimensions({ widthPx: 9, heightPx: 18 })
    assert.equal(hushWorkingSceneSupported(tui), true)

    const anim = createHushWorkingSceneAnimation(tui)
    assert.equal(anim.render(40).length, HUSH_WORKING_SCENE_ROWS)
    assert.equal(anim.isActive(), false)
    assert.equal(anim.setBackground([35, 33, 54]), true)
    const lines = anim.render(40)
    assert.equal(lines.length, HUSH_WORKING_SCENE_ROWS)
    assert.ok((lines[0] ?? '').startsWith(`${ESC}_G`))
    assert.equal(anim.isActive(), true)

    assert.deepEqual(anim.render(1), [])
    assert.equal(anim.isActive(), false)
    assert.equal(anim.render(40).length, HUSH_WORKING_SCENE_ROWS)
    assert.equal(anim.isActive(), true)

    const firstTick = anim.tick(1)
    assert.ok(firstTick !== undefined && firstTick.includes('a=t,i='))
    assert.ok(anim.placements().includes('a=p,i='))

    const writes: string[] = []
    const rawWrite = (data: string): void => {
      writes.push(data)
    }
    const fakeTerminal = { write: rawWrite }
    const fakeTui = {
      fullRedraws: 0,
      terminal: fakeTerminal,
      requestRender: () => undefined,
      queryTerminalColors: () => Promise.resolve({}),
      onTerminalColorSchemeChange: () => () => undefined,
    } as unknown as PiTui.TUI

    const widget = createHushWorkingSceneWidget(tui, fakeTui, anim)
    assert.notEqual(fakeTerminal.write, rawWrite)
    const redrawPayload = `${ESC}_Ga=d,d=a,q=2${ESC}\\${ESC}_Ga=p,i=${anim.backdropId()},q=2${ESC}\\${ESC}[?2026l`
    fakeTerminal.write(redrawPayload)
    assert.ok((writes.at(-1) ?? '').includes(anim.placements()))

    widget.dispose()
    assert.equal(fakeTerminal.write, rawWrite)
    assert.ok((writes.at(-1) ?? '').includes(`a=d,d=I,i=${anim.backdropId()}`))
  }
)

await claim(
  'hush extension registers /hush command and ctrl+alt+c shortcut and manages working widget across agent lifecycle',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'dev-hush-ext-'))
    try {
      tuiImage.setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: true })
      const handlers = new Map<string, (...args: unknown[]) => unknown>()
      const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>()
      const shortcuts = new Map<string, (ctx: ExtensionContext) => void>()
      const widgets = new Map<string, unknown>()
      let workingVisible = true

      const fakePi = {
        on: (name: string, handler: (...args: unknown[]) => unknown) => {
          handlers.set(name, handler)
        },
        registerCommand: (
          name: string,
          options: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }
        ) => {
          commands.set(name, options.handler)
        },
        registerShortcut: (key: string, options: { handler: (ctx: ExtensionContext) => void }) => {
          shortcuts.set(key, options.handler)
        },
      } as unknown as ExtensionAPI

      const programStatus = makeLeadProgramStatus()
      const fakeTerminal = {
        setProgramStatus: (_status: PiTui.ProgramStatus) => undefined,
      }
      const attachedTerminal = programStatus.attach(fakeTerminal)

      createHushExtension({
        api: {
          AssistantMessageComponent: pi.AssistantMessageComponent,
          CustomMessageComponent: pi.CustomMessageComponent,
          ToolExecutionComponent: pi.ToolExecutionComponent,
          getAgentDir: () => dir,
        },
        terminalModule: () => tui,
        programStatus,
      })(fakePi)

      assert.ok(commands.has('hush'))
      assert.ok(shortcuts.has('ctrl+alt+c'))

      const ctx = {
        mode: 'tui',
        ui: {
          theme,
          setWidget: (key: string, factory: unknown) => {
            widgets.set(key, factory)
          },
          setWorkingVisible: (visible: boolean) => {
            workingVisible = visible
          },
          setHiddenThinkingLabel: () => undefined,
          onTerminalInput: () => () => undefined,
          getEditorText: () => '',
        },
      } as unknown as ExtensionContext

      handlers.get('session_start')?.({}, ctx)
      assert.equal(hushPresentationIsActive(), false)
      assert.equal(workingVisible, true)

      shortcuts.get('ctrl+alt+c')?.(ctx)
      assert.equal(hushPresentationIsActive(), true)

      handlers.get('agent_start')?.({}, ctx)
      assert.ok(widgets.get(HUSH_WORKING_SCENE_WIDGET_KEY) !== undefined)
      assert.equal(workingVisible, false)

      attachedTerminal.setProgramStatus({ state: 'blocked', app: 'pi', message: 'Lavagna review' })
      assert.equal(programStatus.isBlocked(), true)
      assert.equal(widgets.get(HUSH_WORKING_SCENE_WIDGET_KEY), undefined)
      assert.equal(workingVisible, true)

      attachedTerminal.setProgramStatus({ state: 'working', app: 'pi' })
      assert.equal(programStatus.isBlocked(), false)
      assert.ok(widgets.get(HUSH_WORKING_SCENE_WIDGET_KEY) !== undefined)
      assert.equal(workingVisible, false)

      handlers.get('agent_settled')?.({}, ctx)
      assert.equal(widgets.get(HUSH_WORKING_SCENE_WIDGET_KEY), undefined)
      assert.equal(workingVisible, true)

      handlers.get('session_shutdown')?.({}, ctx)
      assert.equal(hushPresentationIsActive(), false)
    } finally {
      setHushPresentation(false)
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

await claim(
  'hush degrades cleanly when Pi components are missing and logs non-ENOENT preference read failures',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'dev-hush-degrade-'))
    const stderrChunks: string[] = []
    const originalWrite = process.stderr.write.bind(process.stderr)
    const registry = globalThis as typeof globalThis & Record<symbol, unknown>
    const patchSymbols = [
      Symbol.for('dev:hush:assistant-layout:provider-alerts-only'),
      Symbol.for('dev:hush:conversation-tool-shell-layout:agent-failures-red-spaced'),
      Symbol.for('dev:hush:dev-work-messages:agent-failures-red-spaced'),
    ]
    const savedPatches = patchSymbols.map(symbol => [symbol, registry[symbol]] as const)
    for (const symbol of patchSymbols) delete registry[symbol]
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    }) as typeof process.stderr.write
    try {
      assert.equal(loadHushPreference(dir), false)
      assert.equal(stderrChunks.length, 0)

      mkdirSync(join(dir, 'dev-hush'))
      assert.equal(loadHushPreference(dir), false)
      assert.ok(
        stderrChunks.some(line => line.includes('dev-hush: could not read preference')),
        'non-ENOENT preference read failure emits stderr diagnostic'
      )

      stderrChunks.length = 0
      const handlers = new Map<string, (...args: unknown[]) => unknown>()
      const fakePi = {
        on: (name: string, handler: (...args: unknown[]) => unknown) => {
          handlers.set(name, handler)
        },
        registerCommand: () => undefined,
        registerShortcut: () => undefined,
      } as unknown as ExtensionAPI
      createHushExtension({
        api: {
          AssistantMessageComponent: undefined as never,
          CustomMessageComponent: undefined as never,
          ToolExecutionComponent: undefined as never,
          getAgentDir: () => dir,
        },
        terminalModule: () => tui,
      })(fakePi)

      const ctx = {
        mode: 'tui',
        ui: {
          theme,
          setWidget: () => undefined,
          setWorkingVisible: () => undefined,
          setHiddenThinkingLabel: () => undefined,
          onTerminalInput: () => () => undefined,
          getEditorText: () => '',
        },
      } as unknown as ExtensionContext
      handlers.get('session_start')?.({}, ctx)
      assert.ok(stderrChunks.some(line => line.includes('collapsed-thinking')))
      assert.ok(stderrChunks.some(line => line.includes('built-in-tool-shells')))
      assert.ok(stderrChunks.some(line => line.includes('dev-work-messages')))
      assert.ok(stderrChunks.some(line => line.includes('final-reply-background')))
      handlers.get('session_shutdown')?.({}, ctx)
    } finally {
      process.stderr.write = originalWrite
      for (const [symbol, value] of savedPatches) {
        if (value === undefined) delete registry[symbol]
        else registry[symbol] = value
      }
      setHushPresentation(false)
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
