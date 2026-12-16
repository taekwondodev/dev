import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type {
  AttemptId,
  AttemptRecord,
  ProtectedReferences,
  SessionId,
  WorkPersistenceError,
} from './domain.ts'
import {
  makeLogStore,
  persistenceError,
  preparePersistence,
  type LogRead,
  type LogStream,
} from './store/fs.ts'
import { makeRecordStore, type AttemptRecordCreate } from './store/records.ts'
import { openWorkDatabase } from './store/sqlite.ts'

export { WORK_RETENTION_COUNT, WORK_RETENTION_MS, type ProtectedReferences } from './domain.ts'
export { compactText, isRecordUnavailable } from './store/fs.ts'

export class WorkStore extends Context.Service<
  WorkStore,
  {
    readonly create: (
      id: AttemptId,
      fields: AttemptRecordCreate
    ) => Effect.Effect<AttemptRecord, WorkPersistenceError>
    readonly save: (record: AttemptRecord) => Effect.Effect<void, WorkPersistenceError>
    readonly read: (id: AttemptId) => Effect.Effect<AttemptRecord, WorkPersistenceError>
    readonly list: Effect.Effect<
      {
        readonly records: readonly AttemptRecord[]
        readonly unavailable: readonly { readonly id: string; readonly error: string }[]
      },
      WorkPersistenceError
    >
    readonly maintain: Effect.Effect<ProtectedReferences, WorkPersistenceError>
    readonly plannedLogPath: (id: AttemptId, stream: LogStream) => string
    readonly logPath: (id: AttemptId, stream: LogStream) => string
    readonly saveResult: (id: AttemptId, text: string) => Effect.Effect<void, WorkPersistenceError>
    readonly readLog: (
      id: AttemptId,
      stream: LogStream,
      offset?: number,
      limit?: number
    ) => Effect.Effect<LogRead, WorkPersistenceError>
    readonly prunedEpoch: () => number
    readonly readLogs: (
      id: AttemptId,
      requests: readonly {
        readonly stream: LogStream
        readonly offset?: number
        readonly limit?: number
      }[]
    ) => Effect.Effect<readonly LogRead[], WorkPersistenceError>
  }
>()('dev/work/WorkStore') {}

export const workStoreLayer = (
  dataHome: string,
  sessionId: SessionId
): Layer.Layer<WorkStore, WorkPersistenceError> =>
  Layer.effect(
    WorkStore,
    Effect.gen(function* () {
      const paths = yield* Effect.try({
        try: () => preparePersistence(dataHome),
        catch: persistenceError,
      })
      const db = yield* openWorkDatabase(paths, sessionId)
      const records = makeRecordStore(db, paths.root, sessionId)
      const logs = makeLogStore({
        root: paths.root,
        isAuthorized: id => db.authorized.has(id),
        verifyValidOwned: records.verifyValidOwned,
      })
      return WorkStore.of({
        create: records.create,
        save: records.save,
        read: records.read,
        list: records.list,
        maintain: records.maintain,
        plannedLogPath: logs.plannedLogPath,
        logPath: logs.logPath,
        saveResult: logs.saveResult,
        readLog: logs.readLog,
        readLogs: logs.readLogs,
        prunedEpoch: db.prunedEpoch,
      })
    }).pipe(Effect.uninterruptible)
  )
