import type { PiApi } from '../../core/pi-runtime.ts'
import { isHushProviderAlert } from './provider-errors.ts'
import { hushHidesTranscriptChrome } from './visibility.ts'

export const installHushCollapsedThinkingLayout = (
  api: Pick<PiApi, 'AssistantMessageComponent'>
): void => {
  const { AssistantMessageComponent } = api
  if (typeof AssistantMessageComponent !== 'function') {
    throw new Error('Hush requires Pi AssistantMessageComponent')
  }
  const cache = new WeakMap<
    object,
    {
      readonly hideChrome: boolean
      readonly content: readonly unknown[]
      readonly contentLength: number
      readonly stopReason: unknown
      readonly errorMessage: unknown
      readonly result: unknown
    }
  >()
  AssistantMessageComponent.presentationHooks = {
    ...AssistantMessageComponent.presentationHooks,
    transformMessage: (message, isStreaming) => {
      const hideChrome = hushHidesTranscriptChrome()
      if (!isStreaming) {
        const cached = cache.get(message)
        if (
          cached !== undefined &&
          cached.hideChrome === hideChrome &&
          cached.content === message.content &&
          cached.contentLength === message.content.length &&
          cached.stopReason === message.stopReason &&
          cached.errorMessage === message.errorMessage
        ) {
          return cached.result as typeof message
        }
      }
      const hideThinking = hideChrome && message.content.some(block => block.type === 'thinking')
      const hideDiagnostic =
        hideChrome &&
        (message.stopReason === 'aborted' ||
          message.stopReason === 'length' ||
          (message.stopReason === 'error' && !isHushProviderAlert(message.errorMessage)))
      const result =
        !hideThinking && !hideDiagnostic
          ? message
          : {
              ...message,
              content: hideThinking
                ? message.content.filter(block => block.type !== 'thinking')
                : message.content,
              stopReason: hideDiagnostic ? ('stop' as const) : message.stopReason,
            }
      if (!isStreaming) {
        cache.set(message, {
          hideChrome,
          content: message.content,
          contentLength: message.content.length,
          stopReason: message.stopReason,
          errorMessage: message.errorMessage,
          result,
        })
      }
      return result
    },
  }
}
