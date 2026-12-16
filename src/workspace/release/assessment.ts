import { availableParallelism } from 'node:os'
import type { DatabaseSync } from 'node:sqlite'
import { errorText } from '../../core/error-text.ts'
import { inDb, taskWorkspaces, validateWorkspace, type WorkspaceAuthority } from '../authority.ts'
import {
  clear,
  decideCompletion,
  DO_NOT_RETRY,
  integrationUnknown,
  needsIntegration,
  RETAINED,
  roleOf,
  type CompletionFacts,
  type IntegrationFacts,
  type Residue,
} from '../completion.ts'
import type {
  AllocationReason,
  CompletionVerdict,
  NextAction,
  SweepMoment,
  TargetView,
  TaskTarget,
  WorkspaceAssessment,
  WorkspaceId,
} from '../domain.ts'
import {
  createGitObservationCache,
  deriveTarget,
  describeTarget,
  integrationFacts,
  readInventoryAsync,
  readPreExistingResidueAsync,
  recordedTarget,
  verifyInventory,
  type CheckoutResidue,
  type GitHubReader,
  type GitObservationCache,
  type Inventory,
  type InventoryVerdict,
  type Siblings,
} from '../evidence.ts'
import { conversationIdentity, conversationPresent } from '../gates.ts'
import { ancestry, ancestryAsync, symbolicBranch, type GitWorkspace } from '../git.ts'
import { abandonedUseIds, sampledPaths } from '../inspect.ts'
import {
  checkoutUseStage,
  executionLabel,
  instruction,
  pendingStage,
  releaseNext,
} from '../labels.ts'
import {
  confirmedReleases,
  getBindingRows,
  getOperation,
  getReservation,
  getTask,
  getUseRows,
  getWorkspace,
  isActiveUse,
  isUnresolvedRelease,
  openOperations,
  type ReservationRecord,
  type UseRecord,
  type WorkspaceRecord,
} from '../records.ts'
import { observeAbsence } from './disposal.ts'

export interface EvidenceReaders {
  readonly github: GitHubReader
}

export interface OwnConversation {
  readonly incarnation: WorkspaceId
  readonly conversationKey: string
}

export type Identity =
  | { readonly kind: 'verified'; readonly git: GitWorkspace }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unverifiable'; readonly reason: string }

export interface Assessed {
  readonly assessment: WorkspaceAssessment
  readonly reservation: ReservationRecord
  readonly workspace: WorkspaceRecord
  readonly head: string | undefined
  readonly blockers: readonly string[]
}

export interface TaskSiblingLookup {
  readonly headsFor: (workspaceId: WorkspaceId) => Siblings
}

export interface AssessmentContext {
  readonly moment: SweepMoment
  readonly forSweep?: boolean
  readonly own?: OwnConversation
  readonly sweptSiblings?: Map<WorkspaceId, TaskSiblingLookup>
  readonly validatedWorkspaces?: Map<WorkspaceId, Identity>
  readonly conversationPresence?: Map<string, boolean>
  readonly gitCache?: GitObservationCache
}

interface UseAssessment {
  readonly live: readonly UseRecord[]
  readonly conversations: number
  readonly unknown: readonly UseRecord[]
  readonly abandoned: readonly WorkspaceId[]
  readonly inUse: boolean
  readonly reasons: readonly string[]
  readonly nextActions: readonly NextAction[]
}

interface Shaping {
  readonly reasons: readonly string[]
  readonly nextActions: readonly NextAction[]
  readonly completion?: CompletionVerdict
  readonly target?: TargetView
  readonly evidence?: InventoryVerdict
  readonly residual?: readonly string[]
}

interface AllocationInfo {
  readonly base?: string
  readonly reason?: AllocationReason
  readonly allocatedAt?: number
}

interface PreparedSnapshot {
  readonly repo: WorkspaceId
  readonly reservation: ReservationRecord
  readonly workspace: WorkspaceRecord
  readonly head: string | undefined
  readonly allocation: AllocationInfo
  readonly uses: UseAssessment
  readonly preface: readonly string[]
  readonly factsBase: CompletionFacts
  readonly unassessedTarget: TargetView
}

type PreparedStage =
  | { readonly kind: 'done'; readonly assessed: Assessed }
  | { readonly kind: 'pre-existing'; readonly snapshot: PreparedSnapshot }
  | {
      readonly kind: 'managed'
      readonly snapshot: PreparedSnapshot
      readonly override: TaskTarget | undefined
    }

interface StagedManaged {
  readonly kind: 'staged-managed'
  readonly snapshot: PreparedSnapshot
  readonly override: TaskTarget | undefined
  readonly branch: string | undefined
  readonly ownCommits: boolean | undefined
  readonly evidence: InventoryVerdict
}

type Sibling =
  | { readonly kind: 'seed'; readonly head: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown'; readonly reason: string }

const AT_QUIT: AssessmentContext = { moment: 'quit' }
const READ_CONCURRENCY = Math.max(1, Math.min(6, availableParallelism()))
const NO_SIBLING: Sibling = { kind: 'none' }

const short = (sha: string | undefined): string => (sha === undefined ? '(none)' : sha.slice(0, 12))

const assessIdentity = (
  authority: WorkspaceAuthority,
  workspace: WorkspaceRecord,
  cache?: Map<WorkspaceId, Identity>
): Identity => {
  const cached = cache?.get(workspace.id)
  if (cached !== undefined) return cached
  let result: Identity
  try {
    result = { kind: 'verified', git: validateWorkspace(authority, workspace) }
  } catch (cause) {
    if (workspace.origin === 'managed') {
      const observed = observeAbsence(workspace.path)
      if (observed === 'absent') result = { kind: 'absent' }
      else if (observed === 'present') result = { kind: 'unverifiable', reason: errorText(cause) }
      else
        result = {
          kind: 'unverifiable',
          reason: `Checkout directory is inaccessible (${observed.inaccessible}): ${workspace.path}`,
        }
    } else result = { kind: 'unverifiable', reason: errorText(cause) }
  }
  cache?.set(workspace.id, result)
  return result
}

const describeUse = (use: UseRecord): string =>
  `${use.access}/${checkoutUseStage(use.stage)}${use.execution === undefined ? '' : `, ${executionLabel(use.execution)}`}`

const assessUses = (
  authority: WorkspaceAuthority,
  db: DatabaseSync,
  workspaceId: WorkspaceId,
  own: OwnConversation | undefined,
  taskId: string | undefined,
  presenceCache?: Map<string, boolean>
): UseAssessment => {
  const uses = getUseRows(db, workspaceId)
  const unknown = uses.filter(use => use.stage === 'unknown')
  const activeOwnKnownUses = uses.filter(
    use =>
      own !== undefined &&
      use.incarnation === own.incarnation &&
      isActiveUse(use) &&
      use.stage !== 'unknown'
  )
  const owned = new Set(activeOwnKnownUses)
  const live = uses.filter(use => isActiveUse(use) && !owned.has(use))
  const bindings = getBindingRows(db, workspaceId).filter(binding => binding.superseded !== true)
  const ownBound = bindings.some(binding => binding.key === own?.conversationKey)
  const isPresent = (identity: string): boolean => {
    const cached = presenceCache?.get(identity)
    if (cached !== undefined) return cached
    const present = conversationPresent(authority.paths, identity)
    presenceCache?.set(identity, present)
    return present
  }
  const conversations = bindings.filter(
    binding =>
      binding.key !== own?.conversationKey && isPresent(conversationIdentity(binding.conversation))
  )
  const abandoned = abandonedUseIds(authority, db, uses)
  const reasons: string[] = []
  const nextActions: NextAction[] = []
  if (activeOwnKnownUses.length > 0 || ownBound)
    reasons.push(
      activeOwnKnownUses.length > 0
        ? `This conversation uses this checkout (${activeOwnKnownUses.map(describeUse).join(', ')}). Dev checks again at quit.`
        : 'This conversation uses this checkout until quit, when dev checks again.'
    )
  const unknownIds = new Set(unknown.map(use => use.id))
  const abandonedOnly = abandoned.filter(id => !unknownIds.has(id))
  if (unknown.length > 0)
    reasons.push(
      `Dev cannot confirm operations ${[...unknownIds].join(', ')} stopped, so it kept the checkout.`
    )
  if (abandonedOnly.length > 0)
    reasons.push(
      `Operations ${abandonedOnly.join(', ')} of closed dev sessions may still be running.`
    )
  if (unknown.length > 0 || abandonedOnly.length > 0)
    nextActions.push(releaseNext(taskId, 'Do not retry those operations.'))
  else if (live.length > 0 || conversations.length > 0) {
    if (live.length > 0)
      reasons.push(
        `Other dev sessions still use this checkout: ${live
          .map(use => `${use.id} (${describeUse(use)})`)
          .join(', ')}`
      )
    if (conversations.length > 0)
      reasons.push(
        `${conversations.length} open conversations use this checkout: ${conversations
          .map(binding => binding.conversation.sessionId)
          .join(', ')}`
      )
    nextActions.push(
      instruction('Finish or stop that work, then close its conversation before cleanup.')
    )
  }
  return {
    live,
    conversations: conversations.length,
    unknown,
    abandoned,
    inUse:
      unknown.length > 0 || abandoned.length > 0 || live.length > 0 || conversations.length > 0,
    reasons,
    nextActions,
  }
}

const residualOf = (
  inventory: Inventory | CheckoutResidue | undefined,
  head: string | undefined
): string[] => {
  const residual: string[] = []
  if (head !== undefined) residual.push(`HEAD ${short(head)}`)
  if (inventory === undefined) return residual
  if (inventory.tracked.length > 0)
    residual.push(
      `${inventory.tracked.length} modified, staged or conflicted tracked file(s): ${sampledPaths(
        inventory.tracked.map(change => change.path)
      )}`
    )
  if (inventory.untracked.length > 0)
    residual.push(`${inventory.untracked.length} untracked path(s) remain in place`)
  return residual
}

const residueOf = (inventory: CheckoutResidue): Residue => ({
  tracked: inventory.tracked.length,
  untracked: inventory.untracked.length,
})

const mapBounded = async <T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>
): Promise<readonly R[]> => {
  if (items.length <= 1) return Promise.all(items.map(work))
  const results = Array.from<R>({ length: items.length })
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next
      if (index >= items.length) return
      next += 1
      const item = items[index]
      if (item !== undefined) results[index] = await work(item, index)
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker)
  await Promise.all(workers)
  return results
}

const allocationOf = (db: DatabaseSync, workspace: WorkspaceRecord): AllocationInfo => {
  if (workspace.allocationOperationId === undefined) return {}
  const operation = getOperation(db, workspace.allocationOperationId)
  if (operation?.kind !== 'allocation') return {}
  const { reason, sourceCommit, createdAt } = operation
  return {
    reason,
    allocatedAt: createdAt,
    ...(sourceCommit === undefined ? {} : { base: sourceCommit }),
  }
}

const ownCommitsOf = (
  commonPath: string,
  checkout: string,
  head: string | undefined,
  base: string | undefined,
  cache?: GitObservationCache
): boolean | undefined => {
  if (head === undefined || base === undefined) return undefined
  if (head === base) return false
  const result =
    cache === undefined
      ? ancestry(checkout, head, base)
      : cache.ancestry(commonPath, checkout, head, base)
  return typeof result === 'string' ? result === 'not-ancestor' : undefined
}

const ownCommitsOfAsync = async (
  commonPath: string,
  checkout: string,
  head: string | undefined,
  base: string | undefined,
  cache?: GitObservationCache
): Promise<boolean | undefined> => {
  if (head === undefined || base === undefined) return undefined
  if (head === base) return false
  const result =
    cache === undefined
      ? await ancestryAsync(checkout, head, base)
      : await cache.ancestryAsync(commonPath, checkout, head, base)
  return typeof result === 'string' ? result === 'not-ancestor' : undefined
}

const retainedActions = (verdict: CompletionVerdict, taskId: string): readonly NextAction[] =>
  verdict.kind === 'finished' ? [] : RETAINED[verdict.retained].actions(taskId)

const isStagedManaged = (value: Assessed | StagedManaged): value is StagedManaged =>
  'kind' in value && value.kind === 'staged-managed'

const transitionName = (operation: { readonly kind: string }): string =>
  operation.kind === 'allocation' ? 'Worktree creation' : 'Checkout switch'

const shapeAssessment = (
  snapshot: PreparedSnapshot,
  shaping: Shaping,
  blockers: readonly string[] = []
): Assessed => {
  const { repo, reservation, workspace, head, preface, factsBase, unassessedTarget } = snapshot
  return {
    assessment: {
      repositoryId: repo,
      taskId: reservation.taskId,
      workspaceId: workspace.id,
      reservationId: reservation.id,
      path: workspace.path,
      origin: workspace.origin,
      reasons: [...preface, ...shaping.reasons],
      nextActions: [...shaping.nextActions],
      ...(shaping.evidence === undefined
        ? {}
        : {
            evidence: {
              verdict: shaping.evidence.verdict,
              reasons: shaping.evidence.reasons,
            },
            inventory: shaping.evidence.counts,
          }),
      residual: [...(shaping.residual ?? [])],
      target: shaping.target ?? unassessedTarget,
      completion: shaping.completion ?? decideCompletion(factsBase),
    },
    reservation,
    workspace,
    head,
    blockers,
  }
}

const finalizePreExistingAssessment = (
  snapshot: PreparedSnapshot,
  residueStatus: CheckoutResidue | undefined,
  cause?: unknown
): Assessed => {
  const { reservation, head, uses, factsBase } = snapshot
  const reasons = [...uses.reasons]
  if (cause !== undefined) reasons.push(`Could not read checkout changes: ${errorText(cause)}`)
  const completion = decideCompletion({
    ...factsBase,
    ...(residueStatus === undefined ? {} : { residue: residueOf(residueStatus) }),
  })
  const residual = residualOf(residueStatus, head)
  return shapeAssessment(snapshot, {
    reasons: [
      ...reasons,
      'Releasing a pre-existing checkout keeps its files and commits untouched.',
      completion.reason,
    ],
    nextActions:
      completion.kind === 'finished'
        ? [instruction('At quit, dev frees this checkout for other work; files and commits stay.')]
        : retainedActions(completion, reservation.taskId),
    residual,
    completion,
  })
}

const evaluateManagedIntegration = (
  staged: StagedManaged,
  readers: EvidenceReaders,
  context: AssessmentContext,
  siblings: () => Siblings
): Assessed => {
  const { snapshot, override, branch, ownCommits, evidence } = staged
  const { reservation, workspace, head, allocation, uses, factsBase } = snapshot
  const residue = residueOf(evidence.inventory)
  const completionRole = roleOf({
    origin: workspace.origin,
    branch,
    allocation: allocation.reason,
  })
  const branchWithoutCommits = completionRole === 'branch' && ownCommits === false
  const willDerive =
    !uses.inUse &&
    needsIntegration(residue, ownCommits) &&
    !(context.forSweep === true && branchWithoutCommits)
  let target: TargetView
  let integration: IntegrationFacts = integrationUnknown('Integration is not needed here.')
  if (willDerive) {
    const derived = deriveTarget(
      readers.github,
      workspace.path,
      override,
      branch,
      workspace.commonPath,
      context.gitCache
    )
    target = describeTarget(derived)
    if (derived.source === 'none') integration = integrationUnknown(derived.reason)
    else if (!branchWithoutCommits)
      try {
        integration = integrationFacts(readers.github, workspace.path, {
          target: derived.target,
          completionRole,
          clean: residue.tracked === 0 && residue.untracked === 0,
          skipUnusedProofs: true,
          commonPath: workspace.commonPath,
          cache: context.gitCache,
          head,
          base: allocation.base,
          allocatedAt: allocation.allocatedAt,
          siblings:
            derived.target.kind === 'github' && completionRole !== 'branch'
              ? siblings()
              : { heads: [], unknown: [] },
        })
      } catch (cause) {
        integration = integrationUnknown(`Integration could not be read: ${errorText(cause)}`)
      }
  } else {
    target =
      recordedTarget(workspace.path, override, branch) ??
      (uses.inUse
        ? {
            source: 'not-assessed',
            description: 'Dev checks the destination branch once the checkout is idle.',
          }
        : {
            source: 'not-needed',
            description: 'No changes or commits to land; no destination needed.',
          })
  }
  const completion = decideCompletion({
    ...factsBase,
    branch,
    residue,
    ownCommits,
    integration,
  })
  const common = {
    evidence,
    residual: residualOf(evidence.inventory, head),
    completion,
    target,
  }
  if (uses.inUse)
    return shapeAssessment(snapshot, {
      ...common,
      reasons: uses.reasons,
      nextActions: uses.nextActions,
    })
  if (evidence.verdict !== 'valid')
    return shapeAssessment(
      snapshot,
      {
        ...common,
        reasons: [...uses.reasons, ...evidence.reasons, completion.reason],
        nextActions: [
          instruction(
            'Resolve each blocker (resolve the conflict or remove the nested repository), then check again.'
          ),
          clear(reservation.taskId),
        ],
      },
      evidence.reasons
    )
  if (completion.kind === 'finished')
    return shapeAssessment(snapshot, {
      ...common,
      reasons: [
        ...uses.reasons,
        completion.reason,
        'Eligible for cleanup; nothing removed. Dev checks again before removal.',
      ],
      nextActions: [instruction('Dev checks again at quit.')],
    })
  return shapeAssessment(snapshot, {
    ...common,
    reasons: [...uses.reasons, completion.reason],
    nextActions: retainedActions(completion, reservation.taskId),
  })
}

const prepareWorkspaceStage = (
  authority: WorkspaceAuthority,
  db: DatabaseSync,
  repo: WorkspaceId,
  reservation: ReservationRecord,
  workspace: WorkspaceRecord,
  context: AssessmentContext
): PreparedStage => {
  const identity = assessIdentity(authority, workspace, context.validatedWorkspaces)
  const head =
    identity.kind === 'verified' && identity.git.head.length > 0 ? identity.git.head : undefined
  if (head !== undefined) context.gitCache?.markCommitPresent(workspace.commonPath, head)
  const open = openOperations(db, workspace.id)
  const unresolvedTransitions = open.filter(
    operation => operation.kind !== 'release' && operation.phase !== 'intent'
  )
  const unfinishedReleases = open.filter(isUnresolvedRelease)
  const preface = [
    ...open
      .filter(operation => operation.kind !== 'release' && operation.phase === 'intent')
      .map(
        operation =>
          `${transitionName(operation)} ${operation.id} never started. Cleanup will not run it.`
      ),
    ...unfinishedReleases.map(
      operation =>
        `Release ${operation.id} did not finish (${pendingStage(operation.phase)})${operation.result === undefined ? '' : `: ${operation.result}`}.`
    ),
  ]
  const allocation = allocationOf(db, workspace)
  const uses = assessUses(
    authority,
    db,
    workspace.id,
    context.own,
    reservation.taskId,
    context.conversationPresence
  )
  const unknownIds = new Set(uses.unknown.map(use => use.id))
  const abandoned = uses.abandoned.filter(id => !unknownIds.has(id))
  const factsBase: CompletionFacts = {
    moment: context.moment,
    origin: workspace.origin,
    allocation: allocation.reason,
    identity: identity.kind,
    transitionUnresolved: unresolvedTransitions.length > 0,
    releaseReview: unfinishedReleases.length > 0,
    uses: {
      unknown: uses.unknown.length,
      abandoned: abandoned.length,
      live: uses.live.filter(use => !unknownIds.has(use.id) && !abandoned.includes(use.id)).length,
      conversations: uses.conversations,
    },
    attemptsQuiescent: !uses.live.some(use => use.execution !== undefined),
    branch: undefined,
    residue: undefined,
    ownCommits: undefined,
    integration: integrationUnknown('Integration was not assessed.'),
  }
  const unassessedTarget: TargetView =
    workspace.origin === 'pre-existing'
      ? {
          source: 'not-needed',
          description: 'Pre-existing checkouts need no destination branch.',
        }
      : {
          source: 'not-assessed',
          description: 'Dev did not check the destination branch.',
        }
  const snapshot: PreparedSnapshot = {
    repo,
    reservation,
    workspace,
    head,
    allocation,
    uses,
    preface,
    factsBase,
    unassessedTarget,
  }
  const unfinished = unresolvedTransitions.map(
    operation =>
      `${transitionName(operation)} ${operation.id} may be unfinished${operation.result === undefined ? '' : `: ${operation.result}`}`
  )
  const doNotRetry = unfinished.length > 0 ? [DO_NOT_RETRY] : []
  if (identity.kind === 'unverifiable')
    return {
      kind: 'done',
      assessed: shapeAssessment(snapshot, {
        reasons: [identity.reason, ...unfinished, ...uses.reasons],
        nextActions: [...doNotRetry, clear(reservation.taskId)],
      }),
    }
  if (unfinished.length > 0)
    return {
      kind: 'done',
      assessed: shapeAssessment(snapshot, {
        reasons: [...unfinished, ...uses.reasons],
        nextActions: [...doNotRetry, clear(reservation.taskId)],
      }),
    }
  if (identity.kind === 'absent')
    return {
      kind: 'done',
      assessed: shapeAssessment(snapshot, {
        reasons: [`The managed worktree directory is absent: ${workspace.path}`, ...uses.reasons],
        nextActions: [clear(reservation.taskId)],
      }),
    }
  if (workspace.origin === 'pre-existing') {
    if (uses.inUse)
      return {
        kind: 'done',
        assessed: shapeAssessment(snapshot, {
          reasons: uses.reasons,
          nextActions: uses.nextActions,
        }),
      }
    if (factsBase.releaseReview) {
      const completion = decideCompletion(factsBase)
      return {
        kind: 'done',
        assessed: shapeAssessment(snapshot, {
          reasons: [
            ...uses.reasons,
            'Releasing a pre-existing checkout keeps its files and commits untouched.',
            completion.reason,
          ],
          nextActions: retainedActions(completion, reservation.taskId),
          residual: residualOf(undefined, head),
          completion,
        }),
      }
    }
    return { kind: 'pre-existing', snapshot }
  }
  if (context.forSweep === true && uses.inUse) {
    let branch: string | undefined
    try {
      branch = symbolicBranch(workspace.path, workspace.gitAdminPath)
    } catch {
      branch = undefined
    }
    return {
      kind: 'done',
      assessed: shapeAssessment(snapshot, {
        reasons: uses.reasons,
        nextActions: uses.nextActions,
        completion: decideCompletion({ ...factsBase, branch }),
      }),
    }
  }
  const override = getTask(db, reservation.taskId)?.target
  return { kind: 'managed', snapshot, override }
}

const completePreparedStageAsync = async (
  prepared: PreparedStage,
  context: AssessmentContext
): Promise<Assessed | StagedManaged> => {
  if (prepared.kind === 'done') return prepared.assessed
  const { snapshot } = prepared
  const { workspace, head, allocation, uses, reservation } = snapshot
  if (prepared.kind === 'pre-existing') {
    try {
      const residue = await readPreExistingResidueAsync(workspace.path)
      return finalizePreExistingAssessment(snapshot, residue)
    } catch (cause) {
      return finalizePreExistingAssessment(snapshot, undefined, cause)
    }
  }
  try {
    const branch = symbolicBranch(workspace.path, workspace.gitAdminPath)
    const [ownCommits, inventory] = await Promise.all([
      ownCommitsOfAsync(
        workspace.commonPath,
        workspace.path,
        head,
        allocation.base,
        context.gitCache
      ),
      readInventoryAsync(workspace.path, head),
    ])
    const evidence = verifyInventory(inventory)
    return {
      kind: 'staged-managed',
      snapshot,
      override: prepared.override,
      branch,
      ownCommits,
      evidence,
    }
  } catch (cause) {
    return shapeAssessment(snapshot, {
      reasons: [...uses.reasons, `Evidence could not be read: ${errorText(cause)}`],
      nextActions: [
        instruction('Fix the reported read failure and check again.'),
        clear(reservation.taskId),
      ],
    })
  }
}

export const assessWorkspaceAsync = async (
  authority: WorkspaceAuthority,
  repo: WorkspaceId,
  workspaceId: WorkspaceId,
  readers: EvidenceReaders,
  context: AssessmentContext,
  siblings: () => Siblings
): Promise<Assessed | undefined> => {
  const prepared = inDb(authority, repo, db => {
    const workspace = getWorkspace(db, workspaceId)
    const reservation = getReservation(db, workspaceId)
    if (workspace === undefined || reservation === undefined) return undefined
    return prepareWorkspaceStage(authority, db, repo, reservation, workspace, context)
  })
  if (prepared === undefined) return undefined
  const staged = await completePreparedStageAsync(prepared, context)
  return isStagedManaged(staged)
    ? evaluateManagedIntegration(staged, readers, context, siblings)
    : staged
}

const siblingAt = (
  db: DatabaseSync,
  workspace: WorkspaceRecord,
  head: string,
  gitCache?: GitObservationCache
): Sibling => {
  const own = ownCommitsOf(
    workspace.commonPath,
    workspace.commonPath,
    head,
    allocationOf(db, workspace).base,
    gitCache
  )
  if (own === undefined)
    return {
      kind: 'unknown',
      reason: `Dev could not verify new commits in checkout ${workspace.id}, so it did not search its PRs.`,
    }
  return own ? { kind: 'seed', head } : NO_SIBLING
}

const liveSibling = (
  authority: WorkspaceAuthority,
  db: DatabaseSync,
  workspace: WorkspaceRecord,
  cache?: Map<WorkspaceId, Identity>,
  gitCache?: GitObservationCache
): Sibling => {
  if (workspace.origin !== 'managed') return NO_SIBLING
  const cached = cache?.get(workspace.id)
  if (cached !== undefined) {
    if (cached.kind === 'verified')
      return cached.git.head.length > 0
        ? siblingAt(db, workspace, cached.git.head, gitCache)
        : NO_SIBLING
    return {
      kind: 'unknown',
      reason: `Could not read HEAD of checkout ${workspace.id}; dev skipped its PRs: ${cached.kind === 'unverifiable' ? cached.reason : `The managed worktree directory is absent: ${workspace.path}`}`,
    }
  }
  let validated: ReturnType<typeof validateWorkspace>
  try {
    validated = validateWorkspace(authority, workspace)
    cache?.set(workspace.id, { kind: 'verified', git: validated })
  } catch (cause) {
    return {
      kind: 'unknown',
      reason: `Could not read HEAD of checkout ${workspace.id}; dev skipped its PRs: ${errorText(cause)}`,
    }
  }
  const { head } = validated
  if (head.length > 0) gitCache?.markCommitPresent(workspace.commonPath, head)
  return head.length > 0 ? siblingAt(db, workspace, head, gitCache) : NO_SIBLING
}

const removedSiblings = (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId,
  gitCache?: GitObservationCache
): readonly Sibling[] => {
  const indexed = authority.repositoriesForTask(taskId)
  const repositories =
    indexed.length > 0 ? indexed : authority.listRepositories().map(repository => repository.id)
  return repositories.flatMap(repositoryId =>
    inDb(authority, repositoryId, db =>
      confirmedReleases(db, taskId).flatMap(operation => {
        if (operation.effect !== 'remove-worktree' || operation.head === undefined) return []
        const workspace = getWorkspace(db, operation.workspaceId)
        return workspace?.origin === 'managed'
          ? [siblingAt(db, workspace, operation.head, gitCache)]
          : []
      })
    )
  )
}

const createTaskSiblingLookup = (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId,
  loadEntries: () => ReturnType<typeof taskWorkspaces>,
  validatedWorkspaces?: Map<WorkspaceId, Identity>,
  gitCache?: GitObservationCache
): TaskSiblingLookup => {
  let entries: ReturnType<typeof taskWorkspaces> | undefined
  const liveCache = new Map<WorkspaceId, Sibling>()
  let removed: readonly Sibling[] | undefined
  return {
    headsFor: workspaceId => {
      entries ??= loadEntries()
      const siblings: Sibling[] = []
      for (const { repo, workspace } of entries) {
        if (workspace.id === workspaceId) continue
        let sibling = liveCache.get(workspace.id)
        if (sibling === undefined) {
          sibling = inDb(authority, repo, db =>
            liveSibling(authority, db, workspace, validatedWorkspaces, gitCache)
          )
          liveCache.set(workspace.id, sibling)
        }
        siblings.push(sibling)
      }
      removed ??= removedSiblings(authority, taskId, gitCache)
      siblings.push(...removed)
      return {
        heads: [
          ...new Set(siblings.flatMap(sibling => (sibling.kind === 'seed' ? [sibling.head] : []))),
        ],
        unknown: siblings.flatMap(sibling => (sibling.kind === 'unknown' ? [sibling.reason] : [])),
      }
    },
  }
}

export const taskSiblings = (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId,
  loadEntries: () => ReturnType<typeof taskWorkspaces>,
  context: AssessmentContext
): TaskSiblingLookup => {
  const swept = context.sweptSiblings?.get(taskId)
  if (swept !== undefined) return swept
  const lookup = createTaskSiblingLookup(
    authority,
    taskId,
    loadEntries,
    context.validatedWorkspaces,
    context.gitCache
  )
  context.sweptSiblings?.set(taskId, lookup)
  return lookup
}

export const prefetchEvidence = (
  readers: EvidenceReaders,
  target: TaskTarget | undefined
): Promise<unknown> => {
  const { github } = readers
  if (
    target?.kind !== 'github' ||
    target.pullRequest === undefined ||
    github.prefetchPullRequestEvidence === undefined
  )
    return Promise.resolve()
  try {
    return github
      .prefetchPullRequestEvidence(target.repository, target.ref, target.pullRequest)
      .catch(() => undefined)
  } catch {
    return Promise.resolve()
  }
}

export const assessTaskAtClose = (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId,
  readers: EvidenceReaders,
  context: AssessmentContext
): Promise<readonly Assessed[]> => {
  const entries = taskWorkspaces(authority, taskId)
  const siblingsLookup = taskSiblings(authority, taskId, () => entries, context)
  return mapBounded(entries, READ_CONCURRENCY, async ({ repo, reservation, workspace }) => {
    const { evidence, prepared } = inDb(authority, repo, db => ({
      evidence: prefetchEvidence(readers, getTask(db, reservation.taskId)?.target),
      prepared: prepareWorkspaceStage(authority, db, repo, reservation, workspace, context),
    }))
    const staged = await completePreparedStageAsync(prepared, context)
    if (!isStagedManaged(staged)) return staged
    await evidence
    return evaluateManagedIntegration(staged, readers, context, () =>
      siblingsLookup.headsFor(workspace.id)
    )
  })
}

export const checkTask = async (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId,
  readers: EvidenceReaders,
  own?: OwnConversation
): Promise<readonly WorkspaceAssessment[]> => {
  if (authority.existingNamespaceId() === undefined) return []
  const assessed = await assessTaskAtClose(authority, taskId, readers, {
    ...AT_QUIT,
    ...(own === undefined ? {} : { own }),
    gitCache: createGitObservationCache(),
  })
  return assessed.map(({ assessment }) => assessment)
}
