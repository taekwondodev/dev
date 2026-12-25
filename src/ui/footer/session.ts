import { open } from 'node:fs/promises'
import { redactSecrets } from '../../core/error-text.ts'
import { publicUrl } from '../../work/child-activity.ts'
import { isObject, plain, shortPath, text } from '../shared.ts'

export { shortPath } from '../shared.ts'

export const SESSION_LIMIT_BYTES = 8 * 1024 * 1024
const CACHED_SESSIONS = 64

export type SessionRead =
  | { readonly state: 'loading' }
  | { readonly state: 'missing' }
  | { readonly state: 'oversized'; readonly bytes: number }
  | {
      readonly state: 'ready'
      readonly trail: readonly (readonly string[])[]
      readonly answer?: string
    }

export const TARGET_LIMIT = 120
const capped = (value: string): string =>
  value.length <= TARGET_LIMIT ? value : [...value].slice(0, TARGET_LIMIT).join('')

const PATH_TOOLS: ReadonlySet<string> = new Set(['read', 'ls', 'edit', 'write'])
const SEARCH_TOOLS: ReadonlySet<string> = new Set(['grep', 'find'])

export const trailItem = (name: string, args: unknown, cwd: string | undefined): string => {
  const field = (key: string) => (isObject(args) ? text(args[key]) : undefined)
  const rawPath = field('path')
  const path = rawPath === undefined ? undefined : shortPath(rawPath, cwd)
  const url = field('url')
  let target: string | undefined
  if (PATH_TOOLS.has(name)) target = path
  else if (SEARCH_TOOLS.has(name)) target = field('pattern') ?? path
  else if (name === 'git_inspect')
    target = [field('operation'), path].filter(Boolean).join(' ') || undefined
  else if (name === 'read_url' && url !== undefined) target = publicUrl(url)
  return plain(
    target === undefined ? name : `${name} ${capped(redactSecrets(target).replace(/\s+/g, ' '))}`
  )
}

export interface SessionWindow {
  readonly since?: number
  readonly until?: number
}

const TIMESTAMP_IN_HEAD = /"timestamp"\s*:\s*"([^"]+)"/
const MESSAGE_FIELD = /"message"\s*:/

const withinWindow = (at: number, window: SessionWindow | undefined): boolean => {
  if (window === undefined || (window.since === undefined && window.until === undefined))
    return true
  if (Number.isNaN(at)) return true
  return (
    (window.since === undefined || at >= window.since) &&
    (window.until === undefined || at <= window.until)
  )
}

const headInWindow = (head: string, window: SessionWindow | undefined): boolean => {
  if (window === undefined || (window.since === undefined && window.until === undefined))
    return true
  const messageAt = MESSAGE_FIELD.exec(head)?.index ?? -1
  const envelope = messageAt === -1 ? head : head.slice(0, messageAt)
  const match = TIMESTAMP_IN_HEAD.exec(envelope)
  const stamp = match?.[1]
  return stamp === undefined ? true : withinWindow(Date.parse(stamp), window)
}

const inWindow = (entry: Record<string, unknown>, window: SessionWindow | undefined): boolean =>
  withinWindow(
    typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN,
    window
  )

export const parseSession = (
  content: string,
  window?: SessionWindow
): Extract<SessionRead, { state: 'ready' }> => {
  let cwd: string | undefined
  const nested = new Map<string, readonly string[]>()
  const turns: {
    readonly calls: readonly {
      readonly id: string
      readonly name: string
      readonly args: unknown
    }[]
  }[] = []
  let answer: string | undefined
  let nextNested = content.indexOf('"nestedCalls"')
  let start = 0
  while (start < content.length) {
    const nl = content.indexOf('\n', start)
    const end = nl === -1 ? content.length : nl
    const lineStart = start
    start = nl === -1 ? content.length : nl + 1
    if (end === lineStart) continue
    const head = content.slice(lineStart, end - lineStart <= 512 ? end : lineStart + 512)
    const isSession = head.includes('"session"')
    let relevant = isSession || head.includes('"assistant"')
    if (!relevant && nextNested !== -1 && head.includes('"toolResult"')) {
      if (nextNested < lineStart) nextNested = content.indexOf('"nestedCalls"', lineStart)
      relevant = nextNested !== -1 && nextNested < end
    }
    if (!relevant) continue
    if (!isSession && !headInWindow(head, window)) continue
    const line = end - lineStart <= 512 ? head : content.slice(lineStart, end)
    let entry: unknown
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObject(entry)) continue
    if (entry.type === 'session') cwd = text(entry.cwd)
    if (entry.type !== 'message' || !isObject(entry.message) || !inWindow(entry, window)) continue
    const { message } = entry
    if (
      message.role === 'toolResult' &&
      isObject(message.nestedCalls) &&
      Array.isArray(message.nestedCalls.calls)
    ) {
      const id = text(message.toolCallId)
      if (id !== undefined) {
        const mapped: string[] = []
        for (const call of message.nestedCalls.calls) {
          if (isObject(call)) {
            const callName = text(call.name)
            if (callName !== undefined) mapped.push(trailItem(callName, call.arguments, cwd))
          }
        }
        nested.set(id, mapped)
      }
    }
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    const calls: { readonly id: string; readonly name: string; readonly args: unknown }[] = []
    let reply = ''
    for (const part of message.content) {
      if (!isObject(part)) continue
      const partName = text(part.name)
      if (part.type === 'toolCall' && partName !== undefined) {
        calls.push({ id: text(part.id) ?? '', name: partName, args: part.arguments })
      } else if (part.type === 'text' && typeof part.text === 'string') {
        reply += part.text
      }
    }
    if (calls.length > 0) turns.push({ calls })
    const trimmed = reply.trim()
    if (trimmed !== '') answer = plain(trimmed)
  }
  const trail = turns.map(({ calls }) =>
    calls.flatMap(call => {
      const inner = nested.get(call.id)
      return inner !== undefined && inner.length > 0
        ? inner
        : [trailItem(call.name, call.args, cwd)]
    })
  )
  return { state: 'ready', trail, ...(answer === undefined ? {} : { answer }) }
}

const load = async (path: string, window: SessionWindow | undefined): Promise<SessionRead> => {
  const file = await open(path, 'r').catch(() => undefined)
  if (file === undefined) return { state: 'missing' }
  try {
    const info = await file.stat()
    if (!info.isFile()) return { state: 'missing' }
    if (info.size > SESSION_LIMIT_BYTES) return { state: 'oversized', bytes: info.size }
    return parseSession(await file.readFile('utf8'), window)
  } catch (cause) {
    return cause instanceof Error ? { state: 'missing' } : { state: 'missing' }
  } finally {
    await file.close().catch(() => undefined)
  }
}

const cache = new Map<string, SessionRead>()
const listeners = new Set<() => void>()

export const onSessionRead = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const forgetSessions = (): void => {
  cache.clear()
}

const cacheKey = (path: string, window: SessionWindow | undefined): string =>
  `${path}\0${window?.since ?? ''}\0${window?.until ?? ''}`

export const sessionRead = (path: string, window?: SessionWindow): SessionRead => {
  const key = cacheKey(path, window)
  const known = cache.get(key)
  if (known !== undefined) return known
  const loading: SessionRead = { state: 'loading' }
  cache.set(key, loading)
  while (cache.size > CACHED_SESSIONS) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  void load(path, window).then(result => {
    if (cache.get(key) !== loading) return
    if (result.state === 'missing') cache.delete(key)
    else cache.set(key, result)
    for (const listener of listeners) listener()
  })
  return loading
}

export const cachedSession = (path: string, window?: SessionWindow): SessionRead | undefined =>
  cache.get(cacheKey(path, window))
