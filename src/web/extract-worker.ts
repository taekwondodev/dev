import '../core/compile-cache-adoption.ts'
import { parentPort } from 'node:worker_threads'
import { extractHtml, loadDomPromise } from './extract-core.ts'

interface ExtractRequest {
  readonly id: number
  readonly html: string
  readonly base: string
}

const port = parentPort
if (port !== null) {
  const domPromise = loadDomPromise()
  port.on('message', (request: ExtractRequest) => {
    void domPromise.then(
      dom => {
        try {
          const extracted = extractHtml(dom, request.html, request.base)
          port.postMessage({ id: request.id, ok: true, extracted })
        } catch (cause) {
          port.postMessage({
            id: request.id,
            ok: false,
            error: cause instanceof Error ? cause.message : String(cause),
          })
        }
      },
      (cause: unknown) => {
        port.postMessage({
          id: request.id,
          ok: false,
          error: cause instanceof Error ? cause.message : String(cause),
        })
      }
    )
  })
}
