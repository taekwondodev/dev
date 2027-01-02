import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Scope from 'effect/Scope'
import { makeClaims } from '../workspace/workspace-check-support.ts'
import { holdsFor, waitUntil } from '../wait.ts'
import { makeFixtureFetch, staticOnlyRenderer } from './chrome-fixture.ts'
import {
  CHROME_EXECUTABLES,
  findChrome,
  makeSessionRenderer,
} from '../../src/web/session-renderer.ts'
import {
  BrowserError,
  chromeEnvironment,
  makeRenderHost,
  startLoopbackProxy,
  type CdpClient,
} from '../../src/web/browser.ts'
import { decodeUserAgentOverride } from '../../src/web/browser/cdp.ts'
import { makeWebReader, type ReadOutcome, type WebReader } from '../../src/web/reader.ts'
import {
  fetchPublic,
  isPublicAddress,
  isPublicHostname,
  performPinnedRequest,
  resolvePublicAddresses,
  validateUrl,
} from '../../src/web/network.ts'
import { sliceDocument } from '../../src/web/documents.ts'
import { extractMarkdown, extractText, type Extracted } from '../../src/web/extract.ts'
import {
  createWebExtension,
  READ_URL_DESCRIPTION,
  readUrlParameters,
  toResult,
  toText,
} from '../../src/web/extension.ts'

const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'dev-web-read-')))
const dataHome = join(fixture, 'data')
mkdirSync(dataHome, { mode: 0o700 })
const { claim, passed } = makeClaims()

interface Seen {
  readonly url: string
  readonly headers: IncomingMessage['headers']
}
const seen: Seen[] = []
const wsUpgrades: string[] = []
const hanging: ServerResponse[] = []
const heldAbortResponses: ServerResponse[] = []
let onHoldAbort: (() => void) | undefined
let inFlight = 0
let maxInFlight = 0
const LONG = Array.from(
  { length: 400 },
  (_, index) => `## Section ${index}\n\nParagraph ${index} ${'lorem ipsum '.repeat(12)}\n`
).join('\n')
const ASTRAL = `${'a'.repeat(999)}😀`.repeat(3)

const server = createServer((request, response) => {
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
        '<!doctype html><html><head><title>JS Only</title></head><body><div id="root">loading</div><img src="http://10.0.0.1/pixel.gif"><script src="/js.js"></script></body></html>'
      )
    case '/js.js':
      return reply(
        200,
        'text/javascript',
        'fetch("/data.json").then(r => r.json()).then(d => { document.getElementById("root").innerHTML = "<h1>" + d.heading + "</h1><p>" + d.body + "</p><p>" + "Hydrated detail. ".repeat(16) + "</p>" })'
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
    case '/delayed-spa.html':
      return reply(
        200,
        'text/html',
        '<!doctype html><html><head><title>Delayed SPA</title></head><body><main id="root">loading</main><script>setTimeout(() => { fetch("/delayed-tweet.json").then(r => r.json()).then(d => { document.getElementById("root").innerHTML = "<h1>" + d.author + "</h1><p>" + d.body + "</p>" }) }, 900)</script></body></html>'
      )
    case '/delayed-tweet.json':
      return reply(
        200,
        'application/json',
        JSON.stringify({
          author: 'Delayed SPA Post',
          body: `SPA_HYDRATED_AFTER_900MS ${'Actual tweet content loaded asynchronously. '.repeat(8)}`,
        })
      )
    case '/rate-limited.html':
      return reply(
        429,
        'text/html',
        '<!doctype html><html><head><title>Rate Limited</title></head><body><p>Too many requests</p><script>console.log("rate-limit")</script></body></html>'
      )
    case '/channels.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>Channels</title></head><body><pre id="root">loading</pre><script>
const out = [];
for (const [label, fn] of [
  ['ws', () => new WebSocket('ws://app.fixture.invalid:${port}/ws')],
  ['wt', () => new WebTransport('https://app.fixture.invalid:${port}/wt')],
  ['rtc', () => new RTCPeerConnection()],
  ['worker', () => new Worker(URL.createObjectURL(new Blob(["new WebSocket('ws://127.0.0.1:${port}/ws-worker')"], { type: 'application/javascript' })))],
  ['sw', () => new SharedWorker('/sw.js')],
]) {
  try { fn(); out.push(label + ': opened'); } catch (e) { out.push(label + ': refused ' + e.name); }
}
(async () => {
  const container = navigator.serviceWorker;
  out.push('serviceWorker controller: ' + container.controller);
  try { await container.register('/sw-register.js'); out.push('serviceWorker: registered'); } catch (e) { out.push('serviceWorker: refused ' + e.name); }
  out.push('serviceWorker registrations: ' + (await container.getRegistrations()).length);
  document.getElementById('root').textContent = out.join('\\n') + '\\n' + 'Channel verification body. '.repeat(12);
})();
</script></body></html>`
      )
    case '/iso-write.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>Isolation Write</title></head><body><main id="root">loading</main><script>
document.cookie = 'isolated_marker=FROM_PAGE_A; path=/';
localStorage.setItem('isolated_ls', 'FROM_PAGE_A');
document.getElementById('root').innerHTML = '<h1>Isolated Write</h1><p>' + 'Page A wrote cookie and localStorage. '.repeat(12) + '</p>';
</script></body></html>`
      )
    case '/iso-read.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>Isolation Read</title></head><body><main id="root">loading</main><script>
document.getElementById('root').innerHTML = '<h1>Isolated Read</h1><p>COOKIE=' + (document.cookie || 'EMPTY') + ' LS=' + (localStorage.getItem('isolated_ls') || 'EMPTY') + ' ' + 'Page B checked storage. '.repeat(12) + '</p>';
</script></body></html>`
      )
    case '/oopif-parent.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>OOPIF Parent</title></head><body><main><h1>OOPIF Parent</h1><p>${'Parent page text. '.repeat(20)}</p></main><iframe src="http://other.fixture.invalid:${port}/oopif-child.html"></iframe></body></html>`
      )
    case '/oopif-204-parent.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>OOPIF 204 Parent</title></head><body><main id="root">loading</main><script>
window.addEventListener('load', () => {
  location.href = 'http://other.fixture.invalid:${port}/no-content-204';
  setTimeout(() => {
    const f = document.createElement('iframe');
    f.src = 'http://other.fixture.invalid:${port}/oopif-child.html';
    document.body.append(f);
    setTimeout(() => {
      document.getElementById('root').innerHTML = '<h1>OOPIF 204 Parent</h1><p>' + 'Parent survived 204. '.repeat(20) + '</p>';
    }, 150);
  }, 80);
});
</script></body></html>`
      )
    case '/no-content-204':
      return reply(204, 'text/plain', '')
    case '/oopif-child.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><body><script>try { new WebSocket('ws://127.0.0.1:${port}/ws-oopif'); } catch {}</script></body></html>`
      )
    case '/abrupt-plain': {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '200' })
      response.write('partial-body')
      setTimeout(() => response.socket?.destroy(), 10)
      return
    }
    case '/abrupt-gzip': {
      const gz = gzipSync('compressed payload '.repeat(50))
      response.writeHead(200, {
        'content-type': 'text/plain',
        'content-encoding': 'gzip',
        'content-length': String(gz.byteLength),
      })
      response.write(gz.subarray(0, Math.floor(gz.byteLength / 2)))
      setTimeout(() => response.socket?.destroy(), 10)
      return
    }
    case '/corrupt-gzip':
      return reply(200, 'text/plain', Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff, 0xff]), {
        'content-encoding': 'gzip',
      })
    case '/echo-host':
      return reply(200, 'text/plain', `HOST=${request.headers.host ?? ''}`)
    case '/images-and-waves.html':
      return reply(
        200,
        'text/html',
        '<!doctype html><html><head><title>Images And Waves</title></head><body><main id="root">loading</main><img src="/pub-image.png" alt="Architecture diagram"><img src="http://10.0.0.1/pixel.gif"><script>fetch("/wave-1").then(r => r.text()).then(first => fetch("/wave-2").then(r => r.text()).then(second => { document.getElementById("root").innerHTML = "<h1>Images And Waves</h1><p>" + first + " / " + second + "</p><img src=\'/pub-image.png\' alt=\'Architecture diagram\'><p>" + "Wave content body. ".repeat(20) + "</p>" }))</script></body></html>'
      )
    case '/pub-image.png':
      return reply(200, 'image/png', Buffer.alloc(64, 0x42))
    case '/wave-1':
      return reply(200, 'text/plain', 'wave-1-ok')
    case '/wave-2':
      return reply(200, 'text/plain', 'wave-2-ok')
    case '/redirect-ok':
      return reply(302, 'text/plain', '', { location: '/doc.md' })
    case '/redirect-private':
      return reply(302, 'text/plain', '', {
        location: 'http://10.0.0.1/secret',
      })
    case '/redirect-loop':
      return reply(302, 'text/plain', '', { location: '/redirect-loop' })
    case '/redirect-other-host':
      return reply(302, 'text/plain', '', {
        location: `http://other.fixture.invalid:${port}/doc.md`,
      })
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
    case '/large.html':
      return reply(
        200,
        'text/html; charset=utf-8',
        `<!doctype html><html><head><title>Large Page</title></head><body><div class="article"><h1>Large Page</h1><p>Lead paragraph with a <a href="/large-target">large target</a>.</p>${'<p>Repeated article paragraph for HTML extraction.</p>'.repeat(1200)}</div></body></html>`
      )
    case '/forbidden.html':
      return reply(403, 'text/html', '<html><body><p>Forbidden</p></body></html>')
    case '/huge.html':
      return reply(
        200,
        'text/html',
        '<!doctype html><html><head><title>Huge</title></head><body><main id="root">loading</main><script>document.getElementById("root").innerHTML = "<p>" + "huge ".repeat(60000) + "</p>"</script></body></html>'
      )
    case '/subredirect.html':
      return reply(
        200,
        'text/html',
        '<!doctype html><html><head><title>Subredirect</title></head><body><div id="root">loading</div><script>fetch("/redirect-blocked").catch(() => {}); document.getElementById("root").innerHTML = "<h1>Redirected subrequest</h1><p>" + "A subrequest whose origin redirects to a private host. ".repeat(10) + "</p>"</script></body></html>'
      )
    case '/redirect-blocked':
      return reply(302, 'text/plain', '', {
        location: 'http://10.0.0.1/redirected.gif',
      })
    case '/blob-download.html':
      return reply(
        200,
        'text/html',
        '<!doctype html><html><head><title>Blob download</title></head><body><div id="root">loading</div><script>document.getElementById("root").innerHTML = "<h1>Blob download page</h1><p>" + "A page that clicks download links. ".repeat(10) + "</p>"; const blob = document.createElement("a"); blob.href = URL.createObjectURL(new Blob(["blob bytes"])); blob.download = "dev-fixture-blob.txt"; document.body.append(blob); blob.click(); const anchor = document.createElement("a"); anchor.href = "/attachment?source=anchor"; anchor.download = "dev-fixture-anchor.txt"; document.body.append(anchor); anchor.click()</script></body></html>'
      )
    case '/download.html':
      return reply(
        200,
        'text/html',
        '<!doctype html><html><head><title>Download</title></head><body><div id="root">loading</div><script>document.getElementById("root").innerHTML = "<h1>Download page</h1><p>" + "A page that tries to save a file through an attachment frame. ".repeat(6) + "</p>"</script><iframe src="/attachment?source=frame"></iframe></body></html>'
      )
    case '/attachment':
      return reply(200, 'application/octet-stream', 'attached bytes', {
        'content-disposition': 'attachment; filename="dev-fixture-download.txt"',
      })
    case '/hanging.html':
      return reply(
        200,
        'text/html',
        '<!doctype html><html><head><title>Hanging</title></head><body><div id="root">loading</div><script src="/hang.js"></script></body></html>'
      )
    case '/hang.js':
      hanging.push(response)
      return
    case '/hold-for-abort':
      heldAbortResponses.push(response)
      onHoldAbort?.()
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
    case '/slow-doc.md': {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      setTimeout(() => {
        inFlight -= 1
        reply(200, 'text/markdown', '# Slow\n\nslow body\n')
      }, 300)
      return
    }
    case '/headless-gate.html':
      if (/HeadlessChrome/.test(request.headers['user-agent'] ?? ''))
        return reply(403, 'text/html', '')
      return reply(
        200,
        'text/html',
        '<!doctype html><html><head><title>Gate</title></head><body><div id="root"></div><script>document.getElementById("root").innerHTML = "<h1>Past the gate</h1><p>" + "Served to a browser that does not announce headless mode. ".repeat(6) + "</p>"</script></body></html>'
      )
    case '/empty-shell.html':
      return reply(
        200,
        'text/html',
        '<!doctype html><html><head></head><body><div id="root"></div><script src="/js.js"></script></body></html>'
      )
    case '/empty-forbidden.html':
      return reply(403, 'text/html', '')
    case '/blank.html':
      return reply(
        200,
        'text/html',
        '<!doctype html><html><head><title>Blank</title></head><body></body></html>'
      )
    case '/empty.html':
      return reply(200, 'text/html', '')
    case '/bare-text.html':
      return reply(200, 'text/html', 'Plain words without markup')
    default:
      return reply(404, 'text/plain', 'not found')
  }
})
server.on('upgrade', (request, socket) => {
  wsUpgrades.push(request.url ?? '')
  socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
  socket.destroy()
})
await new Promise<void>(resolve => {
  server.listen(0, '127.0.0.1', () => resolve())
})
const address = server.address()
if (address === null || typeof address === 'string') throw new Error('fixture server has no port')
const { port } = address
const origin = `http://app.fixture.invalid:${port}`
const fixtureFetch = makeFixtureFetch()

const chrome = findChrome(CHROME_EXECUTABLES)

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
          chromeArguments: ['--host-resolver-rules=MAP *.fixture.invalid 127.0.0.1'],
          resolveHost: async host =>
            host.endsWith('.fixture.invalid') ? true : isPublicHostname(host),
          resolveProxyAddress: async host =>
            host.endsWith('.fixture.invalid')
              ? [{ address: '127.0.0.1', family: 4 }]
              : Effect.runPromise(resolvePublicAddresses(host)),
          browserIdle: Duration.seconds(30),
        }),
        renderer =>
          makeWebReader({
            renderer,
            fetch: fixtureFetch,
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
const HEADLESS_VERSION = {
  product: 'HeadlessChrome/159.0.8154.113',
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36',
}
const userAgentOverride = await Effect.runPromise(decodeUserAgentOverride(HEADLESS_VERSION))
const read = (reader: WebReader, request: Parameters<WebReader['read']>[0], signal?: AbortSignal) =>
  Effect.runPromise(reader.read(request, signal))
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
    'the Chrome version becomes a regular Chrome user agent and client hints without the headless brand',
    async () => {
      assert.deepEqual(userAgentOverride, {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
        userAgentMetadata: {
          brands: [
            { brand: 'Google Chrome', version: '159' },
            { brand: 'Chromium', version: '159' },
            { brand: 'Not_A Brand', version: '24' },
          ],
          fullVersionList: [
            { brand: 'Google Chrome', version: '159.0.8154.113' },
            { brand: 'Chromium', version: '159.0.8154.113' },
            { brand: 'Not_A Brand', version: '24.0.0.0' },
          ],
          fullVersion: '159.0.8154.113',
          platform: 'macOS',
          platformVersion: '',
          architecture: process.arch === 'arm64' ? 'arm' : 'x86',
          bitness: '64',
          model: '',
          mobile: false,
        },
      })
      const unexpected = await Effect.runPromiseExit(
        decodeUserAgentOverride({ product: 'Firefox/1.0', userAgent: 'x' })
      )
      assert.ok(Exit.isFailure(unexpected), 'an unknown browser product fails the launch')
    }
  )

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
          if (method === 'Target.createBrowserContext')
            return Effect.succeed({ browserContextId: 'owned-context' })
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
            const host = yield* makeRenderHost({ cdp, pid: 1, userAgentOverride })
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
      assert.deepEqual(
        calls.filter(call => call.method === 'Browser.setDownloadBehavior'),
        [
          {
            method: 'Browser.setDownloadBehavior',
            params: { behavior: 'deny', browserContextId: 'owned-context' },
          },
        ],
        'each render context denies downloads'
      )
      assert.deepEqual(
        calls.filter(call => call.method === 'Target.disposeBrowserContext'),
        [
          {
            method: 'Target.disposeBrowserContext',
            params: { browserContextId: 'owned-context' },
          },
        ]
      )
    }
  )

  await claim(
    'URL policy refuses non-http schemes, credentials, literal private hosts and local names before any connection',
    async () => {
      for (const [url, pattern] of [
        ['not-a-url', /Not an absolute URL/],
        ['file:///etc/passwd', /Only http and https/],
        ['javascript:alert(1)', /Only http and https/],
        ['https://user:pass@example.com/', /credentials are refused/],
        ['http://127.0.0.1/', /Non-public address/],
        ['http://10.0.0.1/', /Non-public address/],
        ['http://169.254.169.254/latest/meta-data/', /Non-public address/],
        ['http://[::1]/', /Non-public address/],
        ['http://[::ffff:127.0.0.1]/', /Non-public address/],
        ['http://localhost:3000/', /Non-public host name/],
        ['http://service.local/', /Non-public host name/],
        ['http://api.internal/', /Non-public host name/],
        ['http://2130706433/', /Non-public host name|Non-public address/],
      ] as const) {
        const result = await Effect.runPromiseExit(validateUrl(url))
        assert.ok(Exit.isFailure(result), `expected refusal for ${url}`)
        assert.match(String(Cause.squash(result.cause)), pattern)
      }
      for (const blocked of [
        '0.0.0.0',
        '10.255.255.254',
        '100.64.0.1',
        '127.0.0.1',
        '169.254.169.254',
        '172.16.0.1',
        '192.168.1.1',
        '::1',
        'fc00::1',
        'fe80::1',
        '::ffff:10.0.0.1',
      ])
        assert.equal(isPublicAddress(blocked), false, blocked)
      for (const open of [
        '93.184.216.34',
        '::ffff:8.8.8.8',
        '2606:4700::1',
        '100.128.0.1',
        '1.1.1.1',
      ])
        assert.equal(isPublicAddress(open), true, open)
    }
  )

  await claim(
    'redirects to private targets and redirect loops are refused with the requested URL preserved; a validated redirect reports both URLs',
    async () => {
      seen.length = 0
      const refused = await Effect.runPromiseExit(
        fetchPublic(`${origin}/redirect-private`, { fetch: fixtureFetch })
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
          fetch: fixtureFetch,
        })
      )
      assert.match(
        String(Cause.squash(Exit.isFailure(loop) ? loop.cause : Cause.die('passed'))),
        /redirected more than 2 times/
      )
      const ok = await Effect.runPromise(
        fetchPublic(`${origin}/redirect-ok`, { fetch: fixtureFetch })
      )
      assert.equal(ok.requestedUrl, `${origin}/redirect-ok`)
      assert.equal(ok.finalUrl, `${origin}/doc.md`)
      assert.deepEqual(ok.redirects, [`${origin}/doc.md`])
      assert.match(seen.at(-1)?.headers.accept ?? '', /^text\/markdown/)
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
    'a Markdown origin yields the requested document with headings, absolute links, no fabricated suggestions, and no browser launch',
    async () => {
      seen.length = 0
      const slice = documentOf(await read(reader, { url: `${origin}/doc.md` }))
      assert.equal(slice.document.method, 'markdown')
      assert.equal(slice.document.title, 'Fixture Guide')
      assert.equal(slice.document.requestedUrl, `${origin}/doc.md`)
      assert.equal(slice.document.finalUrl, `${origin}/doc.md`)
      assert.match(slice.text, /^# Fixture Guide\n\nIntro paragraph\.\n\n## Install/)
      assert.equal(slice.complete, true)
      assert.equal(slice.continuation, undefined)
      assert.deepEqual(
        seen.map(item => item.url),
        ['/doc.md'],
        'static content requested nothing else and launched no browser'
      )
      assert.equal(seen[0]?.headers.cookie, undefined, 'static retrieval sends no cookies')
      const result = toResult({ kind: 'document', slice })
      assert.equal(result.outcome, 'document')
      assert.equal('suggestions' in result, false, 'no fabricated llms.txt suggestions')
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
        text.includes(`\n\nLinks (2 of 2):\n- the API: ${origin}/api.md\n- home: ${origin}/`),
        'links the text shows only as relative paths are listed with their absolute URLs'
      )
      assert.ok(!text.includes('Suggestions:'), 'no Suggestions footer appears')
    }
  )

  await claim(
    'an HTML origin is extracted locally into Markdown with its title, heading, code block, list and absolute links',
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
    'the text keeps a title its part does not show exactly, lists from the first 20 collected links, and caps structured links at 50',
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
        rendered(extractMarkdown(text, `${base}/run`), maxChars)
      const titled = '# Run\nSource: '
      const printsTitle = (text: string) => text.startsWith(titled)
      const listsGuide = (text: string) => text.split('\n').includes(`- docs: ${guide}`)
      const relative = '[docs](/guide)'
      const firstPart = `# Run configuration\n\n[guide](/guide) [api](/api) [faq](/faq) [later](/later)\n${Array.from({ length: 60 }, (_, index) => `[n${index}](/n${index})`).join(' ')}\n\nSee ${base}/guide-v2 and ${base}/api.json, or ${base}/faq.\n`
      const out = markdown(`${firstPart}Later part: ${base}/later\n`, firstPart.length)
      assert.equal(printsTitle(markdown('# Run configuration', '# Run'.length).text), true)
      assert.equal(printsTitle(markdown('# Run\nconfiguration', '# Run\n'.length).text), false)
      assert.equal(listsGuide(markdown(relative).text), true)
      assert.equal(listsGuide(markdown(`[docs](${guide})`).text), false)
      assert.equal(out.links.length, 50, 'structured links cap at 50')
      const listed = out.text
        .slice(out.text.indexOf('\nLinks ('))
        .split('\n')
        .filter(line => line.startsWith('- '))
      assert.equal(listed.length, 19, 'links past the first 20 collected are not considered')
      assert.ok(
        !listed.includes(`- faq: ${base}/faq`),
        'a URL the part shows whole, before punctuation, is not repeated'
      )
      const plain = rendered(extractText(`See ${guide} next`, `${base}/run`))
      assert.deepEqual(plain.links, [{ text: '', url: guide }])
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
    'the byte limit holds, 404 reports a limitation, and 429 stays static without launching Chrome',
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
      seen.length = 0
      const limited = documentOf(await read(reader, { url: `${origin}/rate-limited.html` }))
      assert.equal(limited.document.method, 'html')
      assert.equal(limited.document.status, 429)
      assert.match(limited.document.limitations.join('\n'), /HTTP 429/)
      assert.equal(
        seen.filter(item => item.url === '/rate-limited.html').length,
        1,
        '429 never escalated to Chrome'
      )
    }
  )

  await claim(
    'when Chrome cannot load a page whose fetch without Chrome found no text, the read fails naming both attempts; static text that exists, even without <head> or markup, is kept; a page with no text and no scripts fails without trying Chrome',
    async () => {
      const noChrome = await openReader({ renderer: staticOnlyRenderer })
      const shell = failureOf(await read(noChrome, { url: `${origin}/empty-shell.html` }))
      assert.match(
        shell,
        /^No page text was read: the fetch without Chrome returned HTTP 200 with no readable text, and Chrome returned no text either: /
      )
      assert.match(shell, /rendering is unavailable/)
      assert.match(
        failureOf(await read(noChrome, { url: `${origin}/empty-forbidden.html` })),
        /^No page text was read: the fetch without Chrome returned HTTP 403 with no readable text/
      )
      const partial = documentOf(await read(noChrome, { url: `${origin}/js.html` }))
      assert.match(partial.text, /loading/)
      assert.match(
        partial.document.limitations.join('\n'),
        /Text may be incomplete: it was read without Chrome because Chrome returned no text\. /
      )
      const forbidden = documentOf(await read(noChrome, { url: `${origin}/forbidden.html` }))
      assert.match(forbidden.text, /Forbidden/)
      assert.match(
        forbidden.document.limitations.join('\n'),
        /Text may be incomplete: it was read without Chrome because Chrome returned no text\. /
      )
      const bare = documentOf(await read(noChrome, { url: `${origin}/bare-text.html` }))
      assert.equal(bare.text.trim(), 'Plain words without markup')
      for (const page of ['/blank.html', '/empty.html'])
        assert.match(
          failureOf(await read(noChrome, { url: `${origin}${page}` })),
          /^No page text was read: the fetch without Chrome returned HTTP 200 with no readable text, and Chrome was not tried\. To load the page in Chrome, pass render: "browser"\.$/
        )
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
    }
  )

  await claim(
    'large HTML responses extract cleanly in-process with their title, heading, text and absolute links',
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
      assert.ok(slice.text.includes('Repeated article paragraph for HTML extraction.'))
      assert.deepEqual(
        slice.document.links.map(link => link.url),
        [`${origin}/large-target`]
      )
    }
  )

  await claim(
    'render host filters subrequests synchronously via cdp.post without Runtime.enable and re-checks thin SPA snapshots until hydrated',
    async () => {
      const sent: { method: string; params: unknown; sessionId: string | undefined }[] = []
      const posted: { method: string; params: unknown; sessionId: string | undefined }[] = []
      let targetSeq = 0
      let evalSeq = 0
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
          if (method === 'Target.createBrowserContext')
            return Effect.succeed({ browserContextId: `ctx-${targetSeq + 1}` })
          if (method === 'Target.createTarget') {
            targetSeq += 1
            return Effect.succeed({ targetId: `t-${targetSeq}` })
          }
          if (method === 'Target.attachToTarget') {
            const targetId =
              typeof params === 'object' && params !== null && 'targetId' in params
                ? String(params.targetId)
                : 'unknown'
            return Effect.succeed({ sessionId: `s-${targetId}` })
          }
          if (method === 'Page.navigate') {
            const sid = sessionId ?? ''
            const tid = sid.replace('s-', '')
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
                  requestId: `req-priv-${tid}`,
                  frameId: tid,
                  resourceType: 'Fetch',
                  request: { url: 'http://127.0.0.1:8080/secret' },
                },
              })
              listener?.({
                method: 'Fetch.requestPaused',
                sessionId: sid,
                params: {
                  requestId: `req-blob-${tid}`,
                  frameId: tid,
                  resourceType: 'Script',
                  request: { url: 'blob:https://fast.example.com/worker' },
                },
              })
              listener?.({ method: 'Page.loadEventFired', sessionId: sid, params: {} })
            })
            return Effect.succeed({})
          }
          if (method === 'Runtime.evaluate') {
            evalSeq += 1
            const isScriptless = targetSeq >= 2
            const hydrated = !isScriptless && evalSeq >= 2
            const body = hydrated ? 'Hydrated SPA content. '.repeat(20) : 'loading'
            return Effect.succeed({
              result: {
                value: {
                  url: 'https://fast.example.com/index',
                  title: 'Fast',
                  html: `<html><body>${body}</body></html>`,
                  truncated: false,
                  textLength: body.length,
                  hasScripts: !isScriptless,
                },
              },
            })
          }
          if (method === 'Target.closeTarget') {
            const targetId =
              typeof params === 'object' && params !== null && 'targetId' in params
                ? String(params.targetId)
                : 'unknown'
            queueMicrotask(() => {
              listener?.({
                method: 'Target.detachedFromTarget',
                sessionId: undefined,
                params: { sessionId: `s-${targetId}` },
              })
            })
          }
          return Effect.void
        },
      }
      const { rendered, scriptlessEvalDelta } = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const host = yield* makeRenderHost(
              { cdp, pid: 1, userAgentOverride },
              { resolveHost: async hostName => hostName === 'fast.example.com' }
            )
            const first = yield* host.render('https://fast.example.com/index', {
              timeout: Duration.seconds(2),
              maxHtmlChars: 1000,
              settleQuiet: Duration.millis(20),
              settleMax: Duration.seconds(1),
            })
            const beforeScriptless = evalSeq
            yield* host.render('https://fast.example.com/static-thin', {
              timeout: Duration.seconds(2),
              maxHtmlChars: 1000,
              settleQuiet: Duration.millis(20),
              settleMax: Duration.seconds(1),
            })
            return { rendered: first, scriptlessEvalDelta: evalSeq - beforeScriptless }
          })
        )
      )
      assert.equal(rendered.blockedRequests, 1)
      assert.match(rendered.html, /Hydrated SPA content/)
      assert.equal(evalSeq, 3, 'two snapshots for hydrating SPA plus one for scriptless thin page')
      assert.equal(
        scriptlessEvalDelta,
        1,
        'thin page with hasScripts: false returns on the first snapshot without waiting for settleMax'
      )
      for (const sessionId of ['s-t-1', 's-t-2']) {
        const methods = sent.filter(call => call.sessionId === sessionId)
        const override = methods.findIndex(call => call.method === 'Emulation.setUserAgentOverride')
        assert.ok(
          override !== -1 && override < methods.findIndex(call => call.method === 'Page.navigate'),
          `${sessionId} overrides the user agent before navigating`
        )
        assert.deepEqual(methods[override]?.params, userAgentOverride)
      }
      assert.equal(
        sent.filter(call => call.method === 'Runtime.enable').length,
        0,
        'does not send unused Runtime.enable'
      )
      assert.equal(
        sent.filter(
          call => call.method === 'Fetch.continueRequest' || call.method === 'Fetch.failRequest'
        ).length,
        0,
        'Fetch responses bypassed cdp.send when cdp.post was available'
      )
      assert.deepEqual(
        posted.slice(0, 4).map(call => ({
          method: call.method,
          requestId:
            typeof call.params === 'object' && call.params !== null && 'requestId' in call.params
              ? String(call.params.requestId)
              : '',
        })),
        [
          { method: 'Fetch.failRequest', requestId: 'req-img-t-1' },
          { method: 'Fetch.failRequest', requestId: 'req-priv-t-1' },
          { method: 'Fetch.continueRequest', requestId: 'req-blob-t-1' },
          { method: 'Fetch.continueRequest', requestId: 'req-doc-t-1' },
        ]
      )
    }
  )

  await claim(
    'fetchPublic blocks hosts whose DNS resolves to private addresses (single, mixed, or redirect) and performPinnedRequest connects via the pinned IP, handles compression/capping, and fails on abrupt disconnects or abort',
    async () => {
      const privateDns = await Effect.runPromiseExit(
        fetchPublic(`http://rebind.example.invalid:${port}/doc.md`, {
          fetch: fixtureFetch,
          lookup: async () => [{ address: '127.0.0.1', family: 4 }],
        })
      )
      assert.ok(Exit.isFailure(privateDns))
      assert.match(String(Cause.squash(privateDns.cause)), /Non-public address refused after DNS/)

      const mixedDns = await Effect.runPromiseExit(
        fetchPublic(`http://mixed.example.invalid:${port}/doc.md`, {
          fetch: fixtureFetch,
          lookup: async () => [
            { address: '93.184.216.34', family: 4 },
            { address: '::1', family: 6 },
          ],
        })
      )
      assert.ok(Exit.isFailure(mixedDns))
      assert.match(String(Cause.squash(mixedDns.cause)), /Non-public address refused after DNS/)

      const redirectPrivateDns = await Effect.runPromiseExit(
        fetchPublic(`http://app.fixture.invalid:${port}/redirect-other-host`, {
          fetch: fixtureFetch,
          lookup: async host =>
            host === 'other.fixture.invalid'
              ? [{ address: '10.0.0.5', family: 4 }]
              : [{ address: '93.184.216.34', family: 4 }],
        })
      )
      assert.ok(Exit.isFailure(redirectPrivateDns))
      assert.match(
        String(Cause.squash(redirectPrivateDns.cause)),
        /Non-public address refused after DNS/
      )

      const loopback = [{ address: '127.0.0.1', family: 4 }] as const
      const pinned = await Effect.runPromise(
        performPinnedRequest(
          new URL(`http://pinned.unresolvable.invalid:${port}/echo-host`),
          loopback,
          16 * 1024,
          undefined
        )
      )
      assert.equal(pinned.status, 200)
      assert.equal(pinned.truncated, false)
      assert.equal(
        new TextDecoder().decode(pinned.body),
        `HOST=pinned.unresolvable.invalid:${port}`,
        'pinned transport connected to 127.0.0.1 while preserving Host header'
      )

      const brotli = await Effect.runPromise(
        performPinnedRequest(
          new URL(`http://pinned.unresolvable.invalid:${port}/compressed.br`),
          loopback,
          16 * 1024,
          undefined
        )
      )
      assert.match(new TextDecoder().decode(brotli.body), /Decoded from Brotli/)

      const zipbomb = await Effect.runPromise(
        performPinnedRequest(
          new URL(`http://pinned.unresolvable.invalid:${port}/zipbomb.gz`),
          loopback,
          4096,
          undefined
        )
      )
      assert.equal(zipbomb.truncated, true)
      assert.equal(zipbomb.body.byteLength, 4096)

      const corruptGzip = await Effect.runPromiseExit(
        performPinnedRequest(
          new URL(`http://pinned.unresolvable.invalid:${port}/corrupt-gzip`),
          loopback,
          16 * 1024,
          undefined
        )
      )
      assert.ok(Exit.isFailure(corruptGzip), 'corrupt gzip stream fails')

      const abruptPlain = await Effect.runPromiseExit(
        performPinnedRequest(
          new URL(`http://pinned.unresolvable.invalid:${port}/abrupt-plain`),
          loopback,
          16 * 1024,
          undefined
        )
      )
      assert.ok(
        Exit.isFailure(abruptPlain),
        'abrupt uncompressed disconnect fails instead of resolving partial bytes as complete'
      )

      const abruptGzip = await Effect.runPromiseExit(
        performPinnedRequest(
          new URL(`http://pinned.unresolvable.invalid:${port}/abrupt-gzip`),
          loopback,
          16 * 1024,
          undefined
        )
      )
      assert.ok(
        Exit.isFailure(abruptGzip),
        'abrupt compressed disconnect fails promptly instead of hanging'
      )

      const abortController = new AbortController()
      const holdArrived = Deferred.makeUnsafe<void>()
      onHoldAbort = () => Deferred.doneUnsafe(holdArrived, Exit.void)
      const abortedPromise = Effect.runPromiseExit(
        performPinnedRequest(
          new URL(`http://pinned.unresolvable.invalid:${port}/hold-for-abort`),
          loopback,
          16 * 1024,
          abortController.signal
        )
      )
      await Effect.runPromise(Deferred.await(holdArrived))
      onHoldAbort = undefined
      abortController.abort()
      const aborted = await abortedPromise
      for (const response of heldAbortResponses.splice(0)) response.end('')
      assert.ok(Exit.isFailure(aborted))
      assert.match(String(Cause.squash(aborted.cause)), /cancelled/)

      const timedOut = await Effect.runPromiseExit(
        fetchPublic(`${origin}/hold-for-abort`, {
          fetch: fixtureFetch,
          limits: {
            maxBytes: 16 * 1024,
            maxRedirects: 1,
            timeout: Duration.millis(120),
          },
        })
      )
      for (const response of heldAbortResponses.splice(0)) response.end('')
      assert.ok(Exit.isFailure(timedOut))
      assert.match(String(Cause.squash(timedOut.cause)), /was not read within/)

      const redirectSockets: unknown[] = []
      const redirectServer = createServer((request, response) => {
        redirectSockets.push(request.socket)
        if (request.url === '/redir') {
          response.writeHead(302, { location: '/dest', 'content-type': 'text/plain' })
          response.end('moved')
          return
        }
        response.writeHead(200, { 'content-type': 'text/plain' })
        response.end('arrived')
      })
      await new Promise<void>(resolve => {
        redirectServer.listen(0, '127.0.0.1', resolve)
      })
      try {
        const redirectAddress = redirectServer.address()
        assert.ok(
          redirectAddress !== null && typeof redirectAddress === 'object',
          'redirect server bound to a port'
        )
        const hop1 = await Effect.runPromise(
          performPinnedRequest(
            new URL(`http://keepalive.unresolvable.invalid:${redirectAddress.port}/redir`),
            loopback,
            16 * 1024,
            undefined
          )
        )
        const hop2 = await Effect.runPromise(
          performPinnedRequest(
            new URL(`http://keepalive.unresolvable.invalid:${redirectAddress.port}/dest`),
            loopback,
            16 * 1024,
            undefined
          )
        )
        assert.equal(hop1.status, 302)
        assert.equal(hop2.status, 200)
        assert.equal(redirectSockets.length, 2)
        assert.equal(
          redirectSockets[0],
          redirectSockets[1],
          'small HTTP redirects drain instead of destroying keep-alive sockets'
        )
      } finally {
        await new Promise<void>(resolve => {
          redirectServer.close(() => resolve())
        })
      }
    }
  )

  await claim(
    'render host fails closed on unowned requests, blocks private-DNS subrequests, and hits its per-render DNS cache after resolution',
    async () => {
      const posted: { method: string; requestId: string }[] = []
      const lookedUp: string[] = []
      const closed = await Effect.runPromise(Deferred.make<void, BrowserError>())
      let listener:
        | ((event: {
            readonly method: string
            readonly sessionId: string | undefined
            readonly params: unknown
          }) => void)
        | undefined
      let releaseFirstDns: (() => void) | undefined
      const firstDnsSettled = new Promise<void>(resolve => {
        releaseFirstDns = resolve
      })
      const cdp: CdpClient = {
        closed,
        subscribe: fn => {
          listener = fn
          return () => {
            listener = undefined
          }
        },
        post: (method, params = {}) => {
          const requestId =
            typeof params === 'object' && params !== null && 'requestId' in params
              ? String(params.requestId)
              : ''
          posted.push({ method, requestId })
          if (requestId === 'req-ok-1') releaseFirstDns?.()
        },
        send: (method, params = {}, sessionId) => {
          if (method === 'Target.createBrowserContext')
            return Effect.succeed({ browserContextId: 'ctx-dns' })
          if (method === 'Target.createTarget') return Effect.succeed({ targetId: 't-dns' })
          if (method === 'Target.attachToTarget') return Effect.succeed({ sessionId: 's-dns' })
          if (method === 'Page.navigate') {
            queueMicrotask(() => {
              listener?.({
                method: 'Fetch.requestPaused',
                sessionId,
                params: {
                  requestId: 'req-unowned-frame',
                  frameId: 'unknown-oopif-frame',
                  resourceType: 'Document',
                  request: { url: 'https://unapproved.example.org/secret' },
                },
              })
              listener?.({
                method: 'Fetch.requestPaused',
                sessionId,
                params: {
                  requestId: 'req-missing-frame',
                  resourceType: 'Document',
                  request: { url: 'https://unapproved.example.org/secret2' },
                },
              })
              listener?.({
                method: 'Fetch.requestPaused',
                sessionId,
                params: {
                  requestId: 'req-ok-1',
                  frameId: 't-dns',
                  resourceType: 'Document',
                  request: { url: 'https://public.example.com/a' },
                },
              })
              listener?.({
                method: 'Fetch.requestPaused',
                sessionId,
                params: {
                  requestId: 'req-ssrf',
                  frameId: 't-dns',
                  resourceType: 'Fetch',
                  request: { url: 'http://127.0.0.1.nip.io/internal' },
                },
              })
              void firstDnsSettled.then(() => {
                listener?.({
                  method: 'Fetch.requestPaused',
                  sessionId,
                  params: {
                    requestId: 'req-ok-2',
                    frameId: 't-dns',
                    resourceType: 'Script',
                    request: { url: 'https://public.example.com/b.js' },
                  },
                })
                listener?.({ method: 'Page.loadEventFired', sessionId, params: {} })
              })
            })
            return Effect.succeed({})
          }
          if (method === 'Runtime.evaluate')
            return Effect.succeed({
              result: {
                value: {
                  url: 'https://public.example.com/a',
                  title: 'DNS',
                  html: `<html><body>${'ok '.repeat(100)}</body></html>`,
                  truncated: false,
                  textLength: 300,
                  hasScripts: false,
                },
              },
            })
          if (method === 'Target.closeTarget')
            queueMicrotask(() => {
              listener?.({
                method: 'Target.detachedFromTarget',
                sessionId: undefined,
                params: { sessionId: 's-dns' },
              })
            })
          return Effect.void
        },
      }
      const rendered = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const host = yield* makeRenderHost(
              { cdp, pid: 1, userAgentOverride },
              {
                resolveHost: async hostName => {
                  lookedUp.push(hostName)
                  return hostName === 'public.example.com'
                },
              }
            )
            return yield* host.render('https://public.example.com/a', {
              timeout: Duration.seconds(2),
              maxHtmlChars: 1000,
              settleQuiet: Duration.millis(20),
              settleMax: Duration.seconds(1),
            })
          })
        )
      )
      assert.equal(rendered.blockedRequests, 1)
      assert.deepEqual(lookedUp, ['public.example.com', '127.0.0.1.nip.io'])
      assert.ok(
        posted.some(
          item => item.requestId === 'req-unowned-frame' && item.method === 'Fetch.failRequest'
        ),
        'unknown frameId fails closed'
      )
      assert.ok(
        posted.some(
          item => item.requestId === 'req-missing-frame' && item.method === 'Fetch.failRequest'
        ),
        'missing frameId fails closed'
      )
      assert.ok(
        posted.some(
          item => item.requestId === 'req-ok-1' && item.method === 'Fetch.continueRequest'
        )
      )
      assert.ok(
        posted.some(
          item => item.requestId === 'req-ok-2' && item.method === 'Fetch.continueRequest'
        ),
        'post-resolution cache hit continued without re-calling resolveHost'
      )
      assert.ok(
        posted.some(item => item.requestId === 'req-ssrf' && item.method === 'Fetch.failRequest')
      )
    }
  )

  await claim(
    'read_url accepts only render: "auto" or "browser" and refuses render: "authenticated" before any read',
    async () => {
      const { properties } = readUrlParameters
      assert.ok(typeof properties === 'object' && properties !== null && 'render' in properties)
      const renderMode: unknown = properties.render
      assert.ok(typeof renderMode === 'object' && renderMode !== null && 'enum' in renderMode)
      assert.deepEqual(renderMode.enum, ['auto', 'browser'])
      assert.doesNotMatch(READ_URL_DESCRIPTION, /authenticated|signed-in/)
      let rendered = 0
      let fetched = 0
      const stubReader = await Effect.runPromise(
        Scope.provide(readerScope)(
          makeWebReader({
            renderer: {
              render: () => {
                rendered += 1
                return Effect.die('the stub renderer must not run')
              },
              endSession: Effect.void,
            },
            fetch: () => {
              fetched += 1
              return Promise.reject(new Error('the stub fetch must not run'))
            },
          })
        )
      )
      let registered:
        | {
            execute: (
              ...args: unknown[]
            ) => Promise<{ isError?: boolean; content: readonly { text: string }[] }>
          }
        | undefined
      createWebExtension(stubReader).factory({
        registerTool: (tool: unknown) => {
          registered = tool as typeof registered
        },
        on: () => {},
      } as never)
      assert.ok(registered !== undefined)
      const refused = await registered.execute('call-authenticated', {
        url: 'https://x.com/user/status/1',
        render: 'authenticated',
      })
      assert.equal(refused.isError, true)
      assert.match(refused.content[0]?.text ?? '', /^read_url failed: .*render/s)
      assert.equal(rendered, 0)
      assert.equal(fetched, 0)
    }
  )

  await claim('chromeEnvironment scrubs secrets and keeps only the minimal allowlist', () => {
    const scrubbed = chromeEnvironment({
      PATH: '/usr/bin:/bin',
      HOME: '/Users/test',
      TMPDIR: '/tmp',
      LANG: 'en_US.UTF-8',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      OPENAI_API_KEY: 'sk-openai-secret',
      GH_TOKEN: 'ghp_secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      DISPLAY: ':0',
    })
    assert.deepEqual(scrubbed, {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/test',
      TMPDIR: '/tmp',
      LANG: 'en_US.UTF-8',
    })
  })

  await claim(
    'extractText pretty-prints valid JSON responses up to 512 KB and falls back cleanly on parse errors or oversized payloads',
    () => {
      const pretty = extractText(
        '{"a":1,"b":[2,3]}',
        'https://api.example.com/data',
        'application/json'
      )
      assert.equal(pretty.text, '{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}')
      const plusJson = extractText(
        '{"ok":true}',
        'https://api.example.com/v1',
        'application/vnd.api+json'
      )
      assert.equal(plusJson.text, '{\n  "ok": true\n}')
      const invalid = extractText('{not json', 'https://api.example.com/bad', 'application/json')
      assert.equal(invalid.text, '{not json')
      const big = `{"pad":"${'x'.repeat(512 * 1024)}"}`
      const rawBig = extractText(big, 'https://api.example.com/big', 'application/json')
      assert.equal(rawBig.text, big)
    }
  )

  await claim(
    'render: "browser" pre-checks DNS before launching Chrome and invalid redirects do not escalate to Chrome',
    async () => {
      let renders = 0
      const stubRenderer = {
        render: () => {
          renders += 1
          return Effect.fail(new BrowserError({ reason: 'launch', message: 'should not launch' }))
        },
        endSession: Effect.void,
      }
      const dnsReader = await Effect.runPromise(
        Scope.provide(readerScope)(
          makeWebReader({
            renderer: stubRenderer,
            lookup: async () => [{ address: '127.0.0.1', family: 4 }],
          })
        )
      )
      const refusedBrowser = await read(dnsReader, {
        url: 'https://private.example.invalid/app',
        render: 'browser',
      })
      assert.match(failureOf(refusedBrowser), /Non-public address refused after DNS/)
      assert.equal(renders, 0, 'Chrome was never launched for a private-DNS target')

      const badRedirectReader = await Effect.runPromise(
        Scope.provide(readerScope)(
          makeWebReader({
            renderer: stubRenderer,
            lookup: async () => [{ address: '93.184.216.34', family: 4 }],
            fetch: async () =>
              new Response('', {
                status: 302,
                headers: { location: 'http://[::bad' },
              }),
          })
        )
      )
      const badRedirect = await read(badRedirectReader, {
        url: 'https://public.example.invalid/go',
      })
      assert.match(failureOf(badRedirect), /redirected to an invalid location/)
      assert.equal(renders, 0, 'invalid redirect did not escalate to Chrome')
    }
  )

  await claim(
    'GitHub blob HTML responses include a non-mutating hint suggesting raw.githubusercontent.com',
    async () => {
      const ghReader = await Effect.runPromise(
        Scope.provide(readerScope)(
          makeWebReader({
            renderer: staticOnlyRenderer,
            lookup: async () => [{ address: '93.184.216.34', family: 4 }],
            fetch: async () =>
              new Response(
                `<!doctype html><html><head><title>README</title></head><body><main><h1>README</h1><p>${'GitHub blob page body text. '.repeat(12)}</p></main></body></html>`,
                { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
              ),
          })
        )
      )
      const slice = documentOf(
        await read(ghReader, { url: 'https://github.com/octocat/hello-world/blob/main/README.md' })
      )
      assert.ok(
        slice.document.limitations.includes(
          'For raw file contents, read https://raw.githubusercontent.com/octocat/hello-world/main/README.md'
        )
      )
    }
  )

  await claim(
    'loopback proxy blocks private literal IPs and private-DNS targets with 403 and tunnels validated targets',
    async () => {
      const net = await import('node:net')
      const http = await import('node:http')
      const sendConnect = (proxyPort: number, target: string): Promise<string> =>
        new Promise((resolve, reject) => {
          const socket = net.connect(proxyPort, '127.0.0.1', () => {
            socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
          })
          let buf = ''
          socket.on('data', chunk => {
            buf += chunk.toString('utf8')
            if (buf.includes('\r\n\r\n')) {
              socket.destroy()
              resolve(buf)
            }
          })
          socket.once('error', reject)
        })
      const sendHttpProxy = (
        proxyPort: number,
        targetUrl: string,
        extraHeaders: Record<string, string> = {}
      ): Promise<number> =>
        new Promise((resolve, reject) => {
          let hostHeader = 'invalid.example'
          try {
            hostHeader = new URL(targetUrl).host || hostHeader
          } catch {}
          const req = http.request(
            {
              host: '127.0.0.1',
              port: proxyPort,
              method: 'GET',
              path: targetUrl,
              headers: { host: hostHeader, ...extraHeaders },
            },
            res => {
              res.resume()
              res.once('end', () => resolve(res.statusCode ?? 0))
            }
          )
          req.once('error', reject)
          req.end()
        })
      const sendConnectTunnel = (
        proxyPort: number,
        target: string,
        innerPath: string
      ): Promise<{ readonly handshake: string; readonly tunneled: string }> =>
        new Promise((resolve, reject) => {
          const socket = net.connect(proxyPort, '127.0.0.1', () => {
            socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
          })
          let handshake = ''
          let tunneled = ''
          let established = false
          socket.on('data', chunk => {
            const text = chunk.toString('utf8')
            if (established) {
              tunneled += text
            } else {
              handshake += text
              const sep = handshake.indexOf('\r\n\r\n')
              if (sep !== -1) {
                established = true
                const trailing = handshake.slice(sep + 4)
                handshake = handshake.slice(0, sep + 4)
                if (trailing.length > 0) tunneled += trailing
                socket.write(
                  `GET ${innerPath} HTTP/1.1\r\nHost: ${target}\r\nConnection: close\r\n\r\n`
                )
              }
            }
          })
          socket.once('end', () => resolve({ handshake, tunneled }))
          socket.once('error', reject)
        })

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const proxy = yield* startLoopbackProxy({
              lookup: async () => [{ address: '127.0.0.1', family: 4 }],
            })
            for (const blocked of [
              '127.0.0.1:80',
              '169.254.169.254:80',
              '10.0.0.1:443',
              'private-dns.example.invalid:443',
              'ok.fixture.invalid:80/path',
              'user@ok.fixture.invalid:443',
              'ok.fixture.invalid:99999',
            ]) {
              const reply = yield* Effect.promise(() => sendConnect(proxy.port, blocked))
              assert.match(
                reply,
                /^HTTP\/1\.1 403 /,
                `expected 403 for CONNECT ${blocked}, got ${reply}`
              )
            }
            for (const blockedUrl of [
              'http://169.254.169.254/latest/meta-data/',
              'https://ok.fixture.invalid/doc.md',
              'file:///etc/passwd',
            ]) {
              const httpBlocked = yield* Effect.promise(() => sendHttpProxy(proxy.port, blockedUrl))
              assert.equal(httpBlocked, 403, `expected 403 for plain proxy ${blockedUrl}`)
            }
          })
        )
      )

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const proxy = yield* startLoopbackProxy({
              resolveAddress: async host =>
                host === 'ok.fixture.invalid' ? [{ address: '127.0.0.1', family: 4 }] : [],
            })
            const beforeSeen = seen.length
            const status = yield* Effect.promise(() =>
              sendHttpProxy(proxy.port, `http://ok.fixture.invalid:${port}/doc.md`, {
                'Proxy-Authorization': 'Basic c2VjcmV0',
                'Proxy-Connection': 'keep-alive',
                'X-Custom-Header': 'kept',
              })
            )
            assert.equal(status, 200)
            const forwarded = seen.slice(beforeSeen).find(item => item.url === '/doc.md')
            assert.ok(forwarded !== undefined)
            assert.equal(forwarded.headers['x-custom-header'], 'kept')
            assert.equal(forwarded.headers['proxy-authorization'], undefined)
            assert.equal(forwarded.headers['proxy-connection'], undefined)

            const tunnel = yield* Effect.promise(() =>
              sendConnectTunnel(proxy.port, `ok.fixture.invalid:${port}`, '/doc.md')
            )
            assert.match(tunnel.handshake, /^HTTP\/1\.1 200 Connection Established\r\n\r\n$/)
            assert.match(tunnel.tunneled, /^HTTP\/1\.1 200 OK\r\n/)
            assert.match(tunnel.tunneled, /# Fixture Guide/)
          })
        )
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
          /Chrome returned no text\. Google Chrome is not installed/
        )
      }
    )
  } else {
    await claim(
      'a JavaScript-only page is rendered by a clean ephemeral Chrome: rendered text appears and non-public subrequests are blocked before connecting',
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
      }
    )

    await claim(
      'auto keeps a readable static page without Chrome, while render: "browser" sends the same page straight to Chrome with one request',
      async () => {
        seen.length = 0
        const autoSlice = documentOf(await read(reader, { url: `${origin}/page.html` }))
        assert.equal(autoSlice.document.method, 'html')
        assert.match(autoSlice.text, /Fixture Heading/)
        assert.equal(seen.filter(item => item.url === '/page.html').length, 1)

        seen.length = 0
        const browserSlice = renderedOf(
          await read(reader, { url: `${origin}/page.html`, render: 'browser' })
        )
        assert.equal(browserSlice.document.method, 'browser')
        assert.match(browserSlice.text, /Fixture Heading/)
        assert.equal(seen.filter(item => item.url === '/page.html').length, 1)
      }
    )

    await Promise.all([
      claim(
        'clean Chrome isolates cookies and localStorage per page render via disposable browser contexts',
        async () => {
          renderedOf(await read(reader, { url: `${origin}/iso-write.html`, render: 'browser' }))
          const readBack = renderedOf(
            await read(reader, { url: `${origin}/iso-read.html`, render: 'browser' })
          )
          assert.match(readBack.text, /COOKIE=EMPTY LS=EMPTY/)
        }
      ),
      claim(
        'adaptive SPA settling captures async content hydrating more than 750ms after load',
        async () => {
          const slice = renderedOf(await read(reader, { url: `${origin}/delayed-spa.html` }))
          assert.match(slice.text, /Delayed SPA Post/)
          assert.match(slice.text, /SPA_HYDRATED_AFTER_900MS/)
        }
      ),
      claim(
        'cross-origin iframes are blocked before fetching or spawning out-of-process frames that could open WebSockets, even after a non-committing 204 main-frame navigation',
        async () => {
          const before = seen.length
          const slice = renderedOf(
            await read(reader, { url: `${origin}/oopif-parent.html`, render: 'browser' })
          )
          assert.match(slice.text, /OOPIF Parent/)
          assert.ok(
            !seen.slice(before).some(item => item.url === '/oopif-child.html'),
            'cross-origin iframe document never reached the server'
          )
          assert.deepEqual(wsUpgrades, [], 'no WebSocket opened from a cross-origin iframe')

          const before204 = seen.length
          const slice204 = renderedOf(
            await read(reader, { url: `${origin}/oopif-204-parent.html`, render: 'browser' })
          )
          assert.match(slice204.text, /OOPIF 204 Parent/)
          assert.ok(
            !seen.slice(before204).some(item => item.url === '/oopif-child.html'),
            'cross-origin iframe document stayed blocked after 204 main-frame navigation'
          )
          assert.deepEqual(
            wsUpgrades,
            [],
            'no WebSocket opened from cross-origin iframe after 204 navigation'
          )
        }
      ),
      claim(
        'browser rendering skips public images while still counting blocked private images and serving sequential same-host fetches',
        async () => {
          const before = seen.length
          const slice = renderedOf(await read(reader, { url: `${origin}/images-and-waves.html` }))
          assert.match(slice.text, /wave-1-ok \/ wave-2-ok/)
          assert.match(slice.text, /!\[Architecture diagram\]/)
          const observed = seen.slice(before)
          assert.ok(
            !observed.some(item => item.url === '/pub-image.png'),
            'public images are skipped instead of fetched'
          )
          assert.ok(
            !observed.some(item => item.url === '/pixel.gif'),
            'blocked private images never connect'
          )
          assert.match(
            slice.document.limitations.join('\n'),
            /Blocked requests to non-public addresses: 1\./
          )
        }
      ),
      claim(
        'rendered pages disable WebSocket, WebTransport, RTCPeerConnection, Worker, SharedWorker and navigator.serviceWorker before page scripts run',
        async () => {
          const before = seen.length
          const slice = renderedOf(await read(reader, { url: `${origin}/channels.html` }))
          assert.match(slice.text, /ws: refused SecurityError/)
          assert.match(slice.text, /wt: refused SecurityError/)
          assert.match(slice.text, /rtc: refused SecurityError/)
          assert.match(slice.text, /worker: refused SecurityError/)
          assert.match(slice.text, /sw: refused SecurityError/)
          assert.match(slice.text, /serviceWorker controller: null/)
          assert.match(slice.text, /serviceWorker: refused SecurityError/)
          assert.match(slice.text, /serviceWorker registrations: 0/)
          assert.ok(
            !seen
              .slice(before)
              .some(
                item =>
                  item.url === '/ws' ||
                  item.url === '/wt' ||
                  item.url === '/sw.js' ||
                  item.url === '/sw-register.js'
              ),
            'no disabled channel reached the server'
          )
          assert.deepEqual(
            wsUpgrades,
            [],
            'Blob Worker was blocked before any WebSocket handshake could reach the server'
          )
        }
      ),
      claim(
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
      ),
      claim(
        'a subrequest whose origin redirects to a non-public host is refused at the redirected hop, before connecting',
        async () => {
          const before = seen.length
          const slice = renderedOf(await read(reader, { url: `${origin}/subredirect.html` }))
          const observed = seen.slice(before)
          assert.ok(
            observed.some(item => item.url === '/redirect-blocked'),
            'the first hop was fetched'
          )
          assert.ok(
            !observed.some(item => item.url === '/redirected.gif'),
            'the redirected hop never connected'
          )
          assert.match(
            slice.document.limitations.join('\n'),
            /Blocked requests to non-public addresses: 1\./
          )
        }
      ),
      claim('a 403 static answer escalates to clean Chrome once', async () => {
        const before = seen.length
        const slice = renderedOf(await read(reader, { url: `${origin}/forbidden.html` }))
        assert.equal(slice.document.status, 403)
        assert.match(slice.text, /Forbidden/)
        assert.equal(
          seen.slice(before).filter(item => item.url === '/forbidden.html').length,
          2,
          'one static fetch and one browser load'
        )
      }),
      claim(
        'a site that refuses headless user agents serves clean Chrome, which sends a regular Chrome user agent',
        async () => {
          const before = seen.length
          const slice = renderedOf(await read(reader, { url: `${origin}/headless-gate.html` }))
          assert.match(slice.text, /# Past the gate/)
          const agents = seen
            .slice(before)
            .filter(item => item.url === '/headless-gate.html')
            .map(item => item.headers['user-agent'] ?? '')
          assert.equal(agents.length, 2, 'one static fetch and one browser load')
          assert.match(agents[1] ?? '', / Chrome\/\d+\.\d+\.\d+\.\d+ /)
          assert.doesNotMatch(agents[1] ?? '', /Headless/)
        }
      ),
      claim(
        'an error status with an empty page fails in Chrome naming the HTTP status, a rendered page without text fails instead of passing as a document, and an auto read reports both attempts',
        async () => {
          assert.match(
            failureOf(
              await read(reader, { url: `${origin}/empty-forbidden.html`, render: 'browser' })
            ),
            /^Chrome could not load \S+\/empty-forbidden\.html: the site answered HTTP 403 with an empty page \(net::ERR_HTTP_RESPONSE_CODE_FAILURE\)\.$/
          )
          assert.match(
            failureOf(await read(reader, { url: `${origin}/blank.html`, render: 'browser' })),
            /^Chrome loaded \S+\/blank\.html \(HTTP 200\) but the page showed no readable text\.$/
          )
          const auto = failureOf(await read(reader, { url: `${origin}/empty-forbidden.html` }))
          assert.match(
            auto,
            /^No page text was read: the fetch without Chrome returned HTTP 403 with no readable text, and Chrome returned no text either: Chrome could not load \S+: the site answered HTTP 403 with an empty page/
          )
        }
      ),
    ])

    await Promise.all([
      claim(
        'pages that trigger blob, anchor and attachment-frame downloads still render in clean Chrome',
        async () => {
          const before = seen.length
          renderedOf(await read(reader, { url: `${origin}/blob-download.html`, render: 'browser' }))
          const slice = renderedOf(
            await read(reader, { url: `${origin}/download.html`, render: 'browser' })
          )
          assert.match(slice.text, /Download page/)
          const requested = seen.slice(before).map(item => item.url)
          assert.ok(
            requested.includes('/attachment?source=anchor'),
            'the anchor target was requested'
          )
          assert.ok(requested.includes('/attachment?source=frame'), 'the attachment was requested')
        }
      ),
      claim(
        'aborting a browser read during the launch or during the render cancels that render promptly and leaves the shared browser usable',
        async () => {
          const cancelled = await openReader()
          const launchController = new AbortController()
          const launchStarted = Date.now()
          const launchPending = read(
            cancelled,
            { url: `${origin}/hanging.html` },
            launchController.signal
          )
          queueMicrotask(() => launchController.abort())
          const launchFailure = failureOf(await launchPending)
          assert.match(launchFailure, /cancelled/)
          assert.ok(
            Date.now() - launchStarted < 5000,
            'the launch-aborted read returned before the render timeout'
          )
          for (const response of hanging.splice(0)) response.end('')

          documentOf(await read(cancelled, { url: `${origin}/js.html` }))

          const renderController = new AbortController()
          const renderStarted = Date.now()
          const renderPending = read(
            cancelled,
            { url: `${origin}/hanging.html` },
            renderController.signal
          )
          await waitUntil(
            'Chrome to request /hang.js before aborting render',
            () => hanging.length,
            count => count > 0,
            { attempts: 200, intervalMs: 25 }
          )
          renderController.abort()
          const renderFailure = failureOf(await renderPending)
          assert.match(renderFailure, /cancelled/)
          assert.ok(
            Date.now() - renderStarted < 5000,
            'the render-aborted read returned before the render timeout'
          )
          for (const response of hanging.splice(0)) response.end('')

          const slice = documentOf(await read(cancelled, { url: `${origin}/js.html` }))
          assert.match(slice.text, /Rendered Heading/)
          await Effect.runPromise(cancelled.endSession('abort test'))
        }
      ),
    ])

    await claim(
      'concurrent readers each own a clean Chrome: ending one interrupts its render while the peer keeps reading, and every new clean directory is removed on session end',
      async () => {
        const priorClean = new Set(
          readdirSync(join(dataHome, 'browser')).filter(name => name.startsWith('clean-'))
        )
        const ending = await openReader()
        const peer = await openReader()
        const pending = read(ending, { url: `${origin}/hanging.html`, render: 'browser' })
        await waitUntil(
          'Chrome to request the hanging script',
          () => hanging.length,
          requests => requests > 0,
          { attempts: 200, intervalMs: 50 }
        )
        const peerSlice = renderedOf(
          await read(peer, { url: `${origin}/js.html`, render: 'browser' })
        )
        assert.match(peerSlice.text, /Rendered Heading/)
        const liveClean = readdirSync(join(dataHome, 'browser')).filter(
          name => name.startsWith('clean-') && !priorClean.has(name)
        )
        assert.ok(liveClean.length > 0, 'the readers created clean profile directories')
        for (const directory of ['', ...liveClean])
          assert.equal(
            statSync(join(dataHome, 'browser', directory)).mode & 0o777,
            0o700,
            `browser/${directory} is private to the user`
          )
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
          readdirSync(join(dataHome, 'browser')).filter(
            name => name.startsWith('clean-') && !priorClean.has(name)
          ),
          [],
          'newly created clean profile directories were removed on session end'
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
  }
} finally {
  await Effect.runPromise(Scope.close(readerScope, Exit.void))
  for (const response of hanging.splice(0)) response.end('')
  for (const response of heldAbortResponses.splice(0)) response.end('')
  server.closeAllConnections?.()
  await new Promise<void>(resolve => {
    server.close(() => resolve())
  })
  rmSync(fixture, { recursive: true, force: true })
}

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
