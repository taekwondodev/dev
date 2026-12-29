import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import type * as PiTui from '@earendil-works/pi-tui'
import * as Effect from 'effect/Effect'
import type * as JsonSchema from 'effect/JsonSchema'
import * as Schema from 'effect/Schema'
import { READ_URL_TOOL } from '../core/integrated-tools.ts'
import { errorText } from '../core/error-text.ts'
import { loadPiPickerModules, type PiPickerModules } from '../core/pi-internals.ts'
import { menuHeader, menuHints, menuList } from '../core/menu.ts'
import { makeAuthenticatedHostStore, type AuthenticatedHostStore } from './authenticated-hosts.ts'
import { normalizedHost } from './network.ts'
import {
  DocumentLink,
  RetrievalMethod,
  showsLink,
  type DocumentSlice,
  type PageLink,
} from './documents.ts'
import type {
  AuthenticatedDecision,
  AuthorizeAuthenticatedRead,
  ReadOutcome,
  WebReader,
} from './reader.ts'

const RenderModeSchema = Schema.Literals(['auto', 'browser', 'authenticated'])

const InputSchema = Schema.Struct({
  url: Schema.optionalKey(Schema.String),
  continuation: Schema.optionalKey(Schema.String),
  maxChars: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  render: Schema.optionalKey(RenderModeSchema),
})
type ReadUrlInput = typeof InputSchema.Type

const inputDescriptions: { readonly [Field in keyof ReadUrlInput]-?: string } = {
  url: 'Absolute http(s) URL. Omit with continuation.',
  continuation: 'Token from a prior result. Read more of the same saved text without refetching.',
  maxChars: 'Chars per part (default 16000; 1000–120000).',
  render:
    'auto (default): try HTTP first and escalate to a clean unauthenticated Chrome if needed. browser: open directly in a clean unauthenticated Chrome for JS apps. authenticated: open in your signed-in Chrome profile (main conversation only; asks approval for unapproved hosts; use only for login walls such as X).',
}

const describe = (
  schema: JsonSchema.JsonSchema,
  descriptions: Readonly<Record<string, string>>
): JsonSchema.JsonSchema => {
  const properties = Schema.decodeUnknownSync(
    Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))
  )(schema.properties)
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(properties).map(([field, property]) => [
        field,
        Object.hasOwn(descriptions, field)
          ? { description: descriptions[field], ...property }
          : property,
      ])
    ),
  }
}

export const readUrlParameters = describe(
  Schema.toJsonSchemaDocument(InputSchema, { onExcessProperty: 'error' }).schema,
  inputDescriptions
)

export const ReadUrlResultSchema = Schema.Struct({
  outcome: Schema.Literals(['document', 'partial', 'failed']),
  requestedUrl: Schema.optionalKey(Schema.String),
  finalUrl: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  method: Schema.optionalKey(RetrievalMethod),
  status: Schema.optionalKey(Schema.Int),
  text: Schema.String,
  offset: Schema.Int,
  end: Schema.Int,
  totalChars: Schema.Int,
  complete: Schema.Boolean,
  continuation: Schema.optionalKey(Schema.String),
  links: Schema.Array(DocumentLink),
  limitations: Schema.Array(Schema.String),
  error: Schema.optionalKey(Schema.String),
})
export type ReadUrlResult = typeof ReadUrlResultSchema.Type

const ReadUrlOutputSchema = Schema.Struct({
  ...ReadUrlResultSchema.fields,
  status: Schema.optionalKey(Schema.Finite),
  offset: Schema.Finite,
  end: Schema.Finite,
  totalChars: Schema.Finite,
})

const resultDescriptions: Partial<Record<keyof ReadUrlResult, string>> = {
  outcome:
    'document: complete; partial: more text via continuation or size limit; failed: no text read.',
  method: 'markdown or text from site, local html extraction, or browser (Chrome).',
  offset: 'Start char offset in saved text.',
  end: 'Exclusive end offset.',
  totalChars: 'Total chars in saved text.',
  complete: 'True for the last part if nothing was cut.',
  continuation: 'Token for the next part.',
  limitations: 'Size limits, HTTP errors, blocked requests or Chrome notes.',
}

export const readUrlOutputSchema = describe(
  Schema.toJsonSchemaDocument(ReadUrlOutputSchema, { onExcessProperty: 'error' }).schema,
  resultDescriptions
)

const RETURNED_LINKS = 50
const LINKS_IN_TEXT = 20

export const toResult = (outcome: ReadOutcome): ReadUrlResult => {
  if (outcome.kind === 'failed')
    return {
      outcome: 'failed',
      text: '',
      offset: 0,
      end: 0,
      totalChars: 0,
      complete: false,
      links: [],
      limitations: outcome.limitations,
      error: outcome.error,
    }
  const { slice } = outcome
  const { document } = slice
  const complete = slice.complete && !document.bodyTruncated
  return {
    outcome: complete ? 'document' : 'partial',
    requestedUrl: document.requestedUrl,
    finalUrl: document.finalUrl,
    ...(document.title === undefined ? {} : { title: document.title }),
    method: document.method,
    ...(document.status === undefined ? {} : { status: document.status }),
    text: slice.text,
    offset: slice.offset,
    end: slice.end,
    totalChars: document.text.length,
    complete,
    ...(slice.continuation === undefined ? {} : { continuation: slice.continuation }),
    links: document.links.slice(0, RETURNED_LINKS).map(({ text, url }) => ({ text, url })),
    limitations: document.limitations,
  }
}

const rangeNote = (result: ReadUrlResult): string => {
  if (result.continuation !== undefined) return `; pass continuation: "${result.continuation}"`
  return result.complete ? ' (complete)' : ' (size limit; no more text)'
}

const opensWith = ({ text, complete }: DocumentSlice, title: string): boolean => {
  const newline = text.indexOf('\n')
  if (newline === -1 && !complete) return false
  const firstLine = newline === -1 ? text : text.slice(0, newline)
  return firstLine.replace(/^#+\s+/, '').trim() === title.trim()
}

const header = (slice: DocumentSlice, result: ReadUrlResult): string => {
  const { document } = slice
  const { title } = document
  const lines = [
    ...(title === undefined || opensWith(slice, title) ? [] : [`# ${title}`]),
    `Source: ${document.finalUrl}${document.finalUrl === document.requestedUrl ? '' : ` (requested ${document.requestedUrl})`} · ${document.method}`,
    `Characters ${slice.offset}-${slice.end} of ${document.text.length}${rangeNote(result)}`,
  ]
  if (document.limitations.length > 0)
    lines.push(...document.limitations.map(limitation => `Limitation: ${limitation}`))
  return lines.join('\n')
}

const linksTextOmits = (slice: DocumentSlice): readonly PageLink[] =>
  slice.document.links.slice(0, LINKS_IN_TEXT).filter(link => !showsLink(slice, link))

export const toText = (outcome: ReadOutcome, result: ReadUrlResult): string => {
  if (outcome.kind === 'failed')
    return `read_url failed: ${result.error ?? 'unknown failure'}${
      result.limitations.length > 0 ? `\n${result.limitations.join('\n')}` : ''
    }`
  const { slice } = outcome
  const parts = [header(slice, result), '', slice.text]
  if (slice.offset === 0) {
    const links = linksTextOmits(slice)
    if (links.length > 0)
      parts.push(
        '',
        `Links (${links.length} of ${slice.document.links.length}):`,
        ...links.map(link => (link.text === '' ? `- ${link.url}` : `- ${link.text}: ${link.url}`))
      )
  }
  return parts.join('\n')
}

const decodeInput = Schema.decodeUnknownEffect(InputSchema)

export const READ_URL_DESCRIPTION =
  'Read a web page and return text with sources. Tries HTTP/Markdown first and escalates to a clean unauthenticated Chrome when needed; pass render: "browser" for JS apps in clean Chrome, or render: "authenticated" in the main conversation for login walls such as X (prompts once for unapproved hosts). Pass continuation to read more saved text in this conversation without refetching. Public http(s) only; localhost, private addresses, URLs with credentials and unsafe redirects are blocked.'

export interface WebExtensionOptions {
  readonly dataHome: string
  readonly packageRoot: string
}

const GLOBE_ICON = '\u{f0ac}'
const ALLOW_SESSION = 'session'
const ALLOW_ALWAYS = 'always'

const approvalPrompt =
  (modules: PiPickerModules, host: string, href: string) =>
  (
    screen: PiTui.TUI,
    _theme: unknown,
    _keybindings: unknown,
    done: (choice: string | undefined) => void
  ): PiTui.Component => {
    const { tui } = modules
    const { theme } = modules.theme
    const muted = (text: string) => theme.fg('muted', text)
    const items: PiTui.SelectItem[] = [
      {
        value: ALLOW_SESSION,
        label: 'Allow this session',
        description: muted('ask again next session'),
      },
      {
        value: ALLOW_ALWAYS,
        label: `Always allow ${host}`,
        description: muted('saved until you reset approvals'),
      },
    ]
    const list = menuList(modules, items, items.length)
    list.onSelect = item => done(item.value)
    list.onCancel = () => done(undefined)
    const root = new tui.Container()
    root.children = [
      menuHeader(modules, GLOBE_ICON, host, ' wants your signed-in Chrome profile'),
      new tui.TruncatedText(theme.fg('dim', `  ${href}`), 0, 0),
      new tui.Spacer(1),
      list,
      new tui.Spacer(1),
      menuHints(modules, [
        ['↑↓', 'select'],
        ['enter', 'allow'],
        ['esc', 'deny'],
      ]),
    ]
    return {
      render: width => root.render(width),
      invalidate: () => root.invalidate(),
      handleInput: data => {
        list.handleInput(data)
        screen.requestRender()
      },
    }
  }

const makePromptAuthorizer =
  (
    store: AuthenticatedHostStore,
    packageRoot: string,
    context: ExtensionContext
  ): AuthorizeAuthenticatedRead =>
  url =>
    Effect.suspend(() => {
      const existing = store.approvedTargetFor(url)
      if (existing !== undefined)
        return Effect.succeed({ kind: 'allow' as const, approvedHost: existing })
      const host = normalizedHost(url.hostname)
      if (!context.hasUI || context.mode !== 'tui')
        return Effect.succeed({
          kind: 'deny' as const,
          reason: `Authenticated browser read for ${host} requires interactive approval in the main conversation.`,
        })
      return Effect.tryPromise({
        try: async () => {
          const prompt = approvalPrompt(await loadPiPickerModules(packageRoot), host, url.href)
          return context.ui.custom<string | undefined>(prompt)
        },
        catch: errorText,
      }).pipe(
        Effect.matchEffect({
          onFailure: (message): Effect.Effect<AuthenticatedDecision> =>
            Effect.succeed({
              kind: 'deny',
              reason: `Authenticated browser read for ${host} did not run: the approval prompt failed to open (${message}).`,
            }),
          onSuccess: (choice): Effect.Effect<AuthenticatedDecision> => {
            if (choice === ALLOW_SESSION)
              return Effect.succeed({ kind: 'allow', approvedHost: store.approveForSession(url) })
            if (choice === ALLOW_ALWAYS)
              return store.approveAlways(url).pipe(
                Effect.map((approvedHost): AuthenticatedDecision => ({
                  kind: 'allow',
                  approvedHost,
                })),
                Effect.catchTag('AuthenticatedHostStoreError', error =>
                  Effect.succeed<AuthenticatedDecision>({ kind: 'deny', reason: error.message })
                )
              )
            return Effect.succeed({
              kind: 'deny',
              reason: `Authenticated browser read refused for ${host}.`,
            })
          },
        })
      )
    })

const makeReadUrlTool = (
  reader: WebReader,
  approvals: { readonly store: AuthenticatedHostStore; readonly packageRoot: string } | undefined
): ToolDefinition => ({
  name: READ_URL_TOOL,
  label: 'Read URL',
  description: READ_URL_DESCRIPTION,
  parameters: readUrlParameters,
  outputSchema: readUrlOutputSchema,
  annotations: { readOnlyHint: true, openWorldHint: true },
  async execute(_toolCallId, input, signal, _onUpdate, context) {
    const authorizer =
      approvals === undefined
        ? undefined
        : makePromptAuthorizer(approvals.store, approvals.packageRoot, context)
    const outcome = await Effect.runPromise(
      decodeInput(input, { onExcessProperty: 'error' }).pipe(
        Effect.flatMap(decoded => reader.read(decoded, signal, authorizer)),
        Effect.catch(error =>
          Effect.succeed<ReadOutcome>({
            kind: 'failed',
            error: error.message,
            limitations: [],
          })
        )
      )
    )
    const result = toResult(outcome)
    return {
      content: [{ type: 'text', text: toText(outcome, result) }],
      details: result,
      structuredContent: result,
      ...(outcome.kind === 'failed' ? { isError: true } : {}),
    }
  },
})

export const createWebExtension = (
  reader: WebReader,
  options?: WebExtensionOptions
): { readonly factory: (api: ExtensionAPI) => void } => {
  const approvals =
    options === undefined
      ? undefined
      : { store: makeAuthenticatedHostStore(options.dataHome), packageRoot: options.packageRoot }
  return {
    factory(api) {
      api.registerTool(makeReadUrlTool(reader, approvals))
      api.on('session_shutdown', event =>
        Effect.runPromise(
          reader.endSession(`The conversation ended (${event.reason}). Read the URL again.`)
        )
      )
    },
  }
}
