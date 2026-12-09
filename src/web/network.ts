import { lookup } from 'node:dns/promises'
import type * as Http from 'node:http'
import type * as Https from 'node:https'
import { BlockList, isIP } from 'node:net'
import type { Readable, Transform } from 'node:stream'
import type * as Zlib from 'node:zlib'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { errorText } from '../core/error-text.ts'

export class WebNetworkError extends Schema.TaggedError<
  WebNetworkError,
  { readonly brand: unique symbol }
>()('WebNetworkError', {
  reason: Schema.Literals(['url', 'destination', 'dns', 'connection', 'response', 'limit']),
  message: Schema.String,
}) {}

const refuse = (reason: WebNetworkError['reason'], message: string) =>
  new WebNetworkError({ reason, message })

const reserved = new BlockList()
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
  reserved.addSubnet(address, prefix, 'ipv4')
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
  reserved.addSubnet(address, prefix, 'ipv6')

const bracketless = (host: string): string =>
  host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host

export const isPublicAddress = (address: string): boolean => {
  const family = isIP(address)
  if (family === 0) return false
  return !reserved.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

const forbiddenHostSuffixes = ['localhost', 'local', 'internal', 'localdomain', 'home.arpa']

const normalizedHost = (host: string): string => bracketless(host).toLowerCase().replace(/\.+$/, '')

export type UrlValidationResult =
  | { readonly ok: true; readonly url: URL }
  | { readonly ok: false; readonly error: WebNetworkError }

export const validateUrlSync = (input: string): UrlValidationResult => {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return { ok: false, error: refuse('url', `Not an absolute URL: ${input}`) }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return {
      ok: false,
      error: refuse('url', `Only http and https destinations are read; refused ${url.protocol}`),
    }
  if (url.username !== '' || url.password !== '')
    return { ok: false, error: refuse('url', 'URLs carrying credentials are refused') }
  const host = normalizedHost(url.hostname)
  if (host === '') return { ok: false, error: refuse('url', 'The URL names no host') }
  const literal = isIP(host) !== 0
  if (literal && !isPublicAddress(host))
    return {
      ok: false,
      error: refuse('destination', `Non-public address refused before connecting: ${host}`),
    }
  const last = host.split('.').at(-1) ?? ''
  if (
    !literal &&
    (forbiddenHostSuffixes.some(suffix => host === suffix || host.endsWith(`.${suffix}`)) ||
      /^\d+$/.test(last))
  )
    return {
      ok: false,
      error: refuse('destination', `Non-public host name refused: ${host}`),
    }
  url.hash = ''
  return { ok: true, url }
}

export const validateUrl = (input: string): Effect.Effect<URL, WebNetworkError> =>
  Effect.suspend(() => {
    const result = validateUrlSync(input)
    return result.ok ? Effect.succeed(result.url) : Effect.fail(result.error)
  })

const DNS_TIMEOUT = Duration.seconds(10)

export type LookupAll = (hostname: string) => Promise<readonly { readonly address: string }[]>

const hostHasNoAddressText = (host: string): string => `${host} has no address`

export const makeAddressesResolver =
  (lookupAll: LookupAll) =>
  (hostname: string): Effect.Effect<readonly string[], WebNetworkError> =>
    Effect.suspend(() => {
      const host = normalizedHost(hostname)
      if (isIP(host) !== 0)
        return isPublicAddress(host)
          ? Effect.succeed([host])
          : Effect.fail(refuse('destination', `Non-public address refused: ${host}`))
      return Effect.tryPromise({
        try: () => lookupAll(host),
        catch: cause => refuse('dns', `${host} could not be resolved: ${errorText(cause)}`),
      }).pipe(
        Effect.timeoutOrElse({
          duration: DNS_TIMEOUT,
          orElse: () => Effect.fail(refuse('dns', `${host} did not resolve within 10 seconds`)),
        }),
        Effect.flatMap(answers => {
          if (answers.length === 0) return Effect.fail(refuse('dns', hostHasNoAddressText(host)))
          const blocked = answers.filter(answer => !isPublicAddress(answer.address))
          if (blocked.length > 0)
            return Effect.fail(
              refuse(
                'destination',
                `${host} resolves to a non-public address (${blocked.map(answer => answer.address).join(', ')}); refused before connecting`
              )
            )
          const unique = [...new Set(answers.map(answer => answer.address))]
          return unique.length === 0
            ? Effect.fail(refuse('dns', hostHasNoAddressText(host)))
            : Effect.succeed(unique)
        })
      )
    })

export const makeAddressResolver = (lookupAll: LookupAll): AddressResolver => {
  const resolveAll = makeAddressesResolver(lookupAll)
  return hostname =>
    resolveAll(hostname).pipe(
      Effect.flatMap(addresses => {
        const [first] = addresses
        return first === undefined
          ? Effect.fail(refuse('dns', hostHasNoAddressText(normalizedHost(hostname))))
          : Effect.succeed(first)
      })
    )
}

export const resolvePublicAddresses = makeAddressesResolver(host =>
  lookup(host, { all: true, verbatim: true })
)

export const resolvePublicAddress: AddressResolver = hostname =>
  resolvePublicAddresses(hostname).pipe(
    Effect.flatMap(addresses => {
      const [first] = addresses
      return first === undefined
        ? Effect.fail(refuse('dns', hostHasNoAddressText(normalizedHost(hostname))))
        : Effect.succeed(first)
    })
  )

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

const requestHeaders = {
  accept:
    'text/markdown, text/x-markdown;q=0.95, text/plain;q=0.9, text/html;q=0.8, application/xhtml+xml;q=0.7, */*;q=0.1',
  'accept-language': 'en, *;q=0.5',
  'user-agent': 'dev-read-url/1 (+https://github.com/taekwondodev/dev)',
  'accept-encoding': 'br, gzip, deflate, zstd',
}

interface RawResponse {
  readonly status: number
  readonly headers: Http.IncomingMessage['headers']
  readonly body: Uint8Array
  readonly truncated: boolean
}

type PinnedRequestOptions = Http.RequestOptions & {
  readonly devPinnedKey?: string
  readonly autoSelectFamily?: boolean
  readonly autoSelectFamilyAttemptTimeout?: number
}

const MAX_CONTENT_ENCODINGS = 3
const HAPPY_EYEBALLS_TIMEOUT_MS = 250

const toUint8Array = (chunks: readonly Buffer[], total: number): Uint8Array => {
  if (total === 0) return new Uint8Array()
  const [only] = chunks
  const combined = chunks.length === 1 && only !== undefined ? only : Buffer.concat(chunks, total)
  return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength)
}

let cachedHttpAgent: Http.Agent | undefined
let cachedHttpsAgent: Https.Agent | undefined

const attachPinnedKey = <T extends Http.Agent>(agent: T): T => {
  const baseGetName = agent.getName.bind(agent)
  agent.getName = (options: Parameters<Http.Agent['getName']>[0]) => {
    const pinned = (options as { readonly devPinnedKey?: string }).devPinnedKey ?? ''
    return `${baseGetName(options)}:${pinned}`
  }
  return agent
}

const pinnedAgent = (protocol: string): Http.Agent => {
  if (protocol === 'https:') {
    if (cachedHttpsAgent === undefined) {
      const httpsModule: typeof Https = process.getBuiltinModule('node:https')
      cachedHttpsAgent = attachPinnedKey(
        new httpsModule.Agent({
          keepAlive: true,
          maxSockets: 16,
          maxFreeSockets: 8,
          timeout: 15_000,
        })
      )
    }
    return cachedHttpsAgent
  }
  if (cachedHttpAgent === undefined) {
    const httpModule: typeof Http = process.getBuiltinModule('node:http')
    cachedHttpAgent = attachPinnedKey(
      new httpModule.Agent({
        keepAlive: true,
        maxSockets: 16,
        maxFreeSockets: 8,
        timeout: 15_000,
      })
    )
  }
  return cachedHttpAgent
}

const buildDecompressors = (
  header: string | string[] | undefined
):
  | { readonly kind: 'ok'; readonly transforms: readonly Transform[] }
  | { readonly kind: 'too-many' }
  | { readonly kind: 'unsupported'; readonly encoding: string } => {
  const raw = Array.isArray(header) ? header.join(',') : header
  if (raw === undefined || raw.trim() === '') return { kind: 'ok', transforms: [] }
  const tokens = raw
    .split(',')
    .map(part => part.trim().toLowerCase())
    .filter(part => part !== '' && part !== 'identity')
  if (tokens.length === 0) return { kind: 'ok', transforms: [] }
  if (tokens.length > MAX_CONTENT_ENCODINGS) return { kind: 'too-many' }
  const zlib: typeof Zlib = process.getBuiltinModule('node:zlib')
  const transforms: Transform[] = []
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index]
    if (token === 'gzip' || token === 'x-gzip') transforms.push(zlib.createGunzip())
    else if (token === 'deflate') transforms.push(zlib.createInflate())
    else if (token === 'br') transforms.push(zlib.createBrotliDecompress())
    else if (token === 'zstd') transforms.push(zlib.createZstdDecompress())
    else {
      for (const stream of transforms) stream.destroy()
      return { kind: 'unsupported', encoding: token ?? '' }
    }
  }
  return { kind: 'ok', transforms }
}

const singleRequest = (
  url: URL,
  addresses: readonly string[],
  maxBytes: number,
  signal: AbortSignal | undefined,
  autoSelectFamily: boolean
): Effect.Effect<RawResponse, WebNetworkError> =>
  Effect.callback<RawResponse, WebNetworkError>(resume => {
    const resolved = addresses.map(address => ({
      address,
      family: isIP(address) === 6 ? 6 : 4,
    }))
    const [primary] = resolved
    if (primary === undefined) {
      resume(Effect.fail(refuse('dns', hostHasNoAddressText(normalizedHost(url.hostname)))))
      return
    }
    const client: Pick<typeof Http, 'request'> = process.getBuiltinModule(
      url.protocol === 'https:' ? 'node:https' : 'node:http'
    )
    const pinnedKey = addresses.length === 1 ? primary.address : [...addresses].toSorted().join(',')
    const options: PinnedRequestOptions = {
      protocol: url.protocol,
      host: bracketless(url.hostname),
      port: url.port === '' ? undefined : Number(url.port),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: requestHeaders,
      agent: pinnedAgent(url.protocol),
      devPinnedKey: pinnedKey,
      autoSelectFamily,
      ...(autoSelectFamily ? { autoSelectFamilyAttemptTimeout: HAPPY_EYEBALLS_TIMEOUT_MS } : {}),
      signal,
      lookup: (_hostname, lookupOptions, callback) =>
        lookupOptions.all === true
          ? callback(null, resolved)
          : callback(null, primary.address, primary.family),
    }
    let request: Http.ClientRequest
    try {
      request = client.request(options)
    } catch (cause) {
      resume(
        Effect.fail(refuse('connection', `${url.origin} could not be read: ${errorText(cause)}`))
      )
      return Effect.void
    }
    let activeTransforms: readonly Transform[] = []
    let settled = false
    const destroyTransforms = () => {
      for (const stream of activeTransforms) stream.destroy()
    }
    const finish = (result: Effect.Effect<RawResponse, WebNetworkError>) => {
      if (settled) return
      settled = true
      resume(result)
    }
    request.on('error', cause => {
      destroyTransforms()
      finish(
        Effect.fail(
          refuse(
            'connection',
            `${url.origin} could not be read: ${cause instanceof Error && cause.name === 'AbortError' ? 'the read was cancelled' : errorText(cause)}`
          )
        )
      )
    })
    request.on('response', response => {
      const status = response.statusCode ?? 0
      if (redirectStatuses.has(status) && singleHeader(response.headers.location) !== undefined) {
        const rawLength = singleHeader(response.headers['content-length'])?.trim()
        const redirectResult = Effect.succeed({
          status,
          headers: response.headers,
          body: new Uint8Array(),
          truncated: false,
        })
        if (rawLength === '0') {
          response.on('error', () => finish(redirectResult))
          response.once('end', () => process.nextTick(() => finish(redirectResult)))
          response.once('close', () => finish(redirectResult))
          response.resume()
          return
        }
        response.destroy()
        finish(redirectResult)
        return
      }
      const built = buildDecompressors(response.headers['content-encoding'])
      if (built.kind === 'too-many') {
        response.destroy()
        finish(Effect.fail(refuse('limit', `${url.origin} returned too many content encodings`)))
        return
      }
      if (built.kind === 'unsupported') {
        response.destroy()
        finish(
          Effect.fail(
            refuse(
              'limit',
              `${url.origin} returned an unsupported content encoding: ${built.encoding}`
            )
          )
        )
        return
      }
      const { transforms } = built
      activeTransforms = transforms
      const chunks: Buffer[] = []
      let received = 0
      const maxCompressedBytes = Math.max(maxBytes * 2, 1024 * 1024)
      let truncated = false
      const complete = () =>
        finish(
          Effect.succeed({
            status,
            headers: response.headers,
            body: toUint8Array(chunks, received),
            truncated,
          })
        )
      const failBody = (cause: unknown) => {
        if (truncated) return
        response.destroy()
        destroyTransforms()
        finish(
          Effect.fail(
            refuse('connection', `${url.origin} body could not be read: ${errorText(cause)}`)
          )
        )
      }
      const enforceLayerCap = (stream: Readable) => {
        let layerBytes = 0
        stream.on('data', (rawChunk: Buffer) => {
          if (truncated || settled) return
          layerBytes += rawChunk.length
          if (layerBytes > maxCompressedBytes) {
            response.destroy()
            destroyTransforms()
            finish(
              Effect.fail(
                refuse('limit', `${url.origin} compressed response exceeded safe size limit`)
              )
            )
          }
        })
      }
      response.on('error', failBody)
      response.on('aborted', () => failBody(new Error('response was aborted')))
      response.on('close', () => {
        if (!settled && !truncated && !response.complete)
          failBody(new Error('response closed before completion'))
      })
      let output: Readable = response
      if (transforms.length > 0) {
        enforceLayerCap(response)
        let current: Readable = response
        for (let index = 0; index < transforms.length; index += 1) {
          const transform = transforms[index]
          if (transform === undefined) continue
          transform.on('error', failBody)
          current = current.pipe(transform)
          if (index < transforms.length - 1) enforceLayerCap(current)
        }
        output = current
      }
      output.on('data', (chunk: Buffer) => {
        if (truncated || settled) return
        const room = maxBytes - received
        if (chunk.length > room) {
          chunks.push(chunk.subarray(0, room))
          received += room
          truncated = true
          response.destroy()
          destroyTransforms()
          complete()
          return
        }
        chunks.push(chunk)
        received += chunk.length
      })
      output.on('end', complete)
    })
    request.end()
    return Effect.sync(() => {
      destroyTransforms()
      request.destroy()
    })
  })

const redirectStatuses = new Set([301, 302, 303, 307, 308])

const resolveLocation = (location: string, base: URL): URL | undefined => {
  try {
    return new URL(location, base)
  } catch {
    return undefined
  }
}

const normalizedContentType = (header: string | string[] | undefined): string | undefined => {
  if (header === undefined) return undefined
  const value = Array.isArray(header) ? header[0] : header
  return value?.split(';')[0]?.trim().toLowerCase() || undefined
}

const singleHeader = (header: string | string[] | undefined): string | undefined =>
  Array.isArray(header) ? header[0] : header

export type AddressResolver = (hostname: string) => Effect.Effect<string, WebNetworkError>

export interface FetchOptions {
  readonly limits?: FetchLimits
  readonly signal?: AbortSignal
  readonly resolve?: AddressResolver
}

const requestAnyAddress = Effect.fnUntraced(function* (
  url: URL,
  addresses: readonly string[],
  maxBytes: number,
  signal: AbortSignal | undefined
): Effect.fn.Return<RawResponse, WebNetworkError> {
  if (addresses.length === 0)
    return yield* refuse('dns', hostHasNoAddressText(normalizedHost(url.hostname)))
  const hasV4 = addresses.some(address => isIP(address) === 4)
  const hasV6 = addresses.some(address => isIP(address) === 6)
  if (hasV4 && hasV6) return yield* singleRequest(url, addresses, maxBytes, signal, true)
  let lastError: WebNetworkError | undefined
  for (const address of addresses) {
    const attempt = yield* Effect.result(singleRequest(url, [address], maxBytes, signal, false))
    if (attempt._tag === 'Success') return attempt.success
    lastError = attempt.failure
    if (signal?.aborted || attempt.failure.reason !== 'connection') return yield* attempt.failure
  }
  return yield* lastError ?? refuse('dns', hostHasNoAddressText(normalizedHost(url.hostname)))
})

export const fetchPublic = Effect.fnUntraced(function* (
  input: string,
  options: FetchOptions = {}
): Effect.fn.Return<FetchedResponse, WebNetworkError> {
  const { limits = defaultFetchLimits, signal, resolve } = options
  const resolveAll =
    resolve === undefined
      ? resolvePublicAddresses
      : (hostname: string) => Effect.map(resolve(hostname), address => [address])
  const requested = yield* validateUrl(input)
  let current = requested
  const redirects: string[] = []
  const deadline = Effect.fnUntraced(function* <A>(
    effect: Effect.Effect<A, WebNetworkError>
  ): Effect.fn.Return<A, WebNetworkError> {
    return yield* Effect.timeoutOrElse(effect, {
      duration: limits.timeout,
      orElse: () =>
        Effect.fail(
          refuse(
            'limit',
            `${requested.href} was not read within ${Duration.toSeconds(limits.timeout)} seconds`
          )
        ),
    })
  })
  return yield* deadline(
    Effect.gen(function* () {
      for (;;) {
        const addresses = yield* resolveAll(current.hostname)
        const response = yield* requestAnyAddress(current, addresses, limits.maxBytes, signal)
        const location = singleHeader(response.headers.location)
        if (redirectStatuses.has(response.status) && location !== undefined) {
          if (redirects.length >= limits.maxRedirects)
            return yield* refuse(
              'limit',
              `${requested.href} redirected more than ${limits.maxRedirects} times; the last target was ${location}`
            )
          const target = resolveLocation(location, current)
          if (target === undefined)
            return yield* refuse('response', `${current.href} redirected to an invalid location`)
          current = yield* validateUrl(target.href).pipe(
            Effect.mapError(error =>
              refuse(error.reason, `Redirect from ${current.href} refused: ${error.message}`)
            )
          )
          redirects.push(current.href)
          continue
        }
        return {
          requestedUrl: requested.href,
          finalUrl: current.href,
          status: response.status,
          contentType: normalizedContentType(response.headers['content-type']),
          body: response.body,
          truncated: response.truncated,
          redirects,
          charset: charsetOf(response.headers['content-type']),
        }
      }
    })
  )
})

const charsetOf = (header: string | string[] | undefined): string | undefined => {
  const value = singleHeader(header)
  const match = value?.match(/charset\s*=\s*"?([\w.:-]+)"?/i)
  return match?.[1]?.toLowerCase()
}
