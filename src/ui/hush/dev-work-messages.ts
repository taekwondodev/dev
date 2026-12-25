import type { CustomMessageComponent as PiCustomMessageComponent } from '@earendil-works/pi-coding-agent'
import type { PiApi } from '../../core/pi-runtime.ts'
import type { TerminalModule } from '../../core/terminal-module.ts'
import { failedDevWorkResultAgents, hushAgentFailureNotice } from './dev-work-policy.ts'
import { hushHidesTranscriptChrome } from './visibility.ts'

interface MessageState {
  readonly message?: ConstructorParameters<typeof PiCustomMessageComponent>[0]
}

interface MessagePatch {
  hidesMessage: (message: MessageState['message']) => boolean
  tui: TerminalModule
}

interface CachedWorkMessage {
  readonly width: number
  readonly details: unknown
  readonly lines: string[]
}

const HUSH_WORK_MESSAGES_PATCH = Symbol.for('dev:hush:dev-work-messages:agent-failures-red-spaced')
const EMPTY: readonly string[] = Object.freeze([])
const hidesMessage: MessagePatch['hidesMessage'] = message =>
  hushHidesTranscriptChrome() &&
  message?.role === 'custom' &&
  message.display === true &&
  message.customType === 'dev/work-result'

export const installHushDevWorkMessageLayout = (
  api: Pick<PiApi, 'CustomMessageComponent'>,
  tui: TerminalModule
): void => {
  const registry = globalThis as typeof globalThis & Record<symbol, MessagePatch | undefined>
  const installed = registry[HUSH_WORK_MESSAGES_PATCH]
  if (installed !== undefined) {
    installed.hidesMessage = hidesMessage
    installed.tui = tui
    return
  }
  const { CustomMessageComponent } = api
  if (
    typeof CustomMessageComponent !== 'function' ||
    typeof CustomMessageComponent.prototype.render !== 'function'
  ) {
    throw new Error('Hush requires Pi CustomMessageComponent.render')
  }
  const originalRender = CustomMessageComponent.prototype.render
  const patch: MessagePatch = { hidesMessage, tui }
  const cache = new WeakMap<object, CachedWorkMessage>()
  CustomMessageComponent.prototype.render = function (width: number): readonly string[] {
    const state = this as unknown as MessageState
    if (!patch.hidesMessage(state.message)) return originalRender.call(this, width)
    const details = state.message?.details
    const cached = cache.get(this)
    if (cached !== undefined && cached.details === details && cached.width === width) {
      return cached.lines
    }
    const failures = failedDevWorkResultAgents(details)
    const lines =
      failures.length > 0
        ? ['', ...new patch.tui.Text(hushAgentFailureNotice(failures), 1, 0).render(width)]
        : [...EMPTY]
    cache.set(this, { width, details, lines })
    return lines
  }
  registry[HUSH_WORK_MESSAGES_PATCH] = patch
}
