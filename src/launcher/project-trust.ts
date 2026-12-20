import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type Stats,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { gitdirPointer } from '../core/git-env.ts'
import { listGitWorktreesSync } from '../core/git-discovery.ts'

export interface TrustEntry {
  readonly path: string
  readonly decision: boolean
}

export interface TrustStoreLike {
  get(cwd: string): boolean | null
  getEntry(cwd: string): TrustEntry | null
}

interface ResolvedCheckout {
  readonly root: string
  readonly gitAdminPath: string
  readonly commonPath: string
}

interface WorktreeCandidate {
  readonly root: string
  readonly adminPath?: string
}

const MAX_GIT_METADATA_BYTES = 64 * 1024
const NON_STANDARD_GIT_CONFIG =
  /^\s*\[\s*(?:include(?:if)?|worktree)\b|^\s*(?:worktree|worktreeconfig|relativeworktrees|objectformat|refstorage)\s*=|^\s*bare\b(?!\s*=\s*false\s*(?:$|[#;]))/im

const canonicalize = (target: string): string | undefined => {
  try {
    return realpathSync.native(resolve(target))
  } catch {
    return undefined
  }
}

const lstatEntry = (target: string): Stats | undefined => {
  try {
    return lstatSync(target)
  } catch {
    return undefined
  }
}

const isDirectory = (target: string): boolean => {
  const info = lstatEntry(target)
  return info !== undefined && info.isDirectory() && !info.isSymbolicLink()
}

const isPathWithin = (parent: string, child: string): boolean => {
  if (child === parent) return true
  const rel = relative(parent, child)
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

const readSmallRegularFile = (
  path: string,
  maxBytes = MAX_GIT_METADATA_BYTES
):
  | { readonly kind: 'ok'; readonly content: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'oversize' }
  | { readonly kind: 'unsafe' } => {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile()) return { kind: 'unsafe' }
    if (info.size > maxBytes) return { kind: 'oversize' }
    if (info.size === 0) return { kind: 'ok', content: '' }
    const buffer = Buffer.allocUnsafe(info.size)
    let offset = 0
    while (offset < info.size) {
      const count = readSync(fd, buffer, offset, info.size - offset, offset)
      if (count === 0) break
      offset += count
    }
    return { kind: 'ok', content: buffer.toString('utf8', 0, offset) }
  } catch (cause) {
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT')
      return { kind: 'missing' }
    return { kind: 'unsafe' }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

const inspectCheckoutRoot = (root: string): ResolvedCheckout | undefined => {
  if (!isDirectory(root)) return undefined
  const dotGit = join(root, '.git')
  const info = lstatEntry(dotGit)
  if (info === undefined || info.isSymbolicLink()) return undefined
  if (info.isDirectory()) {
    const admin = canonicalize(dotGit)
    if (admin === undefined || !isDirectory(join(admin, 'objects'))) return undefined
    return { root, gitAdminPath: admin, commonPath: admin }
  }
  if (!info.isFile()) return undefined
  const pointer = readSmallRegularFile(dotGit)
  if (pointer.kind !== 'ok') return undefined
  const rawAdmin = gitdirPointer(pointer.content)
  if (rawAdmin === undefined) return undefined
  const admin = canonicalize(isAbsolute(rawAdmin) ? rawAdmin : resolve(root, rawAdmin))
  if (admin === undefined || !isDirectory(admin)) return undefined
  const commondirFile = readSmallRegularFile(join(admin, 'commondir'))
  if (commondirFile.kind === 'missing') {
    if (!isDirectory(join(admin, 'objects'))) return undefined
    return { root, gitAdminPath: admin, commonPath: admin }
  }
  if (commondirFile.kind !== 'ok') return undefined
  const rawCommon = commondirFile.content.trim()
  if (rawCommon.length === 0 || rawCommon.includes('\n')) return undefined
  const common = canonicalize(isAbsolute(rawCommon) ? rawCommon : resolve(admin, rawCommon))
  if (common === undefined || !isDirectory(join(common, 'objects'))) return undefined
  return { root, gitAdminPath: admin, commonPath: common }
}

const findCheckout = (cwd: string): ResolvedCheckout | undefined => {
  const current = canonicalize(cwd)
  if (current === undefined || current.split(sep).includes('.git')) return undefined
  let dir = current
  for (;;) {
    if (lstatEntry(join(dir, '.git')) !== undefined) return inspectCheckoutRoot(dir)
    const head = lstatEntry(join(dir, 'HEAD'))
    if (head?.isFile() === true && isDirectory(join(dir, 'objects'))) return undefined
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

const directWorktreeCandidates = (commonPath: string): readonly WorktreeCandidate[] | undefined => {
  const configFile = readSmallRegularFile(join(commonPath, 'config'))
  if (configFile.kind === 'unsafe') return []
  if (configFile.kind !== 'ok' || NON_STANDARD_GIT_CONFIG.test(configFile.content)) return undefined
  const candidates: WorktreeCandidate[] = []
  if (basename(commonPath) === '.git') {
    const mainRoot = canonicalize(dirname(commonPath))
    if (mainRoot !== undefined) candidates.push({ root: mainRoot, adminPath: commonPath })
  }
  const worktreesDir = join(commonPath, 'worktrees')
  if (!isDirectory(worktreesDir)) return candidates
  let names: string[]
  try {
    names = readdirSync(worktreesDir)
  } catch {
    return undefined
  }
  for (const name of names) {
    const adminDir = join(worktreesDir, name)
    if (!isDirectory(adminDir)) continue
    const gitdirFile = readSmallRegularFile(join(adminDir, 'gitdir'))
    if (gitdirFile.kind !== 'ok') continue
    const rawGitFile = gitdirFile.content.trim()
    if (rawGitFile.length === 0 || rawGitFile.includes('\n')) continue
    const gitFile = isAbsolute(rawGitFile) ? rawGitFile : resolve(adminDir, rawGitFile)
    if (basename(gitFile) !== '.git') continue
    const root = canonicalize(dirname(gitFile))
    const adminPath = canonicalize(adminDir)
    if (root !== undefined && adminPath !== undefined) candidates.push({ root, adminPath })
  }
  return candidates
}

const gitWorktreeCandidates = (commonPath: string): readonly WorktreeCandidate[] => {
  const output = listGitWorktreesSync(commonPath)
  if (output === undefined) return []
  const candidates: WorktreeCandidate[] = []
  for (const stanza of output.split('\0\0')) {
    if (stanza.length === 0) continue
    const fields = stanza.split('\0')
    if (
      fields.some(
        field => field === 'bare' || field === 'prunable' || field.startsWith('prunable ')
      )
    )
      continue
    const rawRoot = fields.find(field => field.startsWith('worktree '))?.slice('worktree '.length)
    if (rawRoot === undefined || rawRoot.length === 0) continue
    const root = canonicalize(rawRoot)
    if (root !== undefined) candidates.push({ root })
  }
  return candidates
}

const verifiedWorktreesFor = (checkout: ResolvedCheckout): readonly string[] => {
  const candidates =
    directWorktreeCandidates(checkout.commonPath) ?? gitWorktreeCandidates(checkout.commonPath)
  const verified = new Set<string>()
  for (const candidate of candidates) {
    const resolved = inspectCheckoutRoot(candidate.root)
    if (resolved === undefined || resolved.commonPath !== checkout.commonPath) continue
    if (candidate.adminPath !== undefined && resolved.gitAdminPath !== candidate.adminPath) continue
    verified.add(resolved.root)
  }
  return verified.has(checkout.root) ? [...verified] : []
}

export const resolveRepositoryTrust = (cwd: string, trustStore: TrustStoreLike): boolean | null => {
  const canonicalCwd = canonicalize(cwd) ?? resolve(cwd)
  const direct = trustStore.getEntry(cwd)
  const directPath =
    direct === null ? undefined : (canonicalize(direct.path) ?? resolve(direct.path))
  if (direct !== null && directPath === canonicalCwd) return direct.decision

  const checkout = findCheckout(cwd)
  if (checkout === undefined) return direct?.decision ?? null
  if (direct !== null && directPath !== undefined && isPathWithin(checkout.root, directPath))
    return direct.decision

  const worktrees = verifiedWorktreesFor(checkout)
  if (worktrees.length === 0) return direct?.decision ?? null

  let siblingTrusted = false
  for (const worktree of worktrees) {
    if (worktree === checkout.root) continue
    const decision = trustStore.get(worktree)
    if (decision === false) return false
    if (decision === true) siblingTrusted = true
  }
  if (direct !== null) return direct.decision
  return siblingTrusted ? true : null
}

export const withRepositoryTrust = <T extends TrustStoreLike>(trustStore: T): T =>
  new Proxy(trustStore, {
    get(target, property): unknown {
      if (property === 'get')
        return (cwd: string): boolean | null => resolveRepositoryTrust(cwd, target)
      const value: unknown = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
