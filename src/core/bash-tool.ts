import type { BashToolOptions } from '@earendil-works/pi-coding-agent'
import type { PiApi } from './pi-runtime.ts'

type BashDefinition = ReturnType<PiApi['createBashToolDefinition']>
type BashExecute = BashDefinition['execute']
type BashResult = Awaited<ReturnType<BashExecute>>
type BashStructuredContent = BashResult['structuredContent']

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
  options?: BashToolOptions
): BashDefinition => {
  const base = api.createBashToolDefinition(cwd, options)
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
      if (!contentChanged && !structured.changed) return result
      return {
        ...result,
        ...(contentChanged ? { content } : {}),
        ...(structured.changed ? { structuredContent: structured.value } : {}),
      }
    } catch (error) {
      throw collapseError(error)
    }
  }
  return {
    ...base,
    execute,
  }
}
