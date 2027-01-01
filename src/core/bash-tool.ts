import type { BashToolOptions, Theme } from '@earendil-works/pi-coding-agent'
import type { PiApi } from './pi-runtime.ts'
import type { TerminalModule } from './terminal-module.ts'

type BashDefinition = ReturnType<PiApi['createBashToolDefinition']>
type BashExecute = BashDefinition['execute']
type BashResult = Awaited<ReturnType<BashExecute>>
type BashStructuredContent = BashResult['structuredContent']
type BashRenderResult = NonNullable<BashDefinition['renderResult']>
type RenderableComponent = ReturnType<BashRenderResult>

export type BashSandboxHintKind = 'git-ro' | 'offline' | 'simulator' | 'toolchain'

export interface BashSandboxHint {
  readonly kind: BashSandboxHintKind
  readonly label: string
  readonly summary: string
  readonly suggestedCommand?: string
  readonly modelText: string
}

export interface DevBashToolOptions extends BashToolOptions {
  readonly classifyHint?: (output: string, command: string) => BashSandboxHint | undefined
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

const fitHintLine = (
  line: string,
  plainLine: string,
  width: number,
  terminalModule: DevBashToolOptions['terminalModule']
): string => {
  if (width <= 0) return ''
  const tui = terminalModule?.()
  if (tui !== undefined) {
    return tui.visibleWidth(line) <= width ? line : tui.truncateToWidth(line, width, '…')
  }
  if (plainLine.length <= width) return line
  return width === 1 ? '…' : `${plainLine.slice(0, width - 1)}…`
}

const buildSandboxHintLines = (
  hint: BashSandboxHint,
  theme: Theme,
  width: number,
  terminalModule: DevBashToolOptions['terminalModule']
): string[] => {
  const plainHeader = `  [teca: ${hint.label}]  ${hint.summary}`
  const styledHeader = `  ${theme.fg('warning', `[teca: ${hint.label}]`)}  ${theme.fg('dim', hint.summary)}`
  const lines = [fitHintLine(styledHeader, plainHeader, width, terminalModule)]
  if (hint.suggestedCommand !== undefined) {
    const plainCommand = `  ${hint.suggestedCommand}`
    const styledCommand = `  ${theme.fg('accent', hint.suggestedCommand)}`
    lines.push(fitHintLine(styledCommand, plainCommand, width, terminalModule))
  }
  return lines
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
  const { classifyHint, terminalModule } = options ?? {}
  const innerComponents = new WeakMap<object, RenderableComponent>()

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
        const combinedOutput = content
          .flatMap(item => (item.type === 'text' ? [item.text] : []))
          .join('\n')
        const isErrorResult =
          'isError' in result && (result as { readonly isError?: unknown }).isError === true
        if (isErrorResult || combinedOutput.includes('[sandbox hint]')) {
          sandboxHint = classifyHint(combinedOutput, params.command)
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
          const lastInner =
            context.lastComponent === undefined
              ? undefined
              : (innerComponents.get(context.lastComponent) ?? context.lastComponent)
          const innerContext =
            lastInner === context.lastComponent ? context : { ...context, lastComponent: lastInner }
          if (hint === undefined) {
            return baseRenderResult(result, renderOptions, theme, innerContext)
          }
          const strippedContent = result.content.map(item =>
            item.type === 'text' ? { ...item, text: stripSandboxHintText(item.text, hint) } : item
          )
          const strippedResult = { ...result, content: strippedContent }
          const inner = baseRenderResult(strippedResult, renderOptions, theme, innerContext)
          const wrapper: RenderableComponent = {
            render: (width: number) => [
              ...inner.render(width),
              '',
              ...buildSandboxHintLines(hint, theme, width, terminalModule),
            ],
            invalidate: () => {
              inner.invalidate()
            },
          }
          innerComponents.set(wrapper, inner)
          return wrapper
        }

  return {
    ...base,
    execute,
    ...(renderResult === undefined ? {} : { renderResult }),
  }
}
