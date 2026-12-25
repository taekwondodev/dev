import type { PiApi } from '../../core/pi-runtime.ts'
import type { TerminalModule } from '../../core/terminal-module.ts'
import { failedDevWorkResultAgents, hushAgentFailureNotice } from './dev-work-policy.ts'
import { hushHidesTranscriptChrome } from './visibility.ts'

interface CachedWorkMessage {
  readonly width: number
  readonly details: unknown
  readonly lines: string[]
}

const EMPTY: readonly string[] = Object.freeze([])

export const installHushDevWorkMessageLayout = (
  api: Pick<PiApi, 'CustomMessageComponent'>,
  tui: TerminalModule
): void => {
  const { CustomMessageComponent } = api
  if (typeof CustomMessageComponent !== 'function') {
    throw new Error('Hush requires Pi CustomMessageComponent')
  }
  const cache = new WeakMap<object, CachedWorkMessage>()
  CustomMessageComponent.renderOverride = ({ component, message, width }) => {
    if (
      !hushHidesTranscriptChrome() ||
      message.role !== 'custom' ||
      message.display !== true ||
      message.customType !== 'dev/work-result'
    )
      return undefined
    const { details } = message
    const cached = cache.get(component)
    if (cached !== undefined && cached.details === details && cached.width === width) {
      return cached.lines
    }
    const failures = failedDevWorkResultAgents(details)
    const lines =
      failures.length > 0
        ? ['', ...new tui.Text(hushAgentFailureNotice(failures), 1, 0).render(width)]
        : [...EMPTY]
    cache.set(component, { width, details, lines })
    return lines
  }
}
