import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { TUI } from '@earendil-works/pi-tui'
import type { TerminalModule } from '../../core/terminal-module.ts'
import { WORK_VIEW_EVENT, type WorkView } from '../../work/view.ts'
import { isObject } from '../shared.ts'
import { SPINNER, SPINNER_INTERVAL_MS } from './header.ts'
import { animates, createListRenderer, ordered, type OrderedRow } from './list.ts'

export const LIST_WIDGET = 'dev/work-list'

export interface ListController {
  start(ctx: ExtensionContext, tuiModule: TerminalModule): void
  shutdown(): void
  requestRedraw(): boolean
}

const isWorkView = (payload: unknown): payload is WorkView =>
  isObject(payload) &&
  typeof payload.sessionId === 'string' &&
  Array.isArray(payload.children) &&
  isObject(payload.commands) &&
  typeof payload.commands.running === 'number' &&
  Array.isArray(payload.commands.quiet) &&
  isObject(payload.blocks)

export const createListController = (pi: ExtensionAPI): ListController => {
  let sessionId: string | undefined
  let view: WorkView | undefined
  let orderedRows: readonly OrderedRow[] = []
  let animating = false
  let requestListRender: (() => void) | undefined
  let ticker: NodeJS.Timeout | undefined
  let unsubscribeEvents: (() => void) | undefined

  const stopTicker = (): void => {
    if (ticker !== undefined) clearInterval(ticker)
    ticker = undefined
  }

  const syncTicker = (): void => {
    if (!animating || requestListRender === undefined) {
      stopTicker()
      return
    }
    if (ticker !== undefined) return
    ticker = setInterval(() => requestListRender?.(), SPINNER_INTERVAL_MS)
    ticker.unref()
  }

  const onWorkView = (payload: unknown): void => {
    if (!isWorkView(payload) || payload.sessionId !== sessionId) return
    const wasAnimating = animating
    const hadTicker = ticker !== undefined
    view = payload
    orderedRows = ordered(payload.children)
    animating = animates(payload)
    syncTicker()
    if (!hadTicker || !wasAnimating || !animating) requestListRender?.()
  }

  const installList = (ctx: ExtensionContext, tuiModule: TerminalModule): void => {
    ctx.ui.setWidget(
      LIST_WIDGET,
      (tui: TUI, theme) => {
        const renderer = createListRenderer(tuiModule)
        requestListRender = () => tui.requestRender()
        syncTicker()
        return {
          invalidate() {
            renderer.invalidate()
          },
          dispose() {
            stopTicker()
            requestListRender = undefined
            renderer.invalidate()
          },
          render(width: number): readonly string[] {
            const now = Date.now()
            const frame = animating ? Math.floor(now / SPINNER_INTERVAL_MS) % SPINNER.length : -1
            const second = animating ? Math.floor(now / 1000) : -1
            return renderer.render(theme, view, width, now, frame, second, orderedRows)
          },
        }
      },
      { placement: 'belowEditor' }
    )
  }

  return {
    start(ctx: ExtensionContext, tuiModule: TerminalModule): void {
      const next = ctx.sessionManager.getSessionId()
      if (next !== sessionId) {
        view = undefined
        orderedRows = []
        animating = false
      }
      sessionId = next
      unsubscribeEvents?.()
      unsubscribeEvents = pi.events.on(WORK_VIEW_EVENT, onWorkView)
      installList(ctx, tuiModule)
    },
    shutdown(): void {
      stopTicker()
      unsubscribeEvents?.()
      unsubscribeEvents = undefined
      requestListRender = undefined
    },
    requestRedraw(): boolean {
      if (requestListRender === undefined) return false
      requestListRender()
      return true
    },
  }
}
