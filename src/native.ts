import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { errorText } from './error-text.ts'

export type DirectoryObservationTuple = readonly [string, string, string]

export interface DirectoryObservationError {
  readonly kind: 'unavailable' | 'not-directory' | 'noncanonical' | 'changed'
  readonly index: number
  readonly message?: string
}

export type DirectoryObservationsResult =
  | readonly DirectoryObservationTuple[]
  | DirectoryObservationError

export type SqliteVerificationResult =
  | { readonly ok: true; readonly identity: string }
  | {
      readonly ok: false
      readonly kind:
        | 'missing'
        | 'dir-missing'
        | 'dir-unsafe'
        | 'dir-not-private'
        | 'file-unsafe'
        | 'file-not-private'
        | 'sidecar-unsafe'
      readonly target: string
    }

export interface DevNative {
  readonly observeDirectories: (paths: readonly string[]) => DirectoryObservationsResult
  readonly verifySqliteFiles: (
    path: string,
    uid: number,
    parentDir?: string
  ) => SqliteVerificationResult
  readonly filesystem: (path: string) => readonly [string, boolean, string]
  readonly processInfo: (pid: number) => Float64Array | null
  readonly processTable: () => Float64Array
  readonly ownedProcessFamily: (
    pid: number,
    root: Float64Array | null,
    rootExited: boolean,
    known: Float64Array
  ) => Float64Array | null
  readonly renameExclusive: (from: string, to: string) => boolean
  readonly inspectWorktreeFiles: (
    rootPath: string,
    expectedDevice: string,
    paths: readonly string[],
    checkHardlinks: boolean
  ) => Float64Array
}

export const nativeSourcePath = fileURLToPath(new URL('./native/dev-native.c', import.meta.url))
const artifactDirectory = resolve(fileURLToPath(new URL('../.dev/native/', import.meta.url)))

export const nativeWarningFlags = [
  '-std=c17',
  '-O3',
  '-mcpu=native',
  '-Wall',
  '-Wextra',
  '-Werror',
  '-Wshadow',
  '-Wstrict-prototypes',
  '-Wundef',
  '-Wnull-dereference',
  '-Wconversion',
  '-Wsign-conversion',
  '-Wformat=2',
  '-Wcast-qual',
  '-Wwrite-strings',
  '-Wredundant-decls',
  '-Wdouble-promotion',
  '-Wimplicit-fallthrough',
  '-Wunreachable-code',
  '-Wcomma',
  '-Wconditional-uninitialized',
  '-Wshorten-64-to-32',
] as const

const compilerFlags = [...nativeWarningFlags, '-bundle', '-undefined', 'dynamic_lookup'] as const

const flagsDigest = createHash('sha256').update(compilerFlags.join('\0')).digest('hex').slice(0, 16)

export const nodeIncludeDirectory = (): string =>
  join(dirname(dirname(realpathSync(process.execPath))), 'include', 'node')

const artifactName = (include: string): string => {
  const hash = createHash('sha256').update(readFileSync(nativeSourcePath))
  for (const input of [process.arch, process.versions.node, include, ...compilerFlags])
    hash.update('\0').update(input)
  return `dev-native-${hash.digest('hex').slice(0, 16)}.node`
}

const compilerOutput = (cause: unknown): string => {
  const stderr =
    typeof cause === 'object' && cause !== null && 'stderr' in cause ? cause.stderr : undefined
  const text = typeof stderr === 'string' ? stderr.trim() : ''
  return text === '' ? errorText(cause) : text
}

const compile = (include: string, output: string): void => {
  if (!existsSync(join(include, 'node_api.h')))
    throw new Error(
      `Cannot build the dev native addon: Node headers are missing at ${join(include, 'node_api.h')}. Use a Node.js installation that ships its include directory.`
    )
  try {
    execFileSync('clang', [...compilerFlags, `-I${include}`, '-o', output, nativeSourcePath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    })
  } catch (cause) {
    throw new Error(
      `Cannot build the dev native addon with the system clang; install the Xcode Command Line Tools with xcode-select --install: ${compilerOutput(cause)}`,
      { cause }
    )
  }
}

interface SourceStamp {
  readonly ino: string
  readonly size: string
  readonly mtimeNs: string
}

const isEnoent = (cause: unknown): boolean =>
  typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT'

const readSourceStamp = (): SourceStamp | undefined => {
  try {
    const stat = statSync(nativeSourcePath, { bigint: true })
    return { ino: String(stat.ino), size: String(stat.size), mtimeNs: String(stat.mtimeNs) }
  } catch (cause) {
    if (isEnoent(cause)) return undefined
    throw cause
  }
}

interface AddonToken {
  readonly path: string
  readonly arch: string
  readonly node: string
  readonly flags: string
  readonly ino: string
  readonly size: string
  readonly mtimeNs: string
}

const parseAddonToken = (raw: string): AddonToken | undefined => {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const candidate = parsed as Record<string, unknown>
    if (
      typeof candidate.path !== 'string' ||
      typeof candidate.arch !== 'string' ||
      typeof candidate.node !== 'string' ||
      typeof candidate.flags !== 'string' ||
      typeof candidate.ino !== 'string' ||
      typeof candidate.size !== 'string' ||
      typeof candidate.mtimeNs !== 'string'
    )
      return undefined
    return {
      path: candidate.path,
      arch: candidate.arch,
      node: candidate.node,
      flags: candidate.flags,
      ino: candidate.ino,
      size: candidate.size,
      mtimeNs: candidate.mtimeNs,
    }
  } catch {
    return undefined
  }
}

const validateInheritedToken = (raw: string | undefined): string | undefined => {
  if (raw === undefined || raw.length === 0) return undefined
  const token = parseAddonToken(raw)
  if (token === undefined) return undefined
  if (
    token.arch !== process.arch ||
    token.node !== process.versions.node ||
    token.flags !== flagsDigest
  )
    return undefined
  const normalized = resolve(token.path)
  const name = basename(normalized)
  if (
    dirname(normalized) !== artifactDirectory ||
    !name.startsWith('dev-native-') ||
    !name.endsWith('.node') ||
    !existsSync(normalized)
  )
    return undefined
  const stamp = readSourceStamp()
  if (
    stamp === undefined ||
    token.ino !== stamp.ino ||
    token.size !== stamp.size ||
    token.mtimeNs !== stamp.mtimeNs
  )
    return undefined
  return normalized
}

const serializeAddonToken = (artifact: string): string | undefined => {
  const stamp = readSourceStamp()
  if (stamp === undefined) return undefined
  return JSON.stringify({
    path: artifact,
    arch: process.arch,
    node: process.versions.node,
    flags: flagsDigest,
    ...stamp,
  } satisfies AddonToken)
}

let resolvedAddonPath: string | undefined
let resolvedAddonToken: string | undefined
let addonBuildFailed = false

const adoptInheritedAddon = (): void => {
  const raw = process.env.DEV_NATIVE_ADDON
  if (raw === undefined) return
  delete process.env.DEV_NATIVE_ADDON
  const validated = validateInheritedToken(raw)
  if (validated !== undefined) {
    resolvedAddonPath = validated
    resolvedAddonToken = raw
  }
}

adoptInheritedAddon()

export const ensureNative = (): string => {
  if (resolvedAddonPath !== undefined) return resolvedAddonPath
  const raw = process.env.DEV_NATIVE_ADDON
  if (raw !== undefined) {
    delete process.env.DEV_NATIVE_ADDON
    const validated = validateInheritedToken(raw)
    if (validated !== undefined) {
      resolvedAddonPath = validated
      resolvedAddonToken = raw
      return validated
    }
  }
  const include = nodeIncludeDirectory()
  const name = artifactName(include)
  const artifact = join(artifactDirectory, name)
  if (!existsSync(artifact)) {
    mkdirSync(artifactDirectory, { recursive: true })
    const temporary = join(artifactDirectory, `.${name}.${randomUUID()}.tmp`)
    try {
      compile(include, temporary)
      renameSync(temporary, artifact)
    } finally {
      rmSync(temporary, { force: true })
    }
  }
  resolvedAddonPath = artifact
  resolvedAddonToken = serializeAddonToken(artifact)
  return artifact
}

export const withNativeAddon = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  if (resolvedAddonToken === undefined && !addonBuildFailed) {
    try {
      const artifact = ensureNative()
      resolvedAddonToken ??= serializeAddonToken(artifact)
    } catch {
      addonBuildFailed = true
      return env
    }
  }
  if (resolvedAddonToken === undefined || env.DEV_NATIVE_ADDON === resolvedAddonToken) return env
  return { ...env, DEV_NATIVE_ADDON: resolvedAddonToken }
}

let loaded: { readonly addon: DevNative } | { readonly failure: unknown } | undefined

export const native = (): DevNative => {
  if (loaded === undefined) {
    try {
      loaded = {
        addon: createRequire(import.meta.url)(ensureNative()) as DevNative,
      }
    } catch (failure) {
      loaded = { failure }
    }
  }
  if ('failure' in loaded) throw loaded.failure
  return loaded.addon
}
