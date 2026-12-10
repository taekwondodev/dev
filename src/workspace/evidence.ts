import { execFile as execFileCallback, execFileSync } from 'node:child_process'
import { join } from 'node:path'
import * as DateTime from 'effect/DateTime'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { errorText, systemErrorName } from '../core/error-text.ts'
import { native } from '../core/native.ts'
import {
  branchName,
  integrationUnknown,
  type IntegrationFacts,
  type Proof,
  type PullRequestFact,
  type PullRequestSeed,
} from './completion.ts'
import {
  CommitSha,
  TaskTargetSchema,
  blocked,
  type EvidenceVerdict,
  type PublicationReference,
  type TargetView,
  type TaskTarget,
  type WorkspaceRole,
  WORKER_REQUEST_TIMEOUT_MS,
} from './domain.ts'
import {
  ancestry,
  ancestryAsync,
  assertUnfilteredIndex,
  branchPushRef,
  hasCommit,
  hasCommits,
  indexPaths,
  isShallowRepository,
  remoteHead,
  remoteTip,
  remoteUrl,
  remoteUrls,
  resolveLocalRef,
  worktreeStatus,
  worktreeStatusAsync,
  type Ancestry,
  type TrackedChange,
} from './git.ts'
import { observeDevice, regularFileDigest, sensitiveName } from './platform.ts'

export { sensitiveName, sha256Hex } from './platform.ts'

export interface GitHubPullRequest {
  readonly merged: boolean
  readonly mergedAt: string | undefined
  readonly mergeCommit: string | undefined
  readonly headSha: string
  readonly headRepository: string | undefined
  readonly baseRepository: string
  readonly baseRef: string
  readonly commits: number
}
export type CompareStatus = 'identical' | 'ahead' | 'behind' | 'diverged'
export interface Unavailable {
  readonly unavailable: string
}
export const isUnavailable = (value: unknown): value is Unavailable =>
  Predicate.hasProperty(value, 'unavailable') && Predicate.isString(value.unavailable)

export interface GitHubPullRequestEvidence {
  readonly tip: string | 'missing' | Unavailable
  readonly pullRequest: GitHubPullRequest | 'missing' | Unavailable
  readonly lastCommit: string | undefined
}

export interface GitHubReader {
  pullRequestEvidence?(
    repository: string,
    ref: string,
    number: number
  ): GitHubPullRequestEvidence | Unavailable
  prefetchPullRequestEvidence?(
    repository: string,
    ref: string,
    number: number
  ): Promise<GitHubPullRequestEvidence | Unavailable>
  defaultBranch(repository: string): string | 'missing' | Unavailable
  refTip(repository: string, ref: string): string | 'missing' | Unavailable
  pullRequest(repository: string, number: number): GitHubPullRequest | 'missing' | Unavailable

  pullRequestLastCommit(
    repository: string,
    number: number,
    commits: number
  ): string | undefined | Unavailable
  mergedPullRequestsForCommit(repository: string, sha: string): readonly number[] | Unavailable
  compare(repository: string, base: string, head: string): CompareStatus | Unavailable
}

const PullRequestPayload = Schema.Struct({
  merged: Schema.Boolean,
  merged_at: Schema.NullOr(Schema.String),
  merge_commit_sha: Schema.NullOr(CommitSha),
  head: Schema.Struct({
    sha: CommitSha,
    repo: Schema.NullOr(Schema.Struct({ full_name: Schema.String })),
  }),
  base: Schema.Struct({ ref: Schema.String, repo: Schema.Struct({ full_name: Schema.String }) }),
  commits: Schema.Int,
})
const RepositoryPayload = Schema.Struct({ default_branch: Schema.NonEmptyString })
const RefPayload = Schema.Struct({ object: Schema.Struct({ sha: CommitSha }) })
const CommitListPayload = Schema.Array(Schema.Struct({ sha: CommitSha }))
const PullListPayload = Schema.Array(
  Schema.Struct({ number: Schema.Int, merged_at: Schema.NullOr(Schema.String) })
)
const ComparePayload = Schema.Struct({
  status: Schema.Literals(['identical', 'ahead', 'behind', 'diverged']),
})
const GraphqlPullRequestEvidencePayload = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({
        ref: Schema.NullOr(Schema.Struct({ target: Schema.Struct({ oid: CommitSha }) })),
        pullRequest: Schema.NullOr(
          Schema.Struct({
            mergedAt: Schema.NullOr(Schema.String),
            baseRefName: Schema.String,
            baseRepository: Schema.Struct({ nameWithOwner: Schema.String }),
            headRefOid: CommitSha,
            headRepository: Schema.NullOr(Schema.Struct({ nameWithOwner: Schema.String })),
            mergeCommit: Schema.NullOr(Schema.Struct({ oid: CommitSha })),
            commits: Schema.Struct({
              totalCount: Schema.Int,
              nodes: Schema.Array(Schema.Struct({ commit: Schema.Struct({ oid: CommitSha }) })),
            }),
          })
        ),
      })
    ),
  }),
  errors: Schema.optional(Schema.Array(Schema.Struct({ message: Schema.String }))),
})

export const PROVIDER_BUDGET_MS = WORKER_REQUEST_TIMEOUT_MS / 2
type PayloadDecoder<A> = (text: string) => A | Unavailable
const payloadDecoder = <S extends Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
  schema: S
): PayloadDecoder<S['Type']> => {
  const decode = Schema.decodeUnknownResult(Schema.fromJsonString(schema))
  return text => {
    const decoded = decode(text)
    return Result.isSuccess(decoded)
      ? decoded.success
      : { unavailable: `GitHub returned an unexpected shape: ${errorText(decoded.failure)}` }
  }
}
const decodePullRequest = payloadDecoder(PullRequestPayload)
const decodeRepository = payloadDecoder(RepositoryPayload)
const decodeRef = payloadDecoder(RefPayload)
const decodeCommitList = payloadDecoder(CommitListPayload)
const decodePullList = payloadDecoder(PullListPayload)
const decodeCompare = payloadDecoder(ComparePayload)
const decodeGraphqlPullRequestEvidence = payloadDecoder(GraphqlPullRequestEvidencePayload)
interface GhResponse {
  readonly status: 'ok' | 'not-found'
  readonly text: string
}
type GhCall = (endpoint: string, timeoutMs: number) => GhResponse
type GhGraphqlCall = (
  repository: string,
  ref: string,
  number: number,
  timeoutMs: number
) => GhResponse
type GhGraphqlCallAsync = (
  repository: string,
  ref: string,
  number: number,
  timeoutMs: number,
  signal: AbortSignal
) => Promise<GhResponse>
const PULL_REQUEST_EVIDENCE_QUERY = `query($owner: String!, $name: String!, $number: Int!, $ref: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) { target { oid } }
    pullRequest(number: $number) {
      mergedAt
      baseRefName
      baseRepository { nameWithOwner }
      headRefOid
      headRepository { nameWithOwner }
      mergeCommit { oid }
      commits(last: 1) {
        totalCount
        nodes { commit { oid } }
      }
    }
  }
}`
const GITHUB_MAX_PAGE_SIZE = 100
const GH_OPTIONS = {
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
  env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
} as const
const graphqlArgs = (repository: string, ref: string, number: number): string[] => {
  const [owner, name] = repository.split('/')
  if (owner === undefined || name === undefined)
    throw new Error(`Invalid GitHub repository name: ${repository}`)
  return [
    'api',
    'graphql',
    '-H',
    'Accept: application/vnd.github+json',
    '-f',
    `query=${PULL_REQUEST_EVIDENCE_QUERY}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
    '-F',
    `number=${number}`,
    '-f',
    `ref=${ref}`,
  ]
}
const ghFailure = (what: string, stderr: unknown, cause: unknown): GhResponse => {
  const message = String(stderr ?? '').trim()
  if (/HTTP 404/.test(message)) return { status: 'not-found', text: '' }
  throw new Error(`${what} failed: ${message || errorText(cause)}`, { cause })
}
const stderrOf = (cause: unknown): unknown =>
  Predicate.hasProperty(cause, 'stderr') ? cause.stderr : undefined
const ghSync = (args: readonly string[], timeoutMs: number, what: string): GhResponse => {
  try {
    const text = execFileSync('gh', args, {
      ...GH_OPTIONS,
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: 'ok', text }
  } catch (cause) {
    return ghFailure(what, stderrOf(cause), cause)
  }
}
let cachedGhToken: string | undefined

const envGhToken = (): string | undefined => {
  const fromGh = process.env.GH_TOKEN?.trim()
  if (fromGh !== undefined && fromGh.length > 0) return fromGh
  const fromGithub = process.env.GITHUB_TOKEN?.trim()
  return fromGithub !== undefined && fromGithub.length > 0 ? fromGithub : undefined
}

const resolveGhTokenAsync = (
  timeoutMs: number,
  signal: AbortSignal,
  forceRefresh: boolean
): Promise<{ readonly token: string; readonly fromEnv: boolean } | undefined> => {
  if (process.env.GH_HOST !== undefined && process.env.GH_HOST.length > 0)
    return Promise.resolve(undefined)
  const fromEnv = envGhToken()
  if (fromEnv !== undefined) return Promise.resolve({ token: fromEnv, fromEnv: true })
  if (!forceRefresh && cachedGhToken !== undefined)
    return Promise.resolve({ token: cachedGhToken, fromEnv: false })
  return new Promise(resolve => {
    execFileCallback(
      'gh',
      ['auth', 'token', '--hostname', 'github.com'],
      {
        encoding: 'utf8',
        env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
        maxBuffer: 1024 * 64,
        timeout: Math.max(1, Math.min(timeoutMs, 3000)),
        signal,
      },
      (cause, stdout) => {
        if (cause !== null) {
          resolve(undefined)
          return
        }
        const token = stdout.trim()
        if (token.length === 0) {
          resolve(undefined)
          return
        }
        cachedGhToken = token
        resolve({ token, fromEnv: false })
      }
    )
  })
}

const ghGraphql: GhGraphqlCall = (repository, ref, number, timeoutMs) =>
  ghSync(graphqlArgs(repository, ref, number), timeoutMs, 'gh api graphql')
const ghGraphqlCliAsync: GhGraphqlCallAsync = (repository, ref, number, timeoutMs, signal) =>
  new Promise((resolve, reject) => {
    execFileCallback(
      'gh',
      graphqlArgs(repository, ref, number),
      { ...GH_OPTIONS, timeout: timeoutMs, signal },
      (cause, stdout, stderr) => {
        if (cause === null) {
          resolve({ status: 'ok', text: stdout })
          return
        }
        try {
          resolve(ghFailure('gh api graphql', stderr, cause))
        } catch (failure) {
          reject(failure)
        }
      }
    )
  })
const postGraphql = (
  token: string,
  owner: string,
  name: string,
  number: number,
  ref: string,
  timeoutMs: number,
  signal: AbortSignal
): Promise<Response> => {
  const timeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs))
  const combined = AbortSignal.any([signal, timeoutSignal])
  return fetch('https://api.github.com/graphql', {
    method: 'POST',
    redirect: 'error',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'dev-pi-runtime',
    },
    body: JSON.stringify({
      query: PULL_REQUEST_EVIDENCE_QUERY,
      variables: { owner, name, number, ref },
    }),
    signal: combined,
  })
}
const ghGraphqlAsync: GhGraphqlCallAsync = async (repository, ref, number, timeoutMs, signal) => {
  const startedAt = performance.now()
  const remaining = (): number =>
    Math.max(1, Math.ceil(timeoutMs - (performance.now() - startedAt)))
  const resolved = await resolveGhTokenAsync(remaining(), signal, false)
  if (resolved === undefined) return ghGraphqlCliAsync(repository, ref, number, remaining(), signal)
  const [owner, name] = repository.split('/')
  if (owner === undefined || name === undefined)
    throw new Error(`Invalid GitHub repository name: ${repository}`)
  let response = await postGraphql(resolved.token, owner, name, number, ref, remaining(), signal)
  if (response.status === 401 && !resolved.fromEnv) {
    cachedGhToken = undefined
    const refreshed = await resolveGhTokenAsync(remaining(), signal, true)
    if (refreshed !== undefined && refreshed.token !== resolved.token)
      response = await postGraphql(refreshed.token, owner, name, number, ref, remaining(), signal)
  }
  const text = await response.text()
  if (response.status === 404) return { status: 'not-found', text: '' }
  if (!response.ok)
    throw new Error(`gh api graphql failed: HTTP ${response.status} ${text.trim().slice(0, 400)}`)
  return { status: 'ok', text }
}
const ghApi: GhCall = (endpoint, timeoutMs) =>
  ghSync(
    ['api', '-H', 'Accept: application/vnd.github+json', endpoint],
    timeoutMs,
    `gh api ${endpoint}`
  )
const refPath = (ref: string): string => ref.replace(/^refs\//, '')

const orUnavailable = <A>(value: A | 'missing' | Unavailable, what: string): A | Unavailable =>
  value === 'missing' ? { unavailable: `${what} was not found` } : value

const evidenceKey = (repository: string, ref: string, number: number): string =>
  `graphql:${repository}:${ref}:${number}`

export const makeGitHubReader = (
  call: GhCall = ghApi,
  budgetMs: number = PROVIDER_BUDGET_MS,
  clock: () => number = () => performance.now(),
  graphqlCall: GhGraphqlCall = ghGraphql,
  graphqlCallAsync: GhGraphqlCallAsync = ghGraphqlAsync
): GitHubReader => {
  const deadline = clock() + budgetMs

  const answered = new Map<string, ReturnType<GhCall> | Unavailable>()
  const answeredGraphql = new Map<string, GitHubPullRequestEvidence | Unavailable>()
  const budgetUnavailable = (when: 'before' | 'during'): Unavailable => ({
    unavailable:
      when === 'before'
        ? `this request's ${budgetMs / 1000} s GitHub time budget was spent before this read`
        : `this request's ${budgetMs / 1000} s GitHub time budget expired during this read`,
  })
  const ask = (endpoint: string): ReturnType<GhCall> | Unavailable => {
    const known = answered.get(endpoint)
    if (known !== undefined) return known
    const remaining = deadline - clock()
    if (remaining <= 0) return budgetUnavailable('before')
    let response: ReturnType<GhCall> | Unavailable
    try {
      response = call(endpoint, Math.ceil(remaining))
    } catch (cause) {
      response = { unavailable: errorText(cause) }
    }
    answered.set(endpoint, response)
    return response
  }
  const read = <A>(endpoint: string, decode: PayloadDecoder<A>): A | 'missing' | Unavailable => {
    const response = ask(endpoint)
    if (isUnavailable(response)) return response
    if (response.status === 'not-found') return 'missing'
    return decode(response.text)
  }
  const decodeGraphqlEvidence = (
    response: GhResponse | Unavailable
  ): GitHubPullRequestEvidence | Unavailable => {
    if (isUnavailable(response)) return response
    if (response.status === 'not-found')
      return { tip: 'missing', pullRequest: 'missing', lastCommit: undefined }
    const payload = decodeGraphqlPullRequestEvidence(response.text)
    if (isUnavailable(payload)) return payload
    if (payload.errors !== undefined && payload.errors.length > 0)
      return {
        unavailable: `GitHub GraphQL returned errors: ${payload.errors.map(error => error.message).join('; ')}`,
      }
    const data = payload.data.repository
    const refValue = data?.ref
    const pull = data?.pullRequest
    const tip = refValue === null || refValue === undefined ? 'missing' : refValue.target.oid
    const pullRequest: GitHubPullRequest | 'missing' =
      pull === null || pull === undefined
        ? 'missing'
        : {
            merged: pull.mergedAt !== null,
            mergedAt: pull.mergedAt ?? undefined,
            mergeCommit: pull.mergeCommit?.oid,
            headSha: pull.headRefOid,
            headRepository: pull.headRepository?.nameWithOwner,
            baseRepository: pull.baseRepository.nameWithOwner,
            baseRef: pull.baseRefName,
            commits: pull.commits.totalCount,
          }
    return { tip, pullRequest, lastCommit: pull?.commits.nodes.at(-1)?.commit.oid }
  }
  const settleEvidence = (
    key: string,
    response: GhResponse | Unavailable
  ): GitHubPullRequestEvidence | Unavailable => {
    const evidence =
      clock() >= deadline ? budgetUnavailable('during') : decodeGraphqlEvidence(response)
    answeredGraphql.set(key, evidence)
    return evidence
  }
  const pullRequestEvidence = (
    repository: string,
    ref: string,
    number: number
  ): GitHubPullRequestEvidence | Unavailable => {
    const key = evidenceKey(repository, ref, number)
    const known = answeredGraphql.get(key)
    if (known !== undefined) return known
    const remaining = deadline - clock()
    if (remaining <= 0) return budgetUnavailable('before')
    let response: GhResponse | Unavailable
    try {
      response = graphqlCall(repository, ref, number, Math.ceil(remaining))
    } catch (cause) {
      response = { unavailable: errorText(cause) }
    }
    return settleEvidence(key, response)
  }
  const inFlightGraphql = new Map<string, Promise<GitHubPullRequestEvidence | Unavailable>>()
  const prefetchPullRequestEvidence = (
    repository: string,
    ref: string,
    number: number
  ): Promise<GitHubPullRequestEvidence | Unavailable> => {
    const key = evidenceKey(repository, ref, number)
    const known = answeredGraphql.get(key)
    if (known !== undefined) return Promise.resolve(known)
    const inFlight = inFlightGraphql.get(key)
    if (inFlight !== undefined) return inFlight
    const remaining = deadline - clock()
    if (remaining <= 0) {
      const spent = budgetUnavailable('before')
      answeredGraphql.set(key, spent)
      return Promise.resolve(spent)
    }
    const controller = new AbortController()
    let timeout: NodeJS.Timeout | undefined
    const expired = new Promise<Unavailable>(resolve => {
      timeout = setTimeout(() => {
        controller.abort()
        resolve(budgetUnavailable('during'))
      }, remaining)
    })
    const pending = Promise.race([
      graphqlCallAsync(repository, ref, number, Math.ceil(remaining), controller.signal),
      expired,
    ])
      .catch((cause: unknown): Unavailable => ({ unavailable: errorText(cause) }))
      .then(response => settleEvidence(key, response))
      .finally(() => {
        clearTimeout(timeout)
        inFlightGraphql.delete(key)
      })
    inFlightGraphql.set(key, pending)
    return pending
  }

  return {
    pullRequestEvidence,
    prefetchPullRequestEvidence,
    defaultBranch(repository) {
      const value = read(`repos/${repository}`, decodeRepository)
      return value === 'missing' || isUnavailable(value) ? value : value.default_branch
    },
    refTip(repository, ref) {
      const value = read(`repos/${repository}/git/ref/${refPath(ref)}`, decodeRef)
      return value === 'missing' || isUnavailable(value) ? value : value.object.sha
    },
    pullRequest(repository, number) {
      const value = read(`repos/${repository}/pulls/${number}`, decodePullRequest)
      if (value === 'missing' || isUnavailable(value)) return value
      return {
        merged: value.merged,
        mergedAt: value.merged_at ?? undefined,
        mergeCommit: value.merge_commit_sha ?? undefined,
        headSha: value.head.sha,
        headRepository: value.head.repo?.full_name,
        baseRepository: value.base.repo.full_name,
        baseRef: value.base.ref,
        commits: value.commits,
      }
    },
    pullRequestLastCommit(repository, number, commits) {
      const lastPage = Math.max(1, Math.ceil(commits / GITHUB_MAX_PAGE_SIZE))
      const value = orUnavailable(
        read(
          `repos/${repository}/pulls/${number}/commits?per_page=${GITHUB_MAX_PAGE_SIZE}&page=${lastPage}`,
          decodeCommitList
        ),
        `pull request ${number} commits`
      )
      return isUnavailable(value) ? value : value.at(-1)?.sha
    },
    mergedPullRequestsForCommit(repository, sha) {
      const value = orUnavailable(
        read(`repos/${repository}/commits/${sha}/pulls?per_page=100`, decodePullList),
        `pull requests for ${sha}`
      )
      return isUnavailable(value)
        ? value
        : value.filter(pull => pull.merged_at !== null).map(pull => pull.number)
    },
    compare(repository, base, head) {
      const value = orUnavailable(
        read(`repos/${repository}/compare/${base}...${head}`, decodeCompare),
        `comparison ${base}...${head}`
      )
      return isUnavailable(value) ? value : value.status
    },
  }
}

export type InventoryFile =
  | {
      readonly kind: 'file' | 'symlink'
      readonly path: string
      readonly size: number
    }
  | {
      readonly kind: 'nested-repository' | 'other' | 'unreadable' | 'absent'
      readonly path: string
      readonly detail?: string
    }
export interface CheckoutResidue {
  readonly tracked: readonly TrackedChange[]
  readonly untracked: readonly string[]
}
export interface Inventory extends CheckoutResidue {
  readonly head: string | undefined
  readonly trackedFiles: readonly InventoryFile[]
  readonly files: readonly InventoryFile[]
  readonly ignored: number
}

const formatErrnoDetail = (errCode: number): string => {
  if (errCode <= 0) return 'unknown'
  return systemErrorName(errCode) ?? `errno ${errCode}`
}

const inspectBatchInventoryFiles = (
  checkout: string,
  device: string,
  entries: readonly string[],
  ignored = false
): InventoryFile[] => {
  if (entries.length === 0) return []
  const output: InventoryFile[] = Array.from<InventoryFile>({ length: entries.length })
  const toStat: string[] = []
  const toStatIndices: number[] = []
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry === undefined) continue
    if (entry.endsWith('/')) {
      output[index] = { path: entry.slice(0, -1), kind: 'nested-repository' }
      continue
    }
    toStat.push(entry)
    toStatIndices.push(index)
  }
  if (toStat.length > 0) {
    const stats = native().inspectWorktreeFiles(checkout, device, toStat, !ignored, !ignored)
    for (let i = 0; i < toStat.length; i += 1) {
      const entry = toStat[i]
      const targetIndex = toStatIndices[i]
      if (entry === undefined || targetIndex === undefined) continue
      const kind = stats[i * 3] ?? 3
      const size = stats[i * 3 + 1] ?? 0
      const errCode = stats[i * 3 + 2] ?? 0
      if (kind === 0) output[targetIndex] = { path: entry, kind: 'file', size }
      else if (kind === 1) output[targetIndex] = { path: entry, kind: 'symlink', size }
      else if (kind === 2)
        output[targetIndex] = { path: entry, kind: 'absent', detail: formatErrnoDetail(errCode) }
      else if (kind === 4)
        output[targetIndex] = { path: entry, kind: 'other', detail: 'crosses a mount boundary' }
      else if (kind === 5)
        output[targetIndex] = { path: entry, kind: 'other', detail: 'has hard links' }
      else if (kind === 6)
        output[targetIndex] = { path: entry, kind: 'other', detail: 'is not a regular file' }
      else if (kind === 7)
        output[targetIndex] = { path: entry, kind: 'other', detail: 'has a symbolic-link ancestor' }
      else
        output[targetIndex] = {
          path: entry,
          kind: 'unreadable',
          detail: formatErrnoDetail(errCode),
        }
    }
  }
  return output
}

export interface IndexReadContext {
  readonly gitAdminPath?: string
  readonly objectFormat?: string
}

const inspectTrackedIndex = (
  checkout: string,
  device: string,
  commonPath?: string,
  context?: IndexReadContext
): readonly InventoryFile[] => {
  const index = indexPaths(checkout, {
    ...(context?.gitAdminPath === undefined ? {} : { gitAdminPath: context.gitAdminPath }),
    ...(commonPath === undefined ? {} : { commonPath }),
    ...(context?.objectFormat === undefined ? {} : { objectFormat: context.objectFormat }),
  })
  const trackedFiles = inspectBatchInventoryFiles(checkout, device, index).flatMap(file => {
    if (file.kind === 'absent') return []
    if (file.kind !== 'file' && file.kind !== 'symlink')
      return blocked(`Cannot inspect tracked entry ${file.path}: ${file.kind}`)
    return [file]
  })
  assertUnfilteredIndex(checkout, index, commonPath)
  return trackedFiles
}

export const readPreExistingResidue = (
  checkout: string,
  commonPath?: string,
  context?: IndexReadContext
): CheckoutResidue => {
  const device = observeDevice(checkout)
  inspectTrackedIndex(checkout, device, commonPath, context)
  const status = worktreeStatus(checkout, { includeIgnored: false })
  return {
    tracked: status.tracked,
    untracked: status.untracked,
  }
}

export const readPreExistingResidueAsync = async (
  checkout: string,
  commonPath?: string,
  context?: IndexReadContext
): Promise<CheckoutResidue> => {
  const device = observeDevice(checkout)
  inspectTrackedIndex(checkout, device, commonPath, context)
  const status = await worktreeStatusAsync(checkout, { includeIgnored: false })
  return {
    tracked: status.tracked,
    untracked: status.untracked,
  }
}

export const readInventory = (
  checkout: string,
  head: string | undefined,
  commonPath?: string,
  context?: IndexReadContext
): Inventory => {
  const device = observeDevice(checkout)
  const trackedFiles = inspectTrackedIndex(checkout, device, commonPath, context)
  const status = worktreeStatus(checkout)
  const files = [
    ...inspectBatchInventoryFiles(checkout, device, status.untracked, false),
    ...inspectBatchInventoryFiles(checkout, device, status.ignored, true),
  ]
  return {
    head,
    tracked: status.tracked,
    trackedFiles,
    files,
    untracked: status.untracked,
    ignored: status.ignored.length,
  }
}

export const readInventoryAsync = async (
  checkout: string,
  head: string | undefined,
  commonPath?: string,
  context?: IndexReadContext
): Promise<Inventory> => {
  const device = observeDevice(checkout)
  const trackedFiles = inspectTrackedIndex(checkout, device, commonPath, context)
  const status = await worktreeStatusAsync(checkout)
  const files = [
    ...inspectBatchInventoryFiles(checkout, device, status.untracked, false),
    ...inspectBatchInventoryFiles(checkout, device, status.ignored, true),
  ]
  return {
    head,
    tracked: status.tracked,
    trackedFiles,
    files,
    untracked: status.untracked,
    ignored: status.ignored.length,
  }
}

export interface GitObservationCache {
  readonly markCommitPresent: (commonPath: string, sha: string) => void
  readonly prefetchCommits: (commonPath: string, checkout: string, shas: readonly string[]) => void
  readonly hasCommit: (commonPath: string, checkout: string, sha: string) => boolean
  readonly ancestry: (
    commonPath: string,
    checkout: string,
    ancestor: string,
    descendant: string
  ) => Ancestry
  readonly ancestryAsync: (
    commonPath: string,
    checkout: string,
    ancestor: string,
    descendant: string
  ) => Promise<Ancestry>
  readonly isShallow: (commonPath: string, checkout: string) => boolean
  readonly remoteUrl: (commonPath: string, checkout: string, remote: string) => string | undefined
  readonly withoutRemotes: () => GitObservationCache
}

interface RepoObservationBucket {
  readonly commits: Map<string, boolean>
  readonly ancestry: Map<string, Ancestry>
  readonly remotes: Map<string, string | undefined>
  shallow: boolean | undefined
}

export const createGitObservationCache = (): GitObservationCache => {
  const repos = new Map<string, RepoObservationBucket>()
  const bucketOf = (commonPath: string): RepoObservationBucket => {
    let bucket = repos.get(commonPath)
    if (bucket === undefined) {
      bucket = {
        commits: new Map(),
        ancestry: new Map(),
        remotes: new Map(),
        shallow: undefined,
      }
      repos.set(commonPath, bucket)
    }
    return bucket
  }
  const baseCache = {
    markCommitPresent: (commonPath: string, sha: string) => {
      if (sha.length > 0) bucketOf(commonPath).commits.set(sha, true)
    },
    prefetchCommits: (commonPath: string, checkout: string, shas: readonly string[]) => {
      const bucket = bucketOf(commonPath)
      const missing = shas.filter(sha => sha.length > 0 && !bucket.commits.has(sha))
      if (missing.length === 0) return
      for (const [sha, present] of hasCommits(checkout, missing)) bucket.commits.set(sha, present)
    },
    hasCommit: (commonPath: string, checkout: string, sha: string) => {
      const bucket = bucketOf(commonPath)
      const known = bucket.commits.get(sha)
      if (known !== undefined) return known
      const present = hasCommit(checkout, sha)
      bucket.commits.set(sha, present)
      return present
    },
    ancestry: (commonPath: string, checkout: string, ancestor: string, descendant: string) => {
      if (ancestor === descendant) return 'ancestor' as const
      const bucket = bucketOf(commonPath)
      const key = `${ancestor}\0${descendant}`
      const known = bucket.ancestry.get(key)
      if (known !== undefined) return known
      const result = ancestry(checkout, ancestor, descendant)
      if (typeof result === 'string') bucket.ancestry.set(key, result)
      return result
    },
    ancestryAsync: async (
      commonPath: string,
      checkout: string,
      ancestor: string,
      descendant: string
    ) => {
      if (ancestor === descendant) return 'ancestor' as const
      const bucket = bucketOf(commonPath)
      const key = `${ancestor}\0${descendant}`
      const known = bucket.ancestry.get(key)
      if (known !== undefined) return known
      const result = await ancestryAsync(checkout, ancestor, descendant)
      if (typeof result === 'string') bucket.ancestry.set(key, result)
      return result
    },
    isShallow: (commonPath: string, checkout: string) => {
      const bucket = bucketOf(commonPath)
      bucket.shallow ??= isShallowRepository(checkout, commonPath)
      return bucket.shallow
    },
  }
  const cacheWithoutRemotes: GitObservationCache = {
    ...baseCache,
    remoteUrl: (commonPath, checkout, remote) => remoteUrl(checkout, remote, commonPath),
    withoutRemotes: () => cacheWithoutRemotes,
  }
  return {
    ...baseCache,
    remoteUrl: (commonPath, checkout, remote) => {
      const bucket = bucketOf(commonPath)
      const key = `${checkout}\0${remote}`
      if (bucket.remotes.has(key)) return bucket.remotes.get(key)
      const url = remoteUrl(checkout, remote, commonPath)
      bucket.remotes.set(key, url)
      return url
    },
    withoutRemotes: () => cacheWithoutRemotes,
  }
}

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
  const unknown: string[] = [...input.siblings.unknown]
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
  const seeds: readonly (readonly [PullRequestSeed, string])[] = [
    ...(head === undefined ? [] : [['head', head] as const]),
    ...(base === undefined ? [] : [['base', base] as const]),
    ...input.siblings.heads.map(sibling => ['sibling', sibling] as const),
  ]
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
      `GitHub lists no merged pull request for this worktree's HEAD, starting commit or other task checkouts in ${target.repository}`
    )
  return { tip: tip.sha, headInTip, pullRequests, rejected, unknown }
}

export interface InventoryVerdict {
  readonly verdict: EvidenceVerdict
  readonly reasons: readonly string[]
  readonly inventory: Inventory
  readonly unpublished: number
  readonly counts: {
    readonly trackedChanges: number
    readonly files: number
    readonly published: number
    readonly disposable: number
    readonly blocking: number
  }
}

export const verifyInventory = (
  checkout: string,
  publications: readonly PublicationReference[],
  inventory: Inventory
): InventoryVerdict => {
  const invalid: string[] = []
  const unknown: string[] = []
  for (const change of inventory.tracked)
    if (change.kind === 'conflict') invalid.push(`Unresolved conflict: ${change.path}`)

  const publicationsByPath = new Map<string, PublicationReference[]>()
  for (const reference of publications) {
    const references = publicationsByPath.get(reference.relativePath)
    if (references === undefined) publicationsByPath.set(reference.relativePath, [reference])
    else references.push(reference)
  }
  const published = new Set<string>()
  let disposable = 0
  let blocking = 0
  const untracked = new Set(inventory.files.map(file => file.path))
  for (const file of [...inventory.trackedFiles, ...inventory.files]) {
    if (file.kind === 'nested-repository') {
      blocking += 1
      invalid.push(`Nested Git repository blocks cleanup: ${file.path}/`)
      continue
    }
    if (file.kind === 'unreadable' || file.kind === 'absent') {
      blocking += 1
      unknown.push(`Could not inspect: ${file.path} (${file.detail ?? 'unknown'})`)
      continue
    }
    if (file.kind === 'other') {
      blocking += 1
      unknown.push(`Unsupported file: ${file.path} ${file.detail ?? ''}`.trim())
      continue
    }
    if (file.kind !== 'file' && file.kind !== 'symlink') continue
    const references = publicationsByPath.get(file.path)
    if (references !== undefined && sensitiveName(file.path)) {
      blocking += 1
      invalid.push(`Dev will not mark a possibly sensitive file safe to delete: ${file.path}`)
      continue
    }
    if (references !== undefined && file.kind === 'symlink') {
      blocking += 1
      invalid.push(`Recorded artifact is no longer a regular file: ${file.path}`)
      continue
    }
    if (references !== undefined && file.kind === 'file') {
      let digest: string
      try {
        digest = regularFileDigest(join(checkout, file.path))
      } catch (cause) {
        blocking += 1
        unknown.push(`Could not read selected artifact: ${file.path} (${errorText(cause)})`)
        continue
      }
      const match = references.find(
        reference => reference.sha256 === digest && reference.byteLength === file.size
      )
      if (match !== undefined) {
        published.add(file.path)
        continue
      }
      blocking += 1
      invalid.push(
        `Selected artifact changed since its publication (${references.map(reference => reference.destination.url).join(', ')}); publish the current file first: ${file.path}`
      )
      continue
    }
    if (untracked.has(file.path)) disposable += 1
  }
  let verdict: EvidenceVerdict = 'valid'
  if (invalid.length > 0) verdict = 'invalid'
  else if (unknown.length > 0) verdict = 'unknown'
  return {
    verdict,
    reasons: [...invalid, ...unknown],
    inventory,
    unpublished: inventory.untracked.filter(path => !published.has(path)).length,
    counts: {
      trackedChanges: inventory.tracked.length,
      files: inventory.files.length,
      published: published.size,
      disposable,
      blocking,
    },
  }
}
