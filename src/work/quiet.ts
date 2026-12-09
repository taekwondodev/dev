import { constants } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import { redactSecrets } from '../core/error-text.ts'
import type {
  ObservedFamilyProcess,
  ObservedOutputFile,
  ProcessFamilyInspection,
} from '../core/process-family.ts'
import type { AttemptId } from './domain.ts'

export const QUIET_AFTER_MS = 2 * 60 * 1000
const CACHE_WINDOW_MS = 5 * 60 * 1000
const MAX_PROCESS_NAMES = 8
const MAX_TRACKED_OUTPUT_FILES = 64
const MAX_STATIC_TARGETS = 16
const MAX_SHELL_RECURSION = 3
const MAX_REPORTED_OUTPUT_FILES = 4
const TAIL_READ_BYTES = 8192

export interface QuietActivity {
  readonly processCount: number
  readonly processes: readonly string[]
  readonly cpuSeconds: number
  readonly readBytes: number
  readonly writeBytes: number
  readonly networkSockets: number
}

export interface QuietOutputFile {
  readonly path: string
  readonly sizeBytes: number
  readonly tail?: string
  readonly truncated?: boolean
}

export interface QuietSnapshot {
  readonly activity?: QuietActivity
  readonly outputFiles?: readonly QuietOutputFile[]
}

export interface FileStamp {
  readonly dev: string
  readonly ino: string
  readonly size: number
  readonly mtimeNs: string
}

export interface TrackedOutputFile extends FileStamp {
  readonly path: string
  readonly lastChangedAt: number
}

export type QuietChange =
  | {
      readonly kind: 'quiet'
      readonly id: AttemptId
      readonly taskId: string
      readonly since: number
    }
  | { readonly kind: 'resumed'; readonly id: AttemptId }

interface BranchEntry {
  readonly type: string
  readonly timestamp: string
  readonly message?: { readonly role: string }
}

const quietPollMs = (quietAfterMs: number): number => Math.max(10, Math.floor(quietAfterMs / 24))

const lastRequestAt = (branch: readonly BranchEntry[]): number | undefined => {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index]
    if (
      entry !== undefined &&
      (entry.type === 'usage' || (entry.type === 'message' && entry.message?.role === 'assistant'))
    ) {
      const at = Date.parse(entry.timestamp)
      if (!Number.isNaN(at)) return at
    }
  }
  return undefined
}

export const cacheWarm = (branch: readonly BranchEntry[], now: number): boolean => {
  const at = lastRequestAt(branch)
  return at !== undefined && now - at < CACHE_WINDOW_MS
}

export const cacheWarmFromSession = (
  sessions: {
    readonly getBranch: () => readonly BranchEntry[]
    readonly getLeafEntry?: () => (BranchEntry & { readonly parentId: string | null }) | undefined
    readonly getEntry?: (
      id: string
    ) => (BranchEntry & { readonly parentId: string | null }) | undefined
  },
  now: number
): boolean => {
  if (typeof sessions.getLeafEntry !== 'function' || typeof sessions.getEntry !== 'function')
    return cacheWarm(sessions.getBranch(), now)
  let entry = sessions.getLeafEntry()
  while (entry !== undefined) {
    if (
      entry.type === 'usage' ||
      (entry.type === 'message' && entry.message?.role === 'assistant')
    ) {
      const at = Date.parse(entry.timestamp)
      if (!Number.isNaN(at)) return now - at < CACHE_WINDOW_MS
    }
    entry = entry.parentId === null ? undefined : sessions.getEntry(entry.parentId)
  }
  return false
}

export const wakesForQuiet = (facts: {
  readonly streaming: boolean
  readonly idle: boolean
  readonly warm: boolean
  readonly canReactivate: boolean
}): boolean => !facts.streaming && facts.idle && facts.warm && facts.canReactivate

interface ShellToken {
  readonly kind: 'word' | 'op' | 'redirect'
  readonly value: string
  readonly dynamic: boolean
}

const isWordBreak = (ch: string): boolean =>
  ch === ' ' ||
  ch === '\t' ||
  ch === '\n' ||
  ch === '\r' ||
  ch === ';' ||
  ch === '|' ||
  ch === '&' ||
  ch === '(' ||
  ch === ')' ||
  ch === '<' ||
  ch === '>'

const isOutputRedirectOperator = (value: string): boolean =>
  value === '>' ||
  value === '>>' ||
  value === '>|' ||
  value === '&>' ||
  value === '&>>' ||
  value === '1>' ||
  value === '1>>' ||
  value === '1>|' ||
  value === '2>' ||
  value === '2>>' ||
  value === '2>|'

const isRedirectPrefix = (text: string, index: number): number => {
  const ch = text[index]
  const next = text[index + 1]
  const third = text[index + 2]
  if (ch === '&' && next === '>' && third === '>') return 3
  if (ch === '&' && next === '>') return 2
  if (ch === '>' && (next === '>' || next === '|' || next === '&')) return 2
  if (ch === '>') return 1
  if (ch === '<' && next === '<' && third === '<') return 3
  if (ch === '<' && (next === '<' || next === '&' || next === '>')) return 2
  if (ch === '<') return 1
  return 0
}

const tokenizeShell = (input: string): readonly ShellToken[] => {
  const tokens: ShellToken[] = []
  let index = 0
  while (index < input.length) {
    const ch = input[index]
    if (ch === undefined) break
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      index += 1
      continue
    }
    if (ch === '#') {
      while (index < input.length && input[index] !== '\n') index += 1
      continue
    }
    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')') {
      tokens.push({ kind: 'op', value: ch, dynamic: false })
      index += 1
      continue
    }
    if (ch === '|' && input[index + 1] === '|') {
      tokens.push({ kind: 'op', value: '||', dynamic: false })
      index += 2
      continue
    }
    if (ch === '|') {
      tokens.push({ kind: 'op', value: '|', dynamic: false })
      index += 1
      continue
    }
    if (ch === '&' && input[index + 1] === '&') {
      tokens.push({ kind: 'op', value: '&&', dynamic: false })
      index += 2
      continue
    }
    const redirLen = isRedirectPrefix(input, index)
    if (redirLen > 0) {
      tokens.push({ kind: 'redirect', value: input.slice(index, index + redirLen), dynamic: false })
      index += redirLen
      continue
    }
    if (ch === '&') {
      tokens.push({ kind: 'op', value: '&', dynamic: false })
      index += 1
      continue
    }
    if (ch >= '0' && ch <= '9') {
      let digitsEnd = index
      while (digitsEnd < input.length) {
        const digit = input[digitsEnd]
        if (digit === undefined || digit < '0' || digit > '9') break
        digitsEnd += 1
      }
      const nextAfterDigits = input[digitsEnd]
      if (nextAfterDigits === '>' || nextAfterDigits === '<') {
        const innerLen = isRedirectPrefix(input, digitsEnd)
        tokens.push({
          kind: 'redirect',
          value: input.slice(index, digitsEnd + innerLen),
          dynamic: false,
        })
        index = digitsEnd + innerLen
        continue
      }
    }
    let value = ''
    let dynamic = false
    while (index < input.length) {
      const cur = input[index]
      if (cur === undefined || isWordBreak(cur)) break
      if (cur === "'") {
        index += 1
        while (index < input.length && input[index] !== "'") {
          value += input[index]
          index += 1
        }
        if (input[index] === "'") index += 1
        continue
      }
      if (cur === '"') {
        index += 1
        while (index < input.length && input[index] !== '"') {
          const inner = input[index]
          if (inner === '\\' && index + 1 < input.length) {
            const escaped = input[index + 1]
            if (escaped === '"' || escaped === '\\' || escaped === '$' || escaped === '`') {
              value += escaped
              index += 2
              continue
            }
          }
          if (inner === '$' || inner === '`') dynamic = true
          value += inner
          index += 1
        }
        if (input[index] === '"') index += 1
        continue
      }
      if (cur === '\\' && index + 1 < input.length) {
        value += input[index + 1]
        index += 2
        continue
      }
      if (cur === '$' || cur === '`' || cur === '*' || cur === '?' || cur === '[') dynamic = true
      value += cur
      index += 1
    }
    tokens.push({ kind: 'word', value, dynamic })
  }
  return tokens
}

const SHELL_PREFIX_KEYWORDS = new Set([
  'do',
  'then',
  'else',
  'elif',
  'if',
  'while',
  'until',
  'time',
  '!',
  '{',
  'exec',
  'command',
])

const isShellName = (command: string): boolean => {
  const name = basename(command)
  return name === 'sh' || name === 'bash' || name === 'zsh'
}

const isShellScriptFlag = (flag: string): boolean =>
  flag.startsWith('-') && !flag.startsWith('--') && flag.includes('c')

const resolveStaticTarget = (token: ShellToken, cwd: string): string | undefined => {
  if (token.kind !== 'word' || token.dynamic) return undefined
  const raw = token.value
  if (raw.length === 0 || raw === '-' || raw.startsWith('/dev/')) return undefined
  if (raw.startsWith('~/')) return resolve(join(homedir(), raw.slice(2)))
  if (raw === '~') return undefined
  return resolve(cwd, raw)
}

const collectRedirectTargets = (
  command: string,
  initialCwd: string,
  depth: number,
  seen: Set<string>,
  out: string[]
): void => {
  if (depth > MAX_SHELL_RECURSION || out.length >= MAX_STATIC_TARGETS) return
  const tokens = tokenizeShell(command)
  let currentCwd = initialCwd
  let segment: ShellToken[] = []

  const addTarget = (token: ShellToken): void => {
    if (out.length >= MAX_STATIC_TARGETS) return
    const target = resolveStaticTarget(token, currentCwd)
    if (target === undefined || seen.has(target)) return
    seen.add(target)
    out.push(target)
  }

  const flushSegment = (): void => {
    if (segment.length === 0) return
    const words: ShellToken[] = []
    for (let index = 0; index < segment.length; index += 1) {
      const token = segment[index]
      if (token === undefined) continue
      if (token.kind === 'redirect') {
        const next = segment[index + 1]
        if (next !== undefined && next.kind === 'word') {
          if (isOutputRedirectOperator(token.value)) addTarget(next)
          index += 1
        }
        continue
      }
      words.push(token)
    }
    const headIndex = words.findIndex(
      word =>
        !SHELL_PREFIX_KEYWORDS.has(word.value) &&
        (!word.value.includes('=') || word.value.startsWith('='))
    )
    const cmdWords = headIndex === -1 ? [] : words.slice(headIndex)
    const [head, firstArg] = cmdWords
    if (head !== undefined && !head.dynamic) {
      const cmdName = basename(head.value)
      if (cmdName === 'cd' && cmdWords.length >= 2) {
        if (
          firstArg !== undefined &&
          !firstArg.dynamic &&
          firstArg.value !== '-' &&
          !firstArg.value.startsWith('-')
        ) {
          const nextDir = resolveStaticTarget(firstArg, currentCwd)
          if (nextDir !== undefined) currentCwd = nextDir
        }
      } else if (cmdName === 'tee') {
        let pastOptions = false
        for (let index = 1; index < cmdWords.length; index += 1) {
          const arg = cmdWords[index]
          if (arg === undefined) continue
          if (!pastOptions && arg.value === '--') {
            pastOptions = true
            continue
          }
          if (!pastOptions && arg.value.startsWith('-') && arg.value.length > 1) continue
          pastOptions = true
          addTarget(arg)
        }
      } else if (isShellName(head.value)) {
        for (let index = 1; index < cmdWords.length; index += 1) {
          const arg = cmdWords[index]
          if (arg === undefined) continue
          if (arg.value === '--') break
          if (isShellScriptFlag(arg.value)) {
            const script = cmdWords[index + 1]
            if (script !== undefined && !script.dynamic && script.value.length > 0)
              collectRedirectTargets(script.value, currentCwd, depth + 1, seen, out)
            break
          }
          if (!arg.value.startsWith('-')) break
        }
      }
    }
    segment = []
  }

  for (const token of tokens) {
    if (token.kind === 'op') flushSegment()
    else segment.push(token)
  }
  flushSegment()
}

export const extractRedirectTargets = (command: string, cwd: string): readonly string[] => {
  const seen = new Set<string>()
  const out: string[] = []
  collectRedirectTargets(command, resolve(cwd), 0, seen, out)
  return out
}

const processKey = (proc: Pick<ObservedFamilyProcess, 'pid' | 'birth'>): string =>
  `${proc.pid}:${proc.birth}`

const fileKey = (stamp: Pick<FileStamp, 'dev' | 'ino'>): string => `${stamp.dev}:${stamp.ino}`

interface ProcessBaseline {
  readonly cpuNs: number
  readonly readBytes: number
  readonly writeBytes: number
}

interface ProcessLast {
  readonly pid: number
  readonly parent: number
  readonly cpuNs: number
  readonly readBytes: number
  readonly writeBytes: number
}

const roundTenth = (value: number): number => Math.round(value * 10) / 10

export const makeActivityTracker = () => {
  let sampled = false
  let baselineCpuTotal = 0
  let bankedOrphanCpu = 0
  let peakCpuDelta = 0
  const baselineByKey = new Map<string, ProcessBaseline>()
  const peakIoByKey = new Map<string, { readBytes: number; writeBytes: number }>()
  let lastLive = new Map<string, ProcessLast>()
  let lastLiveByPid = new Map<number, ProcessLast>()
  let latestProcesses: readonly string[] = []
  let latestProcessCount = 0
  let latestNetworkSockets = 0

  const setLatest = (family: ProcessFamilyInspection): void => {
    const names = new Set<string>()
    let sockets = 0
    for (const proc of family.processes) {
      if (proc.name.length > 0) names.add(proc.name)
      sockets += Math.max(0, proc.networkSockets)
    }
    latestProcessCount = family.processes.length
    latestProcesses = [...names].toSorted().slice(0, MAX_PROCESS_NAMES)
    latestNetworkSockets = sockets
  }

  const reset = (family?: ProcessFamilyInspection): void => {
    baselineByKey.clear()
    peakIoByKey.clear()
    lastLive = new Map()
    lastLiveByPid = new Map()
    baselineCpuTotal = 0
    bankedOrphanCpu = 0
    peakCpuDelta = 0
    if (family === undefined) {
      sampled = false
      latestProcesses = []
      latestProcessCount = 0
      latestNetworkSockets = 0
      return
    }
    sampled = true
    setLatest(family)
    for (const proc of family.processes) {
      const key = processKey(proc)
      const cpuNs = Math.max(0, proc.cpuNs)
      const readBytes = Math.max(0, proc.readBytes)
      const writeBytes = Math.max(0, proc.writeBytes)
      baselineByKey.set(key, { cpuNs, readBytes, writeBytes })
      peakIoByKey.set(key, { readBytes, writeBytes })
      baselineCpuTotal += cpuNs
      const entry: ProcessLast = {
        pid: proc.pid,
        parent: proc.parent,
        cpuNs,
        readBytes,
        writeBytes,
      }
      lastLive.set(key, entry)
      lastLiveByPid.set(proc.pid, entry)
    }
  }

  const hasSurvivingAncestor = (parentPid: number, nextLivePids: ReadonlySet<number>): boolean => {
    const visited = new Set<number>()
    let current = parentPid
    while (!visited.has(current)) {
      if (nextLivePids.has(current)) return true
      visited.add(current)
      const ancestor = lastLiveByPid.get(current)
      if (ancestor === undefined) return false
      current = ancestor.parent
    }
    return false
  }

  const record = (family: ProcessFamilyInspection): void => {
    if (!sampled) {
      reset(family)
      return
    }
    setLatest(family)
    const nextLive = new Map<string, ProcessLast>()
    const nextLiveByPid = new Map<number, ProcessLast>()
    const nextLivePids = new Set<number>()
    let liveCpuTotal = 0
    for (const proc of family.processes) {
      const key = processKey(proc)
      const cpuNs = Math.max(0, proc.cpuNs)
      const readBytes = Math.max(0, proc.readBytes)
      const writeBytes = Math.max(0, proc.writeBytes)
      liveCpuTotal += cpuNs
      const entry: ProcessLast = {
        pid: proc.pid,
        parent: proc.parent,
        cpuNs,
        readBytes,
        writeBytes,
      }
      nextLive.set(key, entry)
      nextLiveByPid.set(proc.pid, entry)
      nextLivePids.add(proc.pid)
      const prevPeak = peakIoByKey.get(key)
      if (prevPeak === undefined) peakIoByKey.set(key, { readBytes, writeBytes })
      else
        peakIoByKey.set(key, {
          readBytes: Math.max(prevPeak.readBytes, readBytes),
          writeBytes: Math.max(prevPeak.writeBytes, writeBytes),
        })
    }
    for (const [key, prev] of lastLive) {
      if (nextLive.has(key)) continue
      if (!hasSurvivingAncestor(prev.parent, nextLivePids)) {
        const base = baselineByKey.get(key)
        const baseCpu = base?.cpuNs ?? 0
        if (base !== undefined) baselineCpuTotal = Math.max(0, baselineCpuTotal - baseCpu)
        bankedOrphanCpu += Math.max(0, prev.cpuNs - baseCpu)
      }
    }
    lastLive = nextLive
    lastLiveByPid = nextLiveByPid
    const cpuDelta = Math.max(0, liveCpuTotal - baselineCpuTotal + bankedOrphanCpu)
    if (cpuDelta > peakCpuDelta) peakCpuDelta = cpuDelta
  }

  const snapshot = (): QuietActivity | undefined => {
    if (!sampled) return undefined
    let readBytes = 0
    let writeBytes = 0
    for (const [key, peak] of peakIoByKey) {
      const base = baselineByKey.get(key)
      readBytes += Math.max(0, peak.readBytes - (base?.readBytes ?? 0))
      writeBytes += Math.max(0, peak.writeBytes - (base?.writeBytes ?? 0))
    }
    return {
      processCount: latestProcessCount,
      processes: latestProcesses,
      cpuSeconds: roundTenth(peakCpuDelta / 1_000_000_000),
      readBytes: Math.round(readBytes),
      writeBytes: Math.round(writeBytes),
      networkSockets: latestNetworkSockets,
    }
  }

  return { reset, record, snapshot }
}

export interface StaticCandidate {
  readonly path: string
  readonly initial: FileStamp | undefined
}

export interface StattedPath {
  readonly path: string
  readonly stamp: FileStamp | undefined
}

const stampChanged = (left: FileStamp, right: FileStamp): boolean =>
  left.size !== right.size ||
  left.mtimeNs !== right.mtimeNs ||
  left.dev !== right.dev ||
  left.ino !== right.ino

export const makeOutputFileTracker = (options: {
  readonly excludedKeys: ReadonlySet<string>
  readonly candidates: readonly StaticCandidate[]
}) => {
  const candidates = new Map<string, FileStamp | undefined>(
    options.candidates.map(candidate => [candidate.path, candidate.initial])
  )
  const trackedByKey = new Map<string, TrackedOutputFile>()
  const trackedByPath = new Map<string, string>()

  const evictIfNeeded = (): void => {
    while (trackedByKey.size > MAX_TRACKED_OUTPUT_FILES) {
      let oldestKey: string | undefined
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [key, file] of trackedByKey) {
        if (file.lastChangedAt < oldestAt) {
          oldestAt = file.lastChangedAt
          oldestKey = key
        }
      }
      if (oldestKey === undefined) break
      const removed = trackedByKey.get(oldestKey)
      trackedByKey.delete(oldestKey)
      if (removed !== undefined && trackedByPath.get(removed.path) === oldestKey)
        trackedByPath.delete(removed.path)
    }
  }

  const upsert = (
    path: string,
    stamp: FileStamp,
    now: number,
    baseline: boolean,
    changedOnNew: boolean
  ): boolean => {
    const key = fileKey(stamp)
    if (options.excludedKeys.has(key)) return false
    const existing = trackedByKey.get(key)
    if (existing !== undefined) {
      const changed = stampChanged(existing, stamp)
      const updated: TrackedOutputFile = {
        ...stamp,
        path: existing.path,
        lastChangedAt: changed ? now : existing.lastChangedAt,
      }
      trackedByKey.set(key, updated)
      trackedByPath.set(updated.path, key)
      return !baseline && changed
    }
    const previousKeyAtPath = trackedByPath.get(path)
    if (previousKeyAtPath !== undefined && previousKeyAtPath !== key) {
      trackedByKey.delete(previousKeyAtPath)
      const replaced: TrackedOutputFile = { ...stamp, path, lastChangedAt: now }
      trackedByKey.set(key, replaced)
      trackedByPath.set(path, key)
      evictIfNeeded()
      return !baseline
    }
    const created: TrackedOutputFile = { ...stamp, path, lastChangedAt: now }
    trackedByKey.set(key, created)
    trackedByPath.set(path, key)
    evictIfNeeded()
    return !baseline && changedOnNew
  }

  const update = (input: {
    readonly liveFiles: readonly ObservedOutputFile[]
    readonly stattedCandidates: readonly StattedPath[]
    readonly stattedTracked: readonly StattedPath[]
    readonly now: number
    readonly baseline: boolean
  }): boolean => {
    let changed = false
    for (const live of input.liveFiles) {
      const stamp: FileStamp = {
        dev: live.dev,
        ino: live.ino,
        size: live.size,
        mtimeNs: live.mtimeNs,
      }
      if (upsert(live.path, stamp, input.now, input.baseline, live.size > 0)) changed = true
    }
    for (const item of input.stattedCandidates) {
      if (item.stamp === undefined) continue
      const key = fileKey(item.stamp)
      if (options.excludedKeys.has(key)) continue
      const initial = candidates.get(item.path)
      if (trackedByKey.has(key) || trackedByPath.has(item.path)) {
        if (upsert(item.path, item.stamp, input.now, input.baseline, true)) changed = true
        continue
      }
      const activated = initial === undefined || stampChanged(initial, item.stamp)
      if (activated && upsert(item.path, item.stamp, input.now, input.baseline, true))
        changed = true
    }
    for (const item of input.stattedTracked) {
      if (item.stamp === undefined) continue
      if (upsert(item.path, item.stamp, input.now, input.baseline, true)) changed = true
    }
    return changed
  }

  const pathsToStat = (): {
    readonly candidates: readonly string[]
    readonly tracked: readonly string[]
  } => {
    const trackedPaths = [...trackedByPath.keys()]
    const trackedSet = new Set(trackedPaths)
    const candidatePaths = [...candidates.keys()].filter(path => !trackedSet.has(path))
    return { candidates: candidatePaths, tracked: trackedPaths }
  }

  const recentFiles = (limit = MAX_REPORTED_OUTPUT_FILES): readonly TrackedOutputFile[] =>
    [...trackedByKey.values()]
      .toSorted((left, right) =>
        right.lastChangedAt === left.lastChangedAt
          ? left.path.localeCompare(right.path)
          : right.lastChangedAt - left.lastChangedAt
      )
      .slice(0, limit)

  return { update, pathsToStat, recentFiles }
}

export const statRegularFile = (path: string): Effect.Effect<FileStamp | undefined> =>
  Effect.tryPromise({
    try: async () => {
      const info = await stat(path, { bigint: true })
      if (!info.isFile()) return undefined
      return {
        dev: String(BigInt.asUintN(32, info.dev)),
        ino: String(info.ino),
        size: Number(info.size),
        mtimeNs: String(info.mtimeNs),
      } satisfies FileStamp
    },
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => undefined))

const UTF8_CONTINUATION_MASK = 192
const UTF8_CONTINUATION_BITS = 128

const decodeTailUtf8 = (buffer: Buffer, truncated: boolean): string | undefined => {
  if (buffer.includes(0)) return undefined
  let start = 0
  if (truncated) {
    while (
      start < buffer.length &&
      start < 4 &&
      ((buffer[start] ?? 0) & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION_BITS
    )
      start += 1
  }
  return buffer.subarray(start).toString('utf8')
}

export const readOutputFileTails = (
  files: readonly TrackedOutputFile[]
): Effect.Effect<readonly QuietOutputFile[]> =>
  Effect.forEach(
    files,
    file =>
      Effect.tryPromise({
        try: async (): Promise<QuietOutputFile> => {
          const handle = await open(
            file.path,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
          )
          try {
            const info = await handle.stat()
            if (!info.isFile()) return { path: file.path, sizeBytes: file.size }
            const sizeBytes = info.size
            if (sizeBytes <= 0) return { path: file.path, sizeBytes: 0 }
            const length = Math.min(sizeBytes, TAIL_READ_BYTES)
            const offset = sizeBytes - length
            const buffer = Buffer.allocUnsafe(length)
            const { bytesRead } = await handle.read(buffer, 0, length, offset)
            const decoded = decodeTailUtf8(buffer.subarray(0, bytesRead), offset > 0)
            if (decoded === undefined || decoded.length === 0) return { path: file.path, sizeBytes }
            return {
              path: file.path,
              sizeBytes,
              tail: redactSecrets(decoded),
              ...(offset > 0 ? { truncated: true } : {}),
            }
          } finally {
            await handle.close()
          }
        },
        catch: () => undefined,
      }).pipe(
        Effect.orElseSucceed((): QuietOutputFile => ({ path: file.path, sizeBytes: file.size }))
      ),
    { concurrency: 4 }
  )

export interface QuietPollResult {
  readonly outputChanged: boolean
  readonly family?: ProcessFamilyInspection
}

export const watchQuiet = Effect.fnUntraced(function* (options: {
  readonly poll: (baseline: boolean, now: number) => Effect.Effect<QuietPollResult>
  readonly active: () => boolean
  readonly quietAfterMs: number
  readonly onQuiet: (since: number) => void
  readonly onResumed: () => void
  readonly activity?: ReturnType<typeof makeActivityTracker>
}) {
  const pollInterval = Duration.millis(quietPollMs(options.quietAfterMs))
  let since = yield* Clock.currentTimeMillis
  const initial = yield* options.poll(true, since)
  options.activity?.reset(initial.family)
  let reported = false
  while (options.active()) {
    yield* Effect.sleep(pollInterval)
    if (!options.active()) return
    const now = yield* Clock.currentTimeMillis
    const current = yield* options.poll(false, now)
    if (current.outputChanged) {
      since = now
      options.activity?.reset(current.family)
      if (!reported) continue
      reported = false
      options.onResumed()
    } else {
      if (current.family !== undefined) options.activity?.record(current.family)
      if (!reported && now - since >= options.quietAfterMs) {
        reported = true
        options.onQuiet(since)
      }
    }
  }
})

export interface QuietNotice {
  readonly taskId: string
  readonly since: number
  readonly reach: 'model' | 'user'
}

export type QuietEntry = readonly [AttemptId, QuietNotice]

export const makeQuietLedger = () => {
  const held = new Map<AttemptId, QuietNotice>()
  const reserved = new Map<AttemptId, QuietNotice>()
  const consumed = new Set<AttemptId>()
  const sending = new Set<AttemptId>()
  const isReserved = (id: AttemptId, notice: QuietNotice): boolean => reserved.get(id) === notice
  const restore = (id: AttemptId, notice: QuietNotice): void => {
    if (!isReserved(id, notice)) return
    reserved.delete(id)
    held.set(id, notice)
  }
  const acknowledge = (id: AttemptId, notice: QuietNotice, reached: boolean): void => {
    sending.delete(id)
    if (!reached) {
      restore(id, notice)
      return
    }
    if (isReserved(id, notice)) reserved.delete(id)
    consumed.add(id)
    const later = held.get(id)
    if (later?.reach === 'model') held.set(id, { ...later, reach: 'user' })
  }
  const reserve = (id: AttemptId, notice: QuietNotice): void => {
    if (held.get(id) === notice) held.delete(id)
    reserved.set(id, notice)
  }
  return {
    quiet: (id: AttemptId, taskId: string, since: number): QuietNotice => {
      const notice: QuietNotice = { taskId, since, reach: consumed.has(id) ? 'user' : 'model' }
      reserved.delete(id)
      held.set(id, notice)
      return notice
    },
    invalidate: (id: AttemptId): void => {
      held.delete(id)
      reserved.delete(id)
    },
    clear: (): void => {
      held.clear()
      reserved.clear()
      sending.clear()
    },
    reset: (): void => {
      held.clear()
      reserved.clear()
      consumed.clear()
      sending.clear()
    },
    held: (): readonly QuietEntry[] => [...held],
    forModel: (id: AttemptId): QuietNotice | undefined => {
      const notice = held.get(id)
      return notice?.reach === 'model' && !consumed.has(id) && !sending.has(id) ? notice : undefined
    },
    reserve,
    takeForRun: (): readonly QuietEntry[] => {
      const taken: QuietEntry[] = []
      for (const [id, notice] of held) {
        if (notice.reach === 'model' && sending.has(id)) continue
        held.delete(id)
        if (notice.reach === 'model' && !consumed.has(id)) taken.push([id, notice])
      }
      for (const [id, notice] of taken) reserve(id, notice)
      return taken
    },
    takeForBoundary: (): readonly QuietEntry[] => {
      const taken: QuietEntry[] = []
      for (const [id, notice] of held)
        if (notice.reach === 'model' && !consumed.has(id) && !sending.has(id))
          taken.push([id, notice])
      for (const [id, notice] of taken) reserve(id, notice)
      return taken
    },
    isReserved,
    include: (id: AttemptId, notice: QuietNotice): boolean => {
      if (!isReserved(id, notice)) return false
      reserved.delete(id)
      consumed.add(id)
      return true
    },
    begin: (id: AttemptId): void => {
      sending.add(id)
    },
    acknowledge,
    release: (id: AttemptId, notice: QuietNotice): void => {
      if (isReserved(id, notice)) reserved.delete(id)
    },
    restore,
  }
}

export type QuietLedger = ReturnType<typeof makeQuietLedger>
