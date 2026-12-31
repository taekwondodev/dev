import type { AgentSession } from '@earendil-works/pi-coding-agent'
import { HANDOFF_MESSAGE } from '../model-text.ts'

type TranscriptMessage = AgentSession['messages'][number]
type SystemMessage = Extract<TranscriptMessage, { readonly role: 'system' }>
type CustomMessage = Extract<TranscriptMessage, { readonly role: 'custom' }>

const CHECKOUT_ONLY_SECTIONS = new Set(['cwd', 'project_context', 'codemode'])
const PROJECT_INSTRUCTIONS_OPEN = /^<project_instructions path="[^"\r\n]+">$/gm
const CODEMODE_NAMESPACES_HEADER =
  '\nNamespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:\n'
const CODEMODE_PENDING_SUFFIX =
  ' (connecting: its tools are not listed yet; a call to one by name waits for it)'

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

const parseNamespaceLine = (
  line: string
):
  | { readonly name: string; readonly connecting: boolean; readonly summary: string }
  | undefined => {
  if (!line.startsWith('- ')) return undefined
  const rest = line.slice(2)
  const pendingIndex = rest.indexOf(CODEMODE_PENDING_SUFFIX)
  if (pendingIndex !== -1) {
    const name = rest.slice(0, pendingIndex)
    const after = rest.slice(pendingIndex + CODEMODE_PENDING_SUFFIX.length)
    if (name.length === 0 || name.includes(': ')) return undefined
    if (after !== '' && !after.startsWith(': ')) return undefined
    return { name, connecting: true, summary: after.startsWith(': ') ? after.slice(2) : '' }
  }
  const colonIndex = rest.indexOf(': ')
  const name = colonIndex === -1 ? rest : rest.slice(0, colonIndex)
  if (name.length === 0) return undefined
  return { name, connecting: false, summary: colonIndex === -1 ? '' : rest.slice(colonIndex + 2) }
}

const isTruncatedPrefix = (full: string, shortened: string): boolean =>
  shortened.endsWith('…') && shortened.length > 1 && full.startsWith(shortened.slice(0, -1))

const isTransientPendingCodemode = (current: string, next: string): boolean => {
  const currentHeader = current.indexOf(CODEMODE_NAMESPACES_HEADER)
  const nextHeader = next.indexOf(CODEMODE_NAMESPACES_HEADER)
  if (currentHeader === -1 || currentHeader !== nextHeader) return false
  if (current.slice(0, currentHeader) !== next.slice(0, nextHeader)) return false
  const currentTail = current.slice(currentHeader + CODEMODE_NAMESPACES_HEADER.length).split('\n')
  const nextTail = next.slice(nextHeader + CODEMODE_NAMESPACES_HEADER.length).split('\n')
  if (currentTail.length !== nextTail.length) return false
  let sawConnecting = false
  for (let index = 0; index < currentTail.length; index++) {
    const currentLine = currentTail[index]
    const nextLine = nextTail[index]
    if (currentLine === nextLine) continue
    if (currentLine === undefined || nextLine === undefined) return false
    const currentNs = parseNamespaceLine(currentLine)
    const nextNs = parseNamespaceLine(nextLine)
    if (currentNs === undefined || nextNs === undefined || currentNs.name !== nextNs.name)
      return false
    if (nextNs.connecting) {
      sawConnecting = true
      continue
    }
    if (!currentNs.connecting && isTruncatedPrefix(currentNs.summary, nextNs.summary)) continue
    return false
  }
  return sawConnecting
}

const hasPlainSectionDelta = (
  delta: SystemMessage
): delta is SystemMessage & { readonly sections: NonNullable<SystemMessage['sections']> } =>
  systemText(delta.content) === '' &&
  (delta.toolsAdded?.length ?? 0) === 0 &&
  (delta.toolsRemoved?.length ?? 0) === 0 &&
  delta.sections !== undefined

const isHandoffMessage = (message: TranscriptMessage | undefined): message is CustomMessage =>
  message !== undefined && message.role === 'custom' && message.customType === HANDOFF_MESSAGE

const classifySwitchDelta = (
  delta: SystemMessage,
  currentProjectContext: string | null | undefined,
  currentCodemode: string | null | undefined
): 'keep' | 'strip' | 'strip-pending-codemode' => {
  if (!hasPlainSectionDelta(delta)) return 'keep'
  const { sections } = delta
  const keys = Object.keys(sections)
  if (keys.length === 0 || keys.some(key => !CHECKOUT_ONLY_SECTIONS.has(key))) return 'keep'
  if ('project_context' in sections) {
    const nextProjectContext = sections.project_context
    if (typeof currentProjectContext !== 'string' || typeof nextProjectContext !== 'string')
      return 'keep'
    if (
      normalizeProjectContext(currentProjectContext) !== normalizeProjectContext(nextProjectContext)
    )
      return 'keep'
  }
  if ('codemode' in sections) {
    const nextCodemode = sections.codemode
    if (typeof currentCodemode !== 'string' || typeof nextCodemode !== 'string') return 'keep'
    if (nextCodemode === currentCodemode) return 'strip'
    if (isTransientPendingCodemode(currentCodemode, nextCodemode)) return 'strip-pending-codemode'
    return 'keep'
  }
  return 'strip'
}

const classifyPendingCodemodeFollowUp = (
  delta: SystemMessage,
  currentCodemode: string | null | undefined
): 'keep' | 'strip-still-pending' | 'strip-reconnected' => {
  if (!hasPlainSectionDelta(delta)) return 'keep'
  const keys = Object.keys(delta.sections)
  if (keys.length !== 1 || keys[0] !== 'codemode') return 'keep'
  const nextCodemode = delta.sections.codemode
  if (typeof currentCodemode !== 'string' || typeof nextCodemode !== 'string') return 'keep'
  if (nextCodemode === currentCodemode) return 'strip-reconnected'
  if (isTransientPendingCodemode(currentCodemode, nextCodemode)) return 'strip-still-pending'
  return 'keep'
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
  let effectiveCodemode = head.sections?.codemode
  let suppressedPendingCodemode = false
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
    if (message.role === 'system' && seenAssistant) {
      const adjacentHandoffIndex = findAdjacentHandoff(messages, index, lastMatchedHandoffIndex)
      if (adjacentHandoffIndex !== -1) {
        const decision = classifySwitchDelta(message, effectiveProjectContext, effectiveCodemode)
        if (decision !== 'keep') {
          lastMatchedHandoffIndex = adjacentHandoffIndex
          if (decision === 'strip-pending-codemode') suppressedPendingCodemode = true
          kept ??= messages.slice(0, index)
          continue
        }
      } else if (suppressedPendingCodemode) {
        const followUp = classifyPendingCodemodeFollowUp(message, effectiveCodemode)
        if (followUp !== 'keep') {
          if (followUp === 'strip-reconnected') suppressedPendingCodemode = false
          kept ??= messages.slice(0, index)
          continue
        }
      }
    }
    if (message.role === 'system' && message.sections !== undefined) {
      if ('project_context' in message.sections)
        effectiveProjectContext = message.sections.project_context
      if ('codemode' in message.sections) {
        effectiveCodemode = message.sections.codemode
        suppressedPendingCodemode = false
      }
    }
    kept?.push(message)
  }
  return kept
}
