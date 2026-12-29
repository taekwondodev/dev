import type {
  AllocationReason,
  CompletionVerdict,
  FinishedRule,
  NextAction,
  RetainedReason,
  SweepMoment,
  SweepOutcome,
  WorkspaceOrigin,
  WorkspaceRole,
} from './domain.ts'
import { CHECKOUT_CONTENTS_UNREADABLE, instruction, releaseNext } from './labels.ts'

export type Proof =
  | { readonly kind: 'yes'; readonly reason: string }
  | { readonly kind: 'no'; readonly reason: string }
  | { readonly kind: 'unknown'; readonly reason: string }

export interface IntegrationFacts {
  readonly headInTip: Proof
}

export const DO_NOT_RETRY = instruction('Do not retry it.')

export const clear = (taskId: string): NextAction =>
  releaseNext(taskId, 'Release it only if the task is no longer needed.')

const DELIVER = [
  instruction(
    'Land the commits into the destination branch for cleanup. Only the user can release it.'
  ),
]

export const RETAINED: Record<
  RetainedReason,
  {
    readonly sweep: SweepOutcome
    readonly actions: (taskId: string) => readonly NextAction[]
  }
> = {
  'identity-unverifiable': { sweep: 'retained', actions: taskId => [clear(taskId)] },
  'transition-unresolved': {
    sweep: 'retained',
    actions: taskId => [DO_NOT_RETRY, clear(taskId)],
  },
  'release-review': { sweep: 'review-required', actions: taskId => [clear(taskId)] },
  'use-unknown': { sweep: 'retained', actions: () => [] },
  'use-abandoned': { sweep: 'retained', actions: () => [] },
  'use-live': { sweep: 'retained', actions: () => [] },
  'directory-missing': { sweep: 'retained', actions: taskId => [clear(taskId)] },
  'residue-unreadable': {
    sweep: 'retained',
    actions: taskId => [instruction('Fix the read error before cleanup.'), clear(taskId)],
  },
  'evidence-blocked': {
    sweep: 'retained',
    actions: taskId => [
      instruction(
        'Resolve each blocker (resolve the conflict, or remove the nested repository or the files in the submodule directory), then check again.'
      ),
      clear(taskId),
    ],
  },
  'checkout-modified': {
    sweep: 'retained',
    actions: () => [
      instruction(
        'Commit or clean the checkout. At quit, dev frees clean checkouts for other work.'
      ),
    ],
  },
  'no-commits': { sweep: 'retained', actions: () => DELIVER },
  'integration-unknown': {
    sweep: 'retained',
    actions: taskId => [
      instruction(
        'Fetch or update the local destination branch, or release the task manually. Dev never fetches or uploads.'
      ),
      clear(taskId),
    ],
  },
  'not-integrated': { sweep: 'retained', actions: () => DELIVER },
}

export const integrationUnknown = (reason: string): IntegrationFacts => ({
  headInTip: { kind: 'unknown', reason },
})

export interface Residue {
  readonly tracked: number
  readonly untracked: number
}

export interface CompletionFacts {
  readonly moment: SweepMoment
  readonly origin: WorkspaceOrigin
  readonly allocation: AllocationReason | undefined
  readonly identity: 'verified' | 'absent' | 'unverifiable'
  readonly transitionUnresolved: boolean
  readonly releaseReview: boolean
  readonly uses: {
    readonly unknown: number
    readonly abandoned: number
    readonly live: number
    readonly conversations: number
  }
  readonly attemptsQuiescent: boolean
  readonly branch: string | undefined
  readonly residue: Residue | undefined
  readonly evidenceBlockers: readonly string[]
  readonly ownCommits: boolean | undefined
  readonly integration: IntegrationFacts
}

export const roleOf = (
  facts: Pick<CompletionFacts, 'origin' | 'branch' | 'allocation'>
): WorkspaceRole => {
  if (facts.origin === 'pre-existing') return 'pre-existing'
  if (facts.branch !== undefined) return 'branch'
  return facts.allocation === 'delegated-writer' ? 'agent' : 'detached'
}

export const branchName = (ref: string): string => ref.replace(/^refs\/heads\//, '')

const isClean = (residue: Residue): boolean => residue.tracked === 0 && residue.untracked === 0

export const needsIntegration = (residue: Residue, ownCommits: boolean | undefined): boolean =>
  !isClean(residue) || ownCommits !== false

export const decideCompletion = (facts: CompletionFacts): CompletionVerdict => {
  const role = roleOf(facts)
  const retain = (retained: RetainedReason, reason: string): CompletionVerdict => ({
    kind: 'retained',
    role,
    retained,
    reason,
  })
  const finish = (rule: FinishedRule, reason: string): CompletionVerdict => ({
    kind: 'finished',
    role,
    rule,
    reason,
  })
  const { integration } = facts

  if (facts.identity === 'unverifiable')
    return retain('identity-unverifiable', 'The checkout identity cannot be verified.')
  if (facts.transitionUnresolved)
    return retain(
      'transition-unresolved',
      'An earlier worktree creation or checkout switch may be unfinished.'
    )
  if (facts.releaseReview)
    return retain(
      'release-review',
      'An earlier release did not finish; dev workspace release completes it.'
    )
  if (facts.uses.unknown > 0)
    return retain('use-unknown', `Dev cannot confirm ${facts.uses.unknown} operations stopped.`)
  if (facts.uses.abandoned > 0)
    return retain(
      'use-abandoned',
      `Closed sessions may still have ${facts.uses.abandoned} operations running.`
    )
  if (facts.uses.live > 0)
    return retain('use-live', `Dev sessions still use this checkout (${facts.uses.live}).`)
  if (facts.uses.conversations > 0)
    return retain('use-live', `${facts.uses.conversations} open conversations use this checkout.`)
  if (!facts.attemptsQuiescent)
    return retain('use-live', 'A run using this checkout may still be active.')

  if (facts.origin === 'pre-existing') {
    if (facts.residue === undefined)
      return retain('residue-unreadable', CHECKOUT_CONTENTS_UNREADABLE)
    if (!isClean(facts.residue))
      return retain(
        'checkout-modified',
        `The checkout has ${facts.residue.tracked} tracked change(s) and ${facts.residue.untracked} untracked file(s). Dev only frees clean checkouts automatically.`
      )
    return finish('clean-checkout', 'Clean checkout; free for other work. Files and commits stay.')
  }

  if (facts.identity === 'absent')
    return retain(
      'directory-missing',
      'The worktree directory is gone; dev workspace release records the absence.'
    )
  if (facts.residue === undefined)
    return retain('residue-unreadable', 'The worktree contents could not be read.')
  if (facts.evidenceBlockers.length > 0)
    return retain(
      'evidence-blocked',
      [
        ...facts.evidenceBlockers,
        ...(facts.ownCommits !== false && integration.headInTip.kind !== 'yes'
          ? [
              `Branch HEAD is not confirmed in the destination branch: ${integration.headInTip.reason}`,
            ]
          : []),
      ].join(' ')
    )

  const clean = isClean(facts.residue)
  if (
    !needsIntegration(facts.residue, facts.ownCommits) ||
    (clean && role !== 'branch' && integration.headInTip.kind === 'yes')
  )
    return finish(
      'nothing-left',
      'No tracked edits, untracked non-ignored files or commits to land. Ignored files do not block cleanup.'
    )

  if (role === 'branch') {
    if (facts.ownCommits === false)
      return retain(
        'no-commits',
        `Branch ${branchName(facts.branch ?? '')} has no new commits to deliver its remaining changes.`
      )
    if (facts.ownCommits === undefined)
      return retain('integration-unknown', 'Could not verify commits after the starting commit.')
    const { tracked, untracked } = facts.residue
    if (integration.headInTip.kind === 'yes')
      return tracked + untracked === 0
        ? finish('branch-in-target', integration.headInTip.reason)
        : retain(
            'not-integrated',
            `The branch HEAD is in the destination branch, but ${tracked} uncommitted tracked change(s) and ${untracked} untracked file(s) are not.`
          )
    if (integration.headInTip.kind === 'unknown')
      return retain(
        'integration-unknown',
        `Delivery of the branch HEAD cannot be confirmed locally: ${integration.headInTip.reason}`
      )
    return retain(
      'not-integrated',
      `Branch HEAD is not in the destination branch: ${integration.headInTip.reason}`
    )
  }

  if (clean && integration.headInTip.kind === 'unknown')
    return retain(
      'integration-unknown',
      `Could not confirm delivery of new commits: ${integration.headInTip.reason}`
    )
  if (clean)
    return retain(
      'not-integrated',
      `New commits are not in the destination branch: ${integration.headInTip.reason}`
    )
  const dirtyReason =
    role === 'agent'
      ? 'This delegated worktree still has uncommitted changes or unmerged commits.'
      : 'This detached worktree still has changes or commits to deliver.'
  return retain('not-integrated', dirtyReason)
}
