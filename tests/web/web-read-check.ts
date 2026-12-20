import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Scope from 'effect/Scope'
import { makeClaims } from '../workspace/workspace-check-support.ts'
import { holdsFor, waitUntil } from '../wait.ts'
import { assertCopyReleased, makeChromeSource } from './chrome-fixture.ts'
import { CHROME_EXECUTABLES, findChrome, makeBrowserProfileOwner } from '../../src/web/profile.ts'
import { makeRenderSubrequestPolicy, makeSessionRenderer } from '../../src/web/session-renderer.ts'
import {
  BrowserError,
  launchChrome,
  makeRenderHost,
  type CdpClient,
} from '../../src/web/browser.ts'
import { makeWebReader, type ReadOutcome, type WebReader } from '../../src/web/reader.ts'
import {
  fetchPublic,
  isPublicAddress,
  makeAddressResolver,
  validateUrl,
  WebNetworkError,
  type AddressResolver,
} from '../../src/web/network.ts'
import { sliceDocument } from '../../src/web/documents.ts'
import {
  extractHtml,
  extractMarkdown,
  extractText,
  loadDom,
  type Extracted,
} from '../../src/web/extract.ts'
import { toResult, toText } from '../../src/web/extension.ts'

const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'dev-web-read-')))
const dataHome = join(fixture, 'data')
mkdirSync(dataHome, { mode: 0o700 })
const SECRET = 'fixture-secret-token'
const ROTATED = 'fixture-rotated-token'
const { claim, passed } = makeClaims()

interface Seen {
  readonly url: string
  readonly headers: IncomingMessage['headers']
}
const seen: Seen[] = []
const hanging: ServerResponse[] = []
const BLOCKED_HOST = 'blocked.fixture.invalid'
let inFlight = 0
let maxInFlight = 0
const LONG = Array.from(
  { length: 400 },
  (_, index) => `## Section ${index}\n\nParagraph ${index} ${'lorem ipsum '.repeat(12)}\n`
).join('\n')
const ASTRAL = `${'a'.repeat(999)}😀`.repeat(3)
const server = createServer((request, response) => {
  if (request.url !== '/account-locked')
    seen.push({ url: request.url ?? '', headers: request.headers })
  const url = new URL(request.url ?? '/', 'http://fixture')
  const reply = (
    status: number,
    type: string,
    body: string | Uint8Array,
    headers: Record<string, string> = {}
  ) => {
    response.writeHead(status, { 'content-type': type, ...headers })
    response.end(body)
  }
  switch (url.pathname) {
    case '/doc.md':
      return reply(
        200,
        'text/markdown; charset=utf-8',
        '# Fixture Guide\n\nIntro paragraph.\n\n## Install\n\nSee [the API](./api.md) and [home](/).\n'
      )
    case '/long.md':
      return reply(200, 'text/markdown', LONG)
    case '/astral.txt':
      return reply(200, 'text/plain; charset=utf-8', ASTRAL)
    case '/page.html':
      return reply(
        200,
        'text/html; charset=utf-8',
        `<!doctype html><html><head><title>Fixture Page</title></head><body><nav><a href="/nav">Nav</a></nav><main><h1>Fixture Heading</h1><p>Body text with a <a href="/relative/link">relative link</a> and <code>inline code</code>.</p><p>See the <a href="/wiki/Git_(tool)">tool page</a>.</p><pre><code class="language-ts">const x = 1</code></pre><ul><li>first</li><li>second</li></ul>${'<p>Padding paragraph to make the main content long enough for extraction.</p>'.repeat(4)}</main><footer>footer</footer></body></html>`
      )
    case '/js.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>JS Only</title></head><body><div id="root">loading</div><img src="http://blocked.fixture.invalid:${port}/pixel.gif"><script src="/js.js"></script></body></html>`
      )
    case '/js.js':
      return reply(
        200,
        'text/javascript',
        'fetch("/data.json").then(r => r.json()).then(d => { document.getElementById("root").innerHTML = "<h1>" + d.heading + "</h1><p>" + d.body + "</p>" })'
      )
    case '/data.json':
      return reply(
        200,
        'application/json',
        JSON.stringify({
          heading: 'Rendered Heading',
          body: 'Rendered body from JSON.',
        })
      )
    case '/images-and-waves.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>Images And Waves</title></head><body><main id="root">loading</main><img src="/pub-image.png" alt="Architecture diagram"><img src="http://${BLOCKED_HOST}:${port}/pixel.gif"><script>fetch('/wave-1').then(r => r.text()).then(first => fetch('/wave-2').then(r => r.text()).then(second => { document.getElementById('root').innerHTML = '<h1>Images And Waves</h1><p>' + first + ' / ' + second + '</p><img src="/pub-image.png" alt="Architecture diagram"><p>' + 'Wave content body. '.repeat(20) + '</p>' }))</script></body></html>`
      )
    case '/pub-image.png':
      return reply(200, 'image/png', Buffer.alloc(64, 0x42))
    case '/wave-1':
      return reply(200, 'text/plain', 'wave-1-ok')
    case '/wave-2':
      return reply(200, 'text/plain', 'wave-2-ok')
    case '/account':
    case '/account-locked': {
      const cookie = request.headers.cookie ?? ''
      const markers = [
        [SECRET, 'ACCOUNT MARKER ORIGINAL'],
        [ROTATED, 'ACCOUNT MARKER ROTATED'],
      ] as const
      const marker =
        markers.find(([token]) => cookie.includes(`session=${token}`))?.[1] ?? 'ANONYMOUS VISITOR'
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>Account</title></head><body><div id="root">loading</div><script>document.getElementById("root").innerHTML = "<h1>${marker}</h1><p>" + "Account page body. ".repeat(20) + "</p>"</script></body></html>`
      )
    }
    case '/redirect-ok':
      return reply(302, 'text/plain', '', { location: '/doc.md' })
    case '/redirect-private':
      return reply(302, 'text/plain', '', {
        location: 'http://10.0.0.1/secret',
      })
    case '/redirect-loop':
      return reply(302, 'text/plain', '', { location: '/redirect-loop' })
    case '/big.txt':
      return reply(200, 'text/plain', 'x'.repeat(200_000))
    case '/compressed.br':
      return reply(
        200,
        'text/markdown; charset=utf-8',
        brotliCompressSync('# Compressed Guide\n\nDecoded from Brotli.\n'),
        { 'content-encoding': 'br' }
      )
    case '/zipbomb.gz':
      return reply(200, 'text/plain', gzipSync('z'.repeat(300_000)), { 'content-encoding': 'gzip' })
    case '/nested-bomb.gz': {
      const emptyMember = gzipSync(new Uint8Array())
      const repeated = Buffer.concat(
        Array.from({ length: Math.ceil((2 * 1024 * 1024) / emptyMember.length) }, () => emptyMember)
      )
      return reply(200, 'text/plain', gzipSync(repeated), { 'content-encoding': 'gzip, gzip' })
    }
    case '/too-many-encodings':
      return reply(200, 'text/html', gzipSync('<html><body>hi</body></html>'), {
        'content-encoding': 'gzip, gzip, gzip, gzip',
      })
    case '/large.html':
      return reply(
        200,
        'text/html; charset=utf-8',
        `<!doctype html><html><head><title>Large Page</title></head><body><div class="article"><h1>Large Page</h1><p>Lead paragraph with a <a href="/large-target">large target</a>.</p>${'<p>Repeated article paragraph for background HTML extraction.</p>'.repeat(1200)}</div></body></html>`
      )
    case '/forbidden.html':
      return reply(403, 'text/html', '<html><body><p>Forbidden</p></body></html>')
    case '/llms.txt':
      return reply(200, 'text/plain', '# Index\n- /doc.md\n')
    case '/ws.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>WS</title></head><body><div id="root">loading</div><script>try { new WebSocket("ws://blocked.fixture.invalid:${port}/ws"); document.getElementById("root").textContent = "websocket opened" } catch (error) { document.getElementById("root").textContent = "websocket refused: " + error.name }</script></body></html>`
      )
    case '/huge.html':
      return reply(
        200,
        'text/html',
        '<!doctype html><html><head><title>Huge</title></head><body><main id="root">loading</main><script>document.getElementById("root").innerHTML = "<p>" + "huge ".repeat(60000) + "</p>"</script></body></html>'
      )
    case '/workers.html': {
      const nested = `try { new WebSocket("ws://${BLOCKED_HOST}:${port}/nested-ws"); postMessage("nested websocket opened") } catch (e) { postMessage("nested websocket refused: " + e.name) }`
      const worker = `const report = []
const nested = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(nested)}], { type: "text/javascript" })))
const nestedDone = new Promise(resolve => { nested.onmessage = e => { report.push(e.data); resolve() } })
fetch("http://${BLOCKED_HOST}:${port}/worker-fetch").then(r => report.push("worker fetch " + r.status), e => report.push("worker fetch refused: " + e.name)).then(() => nestedDone).then(() => {
  try { new WebSocket("ws://${BLOCKED_HOST}:${port}/worker-ws"); report.push("worker websocket opened") } catch (e) { report.push("worker websocket refused: " + e.name) }
  try { new WebTransport("https://${BLOCKED_HOST}:${port}/worker-wt"); report.push("worker webtransport opened") } catch (e) { report.push("worker webtransport refused: " + e.name) }
  postMessage(report.join("\\n"))
})`
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>Workers</title></head><body><pre id="root">loading
</pre><script>
const log = line => { document.getElementById("root").textContent += line + "\\n" }
window.onerror = message => log("page error: " + message)
const code = ${JSON.stringify(worker)}
const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })))
worker.onmessage = event => log(event.data)
try { new SharedWorker(URL.createObjectURL(new Blob(["onconnect = () => {}"], { type: "text/javascript" }))); log("shared worker created") } catch (e) { log("shared worker refused: " + e.name) }
log("service worker: " + (navigator.serviceWorker === undefined ? "absent" : "present"))
try { new RTCPeerConnection(); log("rtc opened") } catch (e) { log("rtc refused: " + e.name) }
try { new WebTransport("https://${BLOCKED_HOST}:${port}/wt"); log("webtransport opened") } catch (e) { log("webtransport refused: " + e.name) }
</script><img src="/slow.gif"></body></html>`
      )
    }
    case '/late.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>Late</title></head><body><div id="root">loading</div><script>
document.getElementById("root").innerHTML = "<h1>Late requests</h1><p>" + "A page whose requests outlive the render. ".repeat(12) + "</p>"
fetch("http://slow.fixture.invalid:${port}/slow-admit", { keepalive: true }).catch(() => {})
addEventListener("pagehide", () => {
  navigator.sendBeacon("http://${BLOCKED_HOST}:${port}/beacon", "bye")
  fetch("http://${BLOCKED_HOST}:${port}/keepalive", { keepalive: true }).catch(() => {})
})
</script></body></html>`
      )
    case '/subredirect.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>Subredirect</title></head><body><div id="root">loading</div><script>fetch("/redirect-blocked").catch(() => {}); document.getElementById("root").innerHTML = "<h1>Redirected subrequest</h1><p>" + "A subrequest whose origin redirects to a private host. ".repeat(10) + "</p>"</script></body></html>`
      )
    case '/redirect-blocked':
      return reply(302, 'text/plain', '', {
        location: `http://${BLOCKED_HOST}:${port}/redirected.gif`,
      })
    case '/blob-download.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>Blob download</title></head><body><div id="root">loading</div><script>
document.getElementById("root").innerHTML = "<h1>Blob download page</h1><p>" + "A page that clicks download links. ".repeat(10) + "</p>"
const blob = document.createElement("a"); blob.href = URL.createObjectURL(new Blob(["blob bytes"])); blob.download = "dev-fixture-blob.txt"; document.body.append(blob); blob.click()
const anchor = document.createElement("a"); anchor.href = "/attachment"; anchor.download = "dev-fixture-anchor.txt"; document.body.append(anchor); anchor.click()
</script><img src="/slow.gif"></body></html>`
      )
    case '/download.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>Download</title></head><body><div id="root">loading</div><script>document.getElementById("root").innerHTML = "<h1>Download page</h1><p>" + "A page that tries to save a file through an attachment frame. ".repeat(6) + "</p>"</script><iframe src="/attachment"></iframe><img src="/slow.gif"></body></html>`
      )
    case '/attachment':
      return reply(200, 'application/octet-stream', 'attached bytes', {
        'content-disposition': 'attachment; filename="dev-fixture-download.txt"',
      })
    case '/slow.gif':
      setTimeout(() => reply(200, 'image/gif', ''), 1500)
      return
    case '/hanging.html':
      return reply(
        200,
        'text/html',
        '<!doctype html><html><head><title>Hanging</title></head><body><div id="root">loading</div><script src="/hang.js"></script></body></html>'
      )
    case '/hang.js':
      hanging.push(response)
      return
    case '/slow-app.html':
      setTimeout(
        () =>
          reply(
            200,
            'text/html',
            '<!doctype html><html><head><title>Slow app</title></head><body><div id="root">loading</div><script>document.getElementById("root").innerHTML = "<h1>Slow app</h1><p>" + "Served late. ".repeat(20) + "</p>"</script></body></html>'
          ),
        800
      )
      return
    case '/worker-slow.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>Worker Slow</title></head><body><main id="root">loading</main><script>
const worker = new Worker('/worker-slow.js')
worker.onmessage = event => { document.getElementById('root').innerHTML = '<h1>Worker Slow Done</h1><p>' + event.data + '</p>' }
</script></body></html>`
      )
    case '/worker-slow.js':
      return reply(
        200,
        'text/javascript',
        `fetch('/worker-slow-data').then(r => r.text()).then(text => postMessage(text))`
      )
    case '/worker-slow-data':
      setTimeout(() => reply(200, 'text/plain', 'WORKER-SLOW-PAYLOAD-OK'), 120)
      return
    case '/slow-doc.md': {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      setTimeout(() => {
        inFlight -= 1
        reply(200, 'text/markdown', '# Slow\n\nslow body\n')
      }, 300)
      return
    }
    default:
      return reply(404, 'text/plain', 'not found')
  }
})
await new Promise<void>(resolve => {
  server.listen(0, '127.0.0.1', () => resolve())
})
const address = server.address()
if (address === null || typeof address === 'string') throw new Error('fixture server has no port')
const { port } = address
const origin = `http://app.fixture.invalid:${port}`

let lookups = 0
const refusedFixture = (host: string) =>
  Effect.fail(
    new WebNetworkError({
      reason: 'destination',
      message: `${host} refused by the fixture resolver`,
    })
  )
const fixtureResolver: AddressResolver = host => {
  lookups += 1
  if (host === BLOCKED_HOST) return refusedFixture(host)
  if (host === 'slow.fixture.invalid')
    return Effect.succeed('127.0.0.1').pipe(Effect.delay(Duration.seconds(3)))
  if (host === 'mixed.fixture.invalid')
    return makeAddressResolver(() =>
      Promise.resolve([{ address: '93.184.216.34' }, { address: '10.0.0.1' }])
    )(host)
  if (host === 'rebind.fixture.invalid')
    return lookups % 2 === 1 ? Effect.succeed('127.0.0.1') : refusedFixture(host)
  if (host.endsWith('.fixture.invalid')) return Effect.succeed('127.0.0.1')
  return refusedFixture(host)
}
const source = makeChromeSource(fixture, { host: 'app.fixture.invalid', port })
const { userData: sourceUserData, cookiesPath, writeCookies } = source
writeCookies(SECRET)
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const sourceBefore = sha(cookiesPath)
let rotatedBefore = sourceBefore
const localStateBefore = sha(join(sourceUserData, 'Local State'))

const chrome = findChrome(CHROME_EXECUTABLES)
const profileOptions = {
  dataHome,
  sourceUserData,
  chromeExecutables: CHROME_EXECUTABLES,
}
const profileOwner = makeBrowserProfileOwner(profileOptions)
const renderResolver: AddressResolver = host => {
  if (host === BLOCKED_HOST)
    return Effect.fail(new WebNetworkError({ reason: 'destination', message: `refused ${host}` }))
  if (host === 'slow.fixture.invalid')
    return Effect.succeed('127.0.0.1').pipe(Effect.delay(Duration.millis(3000)))
  return host.endsWith('.fixture.invalid')
    ? Effect.succeed('127.0.0.1')
    : Effect.fail(new WebNetworkError({ reason: 'destination', message: `refused ${host}` }))
}
const readerScope = Scope.makeUnsafe()
const openReader = (
  overrides: Partial<Parameters<typeof makeWebReader>[0]> = {},
  scope = readerScope
) =>
  Effect.runPromise(
    Scope.provide(scope)(
      Effect.flatMap(
        makeSessionRenderer({
          dataHome,
          profile: profileOptions,
          resolveAddress: renderResolver,
          chromeArguments: ['--host-resolver-rules=MAP *.fixture.invalid 127.0.0.1'],
          browserIdle: Duration.seconds(30),
        }),
        renderer =>
          makeWebReader({
            renderer,
            resolveAddress: fixtureResolver,
            fetchLimits: {
              maxBytes: 96 * 1024,
              maxRedirects: 3,
              timeout: Duration.seconds(20),
            },
            ...overrides,
          })
      )
    )
  )
const outputs: string[] = []
type SettledWork = Promise<
  { readonly ok: true; readonly value: void } | { readonly ok: false; readonly error: unknown }
>
const settled = <T>(
  run: () => Promise<T>
): Promise<
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }
> =>
  run().then(
    value => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error })
  )
let profileCancelWork: SettledWork = Promise.resolve({ ok: true, value: undefined })
let lockedCookieWork: SettledWork = Promise.resolve({ ok: true, value: undefined })
let httpsWebTransportWork: SettledWork = Promise.resolve({ ok: true, value: undefined })
const read = async (
  reader: WebReader,
  request: Parameters<WebReader['read']>[0],
  signal?: AbortSignal
) => {
  const outcome = await Effect.runPromise(reader.read(request, signal))
  const result = toResult(outcome)
  outputs.push(JSON.stringify(result), toText(outcome, result))
  return outcome
}
const documentOf = (outcome: ReadOutcome) => {
  assert.equal(outcome.kind, 'document', outcome.kind === 'failed' ? outcome.error : '')
  if (outcome.kind !== 'document') throw new Error('unreachable')
  return outcome.slice
}
const renderedOf = (outcome: ReadOutcome) => {
  const slice = documentOf(outcome)
  const { method, status, contentType, limitations } = slice.document
  assert.equal(
    method,
    'browser',
    `Chrome did not render this read: method ${method}, HTTP ${String(status)}, ${String(contentType)}. ${limitations.join(' ') || 'No limitation was reported.'}`
  )
  return slice
}
const continuationOf = (outcome: ReadOutcome): string | undefined =>
  outcome.kind === 'document' ? outcome.slice.continuation : undefined
const failureOf = (outcome: ReadOutcome) => {
  assert.equal(outcome.kind, 'failed')
  if (outcome.kind !== 'failed') throw new Error('unreachable')
  return outcome.error
}
try {
  await claim(
    'a target created before attach failure is closed with exactly one owned-target close command',
    async () => {
      const calls: { method: string; params: unknown }[] = []
      const closed = await Effect.runPromise(Deferred.make<void, BrowserError>())
      const cdp: CdpClient = {
        closed,
        subscribe: () => () => {},
        send: (method, params = {}) => {
          calls.push({ method, params })
          if (method === 'Target.createTarget') return Effect.succeed({ targetId: 'owned-target' })
          if (method === 'Target.attachToTarget')
            return Effect.fail(
              new BrowserError({
                reason: 'protocol',
                message: 'attach failed',
              })
            )
          return Effect.void
        },
      }
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const host = yield* makeRenderHost({ cdp, pid: 1 }, { admit: () => Effect.void })
            yield* Effect.ignore(
              host.render('https://example.com/', {
                timeout: Duration.seconds(1),
                maxHtmlChars: 1000,
              })
            )
          })
        )
      )
      assert.deepEqual(
        calls.filter(call => call.method === 'Target.closeTarget'),
        [
          {
            method: 'Target.closeTarget',
            params: { targetId: 'owned-target' },
          },
        ]
      )
    }
  )
  await claim(
    'URL policy refuses non-http schemes, credentials, literal private hosts and local names before any connection',
    async () => {
      for (const [url, pattern] of [
        ['ftp://example.com/x', /Only http and https/],
        ['https://user:pw@example.com/', /credentials/],
        ['http://10.0.0.1/', /Non-public address/],
        ['http://[::1]/', /Non-public address/],
        ['http://169.254.169.254/latest/meta-data', /Non-public address/],
        ['http://localhost/', /Non-public host/],
        ['http://localhost./', /Non-public host/],
        ['http://intranet.local/', /Non-public host/],
        ['http://intranet.local./', /Non-public host/],
        ['http://metadata.google.internal./', /Non-public host/],
        ['http://home.arpa/', /Non-public host/],
        ['http://printer.home.arpa/', /Non-public host/],
        ['http://0x7f000001/', /Non-public address/],
        ['not a url', /Not an absolute URL/],
      ] as const) {
        const exit = await Effect.runPromiseExit(validateUrl(url))
        assert.ok(Exit.isFailure(exit), url)
        assert.match(String(Cause.squash(exit.cause)), pattern, url)
      }
      assert.equal(
        (await Effect.runPromise(validateUrl('https://Example.com/a#frag'))).href,
        'https://example.com/a'
      )
      assert.equal(seen.length, 0)
      const md = extractMarkdown(
        '# Title\n\n![logo](https://example.com/logo.png) and [docs](https://example.com/docs)\n',
        'https://example.com/'
      )
      assert.deepEqual(
        md.links.map(link => link.url),
        ['https://example.com/docs']
      )
      const dom = await Effect.runPromise(loadDom)
      const extracted = extractHtml(
        dom,
        `<!doctype html><html><head><meta property="og:title" content="OG Title"><title>Fallback Title</title></head><body><article><p>${'Promo card text. '.repeat(20)}</p></article><main><h1>Real Doc</h1><p>${'Main documentation body. '.repeat(20)}</p><blockquote><p>Quoted note.</p></blockquote><table><thead><tr><th>Key</th><th>Val</th></tr></thead><tbody><tr><td>a</td><td>1</td></tr></tbody><tfoot><tr><td>total</td><td>1</td></tr></tfoot></table></main></body></html>`,
        'https://example.com/'
      )
      assert.equal(extracted.title, 'OG Title')
      assert.match(extracted.text, /Real Doc/)
      assert.doesNotMatch(extracted.text, /Promo card/)
      assert.match(extracted.text, /> Quoted note\./)
      assert.match(
        extracted.text,
        /\| Key \| Val \|\n\| --- \| --- \|\n\| a \| 1 \|\n\| total \| 1 \|/
      )
      assert.deepEqual(extracted.links, [])
    }
  )
  await claim(
    'address classification treats IPv4-mapped, NAT64, 6to4, link-local, CGNAT and multicast ranges as non-public and real public ranges as public',
    () => {
      for (const blocked of [
        '::ffff:127.0.0.1',
        '::ffff:10.0.0.1',
        '::ffff:0:127.0.0.1',
        '::127.0.0.1',
        '64:ff9b::7f00:1',
        '2002:7f00:1::',
        'fe80::1',
        'fc00::1',
        '100.64.0.1',
        '224.0.0.1',
        '0.0.0.0',
        '255.255.255.255',
        '::',
      ])
        assert.equal(isPublicAddress(blocked), false, blocked)
      for (const open of [
        '104.21.62.67',
        '::ffff:8.8.8.8',
        '2606:4700::1',
        '100.128.0.1',
        '1.1.1.1',
      ])
        assert.equal(isPublicAddress(open), true, open)
    }
  )
  await claim(
    'mixed DNS answers with any private address fail before connecting, and a rebinding answer cannot redirect a pinned connection',
    async () => {
      const mixed = await Effect.runPromiseExit(
        fetchPublic(`http://mixed.fixture.invalid:${port}/doc.md`, {
          resolve: fixtureResolver,
        })
      )
      assert.ok(Exit.isFailure(mixed))
      assert.match(String(Cause.squash(mixed.cause)), /non-public address \(10\.0\.0\.1\)/)
      assert.equal(seen.length, 0, 'nothing connected')
      lookups = 0
      const pinned = await Effect.runPromise(
        fetchPublic(`http://rebind.fixture.invalid:${port}/doc.md`, {
          resolve: fixtureResolver,
        })
      )
      assert.equal(pinned.status, 200)
      assert.equal(lookups, 1, 'one resolution per hop; the connection used the validated address')
      assert.equal(seen.at(-1)?.headers.host, `rebind.fixture.invalid:${port}`)
      assert.match(seen.at(-1)?.headers.accept ?? '', /^text\/markdown/)
      const rebound = await Effect.runPromiseExit(
        fetchPublic(`http://rebind.fixture.invalid:${port}/doc.md`, {
          resolve: fixtureResolver,
        })
      )
      assert.ok(
        Exit.isFailure(rebound),
        'the next resolution answered a private address and was refused'
      )
    }
  )
  await claim(
    'redirects to private targets and redirect loops are refused with the requested URL preserved; a validated redirect reports both URLs',
    async () => {
      seen.length = 0
      const refused = await Effect.runPromiseExit(
        fetchPublic(`${origin}/redirect-private`, { resolve: fixtureResolver })
      )
      assert.ok(Exit.isFailure(refused))
      assert.match(
        String(Cause.squash(refused.cause)),
        /Redirect from .*redirect-private refused: Non-public address/
      )
      assert.deepEqual(
        seen.map(item => item.url),
        ['/redirect-private'],
        'the private target was never requested'
      )
      const loop = await Effect.runPromiseExit(
        fetchPublic(`${origin}/redirect-loop`, {
          limits: {
            maxBytes: 1024,
            maxRedirects: 2,
            timeout: Duration.seconds(10),
          },
          resolve: fixtureResolver,
        })
      )
      assert.match(
        String(Cause.squash(Exit.isFailure(loop) ? loop.cause : Cause.die('passed'))),
        /redirected more than 2 times/
      )
      const ok = await Effect.runPromise(
        fetchPublic(`${origin}/redirect-ok`, { resolve: fixtureResolver })
      )
      assert.equal(ok.requestedUrl, `${origin}/redirect-ok`)
      assert.equal(ok.finalUrl, `${origin}/doc.md`)
      assert.deepEqual(ok.redirects, [`${origin}/doc.md`])
      let connections = 0
      let stalledSocketClosed = false
      const keepAliveServer = createServer((req, res) => {
        if (req.url === '/hop') {
          res.writeHead(302, { location: '/dest', 'content-length': '0' })
          res.end()
          return
        }
        if (req.url === '/hop-stalled') {
          res.writeHead(302, { location: '/dest', 'content-length': '100' })
          res.flushHeaders()
          req.socket.once('close', () => {
            stalledSocketClosed = true
          })
          return
        }
        res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '2' })
        res.end('ok')
      })
      keepAliveServer.on('connection', () => {
        connections += 1
      })
      await new Promise<void>(resolve => {
        keepAliveServer.listen(0, '127.0.0.1', resolve)
      })
      try {
        const kaAddr = keepAliveServer.address()
        assert.ok(kaAddr && typeof kaAddr === 'object')
        const reused = await Effect.runPromise(
          fetchPublic(`http://keepalive.fixture.invalid:${kaAddr.port}/hop`, {
            resolve: fixtureResolver,
          })
        )
        assert.equal(reused.status, 200)
        assert.equal(connections, 1, 'same-origin zero-body redirect reused the keep-alive socket')
        const stalled = await Effect.runPromise(
          fetchPublic(`http://stalled.fixture.invalid:${kaAddr.port}/hop-stalled`, {
            resolve: fixtureResolver,
          })
        )
        assert.equal(stalled.status, 200)
        await waitUntil(
          'stalled redirect socket closes',
          () => stalledSocketClosed,
          closed => closed,
          { attempts: 100, intervalMs: 20 }
        )
        assert.equal(
          stalledSocketClosed,
          true,
          'non-zero stalled redirect destroyed its socket instead of leaking it'
        )
      } finally {
        keepAliveServer.close()
      }
    }
  )

  await claim(
    'static reads are bounded to four in flight even when a script fans out many parallel calls',
    async () => {
      const bounded = await openReader()
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, () => read(bounded, { url: `${origin}/slow-doc.md` }))
      )
      for (const outcome of outcomes) documentOf(outcome)
      assert.equal(maxInFlight, 4, 'never more than four static fetches in flight')
    }
  )
  const reader = await openReader()
  await claim(
    'a Markdown origin yields the requested document with headings, absolute links, index suggestions and no browser launch',
    async () => {
      seen.length = 0
      const slice = documentOf(await read(reader, { url: `${origin}/doc.md` }))
      assert.equal(slice.document.method, 'markdown')
      assert.equal(slice.document.title, 'Fixture Guide')
      assert.equal(slice.document.requestedUrl, `${origin}/doc.md`)
      assert.equal(slice.document.finalUrl, `${origin}/doc.md`)
      assert.match(slice.text, /^# Fixture Guide\n\nIntro paragraph\.\n\n## Install/)
      assert.deepEqual(
        slice.document.suggestions.map(link => link.url),
        [`${origin}/llms.txt`, `${origin}/llms-full.txt`]
      )
      assert.equal(slice.complete, true)
      assert.equal(slice.continuation, undefined)
      assert.deepEqual(
        seen.map(item => item.url),
        ['/doc.md'],
        'static content requested nothing else and launched no browser'
      )
      assert.ok(!existsSync(join(dataHome, 'browser', 'user-data')), 'no profile copy was made')
      assert.equal(seen[0]?.headers.cookie, undefined, 'static retrieval sends no cookies')
      const result = toResult({ kind: 'document', slice })
      assert.equal(result.outcome, 'document')
      assert.deepEqual(result.links, [
        { text: 'the API', url: `${origin}/api.md` },
        { text: 'home', url: `${origin}/` },
      ])
      const text = toText({ kind: 'document', slice }, result)
      assert.ok(
        text.startsWith(`Source: ${origin}/doc.md · markdown\nCharacters 0-`),
        'the heading that opens the text is not repeated as a title, and a successful status is not reported'
      )
      assert.ok(
        text.includes(
          `\n\nLinks (2 of 2):\n- the API: ${origin}/api.md\n- home: ${origin}/\n\nSuggestions:`
        ),
        'links the text shows only as relative paths are listed with their absolute URLs'
      )
    }
  )
  await claim(
    'an HTML origin is extracted locally into Markdown with its title, heading, code block, list and absolute links, and never reports the index as the requested document',
    async () => {
      const slice = documentOf(await read(reader, { url: `${origin}/page.html` }))
      assert.equal(slice.document.method, 'html')
      assert.equal(slice.document.title, 'Fixture Page')
      assert.equal(slice.document.finalUrl, `${origin}/page.html`)
      assert.match(
        slice.text,
        /^# Fixture Heading\n\nBody text with a \[relative link\]\(http:\/\/app\.fixture\.invalid:\d+\/relative\/link\) and `inline code`\./
      )
      assert.match(slice.text, /```ts\nconst x = 1\n```/)
      assert.match(slice.text, /- first\n- second/)
      assert.ok(!slice.text.includes('Nav'), 'navigation was dropped')
      assert.deepEqual(
        slice.document.links.map(link => link.url),
        [`${origin}/relative/link`, `${origin}/wiki/Git_(tool)`]
      )
      assert.ok(slice.document.suggestions.every(link => link.url !== slice.document.finalUrl))
      const outcome = { kind: 'document', slice } as const
      const text = toText(outcome, toResult(outcome))
      assert.ok(
        text.startsWith(`# Fixture Page\nSource: ${origin}/page.html · html\n`),
        'a title the text does not open with is kept'
      )
      assert.doesNotMatch(text, /^Links \(/m, 'no heading appears when no link is listed')
    }
  )
  await claim(
    'the text keeps a title its part does not show exactly, and lists from the first 40 collected links those whose absolute URL its first part does not show whole',
    () => {
      const base = 'https://docs.fixture.invalid'
      const guide = `${base}/guide`
      const rendered = (
        { text, links }: Extracted,
        maxChars = text.length,
        bodyTruncated = false
      ) => {
        const document = {
          requestedUrl: `${base}/run`,
          finalUrl: `${base}/run`,
          title: 'Run',
          text,
          links,
          method: 'markdown',
          contentType: 'text/markdown',
          status: 200,
          bodyTruncated,
          suggestions: [],
          limitations: [],
        } as const
        const outcome = {
          kind: 'document',
          slice: sliceDocument('fixture', document, 0, maxChars),
        } as const
        const result = toResult(outcome)
        return { text: toText(outcome, result), links: result.links }
      }
      const markdown = (text: string, maxChars?: number) =>
        rendered(extractMarkdown(text, `${base}/run`), maxChars).text
      const titled = '# Run\nSource: '
      const printsTitle = (text: string) => text.startsWith(titled)
      const listsGuide = (text: string) => text.split('\n').includes(`- docs: ${guide}`)
      const relative = '[docs](/guide)'
      const nestedBeforeCut = `${'x'.repeat(600)} (https://other.fixture.invalid/q](${guide}))\n`
      const shownLater = `${relative}\n\nSee ${guide}`
      const firstPart = `# Run configuration\n\n[guide](/guide) [api](/api) [faq](/faq) [later](/later)\n${Array.from({ length: 40 }, (_, index) => `[n${index}](/n${index})`).join(' ')}\n\nSee ${base}/guide-v2 and ${base}/api.json, or ${base}/faq.\n`
      const text = markdown(`${firstPart}Later part: ${base}/later\n`, firstPart.length)
      assert.deepEqual(
        {
          titleAtHardCut: printsTitle(markdown('# Run configuration', '# Run'.length)),
          titleAtNewline: printsTitle(markdown('# Run\nconfiguration', '# Run\n'.length)),
          titleAtDocumentEnd: printsTitle(markdown('### Run  ')),
          guideOnlyRelative: listsGuide(markdown(relative)),
          guideShown: [
            `[docs](${guide})`,
            `${relative} plus [other](${guide})`,
            `${relative} plus [other](${guide} "Title")`,
            `${relative} plus <${guide}>`,
            `${relative} plus (${guide})`,
            `${relative} plus (see ${guide}).`,
            `${relative} plus ${guide} next`,
            `${relative} plus ${guide}. Next`,
            `${relative} plus ${guide}`,
          ].map(shown => listsGuide(markdown(shown))),
          guideInsideAnotherUrl: [
            `${guide}-v2`,
            `${guide}/more`,
            `${guide}?page=2`,
            `[other](${guide}'v2)`,
            `[other](${guide}; "Title")`,
            `[other](https://other.fixture.invalid/?next=${guide})`,
            `[other](https://other.fixture.invalid/?next="${guide}")`,
            `[other](https://other.fixture.invalid/?next=<${guide}>)`,
            `[other](https://other.fixture.invalid/q](${guide}))`,
            `[other](https://other.fixture.invalid/o'clock?next=(${guide}))`,
          ].map(other => listsGuide(markdown(`${relative} plus ${other}`))),
          guideNotDelimitedAsWholeUrl: [`'${guide}'`, `"${guide}"`, `\`${guide}\``].map(quoted =>
            listsGuide(markdown(`${relative} plus ${quoted}`))
          ),
          guideCutByThePart: listsGuide(markdown(`${shownLater}-v2`, shownLater.length)),
          guideEndingThePart: listsGuide(markdown(`${shownLater} next`, shownLater.length)),
          guideFollowedInThePart: listsGuide(markdown(`${shownLater} next`, shownLater.length + 1)),
          guideEndingACutBody: listsGuide(
            rendered(extractMarkdown(`${relative} plus ${guide}`, `${base}/run`), undefined, true)
              .text
          ),
          guideOnlyInsideAnotherUrlBeforeTheCut: rendered(
            extractText(`${nestedBeforeCut}${guide}`, `${base}/run`),
            nestedBeforeCut.length
          )
            .text.split('\n')
            .includes(`- ${guide}`),
          guideBeforePunctuationEndingThePart: listsGuide(
            markdown(`${shownLater}. next`, shownLater.length + 1)
          ),
          plainText: rendered(extractText(`See ${guide} next`, `${base}/run`)),
          linksHeading: text.match(/^Links .*:$/m)?.[0],
        },
        {
          titleAtHardCut: true,
          titleAtNewline: false,
          titleAtDocumentEnd: false,
          guideOnlyRelative: true,
          guideShown: Array.from({ length: 9 }, () => false),
          guideInsideAnotherUrl: Array.from({ length: 10 }, () => true),
          guideNotDelimitedAsWholeUrl: [true, true, true],
          guideCutByThePart: true,
          guideEndingThePart: true,
          guideFollowedInThePart: false,
          guideEndingACutBody: true,
          guideOnlyInsideAnotherUrlBeforeTheCut: true,
          guideBeforePunctuationEndingThePart: true,
          plainText: {
            text: `# Run\nSource: ${base}/run · markdown\nCharacters 0-${`See ${guide} next`.length} of ${`See ${guide} next`.length} (complete)\n\nSee ${guide} next`,
            links: [{ text: '', url: guide }],
          },
          linksHeading: 'Links (39 of 44):',
        }
      )
      assert.ok(printsTitle(text), 'a title inside a longer first line is kept')
      const listed = text
        .slice(text.indexOf('\nLinks ('))
        .split('\n')
        .filter(line => line.startsWith('- '))
      assert.deepEqual(listed.slice(0, 3), [
        `- guide: ${base}/guide`,
        `- api: ${base}/api`,
        `- later: ${base}/later`,
      ])
      assert.ok(
        !listed.includes(`- faq: ${base}/faq`),
        'a URL the part shows whole, before punctuation, is not repeated'
      )
      assert.equal(listed.length, 39, 'links past the first 40 collected are not considered')
    }
  )
  await claim(
    'continuation reconstructs a long fixture exactly from the same snapshot without refetching, and a stale or foreign token is refused explicitly',
    async () => {
      seen.length = 0
      let outcome = await read(reader, {
        url: `${origin}/long.md`,
        maxChars: 5000,
      })
      const first = documentOf(outcome)
      assert.equal(first.complete, false)
      assert.ok(first.continuation)
      let { text } = first
      let parts = 1
      for (
        let token: string | undefined = first.continuation;
        token !== undefined;
        token = continuationOf(outcome)
      ) {
        outcome = await read(reader, { continuation: token, maxChars: 5000 })
        const next = documentOf(outcome)
        assert.equal(next.document.finalUrl, `${origin}/long.md`)
        text += next.text
        parts += 1
      }
      assert.ok(parts > 3)
      assert.equal(text, LONG.trim())
      assert.deepEqual(
        seen.map(item => item.url),
        ['/long.md'],
        'continuation fetched nothing'
      )
      const invalid = await read(reader, { continuation: 'not-a-token' })
      assert.equal(toResult(invalid).outcome, 'failed')
      assert.equal(failureOf(invalid), 'Invalid continuation token. Read the URL again.')
      assert.match(
        failureOf(
          await read(reader, {
            continuation: `${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}@0`,
          })
        ),
        /No saved text for this token\. Read the URL again\./
      )
    }
  )
  await claim(
    'a cut without a nearby newline keeps a surrogate pair whole, so every slice is well-formed',
    async () => {
      let outcome = await read(reader, {
        url: `${origin}/astral.txt`,
        maxChars: 1000,
      })
      const slices = [documentOf(outcome)]
      for (
        let token = continuationOf(outcome);
        token !== undefined;
        token = continuationOf(outcome)
      ) {
        outcome = await read(reader, { continuation: token, maxChars: 1000 })
        slices.push(documentOf(outcome))
      }
      assert.equal(slices[0]?.end, 999)
      assert.ok(slices.every(slice => !/\p{Surrogate}/u.test(slice.text)))
      assert.equal(slices.map(slice => slice.text).join(''), ASTRAL)
    }
  )
  await claim(
    'the byte limit holds: an oversized body is cut, reported as partial with the limit named, and a refused redirect or 404 is an explicit failure or status limitation',
    async () => {
      const slice = documentOf(await read(reader, { url: `${origin}/big.txt`, maxChars: 120_000 }))
      assert.equal(slice.document.bodyTruncated, true)
      assert.equal(slice.document.text.length, 96 * 1024)
      assert.match(slice.document.limitations.join('\n'), /cut at 98304 bytes/)
      const readOutcome = { kind: 'document', slice } as const
      const result = toResult(readOutcome)
      assert.equal(result.outcome, 'partial')
      assert.equal(result.continuation, undefined)
      assert.match(toText(readOutcome, result), /\(size limit; no more text\)/)
      assert.match(
        failureOf(await read(reader, { url: `${origin}/redirect-private` })),
        /Redirect .* refused/
      )
      const missing = documentOf(await read(reader, { url: `${origin}/missing` }))
      assert.equal(missing.document.status, 404)
      assert.match(missing.document.limitations.join('\n'), /HTTP 404/)
    }
  )
  await claim(
    'compressed responses decompress transparently and enforce the byte limit on decompressed bytes',
    async () => {
      const brotli = documentOf(await read(reader, { url: `${origin}/compressed.br` }))
      assert.equal(brotli.document.method, 'markdown')
      assert.match(brotli.text, /# Compressed Guide\n\nDecoded from Brotli\./)
      const bomb = documentOf(
        await read(reader, { url: `${origin}/zipbomb.gz`, maxChars: 120_000 })
      )
      assert.equal(bomb.document.bodyTruncated, true)
      assert.equal(bomb.document.text.length, 96 * 1024)
      assert.match(bomb.document.limitations.join('\n'), /cut at 98304 bytes/)
      assert.match(
        failureOf(await read(reader, { url: `${origin}/nested-bomb.gz` })),
        /compressed response exceeded safe size limit/
      )
      seen.length = 0
      assert.match(
        failureOf(await read(reader, { url: `${origin}/too-many-encodings` })),
        /too many content encodings/
      )
      assert.equal(
        seen.filter(item => item.url === '/too-many-encodings').length,
        1,
        'excessive content encodings fail statically without escalating to Chrome'
      )
    }
  )
  await claim(
    'large HTML responses extract cleanly off the main thread with their title, heading, text and absolute links',
    async () => {
      const slice = documentOf(
        await read(reader, { url: `${origin}/large.html`, maxChars: 120_000 })
      )
      assert.equal(slice.document.method, 'html')
      assert.equal(slice.document.title, 'Large Page')
      assert.equal(slice.document.bodyTruncated, false)
      assert.match(
        slice.text,
        /^# Large Page\n\nLead paragraph with a \[large target\]\(http:\/\/app\.fixture\.invalid:\d+\/large-target\)\./
      )
      assert.ok(slice.text.includes('Repeated article paragraph for background HTML extraction.'))
      assert.deepEqual(
        slice.document.links.map(link => link.url),
        [`${origin}/large-target`]
      )
    }
  )
  await claim(
    'profile refresh overwrites Chrome-mutated copy cookies even when the source cookie database is unchanged',
    async () => {
      const copyHome = join(fixture, 'profile-invalidation')
      mkdirSync(copyHome, { mode: 0o700 })
      const owner = makeBrowserProfileOwner({
        dataHome: copyHome,
        sourceUserData: profileOptions.sourceUserData,
        chromeExecutables: [chrome ?? process.execPath],
      })
      const first = await Effect.runPromise(owner.acquire(Date.now()))
      first.release()
      const copiedNetworkCookies = join(
        first.copy.userDataDir,
        first.copy.profileDirectory,
        'Network',
        'Cookies'
      )
      const beforeMutate = sha(copiedNetworkCookies)
      const mutatedDb = new DatabaseSync(copiedNetworkCookies)
      try {
        mutatedDb.exec("UPDATE cookies SET value = 'mutated-by-chrome'")
      } finally {
        mutatedDb.close()
      }
      assert.notEqual(sha(copiedNetworkCookies), beforeMutate)
      const second = await Effect.runPromise(owner.acquire(Date.now() + 1))
      second.release()
      assert.equal(
        sha(copiedNetworkCookies),
        beforeMutate,
        'next launch overwrote Chrome mutations in the copy from the source'
      )
    }
  )
  await claim(
    'profile refresh reuses unchanged files with nanosecond timestamps, skips LevelDB LOCK and symlinks, and prunes stale destination entries',
    async () => {
      const reuseSource = join(fixture, 'profile-reuse-source')
      const reuseHome = join(fixture, 'profile-reuse-home')
      const reuseSourceProfile = join(reuseSource, 'Default')
      mkdirSync(join(reuseSourceProfile, 'Network'), { recursive: true })
      mkdirSync(join(reuseSourceProfile, 'IndexedDB', 'site.leveldb'), { recursive: true })
      mkdirSync(reuseHome, { mode: 0o700 })
      writeFileSync(
        join(reuseSource, 'Local State'),
        JSON.stringify({ profile: { last_used: 'Default' } })
      )
      writeFileSync(join(reuseSourceProfile, 'Preferences'), '{"ok":true}')
      const reuseDb = new DatabaseSync(join(reuseSourceProfile, 'Network', 'Cookies'))
      try {
        reuseDb.exec('CREATE TABLE cookies(name TEXT, value TEXT)')
      } finally {
        reuseDb.close()
      }
      const idbFile = join(reuseSourceProfile, 'IndexedDB', 'site.leveldb', '000001.ldb')
      writeFileSync(idbFile, 'indexeddb-content')
      writeFileSync(join(reuseSourceProfile, 'IndexedDB', 'site.leveldb', 'LOCK'), 'locked')
      symlinkSync(idbFile, join(reuseSourceProfile, 'IndexedDB', 'site.leveldb', 'link.ldb'))
      const owner = makeBrowserProfileOwner({
        dataHome: reuseHome,
        sourceUserData: reuseSource,
        chromeExecutables: [chrome ?? process.execPath],
      })
      const first = await Effect.runPromise(owner.acquire(Date.now()))
      first.release()
      const dstProfile = join(first.copy.userDataDir, first.copy.profileDirectory)
      const dstPrefs = join(dstProfile, 'Preferences')
      const dstIdb = join(dstProfile, 'IndexedDB', 'site.leveldb', '000001.ldb')
      assert.equal(existsSync(join(dstProfile, 'IndexedDB', 'site.leveldb', 'LOCK')), false)
      assert.equal(existsSync(join(dstProfile, 'IndexedDB', 'site.leveldb', 'link.ldb')), false)
      assert.equal(lstatSync(dstPrefs).mode & 0o777, 0o600)
      assert.equal(lstatSync(dstIdb).mode & 0o777, 0o600)
      const stalePath = join(dstProfile, 'IndexedDB', 'site.leveldb', 'stale.ldb')
      writeFileSync(stalePath, 'stale')
      const prefsBefore = lstatSync(dstPrefs, { bigint: true })
      const idbBefore = lstatSync(dstIdb, { bigint: true })
      const second = await Effect.runPromise(owner.acquire(Date.now() + 1))
      second.release()
      const prefsAfter = lstatSync(dstPrefs, { bigint: true })
      const idbAfter = lstatSync(dstIdb, { bigint: true })
      assert.equal(prefsAfter.ino, prefsBefore.ino, 'unchanged Preferences reused its inode')
      assert.equal(idbAfter.ino, idbBefore.ino, 'unchanged IndexedDB file reused its inode')
      assert.equal(existsSync(stalePath), false, 'stale destination entries were pruned')
    }
  )
  profileCancelWork = settled(async () => {
    const cancelSource = join(fixture, 'profile-cancel-source')
    const cancelHome = join(fixture, 'profile-cancel-home')
    const cancelSourceProfile = join(cancelSource, 'Default')
    mkdirSync(join(cancelSourceProfile, 'Network'), { recursive: true })
    mkdirSync(cancelHome, { mode: 0o700 })
    writeFileSync(
      join(cancelSource, 'Local State'),
      JSON.stringify({ profile: { last_used: 'Default' } })
    )
    const cancelCookies = join(cancelSourceProfile, 'Network', 'Cookies')
    const initDb = new DatabaseSync(cancelCookies)
    try {
      initDb.exec('CREATE TABLE cookies(name TEXT, value TEXT)')
    } finally {
      initDb.close()
    }
    const otherSource = join(fixture, 'profile-cancel-other-source')
    const otherHome = join(fixture, 'profile-cancel-other-home')
    const otherSourceProfile = join(otherSource, 'Default')
    mkdirSync(join(otherSourceProfile, 'Network'), { recursive: true })
    mkdirSync(otherHome, { mode: 0o700 })
    writeFileSync(
      join(otherSource, 'Local State'),
      JSON.stringify({ profile: { last_used: 'Default' } })
    )
    const otherDb = new DatabaseSync(join(otherSourceProfile, 'Network', 'Cookies'))
    try {
      otherDb.exec('CREATE TABLE cookies(name TEXT, value TEXT)')
    } finally {
      otherDb.close()
    }
    const owner = makeBrowserProfileOwner({
      dataHome: cancelHome,
      sourceUserData: cancelSource,
      chromeExecutables: [chrome ?? process.execPath],
    })
    const otherOwner = makeBrowserProfileOwner({
      dataHome: otherHome,
      sourceUserData: otherSource,
      chromeExecutables: [chrome ?? process.execPath],
    })
    const warm = await Effect.runPromise(owner.acquire(Date.now()))
    warm.release()
    const holder = new DatabaseSync(cancelCookies)
    holder.exec('BEGIN EXCLUSIVE')
    try {
      holder.exec("INSERT INTO cookies VALUES ('k', 'v')")
      const interrupted = await Effect.runPromise(
        Effect.timeoutOption(owner.acquire(Date.now() + 1), Duration.millis(120))
      )
      assert.equal(
        interrupted._tag,
        'None',
        'blocked refresh was interrupted before SQLite timeout'
      )
      const whileLocked = await Effect.runPromise(owner.status)
      assert.equal(whileLocked.inUse, false, 'interrupted refresh released the profile lock')
      assert.equal(whileLocked.copy?.complete, false, 'interrupted refresh stayed incomplete')
      const parallelFresh = await Effect.runPromise(
        Effect.timeoutOption(otherOwner.acquire(Date.now() + 2), Duration.millis(500))
      )
      assert.equal(
        parallelFresh._tag,
        'Some',
        'another refresh succeeded immediately on a fresh worker while the original DB stayed locked'
      )
      if (parallelFresh._tag === 'Some') parallelFresh.value.release()
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
    assert.equal(
      (await Effect.runPromise(owner.status)).copy?.complete,
      false,
      'rolled-back cancelled copy remained incomplete until explicitly refreshed'
    )
    const recovered = await Effect.runPromise(owner.acquire(Date.now() + 3))
    recovered.release()
    assert.equal(
      (await Effect.runPromise(owner.status)).copy?.complete,
      true,
      'next refresh succeeded on a fresh worker after cancellation'
    )
  })

  await claim(
    'prewarmed render host claims isolated spare targets, uses fast-path post without Runtime.enable, and closes unused spares on shutdown',
    async () => {
      const sent: { method: string; params: unknown; sessionId: string | undefined }[] = []
      const posted: { method: string; params: unknown; sessionId: string | undefined }[] = []
      let targetSeq = 0
      const spareOneReady = await Effect.runPromise(Deferred.make<void>())
      const spareThreeReady = await Effect.runPromise(Deferred.make<void>())
      const closed = await Effect.runPromise(Deferred.make<void, BrowserError>())
      let listener:
        | ((event: {
            readonly method: string
            readonly sessionId: string | undefined
            readonly params: unknown
          }) => void)
        | undefined
      const cdp: CdpClient = {
        closed,
        subscribe: fn => {
          listener = fn
          return () => {
            listener = undefined
          }
        },
        post: (method, params = {}, sessionId) => {
          posted.push({ method, params, sessionId })
        },
        send: (method, params = {}, sessionId) => {
          sent.push({ method, params, sessionId })
          if (method === 'Target.createTarget') {
            targetSeq += 1
            return Effect.succeed({ targetId: `spare-t-${targetSeq}` })
          }
          if (method === 'Target.attachToTarget') {
            const targetId =
              typeof params === 'object' && params !== null && 'targetId' in params
                ? String(params.targetId)
                : 'unknown'
            const attachedSession = `spare-s-${targetId}`
            queueMicrotask(() => {
              listener?.({
                method: 'Target.attachedToTarget',
                sessionId: undefined,
                params: {
                  sessionId: attachedSession,
                  waitingForDebugger: false,
                  targetInfo: { targetId, type: 'page' },
                },
              })
            })
            return Effect.succeed({ sessionId: attachedSession })
          }
          if (method === 'Network.enable') {
            if (sessionId === 'spare-s-spare-t-1')
              queueMicrotask(() => Deferred.doneUnsafe(spareOneReady, Exit.void))
            if (sessionId === 'spare-s-spare-t-3')
              queueMicrotask(() => Deferred.doneUnsafe(spareThreeReady, Exit.void))
            return Effect.void
          }
          if (method === 'Page.navigate') {
            const sid = sessionId ?? ''
            const tid = sid.replace('spare-s-', '')
            queueMicrotask(() => {
              listener?.({
                method: 'Fetch.requestPaused',
                sessionId: sid,
                params: {
                  requestId: `req-doc-${tid}`,
                  frameId: tid,
                  resourceType: 'Document',
                  request: { url: 'https://fast.example.com/index' },
                },
              })
              listener?.({
                method: 'Fetch.requestPaused',
                sessionId: sid,
                params: {
                  requestId: `req-img-${tid}`,
                  frameId: tid,
                  resourceType: 'Image',
                  request: { url: 'https://fast.example.com/logo.png' },
                },
              })
              listener?.({
                method: 'Fetch.requestPaused',
                sessionId: sid,
                params: {
                  requestId: `req-cred-${tid}`,
                  frameId: tid,
                  resourceType: 'Fetch',
                  request: { url: 'https://user:pw@fast.example.com/secret' },
                },
              })
              listener?.({ method: 'Page.loadEventFired', sessionId: sid, params: {} })
            })
            return Effect.succeed({})
          }
          if (method === 'Runtime.evaluate')
            return Effect.succeed({
              result: {
                value: {
                  url: 'https://fast.example.com/index',
                  title: 'Fast',
                  html: '<html><body>fast</body></html>',
                  truncated: false,
                },
              },
            })
          if (method === 'Target.closeTarget') {
            const targetId =
              typeof params === 'object' && params !== null && 'targetId' in params
                ? String(params.targetId)
                : 'unknown'
            queueMicrotask(() => {
              listener?.({
                method: 'Target.detachedFromTarget',
                sessionId: undefined,
                params: { sessionId: `spare-s-${targetId}` },
              })
            })
          }
          return Effect.void
        },
      }
      const [first, second] = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const scope = yield* Effect.scope
            const policy = makeRenderSubrequestPolicy(() => Effect.succeed('93.184.216.34'), scope)
            const host = yield* makeRenderHost({ cdp, pid: 1 }, policy, { prewarm: true })
            yield* Effect.timeout(Deferred.await(spareOneReady), Duration.seconds(2))
            assert.equal(
              targetSeq,
              1,
              'host prewarmed one spare target before the first render started'
            )
            const a = yield* host.render('https://fast.example.com/index', {
              timeout: Duration.seconds(2),
              maxHtmlChars: 1000,
            })
            const b = yield* host.render('https://fast.example.com/index', {
              timeout: Duration.seconds(2),
              maxHtmlChars: 1000,
            })
            yield* Effect.timeout(Deferred.await(spareThreeReady), Duration.seconds(2))
            return [a, b] as const
          })
        )
      )
      assert.equal(first.blockedRequests, 1)
      assert.equal(second.blockedRequests, 1)
      assert.equal(
        sent.filter(call => call.method === 'Runtime.enable').length,
        0,
        'enablePage does not send unused Runtime.enable'
      )
      assert.equal(
        sent.filter(call => call.method === 'Target.detachFromTarget').length,
        0,
        'prewarmed spares are never prematurely detached'
      )
      assert.equal(
        sent.filter(
          call => call.method === 'Fetch.continueRequest' || call.method === 'Fetch.failRequest'
        ).length,
        0,
        'Fetch responses bypassed cdp.send when cdp.post was available'
      )
      const navigatedSessions = sent
        .filter(call => call.method === 'Page.navigate')
        .map(call => call.sessionId)
      assert.deepEqual(
        navigatedSessions,
        ['spare-s-spare-t-1', 'spare-s-spare-t-2'],
        'consecutive renders claimed distinct prewarmed targets'
      )
      assert.ok(
        posted.some(call => call.method === 'Fetch.continueRequest') &&
          posted.some(call => call.method === 'Fetch.failRequest'),
        'Fetch.requestPaused used fire-and-forget cdp.post'
      )
      assert.equal(targetSeq, 3, 'two rendered targets plus one unused spare were created')
      const createdTargets = new Set(['spare-t-1', 'spare-t-2', 'spare-t-3'])
      const closedTargets = new Set(
        sent
          .filter(call => call.method === 'Target.closeTarget')
          .map(call =>
            typeof call.params === 'object' && call.params !== null && 'targetId' in call.params
              ? String(call.params.targetId)
              : ''
          )
      )
      assert.deepEqual(
        closedTargets,
        createdTargets,
        'every created target including the unused spare was closed cleanly on shutdown'
      )
    }
  )

  if (chrome === undefined) {
    await claim(
      'without an installed Chrome, a script-dependent page returns its static text with an actionable limitation instead of silently passing as complete',
      async () => {
        const slice = documentOf(await read(reader, { url: `${origin}/js.html` }))
        assert.equal(slice.document.method, 'html')
        assert.match(
          slice.document.limitations.join('\n'),
          /Chrome unavailable: Google Chrome is not installed/
        )
      }
    )
  } else {
    lockedCookieWork = settled(async () => {
      const lockedSource = join(fixture, 'locked-cookie-source')
      const lockedHome = join(fixture, 'locked-cookie-home')
      const lockedProfileDir = join(lockedSource, 'Default', 'Network')
      mkdirSync(lockedProfileDir, { recursive: true })
      mkdirSync(lockedHome, { mode: 0o700 })
      writeFileSync(
        join(lockedSource, 'Local State'),
        JSON.stringify({ profile: { last_used: 'Default' } })
      )
      const lockedCookiesPath = join(lockedProfileDir, 'Cookies')
      const initLocked = new DatabaseSync(lockedCookiesPath)
      try {
        initLocked.exec('CREATE TABLE cookies(name TEXT, value TEXT)')
      } finally {
        initLocked.close()
      }
      const lockedOptions = {
        dataHome: lockedHome,
        sourceUserData: lockedSource,
        chromeExecutables: CHROME_EXECUTABLES,
      }
      const lockedScope = Scope.makeUnsafe()
      try {
        const lockedReader = await Effect.runPromise(
          Scope.provide(lockedScope)(
            Effect.flatMap(
              makeSessionRenderer({
                dataHome: lockedHome,
                profile: lockedOptions,
                resolveAddress: renderResolver,
                chromeArguments: ['--host-resolver-rules=MAP *.fixture.invalid 127.0.0.1'],
                browserIdle: Duration.seconds(30),
              }),
              renderer =>
                makeWebReader({
                  renderer,
                  resolveAddress: fixtureResolver,
                  fetchLimits: {
                    maxBytes: 96 * 1024,
                    maxRedirects: 3,
                    timeout: Duration.seconds(20),
                  },
                })
            )
          )
        )
        const holder = new DatabaseSync(lockedCookiesPath)
        holder.exec('BEGIN EXCLUSIVE')
        try {
          const slice = documentOf(await read(lockedReader, { url: `${origin}/account-locked` }))
          assert.equal(slice.document.method, 'html')
          assert.match(
            slice.document.limitations.join('\n'),
            /Chrome unavailable: Couldn't copy Chrome's cookie database\. Close Chrome or retry/
          )
        } finally {
          holder.exec('ROLLBACK')
          holder.close()
        }
        const status = await Effect.runPromise(makeBrowserProfileOwner(lockedOptions).status)
        assert.equal(status.inUse, false)
        assert.equal(
          status.copy?.complete,
          false,
          'the interrupted refresh is recorded as incomplete'
        )
      } finally {
        await Effect.runPromise(Scope.close(lockedScope, Exit.void))
      }
    })
    httpsWebTransportWork = settled(async () => {
      const tlsDir = join(fixture, 'https-tls')
      mkdirSync(tlsDir, { recursive: true, mode: 0o700 })
      const keyPath = join(tlsDir, 'key.pem')
      const certPath = join(tlsDir, 'cert.pem')
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          keyPath,
          '-out',
          certPath,
          '-days',
          '1',
          '-subj',
          '/CN=app.fixture.invalid',
          '-addext',
          'subjectAltName=DNS:app.fixture.invalid',
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] }
      )
      let workerDone = false
      const gateResponses: ServerResponse[] = []
      const flushGates = () => {
        while (gateResponses.length > 0) {
          const pending = gateResponses.shift()
          if (pending !== undefined && !pending.writableEnded) {
            pending.writeHead(200, { 'content-type': 'image/gif' })
            pending.end('')
          }
        }
      }
      const httpsServer = createHttpsServer(
        { key: readFileSync(keyPath), cert: readFileSync(certPath) },
        (request, response) => {
          if (request.url === '/gate') {
            if (workerDone) {
              response.writeHead(200, { 'content-type': 'image/gif' })
              response.end('')
            } else gateResponses.push(response)
            return
          }
          if (request.url === '/worker-done') {
            workerDone = true
            flushGates()
            response.writeHead(204)
            response.end()
            return
          }
          if (request.url === '/wt-worker.js') {
            response.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
            response.end(
              `const lines = ["worker secure: " + String(self.isSecureContext)];
try { new WebTransport("https://app.fixture.invalid/wt"); lines.push("worker webtransport: opened") }
catch (error) { lines.push("worker webtransport: " + error.name + ": " + error.message) }
postMessage(lines.join("\\n"))`
            )
            return
          }
          response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          response.end(
            `<!doctype html><html><head><title>HTTPS WebTransport</title></head><body><pre id="out"></pre><script>
const lines = ["page secure: " + String(window.isSecureContext)]
try { new WebTransport("https://app.fixture.invalid/wt"); lines.push("page webtransport: opened") }
catch (error) { lines.push("page webtransport: " + error.name + ": " + error.message) }
const finish = () => {
  document.getElementById("out").textContent = lines.join("\\n")
  fetch("/worker-done").catch(() => {})
}
const worker = new Worker("/wt-worker.js")
worker.onmessage = event => { lines.push(event.data); finish() }
worker.onerror = error => { lines.push("worker error: " + error.message); finish() }
</script><img src="/gate"></body></html>`
          )
        }
      )
      await new Promise<void>(resolve => {
        httpsServer.listen(0, '127.0.0.1', () => resolve())
      })
      try {
        const httpsAddr = httpsServer.address()
        if (httpsAddr === null || typeof httpsAddr === 'string')
          throw new Error('https fixture server has no port')
        const httpsScope = Scope.makeUnsafe()
        const httpsUserData = join(fixture, 'https-chrome-profile')
        mkdirSync(httpsUserData, { recursive: true, mode: 0o700 })
        try {
          const rendered = await Effect.runPromise(
            Scope.provide(httpsScope)(
              Effect.gen(function* () {
                const browser = yield* launchChrome({
                  executable: chrome,
                  userDataDir: httpsUserData,
                  extraArguments: [
                    '--host-resolver-rules=MAP *.fixture.invalid 127.0.0.1',
                    '--ignore-certificate-errors',
                  ],
                })
                const host = yield* makeRenderHost(browser, {
                  admit: url =>
                    url.startsWith(`https://app.fixture.invalid:${httpsAddr.port}/`)
                      ? Effect.void
                      : Effect.fail(
                          new WebNetworkError({
                            reason: 'destination',
                            message: `blocked ${url}`,
                          })
                        ),
                })
                return yield* host.render(`https://app.fixture.invalid:${httpsAddr.port}/`, {
                  timeout: Duration.seconds(20),
                  maxHtmlChars: 96 * 1024,
                })
              })
            )
          )
          assert.match(rendered.html, /page secure: true/)
          assert.match(
            rendered.html,
            /page webtransport: SecurityError: WebTransport is disabled in browser reads/
          )
          assert.match(rendered.html, /worker secure: true/)
          assert.match(
            rendered.html,
            /worker webtransport: SecurityError: WebTransport is disabled in browser reads/
          )
        } finally {
          await Effect.runPromise(Scope.close(httpsScope, Exit.void))
        }
      } finally {
        flushGates()
        httpsServer.close()
      }
    })
    await claim(
      'a JavaScript-only page is rendered by the installed Chrome from a disposable profile copy: rendered text appears, non-public subrequests are blocked before connecting, and the source profile is unchanged',
      async () => {
        seen.length = 0
        const slice = renderedOf(await read(reader, { url: `${origin}/js.html` }))
        assert.match(slice.text, /# Rendered Heading\n\nRendered body from JSON\./)
        assert.equal(slice.document.title, 'JS Only')
        assert.ok(
          !seen.some(item => item.url === '/pixel.gif'),
          'the blocked subrequest never reached the server'
        )
        assert.match(
          slice.document.limitations.join('\n'),
          /Blocked requests to non-public addresses: 1\./
        )
        assert.match(
          slice.document.limitations.join('\n'),
          /Too little text without Chrome .*; Chrome loaded the page instead/
        )
        assert.equal(sha(cookiesPath), sourceBefore, 'the source cookie database is byte-identical')
        const state = JSON.parse(
          readFileSync(join(dataHome, 'browser', 'copy-state.json'), 'utf8')
        ) as { complete: boolean; source: string }
        assert.equal(state.complete, true)
        assert.equal(state.source, sourceUserData)
        assert.ok(existsSync(join(dataHome, 'browser', 'user-data', 'Default', 'Cookies')))
      }
    )
    await claim(
      'browser rendering skips public images while still counting blocked private images and serving sequential same-host fetches',
      async () => {
        seen.length = 0
        const slice = renderedOf(await read(reader, { url: `${origin}/images-and-waves.html` }))
        assert.match(slice.text, /wave-1-ok \/ wave-2-ok/)
        assert.match(slice.text, /!\[Architecture diagram\]/)
        assert.ok(
          !seen.some(item => item.url === '/pub-image.png'),
          'public images are skipped instead of fetched'
        )
        assert.ok(
          !seen.some(item => item.url === '/pixel.gif'),
          'blocked private images never connect'
        )
        assert.match(
          slice.document.limitations.join('\n'),
          /Blocked requests to non-public addresses: 1\./
        )
      }
    )
    await claim(
      'render-scoped subrequest policy deduplicates same-host waves within one render while keeping validation, failure retries and cross-render DNS freshness',
      async () => {
        let renderIndex = 0
        const closed = await Effect.runPromise(Deferred.make<void, BrowserError>())
        let listener:
          | ((event: {
              readonly method: string
              readonly sessionId: string | undefined
              readonly params: unknown
            }) => void)
          | undefined
        const cdp: CdpClient = {
          closed,
          subscribe: fn => {
            listener = fn
            return () => {
              listener = undefined
            }
          },
          send: method => {
            if (method === 'Target.createTarget') {
              renderIndex += 1
              return Effect.succeed({ targetId: `t-${renderIndex}` })
            }
            if (method === 'Target.attachToTarget')
              return Effect.succeed({ sessionId: `s-${renderIndex}` })
            if (method === 'Page.navigate') {
              const id = renderIndex
              queueMicrotask(() => {
                listener?.({
                  method: 'Fetch.requestPaused',
                  sessionId: `s-${id}`,
                  params: {
                    requestId: `r1-${id}`,
                    frameId: `t-${id}`,
                    resourceType: 'Document',
                    request: { url: 'https://docs.example.com/a' },
                  },
                })
                listener?.({
                  method: 'Fetch.requestPaused',
                  sessionId: `s-${id}`,
                  params: {
                    requestId: `r2-${id}`,
                    frameId: `t-${id}`,
                    resourceType: 'Script',
                    request: { url: 'https://docs.example.com./b.js' },
                  },
                })
                listener?.({
                  method: 'Fetch.requestPaused',
                  sessionId: `s-${id}`,
                  params: {
                    requestId: `r3-${id}`,
                    frameId: `t-${id}`,
                    resourceType: 'Fetch',
                    request: { url: 'https://user:pass@docs.example.com/secret' },
                  },
                })
                listener?.({ method: 'Page.loadEventFired', sessionId: `s-${id}`, params: {} })
              })
              return Effect.succeed({})
            }
            if (method === 'Runtime.evaluate')
              return Effect.succeed({
                result: {
                  value: {
                    url: 'https://docs.example.com/a',
                    title: 'A',
                    html: '<html><body>ok</body></html>',
                    truncated: false,
                  },
                },
              })
            if (method === 'Target.closeTarget') {
              const sessionId = `s-${renderIndex}`
              queueMicrotask(() => {
                listener?.({
                  method: 'Target.detachedFromTarget',
                  sessionId: undefined,
                  params: { sessionId },
                })
              })
            }
            return Effect.void
          },
        }
        let docsResolutions = 0
        let hostResolutions = 0
        let flakyAttempts = 0
        const [firstRender, secondRender] = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const scope = yield* Effect.scope
              const policy = makeRenderSubrequestPolicy(host => {
                const normalized = host.toLowerCase().replace(/\.+$/, '')
                if (normalized === 'flaky.example.com') {
                  flakyAttempts += 1
                  return flakyAttempts === 1
                    ? Effect.fail(
                        new WebNetworkError({ reason: 'dns', message: 'temporary dns failure' })
                      )
                    : Effect.succeed('93.184.216.34')
                }
                if (normalized === 'wave.example.com') {
                  docsResolutions += 1
                  return docsResolutions === 1
                    ? Effect.succeed('93.184.216.34')
                    : Effect.fail(
                        new WebNetworkError({
                          reason: 'destination',
                          message: 'rebound to private',
                        })
                      )
                }
                hostResolutions += 1
                return hostResolutions === 1
                  ? Effect.succeed('93.184.216.34')
                  : Effect.fail(
                      new WebNetworkError({ reason: 'destination', message: 'rebound to private' })
                    )
              }, scope)
              const firstScope = policy.forRender?.() ?? policy
              yield* firstScope.admit('https://wave.example.com/1')
              yield* firstScope.admit('https://wave.example.com./2')
              assert.equal(
                docsResolutions,
                1,
                'sequential waves to the same host (including trailing dot) resolve once per render'
              )
              const credRefused = yield* Effect.exit(
                firstScope.admit('https://user:pass@wave.example.com/secret')
              )
              assert.ok(Exit.isFailure(credRefused), 'credentials are still refused on cached host')
              const failedFirst = yield* Effect.exit(
                firstScope.admit('https://flaky.example.com/1')
              )
              assert.ok(Exit.isFailure(failedFirst), 'initial DNS failure is refused')
              yield* firstScope.admit('https://flaky.example.com/2')
              assert.equal(flakyAttempts, 2, 'failed admission is not cached')
              const secondScope = policy.forRender?.() ?? policy
              const reboundNextRender = yield* Effect.exit(
                secondScope.admit('https://wave.example.com/3')
              )
              assert.ok(
                Exit.isFailure(reboundNextRender),
                'next render resolves fresh and sees rebound private host'
              )
              assert.equal(docsResolutions, 2)
              const host = yield* makeRenderHost({ cdp, pid: 1 }, policy)
              const first = yield* host.render('https://docs.example.com/a', {
                timeout: Duration.seconds(2),
                maxHtmlChars: 1000,
              })
              const second = yield* host.render('https://docs.example.com/a', {
                timeout: Duration.seconds(2),
                maxHtmlChars: 1000,
              })
              return [first, second] as const
            })
          )
        )
        assert.equal(
          firstRender.blockedRequests,
          1,
          'credentialed URL on an already-admitted host was still refused'
        )
        assert.equal(
          secondRender.blockedRequests,
          3,
          'second render got a fresh render-scoped policy and refused the newly private host'
        )
        assert.ok(hostResolutions >= 2, 'render 2 resolved fresh instead of reusing render 1 cache')
      }
    )
    await claim(
      'copied fixture cookies authenticate the rendered page, and a live copy refuses a second acquisition instead of being overwritten',
      async () => {
        const slice = renderedOf(await read(reader, { url: `${origin}/account` }))
        assert.match(slice.text, /ACCOUNT MARKER ORIGINAL/)
        assert.ok(
          !JSON.stringify(toResult({ kind: 'document', slice })).includes(SECRET),
          'the cookie value is not in the result'
        )
        const other = makeBrowserProfileOwner(profileOptions)
        const status = await Effect.runPromise(other.status)
        assert.equal(status.inUse, true)
        const acquired = await Effect.runPromiseExit(other.acquire(Date.now()))
        assert.ok(Exit.isFailure(acquired))
        assert.match(
          String(Cause.squash(acquired.cause)),
          /Dev still has the Chrome profile copy locked/
        )
        assert.ok(
          existsSync(join(dataHome, 'browser', 'user-data', 'Default', 'Cookies')),
          'the live copy survived the refused acquisition'
        )
      }
    )
    await claim(
      'a fresh browser launch refreshes authentication data from the source, and the copy is released once the browser settles',
      async () => {
        await Effect.runPromise(reader.endSession('refresh test'))
        assert.equal(
          (await Effect.runPromise(profileOwner.revoke(Duration.seconds(10)))).kind,
          'removed'
        )
        await Effect.runPromise(profileOwner.enable)
        await assertCopyReleased(profileOptions, 'after the revocation settled the browser')
        writeCookies(ROTATED)
        rotatedBefore = sha(cookiesPath)
        const slice = renderedOf(await read(reader, { url: `${origin}/account` }))
        assert.match(slice.text, /ACCOUNT MARKER ROTATED/)
      }
    )
    await claim(
      'a cookie database locked exclusively by Chrome fails the coherent snapshot with an actionable limitation on the static text, without launching',
      async () => {
        const outcome = await lockedCookieWork
        if (!outcome.ok) throw outcome.error
      }
    )
    await claim(
      'revocation disables further authenticated launches and removes only the dev-owned copy; enable restores it',
      async () => {
        await Effect.runPromise(reader.endSession('revoke test'))
        const revoked = await Effect.runPromise(profileOwner.revoke(Duration.seconds(10)))
        assert.equal(revoked.kind, 'removed')
        assert.ok(!existsSync(join(dataHome, 'browser', 'user-data')))
        assert.ok(existsSync(cookiesPath), 'the source profile is untouched')
        assert.equal(
          sha(cookiesPath),
          rotatedBefore,
          'the rotated cookie database is byte-identical'
        )
        assert.equal(sha(join(sourceUserData, 'Local State')), localStateBefore)
        const disabled = documentOf(await read(reader, { url: `${origin}/account` }))
        assert.equal(disabled.document.method, 'html')
        assert.match(
          disabled.document.limitations.join('\n'),
          /Chrome unavailable: Chrome reads are disabled\. Run `dev browser enable`/
        )
        const status = await Effect.runPromise(profileOwner.status)
        assert.equal(status.enabled, false)
        assert.equal(status.copy, undefined)
        await Effect.runPromise(profileOwner.enable)
        assert.equal((await Effect.runPromise(profileOwner.status)).enabled, true)
      }
    )
    await claim(
      'rendered pages cannot open WebSocket connections to refused destinations: the handshake never reaches the server',
      async () => {
        seen.length = 0
        const slice = renderedOf(await read(reader, { url: `${origin}/ws.html` }))
        assert.match(slice.text, /websocket refused/)
        assert.ok(!seen.some(item => item.url === '/ws'), 'no WebSocket upgrade reached the server')
      }
    )
    await claim(
      'a rendered page larger than the byte limit is cut, reported as partial with the limit named, and does not grow the lead process unbounded',
      async () => {
        const slice = renderedOf(await read(reader, { url: `${origin}/huge.html` }))
        assert.equal(slice.document.bodyTruncated, true)
        assert.ok(slice.document.text.length <= 96 * 1024)
        assert.match(
          slice.document.limitations.join('\n'),
          /Chrome cut the page at 98304 characters of HTML/
        )
        assert.equal(toResult({ kind: 'document', slice }).outcome, 'partial')
      }
    )
    await claim(
      'worker subrequests are intercepted by the same policy, workers and pages cannot open WebSocket or WebTransport connections, and rendered pages cannot create shared workers, service workers or WebRTC peers',
      async () => {
        seen.length = 0
        const slice = renderedOf(await read(reader, { url: `${origin}/workers.html` }))
        assert.match(slice.text, /worker fetch refused: TypeError/)
        assert.match(slice.text, /worker websocket refused/)
        assert.match(slice.text, /nested websocket refused/)
        assert.match(slice.text, /shared worker refused/)
        assert.match(slice.text, /service worker: absent/)
        assert.match(slice.text, /rtc refused/)
        assert.match(slice.text, /^webtransport refused: SecurityError/m)
        assert.match(slice.text, /worker webtransport refused: SecurityError/)
        assert.deepEqual(
          seen.map(item => item.url).filter(url => /^\/(worker-|nested-)/.test(url)),
          [],
          'no worker request reached the server'
        )
        assert.match(
          slice.document.limitations.join('\n'),
          /Blocked requests to non-public addresses: 1\./
        )
      }
    )
    await claim(
      'a subrequest whose origin redirects to a non-public host is refused at the redirected hop, before connecting',
      async () => {
        seen.length = 0
        const slice = renderedOf(await read(reader, { url: `${origin}/subredirect.html` }))
        assert.ok(
          seen.some(item => item.url === '/redirect-blocked'),
          'the first hop was fetched'
        )
        assert.ok(
          !seen.some(item => item.url === '/redirected.gif'),
          'the redirected hop never connected'
        )
        assert.match(
          slice.document.limitations.join('\n'),
          /Blocked requests to non-public addresses: 1\./
        )
      }
    )
    await claim('blob and anchor downloads triggered by a rendered page land nowhere', async () => {
      seen.length = 0
      renderedOf(await read(reader, { url: `${origin}/blob-download.html` }))
      assert.ok(
        seen.some(item => item.url === '/attachment'),
        'the anchor target was requested'
      )
      assert.deepEqual(readdirSync(source.downloads), [], 'nothing was downloaded')
    })
    await claim(
      'subrequests still undecided when the render ends, and requests issued while the page is torn down, are refused rather than released to Chrome',
      async () => {
        seen.length = 0
        const slice = renderedOf(await read(reader, { url: `${origin}/late.html` }))
        assert.match(slice.text, /Late requests/)
        await holdsFor(
          'no late request reaches the server',
          1500,
          () => !seen.some(item => item.url !== '/late.html')
        )
      }
    )
    await claim(
      'a rendered page cannot save files: an attachment frame is fetched but nothing lands in the download directory of the copied preferences',
      async () => {
        seen.length = 0
        const slice = renderedOf(await read(reader, { url: `${origin}/download.html` }))
        assert.match(slice.text, /Download page/)
        assert.ok(
          seen.some(item => item.url === '/attachment'),
          'the attachment was requested'
        )
        assert.deepEqual(readdirSync(source.downloads), [], 'nothing was downloaded')
      }
    )
    await claim(
      'revoking while a dev session has Chrome open disables launches, keeps the live copy, says so, and completes once the browser settles',
      async () => {
        const owner = makeBrowserProfileOwner(profileOptions)
        const kept = await Effect.runPromise(owner.revoke(Duration.millis(600)))
        assert.equal(kept.kind, 'kept-live')
        assert.ok(existsSync(join(dataHome, 'browser', 'user-data', 'Default', 'Cookies')))
        assert.equal((await Effect.runPromise(owner.status)).enabled, false)
        assert.match(
          documentOf(await read(reader, { url: `${origin}/account` })).document.limitations.join(
            '\n'
          ),
          /Chrome unavailable: Chrome reads are disabled/
        )
        assert.equal(
          (await Effect.runPromise(profileOwner.revoke(Duration.seconds(10)))).kind,
          'removed'
        )
        await Effect.runPromise(profileOwner.enable)
      }
    )
    await claim(
      'aborting a browser read during the launch or during the render cancels that render promptly and leaves the shared browser usable',
      async () => {
        const cancelled = await openReader()
        const abortAfter = async (ms: number) => {
          const controller = new AbortController()
          setTimeout(() => controller.abort(), ms)
          const started = Date.now()
          const failure = failureOf(
            await read(cancelled, { url: `${origin}/hanging.html` }, controller.signal)
          )
          assert.match(failure, /cancelled/)
          assert.ok(
            Date.now() - started < 5000,
            'the cancelled read returned before the render timeout'
          )
          for (const response of hanging.splice(0)) response.end('')
        }
        await abortAfter(40)
        documentOf(await read(cancelled, { url: `${origin}/js.html` }))
        await abortAfter(500)
        const slice = documentOf(await read(cancelled, { url: `${origin}/js.html` }))
        assert.match(slice.text, /Rendered Heading/)
        await Effect.runPromise(cancelled.endSession('abort test'))
      }
    )
    await claim(
      'concurrent readers use an ephemeral APFS CoW copy when the primary lock is held, interrupt cleanly on endSession, and remove ephemeral copies on exit',
      async () => {
        const ending = await openReader()
        const peer = await openReader()
        const pending = read(ending, { url: `${origin}/hanging.html` })
        await waitUntil(
          'Chrome to request the hanging script',
          () => hanging.length,
          requests => requests > 0,
          { attempts: 200, intervalMs: 50 }
        )
        const peerSlice = renderedOf(await read(peer, { url: `${origin}/account` }))
        assert.match(peerSlice.text, /ACCOUNT MARKER ROTATED/)
        const started = Date.now()
        await Effect.runPromise(ending.endSession('shutdown test'))
        assert.ok(
          Date.now() - started < 8000,
          'endSession returned without waiting for the render timeout'
        )
        assert.match(failureOf(await pending), /conversation ended/)
        for (const response of hanging.splice(0)) response.end('')
        assert.match(
          documentOf(await read(peer, { url: `${origin}/js.html` })).text,
          /Rendered Heading/
        )
        await Effect.runPromise(peer.endSession('peer done'))
        assert.deepEqual(
          readdirSync(join(dataHome, 'browser')).filter(name => name.startsWith('ephemeral-')),
          [],
          'ephemeral profile copies were removed on session end'
        )
      }
    )
    await claim(
      'ending the session while a read is still fetching statically stops it before any rendering starts',
      async () => {
        const ending = await openReader()
        seen.length = 0
        const pending = read(ending, { url: `${origin}/slow-app.html` })
        await waitUntil(
          'the static fetch to reach the server',
          () => seen.length,
          requests => requests > 0,
          { attempts: 200, intervalMs: 10 }
        )
        await Effect.runPromise(ending.endSession('shutdown during static fetch'))
        assert.match(failureOf(await pending), /conversation ended/)
        await holdsFor(
          'only the static fetch reaches the server; Chrome never loads the page',
          1500,
          () => seen.length === 1 && seen[0]?.url === '/slow-app.html'
        )
      }
    )
    await claim(
      'a 403 static answer escalates to the browser once and returns its rendering, named as made with the authenticated profile copy',
      async () => {
        seen.length = 0
        const slice = renderedOf(await read(reader, { url: `${origin}/forbidden.html` }))
        assert.equal(slice.document.status, 403)
        assert.match(slice.text, /Forbidden/)
        assert.match(
          slice.document.limitations.join('\n'),
          /Chrome used a separate copy of your signed-in profile\. The site may have recorded the visit\./
        )
        assert.equal(
          seen.filter(item => item.url === '/forbidden.html').length,
          2,
          'one static fetch and one browser load'
        )
      }
    )
    await claim(
      'a dedicated worker fetch slower than the post-load quiet window is awaited through worker network tracking',
      async () => {
        seen.length = 0
        const slice = renderedOf(await read(reader, { url: `${origin}/worker-slow.html` }))
        assert.match(slice.text, /Worker Slow Done/)
        assert.match(slice.text, /WORKER-SLOW-PAYLOAD-OK/)
        assert.ok(
          seen.some(item => item.url === '/worker-slow-data'),
          'the delayed worker fetch completed before snapshot'
        )
      }
    )
    await claim(
      'on an HTTPS secure context, WebTransport is disabled in both the page and a dedicated worker with SecurityError',
      async () => {
        const outcome = await httpsWebTransportWork
        if (!outcome.ok) throw outcome.error
      }
    )
  }
  await claim(
    'interrupting a blocked profile refresh terminates the stuck worker, releases the lock, and lets another refresh succeed immediately on a fresh worker',
    async () => {
      const outcome = await profileCancelWork
      if (!outcome.ok) throw outcome.error
    }
  )
  await claim(
    'no tool result, model-facing text or limitation produced during this run carries fixture credentials',
    () => {
      assert.ok(outputs.length > 20)
      const everything = JSON.stringify(outputs)
      assert.ok(!everything.includes(SECRET) && !everything.includes(ROTATED))
    }
  )
} finally {
  await Promise.all([profileCancelWork, lockedCookieWork, httpsWebTransportWork])
  await Effect.runPromise(Scope.close(readerScope, Exit.void))
  server.close()
  rmSync(fixture, { recursive: true, force: true })
}

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
