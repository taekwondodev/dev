import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { errorText } from '../error-text.ts'

export const BINARY_FRAME_FLAG = 0x8000_0000
export const BINARY_HEADER_SIZE = 9
export const MAX_FRAME_PAYLOAD_SIZE = 16 * 1024 * 1024
export const BINARY_TAG_STDOUT = 1
export const BINARY_TAG_STDERR = 2
export const BINARY_TAG_STDIN = 3
export const BINARY_TAG_STDIN_EOF = 4

export interface TecaDoctorCheck {
  readonly name: string
  readonly status: 'ok' | 'warn' | 'fail'
  readonly summary: string
  readonly hint?: string
}

export interface TecaDoctorReport {
  readonly checks: readonly TecaDoctorCheck[]
  readonly passed: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isDoctorStatus = (value: unknown): value is TecaDoctorCheck['status'] =>
  value === 'ok' || value === 'warn' || value === 'fail'

export const parseTecaDoctorJson = (raw: string): TecaDoctorReport | undefined => {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!isRecord(parsed) || typeof parsed.passed !== 'boolean' || !Array.isArray(parsed.checks))
      return undefined
    const checks: TecaDoctorCheck[] = []
    for (const entry of parsed.checks) {
      if (
        !isRecord(entry) ||
        typeof entry.name !== 'string' ||
        !isDoctorStatus(entry.status) ||
        typeof entry.summary !== 'string'
      )
        return undefined
      const hint =
        typeof entry.hint === 'string' && entry.hint.trim() !== '' ? entry.hint.trim() : undefined
      checks.push({
        name: entry.name,
        status: entry.status,
        summary: entry.summary,
        ...(hint === undefined ? {} : { hint }),
      })
    }
    return { checks, passed: parsed.passed }
  } catch {
    return undefined
  }
}

export const TECA_PROTOCOL_VERSION = 'teca-rpc/1'
export const TECA_IOS_SIMULATOR_GUIDANCE =
  'For iOS Simulator runs, wrap commands with `teca-sim run -- <cmd>` (exports `TECA_SIM_UDID`; add `--shared` for concurrent tests) and use `teca-sim build -- <xcodebuild args>` for cached Xcode builds.'

export type TecaErrorCode =
  | 'unsafe_workspace_root'
  | 'missing_image'
  | 'vm_cap_busy'
  | 'build_running'
  | 'invalid_workspace'
  | 'snapshot_incompatible'
  | 'policy_violation'
  | 'invalid_usage'
  | 'timeout'
  | 'session_not_found'
  | 'session_exists'
  | 'guest_unreachable'
  | 'vm_error'
  | 'io_error'
  | 'unsupported_format'
  | 'build_failed'
  | 'rpc_error'
  | 'internal_error'
  | 'disconnected'
  | 'unknown'

export interface TecaDiscoveredPort {
  readonly port: number
  readonly pid?: number
  readonly command?: string
  readonly address?: string
  readonly execRequestId?: number
}

export interface TecaDiscoverPortsParams {
  readonly execRequestIds?: readonly number[]
  readonly includeUnattributed?: boolean
}

export interface TecaExposePortParams {
  readonly guestPort: number
  readonly hostPort?: number
  readonly fallbackEphemeral?: boolean
  readonly execRequestId?: number
  readonly bindToClient?: boolean
}

export interface TecaExposedPort {
  readonly guestPort: number
  readonly hostPort: number
  readonly url: string
  readonly execRequestId?: number
  readonly bindToClient?: boolean
}

export interface TecaUnexposePortParams {
  readonly hostPort?: number
  readonly guestPort?: number
}

export class TecaError extends Error {
  readonly disconnected: boolean
  readonly code: TecaErrorCode
  readonly recoverable: boolean

  constructor(
    message: string,
    options?: {
      readonly cause?: unknown
      readonly disconnected?: boolean
      readonly code?: TecaErrorCode
      readonly recoverable?: boolean
    }
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'TecaError'
    this.disconnected = options?.disconnected ?? options?.code === 'disconnected'
    this.code = options?.code ?? (this.disconnected ? 'disconnected' : 'unknown')
    this.recoverable = options?.recoverable ?? this.disconnected
  }
}

const KNOWN_ERROR_CODES = new Set<string>([
  'unsafe_workspace_root',
  'missing_image',
  'vm_cap_busy',
  'build_running',
  'invalid_workspace',
  'snapshot_incompatible',
  'policy_violation',
  'invalid_usage',
  'timeout',
  'session_not_found',
  'session_exists',
  'guest_unreachable',
  'vm_error',
  'io_error',
  'unsupported_format',
  'build_failed',
  'rpc_error',
  'internal_error',
  'disconnected',
  'unknown',
])

const isKnownErrorCode = (value: unknown): value is TecaErrorCode =>
  typeof value === 'string' && KNOWN_ERROR_CODES.has(value)

export interface ParsedTecaUpError {
  readonly code: TecaErrorCode
  readonly message: string
  readonly recovery?: string
  readonly recoverable: boolean
}

export const parseTecaUpErrorJson = (
  stdout: string,
  stderr: string
): ParsedTecaUpError | undefined => {
  for (const raw of [stderr, stdout]) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start === -1 || end <= start) continue
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1))
      if (!isRecord(parsed) || !isRecord(parsed.error)) continue
      const err = parsed.error
      const message = typeof err.message === 'string' ? err.message.trim() : ''
      if (message === '') continue
      const code: TecaErrorCode = isKnownErrorCode(err.code) ? err.code : 'unknown'
      const recovery =
        typeof err.recovery === 'string' && err.recovery.trim() !== ''
          ? err.recovery.trim()
          : undefined
      const recoverable =
        typeof err.recoverable === 'boolean' ? err.recoverable : code === 'disconnected'
      return {
        code,
        message,
        ...(recovery === undefined ? {} : { recovery }),
        recoverable,
      }
    } catch {
      continue
    }
  }
  return undefined
}

export const formatTecaFailure = (
  cause: string,
  recovery: string,
  options?: { readonly code?: TecaErrorCode; readonly recoverable?: boolean }
): TecaError => {
  const cleanCause = cause.trim().replace(/\.+$/, '')
  const cleanRecovery = recovery.trim().replace(/\.+$/, '')
  const includeRecovery =
    cleanRecovery !== '' && !cleanCause.toLowerCase().includes(cleanRecovery.toLowerCase())
  const recoveryPart = includeRecovery ? ` ${cleanRecovery}.` : ''
  const noSandboxPart =
    options?.code === 'build_running'
      ? ''
      : ' Pass --yolo (or set DEV_YOLO=1) to run commands directly on the host.'
  return new TecaError(
    `teca sandbox failed: ${cleanCause}.${recoveryPart}${noSandboxPart}`,
    options
  )
}

const isValidPort = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535

const extractPortsArray = (value: unknown): readonly unknown[] | undefined => {
  if (Array.isArray(value)) return value as readonly unknown[]
  if (isRecord(value) && Array.isArray(value.ports)) return value.ports as readonly unknown[]
  return undefined
}

export const parseDiscoveredPorts = (value: unknown): readonly TecaDiscoveredPort[] | undefined => {
  const list = extractPortsArray(value)
  if (list === undefined) return undefined
  const ports: TecaDiscoveredPort[] = []
  for (const item of list) {
    if (!isRecord(item) || !isValidPort(item.port)) continue
    ports.push({
      port: item.port,
      ...(typeof item.pid === 'number' && Number.isInteger(item.pid) ? { pid: item.pid } : {}),
      ...(typeof item.command === 'string' ? { command: item.command } : {}),
      ...(typeof item.address === 'string' ? { address: item.address } : {}),
      ...(typeof item.execRequestId === 'number' ? { execRequestId: item.execRequestId } : {}),
    })
  }
  return ports
}

export const parseExposedPort = (value: unknown): TecaExposedPort | undefined => {
  if (!isRecord(value) || !isValidPort(value.guestPort) || !isValidPort(value.hostPort))
    return undefined
  const url =
    typeof value.url === 'string' && value.url.trim() !== ''
      ? value.url.trim()
      : `http://127.0.0.1:${value.hostPort}`
  return {
    guestPort: value.guestPort,
    hostPort: value.hostPort,
    url,
    ...(typeof value.execRequestId === 'number' ? { execRequestId: value.execRequestId } : {}),
    ...(typeof value.bindToClient === 'boolean' ? { bindToClient: value.bindToClient } : {}),
  }
}

export const parseExposedPorts = (value: unknown): readonly TecaExposedPort[] | undefined => {
  const list = extractPortsArray(value)
  if (list === undefined) return undefined
  const ports: TecaExposedPort[] = []
  for (const item of list) {
    const parsed = parseExposedPort(item)
    if (parsed !== undefined) ports.push(parsed)
  }
  return ports
}

export const encodeJsonFrame = (value: unknown): Buffer => {
  const payload = Buffer.from(JSON.stringify(value), 'utf8')
  if (payload.length === 0 || payload.length > MAX_FRAME_PAYLOAD_SIZE)
    throw new TecaError(`teca frame payload size out of bounds: ${payload.length}`)
  const frame = Buffer.allocUnsafe(4 + payload.length)
  frame.writeUInt32BE(payload.length, 0)
  payload.copy(frame, 4)
  return frame
}

export const encodeBinaryFrame = (tag: number, requestId: number, data: Buffer): Buffer => {
  const payloadLength = BINARY_HEADER_SIZE + data.length
  if (payloadLength > MAX_FRAME_PAYLOAD_SIZE)
    throw new TecaError(`teca binary frame size out of bounds: ${payloadLength}`)
  const frame = Buffer.allocUnsafe(4 + payloadLength)
  frame.writeUInt32BE((payloadLength | BINARY_FRAME_FLAG) >>> 0, 0)
  frame.writeUInt8(tag, 4)
  frame.writeBigUInt64BE(BigInt(requestId), 5)
  if (data.length > 0) data.copy(frame, 13)
  return frame
}

export type DecodedFrame =
  | { readonly kind: 'json'; readonly value: unknown }
  | {
      readonly kind: 'binary'
      readonly tag: number
      readonly requestId: number
      readonly data: Buffer
    }

export class TecaFrameDecoder {
  private buffer: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): DecodedFrame[] {
    if (chunk.length === 0) return []
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    const frames: DecodedFrame[] = []
    let offset = 0
    while (this.buffer.length - offset >= 4) {
      const header = this.buffer.readUInt32BE(offset)
      const isBinary = (header & BINARY_FRAME_FLAG) !== 0
      const length = (header & ~BINARY_FRAME_FLAG) >>> 0
      if (isBinary) {
        if (length < BINARY_HEADER_SIZE || length > MAX_FRAME_PAYLOAD_SIZE)
          throw new TecaError(`Invalid teca binary frame length: ${length}`)
      } else if (length === 0 || length > MAX_FRAME_PAYLOAD_SIZE) {
        throw new TecaError(`Invalid teca JSON frame length: ${length}`)
      }
      if (this.buffer.length - offset < 4 + length) break
      const payload = this.buffer.subarray(offset + 4, offset + 4 + length)
      offset += 4 + length
      if (isBinary) {
        const tag = payload.readUInt8(0)
        const requestId = Number(payload.readBigUInt64BE(1))
        frames.push({
          kind: 'binary',
          tag,
          requestId,
          data: payload.subarray(BINARY_HEADER_SIZE),
        })
      } else {
        let parsed: unknown
        try {
          parsed = JSON.parse(payload.toString('utf8'))
        } catch (cause) {
          throw new TecaError(`Invalid JSON from teca socket: ${errorText(cause)}`, { cause })
        }
        frames.push({ kind: 'json', value: parsed })
      }
    }
    this.buffer = offset === 0 ? this.buffer : this.buffer.subarray(offset)
    return frames
  }
}

const isAppleMarker = (entry: string): boolean =>
  entry === 'Package.swift' || entry.endsWith('.xcodeproj') || entry.endsWith('.xcworkspace')

export const hasAppleProjectMarkers = (cwd: string): boolean => {
  try {
    const entries = readdirSync(cwd)
    if (entries.some(isAppleMarker)) return true
    for (const sub of ['ios', 'macos']) {
      if (!entries.includes(sub)) continue
      try {
        if (readdirSync(join(cwd, sub)).some(isAppleMarker)) return true
      } catch {}
    }
    return false
  } catch (cause) {
    const code =
      typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
    if (code === 'ENOENT' || code === 'EACCES') return false
    return false
  }
}
