import { spawn, type ChildProcess } from 'node:child_process'
import { resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Schedule from 'effect/Schedule'
import * as Scope from 'effect/Scope'
import * as Semaphore from 'effect/Semaphore'
import { errorText } from '../../core/error-text.ts'
import {
  observeFamily,
  processInfo,
  processTable,
  type ObservedProcess,
} from '../../core/process-family.ts'
import type { DnsAddress } from '../network.ts'
import {
  decodeUserAgentOverride,
  fail,
  makeCdpClient,
  type CdpClient,
  type UserAgentOverride,
} from './cdp.ts'
import type { BrowserError } from './error.ts'
import { startLoopbackProxy } from './proxy.ts'

export interface ChromeLaunch {
  readonly executable: string
  readonly userDataDir: string
  readonly extraArguments?: readonly string[]
  readonly shutdownGrace?: Duration.Duration
  readonly descendantSettle?: Duration.Duration
  readonly resolveProxyAddress?: (hostname: string) => Promise<readonly DnsAddress[]>
}

const chromeArguments = (launch: ChromeLaunch, proxyUrl: string): readonly string[] => [
  '--headless=new',
  '--remote-debugging-pipe',
  `--user-data-dir=${launch.userDataDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--use-mock-keychain',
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
  `--proxy-server=${proxyUrl}`,
  '--proxy-bypass-list=<-loopback>',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-gpu',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,AudioServiceOutOfProcess',
  '--disk-cache-size=16777216',
  '--js-flags=--max-old-space-size=256',
  '--mute-audio',
  '--hide-scrollbars',
  '--window-size=1280,2000',
  ...(launch.extraArguments ?? []),
  'about:blank',
]

export interface Browser {
  readonly cdp: CdpClient
  readonly pid: number
  readonly userAgentOverride: UserAgentOverride
}

const CHROME_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'USER',
  'LOGNAME',
  'SHELL',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
] as const

export const chromeEnvironment = (source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {}
  for (const key of CHROME_ENV_ALLOWLIST) {
    const value = source[key]
    if (value !== undefined) env[key] = value
  }
  return env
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
      const proxy = yield* startLoopbackProxy(
        launch.resolveProxyAddress === undefined
          ? {}
          : { resolveAddress: launch.resolveProxyAddress }
      )
      const child = yield* Effect.try({
        try: () =>
          spawn(launch.executable, [...chromeArguments(launch, proxy.url)], {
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
      const [, userAgentOverride] = yield* Effect.timeoutOrElse(
        Effect.all(
          [
            cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }),
            cdp.send('Browser.getVersion').pipe(Effect.flatMap(decodeUserAgentOverride)),
          ],
          { concurrency: 'unbounded' }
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
      return { browser: { cdp, pid, userAgentOverride } satisfies Browser, close }
    }),
    ({ close }) => close
  ).pipe(Effect.map(({ browser }) => browser))
