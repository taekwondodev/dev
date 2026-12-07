import * as Schema from 'effect/Schema'
import { attemptError, settledTurns } from './work-actions.ts'
import {
  AttemptId,
  ChildActivitySchema,
  ContextUsageSchema,
  WorkAccessSchema,
  WorkStatusSchema,
  type AttemptView,
  type ChildLive,
  type WorkSnapshot,
  type WorkViewState,
} from './work-domain.ts'

export const WORK_VIEW_EVENT = 'dev/work-view'
export const VIEW_INTERVAL_MS = 100

export const WorkChildViewSchema = Schema.Struct({
  id: AttemptId,
  taskId: Schema.String,
  parent: Schema.optionalKey(AttemptId),
  status: WorkStatusSchema,
  skill: Schema.optionalKey(Schema.String),
  coordinator: Schema.Boolean,
  access: Schema.optionalKey(WorkAccessSchema),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  context: Schema.optionalKey(ContextUsageSchema),
  startedAt: Schema.Finite,
  completedAt: Schema.optionalKey(Schema.Finite),
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  activity: Schema.optionalKey(ChildActivitySchema),
  error: Schema.optionalKey(Schema.String),
  orb: Schema.optionalKey(
    Schema.Struct({
      id: Schema.optionalKey(Schema.NonEmptyString),
      status: Schema.NonEmptyString,
      report: Schema.optionalKey(Schema.NonEmptyString),
    })
  ),
})
export type WorkChildView = typeof WorkChildViewSchema.Type

export const QuietCommandViewSchema = Schema.Struct({
  id: AttemptId,
  taskId: Schema.String,
  since: Schema.Finite,
})
export type QuietCommandView = typeof QuietCommandViewSchema.Type

export const WorkViewSchema = Schema.Struct({
  sessionId: Schema.String,
  children: Schema.Array(WorkChildViewSchema),
  commands: Schema.Struct({
    running: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    quiet: Schema.Array(QuietCommandViewSchema),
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
  readonly quiet: ReadonlyMap<AttemptId, number>
  readonly batchStart: number
  readonly reactivationSuspended: boolean
}

const isActive = (record: AttemptView): boolean =>
  record.status === 'provisioning' || record.status === 'running' || record.status === 'waiting'

const inBatch = (record: AttemptView, batchStart: number): boolean =>
  isActive(record) || (record.completedAt ?? record.startedAt) >= batchStart

const childView = (
  record: AttemptView,
  live: ChildLive | undefined,
  parent: AttemptId | undefined
): WorkChildView => {
  const skill = record.resources?.invokedSkill?.name
  const error = attemptError(record)
  const activity = record.status === 'running' ? live?.activity : undefined
  return {
    id: record.id,
    taskId: record.owner.taskId,
    ...(parent === undefined ? {} : { parent }),
    status: record.status,
    ...(skill === undefined ? {} : { skill }),
    coordinator: record.coordinator === true,
    ...(record.access === undefined ? {} : { access: record.access }),
    ...(record.model === undefined ? {} : { model: record.model }),
    ...(record.effort === undefined ? {} : { effort: record.effort }),
    ...(record.context === undefined ? {} : { context: record.context }),
    startedAt: record.startedAt,
    ...(record.completedAt === undefined ? {} : { completedAt: record.completedAt }),
    turns: live?.turns ?? settledTurns(record) ?? 0,
    ...(activity === undefined ? {} : { activity }),
    ...(error === undefined ? {} : { error }),
    ...(record.orb === undefined
      ? {}
      : {
          orb: {
            status: record.orb.status,
            ...(record.orb.id === undefined ? {} : { id: record.orb.id }),
            ...(record.orb.report === undefined ? {} : { report: record.orb.report }),
          },
        }),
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
  const agents = snapshot.records.filter(record => record.kind === 'agent')
  const byId = new Map(agents.map(record => [record.id, record]))
  const visible = new Set(
    agents.filter(record => inBatch(record, batchStart)).map(record => record.id)
  )
  for (const id of visible) {
    const parent = byId.get(id)?.owner.parent
    if (parent !== undefined && byId.has(parent)) visible.add(parent)
  }
  const children = agents
    .filter(record => visible.has(record.id))
    .toSorted(byStart)
    .map(record => {
      const { parent } = record.owner
      return childView(
        record,
        live.get(record.id),
        parent !== undefined && visible.has(parent) ? parent : undefined
      )
    })
  const commands = snapshot.records.filter(record => record.kind === 'process' && isActive(record))
  return {
    sessionId,
    children,
    commands: {
      running: commands.length,
      quiet: commands.toSorted(byStart).flatMap(record => {
        const since = quiet.get(record.id)
        return since === undefined ? [] : [{ id: record.id, taskId: record.owner.taskId, since }]
      }),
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

export type SnapshotFetchResult =
  | { readonly ok: true; readonly snapshot: WorkSnapshot }
  | { readonly ok: false; readonly skipped: true }
  | { readonly ok: false; readonly skipped: false; readonly cause: unknown }

export interface WorkViewPublisherOptions {
  readonly sessionId: () => string | undefined
  readonly hasUI: () => boolean
  readonly readState: () => WorkViewState | undefined
  readonly reactivationSuspended: () => boolean
  readonly fetchSnapshot: (onDone: (result: SnapshotFetchResult) => void) => void
  readonly emit: (view: WorkView) => void
  readonly onError: (cause: unknown) => void
  readonly intervalMs?: number
  readonly clock?: ViewClock
}

export interface WorkViewPublisher {
  readonly schedule: (refresh: boolean) => void
  readonly setBatchStart: (timestamp: number) => void
  readonly close: (sessionId?: string) => void
}

interface PublishedViewKey {
  readonly sessionId: string
  readonly snapshotVersion: number
  readonly liveVersion: number
  readonly quietVersion: number
  readonly batchStart: number
  readonly reactivationSuspended: boolean
}

const sameViewKey = (left: PublishedViewKey | undefined, right: PublishedViewKey): boolean =>
  left !== undefined &&
  left.sessionId === right.sessionId &&
  left.snapshotVersion === right.snapshotVersion &&
  left.liveVersion === right.liveVersion &&
  left.quietVersion === right.quietVersion &&
  left.batchStart === right.batchStart &&
  left.reactivationSuspended === right.reactivationSuspended

export const makeWorkViewPublisher = (options: WorkViewPublisherOptions): WorkViewPublisher => {
  const clock = options.clock ?? systemViewClock
  const intervalMs = options.intervalMs ?? VIEW_INTERVAL_MS
  let snapshot: WorkSnapshot | undefined
  let snapshotVersion = 0
  let stale = true
  let cancelTimer: (() => void) | undefined
  let publishing = false
  let again = false
  let lastAt = Number.NEGATIVE_INFINITY
  let lastKey: PublishedViewKey | undefined
  let lastEmittedJson: string | undefined
  let failureNotified = false
  let batchStart = clock.now()
  let generation = 0

  const emitIfChanged = (
    sessionId: string,
    currentSnapshot: WorkSnapshot,
    state: WorkViewState
  ): void => {
    const reactivationSuspended = options.reactivationSuspended()
    const key: PublishedViewKey = {
      sessionId,
      snapshotVersion,
      liveVersion: state.liveVersion,
      quietVersion: state.quietVersion,
      batchStart,
      reactivationSuspended,
    }
    if (sameViewKey(lastKey, key)) return
    lastKey = key
    lastAt = clock.now()
    const nextView = workView({
      sessionId,
      snapshot: currentSnapshot,
      live: state.live,
      quiet: state.quiet,
      batchStart,
      reactivationSuspended,
    })
    const serialized = JSON.stringify(nextView)
    if (serialized !== lastEmittedJson) {
      lastEmittedJson = serialized
      options.emit(nextView)
    }
  }

  const schedule = (refresh: boolean): void => {
    if (options.sessionId() === undefined || !options.hasUI()) return
    if (refresh) stale = true
    if (publishing) {
      again = true
      return
    }
    if (cancelTimer !== undefined) return
    cancelTimer = clock.schedule(publish, Math.max(0, lastAt + intervalMs - clock.now()))
  }

  const publish = (): void => {
    cancelTimer = undefined
    const sessionId = options.sessionId()
    if (sessionId === undefined || !options.hasUI()) return
    const state = options.readState()
    const refresh = stale || snapshot === undefined || state === undefined
    if (!refresh && snapshot !== undefined && state !== undefined) {
      failureNotified = false
      emitIfChanged(sessionId, snapshot, state)
      return
    }
    stale = false
    publishing = true
    const runGeneration = generation
    options.fetchSnapshot(result => {
      if (generation !== runGeneration) return
      try {
        if (result.ok) {
          ;({ snapshot } = result)
          snapshotVersion += 1
          lastAt = clock.now()
          failureNotified = false
          const freshState = options.readState()
          if (freshState !== undefined) {
            if (!stale) again = false
            emitIfChanged(sessionId, snapshot, freshState)
          }
        } else {
          if (refresh) stale = true
          if (!result.skipped) {
            lastAt = clock.now()
            if (!failureNotified) options.onError(result.cause)
            failureNotified = true
          }
        }
      } finally {
        publishing = false
        if (again) {
          again = false
          schedule(false)
        }
      }
    })
  }

  return {
    schedule,
    setBatchStart: timestamp => {
      batchStart = timestamp
    },
    close: sessionId => {
      generation += 1
      cancelTimer?.()
      cancelTimer = undefined
      snapshot = undefined
      stale = true
      publishing = false
      again = false
      lastKey = undefined
      lastEmittedJson = undefined
      failureNotified = false
      if (sessionId !== undefined && options.hasUI()) options.emit(emptyWorkView(sessionId))
    },
  }
}
