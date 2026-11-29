import { accessSync, constants, statSync } from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type * as Pi from '@earendil-works/pi-coding-agent'
import type * as PiSessions from '../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js'
import type * as PiPaths from '../node_modules/@earendil-works/pi-coding-agent/dist/utils/paths.js'
import { INSTALLATION_ROOT } from './installation-root.ts'
import { errorText } from './error-text.ts'

export type PiApi = typeof Pi

export const importPiModule = <Module>(path: string): Promise<Module> =>
  import(pathToFileURL(path).href) as Promise<Module>

export class PiError extends Schema.TaggedError<PiError, { readonly brand: unique symbol }>()(
  'PiError',
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }
) {}

const piFailure = (what: string) => (cause: unknown) =>
  new PiError({ message: `${what}: ${errorText(cause)}`, cause })

export const piInstaller = 'curl -fsSL https://pi.dev/install.sh | sh'

const Manifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  types: Schema.optional(Schema.String),
})

const ManagedInstallMarker = Schema.fromJsonString(
  Schema.Struct({
    kind: Schema.Literal('pi-managed-install'),
    schemaVersion: Schema.Literal(1),
    layout: Schema.Literal('releases-v1'),
  })
)

const ReleaseVersion = Schema.String.check(
  Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
)

const whichPi = Effect.try({
  try: () => {
    for (const directory of (process.env.PATH ?? '').split(delimiter)) {
      if (directory === '') continue
      const candidate = join(directory, 'pi')
      try {
        accessSync(candidate, constants.X_OK)
        if (statSync(candidate).isFile()) return candidate
      } catch {
        continue
      }
    }
    throw new Error('pi not found on PATH')
  },
  catch: cause => new PiError({ message: `No pi on PATH. Install Pi with: ${piInstaller}`, cause }),
})

const activeRelease = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const launcher = yield* fs.realPath(yield* whichPi)
  const install = join(dirname(dirname(launcher)), 'install')
  const notManaged = new PiError({
    message: `The pi on PATH (${launcher}) is not a managed installation from the pi.dev installer. Install Pi with: ${piInstaller}`,
  })
  if (basename(dirname(launcher)) !== 'bin') return yield* notManaged
  yield* fs.readFileString(join(install, 'managed-install.json')).pipe(
    Effect.flatMap(Schema.decodeEffect(ManagedInstallMarker)),
    Effect.mapError(() => notManaged)
  )
  const version = yield* fs.readFileString(join(install, 'current-version')).pipe(
    Effect.flatMap(text => Schema.decodeEffect(ReleaseVersion)(text.trim())),
    Effect.mapError(piFailure(`Cannot read the active Pi release in ${install}`))
  )
  return { install, release: join(install, 'releases', version), version }
})

export const CANNOT_RESOLVE_PI_RELEASE = 'Cannot resolve the installed Pi release'

export const resolvePiPackage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const requested = yield* Config.option(Config.String('DEV_PI_RELEASE'))
  const selected = Option.isSome(requested)
    ? { install: undefined, release: resolve(requested.value), version: undefined }
    : yield* activeRelease
  const root = join(selected.release, 'node_modules', '@earendil-works', 'pi-coding-agent')
  const packageJson = yield* fs
    .readFileString(join(root, 'package.json'))
    .pipe(
      Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Manifest))),
      Effect.mapError(piFailure(`Cannot read the Pi release at ${selected.release}`))
    )
  if (packageJson.name !== '@earendil-works/pi-coding-agent')
    return yield* new PiError({
      message: `The Pi release at ${selected.release} does not contain @earendil-works/pi-coding-agent.`,
    })
  if (selected.version !== undefined && packageJson.version !== selected.version)
    return yield* new PiError({
      message: `The active Pi release ${selected.version} contains Pi ${packageJson.version}. Repair it with: ${piInstaller}`,
    })
  return {
    install: selected.install,
    release: selected.release,
    root,
    version: packageJson.version,
    packageJson,
    entry: join(root, 'dist', 'bundle', 'index.js'),
  }
}).pipe(
  Effect.mapError(cause =>
    cause instanceof PiError ? cause : piFailure(CANNOT_RESOLVE_PI_RELEASE)(cause)
  )
)

export const loadPi = Effect.gen(function* () {
  const packageInfo = yield* resolvePiPackage
  const api = yield* Effect.tryPromise({
    try: () => importPiModule<PiApi>(packageInfo.entry),
    catch: piFailure(`Cannot load Pi from ${packageInfo.entry}`),
  })
  for (const name of [
    'createAgentSessionServices',
    'createAgentSessionFromServices',
    'createAgentSessionRuntime',
    'SessionManager',
    'InteractiveMode',
  ] as const) {
    if (typeof api[name] !== 'function')
      return yield* new PiError({ message: `Installed Pi does not provide ${name}` })
  }
  return { api, packageInfo }
})

export const findRecentSession = Effect.fnUntraced(function* (
  packageRoot: string,
  cwd: string,
  sessionsPath: string
) {
  const sessions = yield* Effect.tryPromise({
    try: () => importPiModule<typeof PiSessions>(join(packageRoot, 'dist/core/session-manager.js')),
    catch: piFailure('Cannot load Pi recent-session discovery'),
  })
  if (typeof sessions.findMostRecentSession !== 'function')
    return yield* new PiError({
      message: 'Installed Pi does not provide read-only recent-session discovery',
    })
  return yield* Effect.try({
    try: () => sessions.findMostRecentSession(sessionsPath, cwd) ?? undefined,
    catch: piFailure('Cannot find recent Pi session'),
  })
})

export const loadPiPathResolver = Effect.fnUntraced(function* (packageRoot: string) {
  const paths = yield* Effect.tryPromise({
    try: () => importPiModule<typeof PiPaths>(join(packageRoot, 'dist/utils/paths.js')),
    catch: piFailure('Cannot load Pi path resolution'),
  })
  if (typeof paths.resolvePath !== 'function')
    return yield* new PiError({ message: 'Installed Pi does not provide its path resolution' })
  return (input: string): string => paths.resolvePath(input)
})

export const linkPiDeclarations = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const { root, packageJson } = yield* resolvePiPackage
  if (!packageJson.types || !(yield* fs.exists(join(root, packageJson.types)))) {
    return yield* new PiError({
      message: `Installed Pi declarations are unavailable at ${root}; repair Pi with ${piInstaller} before checking dev.`,
    })
  }
  const scope = dirname(root)
  const link = join(INSTALLATION_ROOT, 'node_modules', '@earendil-works')
  const existing = yield* fs.readLink(link).pipe(Effect.result)
  if (existing._tag === 'Success') {
    if (existing.success === scope) return
    yield* fs.remove(link)
  } else if (existing.failure.reason._tag !== 'NotFound') {
    return yield* new PiError({
      message: `Refusing to replace a non-generated Pi declaration path: ${link}`,
      cause: existing.failure,
    })
  }
  yield* fs.symlink(scope, link)
})
