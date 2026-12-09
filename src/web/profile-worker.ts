import '../core/compile-cache-adoption.ts'
import { parentPort } from 'node:worker_threads'
import { ProfileSyncError, refreshProfileCopySync, type RefreshInput } from './profile-sync.ts'

interface RefreshWorkerRequest {
  readonly id: number
  readonly input: RefreshInput
}

const port = parentPort
if (port !== null) {
  port.on('message', (request: RefreshWorkerRequest) => {
    try {
      const result = refreshProfileCopySync(request.input)
      port.postMessage({ id: request.id, ok: true, result })
    } catch (cause) {
      if (cause instanceof ProfileSyncError)
        port.postMessage({
          id: request.id,
          ok: false,
          reason: cause.reason,
          message: cause.message,
        })
      else
        port.postMessage({
          id: request.id,
          ok: false,
          reason: 'storage',
          message: `Chrome profile copy failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        })
    }
  })
}
