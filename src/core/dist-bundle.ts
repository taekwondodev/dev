import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { INSTALLATION_ROOT, RUNTIME_ENTRIES, type RuntimeEntryName } from './installation-root.ts'

export const LAUNCHER_ENTRY = RUNTIME_ENTRIES['launcher-runtime']
const SPLIT_STANDALONE_ENTRIES = [
  ['workspace-worker', 'ww'],
  ['cleanup-runtime', 'cr'],
  ['web-browser-owner', 'bo'],
] as const satisfies readonly (readonly [RuntimeEntryName, string])[]
const FLAT_STANDALONE_ENTRY_NAMES = [
  'web-extract-worker',
  'web-profile-worker',
] as const satisfies readonly RuntimeEntryName[]
const STANDALONE_ENTRY_NAMES = [
  ...SPLIT_STANDALONE_ENTRIES.map(([name]) => name),
  ...FLAT_STANDALONE_ENTRY_NAMES,
] as const satisfies readonly RuntimeEntryName[]
export const STANDALONE_ENTRIES = STANDALONE_ENTRY_NAMES.map(name => RUNTIME_ENTRIES[name])
const ALL_ENTRY_FILES = new Set<string>([
  'launcher-runtime.mjs',
  ...STANDALONE_ENTRY_NAMES.map(name => `${name}.mjs`),
])

export interface BuildDistOptions {
  readonly exclusiveInstallationLockHeld?: boolean
}

export const distDirectory = (root: string = INSTALLATION_ROOT): string =>
  join(root, '.dev', 'dist')

export const distEntryPath = (name: RuntimeEntryName, root: string = INSTALLATION_ROOT): string =>
  join(distDirectory(root), `${name}.mjs`)

const errorCode = (cause: unknown): string | undefined =>
  typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : undefined

const PUBLISH_LOCK_FILE = '.publish.lock'
const PUBLISH_LOCK_WAIT_MS = 10_000
const noop = (): void => {}

type LockFilePresence = 'missing' | 'present' | 'unsafe'

const inspectLockFile = (lockPath: string): LockFilePresence => {
  try {
    const info = lstatSync(lockPath)
    return info.isFile() && !info.isSymbolicLink() ? 'present' : 'unsafe'
  } catch (cause) {
    return errorCode(cause) === 'ENOENT' ? 'missing' : 'unsafe'
  }
}

interface PublishLock {
  readonly canPrune: boolean
  readonly release: () => void
}

const acquirePublishLock = async (
  devRoot: string,
  distRoot: string,
  exclusiveInstallationLockHeld: boolean
): Promise<PublishLock> => {
  let addon: ReturnType<(typeof import('./native.ts'))['native']>
  try {
    const { native } = await import('./native.ts')
    addon = native()
  } catch {
    return { canPrune: false, release: noop }
  }
  const publishLockPath = join(distRoot, PUBLISH_LOCK_FILE)
  let publishAcquired: ReturnType<typeof addon.flockAcquire>
  try {
    publishAcquired = addon.flockAcquire(publishLockPath, false, PUBLISH_LOCK_WAIT_MS, true)
  } catch {
    return { canPrune: false, release: noop }
  }
  if (!publishAcquired.ok) {
    if (publishAcquired.kind === 'busy')
      throw new Error(`Timed out waiting for dist publish lock: ${publishLockPath}`)
    return { canPrune: false, release: noop }
  }
  let publishFd: number | undefined = publishAcquired.fd
  const releasePublish = (): void => {
    if (publishFd === undefined) return
    const fd = publishFd
    publishFd = undefined
    addon.flockRelease(fd)
  }
  if (exclusiveInstallationLockHeld) return { canPrune: true, release: releasePublish }
  const installationLockPath = join(devRoot, 'coordination', 'installation.lock')
  const presence = inspectLockFile(installationLockPath)
  if (presence === 'missing') return { canPrune: true, release: releasePublish }
  if (presence === 'unsafe') return { canPrune: false, release: releasePublish }
  let exclusive: ReturnType<typeof addon.flockAcquire>
  try {
    exclusive = addon.flockAcquire(installationLockPath, false, 0, false)
  } catch {
    return { canPrune: false, release: releasePublish }
  }
  if (exclusive.ok) {
    return {
      canPrune: true,
      release: () => {
        try {
          addon.flockRelease(exclusive.fd)
        } finally {
          releasePublish()
        }
      },
    }
  }
  if (exclusive.kind === 'missing') return { canPrune: true, release: releasePublish }
  return { canPrune: false, release: releasePublish }
}

const publishQueues = new Map<string, Promise<void>>()

const serializePublish = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
  const previous = publishQueues.get(key) ?? Promise.resolve()
  let releaseTurn: () => void = noop
  const current = new Promise<void>(resolveTurn => {
    releaseTurn = resolveTurn
  })
  const queued = previous.then(() => current)
  publishQueues.set(key, queued)
  await previous
  try {
    return await work()
  } finally {
    releaseTurn()
    if (publishQueues.get(key) === queued) publishQueues.delete(key)
  }
}

export const buildDistBundle = async (
  root: string = INSTALLATION_ROOT,
  options: BuildDistOptions = {}
): Promise<string> => {
  const devRoot = join(root, '.dev')
  const distRoot = distDirectory(root)
  mkdirSync(devRoot, { recursive: true, mode: 0o700 })

  const staging = join(devRoot, `.dist-build-${randomUUID()}`)
  try {
    const esbuild = await import('esbuild')
    const sharedOptions = {
      outdir: staging,
      bundle: true,
      format: 'esm' as const,
      platform: 'node' as const,
      target: 'node26',
      minifyWhitespace: true,
      minifySyntax: true,
      outExtension: { '.js': '.mjs' },
      external: ['esbuild', '@earendil-works/*', 'linkedom', '@mozilla/readability'],
      logLevel: 'silent' as const,
    }
    const flatEntryPoints: Record<string, string> = {}
    for (const name of FLAT_STANDALONE_ENTRY_NAMES)
      flatEntryPoints[name] = join(root, 'src', RUNTIME_ENTRIES[name])
    await Promise.all([
      esbuild.build({
        ...sharedOptions,
        entryPoints: { 'launcher-runtime': join(root, 'src', LAUNCHER_ENTRY) },
        splitting: true,
        chunkNames: 'lr-[name]-[hash]',
      }),
      ...SPLIT_STANDALONE_ENTRIES.map(([name, prefix]) =>
        esbuild.build({
          ...sharedOptions,
          entryPoints: { [name]: join(root, 'src', RUNTIME_ENTRIES[name]) },
          splitting: true,
          chunkNames: `${prefix}-[name]-[hash]`,
        })
      ),
      esbuild.build({
        ...sharedOptions,
        entryPoints: flatEntryPoints,
        splitting: false,
      }),
    ])
    await serializePublish(resolve(distRoot), async () => {
      mkdirSync(distRoot, { recursive: true })
      const lock = await acquirePublishLock(
        devRoot,
        distRoot,
        options.exclusiveInstallationLockHeld === true
      )
      try {
        const builtFiles = readdirSync(staging)
        const chunks: string[] = []
        const entries: string[] = []
        for (const file of builtFiles) {
          if (ALL_ENTRY_FILES.has(file)) entries.push(file)
          else chunks.push(file)
        }
        for (const file of chunks) renameSync(join(staging, file), join(distRoot, file))
        for (const file of entries) renameSync(join(staging, file), join(distRoot, file))
        if (lock.canPrune) {
          const keep = new Set([...builtFiles, PUBLISH_LOCK_FILE])
          for (const existing of readdirSync(distRoot)) {
            if (!keep.has(existing))
              rmSync(join(distRoot, existing), { recursive: true, force: true })
          }
        }
      } finally {
        lock.release()
      }
    })
  } finally {
    try {
      rmSync(staging, { recursive: true, force: true })
    } catch {}
  }
  return distEntryPath('launcher-runtime', root)
}
