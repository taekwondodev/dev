import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  SweepReceipt,
  SweepRow,
  WorkspaceGrant,
  WorkspaceId,
} from '../../src/workspace/domain.ts'
import { newId } from '../../src/workspace/platform.ts'
import {
  openLifecycle,
  type TestAttachment,
  type TestLifecycle,
} from './workspace-test-lifecycle.ts'

export const sweepSandbox = (name: string): string =>
  realpathSync(mkdtempSync(join(tmpdir(), `dev-${name}-`)))

export const git = (args: readonly string[], cwd: string): string =>
  execFileSync('git', [...args], { cwd, encoding: 'utf8' }).trim()

export const ready = (result: Awaited<ReturnType<TestAttachment['authorize']>>): WorkspaceGrant => {
  if (result.kind !== 'ready')
    throw new Error(`expected a ready grant, got ${JSON.stringify(result)}`)
  return result.grant
}
export const taskOf = (grant: WorkspaceGrant): WorkspaceId => {
  if (grant.taskId === undefined) throw new Error('a write grant carries a task identity')
  return grant.taskId
}
type WorkspaceRow = Extract<SweepRow, { readonly kind: 'workspace' }>
type ArtifactsRow = Extract<SweepRow, { readonly kind: 'task-artifacts' }>
export const artifactsRowOf = (
  receipt: SweepReceipt,
  taskId: WorkspaceId
): ArtifactsRow | undefined =>
  receipt.rows.find(
    (entry): entry is ArtifactsRow => entry.kind === 'task-artifacts' && entry.taskId === taskId
  )
export const rowOf = (receipt: SweepReceipt, workspaceId: WorkspaceId): WorkspaceRow => {
  const row = receipt.rows.find(
    (entry): entry is WorkspaceRow =>
      entry.kind === 'workspace' && entry.workspaceId === workspaceId
  )
  if (row === undefined)
    throw new Error(`no receipt row for ${workspaceId}: ${JSON.stringify(receipt.rows)}`)
  return row
}
export const sweepWith = (
  using: TestLifecycle,
  anchor: WorkspaceId,
  delegatedCwds: readonly string[] = [],
  occupiedPaths: readonly string[] = []
) =>
  using.sweep({
    moment: 'quit',
    anchorWorkspaceId: anchor,
    delegatedCwds,
    occupiedPaths,
  })

export interface GitShim {
  readonly dir: string
  readonly withPath: <T>(
    run: () => Promise<T>,
    env?: Readonly<Record<string, string>>
  ) => Promise<T>
}

export const withGitShim = async <T>(
  sandbox: string,
  name: string,
  body: (systemGit: string) => string,
  run: (shim: GitShim) => Promise<T>
): Promise<T> => {
  const systemGit = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()
  const dir = join(sandbox, name)
  mkdirSync(dir, { recursive: true })
  const shimPath = join(dir, 'git')
  writeFileSync(shimPath, body(systemGit))
  chmodSync(shimPath, 0o755)
  const withPath = async <R>(
    action: () => Promise<R>,
    env: Readonly<Record<string, string>> = {}
  ): Promise<R> => {
    const savedPath = process.env.PATH
    const savedEnv = new Map<string, string | undefined>()
    for (const [key, value] of Object.entries(env)) {
      savedEnv.set(key, process.env[key])
      process.env[key] = value
    }
    process.env.PATH = savedPath === undefined ? dir : `${dir}:${savedPath}`
    try {
      return await action()
    } finally {
      if (savedPath === undefined) delete process.env.PATH
      else process.env.PATH = savedPath
      for (const [key, previous] of savedEnv) {
        if (previous === undefined) delete process.env[key]
        else process.env[key] = previous
      }
    }
  }
  return run({ dir, withPath })
}

export const openSweepFixture = async (sandbox: string) => {
  const root = join(sandbox, 'authority')
  let conversationCount = 0
  const conversation = () => {
    conversationCount += 1
    const dataHome = join(sandbox, `data-${conversationCount}`)
    mkdirSync(dataHome, { recursive: true })
    const sessionFile = join(dataHome, 'session.jsonl')
    writeFileSync(sessionFile, '{}\n', { mode: 0o600 })
    return { sessionId: `sweep-${conversationCount}`, sessionFile, dataHome }
  }

  const repo = join(sandbox, 'repo')
  mkdirSync(repo)
  git(['init', '--quiet', '-b', 'main'], repo)
  git(['config', 'user.name', 'Sweep Check'], repo)
  git(['config', 'user.email', 'sweep-check@example.invalid'], repo)
  writeFileSync(join(repo, 'tracked.txt'), 'tracked\n')
  writeFileSync(join(repo, '.gitignore'), 'build/\n')
  git(['add', '.'], repo)
  git(['commit', '--quiet', '-m', 'fixture'], repo)
  const lifecycle = await openLifecycle({ root })

  const userCheckout = (name: string): string => {
    const path = join(sandbox, name)
    git(['worktree', 'add', '--quiet', '-b', name, path, 'main'], repo)
    return path
  }
  const reserve = async (cwd: string) => {
    const owner = await lifecycle.attach({ conversation: conversation(), cwd })
    const write = ready(await owner.authorize({ kind: 'write' }))
    return { owner, write, taskId: taskOf(write) }
  }
  const deliverBranch = (checkout: string): string => {
    const name = `delivered-${newId()}`
    git(['switch', '--quiet', '-c', name], checkout)
    writeFileSync(join(checkout, `${name}.txt`), `${name}\n`)
    git(['add', `${name}.txt`], checkout)
    git(['commit', '--quiet', '-m', name], checkout)
    git(['merge', '--quiet', '--ff-only', name], repo)
    return git(['rev-parse', 'HEAD'], checkout)
  }
  const sweepAtQuit = (anchor: WorkspaceId) => sweepWith(lifecycle, anchor)
  return {
    root,
    repo,
    lifecycle,
    conversation,
    userCheckout,
    reserve,
    deliverBranch,
    sweepAtQuit,
  }
}
