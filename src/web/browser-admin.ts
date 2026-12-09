import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { errorText } from '../core/error-text.ts'
import { acquireExclusiveLock } from '../core/runtime-coordination.ts'
import { connectForAdmin } from './browser-client.ts'
import {
  BOOTSTRAP_BUDGET,
  newRequestId,
  ownerFailure,
  ownerRecorded,
  readLocator,
  REVOKE_SETTLE,
  type BrowserOwnerError,
  type OwnerActivity,
  type OwnerReply,
  type OwnerRequest,
} from './browser-protocol.ts'
import {
  browserProfilePaths,
  makeBrowserProfileOwner,
  privateBrowserDirectory,
  type BrowserProfileError,
  type BrowserProfileOptions,
  type BrowserProfilePaths,
  type BrowserProfileStatus,
  type RevocationOutcome,
} from './profile.ts'

export interface BrowserOwnerStatus {
  readonly profile: BrowserProfileStatus
  readonly owner:
    | { readonly kind: 'absent' }
    | { readonly kind: 'live'; readonly activity: OwnerActivity }
    | { readonly kind: 'unavailable'; readonly message: string }
}

export interface BrowserAdmin {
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
