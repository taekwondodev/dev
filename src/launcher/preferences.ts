import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { INSTALLATION_ROOT } from '../core/installation-root.ts'
import { errorText } from '../core/error-text.ts'
import { acquireExclusiveLock } from '../core/runtime-coordination.ts'
import {
  GIT_TIMEOUT_MS,
  gitArguments,
  gitDiscoveryOverridden,
  gitEnvironment,
  gitdirPointer,
} from '../workspace/git-env.ts'

export class PreferencesError extends Schema.TaggedError<
  PreferencesError,
  { readonly brand: unique symbol }
>()('PreferencesError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const PreferenceSchema = Schema.Struct({
  profile: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
})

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

const toPreferencesError = (error: unknown, operation: string): PreferencesError =>
  error instanceof PreferencesError
    ? error
    : new PreferencesError({ message: `${operation}: ${errorText(error)}`, cause: error })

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
      'git',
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

type GitInspection =
  | { readonly kind: 'repo'; readonly root: string; readonly commonDir: string }
  | { readonly kind: 'none' }

const canonicalMatches = (path: string): boolean => {
  try {
    return realpathSync.native(path) === path
  } catch {
    return false
  }
}

const readErrorCode = (cause: unknown): string | undefined =>
  typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : undefined

const inspectGitDirectory = (cwd: string): GitInspection | undefined => {
  if (gitDiscoveryOverridden()) return undefined
  const resolved = resolve(cwd)
  if (!canonicalMatches(resolved)) return undefined
  let current = resolved
  for (;;) {
    if (existsSync(join(current, 'HEAD')) && existsSync(join(current, 'objects'))) return undefined
    const dotGit = join(current, '.git')
    let info: ReturnType<typeof lstatSync> | undefined
    try {
      info = lstatSync(dotGit)
    } catch (cause) {
      if (readErrorCode(cause) !== 'ENOENT') return undefined
    }
    if (info !== undefined) {
      if (info.isDirectory()) {
        if (!existsSync(join(dotGit, 'HEAD')) || !existsSync(join(dotGit, 'objects')))
          return undefined
        return { kind: 'repo', root: current, commonDir: dotGit }
      }
      if (info.isFile()) {
        let content: string
        try {
          content = readFileSync(dotGit, 'utf8')
        } catch {
          return undefined
        }
        const target = gitdirPointer(content)?.trim()
        if (target === undefined || target.length === 0) return undefined
        const gitDir = resolve(current, target)
        if (!canonicalMatches(gitDir) || !existsSync(join(gitDir, 'HEAD'))) return undefined
        const commonFile = join(gitDir, 'commondir')
        let commonDir = gitDir
        if (existsSync(commonFile)) {
          let commonText: string
          try {
            commonText = readFileSync(commonFile, 'utf8').trim()
          } catch {
            return undefined
          }
          if (commonText.length === 0) return undefined
          commonDir = resolve(gitDir, commonText)
          if (!canonicalMatches(commonDir)) return undefined
        }
        if (!existsSync(join(commonDir, 'objects'))) return undefined
        return { kind: 'repo', root: current, commonDir }
      }
      return undefined
    }
    const parent = dirname(current)
    if (parent === current) return { kind: 'none' }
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
    return Effect.all(
      {
        root: runGit(cwd, ['rev-parse', '--show-toplevel']).pipe(
          Effect.orElseSucceed(() => undefined)
        ),
        identity: runGit(cwd, ['rev-parse', '--git-common-dir']).pipe(
          Effect.map(commonDir => resolve(cwd, commonDir)),
          Effect.orElseSucceed(() => resolve(cwd))
        ),
      },
      { concurrency: 'unbounded' }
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

export class RepositoryRoot extends Context.Service<
  RepositoryRoot,
  { readonly resolve: (cwd: string) => Effect.Effect<string | undefined> }
>()('dev/preferences/RepositoryRoot') {
  static readonly layer = Layer.succeed(RepositoryRoot, RepositoryRoot.of({ resolve: gitRoot }))
}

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

const withPreferencePublication = <A, E, R>(
  directory: string,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E | PreferencesError, R> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        if (!lstatSync(directory).isDirectory())
          throw new Error(`Preference directory must not be a symlink: ${directory}`)
        return acquireExclusiveLock(
          join(directory, '.publication.lock'),
          'Preference publication is in progress',
          2000
        )
      },
      catch: cause => toPreferencesError(cause, 'Cannot acquire preference publication'),
    }),
    () => effect,
    release => Effect.sync(release)
  )

const PREFERENCE_TEMP_PATTERN = /^[a-f0-9]{32}\.json\.[1-9][0-9]*\.[0-9a-f-]{36}\.tmp$/
const decodePreferenceJson = Schema.decodeOption(Schema.fromJsonString(PreferenceSchema))

export const cleanPreferenceTemporaries = Effect.fnUntraced(function* (dataHome: string) {
  const directory = join(dataHome, 'preferences')
  const hasCandidates = yield* Effect.try({
    try: () => {
      let info: ReturnType<typeof lstatSync>
      try {
        info = lstatSync(directory)
      } catch (cause) {
        if (readErrorCode(cause) === 'ENOENT') return false
        throw cause
      }
      if (!info.isDirectory() || info.isSymbolicLink()) return true
      return readdirSync(directory).some(name => PREFERENCE_TEMP_PATTERN.test(name))
    },
    catch: cause => toPreferencesError(cause, 'Cannot inspect preference temporaries'),
  })
  if (!hasCandidates) return 0
  return yield* withPreferencePublication(
    directory,
    Effect.try({
      try: () => {
        let removed = 0
        for (const name of readdirSync(directory)) {
          if (!PREFERENCE_TEMP_PATTERN.test(name)) continue
          const path = join(directory, name)
          try {
            const info = lstatSync(path)
            if (!info.isFile() || info.nlink !== 1) continue
            const descriptor = openSync(
              path,
              constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
            )
            try {
              const opened = fstatSync(descriptor)
              if (
                !opened.isFile() ||
                opened.nlink !== 1 ||
                opened.ino !== info.ino ||
                opened.dev !== info.dev
              )
                continue
              const decoded = decodePreferenceJson(readFileSync(descriptor, 'utf8'))
              if (decoded._tag === 'None') continue
            } finally {
              closeSync(descriptor)
            }
            const current = lstatSync(path)
            if (
              !current.isFile() ||
              current.nlink !== 1 ||
              current.ino !== info.ino ||
              current.dev !== info.dev ||
              current.mtimeMs !== info.mtimeMs
            )
              continue
            unlinkSync(path)
            removed += 1
          } catch {
            continue
          }
        }
        return removed
      },
      catch: cause => toPreferencesError(cause, 'Cannot clean preference temporaries'),
    })
  )
})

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
