import * as DateTime from 'effect/DateTime'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { errorText } from '../../core/error-text.ts'
import {
  branchName,
  integrationUnknown,
  type IntegrationFacts,
  type Proof,
  type PullRequestFact,
  type PullRequestSeed,
} from '../completion.ts'
import {
  TaskTargetSchema,
  type TargetView,
  type TaskTarget,
  type WorkspaceRole,
} from '../domain.ts'
import {
  ancestry,
  branchPushRef,
  hasCommit,
  hasCommits,
  isShallowRepository,
  remoteHead,
  remoteTip,
  remoteUrl,
  remoteUrls,
  resolveLocalRef,
  type Ancestry,
} from '../git.ts'
import { isUnavailable, type GitHubPullRequest, type GitHubReader } from './github-reader.ts'
import type { GitObservationCache } from './inventory.ts'

const short = (sha: string): string => sha.slice(0, 12)
const yes = (reason: string): Proof => ({ kind: 'yes', reason })
const no = (reason: string): Proof => ({ kind: 'no', reason })
const unknownProof = (reason: string): Proof => ({ kind: 'unknown', reason })

const GITHUB_REMOTE =
  /^(?:git@github\.com:|ssh:\/\/git@github\.com(?::\d+)?\/|https:\/\/(?:[^/@\s]+@)?github\.com\/|git:\/\/github\.com\/)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/
const githubRepositoryOf = (url: string): string | undefined => GITHUB_REMOTE.exec(url)?.[1]

export type DerivedTarget = (
  | {
      readonly source: 'override' | 'origin-github' | 'origin-remote'
      readonly target: TaskTarget
    }
  | { readonly source: 'none'; readonly reason: string }
) & { readonly ignored?: string }

const decodeTarget = Schema.decodeUnknownOption(TaskTargetSchema)
const none = (reason: string): DerivedTarget => ({ source: 'none', reason })

const targetText = (target: TaskTarget): string => {
  switch (target.kind) {
    case 'local':
      return `local ${target.ref}`
    case 'remote':
      return `${target.remote} ${target.ref}`
    case 'github':
      return `${target.repository} ${target.ref}`
  }
}

const originTarget = (
  reader: GitHubReader,
  checkout: string,
  commonPath?: string,
  cache?: GitObservationCache
): DerivedTarget => {
  let url: string | undefined
  try {
    url =
      cache !== undefined && commonPath !== undefined
        ? cache.remoteUrl(commonPath, checkout, 'origin')
        : remoteUrl(checkout, 'origin', commonPath)
  } catch (cause) {
    return none(`The origin remote could not be read: ${errorText(cause)}`)
  }
  if (url === undefined)
    return none(
      'No destination branch: none is recorded for the task and the repository has no origin remote.'
    )
  const repository = githubRepositoryOf(url)
  let candidate: unknown
  if (repository === undefined) {
    const head = remoteHead(checkout, 'origin')
    if (head === 'missing') return none('The origin remote reports no HEAD branch.')
    if ('error' in head) return none(`The origin remote HEAD could not be read: ${head.error}`)
    candidate = { kind: 'remote', remote: 'origin', ref: head.ref }
  } else {
    const branch = reader.defaultBranch(repository)
    if (branch === 'missing')
      return none(`GitHub repository ${repository} of the origin remote was not found.`)
    if (isUnavailable(branch))
      return none(`The default branch of ${repository} could not be read: ${branch.unavailable}`)
    candidate = { kind: 'github', repository, ref: `refs/heads/${branch}` }
  }
  const target = decodeTarget(candidate)
  if (Option.isNone(target))
    return none(`Unsupported destination from origin: ${JSON.stringify(candidate)}`)
  return {
    source: repository === undefined ? 'origin-remote' : 'origin-github',
    target: target.value,
  }
}

const REMOTE_TRACKING = /^refs\/remotes\/([^/]+)\/(.+)$/

const namesOwnBranch = (
  checkout: string,
  override: TaskTarget,
  branchRef: string | undefined
): boolean => {
  if (branchRef === undefined) return false
  const name = branchName(branchRef)
  switch (override.kind) {
    case 'local': {
      if (override.ref === branchRef || REMOTE_TRACKING.exec(override.ref)?.[2] === name)
        return true
      const pushRef = branchPushRef(checkout, name)
      return pushRef !== undefined && override.ref === pushRef
    }
    case 'remote': {
      if (override.ref === branchRef) return true
      const pushRef = branchPushRef(checkout, name)
      const push = pushRef === undefined ? undefined : (REMOTE_TRACKING.exec(pushRef) ?? undefined)
      return (
        push !== undefined &&
        override.remote === push[1] &&
        override.ref === `refs/heads/${push[2]}`
      )
    }
    case 'github': {
      let matchesBranch = override.ref === branchRef
      if (!matchesBranch) {
        const pushRef = branchPushRef(checkout, name)
        const push =
          pushRef === undefined ? undefined : (REMOTE_TRACKING.exec(pushRef) ?? undefined)
        const pushBranch = push === undefined ? pushRef : `refs/heads/${push[2]}`
        matchesBranch = override.ref === pushBranch
      }
      if (!matchesBranch) return false
      return remoteUrls(checkout).some(url => githubRepositoryOf(url) === override.repository)
    }
  }
}

export const deriveTarget = (
  reader: GitHubReader,
  checkout: string,
  override: TaskTarget | undefined,
  branchRef: string | undefined,
  commonPath?: string,
  cache?: GitObservationCache
): DerivedTarget => {
  if (override === undefined) return originTarget(reader, checkout, commonPath, cache)
  if (!namesOwnBranch(checkout, override, branchRef))
    return { source: 'override', target: override }
  return {
    ...originTarget(reader, checkout, commonPath, cache),
    ignored: `Ignoring ${targetText(override)}: it names this worktree's own branch.`,
  }
}

const derivedView = (derived: DerivedTarget): TargetView => {
  switch (derived.source) {
    case 'none':
      return { source: 'none', description: derived.reason }
    case 'override':
      return {
        source: 'override',
        description: `${targetText(derived.target)}${derived.target.kind === 'github' && derived.target.pullRequest !== undefined ? ` (pull request #${derived.target.pullRequest})` : ''} (set for this task)`,
      }
    case 'origin-github':
      return {
        source: 'origin-github',
        description: `${targetText(derived.target)}, the default branch of the origin remote`,
      }
    case 'origin-remote':
      return {
        source: 'origin-remote',
        description: `${targetText(derived.target)}, the HEAD branch of the origin remote`,
      }
  }
}

export const describeTarget = (derived: DerivedTarget): TargetView => {
  const view = derivedView(derived)
  return derived.ignored === undefined
    ? view
    : { ...view, description: `${derived.ignored} ${view.description}` }
}

export const recordedTarget = (
  checkout: string,
  override: TaskTarget | undefined,
  branchRef: string | undefined
): TargetView | undefined =>
  override === undefined || namesOwnBranch(checkout, override, branchRef)
    ? undefined
    : describeTarget({ source: 'override', target: override })

type Tip = { readonly sha: string; readonly local: boolean } | { readonly unknown: string }
type CommitPresence = (sha: string) => boolean
type CommitPrefetch = (shas: readonly string[]) => void
type AncestryCheck = (ancestor: string, descendant: string) => Ancestry

const resolveTip = (
  reader: GitHubReader,
  checkout: string,
  target: TaskTarget,
  commitPresent: CommitPresence,
  commonPath?: string
): Tip => {
  if (target.kind === 'local') {
    const resolved = resolveLocalRef(checkout, target.ref, commonPath)
    return resolved === undefined
      ? { unknown: `The configured local ref ${target.ref} does not exist in this repository` }
      : { sha: resolved, local: true }
  }
  if (target.kind === 'remote') {
    const remote = remoteTip(checkout, target.remote, target.ref)
    if (remote === 'missing') return { unknown: `Remote ${target.remote} has no ref ${target.ref}` }
    if ('error' in remote)
      return { unknown: `Remote ${target.remote} could not be read: ${remote.error}` }
    return { sha: remote.sha, local: commitPresent(remote.sha) }
  }
  const remote = reader.refTip(target.repository, target.ref)
  if (remote === 'missing') return { unknown: `${target.repository} has no ref ${target.ref}` }
  if (isUnavailable(remote))
    return { unknown: `GitHub ref ${target.repository} ${target.ref}: ${remote.unavailable}` }
  return { sha: remote, local: commitPresent(remote) }
}

const tipAncestry = (
  reader: GitHubReader,
  target: TaskTarget,
  commit: string,
  tip: { readonly sha: string; readonly local: boolean },
  isShallow: () => boolean,
  checkAncestry: AncestryCheck
): Proof => {
  const described = targetText(target)
  if (tip.local) {
    const local = checkAncestry(commit, tip.sha)
    if (local === 'ancestor')
      return yes(
        `${short(commit)} is an ancestor of the current ${described} tip ${short(tip.sha)}`
      )
    if (typeof local !== 'string') return unknownProof(`Ancestry could not be read: ${local.error}`)
    if (isShallow())
      return unknownProof(
        `History is shallow, so a negative ancestry result for ${described} proves nothing`
      )
    return no(
      `${short(commit)} is not in the current ${described} tip ${short(tip.sha)} (complete history)`
    )
  }
  if (target.kind !== 'github')
    return unknownProof(
      `The current ${described} tip ${short(tip.sha)} is not present locally and dev fetches nothing; fetch it with Git, then check again`
    )
  const status = reader.compare(target.repository, commit, tip.sha)
  if (isUnavailable(status))
    return unknownProof(
      `GitHub comparison ${short(commit)}...${short(tip.sha)}: ${status.unavailable}`
    )
  return status === 'identical' || status === 'ahead'
    ? yes(
        `GitHub reports ${short(commit)} reachable from the current ${described} tip ${short(tip.sha)} (${status})`
      )
    : no(
        `GitHub reports ${short(commit)} ${status} relative to the current ${described} tip ${short(tip.sha)}`
      )
}

type Binding =
  | {
      readonly kind: 'bound'
      readonly label: string
      readonly mergedHead: string
      readonly mergeCommit: string
      readonly mergedAt: string | undefined
    }
  | { readonly kind: 'rejected'; readonly reason: string }
  | { readonly kind: 'unknown'; readonly reason: string }
const unbound = (reason: string): Binding => ({ kind: 'rejected', reason })
const unboundable = (reason: string): Binding => ({ kind: 'unknown', reason })

const bindPullRequest = (
  reader: GitHubReader,
  target: Extract<TaskTarget, { readonly kind: 'github' }>,
  number: number,
  tip: string,
  preloaded:
    | {
        readonly pullRequest: GitHubPullRequest
        readonly lastCommit: string | undefined
      }
    | undefined,
  commitPresent: CommitPresence,
  prefetchCommits: CommitPrefetch,
  checkAncestry: AncestryCheck,
  extraCommitsToPrefetch: readonly (string | undefined)[] = []
): Binding => {
  const label = `${target.repository}#${number}`
  const expectedSource = target.sourceRepository ?? target.repository
  const pull = preloaded?.pullRequest ?? reader.pullRequest(target.repository, number)
  if (pull === 'missing')
    return unbound(`Pull request #${number} does not exist in ${target.repository}`)
  if (isUnavailable(pull)) return unboundable(`GitHub pull request #${number}: ${pull.unavailable}`)
  if (!pull.merged) return unbound(`${label} is not merged`)
  if (pull.baseRepository !== target.repository || pull.baseRef !== branchName(target.ref))
    return unbound(
      `${label} targets ${pull.baseRepository} ${pull.baseRef}, not the agreed ${target.repository} ${branchName(target.ref)}`
    )
  if (pull.headRepository === undefined)
    return unboundable(`${label} no longer names the repository it merged from`)
  if (pull.headRepository !== expectedSource)
    return unbound(
      `${label} was merged from ${pull.headRepository}, not from the agreed source repository ${expectedSource}`
    )
  if (pull.commits > 250)
    return unboundable(`${label} has over 250 commits; dev cannot verify the merged commit`)
  const mergedHead =
    preloaded === undefined
      ? reader.pullRequestLastCommit(target.repository, number, pull.commits)
      : preloaded.lastCommit
  if (isUnavailable(mergedHead)) return unboundable(`${label} commits: ${mergedHead.unavailable}`)
  if (mergedHead === undefined) return unboundable(`${label} lists no commits`)
  if (mergedHead !== pull.headSha)
    return unboundable(
      `${label} lists ${short(mergedHead)} as its last commit but ${short(pull.headSha)} as its head; dev cannot verify the merged commit`
    )
  if (pull.mergeCommit === undefined) return unboundable(`${label} reports no merge result commit`)
  const result = pull.mergeCommit
  const toCheck = [result, tip, mergedHead]
  for (const extra of extraCommitsToPrefetch) {
    if (extra !== undefined) toCheck.push(extra)
  }
  prefetchCommits(toCheck)
  let reachable: 'ancestor' | 'not-ancestor' | undefined
  if (commitPresent(result) && commitPresent(tip)) {
    const local = checkAncestry(result, tip)
    if (typeof local === 'string') reachable = local
  }
  if (reachable === undefined) {
    const status = reader.compare(target.repository, result, tip)
    if (isUnavailable(status))
      return unboundable(`${label} merge result reachability: ${status.unavailable}`)
    reachable = status === 'identical' || status === 'ahead' ? 'ancestor' : 'not-ancestor'
  }
  if (reachable === 'not-ancestor')
    return unbound(
      `${label} merge result ${short(result)} is not reachable from the current ${target.ref} tip ${short(tip)}`
    )
  return { kind: 'bound', label, mergedHead, mergeCommit: result, mergedAt: pull.mergedAt }
}

const sourceContains = (
  label: string,
  mergedHead: string,
  commit: string,
  commitPresent: CommitPresence,
  isShallow: () => boolean,
  checkAncestry: AncestryCheck
): Proof => {
  if (commit === mergedHead) return yes(`${label} merged source is ${short(commit)} itself`)
  if (!commitPresent(mergedHead) || !commitPresent(commit))
    return unknownProof(
      `${label} source history is not locally readable; dev does not fetch to prove ancestry`
    )
  const result = checkAncestry(commit, mergedHead)
  if (typeof result !== 'string')
    return unknownProof(`${label} source ancestry could not be read: ${result.error}`)
  if (result === 'ancestor') return yes(`${label} merged source contains ${short(commit)}`)
  if (isShallow())
    return unknownProof(
      `${label} source history is shallow; negative ancestry does not prove exclusion`
    )
  return no(`${label} merged source ${short(mergedHead)} does not contain ${short(commit)}`)
}

const sourceAncestry = (
  target: Extract<TaskTarget, { readonly kind: 'github' }>,
  bound: Extract<Binding, { readonly kind: 'bound' }>,
  tip: string,
  commit: string | undefined,
  what: 'HEAD' | 'base',
  commitPresent: CommitPresence,
  isShallow: () => boolean,
  checkAncestry: AncestryCheck
): Proof => {
  const { label, mergedHead, mergeCommit } = bound
  if (commit === undefined) return no(`no saved ${what} commit`)
  const contained = sourceContains(
    label,
    mergedHead,
    commit,
    commitPresent,
    isShallow,
    checkAncestry
  )
  switch (contained.kind) {
    case 'yes':
      return yes(
        `${label} merged source ${short(mergedHead)} into ${target.repository} ${branchName(target.ref)}; this worktree's ${what} ${short(commit)} is in that source history and its result ${short(mergeCommit)} is reachable from the current tip ${short(tip)}`
      )
    case 'no':
      return no(
        `${label} merged source ${short(mergedHead)} does not descend from this worktree's ${what} ${short(commit)}`
      )
    case 'unknown':
      return contained
  }
}

const baseDescent = (
  target: Extract<TaskTarget, { readonly kind: 'github' }>,
  bound: Extract<Binding, { readonly kind: 'bound' }>,
  tip: string,
  base: string | undefined,
  allocatedAt: number | undefined,
  commitPresent: CommitPresence,
  isShallow: () => boolean,
  checkAncestry: AncestryCheck
): Proof => {
  const { label, mergedHead, mergedAt } = bound
  if (base === undefined) return no('this worktree records no base commit')
  if (mergedHead === base)
    return no(
      `${label} merged source ${short(mergedHead)} is the starting commit and includes no later work`
    )
  if (allocatedAt === undefined)
    return unknownProof('the creation time of this worktree is not recorded')
  const merged = mergedAt === undefined ? Option.none() : DateTime.make(mergedAt)
  if (Option.isNone(merged)) return unknownProof(`${label} reports no readable merge time`)
  if (DateTime.toEpochMillis(merged.value) <= allocatedAt)
    return no(`${label} was merged at ${mergedAt}, before this worktree was created`)
  return sourceAncestry(target, bound, tip, base, 'base', commitPresent, isShallow, checkAncestry)
}

export interface Siblings {
  readonly heads: readonly string[]
  readonly unknown: readonly string[]
}
export interface IntegrationInput {
  readonly target: TaskTarget
  readonly completionRole?: WorkspaceRole
  readonly clean?: boolean
  readonly skipUnusedProofs?: boolean
  readonly commonPath?: string
  readonly cache?: GitObservationCache
  readonly head: string | undefined
  readonly base: string | undefined
  readonly allocatedAt: number | undefined
  readonly siblings: Siblings
}
export interface IntegrationResult extends IntegrationFacts {
  readonly tip: string | undefined
}

const NOT_REQUIRED_BRANCH = no('Not required for branch completion')
const NOT_REQUIRED_AGENT = no('Not required for agent completion')

export const integrationFacts = (
  reader: GitHubReader,
  checkout: string,
  input: IntegrationInput
): IntegrationResult => {
  const { target, head, base, completionRole, clean, skipUnusedProofs, commonPath, cache } = input
  const localCommits = new Map<string, boolean>()
  const commitPresent: CommitPresence = sha => {
    if (cache !== undefined && commonPath !== undefined)
      return cache.hasCommit(commonPath, checkout, sha)
    const known = localCommits.get(sha)
    if (known !== undefined) return known
    const present = hasCommit(checkout, sha)
    localCommits.set(sha, present)
    return present
  }
  const prefetchCommits: CommitPrefetch = shas => {
    if (cache !== undefined && commonPath !== undefined) {
      cache.prefetchCommits(commonPath, checkout, shas)
      return
    }
    const missing = shas.filter(sha => sha.length > 0 && !localCommits.has(sha))
    if (missing.length === 0) return
    for (const [sha, present] of hasCommits(checkout, missing)) localCommits.set(sha, present)
  }
  const checkAncestry: AncestryCheck = (ancestor, descendant) =>
    cache !== undefined && commonPath !== undefined
      ? cache.ancestry(commonPath, checkout, ancestor, descendant)
      : ancestry(checkout, ancestor, descendant)
  let cachedShallow: boolean | undefined
  const isShallow = (): boolean => {
    if (cache !== undefined && commonPath !== undefined)
      return cache.isShallow(commonPath, checkout)
    cachedShallow ??= isShallowRepository(checkout, commonPath)
    return cachedShallow
  }
  let bundledEvidence:
    | {
        readonly tip: string
        readonly pullRequest: GitHubPullRequest
        readonly lastCommit: string | undefined
      }
    | undefined
  let tip: Tip
  if (target.kind === 'github' && target.pullRequest !== undefined && reader.pullRequestEvidence) {
    const evidence = reader.pullRequestEvidence(target.repository, target.ref, target.pullRequest)
    if (!isUnavailable(evidence) && evidence.tip !== 'missing' && !isUnavailable(evidence.tip)) {
      const preBatch = [evidence.tip]
      if (evidence.pullRequest !== 'missing' && !isUnavailable(evidence.pullRequest)) {
        bundledEvidence = {
          tip: evidence.tip,
          pullRequest: evidence.pullRequest,
          lastCommit: evidence.lastCommit,
        }
        if (evidence.pullRequest.mergeCommit !== undefined)
          preBatch.push(evidence.pullRequest.mergeCommit)
        if (evidence.lastCommit !== undefined) preBatch.push(evidence.lastCommit)
        if (head !== undefined) preBatch.push(head)
        if (base !== undefined) preBatch.push(base)
      }
      prefetchCommits(preBatch)
      tip = { sha: evidence.tip, local: commitPresent(evidence.tip) }
    } else tip = resolveTip(reader, checkout, target, commitPresent, commonPath)
  } else tip = resolveTip(reader, checkout, target, commitPresent, commonPath)
  if ('unknown' in tip) return { tip: undefined, ...integrationUnknown(tip.unknown) }
  let headInTip: Proof
  if (skipUnusedProofs === true && completionRole === 'agent' && clean === false)
    headInTip = NOT_REQUIRED_AGENT
  else if (head === undefined) headInTip = unknownProof('The worktree has no current commit')
  else headInTip = tipAncestry(reader, target, head, tip, isShallow, checkAncestry)
  if (target.kind !== 'github')
    return { tip: tip.sha, headInTip, pullRequests: [], rejected: [], unknown: [] }
  const found = new Map<number, PullRequestSeed[]>()
  const siblingSeeds = new Map<number, string[]>()
  const record = (number: number, seed: PullRequestSeed, commit?: string): void => {
    const seeds = found.get(number) ?? []
    if (!seeds.includes(seed)) seeds.push(seed)
    found.set(number, seeds)
    if (seed === 'sibling' && commit !== undefined)
      siblingSeeds.set(number, [...(siblingSeeds.get(number) ?? []), commit])
  }
  const unknown: string[] = completionRole === 'branch' ? [] : [...input.siblings.unknown]
  const evalContainsHead = (bound: Extract<Binding, { readonly kind: 'bound' }>): Proof =>
    skipUnusedProofs === true && completionRole === 'agent'
      ? NOT_REQUIRED_AGENT
      : sourceAncestry(
          target,
          bound,
          tip.sha,
          head,
          'HEAD',
          commitPresent,
          isShallow,
          checkAncestry
        )
  const evalDescendsFromBase = (bound: Extract<Binding, { readonly kind: 'bound' }>): Proof =>
    skipUnusedProofs === true && completionRole === 'branch'
      ? NOT_REQUIRED_BRANCH
      : baseDescent(
          target,
          bound,
          tip.sha,
          base,
          input.allocatedAt,
          commitPresent,
          isShallow,
          checkAncestry
        )
  let evaluatedOverride:
    | {
        readonly number: number
        readonly binding: Binding
        readonly containsHead?: Proof
        readonly descendsFromBase?: Proof
      }
    | undefined
  if (target.pullRequest !== undefined) {
    const preloaded =
      bundledEvidence === undefined
        ? undefined
        : { pullRequest: bundledEvidence.pullRequest, lastCommit: bundledEvidence.lastCommit }
    const bound = bindPullRequest(
      reader,
      target,
      target.pullRequest,
      bundledEvidence?.tip ?? tip.sha,
      preloaded,
      commitPresent,
      prefetchCommits,
      checkAncestry,
      [head, base]
    )
    if (bound.kind === 'bound') {
      const containsHead = evalContainsHead(bound)
      const descendsFromBase = evalDescendsFromBase(bound)
      if (
        (completionRole === 'branch' && containsHead.kind === 'yes') ||
        (completionRole === 'agent' && descendsFromBase.kind === 'yes')
      )
        return {
          tip: tip.sha,
          headInTip,
          pullRequests: [
            { label: bound.label, seeds: ['override'], containsHead, descendsFromBase },
          ],
          rejected: [],
          unknown,
        }
      evaluatedOverride = {
        number: target.pullRequest,
        binding: bound,
        containsHead,
        descendsFromBase,
      }
    } else {
      evaluatedOverride = { number: target.pullRequest, binding: bound }
    }
  }
  const seeds: (readonly [PullRequestSeed, string])[] = []
  if (head !== undefined) seeds.push(['head', head])
  if (completionRole !== 'branch') {
    if (base !== undefined) seeds.push(['base', base])
    for (const sibling of input.siblings.heads) seeds.push(['sibling', sibling])
  }
  for (const [seed, commit] of seeds) {
    const numbers = reader.mergedPullRequestsForCommit(target.repository, commit)
    if (isUnavailable(numbers)) {
      unknown.push(`GitHub pull requests for ${short(commit)}: ${numbers.unavailable}`)
      continue
    }
    for (const number of numbers) record(number, seed, commit)
  }
  if (target.pullRequest !== undefined) record(target.pullRequest, 'override')
  const pullRequests: PullRequestFact[] = []
  const rejected: string[] = []
  for (const [number, via] of [...found].toSorted(([left], [right]) => left - right)) {
    const cached = evaluatedOverride?.number === number ? evaluatedOverride : undefined
    const bound =
      cached?.binding ??
      bindPullRequest(
        reader,
        target,
        number,
        tip.sha,
        undefined,
        commitPresent,
        prefetchCommits,
        checkAncestry,
        [head, base, ...(siblingSeeds.get(number) ?? [])]
      )
    if (bound.kind === 'rejected') {
      rejected.push(bound.reason)
      continue
    }
    if (bound.kind === 'unknown') {
      unknown.push(bound.reason)
      continue
    }
    if (via.every(seed => seed === 'sibling')) {
      const containment = (siblingSeeds.get(number) ?? []).map(commit =>
        sourceContains(
          bound.label,
          bound.mergedHead,
          commit,
          commitPresent,
          isShallow,
          checkAncestry
        )
      )
      if (!containment.some(proof => proof.kind === 'yes')) {
        const unproven = containment.filter(proof => proof.kind === 'unknown')
        if (unproven.length > 0)
          unknown.push(
            `${bound.label} could not be shown to include commits from another checkout for this task: ${unproven.map(proof => proof.reason).join('; ')}`
          )
        else
          rejected.push(
            `${bound.label} does not include the other checkout's commit used to find it`
          )
        continue
      }
    }
    pullRequests.push({
      label: bound.label,
      seeds: via,
      containsHead: cached?.containsHead ?? evalContainsHead(bound),
      descendsFromBase: cached?.descendsFromBase ?? evalDescendsFromBase(bound),
    })
  }
  if (found.size === 0 && unknown.length === 0)
    rejected.push(
      completionRole === 'branch'
        ? `GitHub lists no merged pull request for this worktree's HEAD in ${target.repository}`
        : `GitHub lists no merged pull request for this worktree's HEAD, starting commit or other task checkouts in ${target.repository}`
    )
  return { tip: tip.sha, headInTip, pullRequests, rejected, unknown }
}
