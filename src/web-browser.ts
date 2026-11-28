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
import { observeFamily, processTable, type ObservedProcess } from './process-family.ts'
import type { WebNetworkError } from './web-network.ts'

export class BrowserError extends Schema.TaggedError<
  BrowserError,
  { readonly brand: unique symbol }
>()('BrowserError', {
  reason: Schema.Literals(['launch', 'protocol', 'navigation', 'timeout', 'shutdown']),
  message: Schema.String,
}) {}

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

const MAX_CDP_MESSAGE_CHARS = 64 * 1024 * 1024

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
  let buffered = ''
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
  input.setEncoding('utf8')
  input.on('data', (chunk: string) => {
    buffered += chunk
    if (buffered.length > MAX_CDP_MESSAGE_CHARS) {
      settleAll(fail('protocol', 'Chrome connection closed: oversized DevTools message'))
      input.destroy()
      return
    }
    let separator = buffered.indexOf('\0')
    while (separator >= 0) {
      const raw = buffered.slice(0, separator)
      buffered = buffered.slice(separator + 1)
      const decoded = decodeMessage(raw)
      if (decoded._tag === 'Success') dispatch(decoded.success)
      separator = buffered.indexOf('\0')
    }
  })
  input.on('end', () => settleAll(fail('shutdown', 'Chrome closed its DevTools connection')))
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
const SETTLE_HARD_CAP = Duration.times(DESCENDANT_SETTLE, 2)

const waitForExit = (child: ChildProcess): Effect.Effect<void> =>
  Effect.callback<void>(resume => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resume(Effect.void)
      return
    }
    child.once('exit', () => resume(Effect.void))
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
  family: ChromeFamily
): Effect.fn.Return<BrowserShutdown> {
  if (!Deferred.isDoneUnsafe(cdp.closed))
    yield* Effect.ignore(Effect.timeout(cdp.send('Browser.close'), Duration.seconds(2)))
  const exited = yield* Effect.timeoutOption(waitForExit(child), EXIT_GRACE)
  if (exited._tag === 'None') {
    child.kill('SIGKILL')
    yield* Effect.ignore(Effect.timeout(waitForExit(child), EXIT_GRACE))
  }
  const { pid } = child
  if (pid === undefined) return { kind: 'settled' }
  const sweep = Effect.gen(function* () {
    if (family.root === undefined) {
      const table = yield* processTable
      return table.filter(item => item.group === pid).length
    }
    const observed = yield* observeFamily(
      { pid, root: family.root, known: family.known, reported: undefined },
      { rootExited: true, report: () => Effect.void }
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
          Schedule.upTo({ duration: DESCENDANT_SETTLE })
        ),
        until: remaining => remaining === 0,
      }),
      SETTLE_HARD_CAP
    )
  )
  if (Exit.isSuccess(settled) && settled.value === 0) return { kind: 'settled' }
  return {
    kind: 'unobserved',
    message: `Could not verify Chrome helpers stopped: ${Exit.isSuccess(settled) ? `${settled.value} still running after ${Duration.toSeconds(DESCENDANT_SETTLE)} seconds` : errorText(settled.cause)}`,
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
        child.once('spawn', () => resume(Effect.void))
        child.once('error', cause =>
          resume(Effect.fail(fail('launch', chromeStartFailedText(cause))))
        )
      }).pipe(Effect.exit)
      if (Exit.isFailure(spawned)) return yield* Effect.failCause(spawned.cause)
      const [, , , toChrome, fromChrome] = child.stdio
      if (!(toChrome instanceof Writable) || !(fromChrome instanceof Readable)) {
        child.kill('SIGKILL')
        return yield* fail('launch', 'Could not connect to Chrome DevTools')
      }
      const { pid } = child
      if (pid === undefined) return yield* fail('launch', 'Chrome reported no process id')
      const table = yield* processTable.pipe(Effect.orElseSucceed(() => []))
      const family: ChromeFamily = { root: table.find(item => item.pid === pid), known: [] }
      const cdp = yield* makeCdpClient(fromChrome, toChrome)
      const closing = yield* Semaphore.make(1)
      const key = resolve(launch.userDataDir)
      let settled = false
      const close: Effect.Effect<BrowserShutdown> = closing
        .withPermits(1)(
          Effect.suspend(() =>
            settled
              ? Effect.succeed({ kind: 'settled' } as const)
              : shutdown(child, cdp, family).pipe(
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
      yield* Effect.timeoutOrElse(cdp.send('Browser.getVersion'), {
        duration: LAUNCH_TIMEOUT,
        orElse: () =>
          Effect.fail(
            fail(
              'launch',
              `Chrome did not answer within ${Duration.toSeconds(LAUNCH_TIMEOUT)} seconds`
            )
          ),
      }).pipe(
        Effect.andThen(cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' })),
        Effect.tapError(() => close)
      )
      return { browser: { cdp, pid } satisfies Browser, close }
    }),
    ({ close }) => close
  ).pipe(Effect.map(({ browser }) => browser))

export interface RenderedPage {
  readonly finalUrl: string
  readonly title: string
  readonly html: string
  readonly htmlTruncated: boolean
  readonly status: number | undefined
  readonly blockedRequests: number
}

export interface SubrequestPolicy {
  admit(url: string): Effect.Effect<void, WebNetworkError>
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
  request: Schema.Struct({ url: Schema.String }),
})
const DetachedEvent = Schema.Struct({ sessionId: Schema.String })
const AttachedEvent = Schema.Struct({
  sessionId: Schema.String,
  waitingForDebugger: Schema.Boolean,
  targetInfo: Schema.Struct({ targetId: Schema.String, type: Schema.String }),
})
const FrameAttachedEvent = Schema.Struct({ frameId: Schema.String })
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

const SETTLE_AFTER_LOAD = Duration.millis(750)
const TEARDOWN_SETTLE = Duration.seconds(2)
const ATTRIBUTION_BUDGET = Duration.millis(500)
const ATTRIBUTION_INTERVAL = Duration.millis(25)
const TOMBSTONE_GRACE = Duration.seconds(2)

type RenderPhase = 'active' | 'closing' | 'closed'

interface OwnedRender {
  readonly key: number
  readonly targets: Set<string>
  readonly sessions: Set<string>
  readonly pageSessions: Set<string>
  readonly frames: Set<string>
  readonly outstanding: Map<string, string | undefined>
  readonly loaded: Deferred.Deferred<void>
  readonly detached: Deferred.Deferred<void>
  targetId: string | undefined
  main: { readonly sessionId: string } | undefined
  blocked: number
  status: number | undefined
  phase: RenderPhase
}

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
  const renders = new Set<OwnedRender>()
  let nextKey = 0

  const autoAttach = (sessionId: string) =>
    cdp.send(
      'Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
      sessionId
    )
  const enablePage = (owner: OwnedRender, sessionId: string) =>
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
    Effect.repeat(
      Effect.sync(() => frameOwners.get(frameId)),
      {
        schedule: Schedule.spaced(ATTRIBUTION_INTERVAL).pipe(
          Schedule.upTo({ duration: ATTRIBUTION_BUDGET })
        ),
        until: owner => owner !== undefined,
      }
    )

  const handlePaused = Effect.fnUntraced(function* (
    sessionId: string | undefined,
    params: unknown
  ): Effect.fn.Return<void, BrowserError> {
    const paused = yield* decode(PausedRequest)(params)
    const { frameId } = paused
    let owner = frameId === undefined ? undefined : frameOwners.get(frameId)
    if (owner === undefined && frameId !== undefined) owner = yield* awaitAttribution(frameId)
    if (owner === undefined || owner.phase !== 'active') {
      yield* refuse(paused.requestId, sessionId)
      return
    }
    owner.outstanding.set(paused.requestId, sessionId)
    const admitted = yield* Effect.exit(policy.admit(paused.request.url))
    if (owner.outstanding.delete(paused.requestId) && owner.phase === 'active') {
      if (Exit.isFailure(admitted)) {
        if (/^https?:/i.test(paused.request.url)) owner.blocked += 1
        yield* refuse(paused.requestId, sessionId)
      } else yield* cdp.send('Fetch.continueRequest', { requestId: paused.requestId }, sessionId)
    } else yield* refuse(paused.requestId, sessionId)
  })

  const handleAttached = Effect.fnUntraced(function* (
    via: string | undefined,
    params: unknown
  ): Effect.fn.Return<void, BrowserError> {
    const { sessionId, waitingForDebugger, targetInfo } = yield* decode(AttachedEvent)(params)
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
      owner.frames.add(targetInfo.targetId)
      frameOwners.set(targetInfo.targetId, owner)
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
      const decoded = Schema.decodeUnknownResult(DetachedEvent)(event.params)
      if (decoded._tag !== 'Success') return
      const owner = sessionOwners.get(decoded.success.sessionId)
      if (owner?.main?.sessionId === decoded.success.sessionId)
        Deferred.doneUnsafe(owner.detached, Exit.void)
    } else if (event.sessionId === undefined) return
    else if (event.method === 'Page.frameAttached') {
      const owner = sessionOwners.get(event.sessionId)
      const decoded = Schema.decodeUnknownResult(FrameAttachedEvent)(event.params)
      if (owner === undefined || decoded._tag !== 'Success') return
      owner.frames.add(decoded.success.frameId)
      frameOwners.set(decoded.success.frameId, owner)
    } else if (event.method === 'Page.loadEventFired') {
      const owner = sessionOwners.get(event.sessionId)
      if (owner?.main?.sessionId === event.sessionId) Deferred.doneUnsafe(owner.loaded, Exit.void)
    } else if (event.method === 'Network.responseReceived') {
      const owner = sessionOwners.get(event.sessionId)
      if (owner?.main?.sessionId !== event.sessionId) return
      const decoded = Schema.decodeUnknownResult(ResponseReceived)(event.params)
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
        targets: new Set(),
        sessions: new Set(),
        pageSessions: new Set(),
        frames: new Set(),
        outstanding: new Map(),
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
        const created = yield* cdp
          .send('Target.createTarget', { url: 'about:blank' })
          .pipe(Effect.flatMap(decode(Created)))
        owner.targetId = created.targetId
        owner.targets.add(created.targetId)
        owner.frames.add(created.targetId)
        targetOwners.set(created.targetId, owner)
        frameOwners.set(created.targetId, owner)
        const attached = yield* cdp
          .send('Target.attachToTarget', { targetId: created.targetId, flatten: true })
          .pipe(Effect.flatMap(decode(Attached)))
        owner.main = { sessionId: attached.sessionId }
        owner.sessions.add(attached.sessionId)
        sessionOwners.set(attached.sessionId, owner)
        yield* enablePage(owner, attached.sessionId)
        yield* cdp.send('Network.enable', {}, attached.sessionId)
        const navigated = yield* cdp
          .send('Page.navigate', { url }, attached.sessionId)
          .pipe(Effect.flatMap(decode(NavigateResult)))
        if (navigated.errorText !== undefined)
          return yield* fail('navigation', `Chrome could not load ${url}: ${navigated.errorText}`)
        yield* Effect.raceFirst(
          Deferred.await(owner.loaded),
          Deferred.await(cdp.closed).pipe(
            Effect.andThen(Effect.fail(fail('protocol', 'Chrome closed while loading the page')))
          )
        )
        yield* Effect.sleep(SETTLE_AFTER_LOAD)
        const snapshot = yield* cdp
          .send(
            'Runtime.evaluate',
            { expression: snapshotScript(options.maxHtmlChars), returnByValue: true },
            attached.sessionId
          )
          .pipe(
            Effect.flatMap(decode(Evaluated)),
            Effect.flatMap(({ result }) => decode(PageSnapshot)(result.value))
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
