import type * as Http from 'node:http'
import * as net from 'node:net'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Scope from 'effect/Scope'
import { errorText } from '../../core/error-text.ts'
import {
  resolvePublicAddresses,
  validateUrlSync,
  type DnsAddress,
  type DnsLookup,
} from '../network.ts'
import { fail } from './cdp.ts'
import type { BrowserError } from './error.ts'

const httpModule = (): typeof Http => process.getBuiltinModule('node:http')

export interface LoopbackProxy {
  readonly url: string
  readonly port: number
  readonly close: Effect.Effect<void>
}

export interface LoopbackProxyOptions {
  readonly lookup?: DnsLookup
  readonly resolveAddress?: (hostname: string) => Promise<readonly DnsAddress[]>
}

const HOP_BY_HOP_HEADERS = new Set([
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
])

const sendHttpError = (
  socket: net.Socket,
  status: 400 | 403 | 502,
  reason: string,
  message: string
): void => {
  if (socket.destroyed || !socket.writable) return
  const body = `${message}\n`
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
  )
}

const parseConnectTarget = (
  raw: string | undefined
): { readonly hostname: string; readonly port: number; readonly url: URL } | undefined => {
  if (raw === undefined || raw === '' || /[/?#@\s]/.test(raw)) return undefined
  try {
    const parsed = new URL(`https://${raw}`)
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return undefined
    const port = parsed.port === '' ? 443 : Number(parsed.port)
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined
    const validated = validateUrlSync(parsed.href)
    if (!validated.ok) return undefined
    return { hostname: validated.url.hostname, port, url: validated.url }
  } catch {
    return undefined
  }
}

const resolveTarget = async (
  hostname: string,
  options: LoopbackProxyOptions
): Promise<readonly DnsAddress[]> => {
  if (options.resolveAddress !== undefined) return options.resolveAddress(hostname)
  const exit = await Effect.runPromiseExit(resolvePublicAddresses(hostname, options.lookup))
  if (Exit.isSuccess(exit)) return exit.value
  throw Cause.squash(exit.cause)
}

const strippedHeaders = (raw: Http.IncomingHttpHeaders, host: string): Http.OutgoingHttpHeaders => {
  const headers: Http.OutgoingHttpHeaders = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower)) continue
    headers[key] = value
  }
  headers.host = host
  return headers
}

const createProxyServer = (options: LoopbackProxyOptions) => {
  const sockets = new Set<net.Socket>()
  const track = (socket: net.Socket): void => {
    sockets.add(socket)
    socket.once('close', () => {
      sockets.delete(socket)
    })
  }

  const http = httpModule()
  const server = http.createServer((request, response) => {
    const rawUrl = request.url ?? ''
    const validated = validateUrlSync(rawUrl)
    if (!validated.ok || validated.url.protocol !== 'http:') {
      response.writeHead(403, { 'content-type': 'text/plain', connection: 'close' })
      response.end(
        validated.ok
          ? `Only http proxy requests are supported; refused ${validated.url.protocol}\n`
          : `${validated.error.message}\n`
      )
      return
    }
    const targetUrl = validated.url
    const port = targetUrl.port === '' ? 80 : Number(targetUrl.port)
    void resolveTarget(targetUrl.hostname, options).then(
      addresses => {
        const target = addresses[0]
        if (target === undefined) {
          response.writeHead(403, { 'content-type': 'text/plain', connection: 'close' })
          response.end(`No public address resolved for ${targetUrl.hostname}\n`)
          return
        }
        if (response.destroyed) return
        const upstream = http.request(
          {
            hostname: target.address,
            family: target.family,
            port,
            method: request.method,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            headers: strippedHeaders(request.headers, targetUrl.host),
            setHost: false,
          },
          upstreamResponse => {
            if (response.destroyed) {
              upstreamResponse.destroy()
              return
            }
            response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
            upstreamResponse.pipe(response)
            upstreamResponse.once('error', () => response.destroy())
          }
        )
        upstream.once('error', cause => {
          if (response.headersSent) {
            response.destroy()
          } else {
            response.writeHead(502, { 'content-type': 'text/plain', connection: 'close' })
            response.end(`Proxy upstream failed: ${errorText(cause)}\n`)
          }
        })
        request.once('aborted', () => upstream.destroy())
        request.pipe(upstream)
      },
      (cause: unknown) => {
        if (response.destroyed) return
        response.writeHead(403, { 'content-type': 'text/plain', connection: 'close' })
        response.end(`Refused proxy destination: ${errorText(cause)}\n`)
      }
    )
  })

  server.on('connection', socket => {
    track(socket)
  })

  server.on('connect', (request, clientSocket, head) => {
    const socket = clientSocket as net.Socket
    track(socket)
    socket.on('error', () => socket.destroy())
    const target = parseConnectTarget(request.url)
    if (target === undefined) {
      sendHttpError(socket, 403, 'Forbidden', `Refused CONNECT target: ${request.url ?? ''}`)
      return
    }
    void resolveTarget(target.hostname, options).then(
      addresses => {
        const chosen = addresses[0]
        if (chosen === undefined) {
          sendHttpError(socket, 403, 'Forbidden', `No public address for ${target.hostname}`)
          return
        }
        if (socket.destroyed) return
        const upstream = net.connect({
          host: chosen.address,
          family: chosen.family,
          port: target.port,
        })
        track(upstream)
        upstream.setTimeout(UPSTREAM_CONNECT_TIMEOUT_MS, () => {
          if (!connected) {
            sendHttpError(socket, 502, 'Bad Gateway', 'Upstream connection timed out')
            upstream.destroy()
            socket.destroy()
          }
        })
        let connected = false
        upstream.once('connect', () => {
          connected = true
          upstream.setTimeout(0)
          if (socket.destroyed) {
            upstream.destroy()
            return
          }
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (head.byteLength > 0) upstream.write(head)
          socket.pipe(upstream)
          upstream.pipe(socket)
        })
        upstream.on('error', cause => {
          if (!connected) {
            sendHttpError(socket, 502, 'Bad Gateway', `Upstream failed: ${errorText(cause)}`)
          }
          upstream.destroy()
          socket.destroy()
        })
        socket.once('close', () => upstream.destroy())
        upstream.once('close', () => socket.destroy())
      },
      (cause: unknown) => {
        sendHttpError(socket, 403, 'Forbidden', `Refused CONNECT target: ${errorText(cause)}`)
      }
    )
  })

  return { server, sockets }
}

const UPSTREAM_CONNECT_TIMEOUT_MS = 15_000

const closeServer = (server: Http.Server, sockets: Set<net.Socket>): Effect.Effect<void> =>
  Effect.callback<void>(resume => {
    for (const socket of sockets) socket.destroy()
    server.closeIdleConnections?.()
    server.closeAllConnections?.()
    if (!server.listening) {
      resume(Effect.void)
      return
    }
    server.close(() => resume(Effect.void))
  })

export const startLoopbackProxy = (
  options: LoopbackProxyOptions = {}
): Effect.Effect<LoopbackProxy, BrowserError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.callback<{ server: Http.Server; sockets: Set<net.Socket>; port: number }, BrowserError>(
      resume => {
        const { server, sockets } = createProxyServer(options)
        const onError = (cause: unknown) =>
          resume(
            Effect.fail(
              fail('launch', `Could not start loopback Chrome proxy: ${errorText(cause)}`)
            )
          )
        server.once('error', onError)
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', onError)
          const address = server.address()
          if (address === null || typeof address === 'string') {
            server.close()
            resume(Effect.fail(fail('launch', 'Loopback Chrome proxy received no TCP port')))
            return
          }
          resume(Effect.succeed({ server, sockets, port: address.port }))
        })
      }
    ),
    ({ server, sockets }) => closeServer(server, sockets)
  ).pipe(
    Effect.map(({ server, sockets, port }) => ({
      url: `http://127.0.0.1:${port}`,
      port,
      close: closeServer(server, sockets),
    }))
  )
