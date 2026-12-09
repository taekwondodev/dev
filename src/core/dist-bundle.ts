import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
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

const BUNDLE_FORMAT_TAG = 'dev-dist-esm-node26'
const DIST_HASH_NAME = /^[0-9a-f]{16}$/
const BUILD_STAGING_GRACE_MS = 60_000

const hashFileStamp = (hash: ReturnType<typeof createHash>, label: string, path: string): void => {
  const info = statSync(path, { bigint: true })
  hash
    .update('\0')
    .update(label)
    .update('\0')
    .update(String(info.size))
    .update(':')
    .update(String(info.mtimeNs))
}

const collectTypeScriptFiles = (dir: string, prefix: string, out: string[]): void => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) collectTypeScriptFiles(join(dir, entry.name), rel, out)
    else if (entry.name.endsWith('.ts')) out.push(rel)
  }
}

export const distSourceDigest = (root: string = INSTALLATION_ROOT): string => {
  const hash = createHash('sha256')
  hash
    .update(BUNDLE_FORMAT_TAG)
    .update('\0')
    .update(process.versions.node)
    .update('\0')
    .update(process.arch)
  hashFileStamp(hash, 'package.json', join(root, 'package.json'))
  const lockPath = join(root, 'package-lock.json')
  try {
    hashFileStamp(hash, 'package-lock.json', lockPath)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
  }
  const srcDir = join(root, 'src')
  const files: string[] = []
  collectTypeScriptFiles(srcDir, '', files)
  files.sort()
  for (const file of files) hashFileStamp(hash, file, join(srcDir, file))
  return hash.digest('hex').slice(0, 16)
}

const isRegularNonSymlink = (path: string): boolean => {
  try {
    const info = lstatSync(path)
    return !info.isSymbolicLink() && info.isFile()
  } catch {
    return false
  }
}

export const ensureDistBundle = async (root: string = INSTALLATION_ROOT): Promise<string> => {
  const digest = distSourceDigest(root)
  const distRoot = join(root, '.dev', 'dist')
  const targetDir = join(distRoot, digest)
  const launcherEntry = join(targetDir, 'launcher-runtime.mjs')
  if (isRegularNonSymlink(launcherEntry)) return launcherEntry

  mkdirSync(distRoot, { recursive: true, mode: 0o700 })
  const staging = join(distRoot, `.build-${randomUUID()}`)
  let renamed = false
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
    try {
      renameSync(staging, targetDir)
      renamed = true
    } catch (cause) {
      if (!isRegularNonSymlink(launcherEntry)) throw cause
    }
  } finally {
    if (!renamed) rmSync(staging, { recursive: true, force: true })
  }
  return launcherEntry
}

export const pruneDistBundles = (keepDigest: string, root: string = INSTALLATION_ROOT): void => {
  const distRoot = join(root, '.dev', 'dist')
  let entries: string[]
  try {
    entries = readdirSync(distRoot)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return
    throw cause
  }
  const cutoff = Date.now() - BUILD_STAGING_GRACE_MS
  for (const entry of entries) {
    if (entry === keepDigest) continue
    const target = join(distRoot, entry)
    if (DIST_HASH_NAME.test(entry)) {
      rmSync(target, { recursive: true, force: true })
      continue
    }
    if (entry.startsWith('.build-')) {
      try {
        if (lstatSync(target).mtimeMs < cutoff) rmSync(target, { recursive: true, force: true })
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause
      }
    }
  }
}
