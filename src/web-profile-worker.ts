import './compile-cache-adoption.ts'
import { parentPort, workerData } from 'node:worker_threads'
import { BrowserProfileError, refreshProfileCopySync, type RefreshInput } from './web-profile.ts'

const port = parentPort
if (port !== null) {
  try {
    const result = refreshProfileCopySync(workerData as RefreshInput)
    port.postMessage({ ok: true, result })
  } catch (cause) {
    if (cause instanceof BrowserProfileError)
      port.postMessage({ ok: false, reason: cause.reason, message: cause.message })
    else
      port.postMessage({
        ok: false,
        reason: 'storage',
        message: `Chrome profile copy failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      })
  }
}
