import type { DatabaseSync } from 'node:sqlite'
import * as Schema from 'effect/Schema'
import {
  AllocationReasonSchema,
  blocked,
  requireReview,
  PublicationReferenceSchema,
  CommitSha,
  ReleaseDeciderSchema,
  Revision,
  TaskTargetSchema,
  WorkspaceAccessSchema,
  WorkspaceBindingSchema,
  WorkspaceEffectSchema,
  WorkspaceExecutionSchema,
  WorkspaceId,
  WorkspaceOriginSchema,
  WorkspaceProcessSchema,
  type PublicationReference,
  type ReleaseDecider,
  type WorkspaceBinding,
  type WorkspaceOrigin,
} from './domain.ts'
import { canonicalGitWorkspace, readDirectHeadCommit, type GitWorkspace } from './git.ts'
import { canonicalPathSlot } from './paths.ts'
import {
  encode,
  parseRecord,
  rows,
  first,
  statement,
  textField,
  numberField,
  type SqlRow,
} from './sqlite.ts'
import { errorText } from '../core/error-text.ts'
import { native } from '../core/native.ts'
import { checkoutUseStage, pendingStage, releaseOnceStopped } from './labels.ts'
import { newId, now, hash } from './platform.ts'

const TaskSchema = Schema.Struct({
  id: WorkspaceId,
  repositoryId: WorkspaceId,
  target: Schema.optional(TaskTargetSchema),
  revision: Revision,
  createdAt: Schema.Finite,
})
export const RepositoryCatalogSchema = Schema.Struct({
  id: WorkspaceId,
  commonPath: Schema.NonEmptyString,
  objectFormat: Schema.NonEmptyString,
  state: Schema.Literals(['provisioning', 'ready']),
  provisionId: WorkspaceId,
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
  ...WorkspaceBindingSchema.fields,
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

type TaskRecord = typeof TaskSchema.Type
export type RepositoryCatalogRecord = typeof RepositoryCatalogSchema.Type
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

export const getTask = (db: DatabaseSync, id: string): TaskRecord | undefined => {
  const row = first(db, 'SELECT id, revision, payload FROM tasks WHERE id=?', id)
  if (row === undefined) return undefined
  const value = parseRecord(TaskSchema, row.payload, `task ${id}`)
  if (value.id !== textField(row, 'id') || value.revision !== numberField(row, 'revision'))
    requireReview(`Saved task data is inconsistent: ${id}`)
  return value
}
export const putTask = (db: DatabaseSync, value: TaskRecord): void => {
  statement(db, 'INSERT INTO tasks(id, revision, payload) VALUES(?,?,?)').run(
    value.id,
    value.revision,
    encode(value)
  )
}
export const saveTask = (db: DatabaseSync, value: TaskRecord): void => {
  const result = statement(
    db,
    'UPDATE tasks SET revision=?, payload=? WHERE id=? AND revision=?'
  ).run(value.revision, encode(value), value.id, value.revision - 1)
  if (Number(result.changes) !== 1) requireReview(`Task record changed concurrently: ${value.id}`)
}
const WORKSPACE_ROW = 'SELECT id, path_key, path, origin, status, revision, payload FROM workspaces'
const recordedWorkspace = (row: SqlRow): WorkspaceRecord => {
  const id = textField(row, 'id')
  const value = parseRecord(WorkspaceSchema, row.payload, `checkout ${id}`)
  if (
    value.id !== id ||
    value.path !== textField(row, 'path') ||
    value.pathKey !== textField(row, 'path_key') ||
    value.origin !== textField(row, 'origin') ||
    value.status !== textField(row, 'status') ||
    value.revision !== numberField(row, 'revision')
  )
    requireReview(`Saved checkout data is inconsistent: ${id}`)
  return value
}
export const getWorkspace = (db: DatabaseSync, id: string): WorkspaceRecord | undefined => {
  const row = first(db, `${WORKSPACE_ROW} WHERE id=?`, id)
  return row === undefined ? undefined : recordedWorkspace(row)
}
export const getAllWorkspaces = (db: DatabaseSync): WorkspaceRecord[] =>
  rows(db, `${WORKSPACE_ROW} ORDER BY path`).map(recordedWorkspace)
export const getTaskWorkspaces = (db: DatabaseSync, taskId: string): WorkspaceRecord[] =>
  rows(
    db,
    `SELECT DISTINCT workspaces.id, workspaces.path_key, workspaces.path, workspaces.origin, workspaces.status, workspaces.revision, workspaces.payload FROM workspaces
      LEFT JOIN reservations ON reservations.workspace_id=workspaces.id
      LEFT JOIN tasks ON tasks.id=reservations.task_id
      WHERE reservations.task_id=? OR tasks.id=? ORDER BY workspaces.path`,
    taskId,
    taskId
  ).map(recordedWorkspace)
export const getTaskReservedWorkspaces = (
  db: DatabaseSync,
  taskId: string
): { readonly reservation: ReservationRecord; readonly workspace: WorkspaceRecord }[] => {
  const joined = rows(
    db,
    `SELECT
      reservations.id AS r_id,
      reservations.workspace_id AS r_workspace_id,
      reservations.task_id AS r_task_id,
      reservations.acquisition_id AS r_acquisition_id,
      reservations.revision AS r_revision,
      reservations.payload AS r_payload,
      workspaces.id AS w_id,
      workspaces.path_key AS w_path_key,
      workspaces.path AS w_path,
      workspaces.origin AS w_origin,
      workspaces.status AS w_status,
      workspaces.revision AS w_revision,
      workspaces.payload AS w_payload
    FROM reservations
    LEFT JOIN workspaces ON workspaces.id=reservations.workspace_id
    WHERE reservations.task_id=?
    ORDER BY reservations.id`,
    taskId
  )
  const result: { readonly reservation: ReservationRecord; readonly workspace: WorkspaceRecord }[] =
    []
  for (const row of joined) {
    const reservation = recordedReservation({
      id: row.r_id,
      workspace_id: row.r_workspace_id,
      task_id: row.r_task_id,
      acquisition_id: row.r_acquisition_id,
      revision: row.r_revision,
      payload: row.r_payload,
    })
    if (reservation.taskId !== taskId)
      requireReview(`Saved checkout disagrees with task: ${taskId}`)
    if (row.w_id === null || row.w_id === undefined)
      requireReview(`Checkout kept for task is missing: ${reservation.workspaceId}`)
    const workspace = recordedWorkspace({
      id: row.w_id,
      path_key: row.w_path_key,
      path: row.w_path,
      origin: row.w_origin,
      status: row.w_status,
      revision: row.w_revision,
      payload: row.w_payload,
    })
    result.push({ reservation, workspace })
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
    'INSERT INTO workspaces(id,path_key,path,origin,status,revision,payload) VALUES(?,?,?,?,?,?,?)'
  ).run(
    value.id,
    value.pathKey,
    value.path,
    value.origin,
    value.status,
    value.revision,
    encode(value)
  )
}
const RESERVATION_ROW =
  'SELECT id,workspace_id,task_id,acquisition_id,revision,payload FROM reservations'
const recordedReservation = (row: SqlRow): ReservationRecord => {
  const id = textField(row, 'id')
  const value = parseRecord(ReservationSchema, row.payload, `kept-checkout record ${id}`)
  if (
    value.id !== id ||
    value.workspaceId !== textField(row, 'workspace_id') ||
    value.taskId !== textField(row, 'task_id') ||
    (value.acquisitionId ?? null) !== (row.acquisition_id ?? null) ||
    value.revision !== numberField(row, 'revision')
  )
    requireReview(`Saved checkout hold is inconsistent: ${value.id}`)
  return value
}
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
export const getAllReservations = (db: DatabaseSync): Map<WorkspaceId, ReservationRecord> => {
  const byWorkspace = new Map<WorkspaceId, ReservationRecord>()
  for (const row of rows(
    db,
    'SELECT id,workspace_id,task_id,acquisition_id,revision,payload FROM reservations WHERE workspace_id IN (SELECT id FROM workspaces)'
  )) {
    const reservation = recordedReservation(row)
    byWorkspace.set(reservation.workspaceId, reservation)
  }
  return byWorkspace
}
export const putReservation = (db: DatabaseSync, value: ReservationRecord): void => {
  statement(
    db,
    'INSERT INTO reservations(id,workspace_id,task_id,acquisition_id,revision,payload) VALUES(?,?,?,?,?,?)'
  ).run(
    value.id,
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
const BINDING_ROW = 'SELECT conversation_key,workspace_id,task_id,revision,payload FROM bindings'
const recordedBinding = (row: SqlRow): BindingRecord => {
  const key = textField(row, 'conversation_key')
  const value = parseRecord(BindingSchema, row.payload, `checkout record of conversation ${key}`)
  if (
    value.key !== key ||
    value.workspaceId !== textField(row, 'workspace_id') ||
    (value.taskId ?? null) !== (row.task_id ?? null) ||
    value.revision !== numberField(row, 'revision')
  )
    requireReview(`Saved conversation checkout is inconsistent: ${key}`)
  return value
}
export const getBinding = (db: DatabaseSync, key: string): BindingRecord | undefined => {
  const row = first(db, `${BINDING_ROW} WHERE conversation_key=?`, key)
  return row === undefined ? undefined : recordedBinding(row)
}
export const getAllBindings = (db: DatabaseSync): BindingRecord[] =>
  rows(db, `${BINDING_ROW} ORDER BY conversation_key`).map(recordedBinding)

export const getBindingRows = (db: DatabaseSync, workspaceIdValue: string): BindingRecord[] =>
  rows(db, `${BINDING_ROW} WHERE workspace_id=? ORDER BY conversation_key`, workspaceIdValue).map(
    recordedBinding
  )
export const putBinding = (db: DatabaseSync, value: BindingRecord): void => {
  statement(
    db,
    `INSERT INTO bindings(conversation_key,workspace_id,task_id,revision,payload) VALUES(?,?,?,?,?)
    ON CONFLICT(conversation_key) DO UPDATE SET workspace_id=excluded.workspace_id,task_id=excluded.task_id,revision=excluded.revision,payload=excluded.payload`
  ).run(value.key, value.workspaceId, value.taskId ?? null, value.revision, encode(value))
}
const USE_ROW =
  'SELECT id,workspace_id,task_id,reservation_id,acquisition_id,access,stage,within_use_id,revision,payload FROM uses'
const recordedUse = (row: SqlRow): UseRecord => {
  const id = textField(row, 'id')
  const value = parseRecord(UseSchema, row.payload, `checkout use ${id}`)
  if (
    value.id !== id ||
    value.workspaceId !== textField(row, 'workspace_id') ||
    (value.taskId ?? null) !== (row.task_id ?? null) ||
    (value.reservationId ?? null) !== (row.reservation_id ?? null) ||
    (value.acquisitionId ?? null) !== (row.acquisition_id ?? null) ||
    value.access !== textField(row, 'access') ||
    value.stage !== textField(row, 'stage') ||
    (value.withinUseId ?? null) !== (row.within_use_id ?? null) ||
    value.revision !== numberField(row, 'revision')
  )
    requireReview(`Saved checkout access is inconsistent: ${id}`)
  return value
}
export const getUse = (db: DatabaseSync, id: string): UseRecord | undefined => {
  const row = first(db, `${USE_ROW} WHERE id=?`, id)
  return row === undefined ? undefined : recordedUse(row)
}
export const putUse = (db: DatabaseSync, value: UseRecord): void => {
  statement(
    db,
    'INSERT INTO uses(id,workspace_id,task_id,reservation_id,acquisition_id,access,stage,within_use_id,revision,payload) VALUES(?,?,?,?,?,?,?,?,?,?)'
  ).run(
    value.id,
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
const OPERATION_ROW = 'SELECT id,kind,phase,workspace_id,task_id,revision,payload FROM operations'
const recordedOperation = (row: SqlRow): OperationRecord => {
  const id = textField(row, 'id')
  const value = parseRecord(OperationSchema, row.payload, `operation ${id}`)
  if (
    value.id !== id ||
    value.kind !== textField(row, 'kind') ||
    value.phase !== textField(row, 'phase') ||
    value.workspaceId !== textField(row, 'workspace_id') ||
    value.taskId !== textField(row, 'task_id') ||
    operationRevision(value) !== numberField(row, 'revision')
  )
    requireReview(`Saved operation data is inconsistent: ${id}`)
  return value
}
export const getOperation = (db: DatabaseSync, id: string): OperationRecord | undefined => {
  const row = first(db, `${OPERATION_ROW} WHERE id=?`, id)
  return row === undefined ? undefined : recordedOperation(row)
}
export const putOperation = (db: DatabaseSync, value: OperationRecord): void => {
  statement(
    db,
    'INSERT INTO operations(id,kind,phase,workspace_id,task_id,revision,created_at,payload) VALUES(?,?,?,?,?,?,?,?)'
  ).run(
    value.id,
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
export const openOperations = (db: DatabaseSync, workspaceIdValue?: string): OperationRecord[] =>
  workspaceIdValue === undefined
    ? operationsWhere(db, `phase IN ${OPEN_PHASES}`)
    : operationsWhere(db, `workspace_id=? AND phase IN ${OPEN_PHASES}`, workspaceIdValue)
export type AllocationOperationRecord = Extract<
  TransitionOperationRecord,
  { readonly kind: 'allocation' }
>
export const unfinishedAllocations = (
  db: DatabaseSync,
  taskIdValue?: string
): AllocationOperationRecord[] =>
  openOperations(db).filter(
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
export const confirmedReleases = (db: DatabaseSync, taskId: string): ReleaseOperationRecord[] =>
  operationsWhere(db, "task_id=? AND kind='release' AND phase='confirmed'", taskId).filter(
    isRelease
  )

export const getPublications = (db: DatabaseSync, taskId: string): PublicationReference[] =>
  rows(
    db,
    'SELECT id, payload FROM publications WHERE task_id=? ORDER BY relative_path, id',
    taskId
  ).map(row => {
    const value = parseRecord(
      PublicationReferenceSchema,
      row.payload,
      `publication ${textField(row, 'id')}`
    )
    if (value.id !== textField(row, 'id') || value.taskId !== taskId)
      requireReview(`Saved publication data is inconsistent: ${value.id}`)
    return value
  })
export const putPublication = (db: DatabaseSync, value: PublicationReference): void => {
  statement(
    db,
    `INSERT INTO publications(id,task_id,relative_path,sha256,payload) VALUES(?,?,?,?,?)
    ON CONFLICT(task_id,relative_path,sha256) DO UPDATE SET id=excluded.id, payload=excluded.payload`
  ).run(value.id, value.taskId, value.relativePath, value.sha256, encode(value))
}
export const getUseRows = (db: DatabaseSync, workspaceIdValue: string): UseRecord[] =>
  rows(db, `${USE_ROW} WHERE workspace_id=? ORDER BY id`, workspaceIdValue).map(recordedUse)
export const getAllUseRowsForActiveWorkspaces = (
  db: DatabaseSync
): Map<WorkspaceId, UseRecord[]> => {
  const byWorkspace = new Map<WorkspaceId, UseRecord[]>()
  for (const row of rows(
    db,
    "SELECT id,workspace_id,task_id,reservation_id,acquisition_id,access,stage,within_use_id,revision,payload FROM uses WHERE workspace_id IN (SELECT id FROM workspaces WHERE status<>'removed') ORDER BY id"
  )) {
    const use = recordedUse(row)
    const list = byWorkspace.get(use.workspaceId)
    if (list === undefined) byWorkspace.set(use.workspaceId, [use])
    else list.push(use)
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
  if (parent.stage !== 'authorized') blocked(`No active permission to start this operation`)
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

const MAX_VERIFIED_CONFIG_STAMPS = 256
const verifiedConfigStamps = new Map<string, string>()

export const rememberConfigStamp = (record: GitWorkspaceIdentity): void => {
  const configStamp = native().verifyGitWorkspaceLinks(
    record.path,
    record.commonPath,
    record.gitAdminPath
  )
  if (configStamp === null) return
  if (verifiedConfigStamps.size >= MAX_VERIFIED_CONFIG_STAMPS) verifiedConfigStamps.clear()
  verifiedConfigStamps.set(record.commonPath, `${record.objectFormat}\0${configStamp}`)
}

export const hasVerifiedConfigStamp = (commonPath: string, objectFormat: string): boolean => {
  const known = verifiedConfigStamps.get(commonPath)
  return known !== undefined && known.startsWith(`${objectFormat}\0`)
}

export const matchesVerifiedConfigStamp = (
  path: string,
  commonPath: string,
  gitAdminPath: string,
  objectFormat: string
): boolean => {
  const known = verifiedConfigStamps.get(commonPath)
  if (known === undefined || !known.startsWith(`${objectFormat}\0`)) return false
  const configStamp = native().verifyGitWorkspaceLinks(path, commonPath, gitAdminPath)
  return configStamp !== null && known === `${objectFormat}\0${configStamp}`
}

const fastVerifyWorkspaceIdentity = (
  record: WorkspaceRecord,
  verifyLinks?: (record: WorkspaceRecord) => boolean
): GitWorkspaceIdentity | undefined => {
  const verified =
    verifyLinks === undefined
      ? matchesVerifiedConfigStamp(
          record.path,
          record.commonPath,
          record.gitAdminPath,
          record.objectFormat
        )
      : verifyLinks(record)
  if (!verified) return undefined
  return {
    path: record.path,
    commonPath: record.commonPath,
    gitAdminPath: record.gitAdminPath,
    objectFormat: record.objectFormat,
  }
}

const matchesObjectFormatLength = (objectFormat: string, sha: string): boolean =>
  (objectFormat === 'sha1' && sha.length === 40) || (objectFormat === 'sha256' && sha.length === 64)

export const validateWorkspacePath = (
  record: WorkspaceRecord,
  observed?: GitWorkspace,
  verifyLinks?: (record: WorkspaceRecord) => boolean
): GitWorkspace => {
  if (record.status === 'removed')
    return requireReview(
      `Checkout was removed${record.removalOperationId === undefined ? '' : ` by release ${record.removalOperationId}`} and is not recreated: ${record.path}`
    )
  if (record.status !== 'ready') return requireReview(unfinishedWorktreeCreationText(record.path))
  if (observed === undefined) {
    const fast = fastVerifyWorkspaceIdentity(record, verifyLinks)
    if (fast !== undefined) {
      const head = readDirectHeadCommit(record.path, record.gitAdminPath, record.commonPath)
      if (head !== undefined && matchesObjectFormatLength(record.objectFormat, head))
        return { ...fast, head }
    }
  }
  let actual: GitWorkspace
  try {
    actual = observed ?? canonicalGitWorkspace(record.path)
  } catch (cause) {
    return requireReview(`Cannot verify checkout ${record.path}: ${errorText(cause)}`)
  }
  if (!matchesGitWorkspace(record, actual))
    return requireReview(`Checkout path or Git identity was replaced: ${record.path}`)
  rememberConfigStamp(record)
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
  if (observed !== undefined) {
    if (!matchesGitWorkspaceIdentity(record, observed))
      return requireReview(`Checkout path or Git identity was replaced: ${record.path}`)
    return observed
  }
  const fast = fastVerifyWorkspaceIdentity(record)
  if (fast !== undefined) return fast
  return validateWorkspacePath(record)
}

export const toBinding = (record: BindingRecord): WorkspaceBinding => ({
  conversation: record.conversation,
  ...(record.taskId === undefined ? {} : { taskId: record.taskId }),
  workspaceId: record.workspaceId,
  cwd: record.cwd,
  revision: record.revision,
})

export const isActiveUse = (use: UseRecord): boolean => use.stage !== 'quiescent'
