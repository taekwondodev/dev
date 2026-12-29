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
  WorkspaceAssessment,
  WorkspaceId,
} from '../domain.ts'
import {
  createGitObservationCache,
  readInventoryAsync,
  readPreExistingResidueAsync,
  verifyInventory,
  type CheckoutResidue,
  type GitObservationCache,
  type Inventory,
  type InventoryVerdict,
} from '../evidence/inventory.ts'
import {
  ancestryAsync,
  isShallowRepository,
  localOriginHead,
  resolveLocalRef,
  symbolicBranch,
  type GitWorkspace,
} from '../git.ts'
import { abandonedUseIds, sampledPaths } from '../inspect.ts'
import {
  checkoutUseStage,
  executionLabel,
  instruction,
  pendingStage,
  releaseNext,
} from '../labels.ts'
import {
  getBindingRows,
  getOperation,
  getReservation,
  getUseRows,
  getWorkspace,
  isActiveUse,
  isUnresolvedRelease,
  openOperations,
  type ReservationRecord,
  type UseRecord,
  type WorkspaceRecord,
} from '../records.ts'
import { conversationIdentity, conversationPresent } from '../runtime-coordination.ts'
import { observeAbsence } from './disposal.ts'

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

export interface AssessmentContext {
  readonly moment: SweepMoment
  readonly forSweep?: boolean
  readonly own?: OwnConversation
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
  | { readonly kind: 'managed'; readonly snapshot: PreparedSnapshot }

interface StagedManaged {
  readonly kind: 'staged-managed'
  readonly snapshot: PreparedSnapshot
  readonly branch: string | undefined
  readonly ownCommits: boolean | undefined
  readonly evidence: InventoryVerdict
}

type LocalTarget =
  | {
      readonly source: 'origin-remote' | 'local-branch'
      readonly ref: string
      readonly tip: string
      readonly description: string
    }
  | { readonly source: 'none'; readonly description: string }

const AT_QUIT: AssessmentContext = { moment: 'quit' }
const READ_CONCURRENCY = Math.max(1, Math.min(6, availableParallelism()))

const short = (sha: string | undefined): string => (sha === undefined ? '(none)' : sha.slice(0, 12))

const deriveLocalTarget = (
  checkout: string,
  commonPath: string,
  branch: string | undefined,
  cache?: GitObservationCache
): LocalTarget => {
  const originHead =
    cache === undefined
      ? localOriginHead(checkout, commonPath)
      : cache.originHead(commonPath, checkout)
  const resolveRef = (ref: string): string | undefined => {
    if (cache !== undefined) return cache.localRef(commonPath, checkout, ref)
    try {
      return resolveLocalRef(checkout, ref, commonPath)
    } catch {
      return undefined
    }
  }
  const remoteCandidates = [
    ...(originHead === undefined ? [] : [originHead]),
    'refs/remotes/origin/main',
    'refs/remotes/origin/master',
  ]
  const seen = new Set<string>()
  for (const ref of remoteCandidates) {
    if (seen.has(ref)) continue
    seen.add(ref)
    const tip = resolveRef(ref)
    if (tip !== undefined) {
      const label = ref.replace(/^refs\/remotes\//, '')
      return {
        source: 'origin-remote',
        ref: label,
        tip,
        description: `Local remote-tracking branch ${label} (${tip.slice(0, 12)})`,
      }
    }
  }
  for (const localRef of ['refs/heads/main', 'refs/heads/master']) {
    if (branch === localRef) continue
    const tip = resolveRef(localRef)
    if (tip !== undefined) {
      const label = localRef.replace(/^refs\/heads\//, '')
      return {
        source: 'local-branch',
        ref: label,
        tip,
        description: `Local branch ${label} (${tip.slice(0, 12)})`,
      }
    }
  }
  return {
    source: 'none',
    description:
      'No local destination branch (origin/HEAD, origin/main, origin/master, main, or master) found.',
  }
}

const evaluateHeadInTipAsync = async (
  checkout: string,
  commonPath: string,
  head: string | undefined,
  target: LocalTarget,
  cache?: GitObservationCache
): Promise<IntegrationFacts> => {
  if (target.source === 'none') return integrationUnknown(target.description)
  if (head === undefined)
    return integrationUnknown(
      'The worktree has no HEAD commit to check against the destination branch.'
    )
  const shallow =
    cache === undefined
      ? isShallowRepository(checkout, commonPath)
      : cache.isShallow(commonPath, checkout)
  if (shallow) return integrationUnknown('Shallow Git history cannot prove ancestry locally.')
  const relation =
    cache === undefined
      ? await ancestryAsync(checkout, head, target.tip)
      : await cache.ancestryAsync(commonPath, checkout, head, target.tip)
  if (relation === 'ancestor')
    return {
      headInTip: {
        kind: 'yes',
        reason: `HEAD ${short(head)} is in ${target.ref} (${short(target.tip)}).`,
      },
    }
  if (relation === 'not-ancestor')
    return {
      headInTip: {
        kind: 'no',
        reason: `HEAD ${short(head)} is not in ${target.ref} (${short(target.tip)}).`,
      },
    }
  return integrationUnknown(`Could not check ancestry against ${target.ref}: ${relation.error}`)
}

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
    nextActions.push(
      taskId === undefined
        ? instruction(
            'Do not retry those operations. Once nothing ended sessions started still works here, quit dev in this repository to clear their records.'
          )
        : releaseNext(taskId, 'Do not retry those operations.')
    )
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

const evaluateManagedIntegrationAsync = async (
  staged: StagedManaged,
  context: AssessmentContext
): Promise<Assessed> => {
  const { snapshot, branch, ownCommits, evidence } = staged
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
    const derived = deriveLocalTarget(
      workspace.path,
      workspace.commonPath,
      branch,
      context.gitCache
    )
    target = { source: derived.source, description: derived.description }
    if (!branchWithoutCommits)
      integration = await evaluateHeadInTipAsync(
        workspace.path,
        workspace.commonPath,
        head,
        derived,
        context.gitCache
      )
  } else {
    target = uses.inUse
      ? {
          source: 'not-assessed',
          description: 'Dev checks the destination branch once the checkout is idle.',
        }
      : {
          source: 'not-needed',
          description: 'No changes or commits to land; no destination needed.',
        }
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
  const abandonedIds = new Set(abandoned)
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
      live: uses.live.filter(use => !unknownIds.has(use.id) && !abandonedIds.has(use.id)).length,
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
  return { kind: 'managed', snapshot }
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
  context: AssessmentContext
): Promise<Assessed | undefined> => {
  const prepared = inDb(authority, repo, db => {
    const workspace = getWorkspace(db, workspaceId)
    const reservation = getReservation(db, workspaceId)
    if (workspace === undefined || reservation === undefined) return undefined
    return prepareWorkspaceStage(authority, db, repo, reservation, workspace, context)
  })
  if (prepared === undefined) return undefined
  const staged = await completePreparedStageAsync(prepared, context)
  return isStagedManaged(staged) ? evaluateManagedIntegrationAsync(staged, context) : staged
}

export const assessTaskAtClose = (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId,
  context: AssessmentContext
): Promise<readonly Assessed[]> => {
  const entries = taskWorkspaces(authority, taskId)
  return mapBounded(entries, READ_CONCURRENCY, async ({ repo, reservation, workspace }) => {
    const prepared = inDb(authority, repo, db =>
      prepareWorkspaceStage(authority, db, repo, reservation, workspace, context)
    )
    const staged = await completePreparedStageAsync(prepared, context)
    return isStagedManaged(staged) ? evaluateManagedIntegrationAsync(staged, context) : staged
  })
}

export const checkTask = async (
  authority: WorkspaceAuthority,
  taskId: WorkspaceId,
  own?: OwnConversation
): Promise<readonly WorkspaceAssessment[]> => {
  if (authority.existingNamespaceId() === undefined) return []
  const assessed = await assessTaskAtClose(authority, taskId, {
    ...AT_QUIT,
    ...(own === undefined ? {} : { own }),
    gitCache: createGitObservationCache(),
  })
  return assessed.map(({ assessment }) => assessment)
}
