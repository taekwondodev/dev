import assert from 'node:assert/strict'
import {
  decideCompletion,
  type CompletionFacts,
  type IntegrationFacts,
  type Proof,
} from '../../src/workspace/completion.ts'
import type { CompletionVerdict } from '../../src/workspace/domain.ts'
import { makeClaims } from './workspace-check-support.ts'
import { checkoutFacts, managedFacts, verdictName } from './workspace-completion-fixtures.ts'

const { claim, passed } = makeClaims()

const yes = (reason: string): Proof => ({ kind: 'yes', reason })
const no = (reason: string): Proof => ({ kind: 'no', reason })
const unknown = (reason: string): Proof => ({ kind: 'unknown', reason })
const integration = (headInTip: Proof): IntegrationFacts => ({ headInTip })
const managed = managedFacts
const checkout = checkoutFacts

interface Row {
  readonly name: string
  readonly facts: CompletionFacts
  readonly expected: string
  readonly role: CompletionVerdict['role']
  readonly mentions?: readonly string[]
}

const rows: readonly Row[] = [
  {
    name: 'a clean branch worktree whose HEAD is in the local destination branch finishes as branch-in-target',
    facts: managed({
      allocation: 'explicit-isolation',
      branch: 'refs/heads/feat/local',
      residue: { tracked: 0, untracked: 0 },
      ownCommits: true,
      integration: integration(yes('HEAD abcdef123456 is in origin/main (999999999999).')),
    }),
    expected: 'branch-in-target',
    role: 'branch',
    mentions: ['origin/main'],
  },
  {
    name: 'a dirty branch worktree whose HEAD is in the destination branch is retained as not-integrated',
    facts: managed({
      allocation: 'explicit-isolation',
      branch: 'refs/heads/feat/local',
      residue: { tracked: 2, untracked: 1 },
      ownCommits: true,
      integration: integration(yes('HEAD abcdef123456 is in origin/main (999999999999).')),
    }),
    expected: 'retained:not-integrated',
    role: 'branch',
    mentions: ['2 uncommitted tracked'],
  },
  {
    name: 'a clean branch worktree whose HEAD is not in the destination branch is retained as not-integrated',
    facts: managed({
      allocation: 'explicit-isolation',
      branch: 'refs/heads/feat/unmerged',
      residue: { tracked: 0, untracked: 0 },
      ownCommits: true,
      integration: integration(no('HEAD abcdef123456 is not in origin/main (999999999999).')),
    }),
    expected: 'retained:not-integrated',
    role: 'branch',
  },
  {
    name: 'a clean branch worktree whose local integration cannot be determined is retained as integration-unknown',
    facts: managed({
      allocation: 'explicit-isolation',
      branch: 'refs/heads/feat/shallow',
      residue: { tracked: 0, untracked: 0 },
      ownCommits: true,
      integration: integration(unknown('Shallow Git history cannot prove ancestry locally.')),
    }),
    expected: 'retained:integration-unknown',
    role: 'branch',
  },
  {
    name: 'a dirty branch worktree with no own commits is retained as no-commits',
    facts: managed({
      allocation: 'explicit-isolation',
      branch: 'refs/heads/feat/dirty-no-commits',
      residue: { tracked: 1, untracked: 0 },
      ownCommits: false,
    }),
    expected: 'retained:no-commits',
    role: 'branch',
  },
  {
    name: 'a clean detached or delegated worktree with no own commits finishes as nothing-left',
    facts: managed({ allocation: 'checkout-contention' }),
    expected: 'nothing-left',
    role: 'detached',
  },
  {
    name: 'a clean delegated worktree whose own commits are in the local destination branch finishes as nothing-left',
    facts: managed({
      ownCommits: true,
      integration: integration(yes('HEAD abcdef123456 is in origin/main (999999999999).')),
    }),
    expected: 'nothing-left',
    role: 'agent',
  },
  {
    name: 'a dirty delegated worktree is retained as not-integrated',
    facts: managed({
      residue: { tracked: 1, untracked: 0 },
      ownCommits: false,
    }),
    expected: 'retained:not-integrated',
    role: 'agent',
  },
  {
    name: 'a clean pre-existing checkout at quit finishes as clean-checkout',
    facts: checkout({ residue: { tracked: 0, untracked: 0 } }),
    expected: 'clean-checkout',
    role: 'pre-existing',
  },
  {
    name: 'a dirty pre-existing checkout at quit is retained as checkout-modified',
    facts: checkout({ residue: { tracked: 1, untracked: 2 } }),
    expected: 'retained:checkout-modified',
    role: 'pre-existing',
  },
  {
    name: 'an unverifiable identity is retained as identity-unverifiable',
    facts: managed({ identity: 'unverifiable' }),
    expected: 'retained:identity-unverifiable',
    role: 'agent',
  },
  {
    name: 'a missing managed worktree directory is retained as directory-missing',
    facts: managed({ identity: 'absent' }),
    expected: 'retained:directory-missing',
    role: 'agent',
  },
  {
    name: 'an unresolved transition is retained as transition-unresolved',
    facts: managed({ transitionUnresolved: true }),
    expected: 'retained:transition-unresolved',
    role: 'agent',
  },
  {
    name: 'an unfinished release is retained as release-review',
    facts: managed({ releaseReview: true }),
    expected: 'retained:release-review',
    role: 'agent',
  },
  {
    name: 'unknown uses retain as use-unknown',
    facts: managed({ uses: { unknown: 1, abandoned: 0, live: 0, conversations: 0 } }),
    expected: 'retained:use-unknown',
    role: 'agent',
  },
  {
    name: 'abandoned uses retain as use-abandoned',
    facts: managed({ uses: { unknown: 0, abandoned: 1, live: 0, conversations: 0 } }),
    expected: 'retained:use-abandoned',
    role: 'agent',
  },
  {
    name: 'live uses retain as use-live',
    facts: managed({ uses: { unknown: 0, abandoned: 0, live: 1, conversations: 0 } }),
    expected: 'retained:use-live',
    role: 'agent',
  },
  {
    name: 'unreadable residue retains as residue-unreadable',
    facts: managed({ residue: undefined }),
    expected: 'retained:residue-unreadable',
    role: 'agent',
  },
  {
    name: 'an inventory blocker retains an otherwise finished worktree as evidence-blocked, naming the blocker',
    facts: managed({ evidenceBlockers: ['Unresolved conflict: file.txt'] }),
    expected: 'retained:evidence-blocked',
    role: 'agent',
    mentions: ['Unresolved conflict: file.txt'],
  },
  {
    name: 'an inventory blocker retains an integrated branch worktree as evidence-blocked',
    facts: managed({
      allocation: 'explicit-isolation',
      branch: 'refs/heads/feature',
      ownCommits: true,
      evidenceBlockers: ['Nested Git repository blocks cleanup: vendor/'],
      integration: integration(yes('HEAD abcdef123456 is in origin/main (999999999999).')),
    }),
    expected: 'retained:evidence-blocked',
    role: 'branch',
  },
  {
    name: 'an inventory blocker on a branch with undelivered commits also names the undelivered HEAD, so a release prompt does not hide unmerged work',
    facts: managed({
      allocation: 'explicit-isolation',
      branch: 'refs/heads/feature',
      ownCommits: true,
      evidenceBlockers: ['Nested Git repository blocks cleanup: vendor/'],
      integration: integration(no('HEAD abcdef123456 is not in origin/main.')),
    }),
    expected: 'retained:evidence-blocked',
    role: 'branch',
    mentions: [
      'Nested Git repository blocks cleanup: vendor/',
      'HEAD abcdef123456 is not in origin/main.',
    ],
  },
]

for (const row of rows) {
  await claim(row.name, () => {
    const verdict = decideCompletion(row.facts)
    assert.equal(verdictName(verdict), row.expected, verdict.reason)
    assert.equal(verdict.role, row.role)
    for (const expectedText of row.mentions ?? [])
      assert.ok(verdict.reason.includes(expectedText), verdict.reason)
  })
}

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
