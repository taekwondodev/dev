import type { ChildProcess } from 'node:child_process'
import { Writable } from 'node:stream'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { errorText } from './error-text.ts'
import { native, type ProcessFamilyInspection } from './native.ts'

export interface ProcessObservation {
  readonly pid: number
  readonly parent: number
  readonly group: number
  readonly birth: string | undefined
}

const sameIdentity = (left: ProcessObservation, right: ProcessObservation): boolean =>
  left.pid === right.pid &&
  left.birth !== undefined &&
  right.birth !== undefined &&
  left.birth === right.birth

export const ownedProcesses = (
  table: readonly ProcessObservation[],
  pid: number | undefined,
  known: readonly ProcessObservation[],
  rootIdentity?: ProcessObservation
): readonly ProcessObservation[] => {
  if (pid === undefined) return []
  const live = new Map<number, ProcessObservation>()
  const children = new Map<number, ProcessObservation[]>()
  for (const item of table) {
    if (!live.has(item.pid)) live.set(item.pid, item)
    const siblings = children.get(item.parent)
    if (siblings === undefined) children.set(item.parent, [item])
    else siblings.push(item)
  }
  const rememberedRoot = rootIdentity ?? known.find(item => item.pid === pid)
  const currentRoot = live.get(pid)
  const selected = new Map<number, ProcessObservation>()
  const blocked = new Set<number>()
  for (const item of known) {
    const current = live.get(item.pid)
    if (current === undefined) continue
    if (sameIdentity(current, item)) selected.set(item.pid, item)
    else blocked.add(item.pid)
  }
  const rootMatches =
    currentRoot !== undefined &&
    (rememberedRoot === undefined
      ? currentRoot.birth !== undefined
      : sameIdentity(rememberedRoot, currentRoot) ||
        (rememberedRoot.birth === undefined && currentRoot.birth !== undefined))
  let group: number | undefined
  if (rootMatches) {
    if (!blocked.has(currentRoot.pid)) selected.set(currentRoot.pid, currentRoot)
    ;({ group } = currentRoot)
  } else if (
    currentRoot === undefined &&
    rememberedRoot !== undefined &&
    rememberedRoot.birth !== undefined
  )
    ({ group } = rememberedRoot)
  if (group !== undefined)
    for (const item of table) {
      if (item.group === group && !blocked.has(item.pid) && !selected.has(item.pid))
        selected.set(item.pid, item)
    }
  const frontier = [...selected.keys()]
  for (const parent of frontier) {
    for (const item of children.get(parent) ?? []) {
      if (blocked.has(item.pid) || selected.has(item.pid)) continue
      selected.set(item.pid, item)
      frontier.push(item.pid)
    }
  }
  return table.filter(item => selected.get(item.pid)?.birth === item.birth)
}

export const processGateScript = 'IFS= read -r _ <&3 || exit 125; exec 3<&-; exec /bin/bash -c "$1"'

export const killProcessGroup = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-pid, signal)
  } catch {}
}

export const signalProcessTree = (
  items: readonly ProcessObservation[],
  signal: NodeJS.Signals
): string | undefined => {
  const signalled = new Set<number>()
  const failures: string[] = []
  for (const item of items.toReversed()) {
    if (signalled.has(item.pid)) continue
    signalled.add(item.pid)
    try {
      process.kill(item.pid, signal)
    } catch (cause) {
      if (!(cause instanceof Error) || !('code' in cause) || cause.code !== 'ESRCH') {
        failures.push(`${item.pid}: ${errorText(cause)}`)
      }
    }
  }
  return failures.length === 0 ? undefined : failures.join('; ')
}

export const processGate = (child: ChildProcess): Writable => {
  const [, , , descriptor] = child.stdio
  if (!(descriptor instanceof Writable))
    throw new Error('Dev cannot start the process: its start signal is unavailable')
  descriptor.on('error', () => undefined)
  return descriptor
}

export type ObservedProcess = ProcessObservation & { readonly birth: string }

export const familySignature = (processes: readonly ProcessObservation[]): string =>
  processes.map(item => `${item.pid}:${item.parent}:${item.group}:${item.birth ?? ''}`).join('|')

export const rootIdentityReused = (
  table: readonly ProcessObservation[],
  root: ProcessObservation | undefined,
  exited: boolean
): boolean =>
  root !== undefined &&
  table.some(
    item => item.pid === root.pid && (root.birth === undefined ? exited : item.birth !== root.birth)
  )

export class ProcessObservationLost extends Schema.TaggedError<
  ProcessObservationLost,
  { readonly brand: unique symbol }
>()('ProcessObservationLost', { message: Schema.String }) {}

export const transientRetry = { times: 4, schedule: Schedule.spaced(Duration.millis(250)) }

const PROCESS_COLUMNS = 5
const KNOWN_COLUMNS = 5
const BIRTH_PATTERN = /^(0|[1-9][0-9]*)\.([0-9]{6})$/

const formatBirth = (seconds: number, microseconds: number): string =>
  `${seconds}.${String(microseconds).padStart(6, '0')}`

const decodeRow = (rows: Float64Array, offset: number): ObservedProcess => ({
  pid: rows[offset] ?? 0,
  parent: rows[offset + 1] ?? 0,
  group: rows[offset + 2] ?? 0,
  birth: formatBirth(rows[offset + 3] ?? 0, rows[offset + 4] ?? 0),
})

const decodeRows = (rows: Float64Array): ObservedProcess[] => {
  const table: ObservedProcess[] = []
  for (let index = 0; index + PROCESS_COLUMNS <= rows.length; index += PROCESS_COLUMNS)
    table.push(decodeRow(rows, index))
  return table
}

const parseBirth = (birth: string | undefined): readonly [number, number, number] => {
  if (birth === undefined) return [0, 0, 0]
  const match = BIRTH_PATTERN.exec(birth)
  if (match === null) return [Number.NaN, Number.NaN, 1]
  const sec = Number(match[1])
  const usec = Number(match[2])
  return Number.isSafeInteger(sec) && Number.isSafeInteger(usec)
    ? [sec, usec, 1]
    : [Number.NaN, Number.NaN, 1]
}

const writePackedRow = (target: Float64Array, offset: number, item: ProcessObservation): void => {
  const [sec, usec, hasBirth] = parseBirth(item.birth)
  target[offset] = item.pid
  target[offset + 1] = item.group
  target[offset + 2] = sec
  target[offset + 3] = usec
  target[offset + 4] = hasBirth
}

const packKnown = (known: readonly ProcessObservation[]): Float64Array => {
  const packed = new Float64Array(known.length * KNOWN_COLUMNS)
  for (let index = 0; index < known.length; index += 1) {
    const item = known[index]
    if (item !== undefined) writePackedRow(packed, index * KNOWN_COLUMNS, item)
  }
  return packed
}

const packProcess = (item: ProcessObservation): Float64Array => packKnown([item])

export const processInfo = (
  pid: number
): Effect.Effect<ObservedProcess | undefined, ProcessObservationLost> =>
  Effect.try({
    try: () => {
      const row = native().processInfo(pid)
      return row === null || row.length < PROCESS_COLUMNS ? undefined : decodeRow(row, 0)
    },
    catch: cause =>
      new ProcessObservationLost({
        message: `The process table could not be read: ${errorText(cause)}`,
      }),
  })

export const processTable: Effect.Effect<ObservedProcess[], ProcessObservationLost> = Effect.try({
  try: () => decodeRows(native().processTable()),
  catch: cause =>
    new ProcessObservationLost({
      message: `The process table could not be read: ${errorText(cause)}`,
    }),
})

export interface TrackedFamily {
  readonly pid: number | undefined
  readonly root: ProcessObservation | undefined
  readonly known: readonly ProcessObservation[]
  readonly reported: string | undefined
}

export type OwnedFamilyRead =
  | { readonly reused: true }
  | { readonly reused: false; readonly processes: readonly ObservedProcess[] }

export const readOwnedFamily = (
  family: Pick<TrackedFamily, 'pid' | 'root' | 'known'>,
  options: { readonly rootExited: boolean }
): Effect.Effect<OwnedFamilyRead, ProcessObservationLost> => {
  if (family.pid === undefined) {
    if (family.root === undefined) return Effect.succeed({ reused: false, processes: [] })
    const { root } = family
    return processInfo(root.pid).pipe(
      Effect.map(current =>
        current !== undefined &&
        (root.birth === undefined ? options.rootExited : current.birth !== root.birth)
          ? ({ reused: true } as const)
          : ({ reused: false, processes: [] } as const)
      )
    )
  }
  const { pid } = family
  return Effect.try({
    try: () => {
      const rows = native().ownedProcessFamily(
        pid,
        family.root === undefined ? null : packProcess(family.root),
        options.rootExited,
        packKnown(family.known)
      )
      return rows === null
        ? ({ reused: true } as const)
        : ({ reused: false, processes: decodeRows(rows) } as const)
    },
    catch: cause =>
      new ProcessObservationLost({
        message: `The process table could not be read: ${errorText(cause)}`,
      }),
  })
}

export const observeFamily = Effect.fnUntraced(function* <E>(
  family: TrackedFamily,
  options: {
    readonly rootExited: boolean
    readonly report: (processes: readonly ObservedProcess[]) => Effect.Effect<void, E>
  }
): Effect.fn.Return<TrackedFamily, ProcessObservationLost | E> {
  if (family.pid === undefined) {
    if (family.root !== undefined) {
      const current = yield* processInfo(family.root.pid)
      if (
        current !== undefined &&
        (family.root.birth === undefined ? options.rootExited : current.birth !== family.root.birth)
      )
        return yield* new ProcessObservationLost({
          message: 'The process ID was reused; dev cannot confirm the processes stopped',
        })
    }
    const signature = familySignature([])
    if (signature !== family.reported) yield* options.report([]).pipe(Effect.retry(transientRetry))
    return { ...family, known: [], reported: signature }
  }
  const { pid } = family
  const rows = yield* Effect.try({
    try: () =>
      native().ownedProcessFamily(
        pid,
        family.root === undefined ? null : packProcess(family.root),
        options.rootExited,
        packKnown(family.known)
      ),
    catch: cause =>
      new ProcessObservationLost({
        message: `The process table could not be read: ${errorText(cause)}`,
      }),
  })
  if (rows === null)
    return yield* new ProcessObservationLost({
      message: 'The process ID was reused; dev cannot confirm the processes stopped',
    })
  const processes = decodeRows(rows)
  const signature = familySignature(processes)
  if (signature !== family.reported)
    yield* options.report(processes).pipe(Effect.retry(transientRetry))
  return { ...family, known: processes, reported: signature }
})

export type {
  ObservedFamilyProcess,
  ObservedOutputFile,
  ProcessFamilyInspection,
} from './native.ts'

export const inspectFamily = (
  family: Pick<TrackedFamily, 'pid' | 'root' | 'known'>,
  options: { readonly rootExited: boolean }
): Effect.Effect<ProcessFamilyInspection, ProcessObservationLost> => {
  const { pid } = family
  if (pid === undefined)
    return Effect.succeed({ processes: [], outputFiles: [] } satisfies ProcessFamilyInspection)
  return Effect.try({
    try: () =>
      native().inspectProcessFamily(
        pid,
        family.root === undefined ? null : packProcess(family.root),
        options.rootExited,
        packKnown(family.known)
      ),
    catch: cause =>
      new ProcessObservationLost({
        message: `The process family could not be inspected: ${errorText(cause)}`,
      }),
  }).pipe(
    Effect.filterOrFail(
      (inspection): inspection is ProcessFamilyInspection => inspection !== null,
      () =>
        new ProcessObservationLost({
          message: 'The process ID was reused; dev cannot confirm the processes stopped',
        })
    )
  )
}
