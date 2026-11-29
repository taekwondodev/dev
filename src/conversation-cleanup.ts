import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  lstatSync,
  readSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  type BigIntStats,
} from 'node:fs'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { WorkspaceAuthority } from './workspace-authority.ts'
import { defaultAuthorityRoot } from './workspace-authority-root.ts'
import { conversationRecord } from './workspace-attachment.ts'
import {
  type ConversationIdentity,
  conversationInUse,
  retentionFacts,
  withBatchedDisposableConversations,
} from './workspace-retention.ts'
import { RETAINED_CONVERSATIONS, newestFirst } from './conversation-retention.ts'
import { WorkStore, type ProtectedReferences } from './work-store.ts'
import { errorText } from './error-text.ts'
import { canonicalPath } from './workspace-paths.ts'

const Header = Schema.Struct({
  type: Schema.Literal('session'),
  id: Schema.NonEmptyString,
  timestamp: Schema.NonEmptyString,
  cwd: Schema.NonEmptyString,
})
const decodeHeader = Schema.decodeUnknownSync(Schema.fromJsonString(Header))
const HEADER_INITIAL_BYTES = 4 * 1024
const HEADER_BYTES = 64 * 1024
const smallHeaderBuffer = Buffer.allocUnsafe(HEADER_INITIAL_BYTES)

export class CleanupError extends Schema.TaggedError<
  CleanupError,
  { readonly brand: unique symbol }
>()('CleanupError', {
  message: Schema.String,
}) {}
const cleanupError = (cause: unknown) => new CleanupError({ message: errorText(cause) })

interface Candidate {
  readonly path: string
  readonly sessionId: string
  readonly modifiedAt: bigint
  readonly identity: BigIntStats
  eligible: boolean
}
const sameIdentity = (left: BigIntStats, right: BigIntStats): boolean =>
  right.isFile() &&
  right.nlink === 1n &&
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.mtimeNs === right.mtimeNs

const readHeader = (fd: number): string | undefined => {
  const firstRead = readSync(fd, smallHeaderBuffer, 0, HEADER_INITIAL_BYTES, 0)
  const firstNewline = smallHeaderBuffer.subarray(0, firstRead).indexOf(10)
  if (firstNewline !== -1) return smallHeaderBuffer.toString('utf8', 0, firstNewline)
  if (firstRead < HEADER_INITIAL_BYTES) return smallHeaderBuffer.toString('utf8', 0, firstRead)
  const buffer = Buffer.allocUnsafe(HEADER_BYTES)
  smallHeaderBuffer.copy(buffer, 0, 0, firstRead)
  const restRead = readSync(fd, buffer, firstRead, HEADER_BYTES - firstRead, firstRead)
  const total = firstRead + restRead
  const restNewline = buffer.subarray(firstRead, total).indexOf(10)
  if (restNewline !== -1) return buffer.toString('utf8', 0, firstRead + restNewline)
  return total < HEADER_BYTES ? buffer.toString('utf8', 0, total) : undefined
}

const inventory = (directory: string, retained: number): readonly Candidate[] => {
  const info = lstatSync(directory)
  if (!info.isDirectory() || info.uid !== process.getuid?.())
    throw new Error(`Cleanup requires a directory of the current user: ${directory}`)
  const names = readdirSync(directory).filter(name => name.endsWith('.jsonl'))
  if (names.length <= retained) return []
  return names.flatMap(name => {
    const path = join(directory, name)
    let fd: number | undefined
    try {
      const before = lstatSync(path, { bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(info.uid)) return []
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      if (!sameIdentity(before, fstatSync(fd, { bigint: true }))) return []
      const line = readHeader(fd)
      if (line === undefined) return []
      return [
        {
          path,
          sessionId: decodeHeader(line).id,
          modifiedAt: before.mtimeNs,
          identity: before,
          eligible: false,
        },
      ]
    } catch {
      return []
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  })
}

const countSessionFiles = (directory: string): number => {
  try {
    const info = lstatSync(directory)
    if (!info.isDirectory() || info.uid !== process.getuid?.()) return 0
    return readdirSync(directory).filter(name => name.endsWith('.jsonl')).length
  } catch {
    return 0
  }
}

export const cleanConversationsWithProtected = Effect.fnUntraced(function* (
  dataHome: string,
  protectedData: ProtectedReferences,
  authorityRoot: string = defaultAuthorityRoot(),
  retained: number = RETAINED_CONVERSATIONS
) {
  const home = yield* Effect.try({
    try: () => {
      const resolved = realpathSync(dataHome)
      if (!lstatSync(dataHome).isDirectory() || lstatSync(resolved).uid !== process.getuid?.())
        throw new Error('Cleanup requires a data home of the current user, without a symlink')
      return resolved
    },
    catch: cleanupError,
  })
  const hasExcess = ['sessions', 'child-sessions'].some(
    category => countSessionFiles(join(home, category)) > retained
  )
  if (!hasExcess) return 0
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
          const identity = conversationRecord({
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
      for (const category of ['sessions', 'child-sessions']) {
        const directory = join(home, category)
        let candidates: readonly Candidate[]
        try {
          candidates = inventory(directory, retained)
        } catch {
          continue
        }
        if (candidates.length <= retained) continue
        const ordered = candidates.toSorted(newestFirst)
        let kept = 0
        for (const candidate of ordered) {
          const identity = identify(candidate)
          if (identity === undefined) continue
          if (kept < retained) {
            if (conversationInUse(authority, identity)) continue
            kept += 1
          }
          candidate.eligible = true
        }
        const expired = ordered.filter(candidate => candidate.eligible).slice(retained)
        if (expired.length === 0) continue
        try {
          withBatchedDisposableConversations(authority, home, dispose => {
            for (const candidate of expired) {
              try {
                dispose(
                  { sessionId: candidate.sessionId, sessionFile: candidate.path, dataHome: home },
                  () => {
                    if (
                      realpathSync(directory) !== directory ||
                      !lstatSync(directory).isDirectory()
                    )
                      return
                    if (
                      !sameIdentity(candidate.identity, lstatSync(candidate.path, { bigint: true }))
                    )
                      return
                    unlinkSync(candidate.path)
                    removed += 1
                  }
                )
              } catch {
                continue
              }
            }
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
