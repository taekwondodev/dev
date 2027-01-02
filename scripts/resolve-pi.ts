import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isEntrypoint } from './entrypoint.ts'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const PI_REPAIR_HINT =
  'Run: git submodule update --init --recursive && npm --prefix vendor/dev-foundation ci --ignore-scripts && npm --prefix vendor/dev-foundation run hydrate:model-data && npm run build-pi'

const resolveActiveReleaseSync = (): string => {
  const requested = process.env.DEV_PI_RELEASE
  if (requested !== undefined && requested.length > 0) return resolve(requested)
  return join(REPO_ROOT, 'vendor', 'dev-foundation')
}

const syncReleaseSymlink = (release: string): void => {
  const devDir = join(REPO_ROOT, '.dev')
  mkdirSync(devDir, { recursive: true, mode: 0o700 })
  const releaseLink = join(devDir, 'pi-release')
  try {
    const info = lstatSync(releaseLink)
    if (!info.isSymbolicLink()) {
      throw new Error(`Refusing to replace non-symlink ${releaseLink}; remove it and retry.`)
    }
    if (readlinkSync(releaseLink) === release) return
    rmSync(releaseLink, { force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  symlinkSync(release, releaseLink)
}

export const linkPiDeclarationsSync = (): void => {
  const release = resolveActiveReleaseSync()
  const root = join(release, 'node_modules', '@earendil-works', 'pi-coding-agent')
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  } catch (cause) {
    throw new Error(
      `Cannot read the Pi release at ${release}: ${cause instanceof Error ? cause.message : String(cause)}. ${PI_REPAIR_HINT}`,
      { cause }
    )
  }
  const pkg =
    typeof manifest === 'object' && manifest !== null
      ? (manifest as {
          readonly name?: unknown
          readonly version?: unknown
          readonly types?: unknown
        })
      : {}
  if (
    typeof pkg.name !== 'string' ||
    typeof pkg.version !== 'string' ||
    (pkg.types !== undefined && typeof pkg.types !== 'string')
  )
    throw new Error(`Cannot read the Pi release at ${release}: invalid package.json`)
  if (pkg.name !== '@earendil-works/pi-coding-agent')
    throw new Error(
      `The Pi release at ${release} does not contain @earendil-works/pi-coding-agent.`
    )
  if (pkg.types === undefined || pkg.types.length === 0 || !existsSync(join(root, pkg.types)))
    throw new Error(`Pi declarations are unavailable at ${root}. ${PI_REPAIR_HINT}`)
  syncReleaseSymlink(release)
  const staleLink = fileURLToPath(new URL('../node_modules/@earendil-works', import.meta.url))
  try {
    readlinkSync(staleLink)
    rmSync(staleLink, { force: true })
  } catch {}
}

if (isEntrypoint(import.meta.url)) linkPiDeclarationsSync()
