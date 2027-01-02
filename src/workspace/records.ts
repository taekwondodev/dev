import type { DatabaseSync } from 'node:sqlite'
import * as Schema from 'effect/Schema'
import { errorText } from '../core/error-text.ts'
import {
  AllocationReasonSchema,
  blocked,
  CommitSha,
  ReleaseDeciderSchema,
  requireReview,
  Revision,
  WorkspaceAccessSchema,
  WorkspaceBindingSchema,
  WorkspaceEffectSchema,
  WorkspaceExecutionSchema,
  WorkspaceId,
  WorkspaceOriginSchema,
  WorkspaceProcessSchema,
  type ReleaseDecider,
  type WorkspaceBinding,
  type WorkspaceOrigin,
} from './domain.ts'
import { canonicalGitWorkspace, canonicalGitWorkspaceIdentity, type GitWorkspace } from './git.ts'
import { checkoutUseStage, pendingStage, releaseOnceStopped } from './labels.ts'
import { canonicalPathSlot } from './paths.ts'
import { hash, newId, now } from './platform.ts'
import { encode, first, parseRecord, rows, statement, textField, type SqlRow } from './sqlite.ts'

const TaskSchema = Schema.Struct({
  id: WorkspaceId,
  repositoryId: WorkspaceId,
  revision: Revision,
  createdAt: Schema.Finite,
})

export const RepositorySchema = Schema.Struct({
  id: WorkspaceId,
  commonPath: Schema.NonEmptyString,
  objectFormat: Schema.NonEmptyString,
  revision: Revision,
})

const WorkspaceSchema = Schema.Struct({
  id: WorkspaceId,
  repositoryId: WorkspaceId,
  path: Schema.NonEmptyString,
  pathKey: Schema.NonEmptyString,
  gitAdminPath: Schema.NonEmptyString,
  commonPath: Schema.NonEmptyString,
  objectFormat: Schema.NonEmptyString,
  origin: WorkspaceOriginSchema,
  status: Schema.Literals(['provisioning', 'ready', 'removed']),
  allocationOperationId: Schema.optional(WorkspaceId),
  removalOperationId: Schema.optional(WorkspaceId),
  revision: Revision,
  createdAt: Schema.Finite,
})

const ReservationSchema = Schema.Struct({
  id: WorkspaceId,
  taskId: WorkspaceId,
  workspaceId: WorkspaceId,
  acquisitionId: Schema.optional(WorkspaceId),
  revision: Revision,
  createdAt: Schema.Finite,
})

export const BindingSchema = Schema.Struct({
  key: Schema.NonEmptyString,
  conversation: WorkspaceBindingSchema.fields.conversation,
  taskId: WorkspaceBindingSchema.fields.taskId,
  workspaceId: WorkspaceBindingSchema.fields.workspaceId,
  cwd: WorkspaceBindingSchema.fields.cwd,
  revision: WorkspaceBindingSchema.fields.revision,
  pendingOperationId: Schema.optional(WorkspaceId),
  superseded: Schema.optional(Schema.Boolean),
})

export const UseSchema = Schema.Struct({
  id: WorkspaceId,
  workspaceId: WorkspaceId,
  taskId: Schema.optional(WorkspaceId),
  reservationId: Schema.optional(WorkspaceId),
  acquisitionId: Schema.optional(WorkspaceId),
  access: WorkspaceAccessSchema,
  stage: Schema.Literals([
    'authorized',
    'operation-started',
    'launch-intent',
    'spawned',
    'started',
    'observed',
    'quiescent',
    'unknown',
  ]),
  effect: Schema.optional(WorkspaceEffectSchema),
  withinUseId: Schema.optional(WorkspaceId),
  operationPath: Schema.optional(Schema.NonEmptyString),
  execution: Schema.optional(WorkspaceExecutionSchema),
  processes: Schema.Array(WorkspaceProcessSchema),
  reason: Schema.optional(Schema.String),
  incarnation: WorkspaceId,
  bindingRevision: Revision,
  revision: Revision,
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
})

export const OperationPhase = Schema.Literals([
  'intent',
  'started',
  'confirmed',
  'cancelled',
  'unknown',
  'review-required',
])

const TransitionOperationFields = {
  id: WorkspaceId,
  phase: OperationPhase,
  repositoryId: WorkspaceId,
  workspaceId: WorkspaceId,
  taskId: WorkspaceId,
  reservationId: WorkspaceId,
  acquisitionId: Schema.optional(WorkspaceId),
  sourceRepositoryId: WorkspaceId,
  sourceWorkspaceId: WorkspaceId,
  sourcePath: Schema.NonEmptyString,
  sourceCommit: Schema.optional(Schema.String),
  targetPath: Schema.NonEmptyString,
  conversationKey: Schema.NonEmptyString,
  expectedBindingRevision: Revision,
  createdAt: Schema.Finite,
  result: Schema.optional(Schema.String),
}

const TransitionOperationSchema = Schema.Union([
  Schema.Struct({
    ...TransitionOperationFields,
    kind: Schema.Literal('allocation'),
    reason: AllocationReasonSchema,
  }),
  Schema.Struct({
    ...TransitionOperationFields,
    kind: Schema.Literal('handoff'),
    reason: Schema.Literals([
      'isolate-contended-writer',
      'explicit-task-resume',
      'explicit-isolation',
    ]),
  }),
])

const ReleaseOperationSchema = Schema.Struct({
  id: WorkspaceId,
  kind: Schema.Literal('release'),
  phase: OperationPhase,
  repositoryId: WorkspaceId,
  workspaceId: WorkspaceId,
  taskId: WorkspaceId,
  reservationId: WorkspaceId,
  decider: ReleaseDeciderSchema,
  effect: Schema.Literals(['release-reservation', 'remove-worktree']),
  targetPath: Schema.NonEmptyString,
  head: Schema.optional(CommitSha),
  expectedReservationRevision: Revision,
  createdAt: Schema.Finite,
  result: Schema.optional(Schema.String),
})

export const OperationSchema = Schema.Union([TransitionOperationSchema, ReleaseOperationSchema])

export type TaskRecord = typeof TaskSchema.Type
export type RepositoryRecord = typeof RepositorySchema.Type
export type WorkspaceRecord = typeof WorkspaceSchema.Type
export type ReservationRecord = typeof ReservationSchema.Type
export type BindingRecord = typeof BindingSchema.Type
export type UseRecord = typeof UseSchema.Type
export type OperationRecord = typeof OperationSchema.Type
export type TransitionOperationRecord = typeof TransitionOperationSchema.Type
export type ReleaseOperationRecord = typeof ReleaseOperationSchema.Type

export const operationRevision = (operation: OperationRecord): number =>
  operation.kind === 'release'
    ? operation.expectedReservationRevision
    : operation.expectedBindingRevision

const OPEN_PHASES = "('intent','started','unknown','review-required')"

const recordedRepository = (row: SqlRow): RepositoryRecord => {
  const record = parseRecord(RepositorySchema, row.payload, `repository ${String(row.id ?? '')}`)
  if (
    row.id !== record.id ||
    row.common_path !== record.commonPath ||
    row.object_format !== record.objectFormat ||
    row.revision !== record.revision
  )
    requireReview(`Corrupt repository record: ${record.id}`)
  return record
}

export const getRepository = (db: DatabaseSync, id: string): RepositoryRecord | undefined => {
  const row = first(
    db,
    'SELECT id, common_path, object_format, revision, payload FROM repositories WHERE id=?',
    id
  )
  return row === undefined ? undefined : recordedRepository(row)
}

export const getRepositoryByCommonPath = (
  db: DatabaseSync,
  commonPath: string
): RepositoryRecord | undefined => {
  const row = first(
    db,
    'SELECT id, common_path, object_format, revision, payload FROM repositories WHERE common_path=?',
    commonPath
  )
  return row === undefined ? undefined : recordedRepository(row)
}

export const listAllRepositories = (db: DatabaseSync): RepositoryRecord[] =>
  rows(
    db,
    'SELECT id, common_path, object_format, revision, payload FROM repositories ORDER BY common_path'
  ).map(recordedRepository)

export const putRepository = (db: DatabaseSync, value: RepositoryRecord): void => {
  statement(
    db,
    'INSERT INTO repositories(id, common_path, object_format, revision, payload) VALUES(?,?,?,?,?)'
  ).run(value.id, value.commonPath, value.objectFormat, value.revision, encode(value))
}

export const getTask = (
  db: DatabaseSync,
  id: string,
  repositoryId: WorkspaceId
): TaskRecord | undefined => {
  const row = first(
    db,
    'SELECT payload FROM tasks WHERE id=? AND repository_id=?',
    id,
    repositoryId
  )
  return row === undefined ? undefined : parseRecord(TaskSchema, row.payload, `task ${id}`)
}

export const putTask = (db: DatabaseSync, value: TaskRecord): void => {
  statement(db, 'INSERT INTO tasks(id, repository_id, revision, payload) VALUES(?,?,?,?)').run(
    value.id,
    value.repositoryId,
    value.revision,
    encode(value)
  )
}

const WORKSPACE_ROW = 'SELECT id, payload FROM workspaces'
const recordedWorkspace = (row: SqlRow): WorkspaceRecord =>
  parseRecord(WorkspaceSchema, row.payload, `checkout ${String(row.id ?? '')}`)

export const getWorkspace = (db: DatabaseSync, id: string): WorkspaceRecord | undefined => {
  const row = first(db, `${WORKSPACE_ROW} WHERE id=?`, id)
  return row === undefined ? undefined : recordedWorkspace(row)
}

export const repositoryForWorkspace = (
  db: DatabaseSync,
  workspaceId: WorkspaceId
): WorkspaceId | undefined => {
  const row = first(db, 'SELECT repository_id FROM workspaces WHERE id=?', workspaceId)
  return row === undefined ? undefined : WorkspaceId.make(textField(row, 'repository_id'))
}

export const getAllWorkspaces = (db: DatabaseSync, repositoryId?: WorkspaceId): WorkspaceRecord[] =>
  (repositoryId === undefined
    ? rows(db, `${WORKSPACE_ROW} ORDER BY path`)
    : rows(db, `${WORKSPACE_ROW} WHERE repository_id=? ORDER BY path`, repositoryId)
  ).map(recordedWorkspace)

export const getTaskWorkspaces = (
  db: DatabaseSync,
  taskId: string,
  repositoryId?: WorkspaceId
): WorkspaceRecord[] =>
  (repositoryId === undefined
    ? rows(
        db,
        `SELECT DISTINCT workspaces.id, workspaces.payload FROM workspaces
          LEFT JOIN reservations ON reservations.workspace_id=workspaces.id
          LEFT JOIN tasks ON tasks.id=reservations.task_id AND tasks.repository_id=workspaces.repository_id
          WHERE reservations.task_id=? OR tasks.id=? ORDER BY workspaces.path`,
        taskId,
        taskId
      )
    : rows(
        db,
        `SELECT DISTINCT workspaces.id, workspaces.payload FROM workspaces
          LEFT JOIN reservations ON reservations.workspace_id=workspaces.id
          LEFT JOIN tasks ON tasks.id=reservations.task_id AND tasks.repository_id=workspaces.repository_id
          WHERE workspaces.repository_id=? AND (reservations.task_id=? OR tasks.id=?) ORDER BY workspaces.path`,
        repositoryId,
        taskId,
        taskId
      )
  ).map(recordedWorkspace)

export const getTaskReservedWorkspaces = (
  db: DatabaseSync,
  taskId: string,
  repositoryId?: WorkspaceId
): {
  readonly repo: WorkspaceId
  readonly reservation: ReservationRecord
  readonly workspace: WorkspaceRecord
}[] => {
  const joined =
    repositoryId === undefined
      ? rows(
          db,
          `SELECT
            reservations.repository_id AS repo_id,
            reservations.id AS r_id,
            reservations.payload AS r_payload,
            workspaces.id AS w_id,
            workspaces.payload AS w_payload
          FROM reservations
          LEFT JOIN workspaces ON workspaces.id=reservations.workspace_id
          WHERE reservations.task_id=?
          ORDER BY reservations.id`,
          taskId
        )
      : rows(
          db,
          `SELECT
            reservations.repository_id AS repo_id,
            reservations.id AS r_id,
            reservations.payload AS r_payload,
            workspaces.id AS w_id,
            workspaces.payload AS w_payload
          FROM reservations
          LEFT JOIN workspaces ON workspaces.id=reservations.workspace_id
          WHERE reservations.task_id=? AND reservations.repository_id=?
          ORDER BY reservations.id`,
          taskId,
          repositoryId
        )
  const result: {
    readonly repo: WorkspaceId
    readonly reservation: ReservationRecord
    readonly workspace: WorkspaceRecord
  }[] = []
  for (const row of joined) {
    const reservation = recordedReservation({ id: row.r_id, payload: row.r_payload })
    if (row.w_id === null || row.w_id === undefined)
      requireReview(`Checkout kept for task is missing: ${reservation.workspaceId}`)
    const workspace = recordedWorkspace({ id: row.w_id, payload: row.w_payload })
    const repo = WorkspaceId.make(textField(row, 'repo_id'))
    result.push({ repo, reservation, workspace })
  }
  return result
}

export const getWorkspaceByPath = (db: DatabaseSync, path: string): WorkspaceRecord | undefined => {
  const row = first(db, `${WORKSPACE_ROW} WHERE path_key=?`, hash(canonicalPathSlot(path)))
  return row === undefined ? undefined : recordedWorkspace(row)
}

export const putWorkspace = (db: DatabaseSync, value: WorkspaceRecord): void => {
  statement(
    db,
    'INSERT INTO workspaces(id,repository_id,path_key,path,origin,status,revision,payload) VALUES(?,?,?,?,?,?,?,?)'
  ).run(
    value.id,
    value.repositoryId,
    value.pathKey,
    value.path,
    value.origin,
    value.status,
    value.revision,
    encode(value)
  )
}

const RESERVATION_ROW = 'SELECT id, payload FROM reservations'
const recordedReservation = (row: SqlRow): ReservationRecord =>
  parseRecord(ReservationSchema, row.payload, `kept-checkout record ${String(row.id ?? '')}`)

export const getReservation = (
  db: DatabaseSync,
  workspaceIdValue: string
): ReservationRecord | undefined => {
  const row = first(db, `${RESERVATION_ROW} WHERE workspace_id=?`, workspaceIdValue)
  return row === undefined ? undefined : recordedReservation(row)
}

export const getReservationById = (db: DatabaseSync, id: string): ReservationRecord | undefined => {
  const row = first(db, `${RESERVATION_ROW} WHERE id=?`, id)
  return row === undefined ? undefined : recordedReservation(row)
}

export const getAllReservations = (
  db: DatabaseSync,
  repositoryId?: WorkspaceId
): Map<WorkspaceId, ReservationRecord> => {
  const byWorkspace = new Map<WorkspaceId, ReservationRecord>()
  const list =
    repositoryId === undefined
      ? rows(
          db,
          'SELECT id, payload FROM reservations WHERE workspace_id IN (SELECT id FROM workspaces)'
        )
      : rows(
          db,
          'SELECT id, payload FROM reservations WHERE repository_id=? AND workspace_id IN (SELECT id FROM workspaces WHERE repository_id=?)',
          repositoryId,
          repositoryId
        )
  for (const row of list) {
    const reservation = recordedReservation(row)
    byWorkspace.set(reservation.workspaceId, reservation)
  }
  return byWorkspace
}

export const putReservation = (
  db: DatabaseSync,
  value: ReservationRecord,
  repositoryId: WorkspaceId
): void => {
  statement(
    db,
    'INSERT INTO reservations(id,repository_id,workspace_id,task_id,acquisition_id,revision,payload) VALUES(?,?,?,?,?,?,?)'
  ).run(
    value.id,
    repositoryId,
    value.workspaceId,
    value.taskId,
    value.acquisitionId ?? null,
    value.revision,
    encode(value)
  )
}

export const deleteReservation = (db: DatabaseSync, value: ReservationRecord): void => {
  const result = statement(
    db,
    'DELETE FROM reservations WHERE id=? AND workspace_id=? AND revision=?'
  ).run(value.id, value.workspaceId, value.revision)
  if (Number(result.changes) !== 1)
    requireReview(`The task changed before dev recorded release: ${value.id}`)
  statement(db, "DELETE FROM uses WHERE workspace_id=? AND stage='quiescent'").run(
    value.workspaceId
  )
}

export const startedRelease = (
  repo: WorkspaceId,
  reservation: ReservationRecord,
  workspace: WorkspaceRecord,
  decider: ReleaseDecider,
  effect: ReleaseOperationRecord['effect'],
  head: string | undefined
): ReleaseOperationRecord => ({
  id: newId(),
  kind: 'release',
  phase: 'started',
  repositoryId: repo,
  workspaceId: workspace.id,
  taskId: reservation.taskId,
  reservationId: reservation.id,
  decider,
  effect,
  targetPath: workspace.path,
  ...(head === undefined ? {} : { head }),
  expectedReservationRevision: reservation.revision,
  createdAt: now(),
})

export const forgetReservation = (db: DatabaseSync, value: ReservationRecord): void => {
  statement(db, 'DELETE FROM reservations WHERE id=?').run(value.id)
  statement(db, 'DELETE FROM uses WHERE workspace_id=?').run(value.workspaceId)
}

export const deleteUses = (db: DatabaseSync, ids: readonly WorkspaceId[]): void => {
  for (const id of ids) statement(db, 'DELETE FROM uses WHERE id=?').run(id)
}

export const saveWorkspace = (db: DatabaseSync, value: WorkspaceRecord): void => {
  const result = statement(
    db,
    'UPDATE workspaces SET path_key=?,path=?,origin=?,status=?,revision=?,payload=? WHERE id=? AND revision=?'
  ).run(
    value.pathKey,
    value.path,
    value.origin,
    value.status,
    value.revision,
    encode(value),
    value.id,
    value.revision - 1
  )
  if (Number(result.changes) !== 1)
    requireReview(`Checkout record changed concurrently: ${value.id}`)
}

export const updateReservation = (db: DatabaseSync, value: ReservationRecord): void => {
  const result = statement(
    db,
    'UPDATE reservations SET task_id=?,acquisition_id=?,revision=?,payload=? WHERE id=? AND workspace_id=? AND revision=?'
  ).run(
    value.taskId,
    value.acquisitionId ?? null,
    value.revision,
    encode(value),
    value.id,
    value.workspaceId,
    value.revision - 1
  )
  if (Number(result.changes) !== 1)
    requireReview(`Checkout hold changed concurrently or disappeared: ${value.id}`)
}

const BINDING_ROW = 'SELECT conversation_key, repository_id, payload FROM bindings'
const recordedBinding = (row: SqlRow): BindingRecord =>
  parseRecord(
    BindingSchema,
    row.payload,
    `checkout record of conversation ${String(row.conversation_key ?? '')}`
  )

export const getBinding = (
  db: DatabaseSync,
  key: string,
  repositoryId: WorkspaceId
): BindingRecord | undefined => {
  const row = first(
    db,
    `${BINDING_ROW} WHERE conversation_key=? AND repository_id=?`,
    key,
    repositoryId
  )
  return row === undefined ? undefined : recordedBinding(row)
}

export const findActiveBindings = (
  db: DatabaseSync,
  key: string
): { readonly repo: WorkspaceId; readonly binding: BindingRecord }[] =>
  rows(db, `${BINDING_ROW} WHERE conversation_key=? AND superseded=0`, key)
    .map(row => ({
      repo: WorkspaceId.make(textField(row, 'repository_id')),
      binding: recordedBinding(row),
    }))
    .filter(({ binding }) => binding.superseded !== true)

export const getAllBindings = (db: DatabaseSync, repositoryId?: WorkspaceId): BindingRecord[] =>
  (repositoryId === undefined
    ? rows(db, `${BINDING_ROW} ORDER BY conversation_key`)
    : rows(db, `${BINDING_ROW} WHERE repository_id=? ORDER BY conversation_key`, repositoryId)
  ).map(recordedBinding)

export const getBindingRows = (db: DatabaseSync, workspaceIdValue: string): BindingRecord[] =>
  rows(db, `${BINDING_ROW} WHERE workspace_id=? ORDER BY conversation_key`, workspaceIdValue).map(
    recordedBinding
  )

export const putBinding = (
  db: DatabaseSync,
  value: BindingRecord,
  repositoryId: WorkspaceId
): void => {
  statement(
    db,
    `INSERT INTO bindings(conversation_key,repository_id,workspace_id,task_id,superseded,revision,payload) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(conversation_key,repository_id) DO UPDATE SET workspace_id=excluded.workspace_id,task_id=excluded.task_id,superseded=excluded.superseded,revision=excluded.revision,payload=excluded.payload`
  ).run(
    value.key,
    repositoryId,
    value.workspaceId,
    value.taskId ?? null,
    value.superseded === true ? 1 : 0,
    value.revision,
    encode(value)
  )
}

const USE_ROW = 'SELECT id, payload FROM uses'
const recordedUse = (row: SqlRow): UseRecord =>
  parseRecord(UseSchema, row.payload, `checkout use ${String(row.id ?? '')}`)

export const getUse = (db: DatabaseSync, id: string): UseRecord | undefined => {
  const row = first(db, `${USE_ROW} WHERE id=?`, id)
  return row === undefined ? undefined : recordedUse(row)
}

export const putUse = (db: DatabaseSync, value: UseRecord, repositoryId: WorkspaceId): void => {
  statement(
    db,
    'INSERT INTO uses(id,repository_id,workspace_id,task_id,reservation_id,acquisition_id,access,stage,within_use_id,revision,payload) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    value.id,
    repositoryId,
    value.workspaceId,
    value.taskId ?? null,
    value.reservationId ?? null,
    value.acquisitionId ?? null,
    value.access,
    value.stage,
    value.withinUseId ?? null,
    value.revision,
    encode(value)
  )
}

export const saveUse = (
  db: DatabaseSync,
  value: UseRecord,
  knownStored?: UseRecord,
  dependentsChecked = false
): void => {
  const stored = knownStored ?? getUse(db, value.id)
  if (stored?.stage === 'unknown' && value.stage !== 'unknown')
    requireReview(`Dev cannot confirm checkout use ${value.id} ended; recovery needed`)
  if (value.stage === 'quiescent' && !dependentsChecked)
    assertNoActiveDependentUseInDb(
      db,
      value.id,
      `Cannot record the end of checkout use ${value.id}`
    )
  const result = statement(
    db,
    'UPDATE uses SET workspace_id=?,task_id=?,reservation_id=?,acquisition_id=?,access=?,stage=?,within_use_id=?,revision=?,payload=? WHERE id=? AND revision=?'
  ).run(
    value.workspaceId,
    value.taskId ?? null,
    value.reservationId ?? null,
    value.acquisitionId ?? null,
    value.access,
    value.stage,
    value.withinUseId ?? null,
    value.revision,
    encode(value),
    value.id,
    value.revision - 1
  )
  if (Number(result.changes) !== 1) requireReview(`Dev lost track of checkout access: ${value.id}`)
}

const OPERATION_ROW = 'SELECT id, payload FROM operations'
const recordedOperation = (row: SqlRow): OperationRecord =>
  parseRecord(OperationSchema, row.payload, `operation ${String(row.id ?? '')}`)

export const getOperation = (db: DatabaseSync, id: string): OperationRecord | undefined => {
  const row = first(db, `${OPERATION_ROW} WHERE id=?`, id)
  return row === undefined ? undefined : recordedOperation(row)
}

export const putOperation = (db: DatabaseSync, value: OperationRecord): void => {
  statement(
    db,
    'INSERT INTO operations(id,repository_id,kind,phase,workspace_id,task_id,revision,created_at,payload) VALUES(?,?,?,?,?,?,?,?,?)'
  ).run(
    value.id,
    value.repositoryId,
    value.kind,
    value.phase,
    value.workspaceId,
    value.taskId,
    operationRevision(value),
    value.createdAt,
    encode(value)
  )
}

export const saveOperation = (db: DatabaseSync, value: OperationRecord): void => {
  const result = statement(
    db,
    'UPDATE operations SET kind=?,phase=?,workspace_id=?,task_id=?,revision=?,created_at=?,payload=? WHERE id=?'
  ).run(
    value.kind,
    value.phase,
    value.workspaceId,
    value.taskId,
    operationRevision(value),
    value.createdAt,
    encode(value),
    value.id
  )
  if (Number(result.changes) !== 1) requireReview(`Checkout operation disappeared: ${value.id}`)
}

const operationsWhere = (
  db: DatabaseSync,
  condition: string,
  ...params: string[]
): OperationRecord[] =>
  rows(db, `${OPERATION_ROW} WHERE ${condition} ORDER BY created_at,id`, ...params).map(
    recordedOperation
  )

const isRelease = (operation: OperationRecord): operation is ReleaseOperationRecord =>
  operation.kind === 'release'

export const isUnresolvedRelease = (
  operation: OperationRecord
): operation is ReleaseOperationRecord =>
  isRelease(operation) && operation.phase !== 'confirmed' && operation.phase !== 'cancelled'

export const openOperations = (
  db: DatabaseSync,
  workspaceIdValue?: string,
  repositoryId?: WorkspaceId
): OperationRecord[] => {
  if (workspaceIdValue !== undefined)
    return operationsWhere(db, `workspace_id=? AND phase IN ${OPEN_PHASES}`, workspaceIdValue)
  if (repositoryId !== undefined)
    return operationsWhere(db, `repository_id=? AND phase IN ${OPEN_PHASES}`, repositoryId)
  return operationsWhere(db, `phase IN ${OPEN_PHASES}`)
}

export type AllocationOperationRecord = Extract<
  TransitionOperationRecord,
  { readonly kind: 'allocation' }
>

export const unfinishedAllocations = (
  db: DatabaseSync,
  taskIdValue?: string,
  repositoryId?: WorkspaceId
): AllocationOperationRecord[] =>
  openOperations(db, undefined, repositoryId).filter(
    (operation): operation is AllocationOperationRecord =>
      operation.kind === 'allocation' &&
      (taskIdValue === undefined || operation.taskId === taskIdValue) &&
      getWorkspace(db, operation.workspaceId) === undefined
  )

export const assertNoUnresolvedRelease = (db: DatabaseSync, workspaceIdValue: string): void => {
  const unresolved = unresolvedReleases(db, workspaceIdValue)
  if (unresolved.length > 0)
    requireReview(
      `Release ${unresolved.map(operation => `${operation.id} (${pendingStage(operation.phase)})`).join(', ')} did not finish on checkout ${workspaceIdValue}. Do not retry this call. ${[...new Set(unresolved.map(operation => operation.taskId))].map(taskId => releaseOnceStopped(taskId)).join(' ')} That retries the release; check its result.`
    )
}

export const unresolvedReleases = (
  db: DatabaseSync,
  workspaceIdValue: string
): ReleaseOperationRecord[] => openOperations(db, workspaceIdValue).filter(isUnresolvedRelease)

export const confirmedReleases = (
  db: DatabaseSync,
  taskId: string,
  repositoryId?: WorkspaceId
): ReleaseOperationRecord[] =>
  (repositoryId === undefined
    ? operationsWhere(db, "task_id=? AND kind='release' AND phase='confirmed'", taskId)
    : operationsWhere(
        db,
        "task_id=? AND repository_id=? AND kind='release' AND phase='confirmed'",
        taskId,
        repositoryId
      )
  ).filter(isRelease)

export const getUseRows = (db: DatabaseSync, workspaceIdValue: string): UseRecord[] =>
  rows(db, `${USE_ROW} WHERE workspace_id=? ORDER BY id`, workspaceIdValue).map(recordedUse)

export const getAllUseRowsForActiveWorkspaces = (
  db: DatabaseSync,
  repositoryId?: WorkspaceId
): Map<WorkspaceId, UseRecord[]> => {
  const byWorkspace = new Map<WorkspaceId, UseRecord[]>()
  const list =
    repositoryId === undefined
      ? rows(
          db,
          "SELECT id, payload FROM uses WHERE workspace_id IN (SELECT id FROM workspaces WHERE status<>'removed') ORDER BY id"
        )
      : rows(
          db,
          "SELECT id, payload FROM uses WHERE repository_id=? AND workspace_id IN (SELECT id FROM workspaces WHERE repository_id=? AND status<>'removed') ORDER BY id",
          repositoryId,
          repositoryId
        )
  for (const row of list) {
    const use = recordedUse(row)
    const entries = byWorkspace.get(use.workspaceId)
    if (entries === undefined) byWorkspace.set(use.workspaceId, [use])
    else entries.push(use)
  }
  return byWorkspace
}

export const getActiveUseRows = (db: DatabaseSync, workspaceIdValue: string): UseRecord[] =>
  rows(
    db,
    `${USE_ROW} WHERE workspace_id=? AND stage<>'quiescent' ORDER BY id`,
    workspaceIdValue
  ).map(recordedUse)

export const hasForeignActiveWriter = (
  db: DatabaseSync,
  workspaceIdValue: string,
  ownLeaseIds: ReadonlyMap<WorkspaceId, unknown>
): boolean =>
  rows(
    db,
    "SELECT id FROM uses WHERE workspace_id=? AND access='write' AND stage<>'quiescent'",
    workspaceIdValue
  ).some(row => !ownLeaseIds.has(WorkspaceId.make(textField(row, 'id'))))

export const activeDependentUses = (db: DatabaseSync, useIdValue: string): UseRecord[] =>
  rows(db, `${USE_ROW} WHERE within_use_id=? AND stage<>'quiescent' ORDER BY id`, useIdValue).map(
    recordedUse
  )

const assertNoActiveDependentUseInDb = (
  db: DatabaseSync,
  useIdValue: string,
  action: string
): void => {
  const dependents = activeDependentUses(db, useIdValue)
  if (dependents.length > 0)
    blocked(
      `${action} while related operations may still be running: ${dependents
        .map(use => `${use.id} (${use.effect ?? 'ordinary'}/${checkoutUseStage(use.stage)})`)
        .join(', ')}`
    )
}

export const assertWithinLiveInDb = (db: DatabaseSync, use: UseRecord): void => {
  if (use.withinUseId === undefined) return
  const parent = getUse(db, use.withinUseId)
  if (parent === undefined)
    requireReview(`The operation lost checkout permission: ${use.withinUseId}`)
  if (parent.stage !== 'authorized') blocked('No active permission to start this operation')
}

export const makeWorkspaceRecord = (
  repositoryId: WorkspaceId,
  git: GitWorkspace,
  origin: WorkspaceOrigin,
  id = newId(),
  allocationOperationId?: WorkspaceId
): WorkspaceRecord => ({
  id,
  repositoryId,
  path: git.path,
  pathKey: hash(git.path),
  gitAdminPath: git.gitAdminPath,
  commonPath: git.commonPath,
  objectFormat: git.objectFormat,
  origin,
  status: 'ready',
  ...(allocationOperationId === undefined ? {} : { allocationOperationId }),
  revision: 0,
  createdAt: now(),
})

export type GitWorkspaceIdentity = Omit<GitWorkspace, 'head'>

export const matchesGitWorkspaceIdentity = (
  record: WorkspaceRecord,
  git: GitWorkspaceIdentity
): boolean =>
  record.path === git.path &&
  record.gitAdminPath === git.gitAdminPath &&
  record.commonPath === git.commonPath &&
  record.objectFormat === git.objectFormat

export const matchesGitWorkspace = (record: WorkspaceRecord, git: GitWorkspace): boolean =>
  matchesGitWorkspaceIdentity(record, git)

export const unfinishedWorktreeCreationText = (path: string): string =>
  `Worktree creation may be unfinished: ${path}`

export const validateWorkspacePath = (
  record: WorkspaceRecord,
  observed?: GitWorkspace
): GitWorkspace => {
  if (record.status === 'removed')
    return requireReview(
      `Checkout was removed${record.removalOperationId === undefined ? '' : ` by release ${record.removalOperationId}`} and is not recreated: ${record.path}`
    )
  if (record.status !== 'ready') return requireReview(unfinishedWorktreeCreationText(record.path))
  let actual: GitWorkspace
  try {
    actual = observed ?? canonicalGitWorkspace(record.path)
  } catch (cause) {
    return requireReview(`Cannot verify checkout ${record.path}: ${errorText(cause)}`)
  }
  if (!matchesGitWorkspace(record, actual))
    return requireReview(`Checkout path or Git identity was replaced: ${record.path}`)
  return actual
}

export const validateWorkspacePathIdentity = (
  record: WorkspaceRecord,
  observed?: GitWorkspaceIdentity
): GitWorkspaceIdentity => {
  if (record.status === 'removed')
    return requireReview(
      `Checkout was removed${record.removalOperationId === undefined ? '' : ` by release ${record.removalOperationId}`} and is not recreated: ${record.path}`
    )
  if (record.status !== 'ready') return requireReview(unfinishedWorktreeCreationText(record.path))
  let actual: GitWorkspaceIdentity
  try {
    actual = observed ?? canonicalGitWorkspaceIdentity(record.path)
  } catch (cause) {
    return requireReview(`Cannot verify checkout ${record.path}: ${errorText(cause)}`)
  }
  if (!matchesGitWorkspaceIdentity(record, actual))
    return requireReview(`Checkout path or Git identity was replaced: ${record.path}`)
  return actual
}

export const toBinding = (record: BindingRecord, checkout: string): WorkspaceBinding => ({
  conversation: record.conversation,
  ...(record.taskId === undefined ? {} : { taskId: record.taskId }),
  workspaceId: record.workspaceId,
  cwd: record.cwd,
  checkout,
  revision: record.revision,
})

export const isActiveUse = (use: UseRecord): boolean => use.stage !== 'quiescent'

export const mayOutliveSession = (use: UseRecord): boolean =>
  use.stage === 'unknown' || (use.execution !== undefined && use.stage !== 'authorized')
