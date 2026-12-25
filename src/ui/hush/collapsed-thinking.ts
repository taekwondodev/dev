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
  AssistantMessageComponent.presentationHooks = {
    ...AssistantMessageComponent.presentationHooks,
    transformMessage: message => {
      const hideChrome = hushHidesTranscriptChrome()
      const hideThinking = hideChrome && message.content.some(block => block.type === 'thinking')
      const hideDiagnostic =
        hideChrome &&
        (message.stopReason === 'aborted' ||
          message.stopReason === 'length' ||
          (message.stopReason === 'error' && !isHushProviderAlert(message.errorMessage)))
      if (!hideThinking && !hideDiagnostic) return message
      return {
        ...message,
        content: hideThinking
          ? message.content.filter(block => block.type !== 'thinking')
          : message.content,
        stopReason: hideDiagnostic ? ('stop' as const) : message.stopReason,
      }
    },
  }
}
