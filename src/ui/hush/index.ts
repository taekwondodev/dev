import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
  Theme,
} from '@earendil-works/pi-coding-agent'
import { errorText } from '../../core/error-text.ts'
import type { PiApi } from '../../core/pi-runtime.ts'
import type { LeadProgramStatus } from '../../core/program-status.ts'
import type { TerminalModule } from '../../core/terminal-module.ts'
import { installHushBuiltInToolShellLayout } from './built-in-tool-shells.ts'
import { installHushCollapsedThinkingLayout } from './collapsed-thinking.ts'
import { installHushDevWorkMessageLayout } from './dev-work-messages.ts'
import { installFinalReplyBackground } from './final-reply-background.ts'
import { loadHushPreference, persistHushPreference } from './preference.ts'
import {
  hushPresentationIsActive,
  setHushPresentation,
  setHushStockExportRendering,
} from './visibility.ts'
import {
  HUSH_WORKING_SCENE_WIDGET_KEY,
  type HushWorkingSceneAnimation,
  createHushWorkingSceneAnimation,
  createHushWorkingSceneWidget,
  hushWorkingSceneSupported,
} from './working-scene.ts'

const installAdapter = (name: string, install: () => void): void => {
  try {
    install()
  } catch (cause) {
    process.stderr.write(
      `hush: ${name} presentation adapter unavailable, skipping. ${errorText(cause)}\n`
    )
  }
}

const redrawTranscript = (ui: ExtensionUIContext): void => {
  ui.setHiddenThinkingLabel(hushPresentationIsActive() ? '' : undefined)
}

export interface HushExtensionOptions {
  readonly api: Pick<
    PiApi,
    | 'AssistantMessageComponent'
    | 'CustomMessageComponent'
    | 'ToolExecutionComponent'
    | 'getAgentDir'
  >
  readonly terminalModule: () => TerminalModule | undefined
  readonly programStatus?: Pick<LeadProgramStatus, 'isBlocked' | 'onBlockedChange'>
}

export const createHushExtension =
  ({ api, terminalModule, programStatus }: HushExtensionOptions) =>
  (pi: ExtensionAPI): void => {
    let finalReplyTheme: (() => Theme) | undefined
    let adaptersInstalled = false
    let removeTerminalInputHandler: (() => void) | undefined
    let removeBlockedListener: (() => void) | undefined
    let activeUi: ExtensionUIContext | undefined
    let exportResetTimer: ReturnType<typeof setTimeout> | undefined
    let sessionShutDown = false
    let agentRunActive = false
    let programBlocked = false
    let workingSceneShown = false
    let workingSceneAnimation: HushWorkingSceneAnimation | undefined

    const ensureAdapters = (tui: TerminalModule): void => {
      if (adaptersInstalled) return
      adaptersInstalled = true
      installAdapter('collapsed-thinking', () => installHushCollapsedThinkingLayout(api))
      installAdapter('built-in-tool-shells', () => installHushBuiltInToolShellLayout(api, tui))
      installAdapter('dev-work-messages', () => installHushDevWorkMessageLayout(api, tui))
      installAdapter('final-reply-background', () =>
        installFinalReplyBackground(api, tui, () => finalReplyTheme?.())
      )
    }

    const applyWorkingPresentation = (
      ui: ExtensionUIContext,
      tuiModule: TerminalModule | undefined,
      forceStockVisibility = false
    ): void => {
      const showScene =
        agentRunActive &&
        !programBlocked &&
        hushPresentationIsActive() &&
        tuiModule !== undefined &&
        hushWorkingSceneSupported(tuiModule)
      if (showScene !== workingSceneShown) {
        workingSceneShown = showScene
        if (showScene && tuiModule !== undefined) {
          workingSceneAnimation ??= createHushWorkingSceneAnimation(tuiModule)
          const animation = workingSceneAnimation
          ui.setWidget(HUSH_WORKING_SCENE_WIDGET_KEY, tui =>
            createHushWorkingSceneWidget(
              tuiModule,
              tui,
              animation,
              () => programBlocked || sessionShutDown
            )
          )
        } else {
          ui.setWidget(HUSH_WORKING_SCENE_WIDGET_KEY, undefined)
        }
        ui.setWorkingVisible(!showScene)
      } else if (forceStockVisibility && !showScene) {
        ui.setWorkingVisible(true)
      }
    }

    pi.on('session_start', (_event, ctx) => {
      if (ctx.mode !== 'tui') {
        finalReplyTheme = undefined
        return
      }
      const tui = terminalModule()
      if (tui !== undefined) ensureAdapters(tui)
      sessionShutDown = false
      if (exportResetTimer !== undefined) {
        clearTimeout(exportResetTimer)
        exportResetTimer = undefined
      }
      finalReplyTheme = () => ctx.ui.theme
      activeUi = ctx.ui
      setHushPresentation(loadHushPreference(api.getAgentDir()))
      setHushStockExportRendering(false)
      agentRunActive = false
      programBlocked = programStatus?.isBlocked() ?? false
      workingSceneShown = false
      workingSceneAnimation?.reset()
      removeBlockedListener?.()
      removeBlockedListener = programStatus?.onBlockedChange(blocked => {
        programBlocked = blocked
        if (!sessionShutDown && activeUi !== undefined) {
          applyWorkingPresentation(activeUi, terminalModule())
        }
      })
      applyWorkingPresentation(ctx.ui, tui, true)
      redrawTranscript(ctx.ui)
      removeTerminalInputHandler?.()
      removeTerminalInputHandler = ctx.ui.onTerminalInput(data => {
        if (data.charCodeAt(0) === 0x1b && data.charCodeAt(1) === 0x5b) {
          const third = data.charCodeAt(2)
          if (third === 0x3c || third === 0x4d) return
        }
        if (tui === undefined || !tui.getKeybindings().matches(data, 'tui.input.submit')) return

        const input = ctx.ui.getEditorText().trim()
        if (input !== '/share' && input !== '/export' && !input.startsWith('/export ')) return

        setHushStockExportRendering(true)
        if (exportResetTimer !== undefined) clearTimeout(exportResetTimer)
        exportResetTimer = setTimeout(() => {
          exportResetTimer = undefined
          setHushStockExportRendering(false)
          if (!sessionShutDown) redrawTranscript(ctx.ui)
        }, 0)
      })
    })

    pi.on('agent_start', (_event, ctx) => {
      if (ctx.mode !== 'tui') return
      agentRunActive = true
      applyWorkingPresentation(ctx.ui, terminalModule())
    })

    pi.on('agent_settled', (_event, ctx) => {
      if (ctx.mode !== 'tui') return
      agentRunActive = false
      applyWorkingPresentation(ctx.ui, terminalModule())
    })

    pi.on('session_shutdown', (_event, ctx) => {
      sessionShutDown = true
      if (exportResetTimer !== undefined) {
        clearTimeout(exportResetTimer)
        exportResetTimer = undefined
      }
      finalReplyTheme = undefined
      setHushPresentation(false)
      setHushStockExportRendering(false)
      removeTerminalInputHandler?.()
      removeTerminalInputHandler = undefined
      removeBlockedListener?.()
      removeBlockedListener = undefined
      activeUi = undefined
      programBlocked = false
      agentRunActive = false
      applyWorkingPresentation(ctx.ui, terminalModule())
    })

    const toggleHush = (ctx: ExtensionContext): void => {
      const next = !hushPresentationIsActive()
      persistHushPreference(api.getAgentDir(), next)
      setHushPresentation(next)
      applyWorkingPresentation(ctx.ui, terminalModule(), true)
      redrawTranscript(ctx.ui)
    }

    pi.registerCommand('hush', {
      description:
        'Toggle Hush presentation; show all assistant replies while hiding thinking and tool activity.',
      handler: (_args, ctx) => {
        toggleHush(ctx)
        return Promise.resolve()
      },
    })

    pi.registerShortcut('ctrl+alt+c', {
      description: 'Toggle Hush presentation',
      handler: toggleHush,
    })
  }
