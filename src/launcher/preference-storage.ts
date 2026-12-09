import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { errorText } from '../core/error-text.ts'
import { acquireExclusiveLock } from '../core/runtime-coordination.ts'

export class PreferencesError extends Schema.TaggedError<
  PreferencesError,
  { readonly brand: unique symbol }
>()('PreferencesError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const PreferenceSchema = Schema.Struct({
  profile: Schema.optional(Schema.String),
  project: Schema.optional(Schema.String),
})

export const toPreferencesError = (error: unknown, operation: string): PreferencesError =>
  error instanceof PreferencesError
    ? error
    : new PreferencesError({ message: `${operation}: ${errorText(error)}`, cause: error })

export const readErrorCode = (cause: unknown): string | undefined =>
  typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : undefined

export const withPreferencePublication = <A, E, R>(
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
