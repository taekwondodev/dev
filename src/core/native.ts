import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { errorText } from './error-text.ts'
import { INSTALLATION_ROOT } from './installation-root.ts'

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

export type FlockAcquireResult =
  | {
      readonly ok: true
      readonly fd: number
      readonly dev: string
      readonly ino: string
      readonly uid: number
      readonly mode: number
      readonly nlink: number
    }
  | { readonly ok: false; readonly kind: 'busy' | 'missing' | 'unsafe' }

export type FlockProbeResult = 'held' | 'free' | 'missing' | 'unsafe' | 'mismatch'

export type WorkStoreLayoutResult =
  | { readonly ok: true; readonly databaseExists: boolean }
  | {
      readonly ok: false
      readonly kind: 'unsafe-path' | 'unsupported-format' | 'error'
      readonly err?: number
    }

export type WriteDestinationInspection =
  | {
      readonly kind: 'ok'
      readonly path: string
      readonly checkout: string
      readonly workspace: boolean
      readonly foreignCheckout?: string
      readonly gitDirCandidates?: readonly string[]
    }
  | { readonly kind: 'artifact'; readonly path: string }
  | { readonly kind: 'os-error'; readonly call: string; readonly err: number }
  | {
      readonly kind:
        | 'cannot-verify'
        | 'git-admin'
        | 'private-storage'
        | 'parent-not-dir'
        | 'not-regular-file'
        | 'other-worktree'
        | 'mount-boundary'
      readonly target?: string
    }

export type SessionScanTuple = readonly [string, string, string, string, string]
export type VerifiedUnlinkTuple = readonly [string, string, string, string]

export interface RegularFilesMtime {
  readonly names: readonly string[]
  readonly mtimesMs: Float64Array
}

export interface ObservedFamilyProcess {
  readonly pid: number
  readonly parent: number
  readonly group: number
  readonly birth: string
  readonly name: string
  readonly cpuNs: number
  readonly readBytes: number
  readonly writeBytes: number
  readonly networkSockets: number
}

export interface ObservedOutputFile {
  readonly path: string
  readonly dev: string
  readonly ino: string
  readonly size: number
  readonly mtimeNs: string
}

export interface ProcessFamilyInspection {
  readonly processes: readonly ObservedFamilyProcess[]
  readonly outputFiles: readonly ObservedOutputFile[]
}

export interface DevNative {
  readonly verifySqliteFiles: (
    path: string,
    uid: number,
    parentDir?: string
  ) => SqliteVerificationResult
  readonly verifySqliteSidecars: (
    path: string,
    uid: number
  ) => Extract<SqliteVerificationResult, { readonly ok: false }> | null
  readonly filesystem: (path: string) => readonly [string, boolean, string]
  readonly processInfo: (pid: number) => Float64Array | null
  readonly processTable: () => Float64Array
  readonly ownedProcessFamily: (
    pid: number,
    root: Float64Array | null,
    rootExited: boolean,
    known: Float64Array
  ) => Float64Array | null
  readonly inspectProcessFamily: (
    pid: number,
    root: Float64Array | null,
    rootExited: boolean,
    known: Float64Array
  ) => ProcessFamilyInspection | null
  readonly renameExclusive: (from: string, to: string) => boolean
  readonly inspectWorktreeFiles: (
    rootPath: string,
    expectedDevice: string,
    paths: readonly string[],
    checkHardlinks: boolean,
    checkParentSymlinks: boolean
  ) => Float64Array
  readonly flockAcquire: (
    path: string,
    shared: boolean,
    waitMs: number,
    create: boolean
  ) => FlockAcquireResult
  readonly flockRelease: (fd: number) => void
  readonly flockProbe: (path: string, shared: boolean, expectedMarker?: string) => FlockProbeResult
  readonly vnodeWatcherCreate: () => number
  readonly vnodeWatcherWatch: (
    watcherId: number,
    key: number,
    path: string,
    isDir: boolean,
    watchWrite?: boolean
  ) => boolean
  readonly vnodeWatcherUnwatch: (watcherId: number, key: number) => void
  readonly vnodeWatcherPoll: (watcherId: number) => Int32Array | null
  readonly vnodeWatcherClose: (watcherId: number) => void
  readonly verifyGitWorkspaceLinks: (
    checkout: string,
    common: string,
    admin: string
  ) => string | null
  readonly syncFileCoW: (source: string, destination: string, allowReuse: boolean) => void
  readonly syncDirectoryCoW: (
    source: string,
    destination: string,
    allowReuse: boolean,
    skipNames: readonly string[]
  ) => void
  readonly removePathRecursive: (path: string) => void
  readonly inspectWorkStoreLayout: (
    home: string,
    work: string,
    root: string,
    databasePath: string
  ) => WorkStoreLayoutResult
  readonly inspectWriteDestination: (
    absolute: string,
    checkout: string,
    authorityRoot: string,
    taskId?: string | null
  ) => WriteDestinationInspection
  readonly scanSessionDirectory: (
    directory: string,
    uid: number,
    retained: number
  ) => readonly SessionScanTuple[]
  readonly unlinkVerifiedFile: (
    directory: string,
    name: string,
    dev: string,
    ino: string,
    mtimeNs: string
  ) => boolean
  readonly unlinkVerifiedFiles: (
    directory: string,
    entries: readonly VerifiedUnlinkTuple[]
  ) => number
  readonly listRegularFilesMtime: (directory: string, suffix: string) => RegularFilesMtime
  readonly readGitIndexPaths: (indexPath: string, hashBytes: number) => readonly string[] | null
}

export const nativeSourcePath = join(INSTALLATION_ROOT, 'src', 'native', 'dev-native.c')
const artifactDirectory = join(INSTALLATION_ROOT, '.dev', 'native')

export const nativeBuildFlags = ['-std=c17', '-O3', '-mcpu=native'] as const

export const nativeLintFlags = [
  ...nativeBuildFlags,
  '-Weverything',
  '-Werror',
  '-Wno-padded',
  '-Wno-declaration-after-statement',
  '-Wno-implicit-void-ptr-cast',
  '-Wno-jump-misses-init',
  '-Wno-c++-keyword',
  '-Wno-poison-system-directories',
] as const

const compilerFlags = [...nativeBuildFlags, '-bundle', '-undefined', 'dynamic_lookup'] as const

const flagsDigest = createHash('sha256').update(compilerFlags.join('\0')).digest('hex').slice(0, 16)

export const nodeIncludeDirectory = (): string =>
  join(dirname(dirname(realpathSync.native(process.execPath))), 'include', 'node')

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
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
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

const ADDON_ARTIFACT_NAME = /^dev-native-[0-9a-f]{16}\.node$/

const isTrustedRegularBinary = (path: string): boolean => {
  try {
    const info = lstatSync(path)
    if (info.isSymbolicLink() || !info.isFile()) return false
    const uid = process.geteuid?.()
    if (uid !== undefined && info.uid !== uid) return false
    return (info.mode & 0o022) === 0
  } catch {
    return false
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
  if (dirname(normalized) !== artifactDirectory || !ADDON_ARTIFACT_NAME.test(name)) return undefined
  if (!isTrustedRegularBinary(normalized)) return undefined
  let stamp: SourceStamp | undefined
  try {
    stamp = readSourceStamp()
  } catch {
    return undefined
  }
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
  if (!isTrustedRegularBinary(artifact)) {
    mkdirSync(artifactDirectory, { recursive: true, mode: 0o700 })
    const temporary = join(artifactDirectory, `.${name}.${randomUUID()}.tmp`)
    let renamed = false
    try {
      compile(include, temporary)
      chmodSync(temporary, 0o700)
      renameSync(temporary, artifact)
      renamed = true
    } finally {
      if (!renamed) {
        try {
          rmSync(temporary, { force: true })
        } catch {}
      }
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
