import type { Readable, Writable } from 'node:stream'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schema from 'effect/Schema'
import { errorText } from '../../core/error-text.ts'

export class BrowserError extends Schema.TaggedError<
  BrowserError,
  { readonly brand: unique symbol }
>()('BrowserError', {
  reason: Schema.Literals(['launch', 'protocol', 'navigation', 'timeout', 'shutdown']),
  message: Schema.String,
}) {}

export interface RenderedPage {
  readonly finalUrl: string
  readonly title: string
  readonly html: string
  readonly htmlTruncated: boolean
  readonly status: number | undefined
  readonly blockedRequests: number
}

export const fail = (reason: BrowserError['reason'], message: string) =>
  new BrowserError({ reason, message })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

interface CdpMessage {
  readonly id?: number
  readonly sessionId?: string
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string }
}

const parseCdpMessage = (raw: string): CdpMessage | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const { id, sessionId, method, params, result, error } = parsed
  if (id !== undefined && !isFiniteNumber(id)) return undefined
  if (sessionId !== undefined && typeof sessionId !== 'string') return undefined
  if (method !== undefined && typeof method !== 'string') return undefined
  let parsedError: { readonly code: number; readonly message: string } | undefined
  if (error !== undefined) {
    if (!isRecord(error) || !isFiniteNumber(error.code) || typeof error.message !== 'string')
      return undefined
    parsedError = { code: error.code, message: error.message }
  }
  return {
    ...(id === undefined ? {} : { id }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(method === undefined ? {} : { method }),
    ...(params === undefined ? {} : { params }),
    ...(result === undefined ? {} : { result }),
    ...(parsedError === undefined ? {} : { error: parsedError }),
  }
}

export interface CdpEvent {
  readonly method: string
  readonly sessionId: string | undefined
  readonly params: unknown
}

export interface CdpClient {
  send(method: string, params?: unknown, sessionId?: string): Effect.Effect<unknown, BrowserError>
  readonly post?: (method: string, params?: unknown, sessionId?: string) => void
  subscribe(listener: (event: CdpEvent) => void): () => void
  readonly closed: Deferred.Deferred<void, BrowserError>
}

const MAX_CDP_MESSAGE_BYTES = 64 * 1024 * 1024

const chromeConnectionFailedText = (cause: unknown): string =>
  `Chrome connection failed: ${errorText(cause)}`

export const makeCdpClient = Effect.fnUntraced(function* (
  input: Readable,
  output: Writable
): Effect.fn.Return<CdpClient> {
  const closed = yield* Deferred.make<void, BrowserError>()
  const pending = new Map<number, (result: Exit.Exit<unknown, BrowserError>) => void>()
  const listeners = new Set<(event: CdpEvent) => void>()
  let nextId = 0
  let pendingChunks: Buffer[] = []
  let pendingBytes = 0
  const settleAll = (error: BrowserError) => {
    for (const resume of pending.values()) resume(Exit.fail(error))
    pending.clear()
    Deferred.doneUnsafe(closed, Exit.fail(error))
  }
  const dispatch = (message: CdpMessage) => {
    if (message.id !== undefined) {
      const resume = pending.get(message.id)
      if (resume === undefined) return
      pending.delete(message.id)
      resume(
        message.error === undefined
          ? Exit.succeed(message.result)
          : Exit.fail(fail('protocol', `${message.error.message} (${message.error.code})`))
      )
      return
    }
    if (message.method === undefined) return
    const event: CdpEvent = {
      method: message.method,
      sessionId: message.sessionId,
      params: message.params,
    }
    for (const listener of listeners) listener(event)
  }
  input.on('data', (rawChunk: Buffer | string) => {
    const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk, 'utf8') : rawChunk
    let offset = 0
    let separator = chunk.indexOf(0, offset)
    while (separator !== -1) {
      const sliceLength = separator - offset
      if (pendingBytes + sliceLength > MAX_CDP_MESSAGE_BYTES) {
        pendingChunks = []
        pendingBytes = 0
        settleAll(fail('protocol', 'Chrome connection closed: oversized DevTools message'))
        input.destroy()
        return
      }
      const slice = chunk.subarray(offset, separator)
      let raw: string
      if (pendingChunks.length === 0) raw = slice.toString('utf8')
      else {
        pendingChunks.push(slice)
        raw = Buffer.concat(pendingChunks, pendingBytes + sliceLength).toString('utf8')
        pendingChunks = []
        pendingBytes = 0
      }
      const decoded = parseCdpMessage(raw)
      if (decoded !== undefined) dispatch(decoded)
      offset = separator + 1
      separator = chunk.indexOf(0, offset)
    }
    if (offset < chunk.length) {
      const tail = chunk.subarray(offset)
      if (pendingBytes + tail.length > MAX_CDP_MESSAGE_BYTES) {
        pendingChunks = []
        pendingBytes = 0
        settleAll(fail('protocol', 'Chrome connection closed: oversized DevTools message'))
        input.destroy()
        return
      }
      pendingChunks.push(tail)
      pendingBytes += tail.length
    }
  })
  input.on('end', () => settleAll(fail('shutdown', 'Chrome closed its DevTools connection')))
  input.on('close', () => settleAll(fail('shutdown', 'Chrome closed its DevTools connection')))
  input.on('error', cause => settleAll(fail('protocol', chromeConnectionFailedText(cause))))
  output.on('error', cause => settleAll(fail('protocol', chromeConnectionFailedText(cause))))
  const writeFrame = (id: number, method: string, params: unknown, sessionId?: string): void => {
    output.write(
      `${JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`
    )
  }
  return {
    closed,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    post(method, params = {}, sessionId) {
      if (Deferred.isDoneUnsafe(closed)) return
      nextId += 1
      writeFrame(nextId, method, params, sessionId)
    },
    send: (method, params = {}, sessionId) =>
      Effect.callback<unknown, BrowserError>(resume => {
        if (Deferred.isDoneUnsafe(closed)) {
          resume(Effect.fail(fail('shutdown', `Chrome connection closed before ${method}`)))
          return
        }
        nextId += 1
        const id = nextId
        pending.set(id, exit => resume(exit))
        writeFrame(id, method, params, sessionId)
        return Effect.sync(() => {
          pending.delete(id)
        })
      }),
  }
})

export interface PausedRequest {
  readonly requestId: string
  readonly frameId: string | undefined
  readonly resourceType: string | undefined
  readonly url: string
}

export interface AttachedEvent {
  readonly sessionId: string
  readonly waitingForDebugger: boolean
  readonly targetId: string
  readonly targetType: string
}

export interface PageSnapshot {
  readonly url: string
  readonly title: string
  readonly html: string
  readonly truncated: boolean
}

const protocolError = (detail: string): BrowserError =>
  fail('protocol', `Invalid Chrome reply: ${detail}`)

export const decodeCreated = (
  value: unknown
): Effect.Effect<{ readonly targetId: string }, BrowserError> =>
  isRecord(value) && typeof value.targetId === 'string'
    ? Effect.succeed({ targetId: value.targetId })
    : Effect.fail(protocolError('missing targetId'))

export const decodeAttached = (
  value: unknown
): Effect.Effect<{ readonly sessionId: string }, BrowserError> =>
  isRecord(value) && typeof value.sessionId === 'string'
    ? Effect.succeed({ sessionId: value.sessionId })
    : Effect.fail(protocolError('missing sessionId'))

export const decodeNavigateResult = (
  value: unknown
): Effect.Effect<{ readonly errorText: string | undefined }, BrowserError> => {
  if (!isRecord(value)) return Effect.fail(protocolError('expected navigation object'))
  if (value.errorText !== undefined && typeof value.errorText !== 'string')
    return Effect.fail(protocolError('invalid errorText'))
  return Effect.succeed({ errorText: value.errorText })
}

export const decodeEvaluatedValue = (value: unknown): Effect.Effect<unknown, BrowserError> =>
  isRecord(value) && isRecord(value.result)
    ? Effect.succeed(value.result.value)
    : Effect.fail(protocolError('missing evaluation result'))

const parsePageSnapshot = (value: unknown): PageSnapshot | undefined => {
  if (!isRecord(value)) return undefined
  if (
    typeof value.url !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.html !== 'string' ||
    typeof value.truncated !== 'boolean'
  )
    return undefined
  return {
    url: value.url,
    title: value.title,
    html: value.html,
    truncated: value.truncated,
  }
}

export const decodePageSnapshot = (value: unknown): Effect.Effect<PageSnapshot, BrowserError> => {
  const parsed = parsePageSnapshot(value)
  return parsed === undefined
    ? Effect.fail(protocolError('invalid page snapshot'))
    : Effect.succeed(parsed)
}

export const parsePausedRequest = (value: unknown): PausedRequest | undefined => {
  if (!isRecord(value) || typeof value.requestId !== 'string' || !isRecord(value.request))
    return undefined
  if (typeof value.request.url !== 'string') return undefined
  const { frameId, resourceType } = value
  if (frameId !== undefined && typeof frameId !== 'string') return undefined
  if (resourceType !== undefined && typeof resourceType !== 'string') return undefined
  return { requestId: value.requestId, frameId, resourceType, url: value.request.url }
}

export const parseAttachedEvent = (value: unknown): AttachedEvent | undefined => {
  if (
    !isRecord(value) ||
    typeof value.sessionId !== 'string' ||
    typeof value.waitingForDebugger !== 'boolean' ||
    !isRecord(value.targetInfo) ||
    typeof value.targetInfo.targetId !== 'string' ||
    typeof value.targetInfo.type !== 'string'
  )
    return undefined
  return {
    sessionId: value.sessionId,
    waitingForDebugger: value.waitingForDebugger,
    targetId: value.targetInfo.targetId,
    targetType: value.targetInfo.type,
  }
}

export const parseStringField = (value: unknown, key: string): string | undefined => {
  if (!isRecord(value)) return undefined
  const field = value[key]
  return typeof field === 'string' ? field : undefined
}

export const parseResponseReceived = (
  value: unknown
):
  | { readonly type: string; readonly frameId: string | undefined; readonly status: number }
  | undefined => {
  if (
    !isRecord(value) ||
    typeof value.type !== 'string' ||
    !isRecord(value.response) ||
    !isFiniteNumber(value.response.status) ||
    typeof value.response.url !== 'string'
  )
    return undefined
  if (value.frameId !== undefined && typeof value.frameId !== 'string') return undefined
  return { type: value.type, frameId: value.frameId, status: value.response.status }
}

const MAX_TITLE_CHARS = 4096
const MAX_URL_CHARS = 32 * 1024

export const snapshotScript = (maxHtmlChars: number): string =>
  `(() => { const html = document.documentElement ? document.documentElement.outerHTML : ""; return { url: location.href.slice(0, ${MAX_URL_CHARS}), title: document.title.slice(0, ${MAX_TITLE_CHARS}), html: html.slice(0, ${maxHtmlChars}), truncated: html.length > ${maxHtmlChars} } })()`

export const staticSnapshotScript = (maxHtmlChars: number): string =>
  `(() => { if (document.scripts.length > 0 || window.frames.length > 0 || document.querySelector('script, meta[http-equiv="refresh" i]') !== null || document.body?.hasAttribute('onload') === true) return null; const html = document.documentElement ? document.documentElement.outerHTML : ""; return { url: location.href.slice(0, ${MAX_URL_CHARS}), title: document.title.slice(0, ${MAX_TITLE_CHARS}), html: html.slice(0, ${maxHtmlChars}), truncated: html.length > ${maxHtmlChars} } })()`

const disabledConstructor = (name: string): string =>
  `Object.defineProperty(globalThis, ${JSON.stringify(name)}, { configurable: false, writable: false, value: function ${name}() { throw new DOMException(${JSON.stringify(`${name} is disabled in browser reads`)}, "SecurityError") } })`

export const DISABLED_WORKER_CHANNELS_SCRIPT = ['WebSocket', 'RTCPeerConnection', 'WebTransport']
  .map(disabledConstructor)
  .join(';')

export const DISABLED_PAGE_CHANNELS_SCRIPT = [
  DISABLED_WORKER_CHANNELS_SCRIPT,
  disabledConstructor('webkitRTCPeerConnection'),
  disabledConstructor('SharedWorker'),
  'Object.defineProperty(Navigator.prototype, "serviceWorker", { configurable: false, get() { return undefined } })',
].join(';')

export const FETCH_PATTERNS = { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }
export const NETWORK_ENABLE_PARAMS = {
  maxTotalBufferSize: 0,
  maxResourceBufferSize: 0,
  maxPostDataSize: 0,
}
export const WORKER_TARGETS = new Set(['worker', 'shared_worker', 'service_worker'])
export const SKIPPED_RESOURCE_TYPES = new Set(['Font', 'Image', 'Media', 'Manifest', 'Ping'])
