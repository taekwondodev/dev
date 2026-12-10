import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import type { Theme } from '@earendil-works/pi-coding-agent'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { INSTALLATION_ROOT } from '../core/installation-root.ts'
import { gitArguments, gitdirPointer, gitEnvironment, gitExecutable } from '../workspace/git-env.ts'

export const UPDATE_CHECK_FILE = 'update-check.json'
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
const FUTURE_CLOCK_SKEW_MS = 60 * 1000
const DEFAULT_TIMEOUT_MS = 5_000
const MAIN_HEAD_REF = 'ref: refs/heads/main'
const MAIN_REF_NAME = 'refs/heads/main'
const COMMIT_SHA = /^[0-9a-f]{40}$/

const UpdateCheckRecord = Schema.fromJsonString(
  Schema.Struct({
    checkedAt: Schema.Finite,
    localHead: Schema.String,
    remoteSha: Schema.optional(Schema.String),
    updateAvailable: Schema.Boolean,
  })
)

type UpdateCheckRecord = typeof UpdateCheckRecord.Type

export interface PendingUpdate {
  readonly localSha: string
  readonly remoteSha: string
}

const readTextFile = (path: string): string | undefined => {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = fstatSync(fd)
    if (!info.isFile()) return undefined
    return readFileSync(fd, 'utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

const resolveGitDirs = (
  installationRoot: string
): { readonly gitDir: string; readonly commonDir: string } | undefined => {
  const dotGit = join(installationRoot, '.git')
  let gitDir: string
  try {
    const info = statSync(dotGit)
    if (info.isDirectory()) return { gitDir: dotGit, commonDir: dotGit }
    if (!info.isFile()) return undefined
    const pointer = gitdirPointer(readFileSync(dotGit, 'utf8'))?.trim()
    if (pointer === undefined || pointer === '') return undefined
    gitDir = resolve(installationRoot, pointer)
  } catch {
    return undefined
  }
  const commonPointer = readTextFile(join(gitDir, 'commondir'))?.trim()
  const commonDir =
    commonPointer === undefined || commonPointer === '' ? gitDir : resolve(gitDir, commonPointer)
  return { gitDir, commonDir }
}

const readPackedRef = (commonDir: string, refName: string): string | undefined => {
  const packed = readTextFile(join(commonDir, 'packed-refs'))
  if (packed === undefined) return undefined
  for (const rawLine of packed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#') || line.startsWith('^')) continue
    const space = line.indexOf(' ')
    if (space === -1) continue
    const sha = line.slice(0, space)
    const ref = line.slice(space + 1)
    if (ref === refName && COMMIT_SHA.test(sha)) return sha
  }
  return undefined
}

export const readMainHead = (installationRoot: string = INSTALLATION_ROOT): string | undefined => {
  const dirs = resolveGitDirs(installationRoot)
  if (dirs === undefined) return undefined
  const head = readTextFile(join(dirs.gitDir, 'HEAD'))?.trim()
  if (head !== MAIN_HEAD_REF) return undefined
  const loose = readTextFile(join(dirs.commonDir, 'refs', 'heads', 'main'))?.trim()
  if (loose !== undefined && COMMIT_SHA.test(loose)) return loose
  return readPackedRef(dirs.commonDir, MAIN_REF_NAME)
}

const readRecord = (dataHome: string): UpdateCheckRecord | undefined => {
  const raw = readTextFile(join(dataHome, UPDATE_CHECK_FILE))
  if (raw === undefined) return undefined
  return Option.getOrUndefined(Schema.decodeOption(UpdateCheckRecord)(raw))
}

const writeRecord = (dataHome: string, record: UpdateCheckRecord): void => {
  try {
    const homeInfo = lstatSync(dataHome)
    if (homeInfo.isSymbolicLink() || !homeInfo.isDirectory()) return
    const target = join(dataHome, UPDATE_CHECK_FILE)
    const temporary = join(dataHome, `${UPDATE_CHECK_FILE}.${randomUUID()}.tmp`)
    let fd: number | undefined
    let renamed = false
    try {
      fd = openSync(
        temporary,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600
      )
      writeFileSync(fd, `${JSON.stringify(record)}\n`, 'utf8')
      closeSync(fd)
      fd = undefined
      renameSync(temporary, target)
      renamed = true
    } finally {
      if (fd !== undefined) closeSync(fd)
      if (!renamed) rmSync(temporary, { force: true })
    }
  } catch {}
}

export interface UpdateCheckStatus {
  readonly pending: PendingUpdate | undefined
  readonly due: boolean
}

const pendingFromRecord = (
  localSha: string,
  record: UpdateCheckRecord | undefined
): PendingUpdate | undefined => {
  if (record === undefined || !record.updateAvailable) return undefined
  if (record.remoteSha === undefined || !COMMIT_SHA.test(record.remoteSha)) return undefined
  if (record.localHead !== localSha || record.remoteSha === localSha) return undefined
  return { localSha, remoteSha: record.remoteSha }
}

const dueFromRecord = (
  localSha: string,
  record: UpdateCheckRecord | undefined,
  now: number
): boolean => {
  if (record === undefined || record.localHead !== localSha) return true
  const age = now - record.checkedAt
  return !(age >= -FUTURE_CLOCK_SKEW_MS && age < UPDATE_CHECK_INTERVAL_MS)
}

export const inspectUpdateCheck = (
  dataHome: string,
  now: number = Date.now(),
  installationRoot: string = INSTALLATION_ROOT
): UpdateCheckStatus => {
  const localSha = readMainHead(installationRoot)
  if (localSha === undefined) return { pending: undefined, due: false }
  const record = readRecord(dataHome)
  return {
    pending: pendingFromRecord(localSha, record),
    due: dueFromRecord(localSha, record, now),
  }
}

export const readPendingUpdate = (
  dataHome: string,
  installationRoot: string = INSTALLATION_ROOT
): PendingUpdate | undefined => {
  const localSha = readMainHead(installationRoot)
  if (localSha === undefined) return undefined
  return pendingFromRecord(localSha, readRecord(dataHome))
}

export const isUpdateCheckDue = (
  dataHome: string,
  now: number = Date.now(),
  installationRoot: string = INSTALLATION_ROOT
): boolean => {
  const localSha = readMainHead(installationRoot)
  if (localSha === undefined) return false
  return dueFromRecord(localSha, readRecord(dataHome), now)
}

export const recordUpToDateUpdateCheck = (
  dataHome: string,
  sha: string,
  now: number = Date.now()
): void => {
  if (!COMMIT_SHA.test(sha)) return
  writeRecord(dataHome, {
    checkedAt: now,
    localHead: sha,
    remoteSha: sha,
    updateAvailable: false,
  })
}

const runGitProbe = (
  args: readonly string[],
  cwd: string,
  timeoutMs: number
): Effect.Effect<{ readonly exitCode: number; readonly stdout: string }> =>
  Effect.callback(resume => {
    const child = execFile(
      gitExecutable(),
      gitArguments(args),
      {
        cwd,
        encoding: 'utf8',
        env: gitEnvironment(),
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
      },
      (error, stdout) => {
        if (error === null) {
          resume(Effect.succeed({ exitCode: 0, stdout: String(stdout) }))
          return
        }
        const code = 'code' in error && typeof error.code === 'number' ? error.code : -1
        resume(Effect.succeed({ exitCode: code, stdout: String(stdout) }))
      }
    )
    return Effect.sync(() => {
      child.kill('SIGTERM')
    })
  })

const parseRemoteMainSha = (stdout: string): string | undefined => {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const tab = rawLine.indexOf('\t')
    if (tab === -1) continue
    const sha = rawLine.slice(0, tab).trim()
    const ref = rawLine.slice(tab + 1).trim()
    if (ref === MAIN_REF_NAME && COMMIT_SHA.test(sha)) return sha
  }
  return undefined
}

export interface RefreshUpdateCheckOptions {
  readonly dataHome: string
  readonly installationRoot?: string
  readonly remote?: string
  readonly timeoutMs?: number
}

export const refreshUpdateCheck = Effect.fnUntraced(function* (
  options: RefreshUpdateCheckOptions
): Effect.fn.Return<void> {
  const installationRoot = options.installationRoot ?? INSTALLATION_ROOT
  const remote = options.remote ?? 'origin'
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const localHead = readMainHead(installationRoot)
  if (localHead === undefined) return
  const now = yield* Clock.currentTimeMillis
  const existing = readRecord(options.dataHome)
  const listed = yield* runGitProbe(
    ['ls-remote', '--heads', '--', remote, 'main'],
    installationRoot,
    timeoutMs
  )
  const remoteSha = listed.exitCode === 0 ? parseRemoteMainSha(listed.stdout) : undefined
  if (remoteSha === undefined) {
    const preserve =
      existing !== undefined &&
      existing.updateAvailable &&
      existing.localHead === localHead &&
      existing.remoteSha !== undefined &&
      COMMIT_SHA.test(existing.remoteSha) &&
      existing.remoteSha !== localHead
    writeRecord(options.dataHome, {
      checkedAt: now,
      localHead,
      ...(preserve
        ? { remoteSha: existing.remoteSha, updateAvailable: true }
        : { updateAvailable: false }),
    })
    return
  }
  if (remoteSha === localHead) {
    writeRecord(options.dataHome, {
      checkedAt: now,
      localHead,
      remoteSha,
      updateAvailable: false,
    })
    return
  }
  const ancestor = yield* runGitProbe(
    ['merge-base', '--is-ancestor', remoteSha, localHead],
    installationRoot,
    timeoutMs
  )
  writeRecord(options.dataHome, {
    checkedAt: now,
    localHead,
    remoteSha,
    updateAvailable: ancestor.exitCode !== 0,
  })
})

export const formatUpdateNoticeText = (update: PendingUpdate): string =>
  `dev update available (${update.localSha.slice(0, 7)} → ${update.remoteSha.slice(0, 7)}). Run dev update`

export const renderUpdateNoticeLines = (
  update: PendingUpdate,
  theme: Pick<Theme, 'bold' | 'fg'>,
  width: number,
  wrapText?: (text: string, width: number) => string[]
): string[] => {
  const heading =
    theme.bold(theme.fg('accent', 'dev')) + theme.fg('syntaxNumber', ' update available')
  const details =
    theme.fg('muted', 'New commits on main ') +
    theme.fg('dim', `(${update.localSha.slice(0, 7)} → ${update.remoteSha.slice(0, 7)})`) +
    theme.fg('muted', '. Run ') +
    theme.fg('accent', 'dev update')
  const innerWidth = Math.max(1, width - 2)
  const formatLine = (line: string): string[] =>
    (wrapText === undefined ? [line] : wrapText(line, innerWidth)).map(part => ` ${part}`)
  return [...formatLine(heading), ...formatLine(details)]
}
