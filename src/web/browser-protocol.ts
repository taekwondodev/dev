import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  watch,
  type FSWatcher,
} from 'node:fs'
import type { Socket } from 'node:net'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { errorText } from '../core/error-text.ts'
import { INSTALLATION_ROOT } from '../core/installation-root.ts'
import { native } from '../core/native.ts'
import type { BrowserProfilePaths } from './profile-sync.ts'

export class BrowserError extends Schema.TaggedError<
  BrowserError,
  { readonly brand: unique symbol }
>()('BrowserError', {
  reason: Schema.Literals(['launch', 'protocol', 'navigation', 'timeout', 'shutdown']),
  message: Schema.String,
}) {}

export class BrowserProfileError extends Schema.TaggedError<
  BrowserProfileError,
  { readonly brand: unique symbol }
>()('BrowserProfileError', {
  reason: Schema.Literals(['chrome-missing', 'disabled', 'source', 'copy', 'in-use', 'storage']),
  message: Schema.String,
}) {}

export class BrowserOwnerError extends Schema.TaggedError<
  BrowserOwnerError,
  { readonly brand: unique symbol }
>()('BrowserOwnerError', {
  reason: Schema.Literals([
    'bootstrap',
    'conflict',
    'unavailable',
    'capacity',
    'retiring',
    'protocol',
  ]),
  message: Schema.String,
}) {}

export const ownerFailure = (reason: BrowserOwnerError['reason'], message: string) =>
  new BrowserOwnerError({ reason, message })

export type RenderFailure = BrowserError | BrowserProfileError | BrowserOwnerError

export interface RenderedPage {
  readonly finalUrl: string
  readonly title: string
  readonly html: string
  readonly htmlTruncated: boolean
  readonly status: number | undefined
  readonly blockedRequests: number
}

export const RevocationOutcomeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('removed'), path: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('already-absent') }),
  Schema.Struct({ kind: Schema.Literal('kept-live'), path: Schema.String }),
])
export type RevocationOutcome = typeof RevocationOutcomeSchema.Type

export const MAX_CONTROL_FRAME = 16 * 1024
export const MAX_URL_CHARS = 8 * 1024
export const BOOTSTRAP_BUDGET = Duration.seconds(10)
export const RENDER_BUDGET = Duration.seconds(40)
export const REVOKE_SETTLE = Duration.seconds(10)
const WATCH_FALLBACK_MS = 100

export const RequestId = Schema.String.pipe(
  Schema.check(Schema.isMaxLength(64)),
  Schema.brand('dev/web/RequestId')
)
export type RequestId = typeof RequestId.Type

export const asRequestId = Schema.decodeSync(RequestId)
export const newRequestId = (): RequestId => asRequestId(randomUUID())

export const OwnerRequestSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('render'),
    requestId: RequestId,
    url: Schema.String.check(Schema.isMaxLength(MAX_URL_CHARS)),
    budgetMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    maxHtmlChars: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1024)),
  }),
  Schema.Struct({ type: Schema.Literal('cancel'), requestId: RequestId }),
  Schema.Struct({ type: Schema.Literal('status'), requestId: RequestId }),
  Schema.Struct({
    type: Schema.Literal('revoke'),
    requestId: RequestId,
    waitMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({ type: Schema.Literal('enable'), requestId: RequestId }),
])
export type OwnerRequest = typeof OwnerRequestSchema.Type

export const RenderedPageSchema = Schema.Struct({
  finalUrl: Schema.String,
  title: Schema.String,
  html: Schema.String,
  htmlTruncated: Schema.Boolean,
  status: Schema.optional(Schema.Int),
  blockedRequests: Schema.Int,
})

export const CopyStateSchema = Schema.Struct({
  complete: Schema.Boolean,
  source: Schema.String,
  profileDirectory: Schema.String,
  refreshedAt: Schema.Finite,
})

export const ProfileStatusSchema = Schema.Struct({
  chrome: Schema.optional(Schema.String),
  source: Schema.String,
  profileDirectory: Schema.String,
  enabled: Schema.Boolean,
  copy: Schema.optional(CopyStateSchema),
  inUse: Schema.Boolean,
})

export const OwnerActivitySchema = Schema.Struct({
  clients: Schema.Int,
  rendering: Schema.Int,
  queued: Schema.Int,
  draining: Schema.Boolean,
  chrome: Schema.Boolean,
  unobserved: Schema.optional(Schema.String),
})
export type OwnerActivity = typeof OwnerActivitySchema.Type

export const OwnerReplySchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('rendered'),
    requestId: RequestId,
    page: RenderedPageSchema,
  }),
  Schema.Struct({
    type: Schema.Literal('failed'),
    requestId: RequestId,
    error: Schema.Union([BrowserError, BrowserProfileError, BrowserOwnerError]),
  }),
  Schema.Struct({
    type: Schema.Literal('status'),
    requestId: RequestId,
    profile: ProfileStatusSchema,
    activity: OwnerActivitySchema,
  }),
  Schema.Struct({
    type: Schema.Literal('revoked'),
    requestId: RequestId,
    outcome: RevocationOutcomeSchema,
  }),
  Schema.Struct({ type: Schema.Literal('enabled'), requestId: RequestId }),
])
export type OwnerReply = typeof OwnerReplySchema.Type

export const LocatorSchema = Schema.Struct({
  epoch: Schema.String,
  socket: Schema.String,
  pid: Schema.Int,
  startedAt: Schema.Finite,
  installation: Schema.String,
})
export type Locator = typeof LocatorSchema.Type

export const BootstrapMessageSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal('prepare'), dataHome: Schema.String }),
  Schema.Struct({ type: Schema.Literal('commit') }),
])

export const BootstrapReplySchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal('prepared'), epoch: Schema.String, socket: Schema.String }),
  Schema.Struct({ type: Schema.Literal('ready') }),
  Schema.Struct({
    type: Schema.Literal('bootstrap-failed'),
    reason: BrowserOwnerError.fields.reason,
    message: Schema.String,
  }),
])

export const encodeRequest = Schema.encodeSync(Schema.fromJsonString(OwnerRequestSchema))
export const decodeRequest = Schema.decodeUnknownResult(Schema.fromJsonString(OwnerRequestSchema))
export const encodeReply = Schema.encodeSync(Schema.fromJsonString(OwnerReplySchema))
export const decodeReply = Schema.decodeUnknownResult(Schema.fromJsonString(OwnerReplySchema))
export const encodeLocator = Schema.encodeSync(Schema.fromJsonString(LocatorSchema))
export const decodeLocator = Schema.decodeUnknownResult(Schema.fromJsonString(LocatorSchema))
export const decodeBootstrap = Schema.decodeUnknownResult(BootstrapMessageSchema)
export const decodeBootstrapReply = Schema.decodeUnknownResult(BootstrapReplySchema)

let cachedInstallationPath: string | undefined

export const installationPath = (): string => {
  cachedInstallationPath ??= realpathSync.native(INSTALLATION_ROOT)
  return cachedInstallationPath
}

export const replyLimit = (maxHtmlChars: number): number => 3 * maxHtmlChars + 64 * 1024

const frameOf = (text: string): Uint8Array => {
  const byteLength = Buffer.byteLength(text, 'utf8')
  const framed = Buffer.allocUnsafe(4 + byteLength)
  framed.writeUInt32BE(byteLength, 0)
  framed.write(text, 4, byteLength, 'utf8')
  return framed
}

export const watchCondition = <A>(
  directory: string,
  budget: Duration.Duration,
  check: () => { readonly done: boolean; readonly value: A }
): Effect.Effect<A> =>
  Effect.callback<A>(resume => {
    let initial: { readonly done: boolean; readonly value: A }
    try {
      initial = check()
    } catch (cause) {
      resume(Effect.die(cause))
      return
    }
    if (initial.done) {
      resume(Effect.succeed(initial.value))
      return
    }
    let settled = false
    let watcher: FSWatcher | undefined
    const cleanup = () => {
      clearTimeout(deadline)
      clearInterval(fallback)
      if (watcher !== undefined) {
        watcher.close()
        watcher = undefined
      }
    }
    const finish = (value: A) => {
      if (settled) return
      settled = true
      cleanup()
      resume(Effect.succeed(value))
    }
    const failCheck = (cause: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      resume(Effect.die(cause))
    }
    const recheck = () => {
      if (settled) return
      try {
        const current = check()
        if (current.done) finish(current.value)
      } catch (cause) {
        failCheck(cause)
      }
    }
    try {
      watcher = watch(directory, () => recheck())
      watcher.on('error', () => {
        watcher?.close()
        watcher = undefined
      })
    } catch {
      watcher = undefined
    }
    const fallback = setInterval(recheck, WATCH_FALLBACK_MS)
    const deadline = setTimeout(() => {
      try {
        finish(check().value)
      } catch (cause) {
        failCheck(cause)
      }
    }, Duration.toMillis(budget))
    return Effect.sync(() => {
      settled = true
      cleanup()
    })
  })

export interface FrameChannel {
  readonly write: (text: string) => boolean
  readonly close: () => void
}

export const BROWSER_CONNECTION_CLOSED = 'Browser connection closed'

export const readFrames = (
  socket: Socket,
  readLimit: number,
  onFrame: (text: string) => void,
  onBroken: (message: string) => void,
  writeLimit: number = readLimit
): FrameChannel => {
  let pending: Uint8Array[] = []
  let buffered = 0
  let frameLength: number | undefined
  const broken = (message: string): void => {
    onBroken(message)
    socket.destroy()
  }
  const coalesced = (): Buffer => {
    const [only] = pending
    const whole =
      pending.length === 1 && only !== undefined
        ? Buffer.from(only.buffer, only.byteOffset, only.byteLength)
        : Buffer.concat(pending, buffered)
    pending = [whole]
    return whole
  }
  socket.on('data', (chunk: Uint8Array) => {
    if (socket.destroyed) return
    if (buffered + chunk.length > 2 * (4 + readLimit)) {
      broken(`Browser connection exceeded its ${2 * (4 + readLimit)}-byte limit`)
      return
    }
    pending.push(chunk)
    buffered += chunk.length
    for (;;) {
      if (socket.destroyed) return
      if (frameLength === undefined) {
        if (buffered < 4) return
        const length = coalesced().readUInt32BE(0)
        if (length > readLimit) {
          broken(`Browser message too large: ${length} bytes (limit ${readLimit})`)
          return
        }
        frameLength = length
      }
      if (buffered < 4 + frameLength) return
      const whole = coalesced()
      const text = whole.subarray(4, 4 + frameLength).toString('utf8')
      const rest = whole.subarray(4 + frameLength)
      pending = rest.length === 0 ? [] : [rest]
      buffered = rest.length
      frameLength = undefined
      onFrame(text)
    }
  })
  socket.on('error', cause => onBroken(`Browser connection failed: ${errorText(cause)}`))
  socket.on('close', () => onBroken(BROWSER_CONNECTION_CLOSED))
  return {
    write: text => {
      if (socket.destroyed || socket.writableEnded) return false
      if (socket.writableLength > 2 * writeLimit) {
        broken('Browser connection could not send more data')
        return false
      }
      socket.write(frameOf(text))
      return true
    },
    close: () => socket.destroy(),
  }
}

export const readLocator = (paths: BrowserProfilePaths): Locator | undefined => {
  let fd: number
  try {
    fd = openSync(paths.locator, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (cause) {
    if (
      typeof cause === 'object' &&
      cause !== null &&
      'code' in cause &&
      (cause.code === 'ENOENT' || cause.code === 'ELOOP')
    )
      return undefined
    throw cause
  }
  let text: string
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) return undefined
    text = readFileSync(fd, 'utf8')
  } finally {
    try {
      closeSync(fd)
    } catch {}
  }
  const decoded = decodeLocator(text)
  if (decoded._tag !== 'Success') return undefined
  return decoded.success.installation === installationPath() ? decoded.success : undefined
}

export const ownerRecorded = (paths: BrowserProfilePaths): boolean =>
  lstatSync(paths.locator, { throwIfNoEntry: false }) !== undefined

export const requireSettledOwner = (
  paths: BrowserProfilePaths
): Effect.Effect<void, BrowserOwnerError> =>
  Effect.suspend(() =>
    ownerRecorded(paths)
      ? Effect.fail(
          ownerFailure(
            'unavailable',
            `Chrome shutdown is unverified. Stop dev's browser service and Chrome processes for this copy. Verify they are gone before removing ${paths.locator}.`
          )
        )
      : Effect.void
  )

export const gateHeld = (paths: BrowserProfilePaths): boolean => {
  try {
    const probe = native().flockProbe(paths.gate, true)
    return probe !== 'free' && probe !== 'missing'
  } catch {
    return true
  }
}
