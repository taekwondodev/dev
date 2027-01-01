import type { BashToolOptions } from '@earendil-works/pi-coding-agent'
import type { PiApi } from './pi-runtime.ts'
import type { TerminalModule } from './terminal-module.ts'

type BashDefinition = ReturnType<PiApi['createBashToolDefinition']>
type BashExecute = BashDefinition['execute']
type BashResult = Awaited<ReturnType<BashExecute>>
type BashStructuredContent = BashResult['structuredContent']
type BashRenderResult = NonNullable<BashDefinition['renderResult']>

export type BashSandboxHintKind = 'git-ro' | 'offline' | 'simulator' | 'toolchain'

export const TECA_HINT_ENTRY = 'dev/teca-hint'
export const USER_BASH_DONE_EVENT = 'dev/user-bash-done'

export interface BashSandboxHint {
  readonly kind: BashSandboxHintKind
  readonly label: string
  readonly summary: string
  readonly suggestedCommand?: string
  readonly modelText: string
}

export interface DevBashToolOptions extends BashToolOptions {
  readonly classifyHint?: (output: string, command: string) => BashSandboxHint | undefined
  readonly onHint?: (hint: BashSandboxHint) => void
  readonly terminalModule?: () =>
    | Pick<TerminalModule, 'truncateToWidth' | 'visibleWidth'>
    | undefined
}

const VALID_HINT_KINDS = new Set<string>(['git-ro', 'offline', 'simulator', 'toolchain'])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const isBashSandboxHint = (value: unknown): value is BashSandboxHint => {
  if (!isRecord(value)) return false
  return (
    typeof value.kind === 'string' &&
    VALID_HINT_KINDS.has(value.kind) &&
    typeof value.label === 'string' &&
    value.label !== '' &&
    typeof value.summary === 'string' &&
    value.summary !== '' &&
    typeof value.modelText === 'string' &&
    value.modelText !== '' &&
    (value.suggestedCommand === undefined || typeof value.suggestedCommand === 'string')
  )
}

export const readBashSandboxHint = (details: unknown): BashSandboxHint | undefined => {
  if (!isRecord(details) || !('sandboxHint' in details)) return undefined
  const hint = details.sandboxHint
  return isBashSandboxHint(hint) ? hint : undefined
}

const stripSandboxHintText = (text: string, hint: BashSandboxHint): string => {
  const withoutHint = text.includes(hint.modelText)
    ? text.replace(hint.modelText, '')
    : text.replace(/^\[sandbox hint\] [^\n]*$/gm, '')
  return withoutHint.replace(/\n{3,}/g, '\n\n').trimEnd()
}

export const collapseCarriageReturns = (text: string): string => {
  if (!text.includes('\r')) return text
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => {
      if (!line.includes('\r')) return line
      const parts = line.split('\r')
      for (let index = parts.length - 1; index >= 0; index -= 1) {
        const part = parts[index]
        if (part !== undefined && part !== '') return part
      }
      return ''
    })
    .join('\n')
}

const collapseStructuredOutput = (
  structuredContent: BashStructuredContent
): { readonly changed: boolean; readonly value: BashStructuredContent } => {
  if (
    typeof structuredContent !== 'object' ||
    structuredContent === null ||
    Array.isArray(structuredContent) ||
    !('output' in structuredContent)
  )
    return { changed: false, value: structuredContent }
  const { output } = structuredContent
  if (typeof output !== 'string') return { changed: false, value: structuredContent }
  const collapsed = collapseCarriageReturns(output)
  if (collapsed === output) return { changed: false, value: structuredContent }
  return { changed: true, value: { ...structuredContent, output: collapsed } }
}

const collapseError = (error: unknown): unknown => {
  if (!(error instanceof Error)) return error
  const message = collapseCarriageReturns(error.message)
  return message === error.message ? error : new Error(message)
}

export const createDevBashToolDefinition = (
  api: Pick<PiApi, 'createBashToolDefinition'>,
  cwd: string,
  options?: DevBashToolOptions
): BashDefinition => {
  const base = api.createBashToolDefinition(cwd, options)
  const { classifyHint, onHint } = options ?? {}

  const execute: BashExecute = async (toolCallId, params, signal, onUpdate, ctx) => {
    try {
      const result = await base.execute(toolCallId, params, signal, onUpdate, ctx)
      let contentChanged = false
      const content = result.content.map(item => {
        if (item.type !== 'text') return item
        const text = collapseCarriageReturns(item.text)
        contentChanged ||= text !== item.text
        return text === item.text ? item : { ...item, text }
      })
      const structured = collapseStructuredOutput(result.structuredContent)
      let sandboxHint: BashSandboxHint | undefined
      if (classifyHint !== undefined && typeof params.command === 'string') {
        const isErrorResult =
          'isError' in result && (result as { readonly isError?: unknown }).isError === true
        if (isErrorResult) {
          const combinedOutput = content
            .flatMap(item => (item.type === 'text' ? [item.text] : []))
            .join('\n')
          sandboxHint = classifyHint(combinedOutput, params.command)
          if (sandboxHint !== undefined) onHint?.(sandboxHint)
        }
      }
      if (!contentChanged && !structured.changed && sandboxHint === undefined) return result
      const baseDetails =
        typeof result.details === 'object' &&
        result.details !== null &&
        !Array.isArray(result.details)
          ? result.details
          : {}
      return {
        ...result,
        ...(contentChanged ? { content } : {}),
        ...(structured.changed ? { structuredContent: structured.value } : {}),
        ...(sandboxHint === undefined ? {} : { details: { ...baseDetails, sandboxHint } }),
      }
    } catch (error) {
      throw collapseError(error)
    }
  }

  const baseRenderResult = base.renderResult
  const renderResult: BashRenderResult | undefined =
    baseRenderResult === undefined
      ? undefined
      : (result, renderOptions, theme, context) => {
          const hint = readBashSandboxHint(result.details)
          if (hint === undefined) {
            return baseRenderResult(result, renderOptions, theme, context)
          }
          const strippedContent = result.content.map(item =>
            item.type === 'text' ? { ...item, text: stripSandboxHintText(item.text, hint) } : item
          )
          return baseRenderResult(
            { ...result, content: strippedContent },
            renderOptions,
            theme,
            context
          )
        }

  return {
    ...base,
    execute,
    ...(renderResult === undefined ? {} : { renderResult }),
  }
}
