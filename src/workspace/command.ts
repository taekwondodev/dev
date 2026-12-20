import {
  checkoutUseStage,
  describedHead,
  headSubject,
  headText,
  pendingOperationText,
  releaseOnceStopped,
  SWEEP_MOMENT_TEXT,
  terminalNextText,
  verdictLabel,
  type WorkspaceReport,
} from './labels.ts'
import { existsSync } from 'node:fs'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { ago, displayPath } from '../core/display-text.ts'
import { authorityPaths, taskArtifactsPath } from './authority-root.ts'
import {
  isResumable,
  WorkspaceId,
  type CompletionVerdict,
  type PausedTask,
  type SweepReceipt,
  type SweepRow,
  type TaskArtifactsResult,
  type WorkspaceAssessment,
  type WorkspaceConversation,
  type WorkspaceError,
  type WorkspaceLifecycle,
  type WorkspaceReleaseResult,
  type WorkspaceSelection,
  type WorkspaceView,
} from './domain.ts'

export {
  describedHead,
  headSubject,
  headText,
  pendingOperationText,
  SWEEP_MOMENT_TEXT,
  verdictLabel,
  type WorkspaceReport,
} from './labels.ts'

export type WorkspaceCommand =
  | { readonly kind: 'list' }
  | { readonly kind: 'inspect'; readonly taskId: string }
  | { readonly kind: 'check'; readonly taskId: string }
  | { readonly kind: 'release'; readonly taskId: string }
  | { readonly kind: 'release-pre-existing' }

type ReleaseCommand = Extract<
  WorkspaceCommand,
  { readonly kind: 'release' | 'release-pre-existing' }
>
type ReadOnlyWorkspaceCommand = Exclude<WorkspaceCommand, ReleaseCommand>

export const isReleaseCommand = (command: WorkspaceCommand): command is ReleaseCommand =>
  command.kind === 'release' || command.kind === 'release-pre-existing'

export const releaseRedirect = (command: ReleaseCommand): string =>
  command.kind === 'release'
    ? `Release runs only from a terminal. ${releaseOnceStopped(command.taskId)} Dev also checks the task's checkouts for cleanup at quit.`
    : `Release runs only from a terminal. ${releaseOnceStopped(undefined)}`

export interface WorkspaceCommandResult {
  readonly exitCode: 0 | 1 | 2
  readonly text: string
  readonly report?: WorkspaceReport
}

interface WorkspaceListScope<R = never> {
  readonly repositoryRoot: Effect.Effect<string | undefined, never, R>
  readonly current?: {
    readonly workspaceId: WorkspaceId
    readonly taskId?: WorkspaceId
    readonly effectiveCwd: string
    readonly conversation?: WorkspaceConversation
  }
}

export const existingTaskArtifacts = (
  authorityRoot: string,
  taskId: WorkspaceId | undefined
): string | undefined => {
  if (taskId === undefined) return undefined
  const path = taskArtifactsPath(authorityPaths(authorityRoot), taskId)
  return existsSync(path) ? path : undefined
}

export interface ResumeCandidate {
  readonly selection: WorkspaceSelection
  readonly view: WorkspaceView
}

export class WorkspaceCommandError extends Schema.TaggedError<
  WorkspaceCommandError,
  { readonly brand: unique symbol }
>()('WorkspaceCommandError', { message: Schema.String, exitCode: Schema.Literals([1, 2]) }) {}

const usage = (message: string): WorkspaceCommandError =>
  new WorkspaceCommandError({ message, exitCode: 2 })

const decodeId = Schema.decodeUnknownOption(WorkspaceId)
const HEX_PREFIX = /^[0-9a-fA-F][0-9a-fA-F-]*$/

export const isIdPrefix = (value: string): boolean =>
  value.length <= 36 && HEX_PREFIX.test(value) && value.replace(/-/g, '').length >= 6

export const exactId = Effect.fnUntraced(function* (
  value: string | undefined,
  name: string
): Effect.fn.Return<WorkspaceId, WorkspaceCommandError> {
  const decoded = decodeId(value)
  if (Option.isNone(decoded))
    return yield* usage(
      `${name} must be an exact ID as listed by dev workspace list, got ${JSON.stringify(value ?? '')}`
    )
  return decoded.value
})

export const idRef = Effect.fnUntraced(function* (
  value: string | undefined,
  name: string
): Effect.fn.Return<string, WorkspaceCommandError> {
  const decoded = decodeId(value)
  if (Option.isSome(decoded)) return decoded.value
  if (typeof value === 'string' && isIdPrefix(value)) return value.toLowerCase()
  return yield* usage(
    `${name} must be an ID or at least 6 hex characters from dev workspace list, got ${JSON.stringify(value ?? '')}`
  )
})

export const resolveTaskId = Effect.fnUntraced(function* (
  lifecycle: WorkspaceLifecycle,
  ref: string
): Effect.fn.Return<WorkspaceId, WorkspaceError | WorkspaceCommandError> {
  const prefix = ref.trim().toLowerCase()
  const decoded = decodeId(prefix)
  if (Option.isSome(decoded)) return decoded.value
  const views = yield* lifecycle.inspect({})
  const matches = [
    ...new Set(
      views
        .map(view => view.taskId)
        .filter(
          (taskId): taskId is WorkspaceId => taskId !== undefined && taskId.startsWith(prefix)
        )
    ),
  ].toSorted()
  if (matches.length === 1 && matches[0] !== undefined) return matches[0]
  if (matches.length === 0)
    return yield* new WorkspaceCommandError({
      message: `No checkout records match task prefix ${ref}.`,
      exitCode: 1,
    })
  return yield* new WorkspaceCommandError({
    message: `Task prefix ${ref} is ambiguous (${matches.join(', ')}); pass more characters.`,
    exitCode: 2,
  })
})

const noTaskRecords = (taskId: string): string =>
  `No checkout records exist for exact task ${taskId}.`

export const parseWorkspaceCommand = Effect.fnUntraced(function* (
  tokens: readonly string[]
): Effect.fn.Return<WorkspaceCommand, WorkspaceCommandError> {
  if (tokens.length === 0) return { kind: 'list' }
  const [verb, ...args] = tokens
  if (verb === 'list') {
    if (args.length !== 0) return yield* usage('Usage: workspace [list]')
    return { kind: 'list' }
  }
  if (verb === 'inspect') {
    if (args.length !== 1) return yield* usage('Usage: workspace inspect <task-id>')
    return { kind: 'inspect', taskId: yield* idRef(args[0], 'Task') }
  }
  if (verb === 'check') {
    if (args.length !== 1) return yield* usage('Usage: workspace check <task-id>')
    return { kind: 'check', taskId: yield* idRef(args[0], 'Task') }
  }
  if (verb === 'release') {
    if (args.length !== 1)
      return yield* usage(
        'Usage: workspace release <task-id> | workspace release pre-existing (interactive confirmation; no unattended mode exists)'
      )
    if (args[0] === 'pre-existing') return { kind: 'release-pre-existing' }
    return { kind: 'release', taskId: yield* idRef(args[0], 'Task') }
  }
  return yield* usage(
    `Unknown workspace command ${JSON.stringify(verb)}. Use list, inspect <task-id>, check <task-id>, release <task-id> or release pre-existing.`
  )
})

const sortedViews = (views: readonly WorkspaceView[]): WorkspaceView[] =>
  views.toSorted(
    (left, right) =>
      left.repositoryId.localeCompare(right.repositoryId) ||
      left.workspaceId.localeCompare(right.workspaceId)
  )

const usesText = (view: WorkspaceView): string[] => {
  if (view.uses.length === 0) return ['  uses: none recorded']
  return view.uses.map(({ execution, id, access, stage, logsAvailable }) => {
    const attempt = execution === undefined ? '' : `; run ${execution.attemptId}`
    let logs = '; log availability not recorded'
    if (logsAvailable === true) {
      logs = `; logs available${execution?.logs === undefined ? '' : ` at ${execution.logs}`}`
    } else if (logsAvailable === false) {
      logs = '; logs unavailable (expired or removed)'
    } else if (execution?.logs !== undefined) {
      logs = `; log availability unknown (reference ${execution.logs})`
    }
    return `  use ${id}: ${access}, ${checkoutUseStage(stage)}${attempt}${logs}`
  })
}

const viewText = (view: WorkspaceView, currentWorkspaceId?: string): string[] => [
  `task ${view.taskId ?? '(unassigned)'} — checkout ${view.workspaceId}${view.workspaceId === currentWorkspaceId ? ' [current]' : ''}`,
  `  repository: ${view.repositoryId}`,
  `  path: ${view.path}`,
  ...(view.head === undefined ? [] : [`  head: ${describedHead(view.head)}`]),
  `  origin: ${view.origin}`,
  `  kept for task: ${view.reservationId === undefined ? 'no' : 'yes'}`,
  `  result: ${view.outcome}`,
  `  reason: ${view.reason}`,
  `  next: ${terminalNextText(view.nextAction)}`,
  ...usesText(view),
  ...(view.pending.length === 0
    ? ['  pending operations: none recorded']
    : [
        '  pending operations:',
        ...view.pending.map(item => `    ${item.id}: ${pendingOperationText(item)}`),
      ]),
]

const formatWorkspaceViews = (views: readonly WorkspaceView[]): string => {
  const rows = sortedViews(views)
  if (rows.length === 0) return 'No checkout records were found for this selection.'
  return rows.flatMap(view => viewText(view)).join('\n')
}

const formatWorkspaceList = (
  views: readonly WorkspaceView[],
  repositoryRoot: string,
  current: WorkspaceListScope['current'],
  artifacts: string | undefined
): string => {
  const rows = sortedViews(views)
  const header = [
    `Checkout list for repository ${repositoryRoot}:`,
    ...(current === undefined
      ? []
      : [`Current checkout: ${current.workspaceId}`, `Effective cwd: ${current.effectiveCwd}`]),
    ...(artifacts === undefined ? [] : [`Task artifacts: ${artifacts}`]),
  ]
  if (rows.length === 0) return `${header.join('\n')}\nNo checkout records were found.`
  return [...header, ...rows.flatMap(view => viewText(view, current?.workspaceId))].join('\n')
}

export const resumeCandidates = (
  exactTaskViews: readonly WorkspaceView[],
  taskId: WorkspaceId
): readonly ResumeCandidate[] =>
  sortedViews(exactTaskViews)
    .filter(view => view.outcome === 'paused')
    .map(view => ({ selection: { taskId, workspaceId: view.workspaceId }, view }))

export const resumableWorkspaces = (views: readonly WorkspaceView[]): readonly ResumeCandidate[] =>
  views
    .flatMap(view =>
      view.taskId !== undefined && isResumable(view.reservationId !== undefined, view.outcome)
        ? [{ selection: { taskId: view.taskId, workspaceId: view.workspaceId }, view }]
        : []
    )
    .toSorted(
      (left, right) =>
        (right.view.lastUsedAt ?? 0) - (left.view.lastUsedAt ?? 0) ||
        left.view.path.localeCompare(right.view.path)
    )

const NO_BRANCH = 'no branch'

export const resumableRowText = ({ view }: ResumeCandidate, now: number): string => {
  const subject = headSubject(view.head)
  return [
    headText(view.head) ?? NO_BRANCH,
    ...(subject === undefined ? [] : [subject]),
    ...(view.lastUsedAt === undefined ? [] : [ago(now, view.lastUsedAt)]),
    displayPath(view.path),
    `task ${view.taskId}`,
  ].join(' · ')
}

export const notResumableText = (
  scope: { readonly repositoryRoot?: string; readonly taskId?: WorkspaceId },
  views: readonly WorkspaceView[]
): string => {
  const reserved = views.filter(view => view.taskId !== undefined)
  const within =
    scope.repositoryRoot === undefined ? '' : ` in the repository at ${scope.repositoryRoot}`
  if (reserved.length === 0)
    return scope.taskId === undefined
      ? `No checkouts kept for tasks${within}.`
      : `No checkout kept for task ${scope.taskId}${within}.`
  return [
    `Cannot resume a checkout${scope.taskId === undefined ? '' : ` for task ${scope.taskId}`}${within}:`,
    ...sortedViews(reserved).map(
      view =>
        `- task ${view.taskId} at ${view.path} is ${view.outcome}: ${view.reason} ${view.nextAction.kind === 'instruction' ? '' : 'Next: '}${terminalNextText(view.nextAction)}`
    ),
  ].join('\n')
}

export interface PausedTaskQuestion {
  readonly title: string
  readonly continueHere: string
  readonly separately: string
}

export const pausedTaskQuestion = (task: PausedTask, now: number): PausedTaskQuestion => {
  const facts = [
    ...(task.changedFiles === undefined
      ? []
      : [`${task.changedFiles} changed file${task.changedFiles === 1 ? '' : 's'}`]),
    ...(task.lastUsedAt === undefined ? [] : [`last used ${ago(now, task.lastUsedAt)}`]),
  ]
  return {
    title: `This checkout holds a paused task on ${headText(task.head) ?? NO_BRANCH}${facts.length === 0 ? '' : ` (${facts.join(', ')})`}. Continue it, or work separately?`,
    continueHere: 'Continue that task here',
    separately: 'Work separately: a new worktree from this commit, without uncommitted files',
  }
}

const sortedAssessments = (assessments: readonly WorkspaceAssessment[]) =>
  assessments.toSorted(
    (left, right) =>
      left.repositoryId.localeCompare(right.repositoryId) ||
      left.workspaceId.localeCompare(right.workspaceId)
  )

const ROLE_TEXT: Record<CompletionVerdict['role'], string> = {
  'pre-existing': 'pre-existing checkout',
  branch: 'branch worktree',
  agent: 'delegated agent worktree',
  detached: 'detached worktree',
}
const verdictText = (verdict: CompletionVerdict): string =>
  `${verdictLabel(verdict)}: ${verdict.reason}`

const assessmentText = (assessment: WorkspaceAssessment): string[] => [
  `checkout ${assessment.workspaceId} (${assessment.origin}) at ${assessment.path}`,
  `  repository: ${assessment.repositoryId}`,
  `  role: ${ROLE_TEXT[assessment.completion.role]}`,
  `  destination branch: ${assessment.target.description}`,
  `  verdict: ${verdictText(assessment.completion)}`,
  ...assessment.reasons.map(reason => `  - ${reason}`),
  ...(assessment.evidence === undefined ? [] : [`  evidence: ${assessment.evidence.verdict}`]),
  ...(assessment.inventory === undefined
    ? []
    : [
        `  inventory: ${assessment.inventory.trackedChanges} tracked change(s), ${assessment.inventory.files} untracked file(s); ${assessment.inventory.disposable} disposable untracked file(s), ${assessment.inventory.blocking} blocking entry(s)`,
      ]),
  ...assessment.residual.map(item => `  remaining: ${item}`),
  ...assessment.nextActions.map(action => `  next: ${terminalNextText(action)}`),
]

export const formatAssessments = (
  taskId: WorkspaceId,
  assessments: readonly WorkspaceAssessment[]
): string => {
  if (assessments.length === 0) return noTaskRecords(taskId)
  return [
    `Read-only check for task ${taskId}. Dev checks again before cleanup:`,
    ...sortedAssessments(assessments).flatMap(assessmentText),
  ].join('\n')
}

export const reservedViews = (views: readonly WorkspaceView[]): readonly WorkspaceView[] =>
  sortedViews(views).filter(
    view =>
      view.reservationId !== undefined && view.outcome !== 'released' && view.outcome !== 'removed'
  )

export const releasePlan = (
  taskId: WorkspaceId,
  views: readonly WorkspaceView[],
  artifacts: string | undefined
): string =>
  [
    `dev workspace release clears all checkouts kept for task ${taskId}, finished or not:`,
    ...views.map(
      view =>
        `- ${view.workspaceId} (${view.origin}) at ${view.path}: ${
          view.origin === 'managed'
            ? 'the worktree and everything in it are deleted'
            : 'freed for other work; files and commits stay'
        }`
    ),
    ...(artifacts === undefined
      ? []
      : [`- task artifacts at ${artifacts}: the directory and everything in it are deleted`]),
  ].join('\n')

export const unreservedCheckoutViews = (
  views: readonly WorkspaceView[]
): readonly WorkspaceView[] =>
  sortedViews(views).filter(
    view =>
      view.origin === 'pre-existing' &&
      view.reservationId === undefined &&
      (view.uses.length > 0 || view.directoryMissing === true)
  )

export const preExistingReleasePlan = (views: readonly WorkspaceView[]): string =>
  [
    'dev workspace release pre-existing deletes the use records of ended dev sessions in every pre-existing checkout of this repository that no task keeps and forgets checkouts whose directory no longer exists:',
    ...views.map(
      view =>
        `- ${view.workspaceId} at ${view.path} (${view.outcome}): ${
          view.directoryMissing === true
            ? `the directory no longer exists; ${view.uses.length} use record(s), then dev forgets the checkout unless a running dev session still refers to it`
            : `${view.uses.length} use record(s); those of running dev sessions stay, files and commits stay`
        }`
    ),
    'Processes started by ended sessions are not stopped; run this only when nothing they started still works there.',
  ].join('\n')

const RELEASE_FAILURES: ReadonlySet<WorkspaceReleaseResult['outcome']> = new Set([
  'failed',
  'review-required',
])
export const releaseExitCode = (results: readonly WorkspaceReleaseResult[]): 0 | 1 =>
  results.length > 0 && results.every(result => !RELEASE_FAILURES.has(result.outcome)) ? 0 : 1

const artifactsText = (row: TaskArtifactsResult): string[] => [
  `task artifacts at ${row.path}, task ${row.taskId}: ${row.outcome}`,
  `  ${row.reason}`,
]

export const formatReleaseResults = (
  subject: string,
  results: readonly WorkspaceReleaseResult[]
): string =>
  [
    `Release of ${subject}:`,
    ...results.flatMap(result =>
      result.kind === 'task-artifacts'
        ? artifactsText(result)
        : [
            `checkout ${result.workspaceId} (${result.origin}) at ${result.path}: ${result.outcome}`,
            `  ${result.reason}`,
          ]
    ),
  ].join('\n')

type WorkspaceRow = Extract<SweepRow, { readonly kind: 'workspace' }>

const sweepRowText = (row: SweepRow): string[] => {
  switch (row.kind) {
    case 'sweep-failure':
      return [`repository: review-required`, `  ${row.reason}`]
    case 'task-failure':
      return [`task ${row.taskId}: review-required`, `  ${row.reason}`]
    case 'task-deferred':
      return [`task ${row.taskId}: deferred`, `  ${row.reason}`]
    case 'task-artifacts':
      return artifactsText(row)
    case 'workspace': {
      const attempted = row.verdict.kind === 'finished'
      return [
        `checkout ${row.workspaceId} (${row.origin}) at ${row.path}, task ${row.taskId}: ${row.outcome}${attempted ? ' (automatic)' : ''}`,
        `  verdict: ${verdictText(row.verdict)}`,
        ...(attempted ? [`  ${row.reason}`] : []),
        ...(row.operationId === undefined ? [] : [`  operation: ${row.operationId}`]),
      ]
    }
  }
}

const attemptedRows = (receipt: SweepReceipt): readonly WorkspaceRow[] =>
  receipt.rows.filter(
    (row): row is WorkspaceRow => row.kind === 'workspace' && row.verdict.kind === 'finished'
  )

const TERMINAL_SWEEP_OUTCOMES: ReadonlySet<WorkspaceRow['outcome']> = new Set([
  'removed',
  'released',
])
export const sweepExitCode = (receipt: SweepReceipt): 0 | 1 =>
  attemptedRows(receipt).every(row => TERMINAL_SWEEP_OUTCOMES.has(row.outcome)) &&
  receipt.rows.every(
    row =>
      row.kind !== 'sweep-failure' &&
      row.kind !== 'task-failure' &&
      (row.kind !== 'task-artifacts' || row.outcome === 'removed')
  )
    ? 0
    : 1

export const formatSweepReceipt = (receipt: SweepReceipt): string => {
  const moment = SWEEP_MOMENT_TEXT[receipt.moment]
  if (receipt.rows.length === 0) return `Automatic cleanup ${moment}: no checkouts kept for tasks.`
  const attempted = attemptedRows(receipt)
  const terminal = attempted.filter(row => TERMINAL_SWEEP_OUTCOMES.has(row.outcome)).length
  const deferred = receipt.rows.filter(row => row.kind === 'task-deferred').length
  const artifacts = receipt.rows.filter(row => row.kind === 'task-artifacts').length
  const failures = receipt.rows.filter(
    row => row.kind === 'sweep-failure' || row.kind === 'task-failure'
  ).length
  const retained = receipt.rows.length - attempted.length - deferred - artifacts - failures
  return [
    `Automatic cleanup ${moment}:`,
    ...receipt.rows.flatMap(sweepRowText),
    `Summary: ${terminal}/${attempted.length} eligible checkout(s) removed or freed; ${retained} retained${failures === 0 ? '' : `; ${failures} failure(s) needing review`}${deferred === 0 ? '' : `; ${deferred} task(s) deferred to the next cleanup`}${artifacts === 0 ? '' : `; ${artifacts} task artifact director${artifacts === 1 ? 'y' : 'ies'} reported`}.`,
  ].join('\n')
}

export const checkoutInspectionFailedText = (detail: string): string =>
  `Checkout inspection failed: ${detail}`

export const runReadOnlyWorkspaceCommand = Effect.fnUntraced(
  function* <R, RootR, E extends { readonly message: string } = never>(
    openLifecycle: Effect.Effect<WorkspaceLifecycle, E, R>,
    command: ReadOnlyWorkspaceCommand,
    scope: WorkspaceListScope<RootR>
  ): Effect.fn.Return<
    WorkspaceCommandResult,
    WorkspaceError | WorkspaceCommandError | E,
    R | RootR
  > {
    if (command.kind === 'check') {
      const lifecycle = yield* openLifecycle
      const taskId = yield* resolveTaskId(lifecycle, command.taskId)
      const assessments = yield* lifecycle.check({
        taskId,
        ...(scope.current?.conversation === undefined
          ? {}
          : { ownConversation: scope.current.conversation }),
      })

      return {
        exitCode: 0,
        text: formatAssessments(taskId, assessments),
        report: {
          kind: 'check',
          taskId,
          assessments: sortedAssessments(assessments),
        },
      }
    }
    if (command.kind === 'inspect') {
      const lifecycle = yield* openLifecycle
      const taskId = yield* resolveTaskId(lifecycle, command.taskId)
      const views = yield* lifecycle.inspect({ taskId })
      const artifacts = existingTaskArtifacts(lifecycle.root, taskId)
      return {
        exitCode: 0,
        text:
          views.length === 0
            ? noTaskRecords(taskId)
            : [
                `Checkout records for exact task ${taskId}: ${formatWorkspaceViews(views)}`,
                ...(artifacts === undefined ? [] : [`task artifacts: ${artifacts}`]),
              ].join('\n'),
        report: {
          kind: 'inspect',
          taskId,
          ...(artifacts === undefined ? {} : { artifacts }),
          views: sortedViews(views),
        },
      }
    }
    const repositoryRoot = yield* scope.repositoryRoot
    if (repositoryRoot === undefined)
      return {
        exitCode: 2,
        text: 'dev workspace list requires a Git repository; run dev from a Git checkout or pass --cwd PATH.',
      }
    const lifecycle = yield* openLifecycle
    const views = yield* lifecycle.inspect({ cwd: repositoryRoot })
    const artifacts = existingTaskArtifacts(lifecycle.root, scope.current?.taskId)
    return {
      exitCode: 0,
      text: formatWorkspaceList(views, repositoryRoot, scope.current, artifacts),
      report: {
        kind: 'list',
        repositoryRoot,
        ...(scope.current === undefined
          ? {}
          : {
              current: {
                workspaceId: scope.current.workspaceId,
                effectiveCwd: scope.current.effectiveCwd,
              },
            }),
        ...(artifacts === undefined ? {} : { artifacts }),
        views: sortedViews(views),
      },
    }
  },
  Effect.catch(cause =>
    Effect.succeed<WorkspaceCommandResult>({
      exitCode: cause instanceof WorkspaceCommandError ? cause.exitCode : 1,
      text:
        cause instanceof WorkspaceCommandError
          ? cause.message
          : checkoutInspectionFailedText(cause.message),
    })
  )
)
