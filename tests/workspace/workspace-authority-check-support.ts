import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import {
  WorkspaceError,
  type WorkspaceExecution,
  type WorkspaceGrant,
} from '../../src/workspace/domain.ts'
import { makeClaims } from './workspace-check-support.ts'
import type { TestAttachment, TestLifecycle } from './workspace-test-lifecycle.ts'

export const inside = (parent: string, path: string): boolean => {
  const offset = relative(parent, path)
  return offset === '' || (!offset.startsWith('..') && !isAbsolute(offset))
}

export const moduleUrl = new URL('./workspace-test-lifecycle.ts', import.meta.url).href

export const srcSpecifier = (module: string): string =>
  JSON.stringify(new URL(`../../src/${module}`, import.meta.url).href)

export const expectWorkspaceError = async (
  promise: Promise<unknown>,
  outcome: WorkspaceError['outcome'],
  message?: RegExp
): Promise<void> => {
  await assert.rejects(
    promise,
    error =>
      error instanceof WorkspaceError &&
      error.outcome === outcome &&
      (message === undefined || message.test(error.message))
  )
}

export const switchStage = async (reader: TestLifecycle, operationId: string) =>
  (await reader.inspect({})).flatMap(view => view.pending).find(item => item.id === operationId)
    ?.stage

export const processExecution = (name: string): WorkspaceExecution => ({
  sessionId: `${name}-session`,
  taskKey: `${name}-task`,
  attemptId: `${name}-attempt`,
  generation: `${name}-generation`,
})

export const liveProcess = {
  pid: process.pid,
  parent: process.ppid,
  group: process.pid,
  birth: 'authority-check',
}

export const startProcessUse = async (
  attachment: TestAttachment,
  grant: WorkspaceGrant,
  launched: WorkspaceExecution
): Promise<void> => {
  await attachment.reportExecution(grant, { kind: 'launch-intent', execution: launched })
  await attachment.reportExecution(grant, { kind: 'spawned', process: liveProcess })
  await attachment.reportExecution(grant, { kind: 'started', tracking: 'process' })
}

export const endProcessUse = async (
  attachment: TestAttachment,
  grant: WorkspaceGrant
): Promise<void> => {
  await attachment.reportExecution(grant, { kind: 'observed', processes: [] })
  await attachment.reportExecution(grant, {
    kind: 'quiescent',
    reason: 'fixture process family observed gone',
  })
}

export const findUse = async (lifecycleValue: TestLifecycle, useId: string) =>
  (await lifecycleValue.inspect({})).flatMap(view => view.uses).find(use => use.id === useId)

export const ready = (result: Awaited<ReturnType<TestAttachment['authorizeWriter']>>) => {
  if (result.kind !== 'ready') throw new Error(`Expected a ready grant, got ${result.kind}`)
  return result.grant
}

export const resolveDefaultRoot = (
  installation: URL,
  cwd: string,
  env: Readonly<Record<string, string>>
): string => {
  const resolver = new URL('src/workspace/authority-root.ts', installation).href
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { defaultAuthorityRoot } = await import(${JSON.stringify(resolver)})
      process.stdout.write(JSON.stringify(defaultAuthorityRoot()))`,
    ],
    { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 }
  )
  if (result.status !== 0 || result.stdout.length === 0)
    throw new Error(`The default root was not resolved (${result.status}): ${result.stderr}`)
  const resolved: unknown = JSON.parse(result.stdout)
  if (typeof resolved !== 'string') throw new Error('The resolver returned a non-string root')
  return resolved
}

export const makeAuthorityCheckContext = (prefix: string) => {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const { claim, passed } = makeClaims()
  const repo = join(sandbox, 'repo')
  const root = join(sandbox, 'authority')
  mkdirSync(repo)

  const git = (args: readonly string[], cwd = repo): string => {
    const result = spawnSync('git', [...args], { cwd, encoding: 'utf8' })
    if (result.status !== 0)
      throw new Error(`${args.join(' ')} failed: ${result.error?.message ?? result.stderr}`)
    return result.stdout.trim()
  }

  let emptyRepoTemplate: string | undefined
  const repoTemplates = new Map<string, { readonly dir: string; readonly head: string }>()
  let templateCount = 0

  const initRepository = (path: string, file: string, content: string): string => {
    const key = `${file}\0${content}`
    let template = repoTemplates.get(key)
    if (template === undefined) {
      if (emptyRepoTemplate === undefined) {
        emptyRepoTemplate = join(sandbox, '.repo-template-empty')
        mkdirSync(emptyRepoTemplate)
        git(['init', '--quiet', '-b', 'main'], emptyRepoTemplate)
        git(['config', 'user.name', 'Workspace Authority Test'], emptyRepoTemplate)
        git(['config', 'user.email', 'workspace-authority@example.invalid'], emptyRepoTemplate)
      }
      templateCount += 1
      const dir = join(sandbox, `.repo-template-${templateCount}`)
      cpSync(emptyRepoTemplate, dir, { recursive: true })
      writeFileSync(join(dir, file), content)
      git(['add', file], dir)
      git(['commit', '--quiet', '-m', 'fixture'], dir)
      template = { dir, head: git(['rev-parse', 'HEAD'], dir) }
      repoTemplates.set(key, template)
    }
    cpSync(template.dir, path, { recursive: true })
    return template.head
  }

  const conversation = (name: string) => {
    const dataHome = join(sandbox, `data-${name}`)
    mkdirSync(dataHome, { recursive: true })
    const sessionFile = join(dataHome, 'session.jsonl')
    writeFileSync(sessionFile, '{}\n', { mode: 0o600 })
    return { sessionId: `session-${name}`, sessionFile, dataHome }
  }

  const children = new Set<ReturnType<typeof spawn>>()
  process.on('exit', () => {
    for (const child of children) child.kill('SIGKILL')
  })

  const runChild = (code: string): Promise<string> =>
    new Promise((resolveOutput, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      children.add(child)
      child.once('close', () => children.delete(child))
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk
      })
      child.once('error', reject)
      child.once('close', (codeValue, signal) =>
        codeValue === 0
          ? resolveOutput(stdout.trim())
          : reject(
              new Error(
                `Child failed (code=${String(codeValue)}, signal=${String(signal)}): ${stderr}`
              )
            )
      )
    })

  const runKilledChild = (
    code: string,
    expectedSignal: NodeJS.Signals = 'SIGKILL'
  ): Promise<void> =>
    new Promise((resolveKilled, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      children.add(child)
      child.once('close', () => children.delete(child))
      let stderr = ''
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk
      })
      child.once('error', reject)
      child.once('close', (codeValue, signal) => {
        if (codeValue === null && signal === expectedSignal && stderr === '') {
          resolveKilled()
          return
        }
        reject(
          new Error(
            `Expected child to terminate with signal=${expectedSignal} and empty stderr, got code=${String(codeValue)} signal=${String(signal)}: ${stderr}`
          )
        )
      })
    })

  const initPrimaryRepo = (): string => {
    git(['init', '--quiet', '-b', 'main'])
    git(['config', 'user.name', 'Workspace Authority Test'])
    git(['config', 'user.email', 'workspace-authority@example.invalid'])
    writeFileSync(join(repo, 'tracked.txt'), 'committed fixture\n')
    writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n')
    git(['add', 'tracked.txt', '.gitignore'])
    git(['commit', '--quiet', '-m', 'fixture'])
    return git(['rev-parse', 'HEAD'])
  }

  const cleanup = (): void => {
    rmSync(sandbox, { recursive: true, force: true })
  }

  return {
    sandbox,
    claim,
    passed,
    repo,
    root,
    git,
    initRepository,
    conversation,
    runChild,
    runKilledChild,
    initPrimaryRepo,
    cleanup,
  }
}
