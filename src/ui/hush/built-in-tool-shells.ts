import type { PiApi } from '../../core/pi-runtime.ts'
import type { TerminalModule } from '../../core/terminal-module.ts'
import { failedDevWorkAgents, hushAgentFailureNotice } from './dev-work-policy.ts'
import { hushHidesTranscriptChrome } from './visibility.ts'

interface CachedToolRow {
  readonly width: number
  readonly details: unknown
  readonly lines: string[]
}

const EMPTY: readonly string[] = Object.freeze([])

export const installHushBuiltInToolShellLayout = (
  api: Pick<PiApi, 'ToolExecutionComponent'>,
  tui: TerminalModule
): void => {
  const { ToolExecutionComponent } = api
  if (typeof ToolExecutionComponent !== 'function') {
    throw new Error('Hush requires Pi ToolExecutionComponent')
  }
  const cache = new WeakMap<object, CachedToolRow>()
  ToolExecutionComponent.renderOverride = ({ component, toolName, result, width }) => {
    if (!hushHidesTranscriptChrome()) return undefined
    if (toolName !== 'work') return EMPTY
    const details = result?.details
    const cached = cache.get(component)
    if (cached !== undefined && cached.details === details && cached.width === width) {
      return cached.lines
    }
    const failures = failedDevWorkAgents(details)
    const lines =
      failures.length > 0
        ? ['', ...new tui.Text(hushAgentFailureNotice(failures), 1, 0).render(width)]
        : [...EMPTY]
    cache.set(component, { width, details, lines })
    return lines
  }
}
