import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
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
} from './browser.ts'
import {
  resolvePublicAddress,
  validateUrl,
  validateUrlSync,
  type AddressResolver,
  type WebNetworkError,
} from './network-policy.ts'
import {
  BrowserProfileError,
  CHROME_READS_DISABLED,
  makeBrowserProfileOwner,
  type BrowserProfileOptions,
} from './profile.ts'

export type RenderFailure = BrowserError | BrowserProfileError

export interface SessionRenderer {
  render(url: string, maxHtmlChars: number): Effect.Effect<RenderedPage, RenderFailure>
  readonly endSession: Effect.Effect<void>
}

export interface SessionRendererOptions {
  readonly dataHome: string
  readonly profile?: BrowserProfileOptions
  readonly resolveAddress?: AddressResolver
  readonly chromeArguments?: readonly string[]
  readonly browserIdle?: Duration.Duration
  readonly renderBudget?: Duration.Duration
  readonly shutdownGrace?: Duration.Duration
  readonly descendantSettle?: Duration.Duration
}

const ACTIVE_RENDERS = 4
const RENDER_BUDGET = Duration.seconds(40)
const BROWSER_IDLE = Duration.minutes(3)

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

interface ShutdownBox {
  current: BrowserShutdown | undefined
}

interface LiveChrome {
  readonly browser: Browser
  readonly host: RenderHost
  readonly scope: Scope.Closeable
  readonly userDataDir: string
  readonly release: () => void
  readonly outcome: ShutdownBox
  idleTimer: ReturnType<typeof setTimeout> | undefined
}

export const makeSessionRenderer = Effect.fnUntraced(function* (
  options: SessionRendererOptions
): Effect.fn.Return<SessionRenderer, never, Scope.Scope> {
  const rendererScope = yield* Effect.scope
  const profile = makeBrowserProfileOwner(options.profile ?? { dataHome: options.dataHome })
  const resolve = options.resolveAddress ?? resolvePublicAddress
  const budget = options.renderBudget ?? RENDER_BUDGET
  const runFork = Effect.runForkWith(yield* Effect.context<never>())
  const chromeLock = yield* Semaphore.make(1)
  const renderSlots = yield* Semaphore.make(ACTIVE_RENDERS)
  const policy = makeRenderSubrequestPolicy(resolve, rendererScope)

  let live: LiveChrome | undefined
  let retained: { readonly userDataDir: string; readonly release: () => void } | undefined
  let activeRenders = 0

  const clearIdleTimer = (current: LiveChrome): void => {
    const timer = current.idleTimer
    if (timer === undefined) return
    current.idleTimer = undefined
    clearTimeout(timer)
  }

  const closeChrome: Effect.Effect<BrowserShutdown> = Effect.gen(function* () {
    const current = live
    if (current === undefined) {
      const held = retained
      if (held === undefined) return { kind: 'settled' as const }
      const previous = yield* retryChromeShutdown(held.userDataDir)
      if (previous.kind !== 'settled') return previous
      retained = undefined
      yield* Effect.sync(held.release)
      return previous
    }
    live = undefined
    clearIdleTimer(current)
    yield* Scope.close(current.scope, Exit.void)
    const outcome = current.outcome.current ?? { kind: 'settled' as const }
    if (outcome.kind === 'settled') yield* Effect.sync(current.release)
    else retained = { userDataDir: current.userDataDir, release: current.release }
    return outcome
  })

  const closeWhenIdle = (current: LiveChrome) =>
    chromeLock.withPermits(1)(
      Effect.suspend(() => {
        if (live !== current || activeRenders > 0 || current.host.active() > 0) return Effect.void
        clearIdleTimer(current)
        return Effect.asVoid(closeChrome)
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
    timer.unref()
    current.idleTimer = timer
  }

  const openChrome: Effect.Effect<LiveChrome, RenderFailure> = Effect.uninterruptible(
    Effect.gen(function* () {
      if (live !== undefined) {
        if (!Deferred.isDoneUnsafe(live.browser.cdp.closed)) {
          clearIdleTimer(live)
          return live
        }
        yield* closeChrome
      }
      if (retained !== undefined) {
        const previous = yield* retryChromeShutdown(retained.userDataDir)
        if (previous.kind === 'unobserved')
          return yield* new BrowserError({
            reason: 'shutdown',
            message: `${previous.message}. The copy stays locked. Dev retries shutdown on the next Chrome read or revoke.`,
          })
        const held = retained
        retained = undefined
        yield* Effect.sync(held.release)
      }
      const now = yield* Clock.currentTimeMillis
      const acquired = yield* profile.acquire(now, { allowEphemeral: true })
      const scope = yield* Scope.fork(rendererScope)
      const outcome: ShutdownBox = { current: undefined }
      const abandon = Scope.close(scope, Exit.void).pipe(
        Effect.andThen(
          Effect.sync(() => {
            const reported = outcome.current
            if (reported === undefined || reported.kind === 'settled') acquired.release()
            else
              retained = {
                userDataDir: acquired.copy.userDataDir,
                release: acquired.release,
              }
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
          ...(options.shutdownGrace === undefined ? {} : { shutdownGrace: options.shutdownGrace }),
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
        userDataDir: acquired.copy.userDataDir,
        release: acquired.release,
        outcome,
        idleTimer: undefined,
      }
      live = current
      return current
    })
  )

  const render = (url: string, maxHtmlChars: number): Effect.Effect<RenderedPage, RenderFailure> =>
    renderSlots
      .withPermits(1)(
        Effect.gen(function* () {
          yield* validateUrl(url).pipe(
            Effect.mapError(
              error => new BrowserError({ reason: 'navigation', message: error.message })
            )
          )
          if (yield* profile.disabled) {
            if (live !== undefined && activeRenders === 0)
              yield* chromeLock.withPermits(1)(Effect.asVoid(closeChrome))
            return yield* new BrowserProfileError({
              reason: 'disabled',
              message: CHROME_READS_DISABLED,
            })
          }
          activeRenders += 1
          return yield* Effect.acquireUseRelease(
            chromeLock.withPermits(1)(openChrome),
            current => current.host.render(url, { timeout: budget, maxHtmlChars }),
            current =>
              Effect.suspend(() => {
                if (live !== current) return Effect.void
                if (Deferred.isDoneUnsafe(current.browser.cdp.closed))
                  return chromeLock.withPermits(1)(
                    Effect.suspend(() =>
                      live === current ? Effect.asVoid(closeChrome) : Effect.void
                    )
                  )
                scheduleIdleClose(current)
                return Effect.void
              })
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                activeRenders -= 1
              })
            )
          )
        })
      )
      .pipe(
        Effect.timeoutOrElse({
          duration: budget,
          orElse: () =>
            Effect.fail(
              new BrowserError({
                reason: 'timeout',
                message: `Chrome did not finish loading ${url} within ${Duration.toSeconds(budget)} seconds`,
              })
            ),
        })
      )

  const endSession = chromeLock.withPermits(1)(Effect.asVoid(closeChrome))
  yield* Scope.addFinalizer(rendererScope, endSession)
  return { render, endSession }
})
