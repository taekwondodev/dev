import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { pathToFileURL } from 'node:url'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type * as Pi from '@earendil-works/pi-coding-agent'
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

const whichPiPath = (): string => {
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
  throw new PiError({ message: `No pi on PATH. Install Pi with: ${piInstaller}` })
}

const activeRelease = Effect.gen(function* () {
  const launcher = yield* Effect.try({
    try: () => realpathSync.native(whichPiPath()),
    catch: cause =>
      cause instanceof PiError ? cause : piFailure(CANNOT_RESOLVE_PI_RELEASE)(cause),
  })
  const install = join(dirname(dirname(launcher)), 'install')
  const notManaged = new PiError({
    message: `The pi on PATH (${launcher}) is not a managed installation from the pi.dev installer. Install Pi with: ${piInstaller}`,
  })
  if (basename(dirname(launcher)) !== 'bin') return yield* notManaged
  const markerText = yield* Effect.try({
    try: () => readFileSync(join(install, 'managed-install.json'), 'utf8'),
    catch: () => notManaged,
  })
  yield* Schema.decodeEffect(ManagedInstallMarker)(markerText).pipe(
    Effect.mapError(() => notManaged)
  )
  const versionText = yield* Effect.try({
    try: () => readFileSync(join(install, 'current-version'), 'utf8').trim(),
    catch: piFailure(`Cannot read the active Pi release in ${install}`),
  })
  const version = yield* Schema.decodeEffect(ReleaseVersion)(versionText).pipe(
    Effect.mapError(piFailure(`Cannot read the active Pi release in ${install}`))
  )
  return { install, release: join(install, 'releases', version), version }
})

export const CANNOT_RESOLVE_PI_RELEASE = 'Cannot resolve the installed Pi release'

export const resolvePiPackage = Effect.gen(function* () {
  const requested = yield* Config.option(Config.String('DEV_PI_RELEASE'))
  const selected = Option.isSome(requested)
    ? { install: undefined, release: resolve(requested.value), version: undefined }
    : yield* activeRelease
  const root = join(selected.release, 'node_modules', '@earendil-works', 'pi-coding-agent')
  const manifestText = yield* Effect.try({
    try: () => readFileSync(join(root, 'package.json'), 'utf8'),
    catch: piFailure(`Cannot read the Pi release at ${selected.release}`),
  })
  const packageJson = yield* Schema.decodeEffect(Schema.fromJsonString(Manifest))(
    manifestText
  ).pipe(Effect.mapError(piFailure(`Cannot read the Pi release at ${selected.release}`)))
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

const SESSION_HEADER_READ_BUFFER_SIZE = 4096
const MAX_SESSION_HEADER_SCAN_BYTES = 1024 * 1024

interface SessionHeaderCandidate {
  readonly type: 'session'
  readonly id: string
  readonly cwd?: unknown
}

const parseSessionHeaderLine = (line: string): SessionHeaderCandidate | null | undefined => {
  if (line.trim().length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!parsed) return undefined
  if (typeof parsed !== 'object') return null
  const record = parsed as Record<string, unknown>
  if (record.type !== 'session' || typeof record.id !== 'string') return null
  return { type: 'session', id: record.id, cwd: record.cwd }
}

const readSessionHeaderForDiscovery = (filePath: string): SessionHeaderCandidate | null => {
  let fd: number | undefined
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    if (!fstatSync(fd).isFile()) return null
    const decoder = new StringDecoder('utf8')
    const buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BUFFER_SIZE)
    const chunks: string[] = []
    let scannedBytes = 0
    while (scannedBytes < MAX_SESSION_HEADER_SCAN_BYTES) {
      const readLength = Math.min(buffer.length, MAX_SESSION_HEADER_SCAN_BYTES - scannedBytes)
      const bytesRead = readSync(fd, buffer, 0, readLength, null)
      if (bytesRead === 0) {
        chunks.push(decoder.end())
        return parseSessionHeaderLine(chunks.join('')) ?? null
      }
      scannedBytes += bytesRead
      const text = decoder.write(buffer.subarray(0, bytesRead))
      let lineStart = 0
      let newlineIndex = text.indexOf('\n', lineStart)
      while (newlineIndex !== -1) {
        chunks.push(text.slice(lineStart, newlineIndex))
        const header = parseSessionHeaderLine(chunks.join(''))
        if (header !== undefined) return header
        chunks.length = 0
        lineStart = newlineIndex + 1
        newlineIndex = text.indexOf('\n', lineStart)
      }
      chunks.push(text.slice(lineStart))
    }
    const probe = Buffer.allocUnsafe(1)
    if (readSync(fd, probe, 0, probe.length, null) === 0) {
      chunks.push(decoder.end())
      return parseSessionHeaderLine(chunks.join('')) ?? null
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

const findMostRecentSessionPath = (sessionsPath: string, cwd: string): string | undefined => {
  const resolvedDir = resolve(sessionsPath)
  const resolvedCwd = cwd.length > 0 ? resolve(cwd) : undefined
  let entries: string[]
  try {
    entries = readdirSync(resolvedDir)
  } catch {
    return undefined
  }
  const files: { readonly path: string; readonly mtime: number }[] = []
  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue
    const path = join(resolvedDir, name)
    try {
      const info = lstatSync(path)
      if (!info.isFile()) continue
      files.push({ path, mtime: info.mtimeMs })
    } catch {
      continue
    }
  }
  files.sort((left, right) => right.mtime - left.mtime)
  for (const { path } of files) {
    const header = readSessionHeaderForDiscovery(path)
    if (header === null) continue
    if (resolvedCwd === undefined) return path
    if (
      typeof header.cwd === 'string' &&
      header.cwd.length > 0 &&
      resolve(header.cwd) === resolvedCwd
    )
      return path
  }
  return undefined
}

export const findRecentSession = Effect.fnUntraced(function* (cwd: string, sessionsPath: string) {
  return yield* Effect.try({
    try: () => findMostRecentSessionPath(sessionsPath, cwd),
    catch: piFailure('Cannot find recent Pi session'),
  })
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
