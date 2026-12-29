import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FiberSet from 'effect/FiberSet'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import { errorText } from '../core/error-text.ts'
import type { RenderedPage } from './browser.ts'
import { BrowserError } from './browser/error.ts'
import {
  DEFAULT_SLICE_CHARS,
  MAX_SLICE_CHARS,
  MIN_SLICE_CHARS,
  makeDocumentSnapshots,
  sliceDocument,
  type DocumentSlice,
  type RetrievalMethod,
  type WebDocument,
} from './documents.ts'
import {
  BLOCKED_STATUSES,
  decodeBody,
  extractHtmlAsync,
  extractMarkdown,
  extractText,
  needsRendering,
  type Extracted,
} from './extract.ts'
import {
  defaultFetchLimits,
  fetchPublic,
  refuseNetwork,
  validateUrl,
  type DnsLookup,
  type FetchLimits,
  type FetchedResponse,
  type WebFetch,
  type WebNetworkError,
} from './network.ts'
import type { RenderFailure, SessionRenderOptions, SessionRenderer } from './session-renderer.ts'

export type RenderMode = 'auto' | 'browser' | 'authenticated'

export interface ReadRequest {
  readonly url?: string
  readonly continuation?: string
  readonly maxChars?: number
  readonly render?: RenderMode
}

export type AuthenticatedDecision =
  | { readonly kind: 'allow'; readonly approvedHost: string }
  | { readonly kind: 'deny'; readonly reason: string }

export type AuthorizeAuthenticatedRead = (url: URL) => Effect.Effect<AuthenticatedDecision>

export type ReadOutcome =
  | { readonly kind: 'document'; readonly slice: DocumentSlice }
  | { readonly kind: 'failed'; readonly error: string; readonly limitations: readonly string[] }

class ReadCancelled extends Schema.TaggedError<ReadCancelled, { readonly brand: unique symbol }>()(
  'ReadCancelled',
  {
    message: Schema.String,
  }
) {}

class ReadDenied extends Schema.TaggedError<ReadDenied, { readonly brand: unique symbol }>()(
  'ReadDenied',
  {
    message: Schema.String,
  }
) {}

type BrowserFailure = RenderFailure
type ReadFailure = WebNetworkError | BrowserFailure | ReadCancelled | ReadDenied

export interface WebReader {
  read(
    request: ReadRequest,
    signal?: AbortSignal,
    authorizeAuthenticated?: AuthorizeAuthenticatedRead
  ): Effect.Effect<ReadOutcome>
  readonly endSession: (reason: string) => Effect.Effect<void>
}

export interface WebReaderOptions {
  readonly renderer: SessionRenderer
  readonly fetchLimits?: FetchLimits
  readonly fetch?: WebFetch
  readonly lookup?: DnsLookup
  readonly authorizeAuthenticated?: AuthorizeAuthenticatedRead
}

const statusLimitation = (status: number): string | undefined => {
  if (status >= 200 && status < 300) return undefined
  if (status === 401 || status === 403)
    return `HTTP ${status}: the page may need a login, browser or different client.`
  if (status === 404) return 'HTTP 404: page not found.'
  if (status === 429) return 'HTTP 429: too many requests. Retry later.'
  return `Site returned HTTP ${status}.`
}

const clampChars = (requested: number | undefined): number =>
  Math.min(MAX_SLICE_CHARS, Math.max(MIN_SLICE_CHARS, requested ?? DEFAULT_SLICE_CHARS))

const STATIC_CONCURRENCY = 4
const AUTHENTICATED_RENDERED_NOTE =
  'Chrome used a separate copy of your signed-in profile. The site may have recorded the visit.'
const DELEGATED_AUTH_REFUSAL =
  'Authenticated browser reads are only available in the main conversation, not delegated agents. Use render: "auto" or render: "browser" for unauthenticated reads.'

const failed = (error: string): ReadOutcome => ({ kind: 'failed', error, limitations: [] })

const withoutChrome = (
  document: WebDocument,
  error: BrowserFailure
): Effect.Effect<WebDocument, BrowserError> =>
  document.text.trim() === ''
    ? Effect.fail(
        new BrowserError({
          reason: 'navigation',
          message: `No page text was read: the fetch without Chrome returned HTTP ${document.status} with no readable text, and Chrome returned no text either: ${error.message}`,
        })
      )
    : Effect.succeed({
        ...document,
        limitations: [
          ...document.limitations,
          `Text may be incomplete: it was read without Chrome because Chrome returned no text. ${error.message}`,
        ],
      })

const untilCancelled = (signal: AbortSignal | undefined): Effect.Effect<never, ReadCancelled> =>
  signal === undefined
    ? Effect.never
    : Effect.callback<never, ReadCancelled>(resume => {
        const cancel = () =>
          resume(Effect.fail(new ReadCancelled({ message: 'The read was cancelled' })))
        if (signal.aborted) {
          cancel()
          return
        }
        signal.addEventListener('abort', cancel, { once: true })
        return Effect.sync(() => signal.removeEventListener('abort', cancel))
      })

const cancellable = <A, E>(
  effect: Effect.Effect<A, E>,
  signal: AbortSignal | undefined
): Effect.Effect<A, E | ReadCancelled> => Effect.raceFirst(effect, untilCancelled(signal))

const isHtmlResponse = (contentType: string | undefined, text: string): boolean => {
  const type = contentType ?? ''
  return (
    type === 'text/html' || type === 'application/xhtml+xml' || /^\s*<(!doctype|html)/i.test(text)
  )
}

export const makeWebReader = Effect.fnUntraced(function* (
  options: WebReaderOptions
): Effect.fn.Return<WebReader, never, Scope.Scope> {
  const snapshots = makeDocumentSnapshots()
  const limits = options.fetchLimits ?? defaultFetchLimits
  const fetchImpl = options.fetch
  const lookupImpl = options.lookup
  const readerScope = yield* Effect.scope
  const staticSemaphore = yield* Semaphore.make(STATIC_CONCURRENCY)
  const reads = yield* FiberSet.make<ReadOutcome, never>()
  const stopReads = FiberSet.clear(reads)

  const renderWithBrowser = (
    url: string,
    signal: AbortSignal | undefined,
    renderOptions: SessionRenderOptions
  ): Effect.Effect<RenderedPage, BrowserFailure | ReadCancelled> =>
    cancellable(options.renderer.render(url, limits.maxBytes, renderOptions), signal)

  const staticDocument = Effect.fnUntraced(function* (
    response: FetchedResponse,
    decodedText?: string
  ): Effect.fn.Return<{ readonly document: WebDocument; readonly renderable: boolean }> {
    const text = decodedText ?? decodeBody(response.body, response.charset, response.contentType)
    const limitations: string[] = []
    const status = statusLimitation(response.status)
    if (status !== undefined) limitations.push(status)
    if (response.truncated) limitations.push(`Response cut at ${limits.maxBytes} bytes.`)
    const base = response.finalUrl
    let method: RetrievalMethod
    let extracted: Extracted
    let renderable = false
    const type = response.contentType ?? ''
    if (type === 'text/markdown' || type === 'text/x-markdown') {
      method = 'markdown'
      extracted = extractMarkdown(text, base)
    } else if (isHtmlResponse(response.contentType, text)) {
      method = 'html'
      extracted = yield* extractHtmlAsync(text, base)
      renderable = needsRendering(text, extracted.text, response.status)
    } else {
      method = 'text'
      extracted = extractText(text, base)
    }
    return {
      renderable,
      document: {
        requestedUrl: response.requestedUrl,
        finalUrl: response.finalUrl,
        title: extracted.title,
        text: extracted.text,
        links: extracted.links,
        method,
        contentType: response.contentType,
        status: response.status,
        bodyTruncated: response.truncated,
        limitations,
      },
    }
  })

  const browserDocument = Effect.fnUntraced(function* (
    requestedUrl: string,
    priorLimitations: readonly string[],
    signal: AbortSignal | undefined,
    renderOptions: SessionRenderOptions = { authenticated: false }
  ): Effect.fn.Return<WebDocument, BrowserFailure | ReadCancelled> {
    const rendered = yield* renderWithBrowser(requestedUrl, signal, renderOptions)
    const extracted = yield* extractHtmlAsync(rendered.html, rendered.finalUrl)
    const blocked =
      rendered.blockedRequests > 0
        ? `Blocked requests to non-public addresses: ${rendered.blockedRequests}.`
        : undefined
    const cut = rendered.htmlTruncated
      ? `Chrome cut the page at ${limits.maxBytes} characters of HTML.`
      : undefined
    if (extracted.text.trim() === '')
      return yield* new BrowserError({
        reason: 'navigation',
        message: [
          `Chrome loaded ${rendered.finalUrl}${rendered.status === undefined ? '' : ` (HTTP ${rendered.status})`} but the page showed no readable text.`,
          blocked,
          cut,
        ]
          .filter(part => part !== undefined)
          .join(' '),
      })
    const limitations = [...priorLimitations]
    if (blocked !== undefined) limitations.push(blocked)
    if (cut !== undefined) limitations.push(cut)
    const status = rendered.status === undefined ? undefined : statusLimitation(rendered.status)
    if (status !== undefined) limitations.push(status)
    if (renderOptions.authenticated === true) limitations.push(AUTHENTICATED_RENDERED_NOTE)
    return {
      requestedUrl,
      finalUrl: rendered.finalUrl,
      title: extracted.title ?? (rendered.title === '' ? undefined : rendered.title),
      text: extracted.text,
      links: extracted.links,
      method: 'browser',
      contentType: 'text/html',
      status: rendered.status,
      bodyTruncated: rendered.htmlTruncated,
      limitations,
    }
  })

  const fetchStatic = (url: string, signal: AbortSignal | undefined) =>
    staticSemaphore
      .withPermits(1)(
        cancellable(
          fetchPublic(url, {
            limits,
            signal,
            ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
            ...(lookupImpl === undefined ? {} : { lookup: lookupImpl }),
          }),
          signal
        )
      )
      .pipe(
        Effect.map(response => ({ kind: 'response' as const, response })),
        Effect.catchTag('WebNetworkError', error =>
          error.reason === 'response'
            ? Effect.succeed({ kind: 'escalate' as const, error })
            : Effect.fail(error)
        )
      )

  const retrieve = Effect.fnUntraced(function* (
    url: string,
    render: RenderMode,
    signal: AbortSignal | undefined,
    authorizeAuthenticated: AuthorizeAuthenticatedRead | undefined
  ): Effect.fn.Return<WebDocument, ReadFailure> {
    if (render === 'authenticated') {
      const validated = yield* validateUrl(url)
      const authorizer = authorizeAuthenticated ?? options.authorizeAuthenticated
      if (authorizer === undefined)
        return yield* new ReadDenied({ message: DELEGATED_AUTH_REFUSAL })
      const decision = yield* authorizer(validated)
      if (decision.kind === 'deny') return yield* new ReadDenied({ message: decision.reason })
      return yield* browserDocument(validated.href, [], signal, {
        authenticated: true,
        allowedDocumentHost: decision.approvedHost,
      })
    }
    if (render === 'browser') {
      const validated = yield* validateUrl(url)
      return yield* browserDocument(validated.href, [], signal, { authenticated: false })
    }
    const fetched = yield* fetchStatic(url, signal)
    if (fetched.kind === 'escalate')
      return yield* browserDocument(
        url,
        [`Fetch without Chrome failed: ${fetched.error.message}`],
        signal,
        { authenticated: false }
      )
    const { response } = fetched
    const decodedText = decodeBody(response.body, response.charset, response.contentType)
    const type = response.contentType ?? ''
    if (
      BLOCKED_STATUSES.has(response.status) &&
      type !== 'text/markdown' &&
      type !== 'text/x-markdown' &&
      isHtmlResponse(response.contentType, decodedText)
    ) {
      const escalation = `HTTP ${response.status} without Chrome; Chrome loaded the page instead.`
      return yield* browserDocument(url, [escalation], signal, { authenticated: false }).pipe(
        Effect.catchTag(['BrowserError', 'BrowserProfileError'], error =>
          Effect.flatMap(staticDocument(response, decodedText), ({ document }) =>
            withoutChrome(document, error)
          )
        )
      )
    }
    const { document, renderable } = yield* staticDocument(response, decodedText)
    if (!renderable) {
      if (document.text.trim() !== '') return document
      return yield* refuseNetwork(
        'response',
        `No page text was read: the fetch without Chrome returned HTTP ${document.status} with no readable text, and Chrome was not tried. To load the page in Chrome, pass render: "browser".`
      )
    }
    const escalation = `Too little text without Chrome (HTTP ${document.status}); Chrome loaded the page instead.`
    return yield* browserDocument(url, [escalation], signal, { authenticated: false }).pipe(
      Effect.catchTag(['BrowserError', 'BrowserProfileError'], error =>
        withoutChrome(document, error)
      )
    )
  })

  const performRead = Effect.fnUntraced(function* (
    request: ReadRequest,
    signal: AbortSignal | undefined,
    authorizeAuthenticated: AuthorizeAuthenticatedRead | undefined
  ): Effect.fn.Return<ReadOutcome> {
    const maxChars = clampChars(request.maxChars)
    if (request.continuation !== undefined) {
      const found = snapshots.lookup(request.continuation)
      if (found.kind === 'unavailable') return failed(found.reason)
      return {
        kind: 'document',
        slice: sliceDocument(found.documentId, found.document, found.offset, maxChars),
      } satisfies ReadOutcome
    }
    if (request.url === undefined)
      return failed('Pass url for a page or continuation for more saved text.')
    const retrieved = yield* Effect.exit(
      retrieve(request.url, request.render ?? 'auto', signal, authorizeAuthenticated)
    )
    if (Exit.isFailure(retrieved)) return failed(errorText(Cause.squash(retrieved.cause)))
    const id = snapshots.remember(retrieved.value)
    return {
      kind: 'document',
      slice: sliceDocument(id, retrieved.value, 0, maxChars),
    } satisfies ReadOutcome
  })

  const read = (
    request: ReadRequest,
    signal?: AbortSignal,
    authorizeAuthenticated?: AuthorizeAuthenticatedRead
  ): Effect.Effect<ReadOutcome> =>
    Effect.flatMap(
      FiberSet.run(reads)(performRead(request, signal, authorizeAuthenticated)),
      fiber =>
        Fiber.join(fiber).pipe(
          Effect.onInterrupt(() => Fiber.interrupt(fiber)),
          Effect.catchCauseIf(Cause.hasInterruptsOnly, () =>
            Effect.succeed(failed('Read stopped: the conversation ended.'))
          )
        )
    )

  const shutdownReads = stopReads.pipe(Effect.andThen(options.renderer.endSession))
  yield* Scope.addFinalizer(readerScope, shutdownReads)

  return {
    read,
    endSession: reason =>
      Effect.sync(() => snapshots.clear(reason)).pipe(Effect.andThen(shutdownReads)),
  }
})
