import { BlockList, isIP } from 'node:net'
import type * as Dns from 'node:dns'
import type * as Http from 'node:http'
import type * as Https from 'node:https'
import type * as Zlib from 'node:zlib'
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

export interface DnsAddress {
  readonly address: string
  readonly family: 4 | 6
}

export type DnsLookup = (hostname: string) => Promise<readonly DnsAddress[]>

const dnsModule = (): typeof Dns => process.getBuiltinModule('node:dns')
const httpModule = (): typeof Http => process.getBuiltinModule('node:http')
const httpsModule = (): typeof Https => process.getBuiltinModule('node:https')
const zlibModule = (): typeof Zlib => process.getBuiltinModule('node:zlib')

export const defaultDnsLookup: DnsLookup = async hostname => {
  const results = await dnsModule().promises.lookup(hostname, { all: true, verbatim: true })
  return results
    .filter(
      (entry): entry is { readonly address: string; readonly family: 4 | 6 } =>
        entry.family === 4 || entry.family === 6
    )
    .map(entry => ({ address: entry.address, family: entry.family }))
}

export const resolvePublicAddresses = (
  hostname: string,
  lookup: DnsLookup = defaultDnsLookup
): Effect.Effect<readonly DnsAddress[], WebNetworkError> =>
  Effect.suspend(() => {
    const normalized = normalizedHost(hostname)
    const family = isIP(normalized)
    if (family === 4 || family === 6) {
      return isPublicAddress(normalized)
        ? Effect.succeed<readonly DnsAddress[]>([{ address: normalized, family }])
        : Effect.fail(
            refuseNetwork(
              'destination',
              `Non-public address refused before connecting: ${normalized}`
            )
          )
    }
    return Effect.tryPromise({
      try: () => lookup(normalized),
      catch: cause =>
        refuseNetwork('connection', `${normalized} could not be resolved: ${errorText(cause)}`),
    }).pipe(
      Effect.flatMap(addresses => {
        if (addresses.length === 0)
          return Effect.fail(
            refuseNetwork('connection', `${normalized} resolved to no network addresses`)
          )
        for (const entry of addresses) {
          if (!isPublicAddress(entry.address))
            return Effect.fail(
              refuseNetwork(
                'destination',
                `Non-public address refused after DNS lookup for ${normalized}: ${entry.address}`
              )
            )
        }
        return Effect.succeed(addresses)
      })
    )
  })

export const isPublicHostname = async (
  hostname: string,
  lookup: DnsLookup = defaultDnsLookup
): Promise<boolean> => {
  const normalized = normalizedHost(hostname)
  if (normalized === '') return false
  if (isIP(normalized) !== 0) return isPublicAddress(normalized)
  try {
    const addresses = await lookup(normalized)
    return addresses.length > 0 && addresses.every(entry => isPublicAddress(entry.address))
  } catch {
    return false
  }
}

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
  readonly lookup?: DnsLookup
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

const toFetchHeaders = (raw: Http.IncomingHttpHeaders): Headers => {
  const headers = new Headers()
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item)
    } else {
      headers.set(key, value)
    }
  }
  return headers
}

const decodeContentStream = (
  response: Http.IncomingMessage,
  encoding: string | undefined
): Http.IncomingMessage | Zlib.Gunzip | Zlib.Inflate | Zlib.BrotliDecompress => {
  const normalized = encoding?.split(',')[0]?.trim().toLowerCase()
  if (normalized === 'gzip' || normalized === 'x-gzip')
    return response.pipe(zlibModule().createGunzip())
  if (normalized === 'deflate') return response.pipe(zlibModule().createInflate())
  if (normalized === 'br') return response.pipe(zlibModule().createBrotliDecompress())
  return response
}

const readNodeBodyCapped = (
  response: Http.IncomingMessage,
  maxBytes: number,
  onStream: (destroy: () => void) => void
): Promise<{ readonly body: Uint8Array; readonly truncated: boolean }> =>
  new Promise((resolve, reject) => {
    const encoding =
      typeof response.headers['content-encoding'] === 'string'
        ? response.headers['content-encoding']
        : undefined
    const rawLimit = Math.max(maxBytes * 2, 16 * 1024 * 1024)
    let rawReceived = 0
    const stream = decodeContentStream(response, encoding)
    const chunks: Uint8Array[] = []
    let received = 0
    let truncated = false
    let settled = false
    const destroyStreams = () => {
      if (stream !== response) stream.destroy()
      response.destroy()
    }
    onStream(destroyStreams)
    const finish = () => {
      if (settled) return
      settled = true
      resolve({ body: concatBytes(chunks, received), truncated })
    }
    const fail = (cause: unknown) => {
      if (settled) return
      settled = true
      destroyStreams()
      reject(cause)
    }
    const stopEarly = () => {
      truncated = true
      destroyStreams()
      finish()
    }
    response.on('aborted', () => fail(new Error('Response aborted before completing')))
    response.on('close', () => {
      if (!settled && !response.complete) fail(new Error('Response closed before completing'))
    })
    if (stream !== response) {
      response.on('data', (chunk: Buffer) => {
        if (settled) return
        rawReceived += chunk.byteLength
        if (rawReceived > rawLimit) stopEarly()
      })
      response.on('error', fail)
    }
    stream.on('data', (rawChunk: Buffer | string) => {
      if (settled) return
      const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk) : rawChunk
      const room = maxBytes - received
      if (chunk.byteLength > room) {
        if (room > 0) {
          chunks.push(chunk.subarray(0, room))
          received += room
        }
        stopEarly()
        return
      }
      chunks.push(chunk)
      received += chunk.byteLength
    })
    stream.on('end', () => {
      if (!response.complete && !truncated) {
        fail(new Error('Response ended before completing'))
        return
      }
      finish()
    })
    stream.on('close', () => {
      if (!settled) fail(new Error('Response stream closed before completing'))
    })
    stream.on('error', fail)
  })

const makePinnedLookup = (
  addresses: readonly DnsAddress[]
): NonNullable<Http.RequestOptions['lookup']> =>
  ((_hostname: string, options: unknown, callback: (...args: unknown[]) => void): void => {
    const wantAll =
      typeof options === 'object' && options !== null && 'all' in options && options.all === true
    if (wantAll) {
      callback(
        null,
        addresses.map(entry => ({ address: entry.address, family: entry.family }))
      )
      return
    }
    const first = addresses[0]
    if (first === undefined) {
      callback(new Error('No resolved public address'))
      return
    }
    callback(null, first.address, first.family)
  }) as NonNullable<Http.RequestOptions['lookup']>

let pinnedHttpAgent: Http.Agent | undefined
let pinnedHttpsAgent: Https.Agent | undefined

const agentFor = (protocol: string): Http.Agent | Https.Agent => {
  if (protocol === 'https:') {
    pinnedHttpsAgent ??= new (httpsModule().Agent)({ keepAlive: true })
    return pinnedHttpsAgent
  }
  pinnedHttpAgent ??= new (httpModule().Agent)({ keepAlive: true })
  return pinnedHttpAgent
}

export const performPinnedRequest = (
  url: URL,
  addresses: readonly DnsAddress[],
  maxBytes: number,
  signal: AbortSignal | undefined
): Effect.Effect<
  {
    readonly status: number
    readonly headers: Headers
    readonly body: Uint8Array
    readonly truncated: boolean
  },
  WebNetworkError
> =>
  Effect.callback(resume => {
    let settled = false
    let aborted = false
    let destroyActiveStream: (() => void) | undefined
    const finish = (
      effect: Effect.Effect<
        {
          readonly status: number
          readonly headers: Headers
          readonly body: Uint8Array
          readonly truncated: boolean
        },
        WebNetworkError
      >
    ) => {
      if (settled) return
      settled = true
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      resume(effect)
    }
    const transport = url.protocol === 'https:' ? httpsModule() : httpModule()
    const request = transport.request(
      url,
      {
        method: 'GET',
        agent: agentFor(url.protocol),
        headers: {
          ...requestHeaders,
          'accept-encoding': 'gzip, deflate, br',
        },
        lookup: makePinnedLookup(addresses),
      },
      response => {
        const status = response.statusCode ?? 0
        const headers = toFetchHeaders(response.headers)
        const location = headers.get('location')
        if (redirectStatuses.has(status) && location !== null) {
          const result = {
            status,
            headers,
            body: new Uint8Array(),
            truncated: false,
          }
          if (response.complete) {
            finish(Effect.succeed(result))
            return
          }
          let drained = 0
          let done = false
          const completeRedirect = () => {
            if (done) return
            done = true
            clearTimeout(drainTimer)
            finish(Effect.succeed(result))
          }
          const drainTimer = setTimeout(() => {
            response.destroy()
            completeRedirect()
          }, 50)
          drainTimer.unref()
          response.on('data', (chunk: Buffer) => {
            drained += chunk.byteLength
            if (drained > 65_536) {
              response.destroy()
              completeRedirect()
            }
          })
          response.once('end', completeRedirect)
          response.once('close', completeRedirect)
          response.once('error', completeRedirect)
          response.resume()
          return
        }
        readNodeBodyCapped(response, maxBytes, destroy => {
          destroyActiveStream = destroy
        }).then(
          ({ body, truncated }) => {
            finish(Effect.succeed({ status, headers, body, truncated }))
          },
          (cause: unknown) => {
            finish(
              Effect.fail(
                refuseNetwork(
                  'connection',
                  `${url.origin} could not be read: ${aborted ? 'the read was cancelled' : errorText(cause)}`
                )
              )
            )
          }
        )
      }
    )
    const onAbort = () => {
      aborted = true
      destroyActiveStream?.()
      request.destroy()
      finish(
        Effect.fail(
          refuseNetwork('connection', `${url.origin} could not be read: the read was cancelled`)
        )
      )
    }
    request.on('error', cause => {
      finish(
        Effect.fail(
          refuseNetwork(
            'connection',
            `${url.origin} could not be read: ${aborted ? 'the read was cancelled' : errorText(cause)}`
          )
        )
      )
    })
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort()
        return Effect.void
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    request.end()
    return Effect.sync(() => {
      aborted = true
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      destroyActiveStream?.()
      request.destroy()
    })
  })

export const fetchPublic = Effect.fnUntraced(function* (
  input: string,
  options: FetchOptions = {}
): Effect.fn.Return<FetchedResponse, WebNetworkError> {
  const { limits = defaultFetchLimits, signal, fetch: fetchImpl, lookup } = options
  const requested = yield* validateUrl(input)
  let current = requested
  const redirects: string[] = []
  return yield* Effect.timeoutOrElse(
    Effect.gen(function* () {
      for (;;) {
        const response =
          fetchImpl === undefined
            ? yield* Effect.flatMap(resolvePublicAddresses(current.hostname, lookup), addresses =>
                performPinnedRequest(current, addresses, limits.maxBytes, signal)
              )
            : yield* Effect.gen(function* () {
                if (lookup !== undefined) yield* resolvePublicAddresses(current.hostname, lookup)
                return yield* performRequest(current, limits.maxBytes, signal, fetchImpl)
              })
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
