import { execFile, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { INSTALLATION_ROOT } from '../core/installation-root.ts'
import {
  PreferenceSchema,
  PreferencesError,
  readErrorCode,
  toPreferencesError,
  withPreferencePublication,
} from './preference-storage.ts'
import {
  GIT_TIMEOUT_MS,
  PATH_GIT,
  gitArguments,
  gitDiscoveryOverridden,
  gitEnvironment,
  gitExecutable,
  gitdirPointer,
  resetIdentityGit,
} from '../core/git-env.ts'
import { RepositoryRoot } from '../workspace/domain.ts'

export { cleanPreferenceTemporaries, PreferencesError } from './preference-storage.ts'

const decodePreference = Schema.decodeEffect(Schema.fromJsonString(PreferenceSchema))

type SelectionSource = 'configured default' | 'saved preference' | 'temporary override'

export interface Selection {
  readonly identity: string
  readonly path: string
  readonly profile: string
  readonly source: SelectionSource
}

export interface ResolveSelectionOptions {
  readonly cwd: string
  readonly dataHome: string
  readonly defaultProfile: string
  readonly explicit?: string
  readonly identity?: string
}

export interface SaveSelectionOptions {
  readonly cwd: string
  readonly dataHome: string
  readonly profile: string
}

const defaultPath = join(INSTALLATION_ROOT, '.dev')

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

export const CANNOT_RESOLVE_DATA_HOME = 'Cannot resolve dev data home'
export const CANNOT_RESOLVE_PROFILE_SELECTION = 'Cannot resolve profile selection'
export const CANNOT_PREPARE_SESSION_DIRECTORY = 'Cannot prepare session directory'

export const defaultDataHome: Effect.Effect<string, PreferencesError> = Effect.gen(function* () {
  const configured = yield* Config.String('DEV_DATA_HOME').pipe(
    Config.withDefault(defaultPath),
    Effect.mapError(error => toPreferencesError(error, CANNOT_RESOLVE_DATA_HOME))
  )
  return resolve(configured)
})

export const globalPiAgentDir = (): string => join(homedir(), '.pi', 'agent')

export const globalPiAuthPath = (): string => join(globalPiAgentDir(), 'auth.json')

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
      if (readErrorCode(cause) !== 'ENOENT') return finish(undefined)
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

export const initRepository = (cwd: string): Effect.Effect<void, PreferencesError> =>
  runGit(cwd, ['init', '--quiet'], true).pipe(
    Effect.asVoid,
    Effect.mapError(error => toPreferencesError(error, 'Cannot initialize a Git repository'))
  )

export const repositoryRootLayer = Layer.succeed(
  RepositoryRoot,
  RepositoryRoot.of({ resolve: gitRoot })
)

const projectIdentity = (cwd: string): Effect.Effect<string> =>
  Effect.suspend(() => {
    const inspected = inspectGitDirectory(cwd)
    if (inspected !== undefined)
      return Effect.succeed(inspected.kind === 'repo' ? inspected.commonDir : resolve(cwd))
    return runGit(cwd, ['rev-parse', '--git-common-dir']).pipe(
      Effect.map(commonDir => resolve(cwd, commonDir)),
      Effect.orElseSucceed(() => resolve(cwd))
    )
  })

const preferencePath = (dataHome: string, identity: string): string => {
  const key = createHash('sha256').update(identity).digest('hex').slice(0, 32)
  return join(dataHome, 'preferences', `${key}.json`)
}

const readPreference = Effect.fnUntraced(
  function* (path: string) {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(path).pipe(
      Effect.catchIf(
        error => error.reason._tag === 'NotFound',
        () => Effect.undefined
      )
    )
    if (text === undefined) return {}
    return yield* decodePreference(text)
  },
  (effect, path) =>
    Effect.mapError(effect, error =>
      toPreferencesError(error, `Cannot read dev preference ${path}`)
    )
)

export const resolveSelection: (
  options: ResolveSelectionOptions
) => Effect.Effect<Selection, PreferencesError, FileSystem.FileSystem> = Effect.fnUntraced(
  function* (options) {
    const identity = options.identity ?? (yield* projectIdentity(options.cwd))
    const path = preferencePath(options.dataHome, identity)
    const saved = (yield* readPreference(path)).profile
    let source: SelectionSource = 'configured default'
    if (saved !== undefined) source = 'saved preference'
    if (options.explicit !== undefined) source = 'temporary override'
    return {
      identity,
      path,
      profile: options.explicit ?? saved ?? options.defaultProfile,
      source,
    }
  },
  Effect.mapError(error => toPreferencesError(error, CANNOT_RESOLVE_PROFILE_SELECTION))
)

export const saveSelection: (
  options: SaveSelectionOptions
) => Effect.Effect<string, PreferencesError, FileSystem.FileSystem> = Effect.fnUntraced(
  function* (options) {
    const fs = yield* FileSystem.FileSystem
    const identity = yield* projectIdentity(options.cwd)
    const path = preferencePath(options.dataHome, identity)
    yield* fs.makeDirectory(dirname(path), { recursive: true, mode: 0o700 })
    yield* withPreferencePublication(
      dirname(path),
      Effect.try({
        try: () => {
          const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
          const payload = `${JSON.stringify({ profile: options.profile, project: identity }, null, 2)}\n`
          let fd: number | undefined
          let renamed = false
          try {
            fd = openSync(
              temporary,
              constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
              0o600
            )
            writeFileSync(fd, payload, 'utf8')
            closeSync(fd)
            fd = undefined
            renameSync(temporary, path)
            renamed = true
          } finally {
            if (fd !== undefined) {
              try {
                closeSync(fd)
              } catch {}
            }
            if (!renamed) {
              try {
                unlinkSync(temporary)
              } catch {}
            }
          }
        },
        catch: cause => toPreferencesError(cause, 'Cannot save profile selection'),
      })
    )
    return path
  },
  Effect.mapError(error => toPreferencesError(error, 'Cannot save profile selection'))
)

export const sessionDir: (
  dataHome: string
) => Effect.Effect<string, PreferencesError, FileSystem.FileSystem> = Effect.fnUntraced(
  function* (dataHome) {
    const path = join(dataHome, 'sessions')
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(path, { recursive: true, mode: 0o700 })
    return path
  },
  Effect.mapError(error => toPreferencesError(error, CANNOT_PREPARE_SESSION_DIRECTORY))
)
