import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { WorkspaceAuthority } from '../workspace/authority.ts'
import { defaultAuthorityRoot } from '../workspace/authority-root.ts'
import { conversationRecordFromCanonical } from '../workspace/attachment.ts'
import {
  type ConversationIdentity,
  conversationInUse,
  retentionFacts,
  withBatchedDisposableConversations,
} from '../workspace/retention.ts'
import { RETAINED_CONVERSATIONS, newestFirst } from './conversation-retention.ts'
import { WorkStore, type ProtectedReferences } from '../work/store.ts'
import { errorText } from '../core/error-text.ts'
import { native, type VerifiedUnlinkTuple } from '../core/native.ts'
import { canonicalPath } from '../workspace/paths.ts'
import { effectiveUid } from '../workspace/platform.ts'

const Header = Schema.Struct({
  type: Schema.Literal('session'),
  id: Schema.NonEmptyString,
  timestamp: Schema.NonEmptyString,
  cwd: Schema.NonEmptyString,
})
const decodeHeader = Schema.decodeUnknownSync(Schema.fromJsonString(Header))

export class CleanupError extends Schema.TaggedError<
  CleanupError,
  { readonly brand: unique symbol }
>()('CleanupError', {
  message: Schema.String,
}) {}
const cleanupError = (cause: unknown) => new CleanupError({ message: errorText(cause) })

interface Candidate {
  readonly name: string
  readonly path: string
  readonly sessionId: string
  readonly modifiedAt: bigint
  readonly dev: string
  readonly ino: string
  readonly mtimeNs: string
  identity: ConversationIdentity | undefined
  eligible: boolean
}

const inventory = (directory: string, retained: number): readonly Candidate[] => {
  const uid = effectiveUid()
  const entries = native().scanSessionDirectory(directory, uid, retained)
  const candidates: Candidate[] = []
  for (const [name, line, dev, ino, mtimeNs] of entries) {
    try {
      const sessionId = decodeHeader(line).id
      candidates.push({
        name,
        path: join(directory, name),
        sessionId,
        modifiedAt: BigInt(mtimeNs),
        dev,
        ino,
        mtimeNs,
        identity: undefined,
        eligible: false,
      })
    } catch {
      continue
    }
  }
  return candidates
}

const scanExcessCategories = (
  home: string,
  retained: number
): readonly { readonly directory: string; readonly candidates: readonly Candidate[] }[] => {
  const scanned: { readonly directory: string; readonly candidates: readonly Candidate[] }[] = []
  for (const category of ['sessions', 'child-sessions']) {
    const directory = join(home, category)
    try {
      if (realpathSync.native(directory) !== directory) continue
      const candidates = inventory(directory, retained)
      if (candidates.length > retained) scanned.push({ directory, candidates })
    } catch {
      continue
    }
  }
  return scanned
}

export const cleanConversationsWithProtected = Effect.fnUntraced(function* (
  dataHome: string,
  protectedData: ProtectedReferences,
  authorityRoot: string = defaultAuthorityRoot(),
  retained: number = RETAINED_CONVERSATIONS
) {
  const home = yield* Effect.try({
    try: () => {
      const resolved = realpathSync.native(dataHome)
      const directInfo = lstatSync(dataHome)
      const resolvedInfo = resolved === dataHome ? directInfo : lstatSync(resolved)
      if (!directInfo.isDirectory() || resolvedInfo.uid !== effectiveUid())
        throw new Error('Cleanup requires a data home of the current user, without a symlink')
      return resolved
    },
    catch: cleanupError,
  })
  const scannedCategories = scanExcessCategories(home, retained)
  if (scannedCategories.length === 0) return 0
  const sessions = new Set<string>(protectedData.sessionIds)
  const files = new Set(
    yield* Effect.try({
      try: () => protectedData.files.map(path => canonicalPath(path).path),
      catch: cleanupError,
    })
  )
  const authority = yield* Effect.acquireRelease(
    Effect.try({ try: () => new WorkspaceAuthority(authorityRoot), catch: cleanupError }),
    value => Effect.sync(() => value.close())
  )
  return yield* Effect.try({
    try: () => {
      authority.initialize()
      const facts = retentionFacts(authority)
      const identify = (candidate: Candidate): ConversationIdentity | undefined => {
        if (sessions.has(candidate.sessionId) || files.has(candidate.path)) return undefined
        try {
          const identity = conversationRecordFromCanonical({
            sessionId: candidate.sessionId,
            sessionFile: candidate.path,
            dataHome: home,
          })
          return facts.retains(identity) ? undefined : identity
        } catch {
          return undefined
        }
      }
      let removed = 0
      for (const { directory, candidates } of scannedCategories) {
        const ordered = candidates.toSorted(newestFirst)
        let kept = 0
        for (const candidate of ordered) {
          const identity = identify(candidate)
          if (identity === undefined) continue
          if (kept < retained) {
            if (conversationInUse(authority, identity)) continue
            kept += 1
          }
          candidate.identity = identity
          candidate.eligible = true
        }
        const expired = ordered
          .filter(
            (candidate): candidate is Candidate & { readonly identity: ConversationIdentity } =>
              candidate.eligible && candidate.identity !== undefined
          )
          .slice(retained)
        if (expired.length === 0) continue
        try {
          withBatchedDisposableConversations(authority, home, disposeIdentities => {
            disposeIdentities(expired, disposable => {
              const tuples: VerifiedUnlinkTuple[] = disposable.map(candidate => [
                candidate.name,
                candidate.dev,
                candidate.ino,
                candidate.mtimeNs,
              ])
              removed += native().unlinkVerifiedFiles(directory, tuples)
            })
          })
        } catch {
          continue
        }
      }
      return removed
    },
    catch: cleanupError,
  })
})

export const cleanConversations = Effect.fnUntraced(function* (
  dataHome: string,
  authorityRoot: string = defaultAuthorityRoot(),
  retained: number = RETAINED_CONVERSATIONS
) {
  const store = yield* WorkStore
  const protectedData = yield* store.maintain
  return yield* cleanConversationsWithProtected(dataHome, protectedData, authorityRoot, retained)
})
