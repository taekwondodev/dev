import { lstatSync, realpathSync, type BigIntStats } from 'node:fs'
import * as Schema from 'effect/Schema'
import { unavailable, requireReview, WorkspaceError } from './workspace-domain.ts'
import { errorText } from './error-text.ts'
import { native, type DirectoryObservationsResult } from './native.ts'

export const VolumeUuidSchema = Schema.String.check(Schema.isUUID())
export const InodeSchema = Schema.String.check(Schema.isPattern(/^(?:0|[1-9][0-9]*)$/))
export const FileIdentitySchema = Schema.Struct({
  volumeUuid: VolumeUuidSchema,
  inode: InodeSchema,
})
export type FileIdentity = typeof FileIdentitySchema.Type

export interface PhysicalObservation {
  readonly identity: FileIdentity
  readonly device: string
}

const physicalError = (path: string, cause: unknown): WorkspaceError =>
  new WorkspaceError({
    outcome: 'unavailable',
    message: `Cannot observe persistent filesystem identity for ${path}: ${errorText(cause)}`,
  })

const directoryStat = (path: string): BigIntStats => {
  let stat: BigIntStats
  try {
    stat = lstatSync(path, { bigint: true })
  } catch (cause) {
    throw physicalError(path, cause)
  }
  if (!stat.isDirectory() || stat.isSymbolicLink())
    requireReview(`Filesystem identity path is not a real directory: ${path}`)
  return stat
}

const resolvedPath = (path: string): string => {
  try {
    return realpathSync.native(path)
  } catch (cause) {
    throw physicalError(path, cause)
  }
}

const noncanonicalIdentityPathText = (path: string): string =>
  `Filesystem identity path is no longer canonical: ${path}`

export const observePhysicalIdentities = (
  paths: readonly string[]
): readonly PhysicalObservation[] => {
  if (paths.length === 0) return []
  let raw: DirectoryObservationsResult
  try {
    raw = native().observeDirectories(paths)
  } catch (cause) {
    throw physicalError(paths[0] ?? '', cause)
  }
  if ('kind' in raw) {
    const failedPath = paths[raw.index] ?? paths[0] ?? ''
    switch (raw.kind) {
      case 'not-directory':
        return requireReview(`Filesystem identity path is not a real directory: ${failedPath}`)
      case 'noncanonical':
        return requireReview(noncanonicalIdentityPathText(failedPath))
      case 'changed':
        return requireReview(`Filesystem object changed during identity observation: ${failedPath}`)
      case 'unavailable':
        throw physicalError(failedPath, raw.message ?? 'unknown error')
    }
  }
  return raw.map(([device, inode, volumeUuid]) => ({
    identity: Schema.decodeSync(FileIdentitySchema)({ volumeUuid, inode }),
    device,
  }))
}

export const observeDevice = (path: string): string => {
  const stat = directoryStat(path)
  if (resolvedPath(path) !== path) requireReview(noncanonicalIdentityPathText(path))
  return String(BigInt.asUintN(32, stat.dev))
}

export const observePhysicalIdentity = (path: string): PhysicalObservation => {
  const [observation] = observePhysicalIdentities([path])
  if (observation === undefined)
    return unavailable(`Filesystem identity observation is empty: ${path}`)
  return observation
}
