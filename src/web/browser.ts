import { spawn, type ChildProcess } from 'node:child_process'
import { userInfo } from 'node:os'
import { resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import { errorText } from '../core/error-text.ts'
import {
  observeFamily,
  processInfo,
  processTable,
  type ObservedProcess,
} from '../core/process-family.ts'
import type { WebNetworkError } from './network.ts'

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

const fail = (reason: BrowserError['reason'], message: string) =>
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

const makeCdpClient = Effect.fnUntraced(function* (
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

export interface ChromeLaunch {
  readonly executable: string
  readonly userDataDir: string
  readonly extraArguments?: readonly string[]
  readonly shutdownGrace?: Duration.Duration
  readonly descendantSettle?: Duration.Duration
}

const chromeArguments = (launch: ChromeLaunch): readonly string[] => [
  '--headless=new',
  '--remote-debugging-pipe',
  `--user-data-dir=${launch.userDataDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-mode',
  '--disable-background-networking',
  '--disable-client-side-phishing-detection',
  '--disable-sync',
  '--disable-extensions',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-domain-reliability',
  '--disable-breakpad',
  '--disable-crash-reporter',
  '--disable-hang-monitor',
  '--disable-prompt-on-repost',
  '--metrics-recording-only',
  '--no-pings',
  '--no-service-autorun',
  '--proxy-server=direct://',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-gpu',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,AudioServiceOutOfProcess',
  '--disk-cache-size=67108864',
  '--js-flags=--max-old-space-size=512',
  '--mute-audio',
  '--hide-scrollbars',
  '--window-size=1280,2000',
  ...(launch.extraArguments ?? []),
  'about:blank',
]

export interface Browser {
  readonly cdp: CdpClient
  readonly pid: number
}

const accountHome = (): string | undefined => {
  try {
    return userInfo().homedir
  } catch {
    return undefined
  }
}

const chromeEnvironment = (): NodeJS.ProcessEnv => {
  const home = accountHome()
  return { ...process.env, DISPLAY: undefined, ...(home === undefined ? {} : { HOME: home }) }
}

const LAUNCH_TIMEOUT = Duration.seconds(35)
const EXIT_GRACE = Duration.seconds(5)
const DESCENDANT_SETTLE = Duration.seconds(10)
const SETTLE_INITIAL_INTERVAL = Duration.millis(20)
const SETTLE_INTERVAL = Duration.millis(200)

const waitForExit = (child: ChildProcess): Effect.Effect<void> =>
  Effect.callback<void>(resume => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resume(Effect.void)
      return Effect.void
    }
    const onExit = () => resume(Effect.void)
    child.once('exit', onExit)
    return Effect.sync(() => child.removeListener('exit', onExit))
  })

interface ChromeFamily {
  readonly root: ObservedProcess | undefined
  known: readonly ObservedProcess[]
}

export type BrowserShutdown =
  | { readonly kind: 'settled' }
  | { readonly kind: 'unobserved'; readonly message: string }

const shutdown = Effect.fnUntraced(function* (
  child: ChildProcess,
  cdp: CdpClient,
  toChrome: Writable,
  fromChrome: Readable,
  family: ChromeFamily,
  timings: {
    readonly shutdownGrace?: Duration.Duration
    readonly descendantSettle?: Duration.Duration
  }
): Effect.fn.Return<BrowserShutdown> {
  const exitGrace = timings.shutdownGrace ?? EXIT_GRACE
  const descendantSettle = timings.descendantSettle ?? DESCENDANT_SETTLE
  const settleHardCap = Duration.times(descendantSettle, 2)
  if (!Deferred.isDoneUnsafe(cdp.closed))
    yield* Effect.ignore(Effect.timeout(cdp.send('Browser.close'), Duration.seconds(2)))
  yield* Effect.sync(() => {
    toChrome.destroy()
    fromChrome.destroy()
  })
  const exited = yield* Effect.timeoutOption(waitForExit(child), exitGrace)
  if (exited._tag === 'None') {
    yield* Effect.sync(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
    })
    yield* Effect.ignore(Effect.timeout(waitForExit(child), exitGrace))
  }
  const { pid } = child
  if (pid === undefined) return { kind: 'settled' }
  const sweep = Effect.gen(function* () {
    const rootExited = child.exitCode !== null || child.signalCode !== null
    if (family.root === undefined) {
      const table = yield* processTable
      return table.filter(item => item.group === pid).length
    }
    const observed = yield* observeFamily(
      { pid, root: family.root, known: family.known, reported: undefined },
      { rootExited, report: () => Effect.void }
    )
    family.known = observed.known.flatMap(item =>
      item.birth === undefined ? [] : [{ ...item, birth: item.birth }]
    )
    for (const item of family.known) {
      if (item.pid === process.pid) continue
      yield* Effect.ignore(Effect.try(() => process.kill(item.pid, 'SIGKILL')))
    }
    return family.known.length
  })
  const settled = yield* Effect.exit(
    Effect.timeout(
      Effect.repeat(sweep, {
        schedule: Schedule.exponential(SETTLE_INITIAL_INTERVAL, 2).pipe(
          Schedule.modifyDelay(({ duration }) =>
            Effect.succeed(Duration.min(duration, SETTLE_INTERVAL))
          ),
          Schedule.upTo({ duration: descendantSettle })
        ),
        until: remaining => remaining === 0,
      }),
      settleHardCap
    )
  )
  if (Exit.isSuccess(settled) && settled.value === 0) return { kind: 'settled' }
  return {
    kind: 'unobserved',
    message: `Could not verify Chrome helpers stopped: ${Exit.isSuccess(settled) ? `${settled.value} still running after ${Duration.toSeconds(descendantSettle)} seconds` : errorText(settled.cause)}`,
  }
})

const pendingShutdowns = new Map<string, Effect.Effect<BrowserShutdown>>()

export const retryChromeShutdown = (userDataDir: string): Effect.Effect<BrowserShutdown> =>
  Effect.suspend(
    () => pendingShutdowns.get(resolve(userDataDir)) ?? Effect.succeed({ kind: 'settled' })
  )

const chromeStartFailedText = (cause: unknown): string =>
  `Chrome could not be started: ${errorText(cause)}`

export const launchChrome = (
  launch: ChromeLaunch,
  onShutdown: (outcome: BrowserShutdown) => void = () => {}
): Effect.Effect<Browser, BrowserError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const child = yield* Effect.try({
        try: () =>
          spawn(launch.executable, [...chromeArguments(launch)], {
            stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
            detached: true,
            env: chromeEnvironment(),
          }),
        catch: cause => fail('launch', chromeStartFailedText(cause)),
      })
      const spawned = yield* Effect.callback<void, BrowserError>(resume => {
        const onSpawn = () => resume(Effect.void)
        const onError = (cause: unknown) =>
          resume(Effect.fail(fail('launch', chromeStartFailedText(cause))))
        child.once('spawn', onSpawn)
        child.once('error', onError)
        return Effect.sync(() => {
          child.removeListener('spawn', onSpawn)
          child.removeListener('error', onError)
        })
      }).pipe(Effect.exit)
      if (Exit.isFailure(spawned)) return yield* Effect.failCause(spawned.cause)
      const [, , , toChrome, fromChrome] = child.stdio
      if (!(toChrome instanceof Writable) || !(fromChrome instanceof Readable)) {
        child.kill('SIGKILL')
        return yield* fail('launch', 'Could not connect to Chrome DevTools')
      }
      const { pid } = child
      if (pid === undefined) return yield* fail('launch', 'Chrome reported no process id')
      const root = yield* processInfo(pid).pipe(Effect.orElseSucceed(() => undefined))
      const family: ChromeFamily = { root, known: [] }
      const cdp = yield* makeCdpClient(fromChrome, toChrome)
      const closing = yield* Semaphore.make(1)
      const key = resolve(launch.userDataDir)
      let settled = false
      const close: Effect.Effect<BrowserShutdown> = closing
        .withPermits(1)(
          Effect.suspend(() =>
            settled
              ? Effect.succeed({ kind: 'settled' } as const)
              : shutdown(child, cdp, toChrome, fromChrome, family, launch).pipe(
                  Effect.tap(outcome =>
                    Effect.sync(() => {
                      settled = outcome.kind === 'settled'
                      if (settled) pendingShutdowns.delete(key)
                      else pendingShutdowns.set(key, close)
                      onShutdown(outcome)
                    })
                  )
                )
          )
        )
        .pipe(Effect.uninterruptible)
      yield* Effect.timeoutOrElse(cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }), {
        duration: LAUNCH_TIMEOUT,
        orElse: () =>
          Effect.fail(
            fail(
              'launch',
              `Chrome did not answer within ${Duration.toSeconds(LAUNCH_TIMEOUT)} seconds`
            )
          ),
      }).pipe(Effect.tapError(() => close))
      return { browser: { cdp, pid } satisfies Browser, close }
    }),
    ({ close }) => close
  ).pipe(Effect.map(({ browser }) => browser))

export type SyncAdmission = 'admitted' | 'refused' | 'async'

export interface SubrequestPolicy {
  admit(url: string): Effect.Effect<void, WebNetworkError>
  readonly admitSync?: (url: string) => SyncAdmission
  readonly forRender?: () => SubrequestPolicy
}

export interface RenderOptions {
  readonly timeout: Duration.Duration
  readonly maxHtmlChars: number
}

export interface RenderHostOptions {
  readonly prewarm?: boolean
}

export interface RenderHost {
  render(url: string, options: RenderOptions): Effect.Effect<RenderedPage, BrowserError>
  readonly active: () => number
}

interface PausedRequest {
  readonly requestId: string
  readonly frameId: string | undefined
  readonly resourceType: string | undefined
  readonly url: string
}

interface AttachedEvent {
  readonly sessionId: string
  readonly waitingForDebugger: boolean
  readonly targetId: string
  readonly targetType: string
}

interface PageSnapshot {
  readonly url: string
  readonly title: string
  readonly html: string
  readonly truncated: boolean
}

const protocolError = (detail: string): BrowserError =>
  fail('protocol', `Invalid Chrome reply: ${detail}`)

const decodeCreated = (
  value: unknown
): Effect.Effect<{ readonly targetId: string }, BrowserError> =>
  isRecord(value) && typeof value.targetId === 'string'
    ? Effect.succeed({ targetId: value.targetId })
    : Effect.fail(protocolError('missing targetId'))

const decodeAttached = (
  value: unknown
): Effect.Effect<{ readonly sessionId: string }, BrowserError> =>
  isRecord(value) && typeof value.sessionId === 'string'
    ? Effect.succeed({ sessionId: value.sessionId })
    : Effect.fail(protocolError('missing sessionId'))

const decodeNavigateResult = (
  value: unknown
): Effect.Effect<{ readonly errorText: string | undefined }, BrowserError> => {
  if (!isRecord(value)) return Effect.fail(protocolError('expected navigation object'))
  if (value.errorText !== undefined && typeof value.errorText !== 'string')
    return Effect.fail(protocolError('invalid errorText'))
  return Effect.succeed({ errorText: value.errorText })
}

const decodeEvaluatedValue = (value: unknown): Effect.Effect<unknown, BrowserError> =>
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

const decodePageSnapshot = (value: unknown): Effect.Effect<PageSnapshot, BrowserError> => {
  const parsed = parsePageSnapshot(value)
  return parsed === undefined
    ? Effect.fail(protocolError('invalid page snapshot'))
    : Effect.succeed(parsed)
}

const parsePausedRequest = (value: unknown): PausedRequest | undefined => {
  if (!isRecord(value) || typeof value.requestId !== 'string' || !isRecord(value.request))
    return undefined
  if (typeof value.request.url !== 'string') return undefined
  const { frameId, resourceType } = value
  if (frameId !== undefined && typeof frameId !== 'string') return undefined
  if (resourceType !== undefined && typeof resourceType !== 'string') return undefined
  return { requestId: value.requestId, frameId, resourceType, url: value.request.url }
}

const parseAttachedEvent = (value: unknown): AttachedEvent | undefined => {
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

const parseStringField = (value: unknown, key: string): string | undefined => {
  if (!isRecord(value)) return undefined
  const field = value[key]
  return typeof field === 'string' ? field : undefined
}

const parseResponseReceived = (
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
const snapshotScript = (maxHtmlChars: number): string =>
  `(() => { const html = document.documentElement ? document.documentElement.outerHTML : ""; return { url: location.href.slice(0, ${MAX_URL_CHARS}), title: document.title.slice(0, ${MAX_TITLE_CHARS}), html: html.slice(0, ${maxHtmlChars}), truncated: html.length > ${maxHtmlChars} } })()`

const staticSnapshotScript = (maxHtmlChars: number): string =>
  `(() => { if (document.scripts.length > 0 || window.frames.length > 0 || document.querySelector('script, meta[http-equiv="refresh" i]') !== null || document.body?.hasAttribute('onload') === true) return null; const html = document.documentElement ? document.documentElement.outerHTML : ""; return { url: location.href.slice(0, ${MAX_URL_CHARS}), title: document.title.slice(0, ${MAX_TITLE_CHARS}), html: html.slice(0, ${maxHtmlChars}), truncated: html.length > ${maxHtmlChars} } })()`

const disabledConstructor = (name: string): string =>
  `Object.defineProperty(globalThis, ${JSON.stringify(name)}, { configurable: false, writable: false, value: function ${name}() { throw new DOMException(${JSON.stringify(`${name} is disabled in browser reads`)}, "SecurityError") } })`

const DISABLED_WORKER_CHANNELS_SCRIPT = ['WebSocket', 'RTCPeerConnection', 'WebTransport']
  .map(disabledConstructor)
  .join(';')

const DISABLED_PAGE_CHANNELS_SCRIPT = [
  DISABLED_WORKER_CHANNELS_SCRIPT,
  disabledConstructor('webkitRTCPeerConnection'),
  disabledConstructor('SharedWorker'),
  'Object.defineProperty(Navigator.prototype, "serviceWorker", { configurable: false, get() { return undefined } })',
].join(';')
const FETCH_PATTERNS = { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }
const NETWORK_ENABLE_PARAMS = {
  maxTotalBufferSize: 0,
  maxResourceBufferSize: 0,
  maxPostDataSize: 0,
}
const WORKER_TARGETS = new Set(['worker', 'shared_worker', 'service_worker'])
const SKIPPED_RESOURCE_TYPES = new Set(['Font', 'Image', 'Media', 'Manifest', 'Ping'])

const SETTLE_QUIET_MS = 40
const SETTLE_MAX_MS = 750
const TEARDOWN_SETTLE = Duration.seconds(2)
const ATTRIBUTION_BUDGET = Duration.millis(500)
const TOMBSTONE_GRACE = Duration.seconds(2)

type RenderPhase = 'active' | 'closing' | 'closed'

interface PreparedTarget {
  readonly targetId: string
  readonly sessionId: string
}

interface OwnedRender {
  readonly key: number
  readonly policy: SubrequestPolicy
  readonly targets: Set<string>
  readonly sessions: Set<string>
  readonly pageSessions: Set<string>
  readonly frames: Set<string>
  readonly outstanding: Map<string, string | undefined>
  readonly inFlightNetwork: Set<string>
  readonly activityListeners: Set<() => void>
  readonly loaded: Deferred.Deferred<void>
  readonly detached: Deferred.Deferred<void>
  targetId: string | undefined
  main: { readonly sessionId: string } | undefined
  navigating: boolean
  pendingAttaches: number
  blocked: number
  status: number | undefined
  phase: RenderPhase
}

const isQuiet = (owner: OwnedRender): boolean =>
  owner.outstanding.size === 0 && owner.inFlightNetwork.size === 0 && owner.pendingAttaches === 0

const notifyActivity = (owner: OwnedRender): void => {
  for (const listener of owner.activityListeners) listener()
}

const awaitSettled = (owner: OwnedRender): Effect.Effect<void> =>
  Effect.callback<void>(resume => {
    let settled = false
    let quietTimer: ReturnType<typeof setTimeout> | undefined
    let maxTimer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      if (settled) return
      settled = true
      if (quietTimer !== undefined) clearTimeout(quietTimer)
      if (maxTimer !== undefined) clearTimeout(maxTimer)
      owner.activityListeners.delete(reschedule)
      resume(Effect.void)
    }
    const reschedule = () => {
      if (settled) return
      if (quietTimer !== undefined) {
        clearTimeout(quietTimer)
        quietTimer = undefined
      }
      if (isQuiet(owner)) quietTimer = setTimeout(finish, SETTLE_QUIET_MS)
    }
    owner.activityListeners.add(reschedule)
    maxTimer = setTimeout(finish, SETTLE_MAX_MS)
    reschedule()
    return Effect.sync(() => {
      settled = true
      if (quietTimer !== undefined) clearTimeout(quietTimer)
      if (maxTimer !== undefined) clearTimeout(maxTimer)
      owner.activityListeners.delete(reschedule)
    })
  })

export const makeRenderHost = Effect.fnUntraced(function* (
  browser: Browser,
  policy: SubrequestPolicy,
  hostOptions: RenderHostOptions = {}
): Effect.fn.Return<RenderHost, BrowserError, Scope.Scope> {
  const { cdp } = browser
  const prewarm = hostOptions.prewarm === true
  const hostScope = yield* Effect.scope
  const handlers = yield* Scope.make()
  const runFork = Effect.runForkWith(yield* Effect.context<never>())
  const runEvent = (effect: Effect.Effect<void, BrowserError>) =>
    runFork(Effect.forkIn(Effect.ignore(effect), handlers))
  const targetOwners = new Map<string, OwnedRender>()
  const sessionOwners = new Map<string, OwnedRender>()
  const frameOwners = new Map<string, OwnedRender>()
  const frameWaiters = new Map<string, Set<(owner: OwnedRender) => void>>()
  const renders = new Set<OwnedRender>()
  const pendingTeardowns = new Set<Fiber.Fiber<void>>()
  const spareTargets = new Set<string>()
  let nextKey = 0
  let hostClosing = false
  let spareReady: PreparedTarget | undefined
  let spareWarming: Deferred.Deferred<void> | undefined

  const registerFrameOwner = (frameId: string, owner: OwnedRender): void => {
    owner.frames.add(frameId)
    frameOwners.set(frameId, owner)
    const waiters = frameWaiters.get(frameId)
    if (waiters === undefined) return
    frameWaiters.delete(frameId)
    for (const wake of waiters) wake(owner)
  }

  const autoAttach = (sessionId: string) =>
    cdp.send(
      'Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
      sessionId
    )
  const enablePageSession = (sessionId: string) =>
    Effect.all(
      [
        cdp.send('Page.enable', {}, sessionId),
        cdp.send(
          'Page.addScriptToEvaluateOnNewDocument',
          { source: DISABLED_PAGE_CHANNELS_SCRIPT, runImmediately: true },
          sessionId
        ),
        autoAttach(sessionId),
        cdp.send('Network.enable', NETWORK_ENABLE_PARAMS, sessionId),
      ],
      { discard: true, concurrency: 'unbounded' }
    )
  const enablePage = (owner: OwnedRender, sessionId: string) =>
    Effect.sync(() => owner.pageSessions.add(sessionId)).pipe(
      Effect.andThen(enablePageSession(sessionId))
    )
  const enableWorker = (sessionId: string) =>
    Effect.all(
      [
        cdp.send('Runtime.evaluate', { expression: DISABLED_WORKER_CHANNELS_SCRIPT }, sessionId),
        Effect.ignore(autoAttach(sessionId)),
        Effect.ignore(cdp.send('Network.enable', NETWORK_ENABLE_PARAMS, sessionId)),
      ],
      { discard: true, concurrency: 'unbounded' }
    )
  const refuse = (requestId: string, sessionId: string | undefined) =>
    cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId)
  const postCommand = (method: string, params: unknown, sessionId: string | undefined): void => {
    if (cdp.post === undefined) runEvent(cdp.send(method, params, sessionId))
    else cdp.post(method, params, sessionId)
  }
  const postRefuse = (requestId: string, sessionId: string | undefined): void => {
    postCommand('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId)
  }
  const postContinue = (requestId: string, sessionId: string | undefined): void => {
    postCommand('Fetch.continueRequest', { requestId }, sessionId)
  }

  const closeTarget = (targetId: string) =>
    Effect.ignore(cdp.send('Target.closeTarget', { targetId }))

  const scheduleWarmSpare = (): void => {
    if (
      !prewarm ||
      hostClosing ||
      Deferred.isDoneUnsafe(cdp.closed) ||
      spareReady !== undefined ||
      spareWarming !== undefined
    )
      return
    const pending = Deferred.makeUnsafe<void>()
    spareWarming = pending
    const finishPending = () =>
      Effect.sync(() => {
        if (spareWarming === pending) spareWarming = undefined
        Deferred.doneUnsafe(pending, Exit.void)
      })
    runEvent(
      Effect.gen(function* () {
        let createdTargetId: string | undefined
        const cleanupOrphan = () =>
          Effect.suspend(() => {
            const orphan = createdTargetId
            createdTargetId = undefined
            if (orphan === undefined) return Effect.void
            spareTargets.delete(orphan)
            return closeTarget(orphan)
          })
        const prepared = yield* Effect.exit(
          Effect.gen(function* () {
            const created = yield* cdp
              .send('Target.createTarget', { url: 'about:blank' })
              .pipe(Effect.flatMap(decodeCreated))
            createdTargetId = created.targetId
            spareTargets.add(created.targetId)
            const attached = yield* cdp
              .send('Target.attachToTarget', { targetId: created.targetId, flatten: true })
              .pipe(Effect.flatMap(decodeAttached))
            yield* enablePageSession(attached.sessionId)
            return {
              targetId: created.targetId,
              sessionId: attached.sessionId,
            } satisfies PreparedTarget
          })
        ).pipe(Effect.onInterrupt(() => cleanupOrphan().pipe(Effect.andThen(finishPending()))))
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            if (Exit.isFailure(prepared)) {
              yield* cleanupOrphan()
              yield* finishPending()
              return
            }
            const target = prepared.value
            if (hostClosing || Deferred.isDoneUnsafe(cdp.closed) || spareReady !== undefined) {
              createdTargetId = undefined
              spareTargets.delete(target.targetId)
              yield* finishPending()
              yield* closeTarget(target.targetId)
              return
            }
            createdTargetId = undefined
            spareReady = target
            yield* finishPending()
          })
        )
      })
    )
  }

  const bindPrepared = (owner: OwnedRender, prepared: PreparedTarget): void => {
    spareTargets.delete(prepared.targetId)
    owner.targetId = prepared.targetId
    owner.targets.add(prepared.targetId)
    targetOwners.set(prepared.targetId, owner)
    registerFrameOwner(prepared.targetId, owner)
    owner.main = { sessionId: prepared.sessionId }
    owner.sessions.add(prepared.sessionId)
    owner.pageSessions.add(prepared.sessionId)
    sessionOwners.set(prepared.sessionId, owner)
  }

  const takeSpare = (): PreparedTarget | undefined => {
    const prepared = spareReady
    if (prepared === undefined) return undefined
    spareReady = undefined
    return prepared
  }

  const claimOrCreateTarget = (owner: OwnedRender): Effect.Effect<PreparedTarget, BrowserError> =>
    Effect.gen(function* () {
      const immediate = takeSpare()
      if (immediate !== undefined) {
        bindPrepared(owner, immediate)
        return immediate
      }
      if (spareWarming !== undefined) {
        yield* Effect.raceFirst(
          Deferred.await(spareWarming),
          Deferred.await(cdp.closed).pipe(Effect.ignore)
        )
        const warmed = takeSpare()
        if (warmed !== undefined) {
          bindPrepared(owner, warmed)
          return warmed
        }
      }
      const created = yield* cdp
        .send('Target.createTarget', { url: 'about:blank' })
        .pipe(Effect.flatMap(decodeCreated))
      owner.targetId = created.targetId
      owner.targets.add(created.targetId)
      targetOwners.set(created.targetId, owner)
      registerFrameOwner(created.targetId, owner)
      const attached = yield* cdp
        .send('Target.attachToTarget', { targetId: created.targetId, flatten: true })
        .pipe(Effect.flatMap(decodeAttached))
      owner.main = { sessionId: attached.sessionId }
      owner.sessions.add(attached.sessionId)
      sessionOwners.set(attached.sessionId, owner)
      yield* enablePage(owner, attached.sessionId)
      return { targetId: created.targetId, sessionId: attached.sessionId } satisfies PreparedTarget
    })

  const awaitAttribution = (frameId: string): Effect.Effect<OwnedRender | undefined> =>
    Effect.callback<OwnedRender | undefined>(resume => {
      const existing = frameOwners.get(frameId)
      if (existing !== undefined) {
        resume(Effect.succeed(existing))
        return
      }
      let settled = false
      const wake = (owner: OwnedRender) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resume(Effect.succeed(owner))
      }
      let waiters = frameWaiters.get(frameId)
      if (waiters === undefined) {
        waiters = new Set()
        frameWaiters.set(frameId, waiters)
      }
      waiters.add(wake)
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        waiters.delete(wake)
        if (waiters.size === 0) frameWaiters.delete(frameId)
        resume(Effect.succeed(frameOwners.get(frameId)))
      }, Duration.toMillis(ATTRIBUTION_BUDGET))
      return Effect.sync(() => {
        settled = true
        clearTimeout(timer)
        waiters.delete(wake)
        if (waiters.size === 0) frameWaiters.delete(frameId)
      })
    })

  const handlePausedAsync = Effect.fnUntraced(function* (
    sessionId: string | undefined,
    paused: PausedRequest,
    knownOwner?: OwnedRender
  ): Effect.fn.Return<void, BrowserError> {
    let owner = knownOwner
    if (owner === undefined && paused.frameId !== undefined)
      owner = yield* awaitAttribution(paused.frameId)
    if (owner === undefined || owner.phase !== 'active') {
      if (knownOwner !== undefined && knownOwner.outstanding.delete(paused.requestId))
        notifyActivity(knownOwner)
      postRefuse(paused.requestId, sessionId)
      return
    }
    if (knownOwner === undefined) {
      const syncDecision = owner.policy.admitSync?.(paused.url) ?? 'async'
      if (syncDecision === 'refused') {
        if (/^https?:/i.test(paused.url)) owner.blocked += 1
        postRefuse(paused.requestId, sessionId)
        return
      }
      if (syncDecision === 'admitted') {
        if (paused.resourceType !== undefined && SKIPPED_RESOURCE_TYPES.has(paused.resourceType))
          postRefuse(paused.requestId, sessionId)
        else postContinue(paused.requestId, sessionId)
        return
      }
      owner.outstanding.set(paused.requestId, sessionId)
      notifyActivity(owner)
    }
    const admitted = yield* Effect.exit(owner.policy.admit(paused.url)).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          if (owner.outstanding.delete(paused.requestId)) notifyActivity(owner)
          postRefuse(paused.requestId, sessionId)
        })
      )
    )
    const stillOwned = owner.outstanding.delete(paused.requestId)
    notifyActivity(owner)
    if (stillOwned && owner.phase === 'active') {
      if (Exit.isFailure(admitted)) {
        if (/^https?:/i.test(paused.url)) owner.blocked += 1
        postRefuse(paused.requestId, sessionId)
      } else if (
        paused.resourceType !== undefined &&
        SKIPPED_RESOURCE_TYPES.has(paused.resourceType)
      ) {
        postRefuse(paused.requestId, sessionId)
      } else postContinue(paused.requestId, sessionId)
    } else postRefuse(paused.requestId, sessionId)
  })

  const dispatchPaused = (sessionId: string | undefined, params: unknown): void => {
    const paused = parsePausedRequest(params)
    if (paused === undefined) return
    const { frameId } = paused
    const owner = frameId === undefined ? undefined : frameOwners.get(frameId)
    if (owner === undefined) {
      if (frameId === undefined) postRefuse(paused.requestId, sessionId)
      else runEvent(handlePausedAsync(sessionId, paused))
      return
    }
    if (owner.phase !== 'active') {
      postRefuse(paused.requestId, sessionId)
      return
    }
    const syncDecision = owner.policy.admitSync?.(paused.url) ?? 'async'
    if (syncDecision === 'refused') {
      if (/^https?:/i.test(paused.url)) owner.blocked += 1
      postRefuse(paused.requestId, sessionId)
      return
    }
    if (syncDecision === 'admitted') {
      if (paused.resourceType !== undefined && SKIPPED_RESOURCE_TYPES.has(paused.resourceType))
        postRefuse(paused.requestId, sessionId)
      else postContinue(paused.requestId, sessionId)
      return
    }
    owner.outstanding.set(paused.requestId, sessionId)
    notifyActivity(owner)
    runEvent(handlePausedAsync(sessionId, paused, owner))
  }

  const handleAttached = Effect.fnUntraced(function* (
    via: string | undefined,
    attached: AttachedEvent,
    owner: OwnedRender | undefined
  ): Effect.fn.Return<void, BrowserError> {
    const { sessionId, waitingForDebugger, targetId, targetType } = attached
    if (owner === undefined) {
      yield* Effect.ignore(cdp.send('Target.detachFromTarget', { sessionId }))
      if (via !== undefined) yield* closeTarget(targetId)
      return
    }
    yield* Effect.ensuring(
      Effect.gen(function* () {
        if (owner.phase !== 'active') {
          yield* Effect.ignore(cdp.send('Target.detachFromTarget', { sessionId }))
          if (via !== undefined) yield* closeTarget(targetId)
          return
        }
        owner.sessions.add(sessionId)
        owner.targets.add(targetId)
        sessionOwners.set(sessionId, owner)
        targetOwners.set(targetId, owner)
        if (WORKER_TARGETS.has(targetType)) yield* enableWorker(sessionId)
        else {
          registerFrameOwner(targetId, owner)
          if (via !== undefined) yield* enablePage(owner, sessionId)
        }
        if (waitingForDebugger) yield* cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId)
      }),
      Effect.sync(() => {
        owner.pendingAttaches -= 1
        notifyActivity(owner)
      })
    )
  })

  const unsubscribe = cdp.subscribe(event => {
    if (event.method === 'Fetch.requestPaused') dispatchPaused(event.sessionId, event.params)
    else if (event.method === 'Target.attachedToTarget') {
      const parsed = parseAttachedEvent(event.params)
      if (parsed === undefined) return
      if (event.sessionId === undefined && spareTargets.has(parsed.targetId)) return
      const inherited =
        parsed.targetType === 'page' ? undefined : sessionOwners.get(event.sessionId ?? '')
      const owner = event.sessionId === undefined ? targetOwners.get(parsed.targetId) : inherited
      if (owner !== undefined && owner.phase === 'active') {
        owner.pendingAttaches += 1
        notifyActivity(owner)
        runEvent(handleAttached(event.sessionId, parsed, owner))
      } else runEvent(handleAttached(event.sessionId, parsed, undefined))
    } else if (event.method === 'Target.detachedFromTarget') {
      const detachedId = parseStringField(event.params, 'sessionId')
      if (detachedId === undefined) return
      if (spareReady?.sessionId === detachedId) {
        spareTargets.delete(spareReady.targetId)
        spareReady = undefined
        return
      }
      const owner = sessionOwners.get(detachedId)
      if (owner === undefined) return
      const prefix = `${detachedId}\0`
      let cleared = false
      for (const key of owner.inFlightNetwork) {
        if (key.startsWith(prefix)) {
          owner.inFlightNetwork.delete(key)
          cleared = true
        }
      }
      if (cleared) notifyActivity(owner)
      if (owner.main?.sessionId === detachedId) Deferred.doneUnsafe(owner.detached, Exit.void)
    } else if (event.sessionId === undefined) return
    else if (event.method === 'Page.frameAttached') {
      const owner = sessionOwners.get(event.sessionId)
      const frameId = parseStringField(event.params, 'frameId')
      if (owner === undefined || frameId === undefined) return
      registerFrameOwner(frameId, owner)
    } else if (event.method === 'Page.loadEventFired') {
      const owner = sessionOwners.get(event.sessionId)
      if (owner?.main?.sessionId === event.sessionId && owner.navigating)
        Deferred.doneUnsafe(owner.loaded, Exit.void)
    } else if (event.method === 'Network.requestWillBeSent') {
      const owner = sessionOwners.get(event.sessionId)
      if (owner === undefined) return
      const requestId = parseStringField(event.params, 'requestId')
      if (requestId === undefined) return
      owner.inFlightNetwork.add(`${event.sessionId}\0${requestId}`)
      notifyActivity(owner)
    } else if (
      event.method === 'Network.loadingFinished' ||
      event.method === 'Network.loadingFailed'
    ) {
      const owner = sessionOwners.get(event.sessionId)
      if (owner === undefined) return
      const requestId = parseStringField(event.params, 'requestId')
      if (requestId === undefined) return
      if (owner.inFlightNetwork.delete(`${event.sessionId}\0${requestId}`)) notifyActivity(owner)
    } else if (event.method === 'Network.responseReceived') {
      const owner = sessionOwners.get(event.sessionId)
      if (owner?.main?.sessionId !== event.sessionId) return
      const parsed = parseResponseReceived(event.params)
      if (
        parsed !== undefined &&
        parsed.type === 'Document' &&
        (parsed.frameId === undefined || parsed.frameId === owner.targetId)
      )
        owner.status = parsed.status
    }
  })

  const forget = (owner: OwnedRender) =>
    Effect.sleep(TOMBSTONE_GRACE).pipe(
      Effect.andThen(
        Effect.sync(() => {
          owner.phase = 'closed'
          for (const id of owner.targets)
            if (targetOwners.get(id) === owner) targetOwners.delete(id)
          for (const id of owner.sessions)
            if (sessionOwners.get(id) === owner) sessionOwners.delete(id)
          for (const id of owner.frames) if (frameOwners.get(id) === owner) frameOwners.delete(id)
          renders.delete(owner)
        })
      )
    )

  const closeOwnedTargets = (owner: OwnedRender, targetId: string | undefined) =>
    Effect.forEach(
      owner.pageSessions,
      sessionId =>
        Effect.ignore(cdp.send('Emulation.setScriptExecutionDisabled', { value: true }, sessionId)),
      { discard: true, concurrency: 'unbounded' }
    ).pipe(
      Effect.andThen(
        targetId === undefined
          ? Effect.void
          : closeTarget(targetId).pipe(
              Effect.andThen(
                owner.main === undefined
                  ? Effect.void
                  : Effect.timeoutOption(Deferred.await(owner.detached), TEARDOWN_SETTLE)
              )
            )
      ),
      Effect.andThen(Effect.forkIn(forget(owner), hostScope)),
      Effect.asVoid,
      Effect.uninterruptible
    )

  const teardown = (owner: OwnedRender, asyncClose: boolean): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (owner.phase !== 'active') return Effect.void
      owner.phase = 'closing'
      const pending = [...owner.outstanding]
      owner.outstanding.clear()
      const { targetId } = owner
      if (asyncClose) {
        for (const [requestId, sessionId] of pending) postRefuse(requestId, sessionId)
        return Effect.forkIn(closeOwnedTargets(owner, targetId), hostScope).pipe(
          Effect.tap(fiber =>
            Effect.sync(() => {
              pendingTeardowns.add(fiber)
              fiber.addObserver(() => {
                pendingTeardowns.delete(fiber)
              })
            })
          ),
          Effect.asVoid,
          Effect.uninterruptible
        )
      }
      return Effect.forEach(
        pending,
        ([requestId, sessionId]) => Effect.ignore(refuse(requestId, sessionId)),
        { discard: true, concurrency: 'unbounded' }
      ).pipe(Effect.andThen(closeOwnedTargets(owner, targetId)), Effect.uninterruptible)
    })

  const render = (url: string, options: RenderOptions): Effect.Effect<RenderedPage, BrowserError> =>
    Effect.gen(function* () {
      nextKey += 1
      const owner: OwnedRender = {
        key: nextKey,
        policy: policy.forRender?.() ?? policy,
        targets: new Set(),
        sessions: new Set(),
        pageSessions: new Set(),
        frames: new Set(),
        outstanding: new Map(),
        inFlightNetwork: new Set(),
        activityListeners: new Set(),
        loaded: yield* Deferred.make<void>(),
        detached: yield* Deferred.make<void>(),
        targetId: undefined,
        main: undefined,
        navigating: false,
        pendingAttaches: 0,
        blocked: 0,
        status: undefined,
        phase: 'active',
      }
      renders.add(owner)
      let completed = false
      const work = Effect.gen(function* () {
        const parsedUrl = URL.parse(url)
        if (parsedUrl === null)
          return yield* fail('navigation', `Refused invalid URL for Chrome navigation: ${url}`)
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')
          return yield* fail(
            'navigation',
            `Only http and https URLs are loaded in Chrome; refused ${parsedUrl.protocol}`
          )
        const target = yield* claimOrCreateTarget(owner)
        owner.navigating = true
        const navigated = yield* cdp
          .send('Page.navigate', { url }, target.sessionId)
          .pipe(Effect.flatMap(decodeNavigateResult))
        if (navigated.errorText !== undefined)
          return yield* fail('navigation', `Chrome could not load ${url}: ${navigated.errorText}`)
        yield* Effect.raceFirst(
          Deferred.await(owner.loaded),
          Deferred.await(cdp.closed).pipe(
            Effect.andThen(Effect.fail(fail('protocol', 'Chrome closed while loading the page')))
          )
        )
        let snapshot: PageSnapshot | undefined
        if (owner.sessions.size === 1 && owner.frames.size <= 1 && isQuiet(owner)) {
          const fast = yield* cdp
            .send(
              'Runtime.evaluate',
              { expression: staticSnapshotScript(options.maxHtmlChars), returnByValue: true },
              target.sessionId
            )
            .pipe(Effect.flatMap(decodeEvaluatedValue))
          if (fast !== null && fast !== undefined) snapshot = yield* decodePageSnapshot(fast)
        }
        if (snapshot === undefined) {
          scheduleWarmSpare()
          yield* Effect.raceFirst(
            awaitSettled(owner),
            Deferred.await(cdp.closed).pipe(
              Effect.andThen(Effect.fail(fail('protocol', 'Chrome closed while loading the page')))
            )
          )
          snapshot = yield* cdp
            .send(
              'Runtime.evaluate',
              { expression: snapshotScript(options.maxHtmlChars), returnByValue: true },
              target.sessionId
            )
            .pipe(Effect.flatMap(decodeEvaluatedValue), Effect.flatMap(decodePageSnapshot))
        }
        completed = true
        return {
          finalUrl: snapshot.url,
          title: snapshot.title,
          html: snapshot.html,
          htmlTruncated: snapshot.truncated,
          status: owner.status,
          blockedRequests: owner.blocked,
        } satisfies RenderedPage
      })
      return yield* Effect.timeoutOrElse(work, {
        duration: options.timeout,
        orElse: () =>
          Effect.fail(
            fail(
              'timeout',
              `Chrome did not finish loading ${url} within ${Duration.toSeconds(options.timeout)} seconds`
            )
          ),
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            teardown(owner, completed).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (completed) scheduleWarmSpare()
                })
              )
            )
          )
        )
      )
    })

  yield* cdp.send('Fetch.enable', FETCH_PATTERNS)
  scheduleWarmSpare()
  yield* Scope.addFinalizer(
    hostScope,
    Effect.sync(() => {
      hostClosing = true
    }).pipe(
      Effect.andThen(Scope.close(handlers, Exit.void)),
      Effect.andThen(
        Effect.all(
          [
            Effect.suspend(() => {
              const unused = spareReady
              spareReady = undefined
              if (unused === undefined) return Effect.void
              spareTargets.delete(unused.targetId)
              return closeTarget(unused.targetId)
            }),
            Effect.suspend(() => {
              const closing = [...pendingTeardowns]
              return closing.length === 0
                ? Effect.void
                : Effect.ignore(
                    Effect.timeout(
                      Effect.forEach(closing, fiber => Fiber.await(fiber), {
                        discard: true,
                        concurrency: 'unbounded',
                      }),
                      TEARDOWN_SETTLE
                    )
                  )
            }),
            Effect.ignore(Effect.timeout(cdp.send('Fetch.disable'), Duration.seconds(2))),
          ],
          { discard: true, concurrency: 'unbounded' }
        )
      ),
      Effect.andThen(Effect.sync(unsubscribe))
    )
  )
  return {
    render,
    active: () => [...renders].filter(owner => owner.phase === 'active').length,
  }
})
