import { execFileSync } from 'node:child_process'
import * as Effect from 'effect/Effect'
import { BrowserError } from '../../src/web/browser/error.ts'
import type { WebFetch } from '../../src/web/network.ts'
import type { SessionRenderer } from '../../src/web/session-renderer.ts'

export const makeFixtureFetch = (): WebFetch => (input, init) => {
  let raw: string
  if (typeof input === 'string') raw = input
  else if (input instanceof URL) raw = input.href
  else raw = input.url
  const parsed = new URL(raw)
  if (!parsed.hostname.endsWith('.fixture.invalid'))
    return Promise.reject(new Error(`${parsed.hostname} refused by fixture fetch`))
  const rewritten = new URL(parsed.href)
  rewritten.hostname = '127.0.0.1'
  const headers = new Headers(init?.headers)
  headers.set('host', parsed.host)
  return globalThis.fetch(rewritten.href, { ...init, headers })
}

export const chromeRunningOn = (userDataDir: string): number =>
  execFileSync('ps', ['-axo', 'pid=,stat=,etime=,command='], { encoding: 'utf8' })
    .split('\n')
    .filter(line => line.includes(`--user-data-dir=${userDataDir}`)).length

export const staticOnlyRenderer: SessionRenderer = {
  render: () =>
    Effect.fail(
      new BrowserError({
        reason: 'launch',
        message: 'This check composes no browser renderer; rendering is unavailable.',
      })
    ),
  endSession: Effect.void,
}
