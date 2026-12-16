import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import {
  asAttemptId,
  isAttemptId,
  type AttemptId,
  type AttemptRecord,
  type OwnerIdentity,
  type ProtectedReferences,
  type SessionId,
  type WorkPersistenceError,
} from '../domain.ts'
import {
  StoreFault,
  discardRecordDirectory,
  fail,
  makeRecordDirectory,
  persistenceError,
  safeRecord,
} from './fs.ts'
import {
  attemptRows,
  changed,
  decodePayload,
  metadataOf,
  payloadOf,
  safelyAttributable,
  type WorkDatabase,
} from './sqlite.ts'

type AttemptRecordCreateFields = Pick<AttemptRecord, 'kind' | 'cwd' | 'controllerPid'> &
  Partial<
    Pick<
      AttemptRecord,
      | 'completedAt'
      | 'pid'
      | 'access'
      | 'selection'
      | 'worktreePath'
      | 'workflowTaskId'
      | 'workspaceId'
      | 'workspaceUseId'
      | 'workspaceAcquisitionId'
      | 'artifactAtStart'
      | 'artifactAtCompletion'
      | 'changedDuringRun'
      | 'exitCode'
      | 'signal'
      | 'cancelRequestedAt'
      | 'cancelReason'
      | 'error'
      | 'observationError'
      | 'persistenceError'
      | 'cleanupError'
      | 'gateReleaseWarning'
      | 'deliveryError'
      | 'processObservation'
      | 'recovery'
      | 'model'
      | 'effort'
      | 'sessionFile'
      | 'resources'
      | 'context'
      | 'usage'
    >
  >

export type AttemptRecordCreate = AttemptRecordCreateFields & {
  readonly owner: Omit<OwnerIdentity, 'attemptId'> & { readonly attemptId?: never }
}

export const makeRecordStore = (db: WorkDatabase, root: string, sessionId: SessionId) => {
  const {
    prepared,
    validatedPayloads,
    authorized,
    isRowPayloadValid,
    selectById,
    transaction,
    needsPrune,
    prune,
    runDb,
  } = db

  const create = (
    id: AttemptId,
    fields: AttemptRecordCreate
  ): Effect.Effect<AttemptRecord, WorkPersistenceError> =>
    Effect.gen(function* () {
      if (fields.owner.sessionId !== sessionId)
        return yield* persistenceError(new StoreFault({ code: 'session-mismatch' }))
      const startedAt = yield* Clock.currentTimeMillis
      const record = yield* Effect.try({
        try: () =>
          safeRecord({
            ...fields,
            owner: { ...fields.owner, attemptId: id },
            revision: 0,
            id,
            startedAt,
            status: 'waiting',
          }),
        catch: persistenceError,
      })
      yield* Effect.tryPromise({
        try: () => makeRecordDirectory(root, id),
        catch: persistenceError,
      })
      yield* runDb(() =>
        transaction(() => {
          if (record.owner.sessionId !== sessionId) fail('record-unavailable')
          if (record.revision !== 0) fail('revision-conflict')
          const metadata = metadataOf(record, payloadOf(record))
          const inserted = prepared.insert.run(
            metadata.id,
            metadata.sessionId,
            metadata.taskId,
            metadata.generation,
            metadata.ownerAttemptId,
            metadata.kind,
            metadata.controllerPid,
            metadata.startedAt,
            metadata.completedAt,
            metadata.revision,
            metadata.payload
          )
          if (!changed(inserted.changes)) fail('owner-conflict')
          validatedPayloads.set(metadata.id, `${metadata.revision}\0${metadata.payload}`)
          if (metadata.completedAt !== null) prune(startedAt)
        })
      ).pipe(
        Effect.tapError(() =>
          Effect.ignore(
            Effect.tryPromise({
              try: () => discardRecordDirectory(root, id),
              catch: () => undefined,
            })
          )
        )
      )
      authorized.add(id)
      return record
    })

  const save = (record: AttemptRecord): Effect.Effect<void, WorkPersistenceError> => {
    let snapshot: AttemptRecord
    try {
      snapshot = safeRecord(record)
    } catch (cause) {
      return Effect.fail(persistenceError(cause))
    }
    return Clock.currentTimeMillis.pipe(
      Effect.flatMap(now =>
        runDb(() =>
          transaction(() => {
            if (snapshot.owner.sessionId !== sessionId) fail('record-unavailable')
            const payload = payloadOf(snapshot)
            const existingMeta = prepared.selectMetaById.get(snapshot.id)
            if (existingMeta === undefined) return fail('record-unavailable')
            if (
              typeof existingMeta.id !== 'string' ||
              typeof existingMeta.session_id !== 'string' ||
              typeof existingMeta.task_id !== 'string' ||
              typeof existingMeta.generation !== 'string' ||
              typeof existingMeta.owner_attempt_id !== 'string' ||
              (existingMeta.kind !== 'process' && existingMeta.kind !== 'agent') ||
              typeof existingMeta.controller_pid !== 'number' ||
              !Number.isSafeInteger(existingMeta.controller_pid) ||
              existingMeta.controller_pid < 1 ||
              typeof existingMeta.started_at !== 'number' ||
              !Number.isFinite(existingMeta.started_at) ||
              typeof existingMeta.revision !== 'number' ||
              !Number.isSafeInteger(existingMeta.revision) ||
              existingMeta.revision < 0
            )
              return fail('corrupt-database')
            const existingSession = existingMeta.session_id
            if (existingSession !== sessionId) return fail('record-unavailable')
            const existingRevision = existingMeta.revision
            if (
              existingMeta.id !== snapshot.id ||
              existingMeta.owner_attempt_id !== snapshot.owner.attemptId ||
              existingMeta.task_id !== snapshot.owner.taskId ||
              existingMeta.generation !== snapshot.owner.generation ||
              existingMeta.kind !== snapshot.kind ||
              existingMeta.controller_pid !== snapshot.controllerPid ||
              existingMeta.started_at !== snapshot.startedAt
            )
              fail('owner-conflict')
            if (snapshot.revision === existingRevision) {
              const existingPayload = prepared.selectPayloadById.get(snapshot.id)?.payload
              if (typeof existingPayload !== 'string') return fail('corrupt-database')
              if (existingPayload === payload) return
              fail('revision-conflict')
            }
            if (snapshot.revision < existingRevision) fail('revision-conflict')
            const metadata = metadataOf(snapshot, payload)
            const updated = prepared.update.run(
              metadata.sessionId,
              metadata.taskId,
              metadata.generation,
              metadata.ownerAttemptId,
              metadata.kind,
              metadata.controllerPid,
              metadata.startedAt,
              metadata.completedAt,
              metadata.revision,
              metadata.payload,
              metadata.id,
              existingSession,
              existingRevision
            )
            if (!changed(updated.changes)) fail('revision-conflict')
            validatedPayloads.set(metadata.id, `${metadata.revision}\0${metadata.payload}`)
            if (metadata.completedAt !== null) prune(now)
          })
        )
      )
    )
  }

  const verifyValidOwned = (id: AttemptId): Effect.Effect<void, WorkPersistenceError> => {
    if (!isAttemptId(id))
      return Effect.fail(persistenceError(new StoreFault({ code: 'record-unavailable' })))
    return Clock.currentTimeMillis.pipe(
      Effect.flatMap(now =>
        runDb(() => {
          if (needsPrune(now)) transaction(() => prune(now))
          const row = selectById(id)
          if (row === undefined || row.sessionId !== sessionId) return fail('record-unavailable')
          if (!isRowPayloadValid(row)) return fail('record-unavailable')
        })
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          authorized.add(id)
        })
      )
    )
  }

  const read = (id: AttemptId): Effect.Effect<AttemptRecord, WorkPersistenceError> => {
    if (!isAttemptId(id))
      return Effect.fail(persistenceError(new StoreFault({ code: 'record-unavailable' })))
    return Clock.currentTimeMillis.pipe(
      Effect.flatMap(now =>
        runDb(() => {
          if (needsPrune(now)) transaction(() => prune(now))
          const row = selectById(id)
          if (row === undefined || row.sessionId !== sessionId) return fail('record-unavailable')
          try {
            const decoded = decodePayload(row)
            validatedPayloads.set(row.id, `${row.revision}\0${row.payload}`)
            return decoded
          } catch {
            return fail('record-unavailable')
          }
        })
      ),
      Effect.tap(record =>
        Effect.sync(() => {
          authorized.add(record.id)
        })
      )
    )
  }

  const list = Clock.currentTimeMillis.pipe(
    Effect.flatMap(now =>
      runDb(() => {
        if (needsPrune(now)) transaction(() => prune(now))
        const records: AttemptRecord[] = []
        const unavailable: { readonly id: AttemptId; readonly error: string }[] = []
        for (const row of attemptRows(prepared.listBySession.all(sessionId))) {
          try {
            records.push(decodePayload(row))
          } catch (cause) {
            if (!(cause instanceof StoreFault) || cause.code !== 'corrupt-record') throw cause
            if (!safelyAttributable(row, sessionId)) fail('corrupt-database')
            unavailable.push({
              id: asAttemptId(row.id),
              error: 'Saved run data is unreadable',
            })
          }
        }
        return { records, unavailable }
      })
    ),
    Effect.tap(listed =>
      Effect.sync(() => {
        for (const record of listed.records) authorized.add(record.id)
      })
    )
  )

  const maintain: Effect.Effect<ProtectedReferences, WorkPersistenceError> =
    Clock.currentTimeMillis.pipe(
      Effect.flatMap(now =>
        runDb(() =>
          transaction(() => {
            prune(now)
            const sessionIds = new Set<SessionId>()
            const files = new Set<string>()
            for (const row of attemptRows(prepared.activeReferences.all())) {
              const record = decodePayload(row)
              sessionIds.add(record.owner.sessionId)
              if (record.sessionFile !== undefined) files.add(record.sessionFile)
            }
            return { sessionIds: [...sessionIds], files: [...files] }
          })
        )
      )
    )

  return {
    create,
    save,
    verifyValidOwned,
    read,
    list,
    maintain,
  }
}
