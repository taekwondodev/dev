import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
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

export const nativeSourceFileNames = [
  'common.c',
  'sqlite-fs.c',
  'process.c',
  'worktree.c',
  'flock.c',
  'vnode.c',
  'git-links.c',
  'cow-bulk.c',
  'work-layout.c',
  'write-dest.c',
  'sessions.c',
  'git-index.c',
  'dev-native.c',
] as const

export const nativeHeaderFileNames = ['common.h'] as const

export const nativeSourceDir = join(INSTALLATION_ROOT, 'src', 'native')
export const nativeSourceFiles = nativeSourceFileNames.map(name => join(nativeSourceDir, name))
export const nativeAddonPath = join(INSTALLATION_ROOT, '.dev', 'native', 'dev-native.node')

export const nativeCompileFlags = [
  '-std=c17',
  '-O3',
  '-mcpu=native',
  '-fvisibility=hidden',
] as const
export const nativeBuildFlags = [...nativeCompileFlags, '-flto=thin'] as const

export const nativeLintFlags = [
  ...nativeCompileFlags,
  '-Weverything',
  '-Werror',
  '-Wno-padded',
  '-Wno-declaration-after-statement',
  '-Wno-implicit-void-ptr-cast',
  '-Wno-jump-misses-init',
  '-Wno-c++-keyword',
  '-Wno-poison-system-directories',
] as const

export const nodeIncludeDirectory = (): string =>
  join(dirname(dirname(realpathSync.native(process.execPath))), 'include', 'node')

let loaded: { readonly addon: DevNative } | { readonly failure: unknown } | undefined

export const native = (): DevNative => {
  if (loaded === undefined) {
    try {
      loaded = {
        addon: createRequire(import.meta.url)(nativeAddonPath) as DevNative,
      }
    } catch (cause) {
      loaded = {
        failure: new Error(
          `Cannot load the dev native addon at ${nativeAddonPath}. Run npm run build-addon to build it: ${errorText(cause)}`,
          { cause }
        ),
      }
    }
  }
  if ('failure' in loaded) throw loaded.failure
  return loaded.addon
}
