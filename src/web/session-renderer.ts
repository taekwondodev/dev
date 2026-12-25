import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import { errorText } from '../core/error-text.ts'
import { native as nativeAddon } from '../core/native.ts'
import {
  BrowserError,
  launchChrome,
  makeRenderHost,
  retryChromeShutdown,
  type Browser,
  type BrowserShutdown,
  type RenderHost,
  type RenderedPage,
} from './browser.ts'
import { validateUrl } from './network.ts'
import {
  BrowserProfileError,
  browserProfilePaths,
  findChrome,
  makeBrowserProfileOwner,
  privateBrowserDirectory,
  type BrowserProfileOptions,
} from './profile.ts'

export type RenderFailure = BrowserError | BrowserProfileError

export interface SessionRenderOptions {
  readonly authenticated?: boolean
  readonly allowedDocumentHost?: string
}

export interface SessionRenderer {
  render(
    url: string,
    maxHtmlChars: number,
    options?: SessionRenderOptions
  ): Effect.Effect<RenderedPage, RenderFailure>
  readonly endSession: Effect.Effect<void>
}

export interface SessionRendererOptions {
  readonly dataHome: string
  readonly profile?: BrowserProfileOptions
  readonly chromeArguments?: readonly string[]
  readonly resolveHost?: (host: string) => Promise<boolean>
  readonly browserIdle?: Duration.Duration
  readonly renderBudget?: Duration.Duration
  readonly shutdownGrace?: Duration.Duration
  readonly descendantSettle?: Duration.Duration
}

const ACTIVE_RENDERS = 4
const RENDER_BUDGET = Duration.seconds(40)
const BROWSER_IDLE = Duration.minutes(3)
const CLEAN_PREFIX = 'clean-'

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

interface AcquiredLaunch {
  readonly executable: string
  readonly userDataDir: string
  readonly extraArguments: readonly string[]
  readonly release: () => void
}

const removeDirectoryBelow = (root: string, target: string): void => {
  try {
    const info = lstatSync(target, { throwIfNoEntry: false })
    if (info === undefined) return
    if (info.isSymbolicLink()) {
      rmSync(target, { force: true })
      return
    }
    const realRoot = realpathSync.native(root)
    const realTarget = realpathSync.native(target)
    if (realTarget !== realRoot && realTarget.startsWith(`${realRoot}/`))
      nativeAddon().removePathRecursive(realTarget)
  } catch {}
}

const acquireCleanLaunch = (
  dataHome: string,
  chromeExecutables: readonly string[] | undefined
): Effect.Effect<AcquiredLaunch, BrowserProfileError> =>
  Effect.try({
    try: () => {
      const executable = findChrome(chromeExecutables)
      if (executable === undefined)
        throw new BrowserProfileError({
          reason: 'chrome-missing',
          message: 'Google Chrome is not installed in /Applications or ~/Applications.',
        })
      const paths = browserProfilePaths(dataHome)
      privateBrowserDirectory(paths.root)
      const userDataDir = join(paths.root, `${CLEAN_PREFIX}${randomUUID()}`)
      privateBrowserDirectory(userDataDir)
      let released = false
      return {
        executable,
        userDataDir,
        extraArguments: [],
        release: () => {
          if (released) return
          released = true
          removeDirectoryBelow(paths.root, userDataDir)
        },
      }
    },
    catch: cause =>
      cause instanceof BrowserProfileError
        ? cause
        : new BrowserProfileError({
            reason: 'storage',
            message: `Clean Chrome directory failed: ${errorText(cause)}`,
          }),
  })

const makeChromePool = Effect.fnUntraced(function* (
  options: SessionRendererOptions,
  acquireLaunch: (now: number) => Effect.Effect<AcquiredLaunch, BrowserProfileError>,
  isolatedContext: boolean,
  retainedNotice: string
) {
  const rendererScope = yield* Effect.scope
  const budget = options.renderBudget ?? RENDER_BUDGET
  const runFork = Effect.runForkWith(yield* Effect.context<never>())
  const chromeLock = yield* Semaphore.make(1)
  const renderSlots = yield* Semaphore.make(ACTIVE_RENDERS)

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
            message: `${previous.message}. ${retainedNotice} Dev retries shutdown on the next Chrome read.`,
          })
        const held = retained
        retained = undefined
        yield* Effect.sync(held.release)
      }
      const now = yield* Clock.currentTimeMillis
      const acquired = yield* acquireLaunch(now)
      const scope = yield* Scope.fork(rendererScope)
      const outcome: ShutdownBox = { current: undefined }
      const abandon = Scope.close(scope, Exit.void).pipe(
        Effect.andThen(
          Effect.sync(() => {
            const reported = outcome.current
            if (reported === undefined || reported.kind === 'settled') acquired.release()
            else
              retained = {
                userDataDir: acquired.userDataDir,
                release: acquired.release,
              }
          })
        )
      )
      const browser = yield* launchChrome(
        {
          executable: acquired.executable,
          userDataDir: acquired.userDataDir,
          extraArguments: [...acquired.extraArguments, ...(options.chromeArguments ?? [])],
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
      const host = yield* makeRenderHost(
        browser,
        options.resolveHost === undefined ? {} : { resolveHost: options.resolveHost }
      ).pipe(
        Scope.provide(scope),
        Effect.tapError(() => abandon)
      )
      const current: LiveChrome = {
        browser,
        host,
        scope,
        userDataDir: acquired.userDataDir,
        release: acquired.release,
        outcome,
        idleTimer: undefined,
      }
      live = current
      return current
    })
  )

  const render = (
    url: string,
    maxHtmlChars: number,
    allowedDocumentHost: string | undefined
  ): Effect.Effect<RenderedPage, RenderFailure> =>
    renderSlots
      .withPermits(1)(
        Effect.gen(function* () {
          yield* validateUrl(url).pipe(
            Effect.mapError(
              error => new BrowserError({ reason: 'navigation', message: error.message })
            )
          )
          activeRenders += 1
          return yield* Effect.acquireUseRelease(
            chromeLock.withPermits(1)(openChrome),
            current =>
              current.host.render(url, {
                timeout: budget,
                maxHtmlChars,
                isolatedContext,
                ...(allowedDocumentHost === undefined ? {} : { allowedDocumentHost }),
              }),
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

  const close = chromeLock.withPermits(1)(Effect.asVoid(closeChrome))
  return { render, close }
})

export const makeSessionRenderer = Effect.fnUntraced(function* (
  options: SessionRendererOptions
): Effect.fn.Return<SessionRenderer, never, Scope.Scope> {
  const rendererScope = yield* Effect.scope
  const profileOptions = options.profile ?? { dataHome: options.dataHome }
  const profileOwner = makeBrowserProfileOwner(profileOptions)
  const cleanPool = yield* makeChromePool(
    options,
    () => acquireCleanLaunch(profileOptions.dataHome, profileOptions.chromeExecutables),
    true,
    'The clean Chrome directory stays retained.'
  )
  const authenticatedPool = yield* makeChromePool(
    options,
    now =>
      profileOwner.acquire(now, { allowEphemeral: true }).pipe(
        Effect.map(acquired => ({
          executable: acquired.chrome,
          userDataDir: acquired.copy.userDataDir,
          extraArguments: [`--profile-directory=${acquired.copy.profileDirectory}`],
          release: acquired.release,
        }))
      ),
    false,
    'The copy stays locked.'
  )

  const render = (
    url: string,
    maxHtmlChars: number,
    renderOptions?: SessionRenderOptions
  ): Effect.Effect<RenderedPage, RenderFailure> =>
    renderOptions?.authenticated === true
      ? authenticatedPool.render(url, maxHtmlChars, renderOptions.allowedDocumentHost)
      : cleanPool.render(url, maxHtmlChars, undefined)

  const endSession = Effect.all([cleanPool.close, authenticatedPool.close], {
    concurrency: 'unbounded',
    discard: true,
  })
  yield* Scope.addFinalizer(rendererScope, endSession)
  return { render, endSession }
})
