import { execFile, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { errorText, hasErrorCode } from './error-text.ts'
import {
  GIT_TIMEOUT_MS,
  PATH_GIT,
  gitArguments,
  gitDiscoveryOverridden,
  gitEnvironment,
  gitExecutable,
  gitdirPointer,
  resetIdentityGit,
} from './git-env.ts'

export class GitDiscoveryError extends Schema.TaggedError<
  GitDiscoveryError,
  { readonly brand: unique symbol }
>()('GitDiscoveryError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const runGit = (
  cwd: string,
  args: readonly string[],
  isolated = false
): Effect.Effect<string, unknown> =>
  Effect.callback(resume => {
    const argv = isolated
      ? gitArguments(['-C', cwd, ...args])
      : ['--no-pager', '-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args]
    const env = isolated
      ? gitEnvironment()
      : {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
        }
    const child = execFile(
      gitExecutable(),
      argv,
      { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 1024 * 1024, env },
      (error, stdout) => {
        if (error) resume(Effect.fail(error))
        else resume(Effect.succeed(stdout.toString().trim()))
      }
    )
    return Effect.sync(() => {
      child.kill()
    })
  })

export const listGitWorktreesSync = (commonPath: string): string | undefined => {
  const args = gitArguments([
    '-c',
    'core.fsmonitor=false',
    '--git-dir',
    commonPath,
    'worktree',
    'list',
    '--porcelain',
    '-z',
  ])
  const options = {
    encoding: 'utf8' as const,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    timeout: GIT_TIMEOUT_MS,
    env: gitEnvironment(),
  }
  const executable = gitExecutable()
  const first = spawnSync(executable, args, options)
  if (first.error === undefined) return first.status === 0 ? first.stdout : undefined
  if (executable === PATH_GIT || existsSync(executable)) return undefined
  resetIdentityGit()
  const retry = spawnSync(PATH_GIT, args, options)
  return retry.error === undefined && retry.status === 0 ? retry.stdout : undefined
}

export type GitInspection =
  | { readonly kind: 'repo'; readonly root: string; readonly commonDir: string }
  | { readonly kind: 'none' }

export interface InspectGitDirectoryOptions {
  readonly canonical?: boolean
  readonly cache?: Map<string, GitInspection | undefined>
}

const canonicalMatches = (path: string): boolean => {
  try {
    return realpathSync.native(path) === path
  } catch {
    return false
  }
}

export const inspectGitDirectory = (
  cwd: string,
  options?: InspectGitDirectoryOptions
): GitInspection | undefined => {
  if (gitDiscoveryOverridden()) return undefined
  const resolved = options?.canonical ? cwd : resolve(cwd)
  if (!options?.canonical && !canonicalMatches(resolved)) return undefined
  const cache = options?.cache
  const visited: string[] | undefined = cache === undefined ? undefined : []
  const finish = (result: GitInspection | undefined): GitInspection | undefined => {
    if (cache !== undefined && visited !== undefined) {
      for (const dir of visited) cache.set(dir, result)
    }
    return result
  }
  let current = resolved
  for (;;) {
    if (cache !== undefined && cache.has(current)) return finish(cache.get(current))
    visited?.push(current)
    if (existsSync(join(current, 'HEAD')) && existsSync(join(current, 'objects')))
      return finish(undefined)
    const dotGit = join(current, '.git')
    let info: ReturnType<typeof lstatSync> | undefined
    try {
      info = lstatSync(dotGit)
    } catch (cause) {
      if (!hasErrorCode(cause, 'ENOENT')) return finish(undefined)
    }
    if (info !== undefined) {
      if (info.isDirectory()) {
        if (!existsSync(join(dotGit, 'HEAD')) || !existsSync(join(dotGit, 'objects')))
          return finish(undefined)
        return finish({ kind: 'repo', root: current, commonDir: dotGit })
      }
      if (info.isFile()) {
        let content: string
        try {
          content = readFileSync(dotGit, 'utf8')
        } catch {
          return finish(undefined)
        }
        const target = gitdirPointer(content)?.trim()
        if (target === undefined || target.length === 0) return finish(undefined)
        const gitDir = resolve(current, target)
        if (!canonicalMatches(gitDir) || !existsSync(join(gitDir, 'HEAD'))) return finish(undefined)
        const commonFile = join(gitDir, 'commondir')
        let commonDir = gitDir
        if (existsSync(commonFile)) {
          let commonText: string
          try {
            commonText = readFileSync(commonFile, 'utf8').trim()
          } catch {
            return finish(undefined)
          }
          if (commonText.length === 0) return finish(undefined)
          commonDir = resolve(gitDir, commonText)
          if (!canonicalMatches(commonDir)) return finish(undefined)
        }
        if (!existsSync(join(commonDir, 'objects'))) return finish(undefined)
        return finish({ kind: 'repo', root: current, commonDir })
      }
      return finish(undefined)
    }
    const parent = dirname(current)
    if (parent === current) return finish({ kind: 'none' })
    current = parent
  }
}

export interface GitRootIdentity {
  readonly root: string | undefined
  readonly identity: string
}

export const inspectGitRoot = (cwd: string): Effect.Effect<GitRootIdentity> =>
  Effect.suspend(() => {
    const inspected = inspectGitDirectory(cwd)
    if (inspected !== undefined)
      return Effect.succeed(
        inspected.kind === 'repo'
          ? { root: inspected.root, identity: inspected.commonDir }
          : { root: undefined, identity: resolve(cwd) }
      )
    return runGit(cwd, ['rev-parse', '--show-toplevel', '--git-common-dir']).pipe(
      Effect.map((output): GitRootIdentity => {
        const lines = output.split(/\r?\n/)
        const root = lines[0]?.trim()
        const commonDir = lines[1]?.trim()
        if (
          root !== undefined &&
          root.length > 0 &&
          commonDir !== undefined &&
          commonDir.length > 0
        )
          return { root, identity: resolve(cwd, commonDir) }
        return { root: root || undefined, identity: resolve(cwd) }
      }),
      Effect.catch(() =>
        runGit(cwd, ['rev-parse', '--git-common-dir']).pipe(
          Effect.map(commonDir => ({ root: undefined, identity: resolve(cwd, commonDir) })),
          Effect.orElseSucceed(() => ({ root: undefined, identity: resolve(cwd) }))
        )
      )
    )
  })

export const gitRoot = (cwd: string): Effect.Effect<string | undefined> =>
  Effect.suspend(() => {
    const inspected = inspectGitDirectory(cwd)
    if (inspected !== undefined)
      return Effect.succeed(inspected.kind === 'repo' ? inspected.root : undefined)
    return runGit(cwd, ['rev-parse', '--show-toplevel']).pipe(Effect.orElseSucceed(() => undefined))
  })

export const projectIdentity = (cwd: string): Effect.Effect<string> =>
  Effect.suspend(() => {
    const inspected = inspectGitDirectory(cwd)
    if (inspected !== undefined)
      return Effect.succeed(inspected.kind === 'repo' ? inspected.commonDir : resolve(cwd))
    return runGit(cwd, ['rev-parse', '--git-common-dir']).pipe(
      Effect.map(commonDir => resolve(cwd, commonDir)),
      Effect.orElseSucceed(() => resolve(cwd))
    )
  })

export const initRepository = (cwd: string): Effect.Effect<void, GitDiscoveryError> =>
  runGit(cwd, ['init', '--quiet'], true).pipe(
    Effect.asVoid,
    Effect.mapError(
      cause =>
        new GitDiscoveryError({
          message: `Cannot initialize a Git repository: ${errorText(cause)}`,
          cause,
        })
    )
  )
