import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { join, resolve } from 'node:path'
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
import { native } from './native.ts'
import type { TerminalModule } from './terminal-module.ts'

export type PiApi = typeof Pi & {
  readonly theme?: Pi.Theme
}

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

export const piInstaller =
  'git submodule update --init --recursive && npm --prefix vendor/dev-foundation ci --ignore-scripts && npm --prefix vendor/dev-foundation run hydrate:model-data && npm run build-pi'

const Manifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  types: Schema.optional(Schema.String),
})

export const CANNOT_RESOLVE_PI_RELEASE = 'Cannot resolve the bundled Pi release'

const readPiManifest = (root: string, release: string) =>
  Effect.gen(function* () {
    const manifestText = yield* Effect.try({
      try: () => readFileSync(join(root, 'package.json'), 'utf8'),
      catch: piFailure(`Cannot read the Pi release at ${release}`),
    })
    const packageJson = yield* Schema.decodeEffect(Schema.fromJsonString(Manifest))(
      manifestText
    ).pipe(Effect.mapError(piFailure(`Cannot read the Pi release at ${release}`)))
    if (packageJson.name !== '@earendil-works/pi-coding-agent')
      return yield* new PiError({
        message: `The Pi release at ${release} does not contain @earendil-works/pi-coding-agent.`,
      })
    return packageJson
  })

export const resolvePiPackage = Effect.gen(function* () {
  const requested = yield* Config.option(Config.String('DEV_PI_RELEASE'))
  const release = Option.isSome(requested)
    ? resolve(requested.value)
    : join(INSTALLATION_ROOT, 'vendor', 'dev-foundation')
  const root = join(release, 'node_modules', '@earendil-works', 'pi-coding-agent')
  const { version } = yield* readPiManifest(root, release)
  return {
    install: undefined as string | undefined,
    release,
    root,
    version,
    entry: join(root, 'dist', 'dev-bundle', 'index.js'),
    tuiEntry: join(root, 'dist', 'dev-bundle', 'tui.js'),
  }
}).pipe(
  Effect.mapError(cause =>
    cause instanceof PiError ? cause : piFailure(CANNOT_RESOLVE_PI_RELEASE)(cause)
  )
)

interface DevPiTuiBundle {
  readonly InteractiveMode: PiApi['InteractiveMode']
  readonly AssistantMessageComponent: PiApi['AssistantMessageComponent']
  readonly CustomMessageComponent: PiApi['CustomMessageComponent']
  readonly ToolExecutionComponent: PiApi['ToolExecutionComponent']
  readonly DynamicBorder: PiApi['DynamicBorder']
  readonly theme?: Pi.Theme
  readonly tui: TerminalModule
}

export const loadPi = Effect.gen(function* () {
  const packageInfo = yield* resolvePiPackage
  const [core, tuiBundle] = yield* Effect.tryPromise({
    try: () =>
      Promise.all([
        importPiModule<PiApi>(packageInfo.entry),
        importPiModule<DevPiTuiBundle>(packageInfo.tuiEntry),
      ]),
    catch: piFailure(`Cannot load Pi from ${packageInfo.entry}`),
  })
  const api = { ...core, ...tuiBundle } as PiApi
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
  return { api, tui: tuiBundle.tui, packageInfo }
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
  const addon = native()
  let names: readonly string[]
  let mtimesMs: Float64Array
  try {
    ;({ names, mtimesMs } = addon.listRegularFilesMtime(resolvedDir, '.jsonl'))
  } catch {
    return undefined
  }
  const order = names.map((_, index) => index)
  order.sort((left, right) => (mtimesMs[right] ?? 0) - (mtimesMs[left] ?? 0))
  for (const index of order) {
    const name = names[index]
    if (name === undefined) continue
    const path = join(resolvedDir, name)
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
  const { root, release } = yield* resolvePiPackage
  const packageJson = yield* readPiManifest(root, release)
  if (!packageJson.types || !(yield* fs.exists(join(root, packageJson.types)))) {
    return yield* new PiError({
      message: `Pi declarations are unavailable at ${root}; rebuild with ${piInstaller} before checking dev.`,
    })
  }
  const devDir = join(INSTALLATION_ROOT, '.dev')
  yield* fs.makeDirectory(devDir, { recursive: true, mode: 0o700 })
  const releaseLink = join(devDir, 'pi-release')
  const currentTarget = yield* fs.readLink(releaseLink).pipe(Effect.result)
  if (currentTarget._tag === 'Success') {
    if (currentTarget.success !== release) {
      yield* fs.remove(releaseLink)
      yield* fs.symlink(release, releaseLink)
    }
  } else {
    if (yield* fs.exists(releaseLink)) {
      return yield* new PiError({
        message: `Refusing to replace non-symlink ${releaseLink}; remove it and retry.`,
      })
    }
    yield* fs.symlink(release, releaseLink)
  }
  const staleLink = join(INSTALLATION_ROOT, 'node_modules', '@earendil-works')
  const existing = yield* fs.readLink(staleLink).pipe(Effect.result)
  if (existing._tag === 'Success') yield* fs.remove(staleLink)
})
