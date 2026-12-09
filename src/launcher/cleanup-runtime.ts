import '../core/compile-cache-adoption.ts'
import { randomUUID } from 'node:crypto'
import { closeSync, constants, lstatSync, openSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { CLEANUP_STAMP_FILE } from './cleanup-launch.ts'
import { isMainEntry } from '../core/installation-root.ts'
import { acquireCleanupRuntime, purgeConversationLocks } from '../core/runtime-coordination.ts'
import { cleanConversations, cleanConversationsWithProtected } from './conversation-cleanup.ts'
import { cleanPreferenceTemporaries } from './preferences.ts'
import { effectiveUid, hasErrorCode } from '../workspace/platform.ts'
import { SessionId } from '../work/domain.ts'
import {
  WORK_RETENTION_COUNT,
  WORK_RETENTION_MS,
  WorkStore,
  type ProtectedReferences,
} from '../work/store.ts'

const CleanupRequest = Schema.Struct({
  dataHome: Schema.NonEmptyString,
  trigger: Schema.Literals(['startup', 'graceful-exit']),
  coordination: Schema.optional(
    Schema.Struct({
      installationPath: Schema.optional(Schema.NonEmptyString),
      namespacePath: Schema.optional(Schema.NonEmptyString),
    })
  ),
})
type CleanupRequest = typeof CleanupRequest.Type

const ActivePayload = Schema.fromJsonString(
  Schema.Struct({
    owner: Schema.Struct({ sessionId: SessionId }),
    sessionFile: Schema.optional(Schema.NonEmptyString),
  })
)
const decodeActivePayload = Schema.decodeUnknownSync(ActivePayload)

const isRegularFileOrMissing = (path: string): boolean => {
  try {
    const info = lstatSync(path)
    return !info.isSymbolicLink() && info.isFile()
  } catch (cause) {
    return hasErrorCode(cause, 'ENOENT')
  }
}

const readProtectedIfMaintenanceIdle = (dataHome: string): ProtectedReferences | undefined => {
  const uid = effectiveUid()
  try {
    const homeInfo = lstatSync(dataHome)
    if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory() || homeInfo.uid !== uid)
      return undefined
  } catch (cause) {
    return hasErrorCode(cause, 'ENOENT') ? { sessionIds: [], files: [] } : undefined
  }
  const workDir = join(dataHome, 'work')
  try {
    const workInfo = lstatSync(workDir)
    if (workInfo.isSymbolicLink() || !workInfo.isDirectory() || workInfo.uid !== uid)
      return undefined
  } catch (cause) {
    return hasErrorCode(cause, 'ENOENT') ? { sessionIds: [], files: [] } : undefined
  }
  const dbPath = join(workDir, 'attempts.sqlite')
  const attemptsDir = join(workDir, 'attempts')
  let info
  try {
    info = lstatSync(dbPath)
  } catch (cause) {
    if (!hasErrorCode(cause, 'ENOENT')) return undefined
    for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
      try {
        lstatSync(sidecar)
        return undefined
      } catch (sidecarCause) {
        if (!hasErrorCode(sidecarCause, 'ENOENT')) return undefined
      }
    }
    try {
      const dirInfo = lstatSync(attemptsDir)
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory() || readdirSync(attemptsDir).length > 0)
        return undefined
    } catch (dirCause) {
      if (!hasErrorCode(dirCause, 'ENOENT')) return undefined
    }
    return { sessionIds: [], files: [] }
  }
  if (!info.isFile() || info.isSymbolicLink() || info.uid !== uid) return undefined
  for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
    if (!isRegularFileOrMissing(sidecar)) return undefined
  }
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 0, allowExtension: false })
    if (db.prepare('SELECT 1 FROM cleanup LIMIT 1').get() !== undefined) return undefined
    const cutoff = Date.now() - WORK_RETENTION_MS
    if (
      db
        .prepare(
          'SELECT 1 FROM attempts WHERE completed_at IS NOT NULL AND retention_blocked = 0 AND completed_at < ? LIMIT 1'
        )
        .get(cutoff) !== undefined
    )
      return undefined
    const countRow = db
      .prepare(
        'SELECT COUNT(*) AS total FROM attempts WHERE completed_at IS NOT NULL AND retention_blocked = 0'
      )
      .get() as { readonly total?: unknown } | undefined
    if (typeof countRow?.total !== 'number' || countRow.total > WORK_RETENTION_COUNT)
      return undefined
    const knownIds = new Set<string>()
    const idRows = db.prepare('SELECT id FROM attempts').all() as { readonly id?: unknown }[]
    for (const row of idRows) {
      if (typeof row.id !== 'string') return undefined
      knownIds.add(row.id)
    }
    try {
      const dirInfo = lstatSync(attemptsDir)
      if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return undefined
      for (const entry of readdirSync(attemptsDir)) if (!knownIds.has(entry)) return undefined
    } catch (dirCause) {
      if (!hasErrorCode(dirCause, 'ENOENT')) return undefined
    }
    const rows = db
      .prepare('SELECT session_id, payload FROM attempts WHERE completed_at IS NULL')
      .all() as {
      readonly session_id?: unknown
      readonly payload?: unknown
    }[]
    const sessionIds = new Set<SessionId>()
    const files = new Set<string>()
    for (const row of rows) {
      if (typeof row.session_id !== 'string' || typeof row.payload !== 'string') return undefined
      const parsed = decodeActivePayload(row.payload)
      if (parsed.owner.sessionId !== row.session_id) return undefined
      sessionIds.add(parsed.owner.sessionId)
      if (parsed.sessionFile !== undefined) files.add(parsed.sessionFile)
    }
    return { sessionIds: [...sessionIds], files: [...files] }
  } catch {
    return undefined
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

const recordCleanupStamp = (dataHome: string): void => {
  try {
    const homeInfo = lstatSync(dataHome)
    if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory() || homeInfo.uid !== effectiveUid())
      return
    const stamp = join(dataHome, CLEANUP_STAMP_FILE)
    const temporary = join(dataHome, `${CLEANUP_STAMP_FILE}.${randomUUID()}.tmp`)
    let fd: number | undefined
    let renamed = false
    try {
      fd = openSync(
        temporary,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600
      )
      closeSync(fd)
      fd = undefined
      renameSync(temporary, stamp)
      renamed = true
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {}
      }
      if (!renamed) {
        try {
          rmSync(temporary, { force: true })
        } catch {}
      }
    }
  } catch {}
}

const cleanup = Effect.fnUntraced(function* (request: CleanupRequest) {
  yield* purgeConversationLocks(request.coordination).pipe(Effect.ignore)
  yield* acquireCleanupRuntime(request.dataHome, request.coordination)
  yield* cleanPreferenceTemporaries(request.dataHome).pipe(Effect.ignore)
  const protectedData = yield* Effect.sync(() => readProtectedIfMaintenanceIdle(request.dataHome))
  if (protectedData !== undefined) {
    yield* cleanConversationsWithProtected(
      request.dataHome,
      protectedData,
      request.coordination?.namespacePath
    )
    yield* Effect.sync(() => recordCleanupStamp(request.dataHome))
    return
  }
  yield* cleanConversations(request.dataHome, request.coordination?.namespacePath).pipe(
    Effect.provide(
      WorkStore.layer(request.dataHome, SessionId.make(randomUUID())).pipe(
        Layer.provide(NodeServices.layer)
      )
    )
  )
  yield* Effect.sync(() => recordCleanupStamp(request.dataHome))
})

if (isMainEntry('cleanup-runtime')) {
  NodeRuntime.runMain(
    Schema.decodeEffect(Schema.fromJsonString(CleanupRequest))(process.argv[2]).pipe(
      Effect.flatMap(cleanup),
      Effect.scoped,
      Effect.provide(NodeServices.layer)
    ),
    { disableErrorReporting: true }
  )
}
