import type { PiApi } from '../../core/pi-runtime.ts'
import type { TerminalModule } from '../../core/terminal-module.ts'
import { failedDevWorkAgents, hushAgentFailureNotice } from './dev-work-policy.ts'
import { hushHidesTranscriptChrome } from './visibility.ts'

interface ToolRowPresentationState {
  readonly toolName: string
  readonly result?: { readonly details?: unknown }
}

interface ToolShellPatch {
  hidesShell: () => boolean
  tui: TerminalModule
}

interface CachedToolRow {
  readonly width: number
  readonly details: unknown
  readonly lines: string[]
}

const HUSH_TOOL_SHELL_PATCH = Symbol.for(
  'dev:hush:conversation-tool-shell-layout:agent-failures-red-spaced'
)
const EMPTY: readonly string[] = Object.freeze([])
const hidesShell = (): boolean => hushHidesTranscriptChrome()

export const installHushBuiltInToolShellLayout = (
  api: Pick<PiApi, 'ToolExecutionComponent'>,
  tui: TerminalModule
): void => {
  const registry = globalThis as typeof globalThis & Record<symbol, ToolShellPatch | undefined>
  const installed = registry[HUSH_TOOL_SHELL_PATCH]
  if (installed !== undefined) {
    installed.hidesShell = hidesShell
    installed.tui = tui
    return
  }

  const { ToolExecutionComponent } = api
  if (
    typeof ToolExecutionComponent !== 'function' ||
    typeof ToolExecutionComponent.prototype.render !== 'function'
  ) {
    throw new Error('Hush requires Pi ToolExecutionComponent.render')
  }
  const originalRender = ToolExecutionComponent.prototype.render
  const patch: ToolShellPatch = { hidesShell, tui }
  const cache = new WeakMap<object, CachedToolRow>()
  ToolExecutionComponent.prototype.render = function (width: number): readonly string[] {
    const state = this as unknown as ToolRowPresentationState
    if (!patch.hidesShell()) return originalRender.call(this, width)
    if (state.toolName !== 'work') return EMPTY
    const details = state.result?.details
    const cached = cache.get(this)
    if (cached !== undefined && cached.details === details && cached.width === width) {
      return cached.lines
    }
    const failures = failedDevWorkAgents(details)
    const lines =
      failures.length > 0
        ? ['', ...new patch.tui.Text(hushAgentFailureNotice(failures), 1, 0).render(width)]
        : [...EMPTY]
    cache.set(this, { width, details, lines })
    return lines
  }
  registry[HUSH_TOOL_SHELL_PATCH] = patch
}
