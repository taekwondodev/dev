import type * as ChildProcessModule from 'node:child_process'
import { createConnection, type Socket } from 'node:net'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import { withCompileCache } from '../core/compile-cache.ts'
import { errorText } from '../core/error-text.ts'
import { runtimeEntryUrl } from '../core/installation-root.ts'
import { withNativeAddon } from '../core/native.ts'
import {
  asRequestId,
  BOOTSTRAP_BUDGET,
  BROWSER_CONNECTION_CLOSED,
  decodeBootstrapReply,
  decodeReply,
  encodeRequest,
  gateHeld,
  MAX_CONTROL_FRAME,
  newRequestId,
  ownerFailure,
  readFrames,
  readLocator,
  RENDER_BUDGET,
  replyLimit,
  requireSettledOwner,
  watchCondition,
  type BrowserOwnerError,
  type FrameChannel,
  type Locator,
  type OwnerReply,
  type OwnerRequest,
  type RenderedPage,
  type RenderFailure,
} from './browser-protocol.ts'
import { defaultFetchLimits } from './network-policy.ts'
import { browserProfilePaths, type BrowserProfilePaths } from './profile-sync.ts'

export { BrowserOwnerError } from './browser-protocol.ts'

export interface SessionRenderer {
  render(url: string, maxHtmlChars: number): Effect.Effect<RenderedPage, RenderFailure>
  readonly endSession: Effect.Effect<void>
}

export interface EnsureOwner {
  readonly ensure: Effect.Effect<void, BrowserOwnerError>
}

interface PendingReply {
  readonly settle: (reply: OwnerReply) => void
  readonly broken: (message: string) => void
}

interface Connection {
  readonly channel: FrameChannel
  readonly pending: Map<string, PendingReply>
  closed: boolean
}

export const makeSessionRenderer = Effect.fnUntraced(function* (options: {
  readonly dataHome: string
  readonly ensureOwner: Effect.Effect<void, BrowserOwnerError>
  readonly renderBudget?: Duration.Duration
}): Effect.fn.Return<SessionRenderer, never, Scope.Scope> {
  const paths = browserProfilePaths(options.dataHome)
  const budget = options.renderBudget ?? RENDER_BUDGET
  const connecting = yield* Semaphore.make(1)
  let connection: Connection | undefined
  let boundEpoch: string | undefined

  const bindSocket = (locator: Locator): Effect.Effect<Connection, BrowserOwnerError> =>
    Effect.callback<Connection, BrowserOwnerError>(resume => {
      let socket: Socket
      try {
        socket = createConnection({ path: locator.socket })
      } catch (cause) {
        resume(Effect.fail(ownerFailure('unavailable', errorText(cause))))
        return Effect.void
      }
      socket.unref()
      let settled = false
      const pending = new Map<string, PendingReply>()
      const current: Connection = {
        pending,
        closed: false,
        channel: readFrames(
          socket,
          replyLimit(defaultFetchLimits.maxBytes),
          text => {
            const decoded = decodeReply(text)
            if (decoded._tag !== 'Success') return
            const waiter = pending.get(decoded.success.requestId)
            pending.delete(decoded.success.requestId)
            waiter?.settle(decoded.success)
          },
          message => {
            current.closed = true
            if (connection === current) connection = undefined
            const waiting = [...pending.values()]
            pending.clear()
            for (const waiter of waiting) waiter.broken(message)
            if (!settled) {
              settled = true
              resume(Effect.fail(ownerFailure('unavailable', message)))
            }
          },
          MAX_CONTROL_FRAME
        ),
      }
      socket.once('connect', () => {
        if (settled) return
        settled = true
        boundEpoch = locator.epoch
        resume(Effect.succeed(current))
      })
      return Effect.sync(() => {
        if (!settled) {
          settled = true
          socket.destroy()
        }
      })
    })

  const awaitSupersession = (epoch: string | undefined): Effect.Effect<void> =>
    Effect.asVoid(
      watchCondition(paths.root, BOOTSTRAP_BUDGET, () => {
        const locator = readLocator(paths)
        const done = locator === undefined || locator.epoch !== epoch || !gateHeld(paths)
        return { done, value: done }
      })
    )

  const connect: Effect.Effect<Connection, BrowserOwnerError> = connecting.withPermits(1)(
    Effect.suspend(() => {
      const current = connection
      if (current !== undefined && !current.closed) return Effect.succeed(current)
      const attempt = Effect.suspend(() => {
        const locator = readLocator(paths)
        return locator === undefined
          ? Effect.fail(ownerFailure('unavailable', 'No shared browser service available'))
          : bindSocket(locator)
      })
      return attempt.pipe(
        Effect.catchTag('BrowserOwnerError', () => Effect.andThen(options.ensureOwner, attempt)),
        Effect.tap(bound =>
          Effect.sync(() => {
            connection = bound
          })
        )
      )
    })
  )

  const exchange = <A>(
    request: (requestId: ReturnType<typeof newRequestId>) => OwnerRequest,
    accept: (
      reply: OwnerReply,
      requestId: ReturnType<typeof newRequestId>
    ) => Effect.Effect<A, RenderFailure>
  ): Effect.Effect<A, RenderFailure> =>
    Effect.flatMap(connect, bound =>
      Effect.callback<OwnerReply, BrowserOwnerError>(resume => {
        const requestId = newRequestId()
        const sent = (): void => {
          bound.pending.set(requestId, {
            settle: reply => resume(Effect.succeed(reply)),
            broken: message => resume(Effect.fail(ownerFailure('unavailable', message))),
          })
          if (!bound.channel.write(encodeRequest(request(requestId)))) {
            bound.pending.delete(requestId)
            resume(Effect.fail(ownerFailure('unavailable', BROWSER_CONNECTION_CLOSED)))
          }
        }
        sent()
        return Effect.sync(() => {
          if (!bound.pending.delete(requestId)) return
          bound.channel.write(encodeRequest({ type: 'cancel', requestId }))
        })
      }).pipe(Effect.flatMap(reply => accept(reply, asRequestId(reply.requestId))))
    )

  const attempt = (url: string, maxHtmlChars: number): Effect.Effect<RenderedPage, RenderFailure> =>
    exchange(
      requestId => ({
        type: 'render',
        requestId,
        url,
        budgetMs: Duration.toMillis(budget),
        maxHtmlChars,
      }),
      reply => {
        if (reply.type === 'rendered')
          return Effect.succeed({ ...reply.page, status: reply.page.status })
        if (reply.type === 'failed') return Effect.fail(reply.error)
        return Effect.fail(ownerFailure('protocol', 'Browser service returned an unexpected reply'))
      }
    )

  const render = (url: string, maxHtmlChars: number): Effect.Effect<RenderedPage, RenderFailure> =>
    Effect.timeoutOrElse(renderWithReconnect(url, maxHtmlChars), {
      duration: budget,
      orElse: () =>
        Effect.fail(
          ownerFailure(
            'unavailable',
            `Browser read timed out after ${Duration.toSeconds(budget)} seconds, including startup and waiting`
          )
        ),
    })

  const renderWithReconnect = (
    url: string,
    maxHtmlChars: number
  ): Effect.Effect<RenderedPage, RenderFailure> =>
    attempt(url, maxHtmlChars).pipe(
      Effect.catchIf(
        error => error._tag === 'BrowserOwnerError' && error.reason === 'unavailable',
        () =>
          Effect.sync(() => {
            const stale = boundEpoch
            connection?.channel.close()
            connection = undefined
            return stale
          }).pipe(Effect.flatMap(awaitSupersession), Effect.andThen(attempt(url, maxHtmlChars)))
      )
    )

  const endSession = Effect.sync(() => {
    const current = connection
    connection = undefined
    current?.channel.close()
  })
  yield* Scope.addFinalizer(yield* Effect.scope, endSession)
  return { render, endSession }
})

export const connectForAdmin = (
  paths: BrowserProfilePaths
): Effect.Effect<
  {
    readonly request: (request: OwnerRequest) => Effect.Effect<OwnerReply, BrowserOwnerError>
    readonly close: Effect.Effect<void>
  },
  BrowserOwnerError,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const locator = readLocator(paths)
    if (locator === undefined)
      return yield* ownerFailure('unavailable', 'No browser service available')
    const socket = yield* Effect.acquireRelease(
      Effect.try({
        try: () => createConnection({ path: locator.socket }),
        catch: cause => ownerFailure('unavailable', errorText(cause)),
      }),
      acquired => Effect.sync(() => acquired.destroy())
    )
    socket.unref()
    const bound = yield* Effect.callback<
      { readonly channel: FrameChannel; readonly pending: Map<string, PendingReply> },
      BrowserOwnerError
    >(resume => {
      const pending = new Map<string, PendingReply>()
      let settled = false
      const channel = readFrames(
        socket,
        replyLimit(defaultFetchLimits.maxBytes),
        text => {
          const decoded = decodeReply(text)
          if (decoded._tag !== 'Success') return
          const waiter = pending.get(decoded.success.requestId)
          pending.delete(decoded.success.requestId)
          waiter?.settle(decoded.success)
        },
        message => {
          const waiting = [...pending.values()]
          pending.clear()
          for (const waiter of waiting) waiter.broken(message)
          if (!settled) {
            settled = true
            resume(Effect.fail(ownerFailure('unavailable', message)))
          }
        },
        MAX_CONTROL_FRAME
      )
      socket.once('connect', () => {
        if (settled) return
        settled = true
        resume(Effect.succeed({ channel, pending }))
      })
      return Effect.void
    })
    return {
      close: Effect.sync(() => bound.channel.close()),
      request: (request: OwnerRequest) =>
        Effect.callback<OwnerReply, BrowserOwnerError>(resume => {
          bound.pending.set(request.requestId, {
            settle: reply => resume(Effect.succeed(reply)),
            broken: message => resume(Effect.fail(ownerFailure('unavailable', message))),
          })
          if (!bound.channel.write(encodeRequest(request))) {
            bound.pending.delete(request.requestId)
            resume(Effect.fail(ownerFailure('unavailable', BROWSER_CONNECTION_CLOSED)))
          }
          return Effect.sync(() => {
            bound.pending.delete(request.requestId)
          })
        }),
    }
  })

const OWNER_ENTRY = runtimeEntryUrl('web-browser-owner')

export const makeOwnerBootstrap = (options: {
  readonly dataHome: string
  readonly entry?: URL
  readonly onFailure?: (message: string) => void
  readonly bootstrapBudget?: Duration.Duration
}): EnsureOwner => {
  const paths = browserProfilePaths(options.dataHome)
  const entry = fileURLToPath(options.entry ?? OWNER_ENTRY)
  const bootstrapBudget = options.bootstrapBudget ?? BOOTSTRAP_BUDGET
  const spawn = Effect.callback<void, BrowserOwnerError>(resume => {
    const childProcess: typeof ChildProcessModule = process.getBuiltinModule('node:child_process')
    let child: ChildProcessModule.ChildProcess
    try {
      child = childProcess.fork(entry, [], {
        cwd: dirname(paths.root),
        detached: true,
        execArgv: [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: withNativeAddon(withCompileCache({ ...process.env, DEV_DATA_HOME: options.dataHome })),
      })
    } catch (cause) {
      resume(Effect.fail(ownerFailure('bootstrap', errorText(cause))))
      return
    }
    let transferred = false
    let settled = false
    const settle = (result: Effect.Effect<void, BrowserOwnerError>): void => {
      if (settled) return
      settled = true
      resume(result)
    }
    const abandon = (message: string): void => {
      if (!transferred) {
        try {
          child.kill('SIGKILL')
        } catch {}
      }
      settle(Effect.fail(ownerFailure('bootstrap', message)))
    }
    const sendIpc = (message: Record<string, unknown>): void => {
      if (!child.connected) {
        abandon('Browser service closed its startup channel')
        return
      }
      try {
        child.send(message, cause => {
          if (cause !== null) abandon(errorText(cause))
        })
      } catch (cause) {
        abandon(errorText(cause))
      }
    }
    child.on('message', (raw: unknown) => {
      const decoded = decodeBootstrapReply(raw)
      if (decoded._tag !== 'Success') return
      const reply = decoded.success
      if (reply.type === 'prepared') {
        transferred = true
        sendIpc({ type: 'commit' })
        return
      }
      if (reply.type === 'ready') {
        child.unref()
        settle(Effect.void)
        return
      }
      options.onFailure?.(reply.message)
      if (!transferred) {
        try {
          child.kill('SIGKILL')
        } catch {}
      }
      settle(Effect.fail(ownerFailure(reply.reason, reply.message)))
    })
    child.on('error', cause => abandon(errorText(cause)))
    child.once('exit', () => {
      if (transferred && readLocator(paths) !== undefined) {
        settle(Effect.void)
        return
      }
      abandon('Browser service stopped during startup')
    })
    sendIpc({ type: 'prepare', dataHome: options.dataHome })
    return Effect.sync(() => {
      if (transferred) {
        try {
          if (child.connected) child.disconnect()
        } catch {}
        child.unref()
      } else {
        try {
          child.kill('SIGKILL')
        } catch {}
      }
    })
  }).pipe(
    Effect.timeoutOrElse({
      duration: bootstrapBudget,
      orElse: () =>
        Effect.fail(ownerFailure('bootstrap', 'Browser service not ready within ten seconds')),
    })
  )
  type GateOutcome = 'published' | 'free' | 'held'
  const gateOutcome = (): GateOutcome => {
    if (readLocator(paths) !== undefined) return 'published'
    return gateHeld(paths) ? 'held' : 'free'
  }
  const awaitGateOutcome: Effect.Effect<GateOutcome> = watchCondition(
    paths.root,
    bootstrapBudget,
    () => {
      const outcome = gateOutcome()
      return { done: outcome !== 'held', value: outcome }
    }
  )
  const heldWithoutOwner = ownerFailure(
    'bootstrap',
    'Dev locked browser startup but no browser service was ready within ten seconds'
  )
  const followPublication: Effect.Effect<void, BrowserOwnerError> = Effect.flatMap(
    awaitGateOutcome,
    outcome =>
      outcome === 'published'
        ? Effect.void
        : Effect.fail(
            outcome === 'held'
              ? heldWithoutOwner
              : ownerFailure('bootstrap', 'Browser startup ended without a running service')
          )
  )
  const spawnOrFollow: Effect.Effect<void, BrowserOwnerError> = spawn.pipe(
    Effect.catchIf(
      error => error.reason === 'conflict',
      () => followPublication
    )
  )
  const follow = (outcome: GateOutcome): Effect.Effect<void, BrowserOwnerError> => {
    switch (outcome) {
      case 'published':
        return Effect.void
      case 'free':
        return spawnOrFollow
      case 'held':
        return Effect.fail(heldWithoutOwner)
    }
  }
  const starting = Semaphore.makeUnsafe(1)
  return {
    ensure: starting.withPermits(1)(
      Effect.suspend(() =>
        gateHeld(paths)
          ? Effect.flatMap(awaitGateOutcome, follow)
          : Effect.andThen(requireSettledOwner(paths), spawnOrFollow)
      )
    ),
  }
}
