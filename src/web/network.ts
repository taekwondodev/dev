import { BlockList, isIP } from 'node:net'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { errorText } from '../core/error-text.ts'

export class WebNetworkError extends Schema.TaggedError<
  WebNetworkError,
  { readonly brand: unique symbol }
>()('WebNetworkError', {
  reason: Schema.Literals(['url', 'destination', 'connection', 'response', 'limit']),
  message: Schema.String,
}) {}

export const refuseNetwork = (reason: WebNetworkError['reason'], message: string) =>
  new WebNetworkError({ reason, message })

let reserved: BlockList | undefined

const reservedBlockList = (): BlockList => {
  if (reserved !== undefined) return reserved
  const list = new BlockList()
  for (const [address, prefix] of [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ] as const)
    list.addSubnet(address, prefix, 'ipv4')
  for (const [address, prefix] of [
    ['::', 96],
    ['::1', 128],
    ['::ffff:0:0:0', 96],
    ['64:ff9b::', 96],
    ['64:ff9b:1::', 48],
    ['100::', 64],
    ['2001::', 32],
    ['2001:db8::', 32],
    ['2002::', 16],
    ['fc00::', 7],
    ['fe80::', 10],
    ['fec0::', 10],
    ['ff00::', 8],
  ] as const)
    list.addSubnet(address, prefix, 'ipv6')
  reserved = list
  return list
}

export const bracketless = (host: string): string =>
  host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host

export const isPublicAddress = (address: string): boolean => {
  const family = isIP(address)
  if (family === 0) return false
  return !reservedBlockList().check(address, family === 4 ? 'ipv4' : 'ipv6')
}

const forbiddenHostSuffixes = ['localhost', 'local', 'internal', 'localdomain', 'home.arpa']

export const normalizedHost = (host: string): string =>
  bracketless(host).toLowerCase().replace(/\.+$/, '')

export type UrlValidationResult =
  | { readonly ok: true; readonly url: URL }
  | { readonly ok: false; readonly error: WebNetworkError }

export const validateUrlSync = (input: string): UrlValidationResult => {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return { ok: false, error: refuseNetwork('url', `Not an absolute URL: ${input}`) }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return {
      ok: false,
      error: refuseNetwork(
        'url',
        `Only http and https destinations are read; refused ${url.protocol}`
      ),
    }
  if (url.username !== '' || url.password !== '')
    return { ok: false, error: refuseNetwork('url', 'URLs carrying credentials are refused') }
  const host = normalizedHost(url.hostname)
  if (host === '') return { ok: false, error: refuseNetwork('url', 'The URL names no host') }
  const literal = isIP(host) !== 0
  if (literal && !isPublicAddress(host))
    return {
      ok: false,
      error: refuseNetwork('destination', `Non-public address refused before connecting: ${host}`),
    }
  const last = host.split('.').at(-1) ?? ''
  if (
    !literal &&
    (forbiddenHostSuffixes.some(suffix => host === suffix || host.endsWith(`.${suffix}`)) ||
      /^\d+$/.test(last))
  )
    return {
      ok: false,
      error: refuseNetwork('destination', `Non-public host name refused: ${host}`),
    }
  url.hash = ''
  return { ok: true, url }
}

export const validateUrl = (input: string): Effect.Effect<URL, WebNetworkError> =>
  Effect.suspend(() => {
    const result = validateUrlSync(input)
    return result.ok ? Effect.succeed(result.url) : Effect.fail(result.error)
  })

export interface FetchLimits {
  readonly maxBytes: number
  readonly maxRedirects: number
  readonly timeout: Duration.Duration
}

export const defaultFetchLimits: FetchLimits = {
  maxBytes: 8 * 1024 * 1024,
  maxRedirects: 5,
  timeout: Duration.seconds(45),
}

export type WebFetch = typeof globalThis.fetch

export interface FetchedResponse {
  readonly requestedUrl: string
  readonly finalUrl: string
  readonly status: number
  readonly contentType: string | undefined
  readonly body: Uint8Array
  readonly truncated: boolean
  readonly redirects: readonly string[]
  readonly charset: string | undefined
}

export interface FetchOptions {
  readonly limits?: FetchLimits
  readonly signal?: AbortSignal
  readonly fetch?: WebFetch
}

const requestHeaders = {
  accept:
    'text/markdown, text/x-markdown;q=0.95, text/plain;q=0.9, text/html;q=0.8, application/xhtml+xml;q=0.7, */*;q=0.1',
  'accept-language': 'en, *;q=0.5',
  'user-agent': 'dev-read-url/1 (+https://github.com/taekwondodev/dev)',
}

const redirectStatuses = new Set([301, 302, 303, 307, 308])

const resolveLocation = (location: string, base: URL): URL | undefined => {
  try {
    return new URL(location, base)
  } catch {
    return undefined
  }
}

const normalizedContentType = (header: string | null): string | undefined =>
  header === null ? undefined : header.split(';')[0]?.trim().toLowerCase() || undefined

const charsetOf = (header: string | null): string | undefined => {
  if (header === null) return undefined
  const match = header.match(/charset\s*=\s*"?([\w.:-]+)"?/i)
  return match?.[1]?.toLowerCase()
}

const concatBytes = (chunks: readonly Uint8Array[], total: number): Uint8Array => {
  if (total === 0) return new Uint8Array()
  const [only] = chunks
  if (chunks.length === 1 && only !== undefined) return only
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

const readBodyCapped = async (
  response: Response,
  maxBytes: number
): Promise<{ readonly body: Uint8Array; readonly truncated: boolean }> => {
  if (response.body === null) return { body: new Uint8Array(), truncated: false }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  let truncated = false
  try {
    for (;;) {
      const step = await reader.read()
      if (step.done) break
      const chunk = step.value
      const room = maxBytes - received
      if (chunk.byteLength > room) {
        if (room > 0) {
          chunks.push(chunk.subarray(0, room))
          received += room
        }
        truncated = true
        await reader.cancel().catch(() => undefined)
        break
      }
      chunks.push(chunk)
      received += chunk.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  return { body: concatBytes(chunks, received), truncated }
}

const performRequest = (
  url: URL,
  maxBytes: number,
  signal: AbortSignal | undefined,
  fetchImpl: WebFetch
): Effect.Effect<
  {
    readonly status: number
    readonly headers: Headers
    readonly body: Uint8Array
    readonly truncated: boolean
  },
  WebNetworkError
> =>
  Effect.suspend(() => {
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    if (signal !== undefined) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const cleanupSignal = () => {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
    }
    return Effect.tryPromise({
      try: async () => {
        const response = await fetchImpl(url.href, {
          method: 'GET',
          headers: requestHeaders,
          redirect: 'manual',
          signal: controller.signal,
        })
        const location = response.headers.get('location')
        if (redirectStatuses.has(response.status) && location !== null) {
          await response.body?.cancel().catch(() => undefined)
          return {
            status: response.status,
            headers: response.headers,
            body: new Uint8Array(),
            truncated: false,
          }
        }
        const { body, truncated } = await readBodyCapped(response, maxBytes)
        return {
          status: response.status,
          headers: response.headers,
          body,
          truncated,
        }
      },
      catch: cause =>
        refuseNetwork(
          'connection',
          `${url.origin} could not be read: ${
            (cause instanceof Error && cause.name === 'AbortError') || controller.signal.aborted
              ? 'the read was cancelled'
              : errorText(cause)
          }`
        ),
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          controller.abort()
        })
      ),
      Effect.ensuring(Effect.sync(cleanupSignal))
    )
  })

export const fetchPublic = Effect.fnUntraced(function* (
  input: string,
  options: FetchOptions = {}
): Effect.fn.Return<FetchedResponse, WebNetworkError> {
  const { limits = defaultFetchLimits, signal, fetch: fetchImpl = globalThis.fetch } = options
  const requested = yield* validateUrl(input)
  let current = requested
  const redirects: string[] = []
  return yield* Effect.timeoutOrElse(
    Effect.gen(function* () {
      for (;;) {
        const response = yield* performRequest(current, limits.maxBytes, signal, fetchImpl)
        const location = response.headers.get('location')
        if (redirectStatuses.has(response.status) && location !== null) {
          if (redirects.length >= limits.maxRedirects)
            return yield* refuseNetwork(
              'limit',
              `${requested.href} redirected more than ${limits.maxRedirects} times; the last target was ${location}`
            )
          const target = resolveLocation(location, current)
          if (target === undefined)
            return yield* refuseNetwork(
              'response',
              `${current.href} redirected to an invalid location`
            )
          current = yield* validateUrl(target.href).pipe(
            Effect.mapError(error =>
              refuseNetwork(error.reason, `Redirect from ${current.href} refused: ${error.message}`)
            )
          )
          redirects.push(current.href)
          continue
        }
        const contentTypeHeader = response.headers.get('content-type')
        return {
          requestedUrl: requested.href,
          finalUrl: current.href,
          status: response.status,
          contentType: normalizedContentType(contentTypeHeader),
          body: response.body,
          truncated: response.truncated,
          redirects,
          charset: charsetOf(contentTypeHeader),
        }
      }
    }),
    {
      duration: limits.timeout,
      orElse: () =>
        Effect.fail(
          refuseNetwork(
            'limit',
            `${requested.href} was not read within ${Duration.toSeconds(limits.timeout)} seconds`
          )
        ),
    }
  )
})
