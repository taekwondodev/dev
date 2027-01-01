import * as Schema from 'effect/Schema'
import { attemptError, settledTurns } from './actions.ts'
import {
  AttemptId,
  ChildActivitySchema,
  ContextUsageSchema,
  WorkAccessSchema,
  WorkStatusSchema,
  type AttemptView,
  type ChildLive,
  type QuietStatus,
  type WorkSnapshot,
  type WorkViewState,
} from './domain.ts'

export const WORK_VIEW_EVENT = 'dev/work-view'
export const VIEW_INTERVAL_MS = 100

export const WorkChildViewSchema = Schema.Struct({
  id: AttemptId,
  taskId: Schema.String,
  status: WorkStatusSchema,
  skill: Schema.optionalKey(Schema.String),
  access: Schema.optionalKey(WorkAccessSchema),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  context: Schema.optionalKey(ContextUsageSchema),
  startedAt: Schema.Finite,
  completedAt: Schema.optionalKey(Schema.Finite),
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  activity: Schema.optionalKey(ChildActivitySchema),
  error: Schema.optionalKey(Schema.String),
})
export type WorkChildView = typeof WorkChildViewSchema.Type

export const QuietCompactStatusSchema = Schema.Literals(['idle', 'busy', 'net'])

export const QuietCommandViewSchema = Schema.Struct({
  id: AttemptId,
  taskId: Schema.String,
  since: Schema.Finite,
  status: Schema.optionalKey(QuietCompactStatusSchema),
})
export type QuietCommandView = typeof QuietCommandViewSchema.Type

export const PreviewCommandViewSchema = Schema.Struct({
  id: AttemptId,
  taskId: Schema.String,
  urls: Schema.Array(Schema.String),
})
export type PreviewCommandView = typeof PreviewCommandViewSchema.Type

export const WorkViewSchema = Schema.Struct({
  sessionId: Schema.String,
  children: Schema.Array(WorkChildViewSchema),
  commands: Schema.Struct({
    running: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    quiet: Schema.Array(QuietCommandViewSchema),
    previews: Schema.optionalKey(Schema.Array(PreviewCommandViewSchema)),
  }),
  blocks: Schema.Struct({
    agentsBlocked: Schema.Boolean,
    reactivationSuspended: Schema.Boolean,
  }),
})
export type WorkView = typeof WorkViewSchema.Type

export const decodeWorkView = Schema.decodeUnknownSync(WorkViewSchema)

export interface WorkViewInput {
  readonly sessionId: string
  readonly snapshot: WorkSnapshot
  readonly live: ReadonlyMap<AttemptId, ChildLive>
  readonly quiet: ReadonlyMap<AttemptId, QuietStatus>
  readonly batchStart: number
  readonly reactivationSuspended: boolean
}

const isActive = (record: AttemptView): boolean =>
  record.status === 'running' || record.status === 'waiting'

const inBatch = (record: AttemptView, batchStart: number): boolean =>
  isActive(record) || (record.completedAt ?? record.startedAt) >= batchStart

const childView = (record: AttemptView, live: ChildLive | undefined): WorkChildView => {
  const skill = record.resources?.invokedSkill?.name
  const error = attemptError(record)
  const activity = record.status === 'running' ? live?.activity : undefined
  return {
    id: record.id,
    taskId: record.owner.taskId,
    status: record.status,
    ...(skill === undefined ? {} : { skill }),
    ...(record.access === undefined ? {} : { access: record.access }),
    ...(record.model === undefined ? {} : { model: record.model }),
    ...(record.effort === undefined ? {} : { effort: record.effort }),
    ...(record.context === undefined ? {} : { context: record.context }),
    startedAt: record.startedAt,
    ...(record.completedAt === undefined ? {} : { completedAt: record.completedAt }),
    turns: live?.turns ?? settledTurns(record) ?? 0,
    ...(activity === undefined ? {} : { activity }),
    ...(error === undefined ? {} : { error }),
  }
}

const byStart = (left: AttemptView, right: AttemptView): number =>
  left.startedAt - right.startedAt || left.id.localeCompare(right.id)

export const workView = ({
  sessionId,
  snapshot,
  live,
  quiet,
  batchStart,
  reactivationSuspended,
}: WorkViewInput): WorkView => {
  const children = snapshot.records
    .filter(record => record.kind === 'agent' && inBatch(record, batchStart))
    .toSorted(byStart)
    .map(record => childView(record, live.get(record.id)))
  const commands = snapshot.records.filter(record => record.kind === 'process' && isActive(record))
  const previews = commands.toSorted(byStart).flatMap(record =>
    record.previewUrls !== undefined && record.previewUrls.length > 0
      ? [
          {
            id: record.id,
            taskId: record.owner.taskId,
            urls: [...record.previewUrls],
          },
        ]
      : []
  )
  return {
    sessionId,
    children,
    commands: {
      running: commands.length,
      quiet: commands.toSorted(byStart).flatMap(record => {
        const entry = quiet.get(record.id)
        return entry === undefined
          ? []
          : [
              {
                id: record.id,
                taskId: record.owner.taskId,
                since: entry.since,
                ...(entry.status === undefined ? {} : { status: entry.status }),
              },
            ]
      }),
      ...(previews.length === 0 ? {} : { previews }),
    },
    blocks: { agentsBlocked: snapshot.agentsBlocked, reactivationSuspended },
  }
}

export const emptyWorkView = (sessionId: string): WorkView => ({
  sessionId,
  children: [],
  commands: { running: 0, quiet: [] },
  blocks: { agentsBlocked: false, reactivationSuspended: false },
})

export interface ViewClock {
  readonly now: () => number
  readonly schedule: (run: () => void, delayMs: number) => () => void
}

const systemViewClock: ViewClock = {
  now: () => Date.now(),
  schedule: (run, delayMs) => {
    const timer = setTimeout(run, delayMs)
    return () => clearTimeout(timer)
  },
}

export interface WorkViewEmitterOptions {
  readonly sessionId: () => string | undefined
  readonly hasUI: () => boolean
  readonly readSnapshot: () => WorkSnapshot | undefined
  readonly readState: () => WorkViewState | undefined
  readonly reactivationSuspended: () => boolean
  readonly emit: (view: WorkView) => void
  readonly onError: (cause: unknown) => void
  readonly intervalMs?: number
  readonly clock?: ViewClock
}

export interface WorkViewEmitter {
  readonly schedule: () => void
  readonly setBatchStart: (timestamp: number) => void
  readonly close: (sessionId?: string) => void
}

export const makeWorkViewEmitter = (options: WorkViewEmitterOptions): WorkViewEmitter => {
  const clock = options.clock ?? systemViewClock
  const intervalMs = options.intervalMs ?? VIEW_INTERVAL_MS
  let cancelTimer: (() => void) | undefined
  let lastAt = Number.NEGATIVE_INFINITY
  let lastEmittedJson: string | undefined
  let lastQuietVersion: number | undefined
  let failureNotified = false
  let batchStart = clock.now()

  const flush = (): void => {
    cancelTimer = undefined
    const sessionId = options.sessionId()
    if (sessionId === undefined || !options.hasUI()) return
    const state = options.readState()
    if (state === undefined) return
    let snapshot: WorkSnapshot | undefined
    try {
      snapshot = options.readSnapshot()
      failureNotified = false
    } catch (cause) {
      lastAt = clock.now()
      if (!failureNotified) {
        failureNotified = true
        options.onError(cause)
      }
      return
    }
    if (snapshot === undefined) return
    lastAt = clock.now()
    const nextView = workView({
      sessionId,
      snapshot,
      live: state.live,
      quiet: state.quiet,
      batchStart,
      reactivationSuspended: options.reactivationSuspended(),
    })
    const serialized = JSON.stringify(nextView)
    if (serialized !== lastEmittedJson || state.quietVersion !== lastQuietVersion) {
      lastEmittedJson = serialized
      lastQuietVersion = state.quietVersion
      options.emit(nextView)
    }
  }

  return {
    schedule: () => {
      if (options.sessionId() === undefined || !options.hasUI()) return
      if (cancelTimer !== undefined) return
      cancelTimer = clock.schedule(flush, Math.max(0, lastAt + intervalMs - clock.now()))
    },
    setBatchStart: timestamp => {
      batchStart = timestamp
    },
    close: sessionId => {
      cancelTimer?.()
      cancelTimer = undefined
      lastEmittedJson = undefined
      lastQuietVersion = undefined
      failureNotified = false
      if (sessionId !== undefined && options.hasUI()) options.emit(emptyWorkView(sessionId))
    },
  }
}
