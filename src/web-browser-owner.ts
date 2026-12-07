import './compile-cache-adoption.ts'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Schedule from 'effect/Schedule'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import { isMainEntry } from './installation-root.ts'
import { errorText } from './error-text.ts'
import {
  acquireExclusiveLock,
  acquireRuntime,
  CoordinationError,
  type CoordinationOptions,
} from './runtime-coordination.ts'
import {
  BrowserError,
  launchChrome,
  makeRenderHost,
  retryChromeShutdown,
  type Browser,
  type BrowserShutdown,
  type RenderHost,
  type RenderedPage,
  type SubrequestPolicy,
  type SyncAdmission,
} from './web-browser.ts'
import { connectForAdmin } from './web-browser-client.ts'
import {
  BOOTSTRAP_BUDGET,
  BrowserOwnerError,
  decodeBootstrap,
  decodeRequest,
  encodeLocator,
  encodeReply,
  installationPath,
  MAX_CONTROL_FRAME,
  newRequestId,
  ownerFailure,
  ownerRecorded,
  readFrames,
  readLocator,
  RENDER_BUDGET,
  replyLimit,
  requireSettledOwner,
  REVOKE_SETTLE,
  type FrameChannel,
  type OwnerActivity,
  type OwnerReply,
  type OwnerRequest,
  type RenderFailure,
} from './web-browser-protocol.ts'
import {
  BrowserProfileError,
  browserProfilePaths,
  CHROME_READS_DISABLED,
  makeBrowserProfileOwner,
  privateBrowserDirectory,
  type BrowserProfileOptions,
  type BrowserProfilePaths,
  type BrowserProfileStatus,
  type RevocationOutcome,
} from './web-profile.ts'
import {
  defaultFetchLimits,
  resolvePublicAddress,
  validateUrl,
  validateUrlSync,
  type AddressResolver,
  type WebNetworkError,
} from './web-network.ts'

export { BrowserOwnerError } from './web-browser-protocol.ts'
export {
  makeOwnerBootstrap,
  makeSessionRenderer,
  type SessionRenderer,
} from './web-browser-client.ts'

const wireFailure = (cause: Cause.Cause<RenderFailure>): RenderFailure => {
  const squashed = Cause.squash(cause)
  return squashed instanceof BrowserError ||
    squashed instanceof BrowserProfileError ||
    squashed instanceof BrowserOwnerError
    ? squashed
    : ownerFailure('protocol', errorText(squashed))
}

const MAX_RENDER_CLIENTS = 64
const MAX_CONNECTIONS = MAX_RENDER_CLIENTS + 16
const MAX_QUEUED_RENDERS = 64
const ACTIVE_RENDERS = 4
const FIRST_CLIENT_GRACE = Duration.seconds(10)
const EMPTY_OWNER_GRACE = Duration.seconds(120)
const BROWSER_IDLE = Duration.minutes(3)

const MAX_UNIX_SOCKET_BYTES = 103
const SOCKET_NAME = 'render.sock'

const privateSocketDirectory = (): string => {
  const candidates: readonly (readonly [() => string, string])[] = [
    [() => realpathSync.native(tmpdir()), 'dev-browser-'],
    [() => realpathSync.native('/tmp'), 'dev-b-'],
  ]
  for (const [resolveBase, prefix] of candidates) {
    let base: string
    try {
      base = resolveBase()
    } catch {
      continue
    }
    if (
      Buffer.byteLength(join(base, `${prefix}XXXXXX`, SOCKET_NAME), 'utf8') <= MAX_UNIX_SOCKET_BYTES
    ) {
      const directory = mkdtempSync(join(base, prefix))
      chmodSync(directory, 0o700)
      return directory
    }
  }
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'dev-browser-'))
  chmodSync(directory, 0o700)
  return directory
}

export interface BrowserOwnerStatus {
  readonly profile: BrowserProfileStatus
  readonly owner:
    | { readonly kind: 'absent' }
    | { readonly kind: 'live'; readonly activity: OwnerActivity }
    | { readonly kind: 'unavailable'; readonly message: string }
}

interface BrowserAdmin {
  readonly status: Effect.Effect<BrowserOwnerStatus, BrowserProfileError>
  readonly revoke: (
    wait: Duration.Duration
  ) => Effect.Effect<RevocationOutcome, BrowserProfileError | BrowserOwnerError>
  readonly enable: Effect.Effect<void, BrowserProfileError | BrowserOwnerError>
}

const withStartupGate = <A, E>(
  paths: BrowserProfilePaths,
  operation: Effect.Effect<A, E>
): Effect.Effect<A, E | BrowserOwnerError> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        privateBrowserDirectory(paths.root)
        return acquireExclusiveLock(paths.gate, 'Dev is already serving browser reads.')
      },
      catch: cause => ownerFailure('unavailable', errorText(cause)),
    }),
    () => operation,
    release => Effect.sync(release)
  )

export const makeBrowserAdmin = (options: BrowserProfileOptions): BrowserAdmin => {
  const paths = browserProfilePaths(options.dataHome)
  const profile = makeBrowserProfileOwner(options)
  const live = <A>(
    request: OwnerRequest,
    accept: (reply: OwnerReply) => Effect.Effect<A, BrowserOwnerError>,
    budget: Duration.Duration = BOOTSTRAP_BUDGET
  ): Effect.Effect<A, BrowserOwnerError> =>
    Effect.scoped(
      Effect.flatMap(connectForAdmin(paths), owner =>
        Effect.flatMap(owner.request(request), accept)
      ).pipe(
        Effect.timeoutOrElse({
          duration: budget,
          orElse: () =>
            Effect.fail(
              ownerFailure(
                'protocol',
                'Browser command timed out; result unverified. Check `dev browser status` before retrying.'
              )
            ),
        })
      )
    )
  return {
    status: Effect.gen(function* () {
      const current = yield* profile.status
      const activity = yield* Effect.exit(
        live({ type: 'status', requestId: newRequestId() }, reply =>
          reply.type === 'status'
            ? Effect.succeed({ profile: reply.profile, activity: reply.activity })
            : Effect.fail(ownerFailure('protocol', 'Unexpected browser status reply'))
        )
      )
      if (Exit.isSuccess(activity))
        return {
          profile: { ...current, ...activity.value.profile },
          owner: { kind: 'live', activity: activity.value.activity },
        } satisfies BrowserOwnerStatus
      const locator = readLocator(paths)
      return {
        profile: current,
        owner: ownerRecorded(paths)
          ? {
              kind: 'unavailable',
              message:
                locator === undefined
                  ? 'Dev could not verify its browser record. Chrome may still be running.'
                  : `Dev process ${locator.pid} did not answer. Chrome may still be running.`,
            }
          : { kind: 'absent' },
      } satisfies BrowserOwnerStatus
    }),
    revoke: wait =>
      live(
        { type: 'revoke', requestId: newRequestId(), waitMs: Duration.toMillis(wait) },
        reply =>
          reply.type === 'revoked'
            ? Effect.succeed(reply.outcome)
            : Effect.fail(ownerFailure('protocol', 'Unexpected reply to browser revoke')),
        Duration.sum(Duration.min(wait, REVOKE_SETTLE), Duration.seconds(2))
      ).pipe(
        Effect.catchIf(
          error => error.reason === 'unavailable',
          () =>
            withStartupGate(
              paths,
              Effect.suspend(() =>
                ownerRecorded(paths)
                  ? Effect.as(profile.disable, {
                      kind: 'kept-live',
                      path: paths.userDataDir,
                    } satisfies RevocationOutcome)
                  : profile.revoke(wait)
              )
            )
        )
      ),
    enable: live({ type: 'enable', requestId: newRequestId() }, reply =>
      reply.type === 'enabled'
        ? Effect.void
        : Effect.fail(ownerFailure('protocol', 'Unexpected reply to browser enable'))
    ).pipe(
      Effect.catchIf(
        error => error.reason === 'unavailable',
        () => withStartupGate(paths, profile.enable)
      )
    ),
  }
}

interface OwnerServeOptions {
  readonly profile?: (dataHome: string) => BrowserProfileOptions
  readonly resolveAddress?: AddressResolver
  readonly chromeArguments?: readonly string[]
  readonly browserIdle?: Duration.Duration
  readonly coordination?: CoordinationOptions
  readonly firstClientGrace?: Duration.Duration
  readonly emptyOwnerGrace?: Duration.Duration
  readonly controlHandshakeTimeout?: Duration.Duration
  readonly shutdownGrace?: Duration.Duration
  readonly descendantSettle?: Duration.Duration
}

interface ShutdownBox {
  current: BrowserShutdown | undefined
}

interface LiveChrome {
  readonly browser: Browser
  readonly host: RenderHost
  readonly scope: Scope.Closeable
  readonly release: () => void
  readonly outcome: ShutdownBox
  idleTimer: ReturnType<typeof setTimeout> | undefined
}

interface OwnerClient {
  readonly channel: FrameChannel
  readonly renders: Map<string, Fiber.Fiber<void>>
  rendering: boolean
  closed: boolean
}

const normalizeHostKey = (hostname: string): string => hostname.toLowerCase().replace(/\.+$/, '')

const admitSyncWithCache =
  (admittedHosts: Set<string>) =>
  (url: string): SyncAdmission => {
    const validated = validateUrlSync(url)
    if (!validated.ok) return 'refused'
    return admittedHosts.has(normalizeHostKey(validated.url.hostname)) ? 'admitted' : 'async'
  }

export const makeRenderSubrequestPolicy = (
  resolve: AddressResolver,
  scope: Scope.Scope
): SubrequestPolicy => {
  const inFlightDns = new Map<string, Deferred.Deferred<string, WebNetworkError>>()
  const resolveSingleflight = (hostname: string): Effect.Effect<string, WebNetworkError> =>
    Effect.suspend(() => {
      const key = normalizeHostKey(hostname)
      const existing = inFlightDns.get(key)
      if (existing !== undefined) return Deferred.await(existing)
      return Effect.gen(function* () {
        const current = inFlightDns.get(key)
        if (current !== undefined) return yield* Deferred.await(current)
        const pending = yield* Deferred.make<string, WebNetworkError>()
        inFlightDns.set(key, pending)
        yield* Effect.forkIn(
          resolve(hostname).pipe(
            Effect.onExit(outcome =>
              Effect.sync(() => {
                if (inFlightDns.get(key) === pending) inFlightDns.delete(key)
                Deferred.doneUnsafe(pending, outcome)
              })
            ),
            Effect.ignore
          ),
          scope
        )
        return yield* Deferred.await(pending)
      })
    })
  const admitWithCache = (admittedHosts: Set<string>) => (url: string) =>
    validateUrl(url).pipe(
      Effect.flatMap(valid => {
        const key = normalizeHostKey(valid.hostname)
        if (admittedHosts.has(key)) return Effect.void
        return resolveSingleflight(valid.hostname).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              admittedHosts.add(key)
            })
          ),
          Effect.asVoid
        )
      })
    )
  return {
    admit: url =>
      validateUrl(url).pipe(
        Effect.flatMap(valid => resolveSingleflight(valid.hostname)),
        Effect.asVoid
      ),
    admitSync: (url: string): SyncAdmission => (validateUrlSync(url).ok ? 'async' : 'refused'),
    forRender: () => {
      const admittedHosts = new Set<string>()
      return {
        admit: admitWithCache(admittedHosts),
        admitSync: admitSyncWithCache(admittedHosts),
      }
    },
  }
}

const runBrowserOwner = Effect.fnUntraced(function* (
  dataHome: string,
  options: OwnerServeOptions,
  bootstrap: {
    readonly prepared: (epoch: string, socket: string) => Effect.Effect<void>
    readonly commit: Effect.Effect<void, BrowserOwnerError>
    readonly ready: Effect.Effect<void>
  }
): Effect.fn.Return<void, BrowserOwnerError | BrowserProfileError, Scope.Scope> {
  const ownerScope = yield* Effect.scope
  const paths = browserProfilePaths(dataHome)
  const profileOptions = options.profile?.(dataHome) ?? { dataHome }
  const profile = makeBrowserProfileOwner(profileOptions)
  const resolve = options.resolveAddress ?? resolvePublicAddress
  const runFork = Effect.runForkWith(yield* Effect.context<never>())
  const epoch = randomUUID()
  yield* Effect.try({
    try: () => privateBrowserDirectory(paths.root),
    catch: cause => ownerFailure('bootstrap', errorText(cause)),
  })
  yield* Effect.acquireRelease(
    Effect.try({
      try: () => acquireExclusiveLock(paths.gate, 'Dev already has a browser service running.'),
      catch: cause =>
        ownerFailure(
          cause instanceof CoordinationError ? 'conflict' : 'bootstrap',
          errorText(cause)
        ),
    }).pipe(
      Effect.retry({
        while: error => error.reason === 'conflict',
        schedule: Schedule.spaced(Duration.millis(50)).pipe(
          Schedule.upTo({ duration: Duration.seconds(1) })
        ),
      })
    ),
    release => Effect.sync(release)
  )
  yield* requireSettledOwner(paths)
  yield* acquireRuntime(dataHome, options.coordination).pipe(
    Effect.mapError(error => ownerFailure('bootstrap', error.message))
  )
  const socketDirectory = yield* Effect.acquireRelease(
    Effect.try({
      try: privateSocketDirectory,
      catch: cause => ownerFailure('bootstrap', errorText(cause)),
    }),
    directory => Effect.sync(() => rmSync(directory, { recursive: true, force: true }))
  )
  const socketPath = join(socketDirectory, SOCKET_NAME)

  const clients = new Set<OwnerClient>()
  const state = {
    draining: false,
    queued: 0,
    rendering: 0,
    everConnected: false,
  }
  const chromeLock = yield* Semaphore.make(1)
  const admin = yield* Semaphore.make(1)
  let availableSlots = ACTIVE_RENDERS
  interface SlotWaiter {
    readonly client: OwnerClient
    readonly grant: Deferred.Deferred<void>
    acquired: boolean
    cancelled: boolean
  }
  const waitQueues = new Map<OwnerClient, SlotWaiter[]>()
  const clientOrder: OwnerClient[] = []
  const activePerClient = new Map<OwnerClient, number>()

  const removeWaiter = (waiter: SlotWaiter): void => {
    const queue = waitQueues.get(waiter.client)
    if (queue === undefined) return
    const idx = queue.indexOf(waiter)
    if (idx !== -1) queue.splice(idx, 1)
    if (queue.length === 0) {
      waitQueues.delete(waiter.client)
      const orderIdx = clientOrder.indexOf(waiter.client)
      if (orderIdx !== -1) clientOrder.splice(orderIdx, 1)
    }
  }

  const dispatchSlots = (): void => {
    while (availableSlots > 0 && clientOrder.length > 0) {
      let bestIndex = 0
      const [firstClient] = clientOrder
      if (firstClient === undefined) break
      let bestActive = activePerClient.get(firstClient) ?? 0
      for (let i = 1; i < clientOrder.length; i += 1) {
        const candidateClient = clientOrder[i]
        if (candidateClient === undefined) continue
        const currentActive = activePerClient.get(candidateClient) ?? 0
        if (currentActive < bestActive) {
          bestActive = currentActive
          bestIndex = i
        }
      }
      const chosen = clientOrder[bestIndex]
      if (chosen === undefined) break
      const queue = waitQueues.get(chosen)
      let next: SlotWaiter | undefined
      if (queue !== undefined) {
        while (queue.length > 0) {
          const candidate = queue.shift()
          if (candidate !== undefined && !candidate.cancelled) {
            next = candidate
            break
          }
        }
      }
      clientOrder.splice(bestIndex, 1)
      if (queue !== undefined && queue.length > 0) clientOrder.push(chosen)
      else waitQueues.delete(chosen)
      if (next === undefined) continue
      availableSlots -= 1
      activePerClient.set(chosen, (activePerClient.get(chosen) ?? 0) + 1)
      next.acquired = true
      Deferred.doneUnsafe(next.grant, Exit.void)
    }
  }

  const withFairSlot = <A, E>(
    client: OwnerClient,
    effect: Effect.Effect<A, E>
  ): Effect.Effect<A, E> =>
    Effect.uninterruptibleMask(restore =>
      Effect.suspend(() => {
        let acquired = false
        let released = false
        const releaseSlot = (): void => {
          if (!acquired || released) return
          released = true
          const remaining = (activePerClient.get(client) ?? 1) - 1
          if (remaining <= 0) activePerClient.delete(client)
          else activePerClient.set(client, remaining)
          availableSlots += 1
          dispatchSlots()
        }
        if (availableSlots > 0 && clientOrder.length === 0) {
          availableSlots -= 1
          activePerClient.set(client, (activePerClient.get(client) ?? 0) + 1)
          acquired = true
          return restore(effect).pipe(Effect.ensuring(Effect.sync(releaseSlot)))
        }
        const grant = Deferred.makeUnsafe<void>()
        const waiter: SlotWaiter = { client, grant, acquired: false, cancelled: false }
        let queue = waitQueues.get(client)
        if (queue === undefined) {
          queue = []
          waitQueues.set(client, queue)
          clientOrder.push(client)
        }
        queue.push(waiter)
        return restore(Deferred.await(grant)).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              waiter.cancelled = true
              removeWaiter(waiter)
              if (waiter.acquired) {
                acquired = true
                releaseSlot()
              }
            })
          ),
          Effect.flatMap(() => {
            acquired = true
            return restore(effect).pipe(Effect.ensuring(Effect.sync(releaseSlot)))
          })
        )
      })
    )

  let live: LiveChrome | undefined
  let retained: { readonly release: () => void; readonly message: string } | undefined
  const retire = yield* Deferred.make<void>()
  let emptyTimer: ReturnType<typeof setTimeout> | undefined
  const clearEmptyTimer = (): void => {
    if (emptyTimer === undefined) return
    clearTimeout(emptyTimer)
    emptyTimer = undefined
  }
  const scheduleEmptyRetire = (): void => {
    clearEmptyTimer()
    const graceMs = Duration.toMillis(options.emptyOwnerGrace ?? EMPTY_OWNER_GRACE)
    if (graceMs <= 0) {
      Deferred.doneUnsafe(retire, Exit.void)
      return
    }
    emptyTimer = setTimeout(() => {
      emptyTimer = undefined
      if (clients.size === 0 && !state.draining) Deferred.doneUnsafe(retire, Exit.void)
    }, graceMs)
  }

  const clearIdleTimer = (current: LiveChrome): void => {
    const timer = current.idleTimer
    if (timer === undefined) return
    current.idleTimer = undefined
    clearTimeout(timer)
  }

  const closeChrome = Effect.fnUntraced(function* (
    beforeRelease: Effect.Effect<void> = Effect.void
  ): Effect.fn.Return<BrowserShutdown> {
    const current = live
    if (current === undefined) {
      const previous = yield* retryChromeShutdown(paths.userDataDir)
      if (previous.kind !== 'settled') return previous
      yield* beforeRelease
      const held = retained
      retained = undefined
      if (held !== undefined) yield* Effect.sync(held.release)
      return previous
    }
    live = undefined
    clearIdleTimer(current)
    yield* Scope.close(current.scope, Exit.void)
    const outcome = current.outcome.current ?? { kind: 'settled' as const }
    if (outcome.kind === 'settled') {
      yield* beforeRelease
      yield* Effect.sync(current.release)
    } else retained = { release: current.release, message: outcome.message }
    return outcome
  })

  const closeWhenIdle = (current: LiveChrome) =>
    chromeLock.withPermits(1)(
      Effect.suspend(() => {
        if (live !== current || state.rendering > 0 || current.host.active() > 0) return Effect.void
        clearIdleTimer(current)
        return Effect.asVoid(closeChrome())
      })
    )

  const scheduleIdleClose = (current: LiveChrome): void => {
    if (live !== current) return
    clearIdleTimer(current)
    if (current.host.active() > 0) return
    const delayMs = Duration.toMillis(options.browserIdle ?? BROWSER_IDLE)
    const timer = setTimeout(() => {
      if (current.idleTimer === timer) current.idleTimer = undefined
      runFork(Effect.ignore(closeWhenIdle(current)))
    }, delayMs)
    current.idleTimer = timer
  }

  const policy = makeRenderSubrequestPolicy(resolve, ownerScope)

  const openChrome: Effect.Effect<LiveChrome, BrowserError | BrowserProfileError> =
    Effect.uninterruptible(
      Effect.gen(function* () {
        if (live !== undefined) {
          if (!Deferred.isDoneUnsafe(live.browser.cdp.closed)) {
            clearIdleTimer(live)
            return live
          }
          yield* closeChrome()
        }
        const previous = yield* retryChromeShutdown(paths.userDataDir)
        if (previous.kind === 'unobserved')
          return yield* new BrowserError({
            reason: 'shutdown',
            message: `${previous.message}. The copy stays locked. Dev retries shutdown on the next Chrome read or revoke.`,
          })
        const held = retained
        retained = undefined
        if (held !== undefined) yield* Effect.sync(held.release)
        const now = yield* Clock.currentTimeMillis
        const acquired = yield* profile.acquire(now)
        const scope = yield* Scope.fork(ownerScope)
        const outcome: ShutdownBox = { current: undefined }
        const abandon = Scope.close(scope, Exit.void).pipe(
          Effect.andThen(
            Effect.sync(() => {
              const reported = outcome.current
              if (reported === undefined || reported.kind === 'settled') acquired.release()
              else retained = { release: acquired.release, message: reported.message }
            })
          )
        )
        const browser = yield* launchChrome(
          {
            executable: acquired.chrome,
            userDataDir: acquired.copy.userDataDir,
            extraArguments: [
              `--profile-directory=${acquired.copy.profileDirectory}`,
              ...(options.chromeArguments ?? []),
            ],
            ...(options.shutdownGrace === undefined
              ? {}
              : { shutdownGrace: options.shutdownGrace }),
            ...(options.descendantSettle === undefined
              ? {}
              : { descendantSettle: options.descendantSettle }),
          },
          reported => {
            outcome.current = reported
          }
        ).pipe(
          Scope.provide(scope),
          Effect.tapError(() => abandon)
        )
        const host = yield* makeRenderHost(browser, policy, { prewarm: true }).pipe(
          Scope.provide(scope),
          Effect.tapError(() => abandon)
        )
        const current: LiveChrome = {
          browser,
          host,
          scope,
          release: acquired.release,
          outcome,
          idleTimer: undefined,
        }
        live = current
        return current
      })
    )

  const renderOne = Effect.fnUntraced(function* (
    url: string,
    maxHtmlChars: number
  ): Effect.fn.Return<RenderedPage, RenderFailure> {
    if (state.draining) return yield* ownerFailure('retiring', 'Dev is closing its browser service')
    yield* validateUrl(url).pipe(Effect.mapError(error => ownerFailure('protocol', error.message)))
    if (yield* profile.disabled)
      return yield* new BrowserProfileError({
        reason: 'disabled',
        message: CHROME_READS_DISABLED,
      })
    return yield* Effect.acquireUseRelease(
      chromeLock.withPermits(1)(openChrome),
      current => current.host.render(url, { timeout: RENDER_BUDGET, maxHtmlChars }),
      current =>
        Effect.suspend(() => {
          if (live !== current) return Effect.void
          if (Deferred.isDoneUnsafe(current.browser.cdp.closed))
            return chromeLock.withPermits(1)(
              Effect.suspend(() => (live === current ? Effect.asVoid(closeChrome()) : Effect.void))
            )
          scheduleIdleClose(current)
          return Effect.void
        })
    )
  })

  const admitRender = (
    client: OwnerClient,
    request: Extract<OwnerRequest, { type: 'render' }>
  ): Effect.Effect<OwnerReply> =>
    Effect.suspend(() => {
      if (!client.rendering && renderClients() >= MAX_RENDER_CLIENTS)
        return Effect.succeed<OwnerReply>({
          type: 'failed',
          requestId: request.requestId,
          error: ownerFailure(
            'capacity',
            `At limit of ${MAX_RENDER_CLIENTS} browser readers. Retry later.`
          ),
        })
      if (state.queued >= MAX_QUEUED_RENDERS)
        return Effect.succeed<OwnerReply>({
          type: 'failed',
          requestId: request.requestId,
          error: ownerFailure(
            'capacity',
            `Already ${MAX_QUEUED_RENDERS} browser reads waiting. Retry later.`
          ),
        })
      client.rendering = true
      state.queued += 1
      let waiting = true
      const leaveQueue = Effect.sync(() => {
        if (!waiting) return
        waiting = false
        state.queued -= 1
        notifyIdle()
      })
      const budget = Duration.millis(
        Math.max(1, Math.min(request.budgetMs, Duration.toMillis(RENDER_BUDGET)))
      )
      return withFairSlot(
        client,
        Effect.gen(function* () {
          state.rendering += 1
          return yield* Effect.ensuring(
            Effect.andThen(leaveQueue, renderOne(request.url, request.maxHtmlChars)),
            Effect.sync(() => {
              state.rendering -= 1
              notifyIdle()
            })
          )
        })
      ).pipe(
        Effect.timeoutOrElse({
          duration: budget,
          orElse: () =>
            Effect.fail(
              ownerFailure(
                'capacity',
                `Browser read timed out after ${Duration.toSeconds(budget)} seconds`
              )
            ),
        }),
        Effect.match({
          onFailure: (error: RenderFailure): OwnerReply => ({
            type: 'failed',
            requestId: request.requestId,
            error,
          }),
          onSuccess: (page): OwnerReply => ({
            type: 'rendered',
            requestId: request.requestId,
            page: { ...page, ...(page.status === undefined ? {} : { status: page.status }) },
          }),
        }),
        Effect.ensuring(leaveQueue)
      )
    })

  const idleWaiters = new Set<() => void>()
  const notifyIdle = (): void => {
    if (state.rendering + state.queued !== 0 || idleWaiters.size === 0) return
    const waiters = [...idleWaiters]
    idleWaiters.clear()
    for (const wake of waiters) wake()
  }

  const drainRenders = (wait: Duration.Duration): Effect.Effect<boolean> =>
    Effect.callback<boolean>(resume => {
      if (state.rendering + state.queued === 0) {
        resume(Effect.succeed(true))
        return
      }
      let settled = false
      const wake = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        idleWaiters.delete(wake)
        resume(Effect.succeed(true))
      }
      idleWaiters.add(wake)
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        idleWaiters.delete(wake)
        resume(Effect.succeed(state.rendering + state.queued === 0))
      }, Duration.toMillis(wait))
      return Effect.sync(() => {
        settled = true
        clearTimeout(timer)
        idleWaiters.delete(wake)
      })
    })

  const revokeThroughOwner = (
    wait: Duration.Duration
  ): Effect.Effect<RevocationOutcome, BrowserProfileError | BrowserOwnerError> =>
    admin.withPermits(1)(
      Effect.gen(function* () {
        if (state.draining)
          return yield* ownerFailure('retiring', 'Dev is closing its browser service')
        yield* profile.disable
        const drained = yield* drainRenders(wait)
        if (!drained)
          return { kind: 'kept-live', path: paths.userDataDir } satisfies RevocationOutcome
        return yield* chromeLock.withPermits(1)(
          Effect.gen(function* () {
            if (live === undefined && retained === undefined) return yield* profile.revoke(wait)
            let removed: RevocationOutcome | undefined
            const outcome = yield* closeChrome(
              Effect.flatMap(profile.removeHeldCopy, result =>
                Effect.sync(() => {
                  removed = result
                })
              ).pipe(Effect.orElseSucceed(() => undefined))
            )
            if (outcome.kind !== 'settled' || removed === undefined)
              return { kind: 'kept-live', path: paths.userDataDir } satisfies RevocationOutcome
            return removed
          })
        )
      })
    )

  const enableThroughOwner: Effect.Effect<void, BrowserProfileError | BrowserOwnerError> =
    admin.withPermits(1)(
      Effect.gen(function* () {
        if (state.draining)
          return yield* ownerFailure('retiring', 'Dev is closing its browser service')
        yield* profile.enable
      })
    )

  const renderClients = (): number => [...clients].filter(client => client.rendering).length
  const activity = (): OwnerActivity => ({
    clients: renderClients(),
    rendering: state.rendering,
    queued: state.queued,
    draining: state.draining,
    chrome: live !== undefined,
    ...(retained === undefined ? {} : { unobserved: retained.message }),
  })

  const handle = Effect.fnUntraced(function* (
    client: OwnerClient,
    request: OwnerRequest
  ): Effect.fn.Return<void> {
    if (request.type === 'cancel') {
      const fiber = client.renders.get(request.requestId)
      if (fiber !== undefined) yield* Fiber.interrupt(fiber)
      return
    }
    if (request.type === 'status') {
      const current = yield* Effect.exit(profile.status)
      yield* Effect.sync(() =>
        client.channel.write(
          encodeReply(
            Exit.isSuccess(current)
              ? {
                  type: 'status',
                  requestId: request.requestId,
                  profile: {
                    ...current.value,
                    ...(current.value.chrome === undefined ? {} : { chrome: current.value.chrome }),
                    ...(current.value.copy === undefined ? {} : { copy: current.value.copy }),
                  },
                  activity: activity(),
                }
              : {
                  type: 'failed',
                  requestId: request.requestId,
                  error: wireFailure(current.cause),
                }
          )
        )
      )
      return
    }
    if (request.type === 'revoke') {
      const outcome = yield* Effect.exit(
        revokeThroughOwner(
          Duration.millis(Math.min(request.waitMs, Duration.toMillis(REVOKE_SETTLE)))
        )
      )
      yield* Effect.sync(() =>
        client.channel.write(
          encodeReply(
            Exit.isSuccess(outcome)
              ? { type: 'revoked', requestId: request.requestId, outcome: outcome.value }
              : { type: 'failed', requestId: request.requestId, error: wireFailure(outcome.cause) }
          )
        )
      )
      return
    }
    if (request.type === 'enable') {
      const enabled = yield* Effect.exit(enableThroughOwner)
      yield* Effect.sync(() =>
        client.channel.write(
          encodeReply(
            Exit.isSuccess(enabled)
              ? { type: 'enabled', requestId: request.requestId }
              : { type: 'failed', requestId: request.requestId, error: wireFailure(enabled.cause) }
          )
        )
      )
      return
    }
    const fiber = yield* Effect.forkIn(
      admitRender(client, request).pipe(
        Effect.flatMap(reply => Effect.sync(() => client.channel.write(encodeReply(reply)))),
        Effect.catchCause(() =>
          Effect.sync(() =>
            client.channel.write(
              encodeReply({
                type: 'failed',
                requestId: request.requestId,
                error: ownerFailure('unavailable', 'Dev cancelled the browser read'),
              })
            )
          )
        ),
        Effect.ensuring(
          Effect.sync(() => {
            client.renders.delete(request.requestId)
          })
        ),
        Effect.asVoid
      ),
      ownerScope
    )
    yield* Effect.sync(() => {
      client.renders.set(request.requestId, fiber)
    })
  })

  const acceptClient = (socket: Socket): void => {
    if (clients.size >= MAX_CONNECTIONS || state.draining) {
      socket.destroy()
      return
    }
    clearEmptyTimer()
    const silent = setTimeout(
      () => socket.destroy(),
      Duration.toMillis(options.controlHandshakeTimeout ?? BOOTSTRAP_BUDGET)
    )
    silent.unref()
    const bound: OwnerClient = {
      channel: readFrames(
        socket,
        MAX_CONTROL_FRAME,
        text => {
          const decoded = decodeRequest(text)
          if (decoded._tag !== 'Success') {
            socket.destroy()
            return
          }
          clearTimeout(silent)
          runFork(Effect.ignore(handle(bound, decoded.success)))
        },
        () => {
          clearTimeout(silent)
          if (bound.closed) return
          bound.closed = true
          clients.delete(bound)
          for (const fiber of bound.renders.values()) runFork(Fiber.interrupt(fiber))
          bound.renders.clear()
          if (clients.size === 0 && state.everConnected && !state.draining) scheduleEmptyRetire()
        },
        replyLimit(defaultFetchLimits.maxBytes)
      ),
      renders: new Map(),
      rendering: false,
      closed: false,
    }
    state.everConnected = true
    clients.add(bound)
  }

  yield* Effect.acquireRelease(
    Effect.callback<Server, BrowserOwnerError>(resume => {
      const created = createServer(acceptClient)
      created.unref()
      let listening = false
      created.on('error', cause => {
        if (!listening)
          resume(
            Effect.fail(
              ownerFailure('bootstrap', `Could not open browser connection: ${errorText(cause)}`)
            )
          )
      })
      created.listen(socketPath, () => {
        listening = true
        try {
          chmodSync(socketPath, 0o600)
        } catch (cause) {
          created.close()
          resume(
            Effect.fail(
              ownerFailure('bootstrap', `Could not secure browser connection: ${errorText(cause)}`)
            )
          )
          return
        }
        resume(Effect.succeed(created))
      })
      return Effect.sync(() => {
        if (!listening) created.close()
      })
    }),
    created =>
      Effect.sync(() => {
        for (const client of clients) client.channel.close()
        created.close()
      })
  )

  yield* bootstrap.prepared(epoch, socketPath)
  yield* Effect.timeoutOrElse(bootstrap.commit, {
    duration: BOOTSTRAP_BUDGET,
    orElse: () =>
      Effect.fail(ownerFailure('bootstrap', 'Browser startup not confirmed within ten seconds')),
  })
  yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const temporary = `${paths.locator}.${randomUUID()}.tmp`
        const payload = `${encodeLocator({
          epoch,
          socket: socketPath,
          pid: process.pid,
          startedAt: Date.now(),
          installation: installationPath(),
        })}\n`
        let fd: number | undefined
        let renamed = false
        try {
          fd = openSync(
            temporary,
            constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
            0o600
          )
          writeFileSync(fd, payload, 'utf8')
          closeSync(fd)
          fd = undefined
          renameSync(temporary, paths.locator)
          renamed = true
        } finally {
          if (fd !== undefined) {
            try {
              closeSync(fd)
            } catch {}
          }
          if (!renamed) {
            try {
              rmSync(temporary, { force: true })
            } catch {}
          }
        }
      },
      catch: cause => ownerFailure('bootstrap', errorText(cause)),
    }),
    () =>
      Effect.sync(() => {
        const current = readLocator(paths)
        if (current?.epoch === epoch && live === undefined && retained === undefined)
          rmSync(paths.locator, { force: true })
      })
  )
  yield* bootstrap.ready
  yield* Effect.race(
    Deferred.await(retire),
    Effect.sleep(options.firstClientGrace ?? FIRST_CLIENT_GRACE).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          clients.size === 0 && !state.everConnected ? Effect.void : Deferred.await(retire)
        )
      )
    )
  ).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        clearEmptyTimer()
        state.draining = true
      }).pipe(
        Effect.andThen(
          admin.withPermits(1)(chromeLock.withPermits(1)(Effect.asVoid(closeChrome())))
        )
      )
    )
  )
}, Effect.scoped)

const sendToParent = (message: unknown): void => {
  if (process.connected && process.send !== undefined) process.send(message)
}

const bootstrapChannel = () => {
  const commit = Deferred.makeUnsafe<void, BrowserOwnerError>()
  let autonomous = false
  const send = sendToParent
  process.on('message', (raw: unknown) => {
    const decoded = decodeBootstrap(raw)
    if (decoded._tag !== 'Success' || decoded.success.type !== 'commit') return
    Deferred.doneUnsafe(commit, Exit.void)
  })
  process.on('disconnect', () => {
    if (!autonomous)
      Deferred.doneUnsafe(
        commit,
        Exit.fail(
          ownerFailure('bootstrap', 'Browser startup connection closed before confirmation')
        )
      )
  })
  return {
    prepared: (epoch: string, socket: string) =>
      Effect.sync(() => send({ type: 'prepared', epoch, socket })),
    commit: Deferred.await(commit),
    ready: Effect.sync(() => {
      autonomous = true
      send({ type: 'ready' })
      if (process.connected) process.disconnect?.()
    }),
    failed: (reason: BrowserOwnerError['reason'], message: string) =>
      send({ type: 'bootstrap-failed', reason, message }),
  }
}

const requestOrderlyExit = (): void => {
  process.exitCode = 0
}

const awaitPrepare: Effect.Effect<string> = Effect.callback<string>(resume => {
  const onMessage = (raw: unknown): void => {
    const decoded = decodeBootstrap(raw)
    if (decoded._tag !== 'Success' || decoded.success.type !== 'prepare') return
    process.removeListener('message', onMessage)
    resume(Effect.succeed(decoded.success.dataHome))
  }
  process.on('message', onMessage)
  return Effect.sync(() => process.removeListener('message', onMessage))
})

export const serveBrowserOwner = (options: OwnerServeOptions = {}): void => {
  if (typeof process.send !== 'function') {
    console.error('The shared browser process must be forked with an IPC channel')
    process.exitCode = 2
    return
  }
  const channel = bootstrapChannel()
  process.on('SIGTERM', requestOrderlyExit)
  process.on('SIGINT', requestOrderlyExit)
  NodeRuntime.runMain(
    awaitPrepare.pipe(
      Effect.flatMap(dataHome => runBrowserOwner(dataHome, options, channel)),
      Effect.tapCause(cause =>
        Effect.sync(() => {
          const failure = Cause.squash(cause)
          channel.failed(
            failure instanceof BrowserOwnerError ? failure.reason : 'bootstrap',
            errorText(failure)
          )
        })
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (process.connected) process.disconnect?.()
        })
      )
    ),
    { disableErrorReporting: true }
  )
}

if (isMainEntry('web-browser-owner')) serveBrowserOwner()
