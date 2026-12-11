import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import type * as Scope from 'effect/Scope'
import { type ReleaseStrip, releaseStrip, stripFits, sweepStrip } from './quit-animation.ts'
import { type QuitGraphics, type Scene, type SceneShape, SCAN_SHAPE } from './quit-scene.ts'
import type {
  RetainedReason,
  SweepReceipt,
  SweepRow,
  WorkspaceId,
  WorkspaceReleaseResult,
  WorkspaceView,
} from '../workspace/domain.ts'

export interface TerminalStyle {
  readonly live: boolean
  readonly color: boolean
}

export const terminalStyle = (
  stream: { readonly isTTY?: boolean },
  env: NodeJS.ProcessEnv
): TerminalStyle => {
  const live = stream.isTTY === true
  return {
    live,
    color: live && (env.NO_COLOR ?? '') === '',
  }
}

type Tone = 'ok' | 'fail' | 'warn' | 'dim' | 'bold'
const TONE: Record<Tone, string> = { ok: '32', fail: '31', warn: '33', dim: '2', bold: '1' }
export const paint = (style: TerminalStyle, tone: Tone, text: string): string =>
  style.color ? `\x1b[${TONE[tone]}m${text}\x1b[0m` : text

const PROGRESS_ACTIVE = '\x1b]9;4;3\x07'
const PROGRESS_FAILED = '\x1b]9;4;2;100\x07'
const PROGRESS_SUCCEEDED = '\x1b]9;4;1;100\x07'
const PROGRESS_CLEARED = '\x1b]9;4;0\x07'
export const progressDone = (style: TerminalStyle, failed: boolean): string => {
  if (!style.live) return ''
  return failed ? PROGRESS_FAILED : PROGRESS_SUCCEEDED
}
export const progressCleared = (style: TerminalStyle): string =>
  style.live ? PROGRESS_CLEARED : ''

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const FRAME_MS = 80
const PROGRESS_KEEPALIVE_FRAMES = 12
const CLEAR_LINE = '\r\x1b[2K'

export const seconds = (elapsedMs: number): string => `${(elapsedMs / 1000).toFixed(1)}s`

const spin = Effect.fnUntraced(function* (
  style: TerminalStyle,
  out: NodeJS.WritableStream,
  label: (now: number) => string
): Effect.fn.Return<never> {
  for (let frame = 0; ; frame += 1) {
    const now = yield* Clock.currentTimeMillis
    const progress = frame % PROGRESS_KEEPALIVE_FRAMES === 0 ? PROGRESS_ACTIVE : ''
    yield* Effect.sync(() => {
      out.write(
        `${progress}${CLEAR_LINE}${paint(style, 'warn', SPINNER[frame % SPINNER.length] ?? '')} ${label(now)}`
      )
    })
    yield* Effect.sleep(FRAME_MS)
  }
})

export interface Spinner {
  readonly stop: Effect.Effect<void>
}

export const spinner = Effect.fnUntraced(function* (
  style: TerminalStyle,
  out: NodeJS.WritableStream,
  label: (now: number) => string,
  delayMs?: number
): Effect.fn.Return<Spinner, never, Scope.Scope> {
  let shown = false
  let cleared = false
  const clear = Effect.sync(() => {
    if (!shown || cleared) return
    cleared = true
    out.write(CLEAR_LINE)
  })
  yield* Effect.addFinalizer(() => clear)
  const fiber = yield* Effect.forkScoped(
    Effect.sleep(delayMs ?? 0).pipe(
      Effect.andThen(
        Effect.sync(() => {
          shown = true
        })
      ),
      Effect.andThen(spin(style, out, label))
    ),
    { uninterruptible: false }
  )
  return { stop: Fiber.interrupt(fiber).pipe(Effect.andThen(clear)) }
})

export interface SweepIndicator {
  readonly sweepDone: Effect.Effect<void>
  readonly settle: (shape: SceneShape, label: string) => Effect.Effect<void>
}

export const LABEL_COLUMNS = 32
const INDICATOR_DELAY_MS = 150

const idle: SweepIndicator = { sweepDone: Effect.void, settle: () => Effect.void }

export const sweepIndicator = Effect.fnUntraced(function* (
  style: TerminalStyle,
  out: NodeJS.WritableStream,
  graphics?: QuitGraphics
): Effect.fn.Return<SweepIndicator, never, Scope.Scope> {
  if (!style.live) {
    yield* Effect.sync(() => {
      out.write('Cleaning up checkouts...\n')
    })
    return idle
  }
  const started = yield* Clock.currentTimeMillis
  if (stripFits(graphics, SCAN_SHAPE, LABEL_COLUMNS)) {
    const strip = yield* sweepStrip(out, graphics, INDICATOR_DELAY_MS, elapsed =>
      paint(style, 'dim', `Cleaning up checkouts… ${seconds(elapsed)}`)
    )
    return { sweepDone: Effect.void, settle: strip.settle }
  }
  const sweeping = yield* spinner(
    style,
    out,
    now => `Cleaning up checkouts… ${paint(style, 'dim', seconds(now - started))}`,
    INDICATOR_DELAY_MS
  )
  return { sweepDone: sweeping.stop, settle: () => Effect.void }
})

export const releaseIndicator = Effect.fnUntraced(function* (
  style: TerminalStyle,
  out: NodeJS.WritableStream,
  graphics: QuitGraphics | undefined,
  initial: Scene,
  tasks: number
): Effect.fn.Return<ReleaseStrip | undefined, never, Scope.Scope> {
  const shape = { dots: initial.dots, branches: initial.branches.length }
  if (!style.live || !stripFits(graphics, shape, LABEL_COLUMNS)) return undefined
  return yield* releaseStrip(out, graphics, initial, elapsed =>
    paint(style, 'dim', `Releasing ${count(tasks, 'task')}… ${seconds(elapsed)}`)
  )
})

type WorkspaceRow = Extract<SweepRow, { readonly kind: 'workspace' }>

type ReleaseOffer = 'together' | 'alone' | 'never'
const OFFER_RANK: Record<ReleaseOffer, number> = { together: 0, alone: 1, never: 2 }

const RETAINED_OFFER: Record<RetainedReason, ReleaseOffer> = {
  'identity-unverifiable': 'together',
  'transition-unresolved': 'together',
  'release-review': 'together',
  excluded: 'never',
  'use-unknown': 'alone',
  'use-abandoned': 'alone',
  'use-live': 'never',
  'directory-missing': 'together',
  'residue-unreadable': 'together',
  'checkout-modified': 'together',
  skipped: 'never',
  'no-commits': 'together',
  'integration-unknown': 'together',
  'not-integrated': 'together',
}

const isDone = (row: { readonly outcome: string }): boolean =>
  row.outcome === 'removed' || row.outcome === 'released'

const workspaceRows = (receipt: SweepReceipt): readonly WorkspaceRow[] =>
  receipt.rows.filter((row): row is WorkspaceRow => row.kind === 'workspace')

const offerOf = (row: WorkspaceRow): ReleaseOffer => {
  if (row.outcome === 'review-required') return 'together'
  return row.verdict.kind === 'retained' ? RETAINED_OFFER[row.verdict.retained] : 'never'
}

const tasksInUse = (receipt: SweepReceipt): ReadonlySet<WorkspaceId> =>
  new Set(
    workspaceRows(receipt)
      .filter(row => row.verdict.kind === 'retained' && row.verdict.retained === 'use-live')
      .map(row => row.taskId)
  )

const remainingRows = (receipt: SweepReceipt): readonly WorkspaceRow[] => {
  const inUse = tasksInUse(receipt)
  return workspaceRows(receipt).filter(row => !isDone(row) && !inUse.has(row.taskId))
}

const taskOffers = (receipt: SweepReceipt): ReadonlyMap<WorkspaceId, ReleaseOffer> => {
  const offers = new Map<WorkspaceId, ReleaseOffer>()
  const raise = (taskId: WorkspaceId, offer: ReleaseOffer): void => {
    const current = offers.get(taskId) ?? 'together'
    offers.set(taskId, OFFER_RANK[offer] > OFFER_RANK[current] ? offer : current)
  }
  for (const row of remainingRows(receipt)) raise(row.taskId, offerOf(row))
  for (const row of receipt.rows) {
    if ((row.kind === 'task-failure' || row.kind === 'task-deferred') && offers.has(row.taskId))
      raise(row.taskId, 'never')
  }
  return offers
}

const tasksOffered = (receipt: SweepReceipt, offer: ReleaseOffer): readonly WorkspaceId[] =>
  [...taskOffers(receipt)].filter(([, value]) => value === offer).map(([taskId]) => taskId)

export const sweptWorktrees = (receipt: SweepReceipt): number =>
  workspaceRows(receipt).filter(row => row.outcome === 'removed').length

export const tasksToRelease = (receipt: SweepReceipt): readonly WorkspaceId[] =>
  tasksOffered(receipt, 'together')

export const tasksToConfirm = (receipt: SweepReceipt): readonly WorkspaceId[] =>
  tasksOffered(receipt, 'alone')

export const commandStatus = (style: TerminalStyle, command: string, status: string): string =>
  `${paint(style, 'warn', command)}  ${paint(style, 'dim', status)}`

export const count = (value: number, noun: string): string =>
  `${value} ${noun}${value === 1 ? '' : 's'}`

const successes = (
  rows: readonly { readonly kind: string; readonly outcome?: string }[],
  style: TerminalStyle
): string => {
  const workspaces = rows.filter(row => row.kind === 'workspace')
  const removed = workspaces.filter(row => row.outcome === 'removed').length
  const released = workspaces.filter(row => row.outcome === 'released').length
  const artifacts = rows.filter(
    row => row.kind === 'task-artifacts' && row.outcome === 'removed'
  ).length
  return [
    ...(removed === 0 ? [] : [paint(style, 'ok', `✓ ${count(removed, 'worktree')} removed`)]),
    ...(released === 0 ? [] : [paint(style, 'ok', `✓ ${count(released, 'checkout')} released`)]),
    ...(artifacts === 0
      ? []
      : [paint(style, 'ok', `✓ ${count(artifacts, 'task artifact directory')} removed`)]),
  ].join(' · ')
}

export const formatQuitSummary = (
  receipt: SweepReceipt,
  elapsedMs: number,
  style: TerminalStyle
): string => {
  if (receipt.rows.length === 0) return ''
  const summary = successes(receipt.rows, style) || 'No checkouts removed'
  return `${summary}${paint(style, 'dim', ` · ${seconds(elapsedMs)}`)}`
}

const uniqueTaskIds = (rows: readonly WorkspaceRow[]): readonly WorkspaceId[] => [
  ...new Set(rows.map(row => row.taskId)),
]

export const formatQuitReceipt = (
  receipt: SweepReceipt,
  elapsedMs: number,
  style: TerminalStyle,
  excluded: ReadonlySet<WorkspaceId> = new Set()
): string => {
  const offered = new Set(tasksToRelease(receipt).filter(taskId => !excluded.has(taskId)))
  const remaining = remainingRows(receipt)
  const releaseCommand = (taskId: WorkspaceId): string =>
    paint(style, 'warn', `dev workspace release ${taskId}`)
  const unavailable = uniqueTaskIds(remaining.filter(row => !offered.has(row.taskId)))
  const unassessed = receipt.rows.flatMap(row => {
    switch (row.kind) {
      case 'task-failure':
        return [
          commandStatus(
            style,
            `dev workspace check ${row.taskId}`,
            'The checkout assessment failed.'
          ),
        ]
      case 'task-deferred':
        return [
          commandStatus(
            style,
            `dev workspace check ${row.taskId}`,
            'Automatic cleanup ran out of time before assessing this task.'
          ),
        ]
      case 'sweep-failure':
        return [
          commandStatus(
            style,
            'dev workspace list',
            'Automatic cleanup failed before every task could be assessed.'
          ),
        ]
      case 'task-artifacts':
        return row.outcome === 'removed'
          ? []
          : [commandStatus(style, `dev workspace inspect ${row.taskId}`, row.reason)]
      case 'workspace':
        return []
    }
  })
  return [
    formatQuitSummary(receipt, elapsedMs, style),
    ...uniqueTaskIds(remaining.filter(row => offered.has(row.taskId))).map(releaseCommand),
    ...unavailable.map(
      taskId => `${paint(style, 'dim', 'Not offered:')} ${releaseCommand(taskId)}`
    ),
    ...unassessed,
  ]
    .filter(line => line.length > 0)
    .join('\n')
}

export const taskReleaseExclusion = (
  receipt: SweepReceipt,
  views: readonly WorkspaceView[]
): string | undefined => {
  const assessed = new Set(workspaceRows(receipt).map(row => row.workspaceId))
  if (views.some(view => !assessed.has(view.workspaceId)))
    return 'The task has checkouts that this cleanup did not assess.'
  if (views.length === 0) return 'The task no longer keeps any checkout.'
  return undefined
}

export const quitReleaseExclusion = (
  receipt: SweepReceipt,
  views: readonly WorkspaceView[]
): string | undefined => {
  if (views.some(view => view.uses.some(use => use.stage !== 'quiescent')))
    return 'The task has an active or unresolved checkout use.'
  return taskReleaseExclusion(receipt, views)
}

export interface TaskReleasePlan {
  readonly taskId: WorkspaceId
  readonly views: readonly WorkspaceView[]
  readonly artifacts?: string
}

const releaseQuestion = (
  title: (scope: string) => string,
  views: readonly WorkspaceView[],
  artifacts: number,
  style: TerminalStyle
): string => {
  const managed = views.filter(view => view.origin === 'managed').length
  const existing = views.length - managed
  const scope = [
    ...(managed === 0 ? [] : [count(managed, 'managed worktree')]),
    ...(existing === 0 ? [] : [count(existing, 'pre-existing checkout')]),
    ...(artifacts === 0 ? [] : [count(artifacts, 'task artifact directory')]),
  ].join(', ')
  return paint(style, 'bold', title(scope))
}

const artifactsOf = (plans: readonly TaskReleasePlan[]): number =>
  plans.filter(plan => plan.artifacts !== undefined).length

export const formatQuitReleasePlan = (
  plans: readonly TaskReleasePlan[],
  style: TerminalStyle
): string =>
  releaseQuestion(
    scope => `Release ${count(plans.length, 'task')} (${scope})?`,
    plans.flatMap(plan => plan.views),
    artifactsOf(plans),
    style
  )

export const formatQuitTaskReleasePlan = (plan: TaskReleasePlan, style: TerminalStyle): string =>
  releaseQuestion(
    scope => `Release task ${plan.taskId} (${scope})?`,
    plan.views,
    artifactsOf([plan]),
    style
  )

export const formatQuitReleasePrompt = (style: TerminalStyle): string =>
  paint(style, 'warn', '[y = release, Enter = keep] ')

export const formatQuitRetryPrompt = (style: TerminalStyle): string =>
  `${paint(style, 'bold', 'Retry the return?')} ${paint(style, 'warn', '[y = retry, Enter = keep the orb] ')}`

export const formatQuitSweepFailure = (style: TerminalStyle): string =>
  commandStatus(
    style,
    'dev workspace list',
    'Automatic cleanup did not report back; its result is unknown.'
  )

export const formatQuitReleaseFailure = (
  taskId: WorkspaceId,
  outcome: 'failed' | 'unreported',
  style: TerminalStyle
): string =>
  commandStatus(
    style,
    `dev workspace release ${taskId}`,
    outcome === 'failed'
      ? 'The release failed; its recorded result needs review.'
      : 'The release did not report back; its result is unknown.'
  )

export const formatQuitReleaseSummary = (
  results: readonly WorkspaceReleaseResult[],
  style: TerminalStyle
): string => successes(results, style)

export const formatQuitReleaseFailures = (
  taskId: WorkspaceId,
  results: readonly WorkspaceReleaseResult[],
  style: TerminalStyle
): readonly string[] =>
  results
    .filter(result => result.outcome === 'failed' || result.outcome === 'review-required')
    .map(() => formatQuitReleaseFailure(taskId, 'failed', style))

export const formatQuitReleaseResults = (
  taskId: WorkspaceId,
  results: readonly WorkspaceReleaseResult[],
  style: TerminalStyle
): string =>
  [formatQuitReleaseSummary(results, style), ...formatQuitReleaseFailures(taskId, results, style)]
    .filter(text => text.length > 0)
    .join('\n')

export const formatExitLine = (style: TerminalStyle, code: number, text: string): string =>
  code === 0 ? '' : paint(style, 'fail', `Exit ${code}: ${text}.`)
