import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { errorText } from '../core/error-text.ts'
import {
  WorkPersistenceError,
  type AttemptId,
  type AttemptRecord,
  type LogPage,
  type LogRequest,
  type OwnerIdentity,
  type ProtectedReferences,
  type SessionId,
} from './domain.ts'
import {
  DEFAULT_LOG_LIMIT,
  ensureAttemptDir,
  ensureWorkStorage,
  listAttemptDirs,
  persistError,
  readLogFile,
  removeAttemptDirs,
  removeOrphanAttemptDirs,
  saveResultFile,
  streamFilePath,
} from './store/fs.ts'
import { openWorkDatabase, type ListedAttempts } from './store/sqlite.ts'

export { compactText, isRecordUnavailable } from './store/fs.ts'

export type AttemptRecordCreate = Pick<
  AttemptRecord,
  | 'kind'
  | 'command'
  | 'cwd'
  | 'controllerPid'
  | 'access'
  | 'selection'
  | 'worktreePath'
  | 'workflowTaskId'
  | 'workspaceId'
  | 'workspaceUseId'
  | 'workspaceAcquisitionId'
> & {
  readonly owner: Omit<OwnerIdentity, 'attemptId'>
}

export interface WorkStoreService {
  readonly create: (
    id: AttemptId,
    input: AttemptRecordCreate
  ) => Effect.Effect<AttemptRecord, WorkPersistenceError>
  readonly save: (record: AttemptRecord) => Effect.Effect<void, WorkPersistenceError>
  readonly read: (id: AttemptId) => Effect.Effect<AttemptRecord, WorkPersistenceError>
  readonly list: Effect.Effect<ListedAttempts, WorkPersistenceError>
  readonly listSync: () => ListedAttempts
  readonly maintain: Effect.Effect<ProtectedReferences, WorkPersistenceError>
  readonly prunedEpoch: () => number
  readonly plannedLogPath: (id: AttemptId, stream: LogRequest['stream']) => string
  readonly logPath: (id: AttemptId, stream: LogRequest['stream']) => string
  readonly saveResult: (id: AttemptId, text: string) => Effect.Effect<void, WorkPersistenceError>
  readonly readLog: (
    id: AttemptId,
    stream: LogRequest['stream'],
    offset?: number,
    limit?: number
  ) => Effect.Effect<LogPage, WorkPersistenceError>
  readonly readLogs: (
    id: AttemptId,
    requests: readonly {
      readonly stream: LogRequest['stream']
      readonly offset?: number
      readonly limit?: number
    }[]
  ) => Effect.Effect<readonly LogPage[], WorkPersistenceError>
  readonly close: () => void
}

export class WorkStore extends Context.Service<WorkStore, WorkStoreService>()(
  'dev/work/WorkStore'
) {}

const toPersistenceError = (cause: unknown): WorkPersistenceError =>
  cause instanceof WorkPersistenceError
    ? cause
    : persistError('persistence-error', errorText(cause), cause)

const runSync = <A>(thunk: () => A): Effect.Effect<A, WorkPersistenceError> =>
  Effect.try({ try: thunk, catch: toPersistenceError })

export const openWorkStore = (dataHome: string, sessionId: SessionId): WorkStoreService => {
  const paths = ensureWorkStorage(dataHome)
  const db = openWorkDatabase(paths.databasePath, sessionId)
  let epoch = 0

  return {
    create: (id, input) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap(startedAt =>
          runSync(() => {
            const record: AttemptRecord = {
              revision: 0,
              id,
              startedAt,
              status: 'running',
              kind: input.kind,
              ...(input.command === undefined ? {} : { command: input.command }),
              cwd: input.cwd,
              controllerPid: input.controllerPid,
              owner: { ...input.owner, attemptId: id },
              ...(input.access === undefined ? {} : { access: input.access }),
              ...(input.selection === undefined ? {} : { selection: input.selection }),
              ...(input.worktreePath === undefined ? {} : { worktreePath: input.worktreePath }),
              ...(input.workflowTaskId === undefined
                ? {}
                : { workflowTaskId: input.workflowTaskId }),
              ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
              ...(input.workspaceUseId === undefined
                ? {}
                : { workspaceUseId: input.workspaceUseId }),
              ...(input.workspaceAcquisitionId === undefined
                ? {}
                : { workspaceAcquisitionId: input.workspaceAcquisitionId }),
            }
            const created = db.create(record)
            ensureAttemptDir(paths.attemptsDir, id)
            return created
          })
        )
      ),
    save: record =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap(now =>
          runSync(() => {
            const prunedIds = db.save(record, now)
            if (prunedIds.length > 0) {
              epoch += 1
              removeAttemptDirs(paths.attemptsDir, prunedIds)
            }
          })
        )
      ),
    read: id => runSync(() => db.read(id)),
    list: runSync(() => db.list()),
    listSync: () => db.list(),
    maintain: Clock.currentTimeMillis.pipe(
      Effect.flatMap(now =>
        runSync(() => {
          const entriesBefore = listAttemptDirs(paths.attemptsDir)
          const outcome = db.maintain(now)
          if (outcome.prunedIds.length > 0) {
            epoch += 1
            removeAttemptDirs(paths.attemptsDir, outcome.prunedIds)
          }
          removeOrphanAttemptDirs(paths.attemptsDir, entriesBefore, outcome.knownIds)
          return outcome.references
        })
      )
    ),
    prunedEpoch: () => epoch,
    plannedLogPath: (id, stream) => streamFilePath(paths.attemptsDir, id, stream),
    logPath: (id, stream) => {
      ensureAttemptDir(paths.attemptsDir, id)
      return streamFilePath(paths.attemptsDir, id, stream)
    },
    saveResult: (id, text) =>
      runSync(() => {
        db.read(id)
        saveResultFile(paths.attemptsDir, id, text)
      }),
    readLog: (id, stream, offset, limit = DEFAULT_LOG_LIMIT) =>
      runSync(() => {
        db.read(id)
        return readLogFile(streamFilePath(paths.attemptsDir, id, stream), offset, limit)
      }),
    readLogs: (id, requests) =>
      runSync(() => {
        db.read(id)
        return requests.map(request =>
          readLogFile(
            streamFilePath(paths.attemptsDir, id, request.stream),
            request.offset,
            request.limit ?? DEFAULT_LOG_LIMIT
          )
        )
      }),
    close: () => db.close(),
  }
}

export const workStoreLayer = (
  dataHome: string,
  sessionId: SessionId
): Layer.Layer<WorkStore, WorkPersistenceError> =>
  Layer.effect(
    WorkStore,
    Effect.acquireRelease(
      runSync(() => openWorkStore(dataHome, sessionId)),
      store => Effect.sync(() => store.close())
    )
  )
