import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { runCommand } from '../src/core/command.ts'
import { errorText } from '../src/core/error-text.ts'
import { checkout } from './checkout.ts'

export const TECA_RELEASE_REPO_DEFAULT = 'taekwondodev/teca'
export const TECA_RELEASE_ASSET = 'teca-darwin-arm64.tar.gz'
export const TECA_RELEASE_SUMS = 'SHA256SUMS.txt'

const SHA256_HEX = /^[0-9a-f]{64}$/i
const SAFE_TAG = /^[A-Za-z0-9._-]+$/
const LEGACY_EXPECTED_ENTRIES = ['sandboxd', 'teca'] as const
const EXPECTED_ENTRIES = ['sandboxd', 'teca', 'teca-git-shim'] as const
const GIT_SHIM_ENTRY = 'teca-git-shim'
const VIRTUALIZATION_ENTITLEMENT = 'com.apple.security.virtualization'

export class TecaReleaseError extends Schema.TaggedError<
  TecaReleaseError,
  { readonly brand: unique symbol }
>()('TecaReleaseError', {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export type TecaSyncOutcome =
  | { readonly status: 'skipped'; readonly reason: string }
  | {
      readonly status: 'unavailable'
      readonly installedVersion: string | undefined
      readonly reason: string
    }
  | { readonly status: 'up-to-date'; readonly version: string; readonly binPath: string }
  | {
      readonly status: 'updated'
      readonly previousVersion: string | undefined
      readonly version: string
      readonly binPath: string
    }

export const parseSha256Sum = (sumsContent: string, assetName: string): string | undefined => {
  for (const rawLine of sumsContent.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line)
    if (match === null) continue
    const [, hash, file] = match
    if (hash !== undefined && file === assetName && SHA256_HEX.test(hash)) {
      return hash.toLowerCase()
    }
  }
  return undefined
}

const matchesEntries = (entries: readonly string[], expected: readonly string[]): boolean =>
  entries.length === expected.length && entries.every((entry, index) => entry === expected[index])

const parseArchiveEntries = (tarListOutput: string): string[] =>
  tarListOutput
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '')
    .toSorted()

export const validateArchiveEntries = (tarListOutput: string): boolean => {
  const entries = parseArchiveEntries(tarListOutput)
  return (
    matchesEntries(entries, EXPECTED_ENTRIES) || matchesEntries(entries, LEGACY_EXPECTED_ENTRIES)
  )
}

const isRegularNonSymlinkFile = (path: string): boolean => {
  try {
    const stats = lstatSync(path)
    return stats.isFile() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}

const failRelease = (message: string, cause?: unknown): TecaReleaseError =>
  new TecaReleaseError({ message, ...(cause === undefined ? {} : { cause }) })

export const syncManagedTeca = Effect.fnUntraced(function* (options?: {
  readonly checkoutDir?: string
  readonly repo?: string
  readonly env?: NodeJS.ProcessEnv
}) {
  const fs = yield* FileSystem.FileSystem
  const env = options?.env ?? process.env
  const explicit = env.TECA_BIN?.trim()
  if (explicit !== undefined && explicit !== '') {
    return {
      status: 'skipped',
      reason: `TECA_BIN override is set (${explicit})`,
    } satisfies TecaSyncOutcome
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    return {
      status: 'skipped',
      reason: 'prebuilt teca releases require macOS arm64',
    } satisfies TecaSyncOutcome
  }

  const checkoutDir = options?.checkoutDir ?? checkout
  const repo = options?.repo ?? env.DEV_TECA_REPO?.trim() ?? TECA_RELEASE_REPO_DEFAULT
  const effectiveRepo = repo === '' ? TECA_RELEASE_REPO_DEFAULT : repo
  const binDir = join(checkoutDir, '.dev', 'bin')
  const tecaBin = join(binDir, 'teca')
  const sandboxdBin = join(binDir, 'sandboxd')
  const versionFile = join(binDir, 'teca.version')

  const hasBinaries = (yield* fs.exists(tecaBin)) && (yield* fs.exists(sandboxdBin))
  const installedVersion = hasBinaries
    ? Option.getOrUndefined(
        yield* fs.readFileString(versionFile).pipe(
          Effect.map(text => {
            const trimmed = text.trim()
            return trimmed === '' ? undefined : trimmed
          }),
          Effect.option
        )
      )
    : undefined

  const latestResult = yield* runCommand(
    'gh',
    ['release', 'view', '--repo', effectiveRepo, '--json', 'tagName', '--jq', '.tagName'],
    { cwd: checkoutDir, timeout: Duration.seconds(10) }
  ).pipe(Effect.result)

  if (latestResult._tag === 'Failure') {
    const { failure } = latestResult
    const detail = (failure.stderr || failure.stdout || failure.message).trim().split(/\r?\n/)[0]
    return {
      status: 'unavailable',
      installedVersion,
      reason: detail === undefined || detail === '' ? errorText(failure) : detail,
    } satisfies TecaSyncOutcome
  }

  const latestTag = latestResult.success.stdout.trim()
  if (latestTag === '' || !SAFE_TAG.test(latestTag)) {
    return yield* failRelease(`Invalid teca release tag "${latestTag}" from ${effectiveRepo}`)
  }

  if (installedVersion === latestTag) {
    return {
      status: 'up-to-date',
      version: latestTag,
      binPath: tecaBin,
    } satisfies TecaSyncOutcome
  }

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: 'dev-teca-update-' })
      const download = yield* runCommand(
        'gh',
        [
          'release',
          'download',
          latestTag,
          '--repo',
          effectiveRepo,
          '--pattern',
          TECA_RELEASE_ASSET,
          '--pattern',
          TECA_RELEASE_SUMS,
          '--dir',
          tmpDir,
        ],
        { cwd: checkoutDir, timeout: Duration.seconds(60) }
      ).pipe(
        Effect.mapError(cause =>
          failRelease(`Failed to download teca ${latestTag} from ${effectiveRepo}`, cause)
        )
      )
      void download

      const tarballPath = join(tmpDir, TECA_RELEASE_ASSET)
      const sumsPath = join(tmpDir, TECA_RELEASE_SUMS)
      if (!(yield* fs.exists(tarballPath))) {
        return yield* failRelease(`Release ${latestTag} is missing ${TECA_RELEASE_ASSET}`)
      }
      if (!(yield* fs.exists(sumsPath))) {
        return yield* failRelease(`Release ${latestTag} is missing ${TECA_RELEASE_SUMS}`)
      }

      const sumsContent = yield* fs
        .readFileString(sumsPath)
        .pipe(Effect.mapError(cause => failRelease(`Cannot read ${TECA_RELEASE_SUMS}`, cause)))
      const expectedSum = parseSha256Sum(sumsContent, TECA_RELEASE_ASSET)
      if (expectedSum === undefined) {
        return yield* failRelease(
          `${TECA_RELEASE_SUMS} does not contain a valid SHA256 for ${TECA_RELEASE_ASSET}`
        )
      }

      const tarballBytes = yield* fs
        .readFile(tarballPath)
        .pipe(Effect.mapError(cause => failRelease(`Cannot read ${TECA_RELEASE_ASSET}`, cause)))
      const actualSum = createHash('sha256').update(tarballBytes).digest('hex')
      if (actualSum !== expectedSum) {
        return yield* failRelease(
          `SHA256 mismatch for ${TECA_RELEASE_ASSET} (expected ${expectedSum}, got ${actualSum})`
        )
      }

      const listing = yield* runCommand('tar', ['-tzf', tarballPath], {
        cwd: tmpDir,
        timeout: Duration.seconds(10),
      }).pipe(Effect.mapError(cause => failRelease(`Cannot inspect ${TECA_RELEASE_ASSET}`, cause)))
      if (!validateArchiveEntries(listing.stdout)) {
        return yield* failRelease(
          `Unexpected files in ${TECA_RELEASE_ASSET}: ${listing.stdout.trim()}`
        )
      }
      const hasGitShim = parseArchiveEntries(listing.stdout).includes(GIT_SHIM_ENTRY)

      const extractDir = join(tmpDir, 'extract')
      yield* fs
        .makeDirectory(extractDir, { recursive: true })
        .pipe(Effect.mapError(cause => failRelease('Cannot create extraction directory', cause)))
      yield* runCommand('tar', ['-xzf', tarballPath, '-C', extractDir], {
        cwd: tmpDir,
        timeout: Duration.seconds(15),
      }).pipe(Effect.mapError(cause => failRelease(`Cannot extract ${TECA_RELEASE_ASSET}`, cause)))

      const extractedTeca = join(extractDir, 'teca')
      const extractedSandboxd = join(extractDir, 'sandboxd')
      const extractedGitShim = hasGitShim ? join(extractDir, GIT_SHIM_ENTRY) : undefined
      if (!isRegularNonSymlinkFile(extractedTeca)) {
        return yield* failRelease('Extracted teca binary is not a regular file')
      }
      if (!isRegularNonSymlinkFile(extractedSandboxd)) {
        return yield* failRelease('Extracted sandboxd binary is not a regular file')
      }
      if (extractedGitShim !== undefined && !isRegularNonSymlinkFile(extractedGitShim)) {
        return yield* failRelease('Extracted teca-git-shim binary is not a regular file')
      }

      yield* fs
        .chmod(extractedTeca, 0o755)
        .pipe(Effect.mapError(cause => failRelease('Cannot mark teca executable', cause)))
      yield* fs
        .chmod(extractedSandboxd, 0o755)
        .pipe(Effect.mapError(cause => failRelease('Cannot mark sandboxd executable', cause)))
      if (extractedGitShim !== undefined) {
        yield* fs
          .chmod(extractedGitShim, 0o755)
          .pipe(
            Effect.mapError(cause => failRelease('Cannot mark teca-git-shim executable', cause))
          )
      }

      yield* runCommand('codesign', ['--verify', '--strict', extractedTeca], {
        cwd: tmpDir,
        timeout: Duration.seconds(10),
      }).pipe(
        Effect.mapError(cause => failRelease('teca code signature verification failed', cause))
      )
      yield* runCommand('codesign', ['--verify', '--strict', extractedSandboxd], {
        cwd: tmpDir,
        timeout: Duration.seconds(10),
      }).pipe(
        Effect.mapError(cause => failRelease('sandboxd code signature verification failed', cause))
      )
      if (extractedGitShim !== undefined) {
        yield* runCommand('codesign', ['--verify', '--strict', extractedGitShim], {
          cwd: tmpDir,
          timeout: Duration.seconds(10),
        }).pipe(
          Effect.mapError(cause =>
            failRelease('teca-git-shim code signature verification failed', cause)
          )
        )
      }

      const entitlements = yield* runCommand(
        'codesign',
        ['-d', '--entitlements', '-', extractedTeca],
        { cwd: tmpDir, timeout: Duration.seconds(10) }
      ).pipe(Effect.mapError(cause => failRelease('Cannot inspect teca code entitlements', cause)))
      if (
        !entitlements.stdout.includes(VIRTUALIZATION_ENTITLEMENT) &&
        !entitlements.stderr.includes(VIRTUALIZATION_ENTITLEMENT)
      ) {
        return yield* failRelease(
          `teca binary is missing ${VIRTUALIZATION_ENTITLEMENT} entitlement`
        )
      }

      yield* fs
        .makeDirectory(binDir, { recursive: true })
        .pipe(Effect.mapError(cause => failRelease(`Cannot create ${binDir}`, cause)))

      const stagedSandboxd = join(binDir, '.sandboxd.new')
      const stagedTeca = join(binDir, '.teca.new')
      const stagedGitShim = hasGitShim ? join(binDir, '.teca-git-shim.new') : undefined
      const stagedVersion = join(binDir, '.teca.version.new')
      yield* Effect.addFinalizer(() =>
        Effect.all(
          [
            fs.remove(stagedSandboxd, { force: true }).pipe(Effect.ignore),
            fs.remove(stagedTeca, { force: true }).pipe(Effect.ignore),
            ...(stagedGitShim === undefined
              ? []
              : [fs.remove(stagedGitShim, { force: true }).pipe(Effect.ignore)]),
            fs.remove(stagedVersion, { force: true }).pipe(Effect.ignore),
          ],
          { concurrency: 'unbounded' }
        )
      )

      yield* fs
        .copyFile(extractedSandboxd, stagedSandboxd)
        .pipe(Effect.mapError(cause => failRelease('Cannot stage sandboxd binary', cause)))
      yield* fs
        .chmod(stagedSandboxd, 0o755)
        .pipe(Effect.mapError(cause => failRelease('Cannot chmod staged sandboxd binary', cause)))
      yield* fs
        .copyFile(extractedTeca, stagedTeca)
        .pipe(Effect.mapError(cause => failRelease('Cannot stage teca binary', cause)))
      yield* fs
        .chmod(stagedTeca, 0o755)
        .pipe(Effect.mapError(cause => failRelease('Cannot chmod staged teca binary', cause)))
      if (extractedGitShim !== undefined && stagedGitShim !== undefined) {
        yield* fs
          .copyFile(extractedGitShim, stagedGitShim)
          .pipe(Effect.mapError(cause => failRelease('Cannot stage teca-git-shim binary', cause)))
        yield* fs
          .chmod(stagedGitShim, 0o755)
          .pipe(
            Effect.mapError(cause => failRelease('Cannot chmod staged teca-git-shim binary', cause))
          )
      }
      yield* fs
        .writeFileString(stagedVersion, `${latestTag}\n`)
        .pipe(Effect.mapError(cause => failRelease('Cannot stage teca.version', cause)))

      yield* fs
        .rename(stagedSandboxd, sandboxdBin)
        .pipe(Effect.mapError(cause => failRelease('Cannot install sandboxd binary', cause)))
      yield* fs
        .rename(stagedTeca, tecaBin)
        .pipe(Effect.mapError(cause => failRelease('Cannot install teca binary', cause)))
      if (stagedGitShim !== undefined) {
        const gitShimBin = join(binDir, GIT_SHIM_ENTRY)
        yield* fs
          .rename(stagedGitShim, gitShimBin)
          .pipe(Effect.mapError(cause => failRelease('Cannot install teca-git-shim binary', cause)))
      }
      yield* fs
        .rename(stagedVersion, versionFile)
        .pipe(Effect.mapError(cause => failRelease('Cannot write teca.version', cause)))

      return {
        status: 'updated',
        previousVersion: installedVersion,
        version: latestTag,
        binPath: tecaBin,
      } satisfies TecaSyncOutcome
    })
  )
})
