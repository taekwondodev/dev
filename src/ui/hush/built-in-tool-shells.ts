import { readBashSandboxHint, type BashSandboxHint } from '../../core/bash-tool.ts'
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
const ESC = String.fromCharCode(0x1b)

const formatHushSandboxHint = (hint: BashSandboxHint): string => {
  const pill = `${ESC}[33m[teca: ${hint.label}]${ESC}[39m`
  const summary = `${ESC}[2m${hint.summary}${ESC}[22m`
  const headerLine = `  ${pill}  ${summary}`
  if (hint.suggestedCommand === undefined) return headerLine
  return `${headerLine}\n  ${ESC}[36m${hint.suggestedCommand}${ESC}[39m`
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
    if (toolName === 'bash') {
      const details = result?.details
      const cached = cache.get(component)
      if (cached !== undefined && cached.details === details && cached.width === width) {
        return cached.lines
      }
      const hint = readBashSandboxHint(details)
      const lines =
        hint === undefined
          ? [...EMPTY]
          : ['', ...new tui.Text(formatHushSandboxHint(hint), 0, 0).render(width)]
      cache.set(component, { width, details, lines })
      return lines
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
