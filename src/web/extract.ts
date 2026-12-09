import type * as WorkerThreads from 'node:worker_threads'
import * as Effect from 'effect/Effect'
import { runtimeEntryUrl } from '../core/installation-root.ts'
import {
  extractHtml,
  hasLoadedDom,
  loadDomPromise,
  type Dom,
  type Extracted,
} from './extract-core.ts'

export {
  BLOCKED_STATUSES,
  decodeBody,
  extractHtml,
  extractMarkdown,
  extractText,
  needsRendering,
  type Dom,
  type Extracted,
} from './extract-core.ts'

export const loadDom: Effect.Effect<Dom> = Effect.promise(loadDomPromise)

const WORKER_EXTRACT_THRESHOLD = 64 * 1024
const WORKER_IDLE_MS = 30_000

interface WorkerReply {
  readonly id: number
  readonly ok: boolean
  readonly extracted?: Extracted
  readonly error?: string
}

interface PendingExtract {
  readonly resolve: (value: Extracted) => void
  readonly reject: (error: Error) => void
}

interface ExtractWorkerState {
  readonly worker: WorkerThreads.Worker
  readonly pending: Map<number, PendingExtract>
}

let extractWorkerState: ExtractWorkerState | undefined
let extractWorkerIdle: ReturnType<typeof setTimeout> | undefined
let nextExtractId = 0

const clearWorkerIdle = (): void => {
  if (extractWorkerIdle !== undefined) {
    clearTimeout(extractWorkerIdle)
    extractWorkerIdle = undefined
  }
}

const scheduleWorkerIdle = (state: ExtractWorkerState): void => {
  if (extractWorkerState !== state) return
  clearWorkerIdle()
  if (state.pending.size > 0) return
  state.worker.unref()
  extractWorkerIdle = setTimeout(() => {
    extractWorkerIdle = undefined
    if (extractWorkerState !== state || state.pending.size > 0) return
    extractWorkerState = undefined
    void state.worker.terminate()
  }, WORKER_IDLE_MS)
  extractWorkerIdle.unref()
}

const dropWorker = (state: ExtractWorkerState, error: Error): void => {
  if (extractWorkerState === state) {
    extractWorkerState = undefined
    clearWorkerIdle()
  }
  for (const [id, waiter] of state.pending) {
    state.pending.delete(id)
    waiter.reject(error)
  }
}

const getExtractWorker = (): ExtractWorkerState => {
  if (extractWorkerState !== undefined) return extractWorkerState
  const threads: typeof WorkerThreads = process.getBuiltinModule('node:worker_threads')
  const worker = new threads.Worker(runtimeEntryUrl('web-extract-worker'))
  const state: ExtractWorkerState = { worker, pending: new Map() }
  worker.on('message', (reply: WorkerReply) => {
    const waiter = state.pending.get(reply.id)
    if (waiter === undefined) return
    state.pending.delete(reply.id)
    if (reply.ok && reply.extracted !== undefined) waiter.resolve(reply.extracted)
    else waiter.reject(new Error(reply.error ?? 'HTML extraction helper failed'))
    scheduleWorkerIdle(state)
  })
  worker.on('error', cause => {
    dropWorker(state, cause instanceof Error ? cause : new Error(String(cause)))
  })
  worker.on('exit', code => {
    if (state.pending.size > 0)
      dropWorker(state, new Error(`HTML extraction helper exited (${code})`))
    else if (extractWorkerState === state) {
      extractWorkerState = undefined
      clearWorkerIdle()
    }
  })
  worker.unref()
  extractWorkerState = state
  return state
}

const extractHtmlInWorker = (html: string, base: string): Effect.Effect<Extracted> =>
  Effect.callback<Extracted>(resume => {
    let id = 0
    let state: ExtractWorkerState | undefined
    try {
      state = getExtractWorker()
      clearWorkerIdle()
      state.worker.ref()
      nextExtractId += 1
      id = nextExtractId
      state.pending.set(id, {
        resolve: extracted => resume(Effect.succeed(extracted)),
        reject: () => resume(Effect.map(loadDom, dom => extractHtml(dom, html, base))),
      })
      state.worker.postMessage({ id, html, base }, [])
    } catch {
      if (state !== undefined) {
        if (id !== 0) state.pending.delete(id)
        scheduleWorkerIdle(state)
      }
      resume(Effect.map(loadDom, dom => extractHtml(dom, html, base)))
      return
    }
    const activeState = state
    return Effect.sync(() => {
      activeState.pending.delete(id)
      scheduleWorkerIdle(activeState)
    })
  })

export const extractHtmlAsync = (html: string, base: string): Effect.Effect<Extracted> =>
  html.length >= WORKER_EXTRACT_THRESHOLD || (extractWorkerState !== undefined && !hasLoadedDom())
    ? extractHtmlInWorker(html, base)
    : Effect.map(loadDom, dom => extractHtml(dom, html, base))
