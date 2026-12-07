import { randomUUID } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isEntrypoint } from './entrypoint.ts'

const PI_INSTALLER = 'curl -fsSL https://pi.dev/install.sh | sh'
const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

const whichPiSync = (): string => {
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
  throw new Error(`No pi on PATH. Install Pi with: ${PI_INSTALLER}`)
}

const resolveActiveReleaseSync = (): {
  readonly release: string
  readonly version: string | undefined
} => {
  const requested = process.env.DEV_PI_RELEASE
  if (requested !== undefined && requested.length > 0)
    return { release: resolve(requested), version: undefined }
  const launcher = realpathSync(whichPiSync())
  const notManaged = `The pi on PATH (${launcher}) is not a managed installation from the pi.dev installer. Install Pi with: ${PI_INSTALLER}`
  if (basename(dirname(launcher)) !== 'bin') throw new Error(notManaged)
  const install = join(dirname(dirname(launcher)), 'install')
  let marker: unknown
  try {
    marker = JSON.parse(readFileSync(join(install, 'managed-install.json'), 'utf8'))
  } catch {
    throw new Error(notManaged)
  }
  if (
    typeof marker !== 'object' ||
    marker === null ||
    !('kind' in marker) ||
    marker.kind !== 'pi-managed-install' ||
    !('schemaVersion' in marker) ||
    marker.schemaVersion !== 1 ||
    !('layout' in marker) ||
    marker.layout !== 'releases-v1'
  )
    throw new Error(notManaged)
  let version: string
  try {
    version = readFileSync(join(install, 'current-version'), 'utf8').trim()
  } catch (cause) {
    throw new Error(
      `Cannot read the active Pi release in ${install}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    )
  }
  if (!RELEASE_VERSION.test(version))
    throw new Error(`Cannot read the active Pi release in ${install}: invalid version "${version}"`)
  return { release: join(install, 'releases', version), version }
}

export const linkPiDeclarationsSync = (): void => {
  const selected = resolveActiveReleaseSync()
  const root = join(selected.release, 'node_modules', '@earendil-works', 'pi-coding-agent')
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  } catch (cause) {
    throw new Error(
      `Cannot read the Pi release at ${selected.release}: ${cause instanceof Error ? cause.message : String(cause)}`,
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
    throw new Error(`Cannot read the Pi release at ${selected.release}: invalid package.json`)
  if (pkg.name !== '@earendil-works/pi-coding-agent')
    throw new Error(
      `The Pi release at ${selected.release} does not contain @earendil-works/pi-coding-agent.`
    )
  if (selected.version !== undefined && pkg.version !== selected.version)
    throw new Error(
      `The active Pi release ${selected.version} contains Pi ${pkg.version}. Repair it with: ${PI_INSTALLER}`
    )
  if (pkg.types === undefined || pkg.types.length === 0 || !existsSync(join(root, pkg.types)))
    throw new Error(
      `Installed Pi declarations are unavailable at ${root}; repair Pi with ${PI_INSTALLER} before checking dev.`
    )
  const scope = dirname(root)
  const link = fileURLToPath(new URL('../node_modules/@earendil-works', import.meta.url))
  let existing: string | undefined
  try {
    existing = readlinkSync(link)
  } catch (cause) {
    const code =
      typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
    if (code !== 'ENOENT')
      throw new Error(`Refusing to replace a non-generated Pi declaration path: ${link}`, { cause })
  }
  if (existing === scope) return
  const temporary = join(dirname(link), `.@earendil-works.${randomUUID()}.tmp`)
  let renamed = false
  try {
    symlinkSync(scope, temporary)
    renameSync(temporary, link)
    renamed = true
  } finally {
    if (!renamed) {
      try {
        rmSync(temporary, { force: true })
      } catch {}
    }
  }
}

if (isEntrypoint(import.meta.url)) linkPiDeclarationsSync()
