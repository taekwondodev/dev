import type { AssistantMessageComponent as PiAssistantMessageComponent } from '@earendil-works/pi-coding-agent'
import type { PiApi } from '../../core/pi-runtime.ts'
import { isHushProviderAlert } from './provider-errors.ts'
import { hushHidesTranscriptChrome } from './visibility.ts'

type AssistantMessage = Parameters<PiAssistantMessageComponent['updateContent']>[0]

interface AssistantMessagePresentationState {
  lastMessage?: AssistantMessage
}

interface HushCollapsedThinkingPatch {
  hidesThinking: () => boolean
}

const HUSH_ASSISTANT_LAYOUT_PATCH = Symbol.for('dev:hush:assistant-layout:provider-alerts-only')
const hidesThinking = (): boolean => hushHidesTranscriptChrome()

export const installHushCollapsedThinkingLayout = (
  api: Pick<PiApi, 'AssistantMessageComponent'>
): void => {
  const registry = globalThis as typeof globalThis &
    Record<symbol, HushCollapsedThinkingPatch | undefined>
  const installed = registry[HUSH_ASSISTANT_LAYOUT_PATCH]
  if (installed !== undefined) {
    installed.hidesThinking = hidesThinking
    return
  }

  const patch: HushCollapsedThinkingPatch = { hidesThinking }
  const { AssistantMessageComponent } = api
  if (typeof AssistantMessageComponent !== 'function') {
    throw new Error('Hush requires Pi AssistantMessageComponent')
  }
  const originalUpdateContent = AssistantMessageComponent.prototype.updateContent
  if (typeof originalUpdateContent !== 'function') {
    throw new Error('Hush requires Pi AssistantMessageComponent.updateContent')
  }

  AssistantMessageComponent.prototype.updateContent = function (message, isStreaming): void {
    const hideChrome = patch.hidesThinking()
    const hideThinking = hideChrome && message.content.some(block => block.type === 'thinking')
    const hideDiagnostic =
      hideChrome &&
      (message.stopReason === 'aborted' ||
        message.stopReason === 'length' ||
        (message.stopReason === 'error' && !isHushProviderAlert(message.errorMessage)))
    const presentationMessage =
      hideThinking || hideDiagnostic
        ? {
            ...message,
            content: hideThinking
              ? message.content.filter(block => block.type !== 'thinking')
              : message.content,
            stopReason: hideDiagnostic ? ('stop' as const) : message.stopReason,
          }
        : message

    originalUpdateContent.call(this, presentationMessage, isStreaming)
    if (presentationMessage !== message)
      (this as unknown as AssistantMessagePresentationState).lastMessage = message
  }

  registry[HUSH_ASSISTANT_LAYOUT_PATCH] = patch
}
