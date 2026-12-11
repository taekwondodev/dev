import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync } from 'node:fs'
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

export const distDirectory = (root: string = INSTALLATION_ROOT): string =>
  join(root, '.dev', 'dist')

export const distEntryPath = (name: RuntimeEntryName, root: string = INSTALLATION_ROOT): string =>
  join(distDirectory(root), `${name}.mjs`)

const errorCode = (cause: unknown): string | undefined =>
  typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : undefined

const isDirectoryOccupied = (cause: unknown): boolean => {
  const code = errorCode(cause)
  return code === 'ENOTEMPTY' || code === 'EEXIST'
}

const SWAP_ATTEMPTS = 8

export const buildDistBundle = async (root: string = INSTALLATION_ROOT): Promise<string> => {
  const devRoot = join(root, '.dev')
  const distRoot = distDirectory(root)
  mkdirSync(devRoot, { recursive: true, mode: 0o700 })

  const staging = join(devRoot, `.dist-build-${randomUUID()}`)
  let promoted = false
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
    for (let attempt = 0; attempt < SWAP_ATTEMPTS; attempt += 1) {
      const backup = join(devRoot, `.dist-old-${randomUUID()}`)
      let movedExisting = false
      try {
        renameSync(distRoot, backup)
        movedExisting = true
      } catch (cause) {
        if (errorCode(cause) !== 'ENOENT') throw cause
      }
      try {
        renameSync(staging, distRoot)
        promoted = true
        if (movedExisting) {
          try {
            rmSync(backup, { recursive: true, force: true })
          } catch {}
        }
        break
      } catch (cause) {
        if (movedExisting) {
          let restored = false
          try {
            renameSync(backup, distRoot)
            restored = true
          } catch {}
          if (!restored) {
            try {
              rmSync(backup, { recursive: true, force: true })
            } catch {}
          }
        }
        if (isDirectoryOccupied(cause) && attempt + 1 < SWAP_ATTEMPTS) continue
        throw cause
      }
    }
  } finally {
    if (!promoted) {
      try {
        rmSync(staging, { recursive: true, force: true })
      } catch {}
    }
  }
  return distEntryPath('launcher-runtime', root)
}
