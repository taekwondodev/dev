import { AsyncLocalStorage } from 'node:async_hooks'
import type {
  BashOperations,
  BashToolOptions,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent'
import type { PiApi } from './pi-runtime.ts'
import type { TerminalModule } from './terminal-module.ts'

const shellToolCallIdScope = new AsyncLocalStorage<string>()

export const runWithShellToolCallId = <T>(toolCallId: string, fn: () => T): T =>
  shellToolCallIdScope.run(toolCallId, fn)

export const currentShellToolCallId = (): string | undefined => shellToolCallIdScope.getStore()

interface ApprovalDecision {
  readonly approved: boolean
  readonly reason?: string
}

const makeApprovalQueue = () => {
  let tail: Promise<void> = Promise.resolve()
  return (
    run: () => Promise<ApprovalDecision>,
    signal?: AbortSignal
  ): Promise<ApprovalDecision> => {
    if (signal?.aborted) {
      return Promise.resolve({ approved: false, reason: 'Host bash approval was cancelled.' })
    }
    return new Promise<ApprovalDecision>(resolve => {
      let settled = false
      let started = false
      const settle = (decision: ApprovalDecision) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        resolve(decision)
      }
      const onAbort = () => {
        if (!started) settle({ approved: false, reason: 'Host bash approval was cancelled.' })
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      tail = tail.then(async () => {
        if (settled) return undefined
        if (signal?.aborted) {
          settle({ approved: false, reason: 'Host bash approval was cancelled.' })
          return undefined
        }
        started = true
        try {
          settle(await run())
        } catch (cause) {
          settle({
            approved: false,
            reason: cause instanceof Error ? cause.message : String(cause),
          })
        }
        return undefined
      })
    })
  }
}

type BashDefinition = ReturnType<PiApi['createBashToolDefinition']>
type BashExecute = BashDefinition['execute']
type BashResult = Awaited<ReturnType<BashExecute>>
type BashStructuredContent = BashResult['structuredContent']
type BashRenderCall = NonNullable<BashDefinition['renderCall']>
type BashRenderResult = NonNullable<BashDefinition['renderResult']>

export type BashSandboxHintKind = 'git-ro' | 'offline' | 'simulator' | 'toolchain'

export const TECA_HINT_ENTRY = 'dev/teca-hint'
export const USER_BASH_DONE_EVENT = 'dev/user-bash-done'

const HOST_PARAMETER_DESCRIPTION =
  'Run on host with user approval (only for git push/config/hooks/signing/rebase -i, gh, or host-network commands; never for local git or fetch/pull on configured remotes).'

export interface BashSandboxHint {
  readonly kind: BashSandboxHintKind
  readonly label: string
  readonly summary: string
  readonly suggestedCommand?: string
  readonly modelText: string
}

export interface DevBashHostOptions {
  readonly operations: BashOperations
  readonly approve: (
    command: string,
    cwd: string,
    ctx: ExtensionContext | undefined,
    signal?: AbortSignal
  ) => Promise<{ readonly approved: boolean; readonly reason?: string }>
  readonly onDone?: () => void
}

export interface DevBashToolOptions extends BashToolOptions {
  readonly classifyHint?: (output: string, command: string) => BashSandboxHint | undefined
  readonly onHint?: (hint: BashSandboxHint) => void
  readonly terminalModule?: () =>
    | Pick<TerminalModule, 'truncateToWidth' | 'visibleWidth'>
    | undefined
  readonly host?: DevBashHostOptions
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

const extendHostParameters = (
  parameters: BashDefinition['parameters']
): BashDefinition['parameters'] => {
  const schema = parameters as unknown as Record<string, unknown>
  if (!isRecord(schema) || !isRecord(schema.properties)) return parameters
  return {
    type: schema.type ?? 'object',
    properties: {
      ...schema.properties,
      host: {
        type: 'boolean',
        description: HOST_PARAMETER_DESCRIPTION,
      },
    },
    ...(schema.required === undefined ? {} : { required: schema.required }),
  } as unknown as BashDefinition['parameters']
}

const formatToolResult = (result: BashResult, sandboxHint?: BashSandboxHint): BashResult => {
  let contentChanged = false
  const content = result.content.map(item => {
    if (item.type !== 'text') return item
    const text = collapseCarriageReturns(item.text)
    contentChanged ||= text !== item.text
    return text === item.text ? item : { ...item, text }
  })
  const structured = collapseStructuredOutput(result.structuredContent)
  if (!contentChanged && !structured.changed && sandboxHint === undefined) return result
  const baseDetails = isRecord(result.details) ? result.details : {}
  return {
    ...result,
    ...(contentChanged ? { content } : {}),
    ...(structured.changed ? { structuredContent: structured.value } : {}),
    ...(sandboxHint === undefined
      ? {}
      : { details: { ...baseDetails, sandboxHint } as BashResult['details'] }),
  }
}

export const createDevBashToolDefinition = (
  api: Pick<PiApi, 'createBashToolDefinition'>,
  cwd: string,
  options?: DevBashToolOptions
): BashDefinition => {
  const base = api.createBashToolDefinition(cwd, options)
  const { classifyHint, onHint, host, terminalModule, ...bashOptions } = options ?? {}
  const enqueueApproval = makeApprovalQueue()
  let hostBase: BashDefinition | undefined

  const parameters = host === undefined ? base.parameters : extendHostParameters(base.parameters)

  const execute: BashExecute = async (toolCallId, params, signal, onUpdate, ctx) => {
    const wantsHost = host !== undefined && (params as { readonly host?: unknown }).host === true
    if (wantsHost) {
      const execCwd = ctx?.cwd || cwd
      const decision = await enqueueApproval(
        () => host.approve(params.command, execCwd, ctx, signal),
        signal
      )
      if (!decision.approved) {
        throw new Error(`Host command did not run: ${decision.reason ?? 'user declined approval.'}`)
      }
      const resolvedHostBase =
        hostBase ??
        api.createBashToolDefinition(cwd, {
          ...bashOptions,
          operations: host.operations,
        })
      hostBase = resolvedHostBase
      try {
        const result = await runWithShellToolCallId(toolCallId, () =>
          resolvedHostBase.execute(
            toolCallId,
            { command: params.command, timeout: params.timeout },
            signal,
            onUpdate,
            ctx
          )
        )
        const formatted = formatToolResult(result)
        const baseDetails = isRecord(formatted.details) ? formatted.details : {}
        return {
          ...formatted,
          details: { ...baseDetails, host: true } as BashResult['details'],
        }
      } catch (error) {
        throw collapseError(error)
      } finally {
        host.onDone?.()
      }
    }

    try {
      const result = await runWithShellToolCallId(toolCallId, () =>
        base.execute(toolCallId, params, signal, onUpdate, ctx)
      )
      const isErrorResult =
        'isError' in result && (result as { readonly isError?: unknown }).isError === true
      let sandboxHint: BashSandboxHint | undefined
      if (classifyHint !== undefined && isErrorResult && typeof params.command === 'string') {
        const combinedOutput = result.content
          .flatMap(item => (item.type === 'text' ? [collapseCarriageReturns(item.text)] : []))
          .join('\n')
        sandboxHint = classifyHint(combinedOutput, params.command)
        if (sandboxHint !== undefined) onHint?.(sandboxHint)
      }
      return formatToolResult(result, sandboxHint)
    } catch (error) {
      throw collapseError(error)
    }
  }

  const baseRenderCall = base.renderCall
  const renderCall: BashRenderCall | undefined =
    baseRenderCall === undefined
      ? undefined
      : (args, theme, context) => {
          const component = baseRenderCall(args, theme, context)
          if ((args as { readonly host?: unknown } | undefined)?.host !== true) {
            return component
          }
          const badge = theme.fg('warning', '[host]')
          if (
            'setText' in component &&
            typeof (component as { setText?: unknown }).setText === 'function'
          ) {
            const rawCommand = (args as { readonly command?: unknown } | undefined)?.command
            const rawTimeout = (args as { readonly timeout?: unknown } | undefined)?.timeout
            let commandDisplay: string
            if (typeof rawCommand === 'string' && rawCommand.length > 0) {
              commandDisplay = rawCommand
            } else if (rawCommand === undefined || rawCommand === '') {
              commandDisplay = theme.fg('toolOutput', '...')
            } else {
              commandDisplay = theme.fg('error', '[invalid arg]')
            }
            const timeoutSuffix =
              typeof rawTimeout === 'number' && rawTimeout
                ? theme.fg('muted', ` (timeout ${rawTimeout}s)`)
                : ''
            ;(component as { setText(value: string): void }).setText(
              `${badge} ${theme.fg('toolTitle', theme.bold(`$ ${commandDisplay}`))}${timeoutSuffix}`
            )
            return component
          }
          return {
            render: width => {
              const lines = component.render(width)
              if (lines.length === 0) return [badge]
              const first = `${badge} ${lines[0]}`
              const term = terminalModule?.()
              const fitted =
                term === undefined ? first : term.truncateToWidth(first, Math.max(1, width))
              return [fitted, ...lines.slice(1)]
            },
            invalidate: () => component.invalidate(),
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
    parameters,
    execute,
    ...(renderCall === undefined ? {} : { renderCall }),
    ...(renderResult === undefined ? {} : { renderResult }),
  }
}
