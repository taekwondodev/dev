import { spawn } from 'node:child_process'
import { accessSync, constants as fsConstants, realpathSync, statSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { errorText } from './error-text.ts'
import { INSTALLATION_ROOT } from './installation-root.ts'
import type { ObservedFamilyProcess, ObservedOutputFile } from './native.ts'
import {
  BINARY_TAG_STDERR,
  BINARY_TAG_STDOUT,
  encodeJsonFrame,
  parseDiscoveredPorts,
  parseExposedPort,
  parseExposedPorts,
  TECA_PROTOCOL_VERSION,
  TecaError,
  TecaFrameDecoder,
  type DecodedFrame,
  type TecaDiscoveredPort,
  type TecaDiscoverPortsParams,
  type TecaExposedPort,
  type TecaExposePortParams,
  type TecaUnexposePortParams,
  formatTecaFailure,
  parseTecaUpErrorJson,
} from './teca-client/helpers.ts'

export const DEFAULT_IDLE_TIMEOUT_SECONDS = 300
export const MANAGED_TECA_BIN = join(INSTALLATION_ROOT, '.dev', 'bin', 'teca')

export interface TecaUpResult {
  readonly session: string
  readonly socketPath: string
  readonly workspace: string
  readonly guestWorkspace: string
  readonly image: string
  readonly memoryGB: number
  readonly cpuCount: number
  readonly pid?: number
  readonly outcome: string
  readonly idleTimeoutSeconds: number
  readonly boundWorktrees: number
  readonly exposedPorts?: readonly TecaExposedPort[]
  readonly protocolVersion?: string
  readonly capabilities?: readonly string[]
  readonly shared?: boolean
}

export {
  BINARY_FRAME_FLAG,
  BINARY_HEADER_SIZE,
  BINARY_TAG_STDERR,
  BINARY_TAG_STDIN,
  BINARY_TAG_STDIN_EOF,
  BINARY_TAG_STDOUT,
  encodeBinaryFrame,
  encodeJsonFrame,
  formatTecaFailure,
  hasAppleProjectMarkers,
  MAX_FRAME_PAYLOAD_SIZE,
  parseTecaDoctorJson,
  parseTecaUpErrorJson,
  TECA_PROTOCOL_VERSION,
  TecaError,
  TecaFrameDecoder,
  type DecodedFrame,
  type ParsedTecaUpError,
  type TecaDiscoveredPort,
  type TecaDiscoverPortsParams,
  type TecaDoctorCheck,
  type TecaDoctorReport,
  type TecaErrorCode,
  type TecaExposedPort,
  type TecaExposePortParams,
  type TecaUnexposePortParams,
} from './teca-client/helpers.ts'

export interface TecaExecInspectResult {
  readonly alive: boolean
  readonly processes: readonly ObservedFamilyProcess[]
  readonly outputFiles: readonly ObservedOutputFile[]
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
  readonly slotPort?: number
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
  readonly onRequestId?: (requestId: number) => void
  readonly signal?: AbortSignal
}

export interface TecaSession {
  readonly primaryWorkspace: string
  readonly startPrewarm: () => void
  readonly ensureReady: () => Promise<TecaUpResult>
  readonly capabilities: () => readonly string[]
  readonly exec: (params: TecaExecParams, handlers?: TecaExecHandlers) => Promise<TecaExecResult>
  readonly inspectExec: (requestId: number) => Promise<TecaExecInspectResult | undefined>
  readonly discoverPorts: (
    params?: TecaDiscoverPortsParams
  ) => Promise<readonly TecaDiscoveredPort[] | undefined>
  readonly exposePort: (params: TecaExposePortParams) => Promise<TecaExposedPort | undefined>
  readonly listExposedPorts: () => Promise<readonly TecaExposedPort[] | undefined>
  readonly unexposePort: (params: TecaUnexposePortParams) => Promise<boolean>
  readonly recordDirtyPath: (workspaceRoot: string, absolutePath: string) => void
  readonly invalidateDirtyPaths: (workspaceRoot?: string) => void
  readonly attachWorktree: (workspace: string) => Promise<TecaAttachWorktreeResult>
  readonly detachWorktree: (workspace: string, force?: boolean) => Promise<TecaDetachWorktreeResult>
  readonly status: () => Promise<unknown>
  readonly close: () => Promise<void>
}

const isExecutable = (candidate: string): boolean => {
  try {
    if (!statSync(candidate).isFile()) return false
    accessSync(candidate, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export const resolveTecaBin = (
  env: NodeJS.ProcessEnv = process.env,
  managedPath: string = MANAGED_TECA_BIN
): string => {
  const explicit = env.TECA_BIN?.trim()
  if (explicit !== undefined && explicit !== '') {
    if (!isAbsolute(explicit)) {
      throw formatTecaFailure(
        `TECA_BIN="${explicit}" must be an absolute path`,
        'Set TECA_BIN to an absolute path to the teca executable, or unset it.'
      )
    }
    if (isExecutable(explicit)) return explicit
    throw formatTecaFailure(
      `TECA_BIN="${explicit}" is not executable`,
      'Fix TECA_BIN or ensure teca is installed and executable.'
    )
  }
  if (managedPath !== '' && isExecutable(managedPath)) return managedPath
  const pathValue = env.PATH ?? ''
  for (const dir of pathValue.split(delimiter)) {
    if (dir === '' || !isAbsolute(dir)) continue
    const candidate = join(dir, 'teca')
    if (isExecutable(candidate)) return candidate
  }
  throw formatTecaFailure(
    'could not find an executable teca binary in the dev installation or on PATH',
    `Run dev update, install teca on PATH, or set TECA_BIN (checked ${managedPath}).`
  )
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
  supportsExecInspect = false
  supportsDirtyPathsSafe = false
  supportsDiscoverPorts = false
  supportsExposePort = false
  capabilitiesList: readonly string[] = []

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
    if (typeof msg.method === 'string') {
      if (msg.id === undefined && msg.method === 'exec.output' && isRecord(msg.params)) {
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
      readonly onRequestId?: (requestId: number) => void
      readonly signal?: AbortSignal
      readonly cancelOnAbort?: boolean
    }
  ): Promise<{ readonly result: unknown; readonly requestId: number }> {
    if (!this.isOpen)
      return Promise.reject(
        this.closeError ?? new TecaError('teca socket is not connected', { disconnected: true })
      )
    if (handlers?.signal?.aborted === true) {
      return Promise.reject(new TecaError('aborted', { code: 'unknown' }))
    }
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
        handlers?.onRequestId?.(id)
      } catch (cause) {
        this.pending.delete(id)
        cleanup()
        rejectRequest(new TecaError(errorText(cause), { cause, disconnected: true }))
      }
    })
  }

  close(): void {
    if (this.closed) return
    this.failAll(new TecaError('teca session closed', { disconnected: true }))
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
      [
        'up',
        '-q',
        '--json',
        '--no-attach',
        '--idle-timeout',
        String(idleTimeoutSeconds),
        '--workspace',
        workspace,
      ],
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
        const structured = parseTecaUpErrorJson(stdout, stderr)
        if (structured !== undefined) {
          rejectUp(
            formatTecaFailure(
              structured.message,
              structured.recovery ?? 'Run `teca doctor` or verify the golden VM image is built.',
              { code: structured.code, recoverable: structured.recoverable }
            )
          )
          return
        }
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
  readonly onPrewarmFailure?: (error: TecaError) => void
}

const MAX_DIRTY_PATHS = 256

interface DirtyWorkspaceState {
  hasBaseline: boolean
  overflowed: boolean
  paths: Set<string>
}

const parseInspectResult = (value: unknown): TecaExecInspectResult | undefined => {
  if (!isRecord(value) || typeof value.alive !== 'boolean') return undefined
  const processes = Array.isArray(value.processes)
    ? (value.processes as readonly ObservedFamilyProcess[])
    : []
  const outputFiles = Array.isArray(value.outputFiles)
    ? (value.outputFiles as readonly ObservedOutputFile[])
    : []
  return { alive: value.alive, processes, outputFiles }
}

const canonicalWorkspace = (path: string): string => {
  const resolved = resolve(path)
  try {
    return realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

const raceAbort = <T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(new TecaError('aborted', { code: 'unknown' }))
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      rejectPromise(new TecaError('aborted', { code: 'unknown' }))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolvePromise(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        rejectPromise(error)
      }
    )
  })
}

const toWorkspaceRelativePosix = (
  workspaceRoot: string,
  absolutePath: string
): string | undefined => {
  const root = canonicalWorkspace(workspaceRoot)
  const target = canonicalWorkspace(absolutePath)
  const rel = relative(root, target)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`)) return undefined
  return sep === '/' ? rel : rel.replaceAll(sep, '/')
}

export const makeTecaSession = (options: TecaSessionOptions): TecaSession => {
  const primaryWorkspace = canonicalWorkspace(options.workspace)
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
  const dirtyByWorkspace = new Map<string, DirtyWorkspaceState>()

  const clearConnection = () => {
    connection = undefined
    readyPromise = undefined
    attachInFlight.clear()
    attachedResults.clear()
  }

  const connectOnce = async (): Promise<TecaUpResult> => {
    const tecaBin = resolveBin()
    const info = await runUp(tecaBin, primaryWorkspace, idleTimeoutSeconds)
    if (info.protocolVersion !== undefined && info.protocolVersion !== TECA_PROTOCOL_VERSION) {
      throw formatTecaFailure(
        `unsupported teca protocol version "${info.protocolVersion}" (expected "${TECA_PROTOCOL_VERSION}")`,
        'Update dev and teca to matching protocol versions.'
      )
    }
    const socket = await connectSocket(info.socketPath)
    const nextConnection = new TecaConnection(socket, () => {
      if (connection === nextConnection) clearConnection()
    })
    let caps: readonly string[]
    if (Array.isArray(info.capabilities)) {
      caps = info.capabilities
    } else {
      const { result } = await nextConnection.request('ping', {})
      const ping = result as TecaPingResult | undefined
      caps = Array.isArray(ping?.capabilities) ? ping.capabilities : []
    }
    nextConnection.capabilitiesList = caps
    nextConnection.supportsBinaryStream = caps.includes('bin-stream/1')
    nextConnection.supportsExecInspect = caps.includes('exec-inspect/1')
    nextConnection.supportsDirtyPathsSafe = caps.includes('dirty-paths-safe/1')
    nextConnection.supportsDiscoverPorts = caps.includes('discover-ports/1')
    nextConnection.supportsExposePort = caps.includes('expose-port/1')
    if (closed) {
      nextConnection.close()
      throw new TecaError('teca session was closed while connecting')
    }
    upResult = info
    connection = nextConnection
    return info
  }

  const connectAndPing = async (): Promise<TecaUpResult> => {
    try {
      return await connectOnce()
    } catch (cause) {
      if (!closed && cause instanceof TecaError && cause.disconnected) {
        return connectOnce()
      }
      throw cause
    }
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
        const { result } = await active.request('session.attachWorktree', { workspace: sibling })
        attachedResults.set(sibling, result as TecaAttachWorktreeResult)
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

  const resolveTrackedWorkspaceKey = (
    explicitWorkspace: string | undefined,
    cwd: string
  ): string | undefined => {
    if (explicitWorkspace !== undefined) return canonicalWorkspace(explicitWorkspace)
    const target = canonicalWorkspace(cwd)
    let best: string | undefined
    const check = (candidate: string) => {
      if (
        (target === candidate || target.startsWith(`${candidate}${sep}`)) &&
        (best === undefined || candidate.length > best.length)
      )
        best = candidate
    }
    check(primaryWorkspace)
    for (const sibling of attachedSiblings) check(sibling)
    for (const known of dirtyByWorkspace.keys()) check(known)
    return best
  }

  const attachWorktree = (workspace: string): Promise<TecaAttachWorktreeResult> => {
    const target = canonicalWorkspace(workspace)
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
        if (!result.isPrimary || upResult?.shared === true) attachedSiblings.add(target)
        return result
      })
      .finally(() => {
        if (attachInFlight.get(target) === promise) attachInFlight.delete(target)
      })
    attachInFlight.set(target, promise)
    return promise
  }

  return {
    primaryWorkspace,
    startPrewarm() {
      if (closed || readyPromise !== undefined || connection !== undefined) return
      void ensureReady().catch((cause: unknown) => {
        if (closed || options.onPrewarmFailure === undefined) return
        const error =
          cause instanceof TecaError ? cause : new TecaError(errorText(cause), { cause })
        options.onPrewarmFailure(error)
      })
    },
    ensureReady,
    capabilities() {
      return connection?.capabilitiesList ?? upResult?.capabilities ?? []
    },
    recordDirtyPath(workspaceRoot, absolutePath) {
      const root = canonicalWorkspace(workspaceRoot)
      const rel = toWorkspaceRelativePosix(root, absolutePath)
      if (rel === undefined) return
      let state = dirtyByWorkspace.get(root)
      if (state === undefined) {
        state = { hasBaseline: false, overflowed: false, paths: new Set() }
        dirtyByWorkspace.set(root, state)
      }
      if (state.overflowed) return
      if (state.paths.size >= MAX_DIRTY_PATHS) {
        state.overflowed = true
        state.hasBaseline = false
        state.paths.clear()
        return
      }
      state.paths.add(rel)
    },
    invalidateDirtyPaths(workspaceRoot) {
      if (workspaceRoot === undefined) {
        dirtyByWorkspace.clear()
      } else {
        dirtyByWorkspace.delete(canonicalWorkspace(workspaceRoot))
      }
    },
    async inspectExec(requestId) {
      const active = connection
      if (active === undefined || !active.isOpen || !active.supportsExecInspect) return undefined
      try {
        const { result } = await active.request('exec.inspect', { requestId })
        return parseInspectResult(result)
      } catch {
        return undefined
      }
    },
    async discoverPorts(params) {
      const active = connection
      if (active === undefined || !active.isOpen || !active.supportsDiscoverPorts) return undefined
      try {
        const { result } = await active.request('session.discoverPorts', params ?? {})
        return parseDiscoveredPorts(result)
      } catch {
        return undefined
      }
    },
    async exposePort(params) {
      const active = connection
      if (active === undefined || !active.isOpen || !active.supportsExposePort) return undefined
      try {
        const { result } = await active.request('session.exposePort', params)
        return parseExposedPort(result)
      } catch {
        return undefined
      }
    },
    async listExposedPorts() {
      const active = connection
      if (active === undefined || !active.isOpen || !active.supportsExposePort) return undefined
      try {
        const { result } = await active.request('session.listExposedPorts', {})
        return parseExposedPorts(result)
      } catch {
        return undefined
      }
    },
    async unexposePort(params) {
      const active = connection
      if (active === undefined || !active.isOpen || !active.supportsExposePort) return false
      try {
        await active.request('session.unexposePort', params)
        return true
      } catch {
        return false
      }
    },
    async exec(params, handlers) {
      const isAborted = (): boolean => handlers?.signal?.aborted === true
      if (isAborted()) {
        return { exitCode: -1, durationMs: 0, timedOut: false, cancelled: true }
      }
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
      const workspaceKey = resolveTrackedWorkspaceKey(params.workspace, params.cwd)
      const runOnce = async (active: TecaConnection): Promise<TecaExecResult> => {
        const state = workspaceKey === undefined ? undefined : dirtyByWorkspace.get(workspaceKey)
        const shouldSendDirty =
          workspaceKey !== undefined &&
          active.supportsDirtyPathsSafe &&
          params.dirtyPaths === undefined &&
          state !== undefined &&
          state.hasBaseline &&
          !state.overflowed
        const drainedDirtyPaths = shouldSendDirty ? [...state.paths] : undefined
        if (shouldSendDirty && state !== undefined) state.paths.clear()
        const effectiveWorkspace =
          params.workspace ??
          workspaceKey ??
          (upResult?.shared === true ? primaryWorkspace : undefined)
        const wireParams: TecaExecParams = {
          ...params,
          ...(effectiveWorkspace === undefined ? {} : { workspace: effectiveWorkspace }),
          ...(active.supportsBinaryStream && params.binaryOutput !== false
            ? { binaryOutput: true }
            : {}),
          ...(drainedDirtyPaths === undefined ? {} : { dirtyPaths: drainedDirtyPaths }),
        }
        try {
          const { result } = await active.request('exec', wireParams, {
            onStdout: wrappedStdout,
            onStderr: wrappedStderr,
            onRequestId: handlers?.onRequestId,
            signal: handlers?.signal,
            cancelOnAbort: true,
          })
          const execResult = result as TecaExecResult
          if (workspaceKey !== undefined) {
            const currentState = dirtyByWorkspace.get(workspaceKey)
            if (currentState === undefined) {
              dirtyByWorkspace.set(workspaceKey, {
                hasBaseline: true,
                overflowed: false,
                paths: new Set(),
              })
            } else {
              currentState.hasBaseline = true
              currentState.overflowed = false
            }
          }
          return execResult
        } catch (cause) {
          if (
            workspaceKey !== undefined &&
            drainedDirtyPaths !== undefined &&
            drainedDirtyPaths.length > 0
          ) {
            const currentState = dirtyByWorkspace.get(workspaceKey)
            if (currentState !== undefined && !currentState.overflowed) {
              for (const p of drainedDirtyPaths) {
                if (currentState.paths.size >= MAX_DIRTY_PATHS) {
                  currentState.overflowed = true
                  currentState.hasBaseline = false
                  currentState.paths.clear()
                  break
                }
                currentState.paths.add(p)
              }
            }
          }
          throw cause
        }
      }
      const info = await raceAbort(ensureReady(), handlers?.signal).catch((cause: unknown) => {
        if (isAborted()) return undefined
        throw cause
      })
      if (info === undefined) {
        return { exitCode: -1, durationMs: 0, timedOut: false, cancelled: true }
      }
      const targetWorkspace =
        params.workspace ?? workspaceKey ?? (info.shared === true ? primaryWorkspace : undefined)
      const canonicalTarget =
        targetWorkspace === undefined ? undefined : canonicalWorkspace(targetWorkspace)
      if (
        info.shared === true &&
        targetWorkspace !== undefined &&
        canonicalTarget !== undefined &&
        !attachedResults.has(canonicalTarget)
      ) {
        const attached = await raceAbort(attachWorktree(targetWorkspace), handlers?.signal).catch(
          (cause: unknown) => {
            if (isAborted()) return undefined
            throw cause
          }
        )
        if (attached === undefined) {
          return { exitCode: -1, durationMs: 0, timedOut: false, cancelled: true }
        }
      }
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
          !isAborted()
        ) {
          clearConnection()
          const nextInfo = await ensureReady()
          let nextActive = connection
          if (nextActive === undefined) throw cause
          await reattachTrackedSiblings(nextActive)
          if (
            nextInfo.shared === true &&
            targetWorkspace !== undefined &&
            canonicalTarget !== undefined &&
            !attachedResults.has(canonicalTarget)
          ) {
            await raceAbort(attachWorktree(targetWorkspace), handlers?.signal)
            nextActive = connection
            if (nextActive === undefined) throw cause
          }
          return runOnce(nextActive)
        }
        throw cause
      }
    },
    attachWorktree,
    async detachWorktree(workspace, force) {
      const target = canonicalWorkspace(workspace)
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
      dirtyByWorkspace.delete(target)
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
