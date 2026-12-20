import { isDeepStrictEqual } from 'node:util'
import { inProgress, type AttemptRecord } from './domain.ts'
import type { ProcessObservation } from '../core/process-family.ts'

export { ownedProcesses, type ProcessObservation } from '../core/process-family.ts'

export const RUN_REVISION_LIMIT_REACHED = 'Run revision limit reached'

export type AttemptProgressFacts = Partial<
  Pick<AttemptRecord, 'model' | 'effort' | 'sessionFile' | 'resources' | 'context' | 'usage'>
>

export interface AttemptResultFacts extends AttemptProgressFacts {
  readonly text: string
  readonly error?: string
  readonly quotaExhausted?: boolean
}

export interface AttemptCompletionFacts {
  readonly completedAt: number
  readonly cleanupError?: string
}

export interface TransitionOutcome {
  readonly accepted: boolean
  readonly changed: boolean
  readonly snapshot: AttemptRecord
  readonly resultText?: string
  readonly quotaExhausted?: boolean
}

export interface AttemptState {
  record: AttemptRecord
  known: readonly ProcessObservation[]
  root?: ProcessObservation
  exited: boolean
  resultReceived: boolean
}

export const sameProcesses = (
  left: readonly ProcessObservation[],
  right: readonly ProcessObservation[]
): boolean =>
  left.length === right.length &&
  left.every(
    (item, index) =>
      item.pid === right[index]?.pid &&
      item.parent === right[index]?.parent &&
      item.group === right[index]?.group &&
      item.birth === right[index]?.birth
  )

const sameIdentity = (left: ProcessObservation, right: ProcessObservation): boolean =>
  left.pid === right.pid &&
  left.birth !== undefined &&
  right.birth !== undefined &&
  left.birth === right.birth

const nextRevision = (revision: number): number => {
  if (revision >= Number.MAX_SAFE_INTEGER) throw new Error(RUN_REVISION_LIMIT_REACHED)
  return revision + 1
}

export const createAttemptState = (initial: AttemptRecord): AttemptState => ({
  record: structuredClone(initial),
  known: [],
  exited: initial.exitCode !== undefined || initial.completedAt !== undefined,
  resultReceived: initial.kind === 'process' || initial.status === 'completed',
})

export const isAttemptActive = (state: AttemptState): boolean => inProgress(state.record.status)
export const isAttemptTerminal = (state: AttemptState): boolean =>
  state.record.status === 'completed' ||
  state.record.status === 'failed' ||
  state.record.status === 'cancelled'
export const isAttemptUnknown = (state: AttemptState): boolean => state.record.status === 'unknown'

const snapshotOf = (state: AttemptState): AttemptRecord => ({ ...state.record })

const rejected = (state: AttemptState): TransitionOutcome => ({
  accepted: false,
  changed: false,
  snapshot: snapshotOf(state),
})

const putField = <K extends keyof AttemptRecord>(
  record: AttemptRecord,
  key: K,
  value: AttemptRecord[K]
): boolean => {
  const existing = record[key]
  if (existing === value) return false
  if (
    typeof existing === 'object' &&
    existing !== null &&
    typeof value === 'object' &&
    value !== null &&
    isDeepStrictEqual(existing, value)
  )
    return false
  ;(record as Record<string, unknown>)[key] = value
  return true
}

const applyProgressFields = (record: AttemptRecord, facts: AttemptProgressFacts): boolean => {
  let didChange = false
  if (facts.model !== undefined) didChange = putField(record, 'model', facts.model) || didChange
  if (facts.effort !== undefined) didChange = putField(record, 'effort', facts.effort) || didChange
  if (facts.sessionFile !== undefined)
    didChange = putField(record, 'sessionFile', facts.sessionFile) || didChange
  if (facts.resources !== undefined)
    didChange = putField(record, 'resources', facts.resources) || didChange
  if (facts.context !== undefined)
    didChange = putField(record, 'context', facts.context) || didChange
  if (facts.usage !== undefined) didChange = putField(record, 'usage', facts.usage) || didChange
  return didChange
}

const commitMutation = (state: AttemptState, mutate: () => boolean): TransitionOutcome => {
  const didChange = mutate()
  if (didChange) state.record.revision = nextRevision(state.record.revision)
  return { accepted: true, changed: didChange, snapshot: snapshotOf(state) }
}

export const applySpawn = (state: AttemptState, pid: number): TransitionOutcome => {
  if (!isAttemptActive(state) || state.record.cancelRequestedAt !== undefined) return rejected(state)
  return commitMutation(state, () => {
    let didChange = putField(state.record, 'pid', pid)
    if (state.root === undefined) state.root = { pid, parent: 0, group: pid, birth: undefined }
    if (state.record.status !== 'running') {
      state.record = { ...state.record, status: 'running', completedAt: undefined }
      didChange = true
    }
    return didChange
  })
}

export const applyStart = (state: AttemptState): TransitionOutcome => {
  if (!isAttemptActive(state) || state.record.cancelRequestedAt !== undefined) return rejected(state)
  return commitMutation(state, () => {
    if (state.record.status !== 'running') {
      state.record = { ...state.record, status: 'running', completedAt: undefined }
      return true
    }
    return false
  })
}

export const applyProgress = (
  state: AttemptState,
  facts: AttemptProgressFacts
): TransitionOutcome => {
  if (
    !isAttemptActive(state) ||
    state.record.cancelRequestedAt !== undefined ||
    state.resultReceived
  )
    return rejected(state)
  return commitMutation(state, () => applyProgressFields(state.record, facts))
}

export const applyResult = (
  state: AttemptState,
  facts: AttemptResultFacts
): TransitionOutcome => {
  if (
    !isAttemptActive(state) ||
    state.record.cancelRequestedAt !== undefined ||
    state.resultReceived
  )
    return rejected(state)
  const outcome = commitMutation(state, () => {
    applyProgressFields(state.record, facts)
    state.resultReceived = true
    if (facts.error !== undefined) putField(state.record, 'error', facts.error)
    return true
  })
  return {
    ...outcome,
    resultText: facts.text,
    ...(facts.quotaExhausted === undefined ? {} : { quotaExhausted: facts.quotaExhausted }),
  }
}

export const applyProcessError = (state: AttemptState, message: string): TransitionOutcome => {
  if (!isAttemptActive(state)) return rejected(state)
  return commitMutation(state, () => putField(state.record, 'error', message))
}

export const applyExit = (
  state: AttemptState,
  code: number | null,
  signal: NodeJS.Signals | null
): TransitionOutcome => {
  if (!isAttemptActive(state) || state.exited) return rejected(state)
  return commitMutation(state, () => {
    state.exited = true
    putField(state.record, 'exitCode', code)
    putField(state.record, 'signal', signal)
    return true
  })
}

export const applyFinishRun = (state: AttemptState): TransitionOutcome => {
  if (!isAttemptActive(state) || state.exited) return rejected(state)
  return commitMutation(state, () => {
    state.exited = true
    return true
  })
}

export const updateProcesses = (
  state: AttemptState,
  processes: readonly ProcessObservation[]
): boolean => {
  if (!isAttemptActive(state)) return false
  const rootPid = state.record.pid
  if (rootPid !== undefined) {
    const matched = processes.find(item => item.pid === rootPid)
    if (matched !== undefined) {
      if (state.root === undefined) state.root = matched
      else if (state.root.birth === undefined && matched.birth !== undefined) state.root = matched
      else if (sameIdentity(state.root, matched)) state.root = matched
    }
  }
  if (sameProcesses(state.known, processes)) return false
  state.known = processes.map(item => ({ ...item }))
  return true
}

export const applyWaiting = (state: AttemptState): TransitionOutcome => {
  if (!isAttemptActive(state) || state.record.status === 'waiting') {
    return { accepted: isAttemptActive(state), changed: false, snapshot: snapshotOf(state) }
  }
  return commitMutation(state, () => {
    state.record = { ...state.record, status: 'waiting', completedAt: undefined }
    return true
  })
}

export const applyCancel = (
  state: AttemptState,
  requestedAt: number,
  reason: string
): TransitionOutcome => {
  if (isAttemptTerminal(state) || state.record.cancelRequestedAt !== undefined) {
    return { accepted: !isAttemptTerminal(state), changed: false, snapshot: snapshotOf(state) }
  }
  return commitMutation(state, () => {
    putField(state.record, 'cancelRequestedAt', requestedAt)
    putField(state.record, 'cancelReason', reason)
    return true
  })
}

export const applyUnknown = (state: AttemptState, message: string): TransitionOutcome => {
  if (isAttemptTerminal(state)) return rejected(state)
  return commitMutation(state, () => {
    state.record = {
      ...state.record,
      status: 'unknown',
      completedAt: undefined,
      observationError: message,
      processObservation: 'Could not confirm process exit',
      recovery: 'Saved record does not authorize restart',
    }
    return true
  })
}

export const applyComplete = (
  state: AttemptState,
  facts: AttemptCompletionFacts
): TransitionOutcome => {
  if (!isAttemptActive(state)) return rejected(state)
  const { exitCode } = state.record
  const cleanupBlocked =
    state.record.cleanupError !== undefined || facts.cleanupError !== undefined
  const succeeded =
    state.record.kind === 'process'
      ? typeof exitCode === 'number' &&
        state.record.signal === null &&
        state.record.error === undefined
      : state.exited && state.resultReceived && state.record.error === undefined
  let terminalStatus: 'completed' | 'failed' | 'cancelled' = succeeded ? 'completed' : 'failed'
  if (
    state.record.cancelRequestedAt !== undefined &&
    state.record.persistenceError === undefined &&
    state.record.cancelReason !== 'launch failed'
  ) {
    terminalStatus = 'cancelled'
  }
  return commitMutation(state, () => {
    if (facts.cleanupError !== undefined)
      putField(state.record, 'cleanupError', facts.cleanupError)
    if (
      state.record.kind === 'agent' &&
      !state.resultReceived &&
      state.record.cancelRequestedAt === undefined &&
      state.record.error === undefined
    ) {
      putField(state.record, 'error', 'Agent exited without a result')
    }
    state.record = cleanupBlocked
      ? { ...state.record, status: 'unknown', completedAt: undefined }
      : { ...state.record, status: terminalStatus, completedAt: facts.completedAt }
    return true
  })
}

export const applyNote = (
  state: AttemptState,
  field: 'persistenceError' | 'deliveryError' | 'cleanupError' | 'gateReleaseWarning',
  message: string
): TransitionOutcome =>
  commitMutation(state, () => putField(state.record, field, message))
