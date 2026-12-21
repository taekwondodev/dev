import { withoutControls } from '../core/display-text.ts'
import type {
  CompletionVerdict,
  NextAction,
  SweepMoment,
  WorkspaceExecution,
  WorkspaceHead,
  WorkspaceView,
} from './domain.ts'
import type { UseRecord } from './records.ts'

export const CHECKOUT_CONTENTS_UNREADABLE = 'The checkout contents could not be read.'

export const missingCheckoutText = (checkoutId: string): string => `Checkout missing: ${checkoutId}`

const USE_STAGE_LABELS: Record<UseRecord['stage'], string> = {
  authorized: 'permitted',
  'operation-started': 'running',
  'launch-intent': 'launch-planned',
  spawned: 'starting',
  started: 'running',
  observed: 'observed',
  quiescent: 'ended',
  unknown: 'unknown',
}

const isUseStage = (stage: string): stage is UseRecord['stage'] =>
  Object.hasOwn(USE_STAGE_LABELS, stage)

export const checkoutUseStage = (stage: string): string =>
  isUseStage(stage) ? USE_STAGE_LABELS[stage] : stage

export const pendingStage = (stage: string): string => (stage === 'intent' ? 'planned' : stage)

export const isConversationShell = (execution: WorkspaceExecution): boolean =>
  execution.taskKey === 'lead-shell' && execution.generation === 'lead'

export const executionLabel = (execution: WorkspaceExecution): string =>
  isConversationShell(execution) ? 'a bash command' : `run ${execution.attemptId}`

export const taskRelease = (taskId: string): string =>
  `dev workspace release ${taskId}, which deletes all of that task's managed worktrees and artifacts`

export const releaseOnceStopped = (taskId: string | undefined): string =>
  taskId === undefined
    ? "Once nothing ended sessions started still works in this repository's pre-existing checkouts, quit dev in this repository to clear their records."
    : `Once nothing still works in any of the task's checkouts, the user may run ${taskRelease(taskId)}.`

export const instruction = (text: string): NextAction => ({ kind: 'instruction', text })

export const releaseNext = (taskId: string, caution?: string): NextAction => ({
  kind: 'release-task' as const,
  taskId,
  ...(caution === undefined ? {} : { caution }),
})

export const terminalNextText = (action: NextAction): string =>
  action.kind === 'instruction' ? action.text : `dev workspace release ${action.taskId}`

export const agentNextText = (action: NextAction): string =>
  action.kind === 'instruction'
    ? action.text
    : [action.caution, releaseOnceStopped(action.taskId)]
        .filter(part => part !== undefined)
        .join(' ')

export const pendingOperationText = ({ kind, stage }: WorkspaceView['pending'][number]): string => {
  const name = kind === 'handoff' ? 'switch' : kind
  return `${name === 'allocation' ? 'create' : name} (${pendingStage(stage)})`
}

const SHORT_COMMIT = 12

export const headText = (head: WorkspaceHead | undefined): string | undefined => {
  if (head === undefined) return undefined
  return head.kind === 'branch' ? head.name : `detached ${head.commit.slice(0, SHORT_COMMIT)}`
}

const SUBJECT_WIDTH = 60

export const headSubject = (head: WorkspaceHead | undefined): string | undefined => {
  if (head?.kind !== 'detached' || head.subject === undefined) return undefined
  const characters = [...withoutControls(head.subject)]
  return characters.length > SUBJECT_WIDTH
    ? `${characters.slice(0, SUBJECT_WIDTH - 1).join('')}…`
    : characters.join('')
}

export const describedHead = (head: WorkspaceHead | undefined): string | undefined => {
  const subject = headSubject(head)
  return subject === undefined ? headText(head) : `${headText(head)} (${subject})`
}

export const verdictLabel = (verdict: CompletionVerdict): string =>
  verdict.kind === 'finished'
    ? `finished (${verdict.rule})`
    : `retained (${verdict.retained === 'residue-unreadable' ? 'files-unreadable' : verdict.retained})`

export const SWEEP_MOMENT_TEXT: Record<SweepMoment, string> = {
  quit: 'at quit',
}
