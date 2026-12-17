import type { AgentSession } from '@earendil-works/pi-coding-agent'
import { HANDOFF_MESSAGE } from '../model-text.ts'

type TranscriptMessage = AgentSession['messages'][number]
type SystemMessage = Extract<TranscriptMessage, { readonly role: 'system' }>
type CustomMessage = Extract<TranscriptMessage, { readonly role: 'custom' }>

const CHECKOUT_ONLY_SECTIONS = new Set(['cwd', 'project_context'])
const PROJECT_INSTRUCTIONS_OPEN = /^<project_instructions path="[^"\r\n]+">$/gm

const supportsMidConvoSystem = (model: { readonly compat?: unknown } | undefined): boolean =>
  model !== undefined &&
  typeof model.compat === 'object' &&
  model.compat !== null &&
  'supportsMidConvoSystemMessages' in model.compat &&
  model.compat.supportsMidConvoSystemMessages === true

const systemText = (content: SystemMessage['content']): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .flatMap(part =>
      typeof part === 'object' &&
      part !== null &&
      part.type === 'text' &&
      typeof part.text === 'string'
        ? [part.text]
        : []
    )
    .join('\n')
}

const normalizeProjectContext = (value: string): string =>
  value.replaceAll(PROJECT_INSTRUCTIONS_OPEN, '<project_instructions path="">')

const isHandoffMessage = (message: TranscriptMessage | undefined): message is CustomMessage =>
  message !== undefined && message.role === 'custom' && message.customType === HANDOFF_MESSAGE

const isRedundantSwitchDelta = (
  delta: SystemMessage,
  currentProjectContext: string | null | undefined
): boolean => {
  if (systemText(delta.content) !== '') return false
  if ((delta.toolsAdded?.length ?? 0) > 0 || (delta.toolsRemoved?.length ?? 0) > 0) return false
  const { sections } = delta
  if (sections === undefined) return false
  const keys = Object.keys(sections)
  if (keys.length === 0 || keys.some(key => !CHECKOUT_ONLY_SECTIONS.has(key))) return false
  if ('project_context' in sections) {
    const nextProjectContext = sections.project_context
    if (typeof currentProjectContext !== 'string' || typeof nextProjectContext !== 'string')
      return false
    if (
      normalizeProjectContext(currentProjectContext) !== normalizeProjectContext(nextProjectContext)
    )
      return false
  }
  return true
}

const findAdjacentHandoff = (
  messages: readonly TranscriptMessage[],
  index: number,
  lastMatchedHandoffIndex: number
): number => {
  if (isHandoffMessage(messages[index + 1]) && index + 1 !== lastMatchedHandoffIndex)
    return index + 1
  if (isHandoffMessage(messages[index - 1]) && index - 1 !== lastMatchedHandoffIndex)
    return index - 1
  return -1
}

export const preserveCacheAcrossWorkspaceSwitch = (
  model: { readonly compat?: unknown } | undefined,
  messages: readonly TranscriptMessage[]
): TranscriptMessage[] | undefined => {
  if (model === undefined || supportsMidConvoSystem(model) || messages.length < 4) return undefined
  const [head] = messages
  if (head?.role !== 'system') return undefined
  let seenAssistant = false
  let effectiveProjectContext = head.sections?.project_context
  let lastMatchedHandoffIndex = -1
  let kept: TranscriptMessage[] | undefined
  for (let index = 1; index < messages.length; index++) {
    const message = messages[index]
    if (message === undefined) continue
    if (message.role === 'assistant') {
      seenAssistant = true
      kept?.push(message)
      continue
    }
    const adjacentHandoffIndex = findAdjacentHandoff(messages, index, lastMatchedHandoffIndex)
    if (
      message.role === 'system' &&
      seenAssistant &&
      adjacentHandoffIndex !== -1 &&
      isRedundantSwitchDelta(message, effectiveProjectContext)
    ) {
      lastMatchedHandoffIndex = adjacentHandoffIndex
      kept ??= messages.slice(0, index)
      continue
    }
    if (
      message.role === 'system' &&
      message.sections !== undefined &&
      'project_context' in message.sections
    )
      effectiveProjectContext = message.sections.project_context
    kept?.push(message)
  }
  return kept
}
