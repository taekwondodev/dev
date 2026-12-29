import { isIP } from 'node:net'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FiberSet from 'effect/FiberSet'
import * as Scope from 'effect/Scope'
import { urlMatchesApprovedTarget } from '../authenticated-hosts.ts'
import { isPublicHostname, normalizedHost, validateUrlSync } from '../network.ts'
import {
  decodeAttached,
  decodeCreated,
  decodeCreatedBrowserContext,
  decodeEvaluatedValue,
  decodeNavigateResult,
  decodePageSnapshot,
  DISABLED_PAGE_CHANNELS_SCRIPT,
  fail,
  FETCH_PATTERNS,
  NETWORK_ENABLE_PARAMS,
  parseFrameNavigated,
  parsePausedRequest,
  parseResponseReceived,
  parseStringField,
  SKIPPED_RESOURCE_TYPES,
  snapshotScript,
  type PageSnapshot,
  type RenderedPage,
} from './cdp.ts'
import type { BrowserError } from './error.ts'
import type { Browser } from './launch.ts'

export interface RenderHostOptions {
  readonly resolveHost?: (host: string) => Promise<boolean>
}

export interface RenderOptions {
  readonly timeout: Duration.Duration
  readonly maxHtmlChars: number
  readonly isolatedContext?: boolean
  readonly allowedDocumentHost?: string
  readonly settleQuiet?: Duration.Duration
  readonly settleMax?: Duration.Duration
}

export interface RenderHost {
  render(url: string, options: RenderOptions): Effect.Effect<RenderedPage, BrowserError>
  readonly active: () => number
}

const DEFAULT_SETTLE_QUIET_MS = 150
const DEFAULT_SETTLE_MAX_MS = 4000
const SPA_RECHECK_MS = 150
const MIN_SETTLED_TEXT_CHARS = 200
const TEARDOWN_SETTLE = Duration.seconds(2)
const EMPTY_ERROR_PAGE = 'net::ERR_HTTP_RESPONSE_CODE_FAILURE'

type RenderPhase = 'active' | 'closing' | 'closed'

interface OwnedRender {
  readonly frames: Set<string>
  readonly inFlightNetwork: Set<string>
  readonly activityListeners: Set<() => void>
  readonly loaded: Deferred.Deferred<void>
  readonly detached: Deferred.Deferred<void>
  readonly dnsCache: Map<string, boolean>
  readonly inFlightDns: Map<string, Promise<boolean>>
  readonly allowedDocumentTarget: string | undefined
  documentOrigin: string | undefined
  browserContextId: string | undefined
  targetId: string | undefined
  sessionId: string | undefined
  navigating: boolean
  blocked: number
  refusedNavigationUrl: string | undefined
  status: number | undefined
  phase: RenderPhase
}

const notifyActivity = (owner: OwnedRender): void => {
  for (const listener of owner.activityListeners) listener()
}

const awaitQuiet = (owner: OwnedRender, quietMs: number, maxWaitMs: number): Effect.Effect<void> =>
  Effect.callback<void>(resume => {
    if (maxWaitMs <= 0) {
      resume(Effect.void)
      return Effect.void
    }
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
      if (owner.inFlightNetwork.size === 0) quietTimer = setTimeout(finish, quietMs)
    }
    owner.activityListeners.add(reschedule)
    maxTimer = setTimeout(finish, maxWaitMs)
    reschedule()
    return Effect.sync(() => {
      settled = true
      if (quietTimer !== undefined) clearTimeout(quietTimer)
      if (maxTimer !== undefined) clearTimeout(maxTimer)
      owner.activityListeners.delete(reschedule)
    })
  })

const awaitNextActivityOrTimeout = (owner: OwnedRender, waitMs: number): Effect.Effect<void> =>
  Effect.callback<void>(resume => {
    if (waitMs <= 0 || owner.inFlightNetwork.size > 0) {
      resume(Effect.void)
      return Effect.void
    }
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      owner.activityListeners.delete(onActivity)
      resume(Effect.void)
    }
    const onActivity = () => {
      if (owner.inFlightNetwork.size > 0) finish()
    }
    owner.activityListeners.add(onActivity)
    timer = setTimeout(finish, waitMs)
    return Effect.sync(() => {
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      owner.activityListeners.delete(onActivity)
    })
  })

const parseAllowedSubrequest = (
  url: string
): { readonly kind: 'inline' } | { readonly kind: 'http'; readonly url: URL } | undefined => {
  if (url.startsWith('data:') || url.startsWith('blob:')) return { kind: 'inline' }
  const validated = validateUrlSync(url)
  return validated.ok ? { kind: 'http', url: validated.url } : undefined
}

export const makeRenderHost = Effect.fnUntraced(function* (
  browser: Browser,
  hostOptions: RenderHostOptions = {}
): Effect.fn.Return<RenderHost, BrowserError, Scope.Scope> {
  const { cdp } = browser
  const hostScope = yield* Effect.scope
  const teardowns = yield* FiberSet.make<void, never>()
  const runFork = Effect.runForkWith(yield* Effect.context<never>())
  const resolveHost = hostOptions.resolveHost ?? isPublicHostname
  const sessionOwners = new Map<string, OwnedRender>()
  const frameOwners = new Map<string, OwnedRender>()
  const renders = new Set<OwnedRender>()

  const checkHost = (owner: OwnedRender, host: string): boolean | Promise<boolean> => {
    const normalized = normalizedHost(host)
    if (isIP(normalized) !== 0) return true
    const cached = owner.dnsCache.get(normalized)
    if (cached !== undefined) return cached
    const pending = owner.inFlightDns.get(normalized)
    if (pending !== undefined) return pending
    const lookup = resolveHost(normalized)
      .catch(() => false)
      .then(ok => {
        owner.inFlightDns.delete(normalized)
        owner.dnsCache.set(normalized, ok)
        return ok
      })
    owner.inFlightDns.set(normalized, lookup)
    return lookup
  }

  const postCommand = (method: string, params: unknown, sessionId: string | undefined): void => {
    if (cdp.post === undefined) runFork(Effect.ignore(cdp.send(method, params, sessionId)))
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

  const dispatchPaused = (sessionId: string | undefined, params: unknown): void => {
    const paused = parsePausedRequest(params)
    if (paused === undefined) return
    const owner = paused.frameId === undefined ? undefined : frameOwners.get(paused.frameId)
    if (renders.size === 0 || owner === undefined || owner.phase !== 'active') {
      postRefuse(paused.requestId, sessionId)
      return
    }
    const allowed = parseAllowedSubrequest(paused.url)
    if (allowed === undefined) {
      if (/^https?:/i.test(paused.url)) owner.blocked += 1
      postRefuse(paused.requestId, sessionId)
      return
    }
    if (allowed.kind === 'http' && paused.resourceType === 'Document') {
      const isMainFrame = paused.frameId === owner.targetId
      if (
        owner.allowedDocumentTarget !== undefined &&
        !urlMatchesApprovedTarget(allowed.url, owner.allowedDocumentTarget)
      ) {
        if (isMainFrame) owner.refusedNavigationUrl = paused.url
        postRefuse(paused.requestId, sessionId)
        return
      }
      if (!isMainFrame && allowed.url.origin !== owner.documentOrigin) {
        postRefuse(paused.requestId, sessionId)
        return
      }
    }
    if (paused.resourceType !== undefined && SKIPPED_RESOURCE_TYPES.has(paused.resourceType)) {
      postRefuse(paused.requestId, sessionId)
      return
    }
    if (allowed.kind === 'inline') {
      postContinue(paused.requestId, sessionId)
      return
    }
    const dnsVerdict = checkHost(owner, allowed.url.hostname)
    if (typeof dnsVerdict === 'boolean') {
      if (dnsVerdict) postContinue(paused.requestId, sessionId)
      else {
        owner.blocked += 1
        postRefuse(paused.requestId, sessionId)
      }
      return
    }
    void dnsVerdict.then(ok => {
      if (renders.size === 0 || owner.phase !== 'active') {
        postRefuse(paused.requestId, sessionId)
        return
      }
      if (ok) postContinue(paused.requestId, sessionId)
      else {
        owner.blocked += 1
        postRefuse(paused.requestId, sessionId)
      }
    })
  }

  const unsubscribe = cdp.subscribe(event => {
    if (event.method === 'Fetch.requestPaused') {
      dispatchPaused(event.sessionId, event.params)
      return
    }
    if (event.method === 'Target.detachedFromTarget') {
      const detachedId = parseStringField(event.params, 'sessionId')
      if (detachedId === undefined) return
      const owner = sessionOwners.get(detachedId)
      if (owner === undefined) return
      owner.inFlightNetwork.clear()
      notifyActivity(owner)
      if (owner.sessionId === detachedId) Deferred.doneUnsafe(owner.detached, Exit.void)
      return
    }
    if (event.sessionId === undefined) return
    const owner = sessionOwners.get(event.sessionId)
    if (owner === undefined) return
    if (event.method === 'Page.frameAttached') {
      const frameId = parseStringField(event.params, 'frameId')
      if (frameId === undefined) return
      owner.frames.add(frameId)
      frameOwners.set(frameId, owner)
    } else if (event.method === 'Page.frameNavigated') {
      const navigated = parseFrameNavigated(event.params)
      if (navigated === undefined || navigated.frameId !== owner.targetId) return
      const parsed = validateUrlSync(navigated.url)
      if (parsed.ok) owner.documentOrigin = parsed.url.origin
    } else if (event.method === 'Page.loadEventFired') {
      if (owner.navigating) Deferred.doneUnsafe(owner.loaded, Exit.void)
    } else if (event.method === 'Network.requestWillBeSent') {
      const requestId = parseStringField(event.params, 'requestId')
      if (requestId === undefined) return
      owner.inFlightNetwork.add(requestId)
      notifyActivity(owner)
    } else if (
      event.method === 'Network.loadingFinished' ||
      event.method === 'Network.loadingFailed'
    ) {
      const requestId = parseStringField(event.params, 'requestId')
      if (requestId === undefined) return
      if (owner.inFlightNetwork.delete(requestId)) notifyActivity(owner)
    } else if (event.method === 'Network.responseReceived') {
      const parsed = parseResponseReceived(event.params)
      if (
        parsed !== undefined &&
        parsed.type === 'Document' &&
        (parsed.frameId === undefined || parsed.frameId === owner.targetId)
      )
        owner.status = parsed.status
    }
  })

  const teardown = (owner: OwnedRender): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (owner.phase === 'closed') return Effect.void
      owner.phase = 'closed'
      const { sessionId, targetId, browserContextId } = owner
      return Effect.gen(function* () {
        if (sessionId !== undefined)
          yield* Effect.ignore(
            cdp.send('Emulation.setScriptExecutionDisabled', { value: true }, sessionId)
          )
        if (targetId !== undefined) {
          yield* closeTarget(targetId)
          if (sessionId !== undefined)
            yield* Effect.timeoutOption(Deferred.await(owner.detached), TEARDOWN_SETTLE)
        }
        if (browserContextId !== undefined)
          yield* Effect.ignore(cdp.send('Target.disposeBrowserContext', { browserContextId }))
        if (sessionId !== undefined && sessionOwners.get(sessionId) === owner)
          sessionOwners.delete(sessionId)
        for (const frameId of owner.frames)
          if (frameOwners.get(frameId) === owner) frameOwners.delete(frameId)
        renders.delete(owner)
      }).pipe(Effect.uninterruptible)
    })

  const takeSnapshot = (sessionId: string, maxHtmlChars: number) =>
    cdp
      .send(
        'Runtime.evaluate',
        { expression: snapshotScript(maxHtmlChars), returnByValue: true },
        sessionId
      )
      .pipe(Effect.flatMap(decodeEvaluatedValue), Effect.flatMap(decodePageSnapshot))

  const closedFailure = Deferred.await(cdp.closed).pipe(
    Effect.andThen(Effect.fail(fail('protocol', 'Chrome closed while loading the page')))
  )

  const settleAndSnapshot = Effect.fnUntraced(function* (
    owner: OwnedRender,
    sessionId: string,
    options: RenderOptions
  ): Effect.fn.Return<PageSnapshot, BrowserError> {
    const quietMs =
      options.settleQuiet === undefined
        ? DEFAULT_SETTLE_QUIET_MS
        : Duration.toMillis(options.settleQuiet)
    const maxMs =
      options.settleMax === undefined ? DEFAULT_SETTLE_MAX_MS : Duration.toMillis(options.settleMax)
    const deadline = (yield* Clock.currentTimeMillis) + maxMs
    for (;;) {
      const remaining = Math.max(0, deadline - (yield* Clock.currentTimeMillis))
      yield* Effect.raceFirst(awaitQuiet(owner, quietMs, remaining), closedFailure)
      const snapshot = yield* takeSnapshot(sessionId, options.maxHtmlChars)
      const left = deadline - (yield* Clock.currentTimeMillis)
      if (snapshot.textLength >= MIN_SETTLED_TEXT_CHARS || !snapshot.hasScripts || left <= 0)
        return snapshot
      yield* Effect.raceFirst(
        awaitNextActivityOrTimeout(owner, Math.min(SPA_RECHECK_MS, left)),
        closedFailure
      )
    }
  })

  const render = (url: string, options: RenderOptions): Effect.Effect<RenderedPage, BrowserError> =>
    Effect.gen(function* () {
      const owner: OwnedRender = {
        frames: new Set(),
        inFlightNetwork: new Set(),
        activityListeners: new Set(),
        loaded: yield* Deferred.make<void>(),
        detached: yield* Deferred.make<void>(),
        dnsCache: new Map(),
        inFlightDns: new Map(),
        allowedDocumentTarget: options.allowedDocumentHost,
        documentOrigin: undefined,
        browserContextId: undefined,
        targetId: undefined,
        sessionId: undefined,
        navigating: false,
        blocked: 0,
        refusedNavigationUrl: undefined,
        status: undefined,
        phase: 'active',
      }
      renders.add(owner)
      const refusedNavigationError = (): BrowserError =>
        fail(
          'navigation',
          `Authenticated navigation to ${owner.refusedNavigationUrl} was refused because it left approved target ${options.allowedDocumentHost}. Call read_url with that URL and render: "authenticated" to approve it.`
        )
      const work = Effect.gen(function* () {
        const validated = validateUrlSync(url)
        if (!validated.ok) return yield* fail('navigation', validated.error.message)
        owner.documentOrigin = validated.url.origin
        let created: { readonly targetId: string }
        if (options.isolatedContext === true) {
          const context = yield* cdp
            .send('Target.createBrowserContext', { disposeOnDetach: true })
            .pipe(Effect.flatMap(decodeCreatedBrowserContext))
          owner.browserContextId = context.browserContextId
          const [, target] = yield* Effect.all(
            [
              cdp.send('Browser.setDownloadBehavior', {
                behavior: 'deny',
                browserContextId: context.browserContextId,
              }),
              cdp
                .send('Target.createTarget', {
                  url: 'about:blank',
                  browserContextId: context.browserContextId,
                })
                .pipe(Effect.flatMap(decodeCreated)),
            ],
            { concurrency: 'unbounded' }
          )
          created = target
        } else {
          created = yield* cdp
            .send('Target.createTarget', { url: 'about:blank' })
            .pipe(Effect.flatMap(decodeCreated))
        }
        owner.targetId = created.targetId
        owner.frames.add(created.targetId)
        frameOwners.set(created.targetId, owner)
        const attached = yield* cdp
          .send('Target.attachToTarget', { targetId: created.targetId, flatten: true })
          .pipe(Effect.flatMap(decodeAttached))
        owner.sessionId = attached.sessionId
        sessionOwners.set(attached.sessionId, owner)
        yield* Effect.all(
          [
            cdp.send('Page.enable', {}, attached.sessionId),
            cdp.send('Network.enable', NETWORK_ENABLE_PARAMS, attached.sessionId),
            cdp.send(
              'Emulation.setUserAgentOverride',
              browser.userAgentOverride,
              attached.sessionId
            ),
            cdp.send(
              'Page.addScriptToEvaluateOnNewDocument',
              { source: DISABLED_PAGE_CHANNELS_SCRIPT },
              attached.sessionId
            ),
          ],
          { discard: true, concurrency: 'unbounded' }
        )
        owner.navigating = true
        const navigated = yield* cdp
          .send('Page.navigate', { url: validated.url.href }, attached.sessionId)
          .pipe(Effect.flatMap(decodeNavigateResult))
        if (owner.refusedNavigationUrl !== undefined) return yield* refusedNavigationError()
        if (navigated.errorText !== undefined)
          return yield* fail(
            'navigation',
            navigated.errorText === EMPTY_ERROR_PAGE && owner.status !== undefined
              ? `Chrome could not load ${url}: the site answered HTTP ${owner.status} with an empty page (${navigated.errorText}).`
              : `Chrome could not load ${url}: ${navigated.errorText}`
          )
        yield* Effect.raceFirst(Deferred.await(owner.loaded), closedFailure)
        if (owner.refusedNavigationUrl !== undefined) return yield* refusedNavigationError()
        const snapshot = yield* settleAndSnapshot(owner, attached.sessionId, options)
        if (owner.refusedNavigationUrl !== undefined) return yield* refusedNavigationError()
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
        Effect.onExit(exit =>
          Exit.isSuccess(exit)
            ? Effect.suspend(() => {
                if (owner.phase === 'active') owner.phase = 'closing'
                return FiberSet.run(teardowns)(teardown(owner)).pipe(Effect.asVoid)
              })
            : teardown(owner)
        )
      )
    })

  yield* cdp.send('Fetch.enable', FETCH_PATTERNS)
  yield* Scope.addFinalizer(
    hostScope,
    FiberSet.awaitEmpty(teardowns).pipe(
      Effect.andThen(Effect.ignore(Effect.timeout(cdp.send('Fetch.disable'), Duration.seconds(2)))),
      Effect.andThen(Effect.sync(unsubscribe))
    )
  )
  return {
    render,
    active: () => [...renders].filter(owner => owner.phase === 'active').length,
  }
})
