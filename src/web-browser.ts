import { spawn, type ChildProcess } from 'node:child_process'
import { userInfo } from 'node:os'
import { resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import { errorText } from './error-text.ts'
import { observeFamily, processInfo, processTable, type ObservedProcess } from './process-family.ts'
import { BrowserError, type RenderedPage } from './web-browser-protocol.ts'
import type { WebNetworkError } from './web-network.ts'

export { BrowserError, type RenderedPage } from './web-browser-protocol.ts'

const fail = (reason: BrowserError['reason'], message: string) =>
  new BrowserError({ reason, message })

const CdpMessage = Schema.Struct({
  id: Schema.optional(Schema.Finite),
  sessionId: Schema.optional(Schema.String),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Unknown),
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Struct({ code: Schema.Finite, message: Schema.String })),
})
type CdpMessage = typeof CdpMessage.Type
const decodeMessage = Schema.decodeUnknownResult(Schema.fromJsonString(CdpMessage))

export interface CdpEvent {
  readonly method: string
  readonly sessionId: string | undefined
  readonly params: unknown
}

export interface CdpClient {
  send(method: string, params?: unknown, sessionId?: string): Effect.Effect<unknown, BrowserError>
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
      pending.delete(message.id)
      resume?.(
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
      const decoded = decodeMessage(raw)
      if (decoded._tag === 'Success') dispatch(decoded.success)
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
  return {
    closed,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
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
        output.write(
          `${JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) })}\0`
        )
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
  '--disable-background-networking',
  '--disable-sync',
  '--disable-extensions',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-breakpad',
  '--disable-crash-reporter',
  '--metrics-recording-only',
  '--no-service-autorun',
  '--proxy-server=direct://',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-gpu',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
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
        schedule: Schedule.spaced(SETTLE_INTERVAL).pipe(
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
      yield* Effect.timeoutOrElse(
        Effect.all(
          [
            cdp.send('Browser.getVersion'),
            cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }),
          ],
          { discard: true, concurrency: 'unbounded' }
        ),
        {
          duration: LAUNCH_TIMEOUT,
          orElse: () =>
            Effect.fail(
              fail(
                'launch',
                `Chrome did not answer within ${Duration.toSeconds(LAUNCH_TIMEOUT)} seconds`
              )
            ),
        }
      ).pipe(Effect.tapError(() => close))
      return { browser: { cdp, pid } satisfies Browser, close }
    }),
    ({ close }) => close
  ).pipe(Effect.map(({ browser }) => browser))

export interface SubrequestPolicy {
  admit(url: string): Effect.Effect<void, WebNetworkError>
  readonly forRender?: () => SubrequestPolicy
}

export interface RenderOptions {
  readonly timeout: Duration.Duration
  readonly maxHtmlChars: number
}

export interface RenderHost {
  render(url: string, options: RenderOptions): Effect.Effect<RenderedPage, BrowserError>
  readonly active: () => number
}

const Attached = Schema.Struct({ sessionId: Schema.String })
const Created = Schema.Struct({ targetId: Schema.String })
const Evaluated = Schema.Struct({
  result: Schema.Struct({ value: Schema.optional(Schema.Unknown) }),
})
const PausedRequest = Schema.Struct({
  requestId: Schema.String,
  frameId: Schema.optional(Schema.String),
  resourceType: Schema.optional(Schema.String),
  request: Schema.Struct({ url: Schema.String }),
})
const DetachedEvent = Schema.Struct({ sessionId: Schema.String })
const AttachedEvent = Schema.Struct({
  sessionId: Schema.String,
  waitingForDebugger: Schema.Boolean,
  targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.String }),
})
const FrameAttachedEvent = Schema.Struct({ frameId: Schema.String })
const NetworkRequestEvent = Schema.Struct({ requestId: Schema.String })
const ResponseReceived = Schema.Struct({
  type: Schema.String,
  frameId: Schema.optional(Schema.String),
  response: Schema.Struct({ status: Schema.Finite, url: Schema.String }),
})
const NavigateResult = Schema.Struct({ errorText: Schema.optional(Schema.String) })
const PageSnapshot = Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  html: Schema.String,
  truncated: Schema.Boolean,
})
const decode = <T>(schema: Schema.Decoder<T>) => {
  const run = Schema.decodeUnknownResult(schema)
  return (value: unknown): Effect.Effect<T, BrowserError> => {
    const decoded = run(value)
    return decoded._tag === 'Success'
      ? Effect.succeed(decoded.success)
      : Effect.fail(fail('protocol', `Invalid Chrome reply: ${errorText(decoded.failure)}`))
  }
}

const decodeAttached = decode(Attached)
const decodeCreated = decode(Created)
const decodeEvaluated = decode(Evaluated)
const decodePausedRequest = decode(PausedRequest)
const decodeAttachedEvent = decode(AttachedEvent)
const decodeNavigateResult = decode(NavigateResult)
const decodePageSnapshot = decode(PageSnapshot)
const decodeDetachedEvent = Schema.decodeUnknownResult(DetachedEvent)
const decodeFrameAttachedEvent = Schema.decodeUnknownResult(FrameAttachedEvent)
const decodeNetworkRequestEvent = Schema.decodeUnknownResult(NetworkRequestEvent)
const decodeResponseReceived = Schema.decodeUnknownResult(ResponseReceived)

const MAX_TITLE_CHARS = 4096
const MAX_URL_CHARS = 32 * 1024
const snapshotScript = (maxHtmlChars: number): string =>
  `(() => { const html = document.documentElement ? document.documentElement.outerHTML : ""; return { url: location.href.slice(0, ${MAX_URL_CHARS}), title: document.title.slice(0, ${MAX_TITLE_CHARS}), html: html.slice(0, ${maxHtmlChars}), truncated: html.length > ${maxHtmlChars} } })()`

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
const WORKER_TARGETS = new Set(['worker', 'shared_worker', 'service_worker'])
const SKIPPED_RESOURCE_TYPES = new Set(['Font', 'Image', 'Media', 'Manifest', 'Ping'])

const SETTLE_QUIET_MS = 120
const SETTLE_MAX_MS = 750
const TEARDOWN_SETTLE = Duration.seconds(2)
const ATTRIBUTION_BUDGET = Duration.millis(500)
const TOMBSTONE_GRACE = Duration.seconds(2)

type RenderPhase = 'active' | 'closing' | 'closed'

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
  blocked: number
  status: number | undefined
  phase: RenderPhase
}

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
      if (owner.outstanding.size === 0 && owner.inFlightNetwork.size === 0)
        quietTimer = setTimeout(finish, SETTLE_QUIET_MS)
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
  policy: SubrequestPolicy
): Effect.fn.Return<RenderHost, BrowserError, Scope.Scope> {
  const { cdp } = browser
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
  let nextKey = 0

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
  const enablePage = (owner: OwnedRender, sessionId: string, includeNetwork = false) =>
    Effect.all(
      [
        Effect.sync(() => owner.pageSessions.add(sessionId)),
        cdp.send('Page.enable', {}, sessionId),
        cdp.send('Runtime.enable', {}, sessionId),
        cdp.send(
          'Page.addScriptToEvaluateOnNewDocument',
          { source: DISABLED_PAGE_CHANNELS_SCRIPT, runImmediately: true },
          sessionId
        ),
        autoAttach(sessionId),
        ...(includeNetwork ? [cdp.send('Network.enable', {}, sessionId)] : []),
      ],
      { discard: true, concurrency: 'unbounded' }
    )
  const enableWorker = (sessionId: string) =>
    cdp
      .send('Runtime.evaluate', { expression: DISABLED_WORKER_CHANNELS_SCRIPT }, sessionId)
      .pipe(Effect.andThen(Effect.ignore(autoAttach(sessionId))))
  const refuse = (requestId: string, sessionId: string | undefined) =>
    cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId)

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

  const handlePaused = Effect.fnUntraced(function* (
    sessionId: string | undefined,
    params: unknown
  ): Effect.fn.Return<void, BrowserError> {
    const paused = yield* decodePausedRequest(params)
    const { frameId } = paused
    let owner = frameId === undefined ? undefined : frameOwners.get(frameId)
    if (owner === undefined && frameId !== undefined) owner = yield* awaitAttribution(frameId)
    if (owner === undefined || owner.phase !== 'active') {
      yield* refuse(paused.requestId, sessionId)
      return
    }
    owner.outstanding.set(paused.requestId, sessionId)
    notifyActivity(owner)
    const admitted = yield* Effect.exit(owner.policy.admit(paused.request.url))
    const stillOwned = owner.outstanding.delete(paused.requestId)
    notifyActivity(owner)
    if (stillOwned && owner.phase === 'active') {
      if (Exit.isFailure(admitted)) {
        if (/^https?:/i.test(paused.request.url)) owner.blocked += 1
        yield* refuse(paused.requestId, sessionId)
      } else if (
        paused.resourceType !== undefined &&
        SKIPPED_RESOURCE_TYPES.has(paused.resourceType)
      ) {
        yield* refuse(paused.requestId, sessionId)
      } else yield* cdp.send('Fetch.continueRequest', { requestId: paused.requestId }, sessionId)
    } else yield* refuse(paused.requestId, sessionId)
  })

  const handleAttached = Effect.fnUntraced(function* (
    via: string | undefined,
    params: unknown
  ): Effect.fn.Return<void, BrowserError> {
    const { sessionId, waitingForDebugger, targetInfo } = yield* decodeAttachedEvent(params)
    const inherited = targetInfo.type === 'page' ? undefined : sessionOwners.get(via ?? '')
    const owner = via === undefined ? targetOwners.get(targetInfo.targetId) : inherited
    if (owner === undefined || owner.phase !== 'active') {
      yield* Effect.ignore(cdp.send('Target.detachFromTarget', { sessionId }))
      if (via !== undefined)
        yield* Effect.ignore(cdp.send('Target.closeTarget', { targetId: targetInfo.targetId }))
      return
    }
    owner.sessions.add(sessionId)
    owner.targets.add(targetInfo.targetId)
    sessionOwners.set(sessionId, owner)
    targetOwners.set(targetInfo.targetId, owner)
    if (WORKER_TARGETS.has(targetInfo.type)) yield* enableWorker(sessionId)
    else {
      registerFrameOwner(targetInfo.targetId, owner)
      if (via !== undefined) yield* enablePage(owner, sessionId)
    }
    if (waitingForDebugger) yield* cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId)
  })

  const unsubscribe = cdp.subscribe(event => {
    if (event.method === 'Fetch.requestPaused')
      runEvent(handlePaused(event.sessionId, event.params))
    else if (event.method === 'Target.attachedToTarget')
      runEvent(handleAttached(event.sessionId, event.params))
    else if (event.method === 'Target.detachedFromTarget') {
      const decoded = decodeDetachedEvent(event.params)
      if (decoded._tag !== 'Success') return
      const owner = sessionOwners.get(decoded.success.sessionId)
      if (owner?.main?.sessionId === decoded.success.sessionId)
        Deferred.doneUnsafe(owner.detached, Exit.void)
    } else if (event.sessionId === undefined) return
    else if (event.method === 'Page.frameAttached') {
      const owner = sessionOwners.get(event.sessionId)
      const decoded = decodeFrameAttachedEvent(event.params)
      if (owner === undefined || decoded._tag !== 'Success') return
      registerFrameOwner(decoded.success.frameId, owner)
    } else if (event.method === 'Page.loadEventFired') {
      const owner = sessionOwners.get(event.sessionId)
      if (owner?.main?.sessionId === event.sessionId) Deferred.doneUnsafe(owner.loaded, Exit.void)
    } else if (event.method === 'Network.requestWillBeSent') {
      const owner = sessionOwners.get(event.sessionId)
      if (owner?.main?.sessionId !== event.sessionId) return
      const decoded = decodeNetworkRequestEvent(event.params)
      if (decoded._tag !== 'Success') return
      owner.inFlightNetwork.add(decoded.success.requestId)
      notifyActivity(owner)
    } else if (
      event.method === 'Network.loadingFinished' ||
      event.method === 'Network.loadingFailed'
    ) {
      const owner = sessionOwners.get(event.sessionId)
      if (owner?.main?.sessionId !== event.sessionId) return
      const decoded = decodeNetworkRequestEvent(event.params)
      if (decoded._tag !== 'Success') return
      owner.inFlightNetwork.delete(decoded.success.requestId)
      notifyActivity(owner)
    } else if (event.method === 'Network.responseReceived') {
      const owner = sessionOwners.get(event.sessionId)
      if (owner?.main?.sessionId !== event.sessionId) return
      const decoded = decodeResponseReceived(event.params)
      if (
        decoded._tag === 'Success' &&
        decoded.success.type === 'Document' &&
        (decoded.success.frameId === undefined || decoded.success.frameId === owner.targetId)
      )
        owner.status = decoded.success.response.status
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

  const teardown = (owner: OwnedRender): Effect.Effect<void> =>
    Effect.suspend(() => {
      owner.phase = 'closing'
      const pending = [...owner.outstanding]
      owner.outstanding.clear()
      const { targetId } = owner
      return Effect.forEach(
        pending,
        ([requestId, sessionId]) => Effect.ignore(refuse(requestId, sessionId)),
        { discard: true, concurrency: 'unbounded' }
      ).pipe(
        Effect.andThen(
          Effect.forEach(
            owner.pageSessions,
            sessionId =>
              Effect.ignore(
                cdp.send('Emulation.setScriptExecutionDisabled', { value: true }, sessionId)
              ),
            { discard: true, concurrency: 'unbounded' }
          )
        ),
        Effect.andThen(
          targetId === undefined
            ? Effect.void
            : Effect.ignore(cdp.send('Target.closeTarget', { targetId })).pipe(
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
        blocked: 0,
        status: undefined,
        phase: 'active',
      }
      renders.add(owner)
      const work = Effect.gen(function* () {
        const parsedUrl = URL.parse(url)
        if (parsedUrl === null)
          return yield* fail('navigation', `Refused invalid URL for Chrome navigation: ${url}`)
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')
          return yield* fail(
            'navigation',
            `Only http and https URLs are loaded in Chrome; refused ${parsedUrl.protocol}`
          )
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
        yield* enablePage(owner, attached.sessionId, true)
        const navigated = yield* cdp
          .send('Page.navigate', { url }, attached.sessionId)
          .pipe(Effect.flatMap(decodeNavigateResult))
        if (navigated.errorText !== undefined)
          return yield* fail('navigation', `Chrome could not load ${url}: ${navigated.errorText}`)
        yield* Effect.raceFirst(
          Deferred.await(owner.loaded),
          Deferred.await(cdp.closed).pipe(
            Effect.andThen(Effect.fail(fail('protocol', 'Chrome closed while loading the page')))
          )
        )
        yield* Effect.raceFirst(
          awaitSettled(owner),
          Deferred.await(cdp.closed).pipe(
            Effect.andThen(Effect.fail(fail('protocol', 'Chrome closed while loading the page')))
          )
        )
        const snapshot = yield* cdp
          .send(
            'Runtime.evaluate',
            { expression: snapshotScript(options.maxHtmlChars), returnByValue: true },
            attached.sessionId
          )
          .pipe(
            Effect.flatMap(decodeEvaluated),
            Effect.flatMap(({ result }) => decodePageSnapshot(result.value))
          )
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
      }).pipe(Effect.ensuring(teardown(owner)))
    })

  yield* cdp.send('Fetch.enable', FETCH_PATTERNS)
  yield* Scope.addFinalizer(
    hostScope,
    Scope.close(handlers, Exit.void).pipe(
      Effect.andThen(Effect.ignore(Effect.timeout(cdp.send('Fetch.disable'), Duration.seconds(2)))),
      Effect.andThen(Effect.sync(unsubscribe))
    )
  )
  return {
    render,
    active: () => [...renders].filter(owner => owner.phase === 'active').length,
  }
})
