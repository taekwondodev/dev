import type { PiApi } from '../../core/pi-runtime.ts'
import type { TerminalModule } from '../../core/terminal-module.ts'
import { isObject } from '../shared.ts'
import { failedDevWorkAgents, hushAgentFailureNotice } from './dev-work-policy.ts'
import { hushHidesTranscriptChrome } from './visibility.ts'

interface CachedToolRow {
  readonly width: number
  readonly details: unknown
  readonly lines: string[]
}

const EMPTY: readonly string[] = Object.freeze([])
const ESC = String.fromCharCode(0x1b)
const LAVAGNA_OPEN_NOTICE = `${ESC}[2mLavagna review open…${ESC}[22m`

const lavagnaErrorText = (
  result: { readonly isError?: boolean; readonly details?: unknown } | undefined
): string | undefined => {
  if (result === undefined) return undefined
  const details = isObject(result.details) ? result.details : undefined
  if (typeof details?.error === 'string' && details.error.length > 0) return details.error
  if (result.isError === true) return 'unknown error'
  return undefined
}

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
    if (toolName === 'lavagna') {
      if (result === undefined) {
        return ['', ...new tui.Text(LAVAGNA_OPEN_NOTICE, 1, 0).render(width)]
      }
      const error = lavagnaErrorText(result as { isError?: boolean; details?: unknown })
      if (error !== undefined) {
        return [
          '',
          ...new tui.Text(
            `${ESC}[31mLavagna failed: ${error}. Use /hush to show details.${ESC}[39m`,
            1,
            0
          ).render(width),
        ]
      }
      return EMPTY
    }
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
