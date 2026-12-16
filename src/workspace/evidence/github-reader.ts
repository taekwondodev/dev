import { execFile as execFileCallback, execFileSync } from 'node:child_process'
import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { errorText } from '../../core/error-text.ts'
import { CommitSha, WORKER_REQUEST_TIMEOUT_MS } from '../domain.ts'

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
