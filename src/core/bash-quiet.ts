import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { redactSecrets } from './error-text.ts'
import type {
  ObservedProcess,
  ProcessFamilyInspection,
  ProcessObservation,
} from './process-family.ts'
import type {
  BashQuietCommand,
  BashQuietObservation,
  BashQuietOutcome,
  QuietActivity,
  QuietClassification,
} from './quiet.ts'

const DEFAULT_QUIET_AFTER_MS = 2 * 60 * 1000
const DEFAULT_ARM_AFTER_MS = 10_000
export const BASH_QUIET_EVENT = 'dev/bash-quiet-view'
export const BASH_QUIET_ENTRY = 'dev/bash-quiet'

export interface BashQuietHandle {
  readonly id: string
  readonly command: string
  readonly cwd: string
  readonly pid: () => number | undefined
  readonly root?: () => ObservedProcess | undefined
  readonly known?: () => readonly ProcessObservation[]
  readonly rootExited?: () => boolean
  readonly sandboxed?: boolean
  readonly inspect?: () => Promise<ProcessFamilyInspection | undefined>
}

export interface BashQuietExecution {
  readonly onData: () => void
  readonly finish: (outcome: Exclude<BashQuietOutcome, 'resumed'>) => void
}

export interface BashQuietObserver {
  readonly track: (handle: BashQuietHandle) => BashQuietExecution
}

export interface BashQuietMonitorOptions {
  readonly quietAfterMs?: number
  readonly armAfterMs?: number
  readonly now?: () => number
  readonly onChange?: (commands: readonly BashQuietCommand[]) => void
  readonly onObservation?: (observation: BashQuietObservation) => void
  readonly onArm?: (id: string) => void
}

export interface BashQuietMonitor {
  readonly observer: BashQuietObserver
  readonly quietCommands: () => readonly BashQuietCommand[]
  readonly reset: () => void
  readonly close: () => void
}

let quietModulePromise: Promise<typeof import('./quiet.ts')> | undefined
let processFamilyModulePromise: Promise<typeof import('./process-family.ts')> | undefined

const loadQuietModule = () => (quietModulePromise ??= import('./quiet.ts'))
const loadProcessFamilyModule = () => (processFamilyModulePromise ??= import('./process-family.ts'))

const firstRedactedLine = (command: string): string => {
  const line =
    command
      .split('\n')
      .find(part => part.trim() !== '')
      ?.trim() ?? ''
  return redactSecrets(line)
}

export const makeBashQuietMonitor = (options: BashQuietMonitorOptions = {}): BashQuietMonitor => {
  const quietAfterMs = options.quietAfterMs ?? DEFAULT_QUIET_AFTER_MS
  const armDelay = Math.min(options.armAfterMs ?? DEFAULT_ARM_AFTER_MS, quietAfterMs)
  const now = options.now ?? Date.now
  const quietById = new Map<string, BashQuietCommand>()
  const cleanups = new Set<() => void>()
  let closed = false

  const snapshot = (): readonly BashQuietCommand[] =>
    [...quietById.values()].toSorted((left, right) => left.since - right.since)

  const emitChange = (): void => {
    options.onChange?.(snapshot())
  }

  const track = (handle: BashQuietHandle): BashQuietExecution => {
    if (closed) {
      return {
        onData: () => undefined,
        finish: () => undefined,
      }
    }
    const startedAt = now()
    let lastDataAt = startedAt
    let dataSeq = 0
    let active = true
    let armed = false
    let armTimer: NodeJS.Timeout | undefined
    let fiber: Fiber.Fiber<void, never> | undefined
    let quietSince: number | undefined
    let lastActivity: QuietActivity | undefined
    let lastClassification: QuietClassification = 'unknown'
    let lastLabel: string | undefined

    const emitObservation = (outcome: BashQuietOutcome): void => {
      if (quietSince === undefined) return
      const at = now()
      options.onObservation?.({
        source: 'bash',
        classification: lastClassification,
        hasNetworkSockets: (lastActivity?.networkSockets ?? 0) > 0,
        quietSeconds: Math.max(0, Math.round((at - quietSince) / 1000)),
        runningSeconds: Math.max(0, Math.round((at - startedAt) / 1000)),
        outcome,
        ...(lastActivity === undefined ? {} : { activity: lastActivity }),
      })
    }

    const startWatching = (): void => {
      options.onArm?.(handle.id)
      const effect = Effect.gen(function* () {
        const [quietMod, familyMod] = yield* Effect.all(
          [Effect.promise(loadQuietModule), Effect.promise(loadProcessFamilyModule)],
          { concurrency: 'unbounded' }
        )
        if (!active) return
        const targets =
          handle.sandboxed === true
            ? []
            : quietMod.extractRedirectTargets(handle.command, handle.cwd)
        const candidates = yield* Effect.forEach(
          targets,
          path => quietMod.statRegularFile(path).pipe(Effect.map(initial => ({ path, initial }))),
          { concurrency: 4 }
        )
        if (!active) return
        const activityTracker = quietMod.makeActivityTracker()
        const fileTracker = quietMod.makeOutputFileTracker({
          excludedKeys: new Set(),
          candidates,
        })
        let known: readonly ProcessObservation[] = handle.known?.() ?? []
        let lastSeenSeq = dataSeq

        const sampleFamily = () => {
          if (handle.sandboxed === true) {
            if (handle.inspect === undefined) return Effect.undefined
            return Effect.tryPromise({
              try: handle.inspect,
              catch: () => undefined,
            }).pipe(Effect.orElseSucceed(() => undefined))
          }
          return familyMod
            .inspectFamily(
              {
                pid: handle.pid(),
                root: handle.root?.(),
                known: known.length > 0 ? known : (handle.known?.() ?? []),
              },
              { rootExited: handle.rootExited?.() ?? false }
            )
            .pipe(
              Effect.tap(inspection =>
                Effect.sync(() => {
                  if (inspection.processes.length > 0)
                    known = inspection.processes.map(({ pid, parent, group, birth }) => ({
                      pid,
                      parent,
                      group,
                      birth,
                    }))
                })
              ),
              Effect.orElseSucceed(() => undefined)
            )
        }

        let lastMinute: number | undefined
        const updateQuietEntry = (since: number): void => {
          lastActivity = activityTracker.snapshot()
          lastClassification = quietMod.classifyQuietActivity(lastActivity)
          const label = quietMod.compactQuietStatus(lastActivity)
          const minute = quietMod.quietMinuteBucket(since, now())
          const existing = quietById.get(handle.id)
          if (
            existing !== undefined &&
            existing.since === since &&
            existing.classification === lastClassification &&
            label === lastLabel &&
            minute === lastMinute
          ) {
            return
          }
          lastLabel = label
          lastMinute = minute
          quietById.set(handle.id, {
            id: handle.id,
            command: firstRedactedLine(handle.command),
            since,
            classification: lastClassification,
            ...(lastActivity === undefined ? {} : { activity: lastActivity }),
          })
          emitChange()
        }

        yield* quietMod.watchQuiet({
          initialSince: lastDataAt,
          quietAfterMs,
          active: () => active,
          activity: activityTracker,
          poll: (baseline, pollNow) =>
            Effect.gen(function* () {
              const stdChanged = !baseline && dataSeq !== lastSeenSeq
              lastSeenSeq = dataSeq
              if (stdChanged) return { outputChanged: true }
              const family = yield* sampleFamily()
              const liveFiles = family?.outputFiles ?? []
              const livePaths =
                liveFiles.length > 0 ? new Set(liveFiles.map(file => file.path)) : undefined
              const { candidates: candidatePaths, tracked: trackedPaths } =
                fileTracker.pathsToStat()
              const filteredCandidates =
                livePaths === undefined
                  ? candidatePaths
                  : candidatePaths.filter(path => !livePaths.has(path))
              const filteredTracked =
                livePaths === undefined
                  ? trackedPaths
                  : trackedPaths.filter(path => !livePaths.has(path))
              const [stattedCandidates, stattedTracked] =
                handle.sandboxed === true
                  ? [[], []]
                  : yield* Effect.all(
                      [
                        filteredCandidates.length === 0
                          ? Effect.succeed([])
                          : Effect.forEach(
                              filteredCandidates,
                              path =>
                                quietMod
                                  .statRegularFile(path)
                                  .pipe(Effect.map(stamp => ({ path, stamp }))),
                              { concurrency: 4 }
                            ),
                        filteredTracked.length === 0
                          ? Effect.succeed([])
                          : Effect.forEach(
                              filteredTracked,
                              path =>
                                quietMod
                                  .statRegularFile(path)
                                  .pipe(Effect.map(stamp => ({ path, stamp }))),
                              { concurrency: 4 }
                            ),
                      ],
                      { concurrency: 'unbounded' }
                    )
              const filesChanged = fileTracker.update({
                liveFiles,
                stattedCandidates,
                stattedTracked,
                now: pollNow,
                baseline,
              })
              return {
                outputChanged: filesChanged,
                ...(family === undefined ? {} : { family }),
              }
            }),
          onQuiet: since => {
            if (!active) return
            quietSince = since
            updateQuietEntry(since)
          },
          onActivity: () => {
            if (!active || quietSince === undefined) return
            updateQuietEntry(quietSince)
          },
          onResumed: () => {
            if (!active || quietSince === undefined) return
            emitObservation('resumed')
            quietSince = undefined
            lastLabel = undefined
            lastMinute = undefined
            if (quietById.delete(handle.id)) emitChange()
          },
        })
      }).pipe(Effect.ignoreCause)
      fiber = Effect.runFork(effect)
    }

    const scheduleArm = (delayMs: number): void => {
      if (!active || armed) return
      armTimer = setTimeout(
        () => {
          armTimer = undefined
          if (!active || armed) return
          const silentFor = now() - lastDataAt
          if (silentFor < armDelay) {
            scheduleArm(armDelay - silentFor)
            return
          }
          armed = true
          startWatching()
        },
        Math.max(1, delayMs)
      )
      armTimer.unref()
    }

    const stop = (outcome?: Exclude<BashQuietOutcome, 'resumed'>): void => {
      if (!active) return
      active = false
      cleanups.delete(cleanup)
      if (armTimer !== undefined) {
        clearTimeout(armTimer)
        armTimer = undefined
      }
      if (fiber !== undefined) {
        const running = fiber
        fiber = undefined
        Effect.runFork(Fiber.interrupt(running))
      }
      if (quietSince !== undefined) {
        if (outcome !== undefined) emitObservation(outcome)
        quietSince = undefined
        lastLabel = undefined
        if (quietById.delete(handle.id)) emitChange()
      }
    }

    const cleanup = (): void => stop()
    cleanups.add(cleanup)
    scheduleArm(armDelay)

    return {
      onData: () => {
        if (!active) return
        dataSeq += 1
        lastDataAt = now()
      },
      finish: outcome => stop(outcome),
    }
  }

  const reset = (): void => {
    for (const cleanup of cleanups) cleanup()
    if (quietById.size > 0) {
      quietById.clear()
      emitChange()
    }
  }

  return {
    observer: { track },
    quietCommands: snapshot,
    reset,
    close: () => {
      closed = true
      reset()
    },
  }
}
