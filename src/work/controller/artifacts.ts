import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { errorText } from '../../core/error-text.ts'
import { gitArguments, gitEnvironment, gitExecutable } from '../../core/git-env.ts'
import { WorkError, type ArtifactState } from '../domain.ts'

const GIT_ARTIFACT_MAX_BYTES = 8 * 1024 * 1024
const GIT_ARTIFACT_TIMEOUT_MS = 15000
const EMPTY_SHA256 = createHash('sha256').update('').digest('hex')
const MAX_CACHED_DIRTY_PATHS = 128
const MAX_ARTIFACT_CACHE_ENTRIES = 16

interface CachedArtifactDigest {
  readonly head: string
  readonly statusOutput: string
  readonly dirtyFingerprint: string
  readonly trackedDigest: string
}

interface DirtyStatusEntry {
  readonly path: string
  readonly deletedInWorktree: boolean
}

const artifactDigestCache = new Map<string, CachedArtifactDigest>()

export const changedArtifact = (
  before: ArtifactState | undefined,
  after: ArtifactState | undefined
): boolean | 'unknown' => {
  if (
    !before ||
    !after ||
    before.unavailable ||
    after.unavailable ||
    before.untracked ||
    after.untracked
  ) {
    return 'unknown'
  }
  return before.head !== after.head || before.trackedDigest !== after.trackedDigest
}

const findGitTopLevel = (cwd: string): string | undefined => {
  let current = resolve(cwd)
  for (;;) {
    try {
      lstatSync(join(current, '.git'))
      return current
    } catch (cause) {
      if (!(cause instanceof Error) || !('code' in cause) || cause.code !== 'ENOENT')
        return undefined
    }
    const parent = dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

const dirtyPathFingerprint = (
  topLevel: string,
  entries: readonly DirtyStatusEntry[]
): string | undefined => {
  const parts: string[] = []
  for (const item of entries) {
    try {
      const st = lstatSync(join(topLevel, item.path), { bigint: true })
      parts.push(`${item.path}\0${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}`)
    } catch (cause) {
      if (
        item.deletedInWorktree &&
        cause instanceof Error &&
        'code' in cause &&
        cause.code === 'ENOENT'
      ) {
        parts.push(`${item.path}\0ENOENT`)
        continue
      }
      return undefined
    }
  }
  return parts.join('\0\0')
}

const recordArtifactDigestCache = (topLevel: string, entry: CachedArtifactDigest): void => {
  if (
    artifactDigestCache.size >= MAX_ARTIFACT_CACHE_ENTRIES &&
    !artifactDigestCache.has(topLevel)
  ) {
    const oldest = artifactDigestCache.keys().next().value
    if (oldest !== undefined) artifactDigestCache.delete(oldest)
  }
  artifactDigestCache.set(topLevel, entry)
}

const runGitStream = <A>(
  cwd: string,
  args: readonly string[],
  onData: (chunk: Buffer) => void,
  onDone: () => A
): Effect.Effect<A, WorkError> =>
  Effect.callback<A, WorkError>(resume => {
    let settled = false
    let bytes = 0
    let failed: WorkError | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (effect: Effect.Effect<A, WorkError>) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      resume(effect)
    }
    let child: ChildProcess
    try {
      child = spawn(gitExecutable(), gitArguments(['-C', cwd, ...args]), {
        env: gitEnvironment(),
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch (cause) {
      finish(Effect.fail(new WorkError({ message: errorText(cause), cause })))
      return
    }
    const terminateStream = (reason: WorkError) => {
      if (failed !== undefined) return
      failed = reason
      clearTimeout(timer)
      child.kill()
      killTimer = setTimeout(() => {
        child.kill('SIGKILL')
        child.stdout?.destroy()
        finish(Effect.fail(reason))
      }, 2000)
      killTimer.unref()
    }
    timer = setTimeout(() => {
      terminateStream(new WorkError({ message: 'Git artifact read timed out' }))
    }, GIT_ARTIFACT_TIMEOUT_MS)
    timer.unref()
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (failed !== undefined) return
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      bytes += buffer.byteLength
      if (bytes > GIT_ARTIFACT_MAX_BYTES) {
        terminateStream(new WorkError({ message: 'Git artifact output exceeded limit' }))
        return
      }
      onData(buffer)
    })
    child.once('error', cause => {
      failed = new WorkError({ message: errorText(cause), cause })
      finish(Effect.fail(failed))
    })
    child.once('close', code => {
      if (failed !== undefined) {
        finish(Effect.fail(failed))
        return
      }
      if (code !== 0) {
        finish(Effect.fail(new WorkError({ message: `Git exited ${code ?? 'signal'}` })))
        return
      }
      try {
        finish(Effect.succeed(onDone()))
      } catch (cause) {
        finish(Effect.fail(new WorkError({ message: errorText(cause), cause })))
      }
    })
    return Effect.sync(() => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      if (!settled) {
        child.kill()
        child.stdout?.destroy()
      }
    })
  })

const parseOrdinaryPorcelainEntry = (entry: string): DirtyStatusEntry | undefined => {
  const sub = entry.slice(5, 9)
  if (sub.startsWith('S')) return undefined
  let spaces = 0
  let pathStart = -1
  for (let pos = 0; pos < entry.length; pos += 1) {
    if (entry.charCodeAt(pos) === 32) {
      spaces += 1
      if (spaces === 8) {
        pathStart = pos + 1
        break
      }
    }
  }
  if (pathStart <= 0 || pathStart >= entry.length) return undefined
  return {
    path: entry.slice(pathStart),
    deletedInWorktree: entry.charCodeAt(3) === 68,
  }
}

export const readArtifactStateUncached = (cwd: string): Effect.Effect<ArtifactState> =>
  Effect.suspend(() => {
    const chunks: Buffer[] = []
    return runGitStream(
      cwd,
      ['status', '--porcelain=v2', '--branch', '--untracked-files=normal', '-z'],
      chunk => {
        chunks.push(chunk)
      },
      () => Buffer.concat(chunks).toString('utf8')
    ).pipe(
      Effect.flatMap((output): Effect.Effect<ArtifactState, WorkError> => {
        let head: string | undefined
        let untracked = false
        let hasTrackedChanges = false
        let cacheable = true
        const dirtyEntries: DirtyStatusEntry[] = []
        const entries = output.split('\0')
        for (let index = 0; index < entries.length; index += 1) {
          const entry = entries[index]
          if (entry === undefined || entry.length === 0) continue
          if (entry.startsWith('# branch.oid ')) {
            const oid = entry.slice('# branch.oid '.length).trim()
            if (oid.length > 0 && oid !== '(initial)') head = oid
            continue
          }
          if (entry.startsWith('#')) continue
          if (entry.startsWith('? ')) {
            untracked = true
            break
          }
          hasTrackedChanges = true
          if (entry.startsWith('2 ')) {
            cacheable = false
            index += 1
            continue
          }
          if (entry.startsWith('1 ')) {
            if (cacheable) {
              if (dirtyEntries.length >= MAX_CACHED_DIRTY_PATHS) {
                cacheable = false
              } else {
                const parsed = parseOrdinaryPorcelainEntry(entry)
                if (parsed === undefined) cacheable = false
                else dirtyEntries.push(parsed)
              }
            }
            continue
          }
          cacheable = false
        }
        if (head === undefined) return Effect.succeed({ unavailable: true as const })
        if (untracked) return Effect.succeed({ head, trackedDigest: '', untracked: true })
        if (!hasTrackedChanges)
          return Effect.succeed({ head, trackedDigest: EMPTY_SHA256, untracked: false })
        const resolvedHead = head
        const topLevel = cacheable ? findGitTopLevel(cwd) : undefined
        const dirtyFingerprint =
          topLevel === undefined ? undefined : dirtyPathFingerprint(topLevel, dirtyEntries)
        if (topLevel !== undefined && dirtyFingerprint !== undefined) {
          const cached = artifactDigestCache.get(topLevel)
          if (
            cached !== undefined &&
            cached.head === resolvedHead &&
            cached.statusOutput === output &&
            cached.dirtyFingerprint === dirtyFingerprint
          ) {
            return Effect.succeed({
              head: resolvedHead,
              trackedDigest: cached.trackedDigest,
              untracked: false,
            })
          }
        }
        const hash = createHash('sha256')
        return runGitStream(
          cwd,
          ['diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--'],
          chunk => {
            hash.update(chunk)
          },
          () => {
            const trackedDigest = hash.digest('hex')
            if (
              topLevel !== undefined &&
              dirtyFingerprint !== undefined &&
              dirtyPathFingerprint(topLevel, dirtyEntries) === dirtyFingerprint
            ) {
              recordArtifactDigestCache(topLevel, {
                head: resolvedHead,
                statusOutput: output,
                dirtyFingerprint,
                trackedDigest,
              })
            }
            return {
              head: resolvedHead,
              trackedDigest,
              untracked: false,
            }
          }
        )
      })
    )
  }).pipe(Effect.orElseSucceed(() => ({ unavailable: true as const })))

export const makeStartArtifactReader = (): ((cwd: string) => Effect.Effect<ArtifactState>) => {
  const inFlight = new Map<string, Deferred.Deferred<ArtifactState>>()
  return cwd =>
    Effect.suspend(() => {
      const existing = inFlight.get(cwd)
      if (existing !== undefined) return Deferred.await(existing)
      const deferred = Deferred.makeUnsafe<ArtifactState>()
      inFlight.set(cwd, deferred)
      return Effect.forkDetach(
        readArtifactStateUncached(cwd).pipe(
          Effect.onExit(exit =>
            Effect.sync(() => {
              if (inFlight.get(cwd) === deferred) inFlight.delete(cwd)
              Deferred.doneUnsafe(
                deferred,
                Exit.isSuccess(exit) ? exit : Exit.succeed<ArtifactState>({ unavailable: true })
              )
            })
          )
        )
      ).pipe(Effect.andThen(Deferred.await(deferred)))
    })
}
