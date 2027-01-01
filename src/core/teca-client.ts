import { spawn } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { delimiter, join, resolve } from 'node:path'
import { errorText } from './error-text.ts'

export const BINARY_FRAME_FLAG = 0x8000_0000
export const BINARY_HEADER_SIZE = 9
export const MAX_FRAME_PAYLOAD_SIZE = 16 * 1024 * 1024
export const DEFAULT_IDLE_TIMEOUT_SECONDS = 300
export const TECA_BIN_FALLBACK =
  '/Users/taekwondodev/Developer/teca/.build/out/Products/Release/teca'

export const BINARY_TAG_STDOUT = 1
export const BINARY_TAG_STDERR = 2
export const BINARY_TAG_STDIN = 3
export const BINARY_TAG_STDIN_EOF = 4

export interface TecaUpResult {
  readonly session: string
  readonly socketPath: string
  readonly workspace: string
  readonly guestWorkspace: string
  readonly image: string
  readonly memoryGB: number
  readonly cpuCount: number
  readonly pid: number
  readonly outcome: string
  readonly idleTimeoutSeconds: number
  readonly boundWorktrees: number
}

export interface TecaPingResult {
  readonly version: string
  readonly pid: number
  readonly uid: number
  readonly capabilities?: readonly string[]
}

export interface TecaExecParams {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
  readonly network?: boolean
  readonly allowDomains?: readonly string[]
  readonly stdin?: boolean
  readonly tty?: boolean
  readonly noSync?: boolean
  readonly workspace?: string
  readonly binaryOutput?: boolean
  readonly dirtyPaths?: readonly string[]
}

export interface TecaExecResult {
  readonly exitCode: number
  readonly signal?: number
  readonly durationMs: number
  readonly timedOut: boolean
  readonly cancelled: boolean
}

export interface TecaAttachWorktreeResult {
  readonly workspace: string
  readonly guestPath: string
  readonly targetPath?: string
  readonly gitDir?: string
  readonly gitCommonDir?: string
  readonly isPrimary: boolean
  readonly durationMs: number
}

export interface TecaDetachWorktreeResult {
  readonly workspace: string
  readonly detached: boolean
  readonly reason?: string
}

export interface TecaExecHandlers {
  readonly onStdout?: (chunk: Buffer) => void
  readonly onStderr?: (chunk: Buffer) => void
  readonly signal?: AbortSignal
}

export interface TecaSession {
  readonly primaryWorkspace: string
  readonly startPrewarm: () => void
  readonly ensureReady: () => Promise<TecaUpResult>
  readonly exec: (params: TecaExecParams, handlers?: TecaExecHandlers) => Promise<TecaExecResult>
  readonly attachWorktree: (workspace: string) => Promise<TecaAttachWorktreeResult>
  readonly detachWorktree: (workspace: string, force?: boolean) => Promise<TecaDetachWorktreeResult>
  readonly status: () => Promise<unknown>
  readonly close: () => Promise<void>
}

export class TecaError extends Error {
  readonly disconnected: boolean

  constructor(
    message: string,
    options?: { readonly cause?: unknown; readonly disconnected?: boolean }
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'TecaError'
    this.disconnected = options?.disconnected ?? false
  }
}

export const formatTecaFailure = (cause: string, recovery: string): TecaError =>
  new TecaError(
    `teca sandbox failed: ${cause}. ${recovery} Pass --no-sandbox (or set DEV_NO_SANDBOX=1) to run commands directly on the host.`
  )

const isExecutable = (candidate: string): boolean => {
  try {
    accessSync(candidate, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export const resolveTecaBin = (
  env: NodeJS.ProcessEnv = process.env,
  fallbackPath: string = TECA_BIN_FALLBACK
): string => {
  const explicit = env.TECA_BIN?.trim()
  if (explicit !== undefined && explicit !== '') {
    if (isExecutable(explicit)) return explicit
    throw formatTecaFailure(
      `TECA_BIN="${explicit}" is not executable`,
      'Fix TECA_BIN or ensure teca is installed and executable.'
    )
  }
  const pathValue = env.PATH ?? ''
  for (const dir of pathValue.split(delimiter)) {
    if (dir === '') continue
    const candidate = join(dir, 'teca')
    if (isExecutable(candidate)) return candidate
  }
  if (isExecutable(fallbackPath)) return fallbackPath
  throw formatTecaFailure(
    'could not find an executable teca binary on PATH or at the default build path',
    `Install teca on PATH or set TECA_BIN (checked ${fallbackPath}).`
  )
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

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly onStdout?: (chunk: Buffer) => void
  readonly onStderr?: (chunk: Buffer) => void
  hasOutput?: boolean
}

interface RpcResponseShape {
  readonly id?: unknown
  readonly result?: unknown
  readonly error?: { readonly code?: number; readonly message?: string }
  readonly method?: unknown
  readonly params?: unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

class TecaConnection {
  private readonly socket: Socket
  private readonly onDisconnect: () => void
  private readonly decoder = new TecaFrameDecoder()
  private readonly pending = new Map<number, PendingRequest>()
  private nextId = 1
  private closed = false
  private closeError: TecaError | undefined
  supportsBinaryStream = false

  constructor(socket: Socket, onDisconnect: () => void) {
    this.socket = socket
    this.onDisconnect = onDisconnect
    socket.on('data', (chunk: Buffer | string) => {
      try {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        const frames = this.decoder.push(bytes)
        for (const frame of frames) this.handleFrame(frame)
      } catch (cause) {
        const error =
          cause instanceof TecaError
            ? cause
            : new TecaError(errorText(cause), { cause, disconnected: true })
        this.failAll(error)
        socket.destroy()
      }
    })
    socket.on('error', cause => {
      this.failAll(
        new TecaError(`teca socket error: ${errorText(cause)}`, { cause, disconnected: true })
      )
    })
    socket.on('close', () => {
      this.failAll(new TecaError('teca session socket closed unexpectedly', { disconnected: true }))
    })
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed
  }

  private failAll(error: TecaError): void {
    if (this.closed) return
    this.closed = true
    this.closeError = error
    this.onDisconnect()
    for (const entry of this.pending.values()) entry.reject(error)
    this.pending.clear()
  }

  private handleFrame(frame: DecodedFrame): void {
    if (frame.kind === 'binary') {
      const entry = this.pending.get(frame.requestId)
      if (entry === undefined) return
      entry.hasOutput = true
      if (frame.tag === BINARY_TAG_STDOUT) entry.onStdout?.(frame.data)
      else if (frame.tag === BINARY_TAG_STDERR) entry.onStderr?.(frame.data)
      return
    }
    if (!isRecord(frame.value)) return
    const msg = frame.value as RpcResponseShape
    if (typeof msg.method === 'string' && msg.id === undefined) {
      if (msg.method === 'exec.output' && isRecord(msg.params)) {
        const { requestId, stream, data } = msg.params
        if (typeof requestId === 'number' && typeof data === 'string') {
          const entry = this.pending.get(requestId)
          if (entry !== undefined) {
            entry.hasOutput = true
            const bytes = Buffer.from(data, 'base64')
            if (stream === 'stdout') entry.onStdout?.(bytes)
            else if (stream === 'stderr') entry.onStderr?.(bytes)
          }
        }
      }
      return
    }
    if (typeof msg.id !== 'number') return
    const entry = this.pending.get(msg.id)
    if (entry === undefined) return
    this.pending.delete(msg.id)
    if (msg.error === undefined) {
      entry.resolve(msg.result)
    } else {
      const message = typeof msg.error.message === 'string' ? msg.error.message : 'teca RPC error'
      entry.reject(new TecaError(message))
    }
  }

  notify(method: string, params: unknown): void {
    if (!this.isOpen) return
    this.socket.write(encodeJsonFrame({ jsonrpc: '2.0', method, params }))
  }

  request(
    method: string,
    params: unknown,
    handlers?: {
      readonly onStdout?: (chunk: Buffer) => void
      readonly onStderr?: (chunk: Buffer) => void
      readonly signal?: AbortSignal
      readonly cancelOnAbort?: boolean
    }
  ): Promise<{ readonly result: unknown; readonly requestId: number }> {
    if (!this.isOpen)
      return Promise.reject(
        this.closeError ?? new TecaError('teca socket is not connected', { disconnected: true })
      )
    const id = this.nextId++
    return new Promise((resolveRequest, rejectRequest) => {
      let aborted = false
      const onAbort = () => {
        if (aborted) return
        aborted = true
        if (handlers?.cancelOnAbort === true) this.notify('exec.cancel', { requestId: id })
      }
      const cleanup = () => {
        handlers?.signal?.removeEventListener('abort', onAbort)
      }
      const entry: PendingRequest = {
        onStdout: handlers?.onStdout,
        onStderr: handlers?.onStderr,
        resolve: value => {
          cleanup()
          resolveRequest({ result: value, requestId: id })
        },
        reject: error => {
          cleanup()
          rejectRequest(error)
        },
      }
      this.pending.set(id, entry)
      if (handlers?.signal !== undefined) {
        if (handlers.signal.aborted) onAbort()
        else handlers.signal.addEventListener('abort', onAbort, { once: true })
      }
      try {
        this.socket.write(encodeJsonFrame({ jsonrpc: '2.0', id, method, params }))
      } catch (cause) {
        this.pending.delete(id)
        cleanup()
        rejectRequest(new TecaError(errorText(cause), { cause, disconnected: true }))
      }
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.onDisconnect()
    this.socket.end()
    this.socket.destroy()
  }
}

export const defaultRunTecaUp = (
  tecaBin: string,
  workspace: string,
  idleTimeoutSeconds: number
): Promise<TecaUpResult> =>
  new Promise((resolveUp, rejectUp) => {
    const child = spawn(
      tecaBin,
      ['up', '--json', '--idle-timeout', String(idleTimeoutSeconds), '--workspace', workspace],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    )
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
    child.once('error', cause => {
      rejectUp(
        formatTecaFailure(
          `failed to spawn ${tecaBin}: ${errorText(cause)}`,
          'Check that teca is installed and executable.'
        )
      )
    })
    child.once('close', code => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim()
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
      if (code !== 0) {
        rejectUp(
          formatTecaFailure(
            `teca up exited with code ${code ?? 'unknown'}${stderr === '' ? '' : `: ${stderr}`}`,
            'Run `teca doctor` or verify the golden VM image is built.'
          )
        )
        return
      }
      try {
        const parsed = JSON.parse(stdout) as TecaUpResult
        if (typeof parsed.socketPath !== 'string' || parsed.socketPath === '')
          throw new Error('missing socketPath in teca up --json output')
        resolveUp(parsed)
      } catch (cause) {
        rejectUp(
          formatTecaFailure(
            `invalid output from teca up --json: ${errorText(cause)}`,
            'Ensure your teca binary supports `teca up --json`.'
          )
        )
      }
    })
  })

const connectSocket = (socketPath: string): Promise<Socket> =>
  new Promise((resolveSocket, rejectSocket) => {
    const socket = createConnection(socketPath)
    const onError = (cause: Error) => {
      socket.removeListener('connect', onConnect)
      rejectSocket(
        new TecaError(`failed to connect to teca socket ${socketPath}: ${errorText(cause)}`, {
          cause,
          disconnected: true,
        })
      )
    }
    const onConnect = () => {
      socket.removeListener('error', onError)
      resolveSocket(socket)
    }
    socket.once('error', onError)
    socket.once('connect', onConnect)
  })

export interface TecaSessionOptions {
  readonly workspace: string
  readonly idleTimeoutSeconds?: number
  readonly runUp?: (
    tecaBin: string,
    workspace: string,
    idleTimeoutSeconds: number
  ) => Promise<TecaUpResult>
  readonly resolveBin?: () => string
}

export const makeTecaSession = (options: TecaSessionOptions): TecaSession => {
  const primaryWorkspace = resolve(options.workspace)
  const idleTimeoutSeconds = options.idleTimeoutSeconds ?? DEFAULT_IDLE_TIMEOUT_SECONDS
  const runUp = options.runUp ?? defaultRunTecaUp
  const resolveBin = options.resolveBin ?? (() => resolveTecaBin())

  let upResult: TecaUpResult | undefined
  let connection: TecaConnection | undefined
  let readyPromise: Promise<TecaUpResult> | undefined
  let closed = false
  const attachedSiblings = new Set<string>()
  const attachInFlight = new Map<string, Promise<TecaAttachWorktreeResult>>()
  const attachedResults = new Map<string, TecaAttachWorktreeResult>()

  const clearConnection = () => {
    connection = undefined
    readyPromise = undefined
    attachInFlight.clear()
    attachedResults.clear()
  }

  const connectAndPing = async (): Promise<TecaUpResult> => {
    const tecaBin = resolveBin()
    const info = await runUp(tecaBin, primaryWorkspace, idleTimeoutSeconds)
    const socket = await connectSocket(info.socketPath)
    const nextConnection = new TecaConnection(socket, () => {
      if (connection === nextConnection) clearConnection()
    })
    const { result } = await nextConnection.request('ping', {})
    const ping = result as TecaPingResult | undefined
    nextConnection.supportsBinaryStream = ping?.capabilities?.includes('bin-stream/1') === true
    if (closed) {
      nextConnection.close()
      throw new TecaError('teca session was closed while connecting')
    }
    upResult = info
    connection = nextConnection
    return info
  }

  const ensureReady = (): Promise<TecaUpResult> => {
    if (closed) return Promise.reject(new TecaError('teca session is closed'))
    if (connection !== undefined && connection.isOpen && upResult !== undefined)
      return Promise.resolve(upResult)
    if (readyPromise === undefined) {
      readyPromise = connectAndPing().catch((cause: unknown) => {
        readyPromise = undefined
        throw cause
      })
    }
    return readyPromise
  }

  const reattachTrackedSiblings = async (active: TecaConnection): Promise<void> => {
    for (const sibling of attachedSiblings) {
      try {
        await active.request('session.attachWorktree', { workspace: sibling })
      } catch {}
    }
  }

  const withReconnect = async <T>(
    operation: (active: TecaConnection, info: TecaUpResult) => Promise<T>,
    allowRetry: boolean
  ): Promise<T> => {
    const info = await ensureReady()
    const active = connection
    if (active === undefined || !active.isOpen) {
      clearConnection()
      const nextInfo = await ensureReady()
      const nextActive = connection
      if (nextActive === undefined)
        throw formatTecaFailure(
          'could not establish a connection to the teca session',
          'Check `teca status` and retry.'
        )
      return operation(nextActive, nextInfo)
    }
    try {
      return await operation(active, info)
    } catch (cause) {
      if (allowRetry && cause instanceof TecaError && cause.disconnected && !closed) {
        clearConnection()
        const nextInfo = await ensureReady()
        const nextActive = connection
        if (nextActive === undefined) throw cause
        await reattachTrackedSiblings(nextActive)
        return operation(nextActive, nextInfo)
      }
      throw cause
    }
  }

  return {
    primaryWorkspace,
    startPrewarm() {
      if (closed || readyPromise !== undefined || connection !== undefined) return
      void ensureReady().catch(() => undefined)
    },
    ensureReady,
    async exec(params, handlers) {
      let receivedOutput = false
      const wrappedStdout =
        handlers?.onStdout === undefined
          ? undefined
          : (chunk: Buffer) => {
              receivedOutput = true
              handlers.onStdout?.(chunk)
            }
      const wrappedStderr =
        handlers?.onStderr === undefined
          ? undefined
          : (chunk: Buffer) => {
              receivedOutput = true
              handlers.onStderr?.(chunk)
            }
      const runOnce = async (active: TecaConnection): Promise<TecaExecResult> => {
        const wireParams: TecaExecParams = {
          ...params,
          ...(active.supportsBinaryStream && params.binaryOutput !== false
            ? { binaryOutput: true }
            : {}),
        }
        const { result } = await active.request('exec', wireParams, {
          onStdout: wrappedStdout,
          onStderr: wrappedStderr,
          signal: handlers?.signal,
          cancelOnAbort: true,
        })
        return result as TecaExecResult
      }
      const info = await ensureReady()
      const active = connection
      if (active === undefined)
        throw formatTecaFailure(
          `missing active connection for ${info.session}`,
          'Retry or check `teca status`.'
        )
      try {
        return await runOnce(active)
      } catch (cause) {
        if (
          !receivedOutput &&
          cause instanceof TecaError &&
          cause.disconnected &&
          !closed &&
          handlers?.signal?.aborted !== true
        ) {
          clearConnection()
          await ensureReady()
          const nextActive = connection
          if (nextActive === undefined) throw cause
          await reattachTrackedSiblings(nextActive)
          return runOnce(nextActive)
        }
        throw cause
      }
    },
    attachWorktree(workspace) {
      const target = resolve(workspace)
      const cached = attachedResults.get(target)
      if (cached !== undefined && connection !== undefined && connection.isOpen)
        return Promise.resolve(cached)
      const existing = attachInFlight.get(target)
      if (existing !== undefined) return existing
      const promise = withReconnect(async active => {
        const response = await active.request('session.attachWorktree', { workspace: target })
        return response.result as TecaAttachWorktreeResult
      }, true)
        .then(result => {
          attachedResults.set(target, result)
          if (!result.isPrimary) attachedSiblings.add(target)
          return result
        })
        .finally(() => {
          if (attachInFlight.get(target) === promise) attachInFlight.delete(target)
        })
      attachInFlight.set(target, promise)
      return promise
    },
    async detachWorktree(workspace, force) {
      const target = resolve(workspace)
      const result = await withReconnect(async active => {
        const response = await active.request('session.detachWorktree', {
          workspace: target,
          ...(force === undefined ? {} : { force }),
        })
        return response.result as TecaDetachWorktreeResult
      }, false)
      attachedSiblings.delete(target)
      attachedResults.delete(target)
      attachInFlight.delete(target)
      return result
    },
    async status() {
      return withReconnect(async active => {
        const response = await active.request('session.status', {})
        return response.result
      }, true)
    },
    async close() {
      if (closed) return
      closed = true
      const active = connection
      if (active !== undefined && active.isOpen) {
        for (const sibling of attachedSiblings) {
          try {
            await active.request('session.detachWorktree', { workspace: sibling })
          } catch {}
        }
        attachedSiblings.clear()
        active.close()
      }
      clearConnection()
    },
  }
}
