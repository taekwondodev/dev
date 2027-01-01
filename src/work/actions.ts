import * as Effect from 'effect/Effect'
import {
  inProgress,
  isAttemptId,
  skillInvocation,
  WorkError,
  type AgentStartRequest,
  type AttemptDescription,
  type AttemptFacts,
  type AttemptId,
  type AttemptInspection,
  type AttemptOutcome,
  type AttemptSummary,
  type AttemptView,
  type DispatchConfig,
  type LogPage,
  type LogRequest,
  type LogView,
  type ProcessStartRequest,
  type WorkFailure,
  type WorkOwnerService,
  type WorkResult,
  type WorkSnapshot,
  type WorkSnapshotView,
} from './domain.ts'
import type { WorkInput } from './protocol.ts'

export type WorkActions = Pick<
  WorkOwnerService,
  | 'snapshot'
  | 'startProcess'
  | 'startAgent'
  | 'cancel'
  | 'inspect'
  | 'readLog'
  | 'dispatch'
  | 'interrupt'
>

const defined = <T extends object>(value: { readonly [K in keyof T]: T[K] | undefined }): T => {
  const result: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(value)) {
    if (field !== undefined) result[key] = field
  }
  return result as T
}

export const summarize = (record: AttemptView): AttemptSummary =>
  defined<AttemptSummary>({
    id: record.id,
    taskId: record.owner.taskId,
    workflowTaskId: record.workflowTaskId,
    workspaceId: record.workspaceId,
    cwd: record.cwd,
    kind: record.kind,
    command: record.command,
    status: record.status,
    access: record.access,
    model: record.model,
    invokedSkill: record.resources?.invokedSkill?.name,
    worktree:
      record.worktree === undefined
        ? undefined
        : { path: record.worktree.path, cleanup: record.worktree.cleanup },
    exitCode: record.exitCode,
    completedAt: record.completedAt,
    error: attemptError(record),
    context: record.context,
    usage:
      record.usage === undefined
        ? undefined
        : { total: record.usage.total, cost: record.usage.cost },
    requested:
      record.selection === undefined
        ? undefined
        : defined<NonNullable<AttemptSummary['requested']>>({
            model: record.selection.model,
            effort: record.selection.effort,
          }),
    deliveryError: record.deliveryError,
    cleanupError: record.cleanupError,
    lockWarning: record.gateReleaseWarning,
    processObservation: record.processObservation,
    recovery: record.recovery,
    previewUrls:
      record.previewUrls === undefined || record.previewUrls.length === 0
        ? undefined
        : [...record.previewUrls],
  })

export const attemptError = (record: AttemptView): string | undefined =>
  record.error ?? record.observationError ?? record.persistenceError

export const settledTurns = (record: AttemptView): number | undefined =>
  record.usage?.assistantMessages

export const factsOf = (record: AttemptView): AttemptFacts =>
  defined<AttemptFacts>({
    id: record.id,
    kind: record.kind,
    sessionFile: record.sessionFile,
    effort: record.effort,
    turns: settledTurns(record),
    toolUses: record.usage?.toolCalls,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
  })

export const logView = (page: LogPage, stream: LogRequest['stream']): LogView =>
  defined<LogView>({
    stream,
    available: page.available,
    reason: page.reason,
    text: page.text,
    truncated: page.truncated,
    nextOffset: page.nextOffset,
  })

export const outcomeView = (attempt: AttemptView | AttemptDescription): AttemptOutcome => ({
  ...summarize(attempt),
  logs: 'logs' in attempt ? attempt.logs.map(log => logView(log, log.stream)) : [],
})

const OUTWARD_RECORD_KEYS: Readonly<Record<string, string>> = {
  attemptId: 'runId',
  controllerPid: 'devPid',
  owner: 'startedBy',
  gateReleaseWarning: 'lockWarning',
  workspaceAcquisitionId: 'writePermissionId',
}

const outwardJsonValue = (value: unknown): unknown => {
  if (value === null) return null
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value
    case 'number':
      return Number.isFinite(value) ? value : null
    case 'object': {
      if (Array.isArray(value)) {
        return value.map(item => {
          const converted = outwardJsonValue(item)
          return converted === undefined ? null : converted
        })
      }
      const out: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(value)) {
        if (item === undefined) continue
        const converted = outwardJsonValue(item)
        if (converted !== undefined) out[OUTWARD_RECORD_KEYS[key] ?? key] = converted
      }
      return out
    }
    default:
      return undefined
  }
}

export const outwardRecord = (record: object): AttemptInspection['record'] =>
  outwardJsonValue(record) as AttemptInspection['record']

const inspectionView = (description: AttemptDescription): AttemptInspection => {
  const { logs, worktree: _worktree, ...record } = description
  return {
    run: summarize(description),
    logs: logs.map(log => logView(log, log.stream)),
    record: outwardRecord(record),
  }
}

const PAGE = 20
const UUID_PREFIX = /^[a-f0-9-]{6,}$/i

const snapshotResult = (
  snapshot: WorkSnapshot,
  offset: number,
  cancellationRequested?: true
): WorkResult => ({
  kind: 'runs',
  runs: defined<WorkSnapshotView>({
    records: snapshot.records.slice(offset, offset + PAGE).map(summarize),
    unavailable: snapshot.unavailable,
    agentsBlocked: snapshot.agentsBlocked,
    total: snapshot.records.length,
    nextOffset: offset + PAGE < snapshot.records.length ? offset + PAGE : null,
    cancellationRequested,
  }),
})

const attemptResult = (view: AttemptView): WorkResult => ({
  kind: 'run',
  run: summarize(view),
})

const inspectionResult = (description: AttemptDescription): WorkResult => ({
  kind: 'inspection',
  inspection: inspectionView(description),
})

const logResult = (page: LogPage, stream: LogRequest['stream']): WorkResult => ({
  kind: 'log',
  log: logView(page, stream),
})

const dispatchResult = (dispatch: DispatchConfig): WorkResult => ({ kind: 'dispatch', dispatch })

export const unavailableAttempt = (): WorkError =>
  new WorkError({
    message: 'No saved run with that id is available here',
  })

const pickAttemptMatch = (
  candidates: readonly AttemptView[],
  reference: string
): AttemptId | WorkError | undefined => {
  const [first] = candidates
  if (candidates.length === 1 && first !== undefined) return first.id
  if (candidates.length > 1) {
    const listing = candidates
      .slice(0, 5)
      .map(item => `${item.id.slice(0, 8)} (${item.owner.taskId}, ${item.status})`)
      .join(', ')
    return new WorkError({
      message: `Ambiguous run reference "${reference}"; specify a longer id: ${listing}`,
    })
  }
  return undefined
}

const resolveAttemptId = (
  actions: WorkActions,
  rawId: string | undefined,
  preferActive: boolean
): Effect.Effect<AttemptId, WorkFailure> => {
  if (rawId === undefined) return Effect.fail(unavailableAttempt())
  const trimmed = rawId.trim()
  if (trimmed.length === 0) return Effect.fail(unavailableAttempt())
  if (isAttemptId(trimmed)) return Effect.succeed(trimmed)
  const lower = trimmed.toLowerCase()
  const isHexPrefix = UUID_PREFIX.test(trimmed) && trimmed.replaceAll('-', '').length >= 6
  return actions.snapshot.pipe(
    Effect.flatMap(snapshot => {
      const matches = snapshot.records.filter(
        record => record.owner.taskId === trimmed || (isHexPrefix && record.id.startsWith(lower))
      )
      if (preferActive) {
        const activeChoice = pickAttemptMatch(
          matches.filter(record => inProgress(record.status)),
          trimmed
        )
        if (activeChoice !== undefined) {
          return activeChoice instanceof WorkError
            ? Effect.fail(activeChoice)
            : Effect.succeed(activeChoice)
        }
      }
      const choice = pickAttemptMatch(matches, trimmed)
      if (choice === undefined) return Effect.fail(unavailableAttempt())
      return choice instanceof WorkError ? Effect.fail(choice) : Effect.succeed(choice)
    })
  )
}

const startProcess = (
  actions: WorkActions,
  input: WorkInput
): Effect.Effect<WorkResult, WorkFailure> => {
  const request: ProcessStartRequest = {
    taskId: input.taskId ?? '',
    command: input.command ?? '',
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    ...(input.daemon === undefined ? {} : { daemon: input.daemon }),
  }
  return actions.startProcess(request).pipe(Effect.map(attemptResult))
}

const assignment = (input: WorkInput): { readonly skill?: string; readonly prompt: string } => {
  const prompt = input.prompt ?? ''
  if (input.skill !== undefined) return { skill: input.skill, prompt }
  const invocation = skillInvocation(prompt)
  return invocation === undefined
    ? { prompt }
    : { skill: invocation.name, prompt: invocation.assignment }
}

const startAgent = (
  actions: WorkActions,
  input: WorkInput
): Effect.Effect<WorkResult, WorkFailure> => {
  const resolveContinue: Effect.Effect<AttemptId | undefined, WorkFailure> =
    input.continueId === undefined
      ? Effect.undefined
      : resolveAttemptId(actions, input.continueId, false)
  return resolveContinue.pipe(
    Effect.flatMap(continueId => {
      const request: AgentStartRequest = {
        taskId: input.taskId ?? '',
        ...assignment(input),
        access: input.access ?? 'read-only',
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.effort === undefined ? {} : { effort: input.effort }),
        ...(continueId === undefined ? {} : { continueId }),
      }
      return actions.startAgent(request).pipe(Effect.map(attemptResult))
    })
  )
}

const list = (actions: WorkActions, input: WorkInput): Effect.Effect<WorkResult, WorkFailure> =>
  actions.snapshot.pipe(Effect.map(snapshot => snapshotResult(snapshot, input.offset ?? 0)))

const cancel = (actions: WorkActions, input: WorkInput): Effect.Effect<WorkResult, WorkFailure> => {
  const { id } = input
  return id === undefined
    ? actions.interrupt('explicit stop').pipe(
        Effect.andThen(actions.snapshot),
        Effect.map(snapshot => snapshotResult(snapshot, 0, true))
      )
    : resolveAttemptId(actions, id, true).pipe(
        Effect.flatMap(attemptId => actions.cancel(attemptId)),
        Effect.map(attemptResult)
      )
}

const inspect = (
  actions: WorkActions,
  input: WorkInput
): Effect.Effect<WorkResult, WorkFailure> => {
  const { id, stream, offset } = input
  return resolveAttemptId(actions, id, false).pipe(
    Effect.flatMap(attemptId =>
      stream === undefined
        ? actions.inspect(attemptId).pipe(Effect.map(inspectionResult))
        : actions
            .readLog({ id: attemptId, stream, ...(offset === undefined ? {} : { offset }) })
            .pipe(Effect.map(page => logResult(page, stream)))
    )
  )
}

export const executeWork = (
  actions: WorkActions,
  input: WorkInput
): Effect.Effect<WorkResult, WorkFailure> => {
  if (input.daemon !== undefined && input.action !== 'process') {
    return Effect.fail(
      new WorkError({
        message: 'daemon is only valid with action: "process".',
      })
    )
  }
  switch (input.action) {
    case 'process':
      return startProcess(actions, input)
    case 'delegate':
      return startAgent(actions, input)
    case 'dispatch':
      return actions.dispatch.pipe(Effect.map(dispatchResult))
    case 'list':
      return list(actions, input)
    case 'cancel':
      return cancel(actions, input)
    case 'inspect':
      return inspect(actions, input)
    default: {
      const unsupported: never = input.action
      return unsupported
    }
  }
}
