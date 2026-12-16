import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Scope from 'effect/Scope'
import type { WebNetworkError } from '../network.ts'
import {
  decodeAttached,
  decodeCreated,
  decodeEvaluatedValue,
  decodeNavigateResult,
  decodePageSnapshot,
  DISABLED_PAGE_CHANNELS_SCRIPT,
  DISABLED_WORKER_CHANNELS_SCRIPT,
  fail,
  FETCH_PATTERNS,
  NETWORK_ENABLE_PARAMS,
  parseAttachedEvent,
  parsePausedRequest,
  parseResponseReceived,
  parseStringField,
  SKIPPED_RESOURCE_TYPES,
  snapshotScript,
  staticSnapshotScript,
  WORKER_TARGETS,
  type AttachedEvent,
  type BrowserError,
  type PageSnapshot,
  type PausedRequest,
  type RenderedPage,
} from './cdp.ts'
import type { Browser } from './launch.ts'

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
