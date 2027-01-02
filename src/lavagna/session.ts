import { loadLavagnaBundle } from './load.ts'
import { openLavagnaPane } from './rex-pane.ts'
import { startLavagnaServer } from './server.ts'
import type { LavagnaRequest, LavagnaResult } from './types.ts'

export interface RunLavagnaOptions {
  readonly timeoutMs?: number
  readonly noOsc7501?: boolean
  readonly signal?: AbortSignal
}

const pauseMs = (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms)
  })

export async function runLavagnaSession(
  request: LavagnaRequest,
  options?: RunLavagnaOptions
): Promise<LavagnaResult> {
  if (options?.signal?.aborted === true) {
    return { lavagna: 'cancel' }
  }
  const bundle = loadLavagnaBundle(request)
  const server = await startLavagnaServer(
    bundle,
    request.cropRootDir === undefined ? undefined : { cropRootDir: request.cropRootDir }
  )

  const controller = new AbortController()
  const onExternalAbort = () => controller.abort()
  if (options?.signal !== undefined) {
    if (options.signal.aborted) controller.abort()
    else options.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  let timedOut = false
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, options.timeoutMs)
    timeoutTimer.unref()
  }

  let pane: Awaited<ReturnType<typeof openLavagnaPane>> | undefined
  try {
    pane = await openLavagnaPane(server.url, {
      title: bundle.payload.title,
      ...(options?.noOsc7501 === undefined ? {} : { noOsc7501: options.noOsc7501 }),
      signal: controller.signal,
    })

    const resultPromise = server.waitResult(controller.signal)
    const outcome = await Promise.race([
      resultPromise,
      pane.exited.then(async () => {
        if (pane?.mode === 'rex') {
          await pauseMs(120)
        }
        return undefined
      }),
    ])

    if (outcome !== undefined) {
      if (timedOut && outcome.lavagna !== 'review') return { lavagna: 'timeout' }
      return outcome
    }
    if (timedOut) return { lavagna: 'timeout' }
    if (pane.mode === 'rex') {
      controller.abort()
      return await resultPromise
    }
    return await resultPromise
  } finally {
    if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
    if (options?.signal !== undefined) options.signal.removeEventListener('abort', onExternalAbort)
    await pane?.close()
    await server.close()
    bundle.cleanup?.()
  }
}
