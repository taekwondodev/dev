import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import { projectIdentity } from '../core/git-discovery.ts'
import { INSTALLATION_ROOT } from '../core/installation-root.ts'
import {
  PreferenceSchema,
  type PreferencesError,
  toPreferencesError,
  withPreferencePublication,
} from './preference-storage.ts'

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
