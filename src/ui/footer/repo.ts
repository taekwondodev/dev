import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { access, open, readdir, readFile } from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { inspectGitDirectory } from '../../core/git-discovery.ts'
import { gitArguments, gitEnvironment, gitExecutable } from '../../core/git-env.ts'
import { canonicalDir } from '../shared.ts'

const run = promisify(execFile)

export interface Diff {
  readonly added: number
  readonly removed: number
}

export interface RepoFacts {
  readonly url?: string
  readonly defaultBranch?: string
  readonly worktrees: number
  readonly diff?: Diff
}

export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed'

export interface PullRequest {
  readonly number: number
  readonly url: string
  readonly state: PullRequestState
}

const NO_REPO: RepoFacts = { worktrees: 0 }
const UNTRACKED_FILES = 500
const UNTRACKED_BYTES = 1024 * 1024
const UNTRACKED_CONCURRENCY = 16
const BINARY_PROBE = 8000
const TIMEOUT_MS = 10_000
const GH_FALLBACK_BINARY = '/opt/homebrew/bin/gh'
const resolveGhBinary = (): string => {
  const pathValue = process.env.PATH ?? ''
  for (const dir of pathValue.split(delimiter)) {
    if (dir === '') continue
    const candidate = join(dir, 'gh')
    try {
      accessSync(candidate, fsConstants.X_OK)
      return candidate
    } catch {}
  }
  return GH_FALLBACK_BINARY
}
export const GH_BINARY = resolveGhBinary()
const GITHUB_USER = 'taekwondodev'
const GH_ENV: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }

interface Checkout {
  readonly root: string
  readonly common: string
}

interface RepoSlug {
  readonly owner: string
  readonly name: string
}

interface RepoMeta extends Checkout {
  readonly url?: string
  readonly slug?: RepoSlug
  readonly fork: boolean
  readonly defaultBranch?: string
}

const META_CACHE_LIMIT = 32
const metaCache = new Map<string, RepoMeta | null>()
let metaEpoch = 0

export const invalidateRepoMeta = (cwd?: string): void => {
  metaEpoch += 1
  if (cwd === undefined) metaCache.clear()
  else metaCache.delete(resolve(cwd))
}

const cacheMeta = (key: string, value: RepoMeta | null): void => {
  metaCache.delete(key)
  metaCache.set(key, value)
  while (metaCache.size > META_CACHE_LIMIT) {
    const oldest = metaCache.keys().next().value
    if (oldest === undefined) break
    metaCache.delete(oldest)
  }
}

const findCheckout = (cwd: string): Checkout | undefined => {
  const canonical = canonicalDir(resolve(cwd))
  const inspected =
    canonical === undefined
      ? inspectGitDirectory(cwd)
      : inspectGitDirectory(canonical, { canonical: true })
  if (inspected?.kind !== 'repo') return undefined
  return { root: inspected.root, common: inspected.commonDir }
}

const githubSlug = (config: string): RepoSlug | undefined => {
  const origin = /\[remote "origin"\]([^[]*)/.exec(config)?.[1]
  const url = origin === undefined ? undefined : /^\s*url\s*=\s*(\S+)/m.exec(origin)?.[1]
  const match =
    url === undefined
      ? undefined
      : /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/(?:[^@/]+@)?github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(
          url
        )
  const owner = match?.[1]
  const name = match?.[2]
  return owner !== undefined && name !== undefined ? { owner, name } : undefined
}

export const githubUrl = (config: string): string | undefined => {
  const slug = githubSlug(config)
  return slug === undefined ? undefined : `https://github.com/${slug.owner}/${slug.name}`
}

const linkedWorktrees = async (common: string): Promise<number> => {
  const admin = join(common, 'worktrees')
  const names = await readdir(admin).catch(() => [] as string[])
  if (names.length === 0) return 0
  const alive = await Promise.all(
    names.map(name =>
      readFile(join(admin, name, 'gitdir'), 'utf8').then(
        path =>
          access(path.trim()).then(
            () => true,
            () => false
          ),
        () => false
      )
    )
  )
  let count = 0
  for (const ok of alive) if (ok) count += 1
  return count
}

const defaultBranch = async (common: string): Promise<string | undefined> => {
  const head = await readFile(join(common, 'refs/remotes/origin/HEAD'), 'utf8').catch(() => '')
  return /^ref: refs\/remotes\/origin\/(.+)$/m.exec(head)?.[1]?.trim()
}

const git = async (root: string, ...args: string[]): Promise<string> => {
  const options = {
    cwd: root,
    env: gitEnvironment(),
    timeout: TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  }
  return (await run(gitExecutable(), gitArguments(['--no-optional-locks', ...args]), options))
    .stdout
}

export const shortstat = (value: string): Diff => ({
  added: Number(/(\d+) insertions?\(\+\)/.exec(value)?.[1] ?? 0),
  removed: Number(/(\d+) deletions?\(-\)/.exec(value)?.[1] ?? 0),
})

const fileLines = async (path: string): Promise<number> => {
  const file = await open(path, 'r').catch(() => undefined)
  if (file === undefined) return 0
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size === 0 || info.size > UNTRACKED_BYTES) return 0
    const content = await file.readFile()
    if (content.subarray(0, BINARY_PROBE).includes(0)) return 0
    let lines = 0
    for (let index = content.indexOf(10); index !== -1; index = content.indexOf(10, index + 1))
      lines += 1
    return content.at(-1) === 10 ? lines : lines + 1
  } finally {
    await file.close()
  }
}

const countUntrackedLines = async (root: string, untracked: string): Promise<number> => {
  if (untracked.length === 0) return 0
  const names: string[] = []
  let start = 0
  while (start < untracked.length && names.length < UNTRACKED_FILES) {
    const end = untracked.indexOf('\0', start)
    const sliceEnd = end === -1 ? untracked.length : end
    if (sliceEnd > start) names.push(untracked.slice(start, sliceEnd))
    if (end === -1) break
    start = end + 1
  }
  if (names.length === 0) return 0
  let total = 0
  if (names.length <= UNTRACKED_CONCURRENCY) {
    const counts = await Promise.all(names.map(name => fileLines(join(root, name))))
    for (const lines of counts) total += lines
    return total
  }
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < names.length) {
      const name = names[cursor]
      cursor += 1
      if (name === undefined) break
      total += await fileLines(join(root, name))
    }
  }
  await Promise.all(Array.from({ length: UNTRACKED_CONCURRENCY }, worker))
  return total
}

const readDiff = async (root: string): Promise<Diff | undefined> => {
  try {
    const [tracked, untracked] = await Promise.all([
      git(root, 'diff', 'HEAD', '--shortstat', '--no-renames', '--no-ext-diff', '--no-textconv'),
      git(root, 'ls-files', '--others', '--exclude-standard', '-z'),
    ])
    const diff = shortstat(tracked)
    if (untracked.length === 0) return diff
    const extra = await countUntrackedLines(root, untracked)
    return extra === 0 ? diff : { added: diff.added + extra, removed: diff.removed }
  } catch {
    return undefined
  }
}

const isForkConfig = (config: string): boolean =>
  /\[remote "upstream"\]/.test(config) || /^\s*gh-resolved\s*=\s*(?!base\b)\S+/m.test(config)

const readRepoMeta = async (cwd: string): Promise<RepoMeta | null> => {
  const key = resolve(cwd)
  const cached = metaCache.get(key)
  if (cached !== undefined) return cached
  const epoch = metaEpoch
  const found = findCheckout(cwd)
  if (found === undefined) {
    if (epoch === metaEpoch) cacheMeta(key, null)
    return null
  }
  const [config, branch] = await Promise.all([
    readFile(join(found.common, 'config'), 'utf8').catch(() => ''),
    defaultBranch(found.common),
  ])
  const slug = githubSlug(config)
  const url = slug === undefined ? undefined : `https://github.com/${slug.owner}/${slug.name}`
  const meta: RepoMeta = {
    root: found.root,
    common: found.common,
    fork: isForkConfig(config),
    ...(url === undefined ? {} : { url }),
    ...(slug === undefined ? {} : { slug }),
    ...(branch === undefined ? {} : { defaultBranch: branch }),
  }
  if (epoch === metaEpoch) cacheMeta(key, meta)
  return meta
}

export const readRepoFacts = async (cwd: string): Promise<RepoFacts> => {
  const meta = await readRepoMeta(cwd)
  if (meta === null) return NO_REPO
  const [worktrees, diff] = await Promise.all([linkedWorktrees(meta.common), readDiff(meta.root)])
  return {
    ...(meta.url === undefined ? {} : { url: meta.url }),
    ...(meta.defaultBranch === undefined ? {} : { defaultBranch: meta.defaultBranch }),
    worktrees,
    ...(diff === undefined ? {} : { diff }),
  }
}

export const pullRequestState = (state: string, isDraft: boolean): PullRequestState => {
  if (state === 'MERGED') return 'merged'
  if (state === 'CLOSED') return 'closed'
  return isDraft ? 'draft' : 'open'
}

export const restPullRequest = (item: unknown): PullRequest | undefined => {
  if (typeof item !== 'object' || item === null) return undefined
  const record = item as Record<string, unknown>
  if (typeof record.number !== 'number' || typeof record.html_url !== 'string') return undefined
  let state: PullRequestState = 'open'
  if (record.merged_at !== null && record.merged_at !== undefined) state = 'merged'
  else if (record.state === 'closed') state = 'closed'
  else if (record.draft === true) state = 'draft'
  return { number: record.number, url: record.html_url, state }
}

const PR_ETAG_LIMIT = 32
const prEtagCache = new Map<string, { readonly etag: string; readonly value?: PullRequest }>()
let ghTokenPromise: Promise<string | undefined> | undefined

const cacheEtag = (
  key: string,
  entry: { readonly etag: string; readonly value?: PullRequest }
): void => {
  prEtagCache.delete(key)
  prEtagCache.set(key, entry)
  while (prEtagCache.size > PR_ETAG_LIMIT) {
    const oldest = prEtagCache.keys().next().value
    if (oldest === undefined) break
    prEtagCache.delete(oldest)
  }
}

const ghToken = (): Promise<string | undefined> => {
  if (ghTokenPromise === undefined) {
    const pending = run(GH_BINARY, ['auth', 'token'], { timeout: TIMEOUT_MS, env: GH_ENV }).then(
      ({ stdout }) => {
        const token = stdout.trim()
        if (token === '') {
          if (ghTokenPromise === pending) ghTokenPromise = undefined
          return undefined
        }
        return token
      },
      () => {
        if (ghTokenPromise === pending) ghTokenPromise = undefined
        return undefined
      }
    )
    ghTokenPromise = pending
  }
  return ghTokenPromise
}

export interface PullRequestDeps {
  readonly getToken?: () => Promise<string | undefined>
  readonly invalidateToken?: () => void
  readonly ghFallback?: (cwd: string, branch: string) => Promise<PullRequest | undefined>
}

const fetchRestPullRequest = async (
  slug: RepoSlug,
  branch: string,
  token: string
): Promise<{ readonly status: number; readonly value?: PullRequest }> => {
  const key = `${slug.owner}/${slug.name}\0${branch}`
  const cached = prEtagCache.get(key)
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dev',
    ...(cached === undefined ? {} : { 'If-None-Match': cached.etag }),
  }
  const url = `https://api.github.com/repos/${slug.owner}/${slug.name}/pulls?head=${encodeURIComponent(`${slug.owner}:${branch}`)}&state=all&sort=created&direction=desc&per_page=1`
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (res.status === 304 && cached !== undefined) return { status: 304, value: cached.value }
  if (!res.ok) return { status: res.status }
  const items: unknown = await res.json()
  const value = Array.isArray(items) ? restPullRequest(items[0]) : undefined
  const etag = res.headers.get('etag')
  if (etag !== null && etag !== '')
    cacheEtag(key, { etag, ...(value === undefined ? {} : { value }) })
  return { status: res.status, value }
}

const readPullRequestViaGh = async (
  cwd: string,
  branch: string
): Promise<PullRequest | undefined> => {
  if (branch.startsWith('-')) return undefined
  const { stdout } = await run(
    GH_BINARY,
    ['pr', 'view', '--json', 'number,url,state,isDraft', '--', branch],
    { cwd, timeout: TIMEOUT_MS, env: GH_ENV }
  )
  const view = JSON.parse(stdout) as {
    number: number
    url: string
    state: string
    isDraft: boolean
  }
  return { number: view.number, url: view.url, state: pullRequestState(view.state, view.isDraft) }
}

export const readPullRequest = async (
  cwd: string,
  branch: string,
  deps?: PullRequestDeps
): Promise<PullRequest | undefined> => {
  const getToken = deps?.getToken ?? ghToken
  const invalidateToken =
    deps?.invalidateToken ??
    (() => {
      ghTokenPromise = undefined
    })
  const ghFallback = deps?.ghFallback ?? readPullRequestViaGh
  try {
    const meta = await readRepoMeta(cwd)
    if (meta?.slug?.owner === GITHUB_USER && !meta.fork) {
      let token = await getToken()
      if (token !== undefined) {
        let result = await fetchRestPullRequest(meta.slug, branch, token)
        if (result.status === 401) {
          invalidateToken()
          token = await getToken()
          if (token !== undefined) result = await fetchRestPullRequest(meta.slug, branch, token)
        }
        return result.status === 200 || result.status === 304 ? result.value : undefined
      }
    }
    return await ghFallback(cwd, branch)
  } catch {
    return undefined
  }
}
