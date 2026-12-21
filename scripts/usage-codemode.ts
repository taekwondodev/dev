import * as HashMap from 'effect/HashMap'
import * as Option from 'effect/Option'
import { type Entry, type SessionRecord, walkBranches } from './usage-sessions.ts'

export interface RequestedRange {
  readonly start: number
  readonly end: number | null
}

export interface ReadRequests {
  readonly requests: number
  readonly repeated: number
  readonly unknown: number
}

export const NO_READ_REQUESTS: ReadRequests = { requests: 0, repeated: 0, unknown: 0 }

export const requestedRange = (
  range: { readonly offset: number | undefined; readonly limit: number | undefined } | 'undecodable'
): RequestedRange | undefined => {
  if (range === 'undecodable') return undefined
  const { offset, limit } = range
  if (offset !== undefined && !Number.isInteger(offset)) return undefined
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) return undefined
  const start = offset === undefined || offset < 1 ? 1 : offset
  return { start, end: limit === undefined ? null : start + limit - 1 }
}

type Requested = HashMap.HashMap<string, readonly RequestedRange[]>

const overlaps = (one: RequestedRange, other: RequestedRange) =>
  one.start <= (other.end ?? Infinity) && other.start <= (one.end ?? Infinity)

const readRequestsOf = (
  earlier: Requested,
  entry: Entry
): { readonly requested: Requested; readonly reads: ReadRequests } => {
  if (entry.kind !== 'result' || typeof entry.nestedCalls === 'string')
    return { requested: earlier, reads: NO_READ_REQUESTS }
  let requested = earlier
  const reads = { requests: 0, repeated: 0, unknown: 0 }
  for (const { name, input } of entry.nestedCalls.calls) {
    if (name !== 'read') continue
    const range = input.kind === 'read' ? requestedRange(input.range) : undefined
    if (input.kind !== 'read' || input.range === 'undecodable' || range === undefined) {
      reads.unknown++
      continue
    }
    reads.requests++
    if (input.range.limit === 0) continue
    const known = Option.getOrElse(
      HashMap.get(requested, input.path),
      (): readonly RequestedRange[] => []
    )
    if (known.some(other => overlaps(range, other))) reads.repeated++
    requested = HashMap.set(requested, input.path, [...known, range])
  }
  return { requested, reads }
}

export const codemodeReadRequests = (session: SessionRecord): ReadonlyMap<Entry, ReadRequests> => {
  const reads = new Map<Entry, ReadRequests>()
  walkBranches(
    session,
    HashMap.empty<string, readonly RequestedRange[]>(),
    (earlier, ancestor) => readRequestsOf(earlier, ancestor).requested,
    (earlier, entry) => {
      if (entry.kind === 'result' && entry.tool === 'codemode')
        reads.set(entry, readRequestsOf(earlier, entry).reads)
    }
  )
  return reads
}
