import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { TerminalModule } from '../../core/terminal-module.ts'
import { createHudController } from './hud-controller.ts'
import { createListController } from './list-controller.ts'
import { readUrlRenderers } from './read-url-rows.ts'
import {
  createOutcomeRenderer,
  createQuietRenderer,
  createRecoveryRenderer,
  forgetRuns,
  workRenderers,
} from './rows.ts'
import { forgetSessions, onSessionRead } from './session.ts'
import {
  createHandoffRenderer,
  createRefusalEntryRenderer,
  workspaceRenderers,
} from './workspace-rows.ts'

export { LIST_WIDGET } from './list-controller.ts'

export const createFooterExtension =
  (terminalModule: () => TerminalModule | undefined) =>
  (pi: ExtensionAPI): void => {
    const hud = createHudController(pi)
    const list = createListController(pi)
    let unsubscribeSessionRead: (() => void) | undefined

    pi.registerToolRenderer((toolName, next) => {
      const tui = terminalModule()
      if (tui === undefined) return next()
      if (toolName === 'work') return workRenderers(tui)
      if (toolName === 'workspace') return workspaceRenderers(tui)
      return toolName === 'read_url' ? readUrlRenderers(tui) : next()
    })
    pi.registerMessageRenderer('dev/work-result', (message, options, theme) => {
      const tui = terminalModule()
      return tui === undefined ? undefined : createOutcomeRenderer(tui)(message, options, theme)
    })
    pi.registerMessageRenderer('dev/work-quiet', (message, options, theme) => {
      const tui = terminalModule()
      return tui === undefined ? undefined : createQuietRenderer(tui)(message, options, theme)
    })
    pi.registerMessageRenderer('dev/work-recovery', (message, options, theme) => {
      const tui = terminalModule()
      return tui === undefined ? undefined : createRecoveryRenderer(tui)(message, options, theme)
    })
    pi.registerMessageRenderer('dev/workspace-switch', (message, options, theme) => {
      const tui = terminalModule()
      return tui === undefined ? undefined : createHandoffRenderer(tui)(message, options, theme)
    })
    pi.registerEntryRenderer('dev/workspace-refusal', (entry, options, theme) => {
      const tui = terminalModule()
      return tui === undefined ? undefined : createRefusalEntryRenderer(tui)(entry, options, theme)
    })

    pi.on('session_start', (_event, ctx) => {
      if (ctx.mode !== 'tui') return
      const tui = terminalModule()
      if (tui === undefined) return
      unsubscribeSessionRead?.()
      unsubscribeSessionRead = onSessionRead(() => {
        if (!list.requestRedraw()) hud.requestRedraw()
      })
      list.start(ctx, tui)
      hud.start(ctx, tui)
    })

    pi.on('session_shutdown', () => {
      unsubscribeSessionRead?.()
      unsubscribeSessionRead = undefined
      forgetRuns()
      forgetSessions()
      list.shutdown()
      hud.shutdown()
    })

    pi.on('after_provider_response', () => {
      hud.onProviderResponse()
    })

    pi.on('turn_end', (event, ctx) => {
      hud.onTurnEnd(event, ctx)
    })

    pi.on('agent_end', (_event, ctx) => {
      hud.onAgentEnd(ctx)
    })

    pi.registerCommand('footer', {
      description: 'Toggle the HUD footer and Pi’s default footer',
      handler: (_args, ctx) => {
        const tui = terminalModule()
        if (tui === undefined) return Promise.resolve()
        const enabled = hud.toggle(ctx, tui)
        ctx.ui.notify(enabled ? 'HUD footer enabled' : 'Default footer restored', 'info')
        return Promise.resolve()
      },
    })
  }
