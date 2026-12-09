import { realpathSync } from 'node:fs'
import { access, constants, mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, relative } from 'node:path'
import type * as Readline from 'node:readline'
import { constants as osConstants, tmpdir } from 'node:os'
import * as Effect from 'effect/Effect'
import type {
  BashOperations,
  EditOperations,
  ExtensionAPI,
  ExtensionContext,
  FindOperations,
  LsOperations,
  ReadOperations,
  WriteOperations,
} from '@earendil-works/pi-coding-agent'
import type { PiApi } from '../core/pi-runtime.ts'
import { errorText } from '../core/error-text.ts'
import { isWithin, orbFailure, shq } from './domain.ts'
import { ttyScript, type OrbSsh } from './ssh.ts'

export interface MacHomes {
  readonly read: (path: string) => boolean
  readonly write: (path: string) => boolean
}

const insideAny = (roots: readonly string[], path: string): boolean =>
  roots.some(root => isWithin(root, path))

const SPILL_FILE = /^pi-[a-z]+-[0-9a-f]{16}\.[a-z0-9]+$/

export const macHomes = (input: {
  readonly checkout: string
  readonly skillPaths: readonly string[]
  readonly artifacts: () => readonly string[]
}): MacHomes => {
  const temporary = new Set([tmpdir(), realOrSelf(tmpdir())])
  const skills = input.skillPaths.filter(path => !isWithin(input.checkout, path))
  return {
    read: path =>
      (temporary.has(dirname(path)) && SPILL_FILE.test(basename(path))) ||
      insideAny(skills, path) ||
      insideAny(input.artifacts(), path),
    write: path => insideAny(input.artifacts(), path),
  }
}

const realOrSelf = (path: string): string => {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

export interface OrbToolsInput {
  readonly pi: PiApi
  readonly ssh: OrbSsh
  readonly cwd: string
  readonly homes: MacHomes
  readonly label: string
  readonly status: () => string
  readonly describe: () => string
  readonly sync: () => Promise<string>
  readonly commandPrefix?: string
}

const GREP_LIMIT = 100
const STATUS_KEY = 'dev:orb'

class RemoteFileError extends Error {
  readonly code: string
  constructor(message: string, code: string) {
    super(message)
    this.code = code
  }
}

const remote = (
  ssh: OrbSsh,
  script: string,
  input?: string | Buffer,
  signal?: AbortSignal
): Promise<Buffer> =>
  Effect.runPromise(
    ssh.checked(script, input === undefined ? {} : { input }),
    signal === undefined ? undefined : { signal }
  )

const probe = async (ssh: OrbSsh, script: string, signal?: AbortSignal): Promise<number> =>
  Effect.runPromise(
    ssh
      .run(script)
      .pipe(
        Effect.flatMap(reply =>
          reply.code === 255
            ? Effect.fail(orbFailure(`ssh ${ssh.destination} failed: ${reply.stderr.trim()}`))
            : Effect.succeed(reply.code)
        )
      ),
    signal === undefined ? undefined : { signal }
  )

const accessScript = (path: string, writable: boolean): string =>
  `p=${shq(path)}; [ -e "$p" ] || exit 2; [ -r "$p" ] || exit 3${writable ? '; [ -w "$p" ] || exit 3' : ''}`

const remoteAccess = async (
  ssh: OrbSsh,
  path: string,
  writable: boolean,
  signal?: AbortSignal
): Promise<void> => {
  const code = await probe(ssh, accessScript(path, writable), signal)
  if (code === 2) throw new RemoteFileError(`ENOENT: no such file on the orb: ${path}`, 'ENOENT')
  if (code !== 0)
    throw new RemoteFileError(`EACCES: permission denied on the orb: ${path}`, 'EACCES')
}

const sniffImage = (head: Buffer): string | undefined => {
  const hex = head.toString('hex')
  if (hex.startsWith('89504e470d0a1a0a')) return 'image/png'
  if (hex.startsWith('ffd8ff')) return 'image/jpeg'
  if (head.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif'
  if (
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    head.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'image/webp'
  return undefined
}

const readOperations = (ssh: OrbSsh, homes: MacHomes, signal?: AbortSignal): ReadOperations => ({
  readFile: path =>
    homes.read(path) ? readFile(path) : remote(ssh, `cat -- ${shq(path)}`, undefined, signal),
  access: path =>
    homes.read(path) ? access(path, constants.R_OK) : remoteAccess(ssh, path, false, signal),
  detectImageMimeType: async path => {
    if (homes.read(path)) {
      const handle = await open(path, 'r')
      try {
        const buf = Buffer.allocUnsafe(12)
        const { bytesRead } = await handle.read(buf, 0, 12, 0)
        return sniffImage(buf.subarray(0, bytesRead)) ?? null
      } finally {
        await handle.close()
      }
    }
    return sniffImage(await remote(ssh, `head -c 12 -- ${shq(path)}`, undefined, signal)) ?? null
  },
})

const writeOperations = (ssh: OrbSsh, homes: MacHomes, signal?: AbortSignal): WriteOperations => ({
  writeFile: (path, content) =>
    homes.write(path)
      ? writeFile(path, content)
      : remote(ssh, `cat > ${shq(path)}`, content, signal).then(() => undefined),
  mkdir: dir =>
    homes.write(dir)
      ? mkdir(dir, { recursive: true }).then(() => undefined)
      : remote(ssh, `mkdir -p -- ${shq(dir)}`, undefined, signal).then(() => undefined),
})

const editOperations = (ssh: OrbSsh, homes: MacHomes, signal?: AbortSignal): EditOperations => {
  const reads = readOperations(ssh, homes, signal)
  const writes = writeOperations(ssh, homes, signal)
  return {
    readFile: reads.readFile,
    writeFile: writes.writeFile,
    access: path =>
      homes.write(path)
        ? access(path, constants.R_OK | constants.W_OK)
        : remoteAccess(ssh, path, true, signal),
  }
}

const lsOperations = (ssh: OrbSsh, signal?: AbortSignal): LsOperations => {
  const listed = new Map<string, boolean>()
  return {
    exists: async path => {
      const code = await probe(
        ssh,
        `p=${shq(path)}; [ -e "$p" ] || exit 2; [ -d "$p" ] || exit 1`,
        signal
      )
      if (code === 0 || code === 1) {
        listed.set(path, code === 0)
        return true
      }
      listed.delete(path)
      return false
    },
    stat: async path => {
      const known = listed.get(path)
      if (known !== undefined) {
        listed.delete(path)
        return { isDirectory: () => known }
      }
      const code = await probe(
        ssh,
        `p=${shq(path)}; [ -e "$p" ] || exit 2; [ -d "$p" ] || exit 1`,
        signal
      )
      if (code === 2) throw new RemoteFileError(`ENOENT: ${path}`, 'ENOENT')
      return { isDirectory: () => code === 0 }
    },
    readdir: async path => {
      const output = await remote(
        ssh,
        `find ${shq(path)} -mindepth 1 -maxdepth 1 -printf '%Y %f\\0'`,
        undefined,
        signal
      )
      const names: string[] = []
      for (const entry of output.toString('utf8').split('\0')) {
        if (entry.length < 3) continue
        const name = entry.slice(2)
        listed.set(`${path.replace(/\/+$/, '')}/${name}`, entry[0] === 'd')
        names.push(name)
      }
      return names
    },
  }
}

const findOperations = (ssh: OrbSsh, signal?: AbortSignal): FindOperations => ({
  exists: async path => (await probe(ssh, `[ -e ${shq(path)} ]`, signal)) === 0,
  glob: async (pattern, cwd, { ignore, limit }) => {
    const excluded = ignore.map(glob => `--glob ${shq(`!${glob}`)}`).join(' ')
    const output = await remote(
      ssh,
      `rg --files --hidden --no-config --no-messages --glob ${shq(pattern)} ${excluded} -- ${shq(cwd)} | head -n ${Math.max(1, Math.floor(limit))}; exit 0`,
      undefined,
      signal
    )
    return output
      .toString('utf8')
      .split('\n')
      .filter(line => line.length > 0)
  },
})

const sshTtyError = (code: number | null, signal: NodeJS.Signals | null): number =>
  code ?? (signal === null ? 1 : 128 + (osConstants.signals[signal] ?? 0))

const combinedSignal = (
  first: AbortSignal | undefined,
  second: AbortSignal | undefined
): AbortSignal | undefined => {
  if (first === undefined) return second
  if (second === undefined) return first
  return AbortSignal.any([first, second])
}

const SSH_KILL_GRACE_MS = 500

export const orbBashOperations = (ssh: OrbSsh, cancelSignal?: AbortSignal): BashOperations => ({
  exec: (command, cwd, { onData, signal, timeout }) =>
    new Promise((resolve, reject) => {
      const effectiveSignal = combinedSignal(signal, cancelSignal)
      if (effectiveSignal?.aborted === true) {
        reject(new Error('aborted'))
        return
      }
      const child = ssh.spawnTty(ttyScript(cwd, command))
      let aborted = false
      let timedOut = false
      let killTimer: ReturnType<typeof setTimeout> | undefined
      child.stdin.on('error', () => undefined)
      child.stdout.on('data', onData)
      child.stderr.on('data', onData)
      const stop = (): void => {
        child.kill('SIGTERM')
        if (killTimer === undefined) {
          killTimer = setTimeout(() => {
            child.kill('SIGKILL')
          }, SSH_KILL_GRACE_MS)
          killTimer.unref()
        }
      }
      const onAbort = (): void => {
        aborted = true
        stop()
      }
      effectiveSignal?.addEventListener('abort', onAbort, { once: true })
      const timer =
        timeout === undefined || timeout <= 0
          ? undefined
          : setTimeout(() => {
              timedOut = true
              stop()
            }, timeout * 1000)
      const clearTimers = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        if (killTimer !== undefined) clearTimeout(killTimer)
        effectiveSignal?.removeEventListener('abort', onAbort)
      }
      child.once('error', cause => {
        clearTimers()
        reject(cause)
      })
      child.once('close', (code, exitSignal) => {
        clearTimers()
        child.stdin.destroy()
        if (aborted) reject(new Error('aborted'))
        else if (timedOut) reject(new Error(`timeout:${timeout}`))
        else resolve({ exitCode: sshTtyError(code, exitSignal) })
      })
    }),
})

interface ParsedRgEvent {
  readonly type: 'match' | 'context'
  readonly path: string
  readonly lineNumber: number
  readonly lineText: string
}

const parseRgEvent = (line: string): ParsedRgEvent | undefined => {
  if (!line.startsWith('{')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as {
    readonly type?: unknown
    readonly data?: {
      readonly path?: { readonly text?: unknown }
      readonly line_number?: unknown
      readonly lines?: { readonly text?: unknown }
    }
  }
  if (record.type !== 'match' && record.type !== 'context') return undefined
  const { data } = record
  if (typeof data !== 'object' || data === null) return undefined
  const path = data.path?.text
  const lineNumber = data.line_number
  if (typeof path !== 'string' || typeof lineNumber !== 'number' || !Number.isFinite(lineNumber))
    return undefined
  const lineText = typeof data.lines?.text === 'string' ? data.lines.text : ''
  return { type: record.type, path, lineNumber, lineText }
}

interface GrepInput {
  readonly pattern: string
  readonly path?: string
  readonly glob?: string
  readonly ignoreCase?: boolean
  readonly literal?: boolean
  readonly context?: number
  readonly limit?: number
}

const grepScript = (input: GrepInput, searchPath: string): string => {
  const context = input.context !== undefined && input.context > 0 ? Math.floor(input.context) : 0
  const flags = [
    '--no-config',
    '--json',
    '--line-number',
    '--color=never',
    '--hidden',
    ...(input.ignoreCase === true ? ['--ignore-case'] : []),
    ...(input.literal === true ? ['--fixed-strings'] : []),
    ...(context > 0 ? ['--context', String(context)] : []),
    ...(input.glob === undefined ? [] : ['--glob', input.glob]),
  ]
  return [
    `p=${shq(searchPath)}`,
    '[ -e "$p" ] || { echo "Path not found: $p" >&2; exit 64; }',
    'if [ -d "$p" ]; then echo D; else echo F; fi',
    `rg ${flags.map(shq).join(' ')} -- ${shq(input.pattern)} "$p"`,
    's=$?; [ $s -le 1 ] && exit 0; exit $s',
  ].join('\n')
}

const runGrep = (
  pi: PiApi,
  ssh: OrbSsh,
  input: GrepInput,
  searchPath: string,
  signal: AbortSignal | undefined
): Promise<{ text: string; details: Record<string, unknown> | undefined }> =>
  new Promise((resolve, reject) => {
    const limit = Math.max(1, input.limit ?? GREP_LIMIT)
    const spawned = ssh.spawnPlain(grepScript(input, searchPath))
    spawned.stdin.on('error', () => undefined)
    spawned.stdin.end()
    const lines: string[] = []
    let kind: 'D' | 'F' | undefined
    let matches = 0
    let limited = false
    let truncatedLines = false
    let aborted = false
    let stderr = ''
    const onAbort = (): void => {
      aborted = true
      spawned.kill('SIGTERM')
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const format = (path: string): string => {
      if (kind === 'D') {
        const rel = relative(searchPath, path)
        if (rel.length > 0 && !rel.startsWith('..')) return rel
      }
      return basename(path)
    }
    const readline = process.getBuiltinModule('node:readline') as typeof Readline
    const reader = readline.createInterface({ input: spawned.stdout })
    reader.on('line', line => {
      if (kind === undefined) {
        kind = line.trim() === 'D' ? 'D' : 'F'
        return
      }
      if (limited) return
      const event = parseRgEvent(line)
      if (event === undefined) return
      const { type, path, lineNumber: number, lineText } = event
      const raw = lineText.replace(/\r?\n$/, '').replace(/\r/g, '')
      const { text, wasTruncated } = pi.truncateLine(raw)
      if (wasTruncated) truncatedLines = true
      if (type === 'match') {
        matches += 1
        lines.push(`${format(path)}:${number}: ${text}`)
        if (matches >= limit) {
          limited = true
          spawned.kill('SIGTERM')
        }
      } else lines.push(`${format(path)}-${number}- ${text}`)
    })
    spawned.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    spawned.once('error', cause => {
      signal?.removeEventListener('abort', onAbort)
      reject(cause)
    })
    spawned.once('close', code => {
      signal?.removeEventListener('abort', onAbort)
      reader.close()
      if (aborted) {
        reject(new Error('Operation aborted'))
        return
      }
      if (!limited && code !== 0) {
        reject(new Error(stderr.trim() || `ripgrep on the orb exited with code ${code}`))
        return
      }
      if (matches === 0) {
        resolve({ text: 'No matches found', details: undefined })
        return
      }
      const truncation = pi.truncateHead(lines.join('\n'), { maxLines: Number.MAX_SAFE_INTEGER })
      const notices: string[] = []
      const details: Record<string, unknown> = {}
      if (limited) {
        notices.push(
          `${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`
        )
        details.matchLimitReached = limit
      }
      if (truncation.truncated) {
        notices.push(`${pi.formatSize(pi.DEFAULT_MAX_BYTES)} limit reached`)
        details.truncation = truncation
      }
      if (truncatedLines) {
        notices.push('Some lines truncated. Use read tool to see full lines')
        details.linesTruncated = true
      }
      resolve({
        text:
          notices.length === 0
            ? truncation.content
            : `${truncation.content}\n\n[${notices.join('. ')}]`,
        details: Object.keys(details).length > 0 ? details : undefined,
      })
    })
  })

type OrbReadersInput = Pick<OrbToolsInput, 'pi' | 'ssh' | 'cwd' | 'homes'> & {
  readonly signal?: AbortSignal
}

const registerReaders = (
  api: ExtensionAPI,
  { pi, ssh, cwd, homes, signal: cancelSignal }: OrbReadersInput
): void => {
  api.registerTool(
    pi.createReadToolDefinition(cwd, { operations: readOperations(ssh, homes, cancelSignal) })
  )
  api.registerTool({
    ...pi.createFindToolDefinition(cwd, { operations: findOperations(ssh, cancelSignal) }),
    defaultActive: false,
  })
  api.registerTool({
    ...pi.createLsToolDefinition(cwd, { operations: lsOperations(ssh, cancelSignal) }),
    defaultActive: false,
  })
  const grep = pi.createGrepToolDefinition(cwd)
  api.registerTool({
    ...grep,
    defaultActive: false,
    async execute(_toolCallId, params, signal, _onUpdate, context) {
      const effectiveSignal = combinedSignal(signal, cancelSignal)
      if (effectiveSignal?.aborted === true) throw new Error('Operation aborted')
      const base = context?.cwd ?? cwd
      const target = params.path === undefined || params.path === '' ? '.' : params.path
      const searchPath = target.startsWith('/') ? target : `${base.replace(/\/+$/, '')}/${target}`
      const result = await runGrep(pi, ssh, params, searchPath, effectiveSignal)
      return { content: [{ type: 'text', text: result.text }], details: result.details }
    },
  })
}

const describeTools = (api: ExtensionAPI, text: string): void => {
  api.on('before_agent_start', event => {
    event.systemPromptOptions.sections.orb = text
  })
}

export interface OrbReaderInput extends OrbReadersInput {
  readonly label: string
}

export const createOrbReaderExtension =
  (input: OrbReaderInput) =>
  (api: ExtensionAPI): void => {
    registerReaders(api, input)
    describeTools(
      api,
      `The read, grep, find, ls and git_inspect tools read ${input.label} over SSH, at the same absolute paths as on the Mac: the orb holds the current files, uncommitted ones included. Only tool output spill files, skill files and the task artifact directory are read on the Mac. read_url is not available in orb mode; when a page must be read, report its URL to the agent that delegated you.`
    )
  }

type OrbWritersInput = OrbReadersInput & Pick<OrbToolsInput, 'commandPrefix'>

const registerWriters = (api: ExtensionAPI, input: OrbWritersInput): BashOperations => {
  const { pi, ssh, cwd, homes, signal } = input
  const bash = orbBashOperations(ssh, signal)
  api.registerTool(
    pi.createBashToolDefinition(cwd, {
      operations: bash,
      ...(input.commandPrefix === undefined ? {} : { commandPrefix: input.commandPrefix }),
    })
  )
  registerReaders(api, input)
  api.registerTool(
    pi.createWriteToolDefinition(cwd, { operations: writeOperations(ssh, homes, signal) })
  )
  api.registerTool(
    pi.createEditToolDefinition(cwd, { operations: editOperations(ssh, homes, signal) })
  )
  return bash
}

export const createOrbWriterExtension =
  (input: OrbWritersInput & { readonly label: string }) =>
  (api: ExtensionAPI): void => {
    registerWriters(api, input)
    describeTools(
      api,
      `The bash, read, write, edit, grep, find and ls tools run on ${input.label}, your own orb, over SSH, at the same absolute paths as on the Mac. Network access depends on the deployment; dev does not enforce egress isolation. read_url is not available in orb mode; to read a public page, fetch it with bash on the orb. The orb has no interactive terminal. Only tool output spill files, skill files and the task artifact directory stay on the Mac. When you finish, your commits and uncommitted changes return to your worktree on the Mac.`
    )
  }

export const createOrbExtension =
  (input: OrbToolsInput) =>
  (api: ExtensionAPI): void => {
    const bash = registerWriters(api, input)

    const showStatus = (context: ExtensionContext): void => {
      if (context.hasUI) context.ui.setStatus(STATUS_KEY, input.status())
    }
    api.on('session_start', (_event, context) => showStatus(context))
    api.on('tool_execution_end', (_event, context) => showStatus(context))
    api.on('user_bash', (_event, context) => ({
      operations: {
        exec: (command, directory, options) =>
          bash.exec(command, directory, options).finally(() => showStatus(context)),
      },
    }))
    describeTools(
      api,
      `The bash, read, write, edit, grep, find and ls tools run on ${input.label} over SSH, at the same absolute paths as on the Mac, and so do ! commands, work processes and the read-only tools of delegated agents: the files, commits and Git state they show are the orb's. A delegated agent that can write gets its own orb; its worktree appears at the same path on this orb once it ends. Network access depends on the deployment; dev does not enforce egress isolation. read_url is not available in orb mode, to you or to delegated agents; to read a public page, fetch it with bash on the orb. The orb has no interactive terminal. Only tool output spill files, skill files and the task artifact directory stay on the Mac. Work returns to the Mac checkout only when the user runs /orb sync, which you cannot run, and at quit.`
    )
    api.registerCommand('orb', {
      description: 'Show the orb of this session, or return its work with /orb sync',
      handler: async (args, context) => {
        const command = args.trim()
        let text = 'Usage: /orb [sync]'
        if (command === '') text = input.describe()
        else if (command === 'sync')
          text = await input
            .sync()
            .catch((cause: unknown) => `orb sync failed: ${errorText(cause)}`)
        if (context.hasUI) {
          showStatus(context)
          api.sendMessage(
            { customType: 'dev/orb', content: text, display: true },
            { triggerTurn: false }
          )
        } else process.stderr.write(`${text}\n`)
      },
    })
  }
