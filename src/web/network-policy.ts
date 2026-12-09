import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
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

const DNS_TIMEOUT = Duration.seconds(10)

export type LookupAll = (hostname: string) => Promise<readonly { readonly address: string }[]>

export type AddressResolver = (hostname: string) => Effect.Effect<string, WebNetworkError>

export const hostHasNoAddressText = (host: string): string => `${host} has no address`

export const makeAddressesResolver =
  (lookupAll: LookupAll) =>
  (hostname: string): Effect.Effect<readonly string[], WebNetworkError> =>
    Effect.suspend(() => {
      const host = normalizedHost(hostname)
      if (isIP(host) !== 0)
        return isPublicAddress(host)
          ? Effect.succeed([host])
          : Effect.fail(refuseNetwork('destination', `Non-public address refused: ${host}`))
      return Effect.tryPromise({
        try: () => lookupAll(host),
        catch: cause => refuseNetwork('dns', `${host} could not be resolved: ${errorText(cause)}`),
      }).pipe(
        Effect.timeoutOrElse({
          duration: DNS_TIMEOUT,
          orElse: () =>
            Effect.fail(refuseNetwork('dns', `${host} did not resolve within 10 seconds`)),
        }),
        Effect.flatMap(answers => {
          if (answers.length === 0)
            return Effect.fail(refuseNetwork('dns', hostHasNoAddressText(host)))
          const blocked = answers.filter(answer => !isPublicAddress(answer.address))
          if (blocked.length > 0)
            return Effect.fail(
              refuseNetwork(
                'destination',
                `${host} resolves to a non-public address (${blocked.map(answer => answer.address).join(', ')}); refused before connecting`
              )
            )
          const unique = [...new Set(answers.map(answer => answer.address))]
          return unique.length === 0
            ? Effect.fail(refuseNetwork('dns', hostHasNoAddressText(host)))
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
          ? Effect.fail(refuseNetwork('dns', hostHasNoAddressText(normalizedHost(hostname))))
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
        ? Effect.fail(refuseNetwork('dns', hostHasNoAddressText(normalizedHost(hostname))))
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
