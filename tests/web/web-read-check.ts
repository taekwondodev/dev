import assert from 'node:assert/strict'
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
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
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
import {
  assertCopyReleased,
  makeChromeSource,
  makeFixtureFetch,
  staticOnlyRenderer,
} from './chrome-fixture.ts'
import { CHROME_EXECUTABLES, findChrome, makeBrowserProfileOwner } from '../../src/web/profile.ts'
import { makeSessionRenderer } from '../../src/web/session-renderer.ts'
import { BrowserError, makeRenderHost, type CdpClient } from '../../src/web/browser.ts'
import { decodeUserAgentOverride } from '../../src/web/browser/cdp.ts'
import {
  makeWebReader,
  type AuthorizeAuthenticatedRead,
  type ReadOutcome,
  type WebReader,
} from '../../src/web/reader.ts'
import {
  fetchPublic,
  isPublicAddress,
  isPublicHostname,
  performPinnedRequest,
  validateUrl,
} from '../../src/web/network.ts'
import {
  canonicalAuthTarget,
  hostMatchesApproved,
  makeAuthenticatedHostStore,
} from '../../src/web/authenticated-hosts.ts'
import { sliceDocument } from '../../src/web/documents.ts'
import { extractMarkdown, extractText, type Extracted } from '../../src/web/extract.ts'
import { createWebExtension, toResult, toText } from '../../src/web/extension.ts'
import { loadPiPickerModules } from '../../src/core/pi-internals.ts'
import { resolvePiPackage } from '../../src/core/pi-runtime.ts'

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
const wsUpgrades: string[] = []
const hanging: ServerResponse[] = []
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
    case '/teaser.html': {
      const cookie = request.headers.cookie ?? ''
      if (cookie.includes(`session=${SECRET}`) || cookie.includes(`session=${ROTATED}`))
        return reply(
          200,
          'text/html',
          `<!doctype html><html><head><title>Teaser Unlocked</title></head><body><main><h1>FULL AUTHENTICATED POST</h1><p>${'Full member article text. '.repeat(20)}</p></main></body></html>`
        )
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>Teaser</title></head><body><main><h1>Sign in to view</h1><p>${'Public teaser copy exceeding two hundred characters so auto mode does not escalate. '.repeat(5)}</p></main></body></html>`
      )
    }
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
    case '/auth-bounce-other':
      return reply(302, 'text/plain', 'bounce', {
        location: `http://other.fixture.invalid:${port}/account`,
      })
    case '/auth-js-bounce.html':
      return reply(
        200,
        'text/html',
        `<!doctype html><html><head><title>JS Bounce</title></head><body><main id="root">loading</main><script>
window.addEventListener('load', () => {
  setTimeout(() => { location.href = 'http://other.fixture.invalid:${port}/account'; }, 30);
});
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
    case '/account': {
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

const source = makeChromeSource(fixture, { host: 'app.fixture.invalid', port })
const { userData: sourceUserData, cookiesPath, writeCookies } = source
writeCookies(SECRET)
const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
const sourceBefore = sha(cookiesPath)

const chrome = findChrome(CHROME_EXECUTABLES)
const profileOptions = {
  dataHome,
  sourceUserData,
  chromeExecutables: CHROME_EXECUTABLES,
}
const allowAllAuthenticated: AuthorizeAuthenticatedRead = url =>
  Effect.succeed({ kind: 'allow', approvedHost: canonicalAuthTarget(url) })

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
          chromeArguments: ['--host-resolver-rules=MAP *.fixture.invalid 127.0.0.1'],
          resolveHost: async host =>
            host.endsWith('.fixture.invalid') ? true : isPublicHostname(host),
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
            authorizeAuthenticated: allowAllAuthenticated,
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
const outputs: string[] = []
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
      assert.ok(!existsSync(join(dataHome, 'browser', 'user-data')), 'no profile copy was made')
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
    'profile refresh reuses unchanged files with nanosecond timestamps, skips LevelDB LOCK and symlinks, prunes stale entries, and removes legacy disabled marker',
    async () => {
      const reuseSource = join(fixture, 'profile-reuse-source')
      const reuseHome = join(fixture, 'profile-reuse-home')
      const reuseSourceProfile = join(reuseSource, 'Default')
      mkdirSync(join(reuseSourceProfile, 'Network'), { recursive: true })
      mkdirSync(join(reuseSourceProfile, 'IndexedDB', 'site.leveldb'), { recursive: true })
      mkdirSync(join(reuseHome, 'browser'), { recursive: true, mode: 0o700 })
      const legacyDisabled = join(reuseHome, 'browser', 'disabled')
      writeFileSync(legacyDisabled, '')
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
      assert.equal(existsSync(legacyDisabled), false, 'obsolete disabled marker was deleted')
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
        fetchPublic(`http://app.fixture.invalid:${port}/auth-bounce-other`, {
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
      setTimeout(() => abortController.abort(), 30)
      const aborted = await Effect.runPromiseExit(
        performPinnedRequest(
          new URL(`http://pinned.unresolvable.invalid:${port}/slow-doc.md`),
          loopback,
          16 * 1024,
          abortController.signal
        )
      )
      assert.ok(Exit.isFailure(aborted))
      assert.match(String(Cause.squash(aborted.cause)), /cancelled/)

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
              allowedDocumentHost: 'https://public.example.com',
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
    'authenticated host policy enforces exact scheme+host matching, interactive approval, 0600 persistence without clobbering corrupt files, and refuses delegated or non-UI callers',
    async () => {
      assert.equal(hostMatchesApproved('bank.co.uk', 'www.co.uk'), false)
      assert.equal(hostMatchesApproved('victim.github.io', 'www.github.io'), false)
      assert.equal(hostMatchesApproved('sub.example.org', 'example.org'), false)
      assert.equal(hostMatchesApproved('x.com.', 'X.COM'), true)

      const policyHome = join(fixture, 'auth-policy')
      mkdirSync(policyHome, { mode: 0o700 })
      const store = makeAuthenticatedHostStore(policyHome)
      assert.equal(store.approvedTargetFor(new URL('https://x.com/')), undefined)

      const { root: piRoot } = await Effect.runPromise(resolvePiPackage)
      ;(await loadPiPickerModules(piRoot)).theme.initTheme(undefined)
      const ENTER = '\r'
      const DOWN = '\x1b[B'
      const ESCAPE = '\x1b'
      let prompts = 0
      let nextKeys: readonly string[] = [ESCAPE]
      let shown = ''
      let renderedAuth = 0
      const stubReader = await Effect.runPromise(
        Scope.provide(readerScope)(
          makeWebReader({
            renderer: {
              render: (url, _max, opts) => {
                if (opts?.authenticated === true) renderedAuth += 1
                return Effect.succeed({
                  finalUrl: url,
                  title: 'Authed',
                  html: `<html><body><h1>Authed</h1><p>${'Body '.repeat(60)}</p></body></html>`,
                  htmlTruncated: false,
                  status: 200,
                  blockedRequests: 0,
                })
              },
              endSession: Effect.void,
            },
          })
        )
      )

      const delegatedDenied = failureOf(
        await read(stubReader, { url: 'https://x.com/user/status/1', render: 'authenticated' })
      )
      assert.match(delegatedDenied, /only available in the main conversation/)
      assert.equal(renderedAuth, 0)

      let registered:
        | {
            execute: (
              ...args: unknown[]
            ) => Promise<{ isError?: boolean; content: readonly { text: string }[] }>
          }
        | undefined
      createWebExtension(stubReader, { dataHome: policyHome, packageRoot: piRoot }).factory({
        registerTool: (tool: unknown) => {
          registered = tool as typeof registered
        },
        on: () => {},
      } as never)
      assert.ok(registered !== undefined)
      interface Prompt {
        render: (width: number) => string[]
        handleInput: (data: string) => void
      }
      const uiCtx = {
        hasUI: true,
        mode: 'tui',
        ui: {
          custom: (
            factory: (
              screen: unknown,
              theme: unknown,
              keybindings: unknown,
              done: (choice: unknown) => void
            ) => Prompt
          ) =>
            new Promise(resolve => {
              prompts += 1
              const prompt = factory({ requestRender: () => {} }, undefined, undefined, resolve)
              shown = stripVTControlCharacters(prompt.render(120).join('\n'))
              for (const key of nextKeys) prompt.handleInput(key)
            }),
        },
      }
      const noUiCtx = { hasUI: false, mode: 'tui', ui: uiCtx.ui }
      const rpcCtx = { hasUI: true, mode: 'rpc', ui: uiCtx.ui }

      const noUiRes = await registered.execute(
        'call-no-ui',
        { url: 'https://x.com/user/status/1', render: 'authenticated' },
        undefined,
        undefined,
        noUiCtx
      )
      assert.equal(noUiRes.isError, true)
      assert.match(noUiRes.content[0]?.text ?? '', /requires interactive approval/)
      const rpcRes = await registered.execute(
        'call-rpc',
        { url: 'https://x.com/user/status/1', render: 'authenticated' },
        undefined,
        undefined,
        rpcCtx
      )
      assert.equal(rpcRes.isError, true)
      assert.match(rpcRes.content[0]?.text ?? '', /requires interactive approval/)
      assert.equal(prompts, 0)

      nextKeys = [ESCAPE]
      const deniedRes = await registered.execute(
        'call-deny',
        { url: 'https://x.com/user/status/1', render: 'authenticated' },
        undefined,
        undefined,
        uiCtx
      )
      assert.equal(deniedRes.isError, true)
      assert.match(deniedRes.content[0]?.text ?? '', /refused for x\.com/)
      assert.equal(prompts, 1)
      assert.equal(renderedAuth, 0)
      assert.deepEqual(
        shown.split('\n').map(line => line.trimEnd()),
        [
          '\u{f0ac} x.com wants your signed-in Chrome profile',
          '  https://x.com/user/status/1',
          '',
          '→ Allow this session  ask again next session',
          '  Always allow x.com  saved until you reset approvals',
          '',
          '↑↓ select  enter allow  esc deny',
        ]
      )

      nextKeys = [ENTER]
      const sessRes = await registered.execute(
        'call-sess',
        { url: 'https://x.com/user/status/2', render: 'authenticated' },
        undefined,
        undefined,
        uiCtx
      )
      assert.equal(sessRes.isError, undefined)
      assert.equal(prompts, 2)
      assert.equal(renderedAuth, 1)

      const sessReused = await registered.execute(
        'call-sess-2',
        { url: 'https://x.com/user/status/3', render: 'authenticated' },
        undefined,
        undefined,
        uiCtx
      )
      assert.equal(sessReused.isError, undefined)
      assert.equal(prompts, 2, 'session approval reuses exact scheme+host without re-prompting')

      nextKeys = [ESCAPE]
      const httpDowngrade = await registered.execute(
        'call-downgrade',
        { url: 'http://x.com/user/status/3', render: 'authenticated' },
        undefined,
        undefined,
        uiCtx
      )
      assert.equal(httpDowngrade.isError, true, 'https approval does not authorize http downgrade')
      assert.equal(prompts, 3)

      nextKeys = [DOWN, ENTER]
      const alwaysRes = await registered.execute(
        'call-always',
        { url: 'https://example.org/private', render: 'authenticated' },
        undefined,
        undefined,
        uiCtx
      )
      assert.equal(alwaysRes.isError, undefined)
      assert.equal(prompts, 4)
      assert.equal(lstatSync(store.filePath).mode & 0o777, 0o600)
      assert.equal(lstatSync(join(policyHome, 'browser')).mode & 0o777, 0o700)
      assert.deepEqual(JSON.parse(readFileSync(store.filePath, 'utf8')), {
        hosts: ['https://example.org'],
      })

      const freshStore = makeAuthenticatedHostStore(policyHome)
      assert.equal(
        freshStore.approvedTargetFor(new URL('https://example.org/other')),
        'https://example.org'
      )
      assert.equal(freshStore.approvedTargetFor(new URL('http://example.org/other')), undefined)
      assert.equal(freshStore.approvedTargetFor(new URL('https://sub.example.org/')), undefined)
      assert.equal(freshStore.approvedTargetFor(new URL('https://x.com/')), undefined)

      writeFileSync(store.filePath, '{corrupt', { mode: 0o600 })
      const corruptSave = await Effect.runPromiseExit(
        freshStore.approveAlways(new URL('https://another.example.org/'))
      )
      assert.ok(Exit.isFailure(corruptSave), 'corrupt file refuses overwrite and surfaces error')
      assert.equal(readFileSync(store.filePath, 'utf8'), '{corrupt')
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
      'a JavaScript-only page is rendered by a clean ephemeral Chrome without copying the signed-in profile: rendered text appears, non-public subrequests are blocked before connecting, and the source profile is untouched',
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
        assert.doesNotMatch(
          slice.document.limitations.join('\n'),
          /signed-in profile/,
          'clean Chrome reads do not claim signed-in profile usage'
        )
        assert.equal(sha(cookiesPath), sourceBefore, 'the source cookie database is byte-identical')
        assert.equal(
          existsSync(join(dataHome, 'browser', 'copy-state.json')),
          false,
          'clean auto escalation did not copy the signed-in Chrome profile'
        )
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
      claim(
        'a 403 static answer escalates to clean Chrome once without using the signed-in profile copy',
        async () => {
          const before = seen.length
          const slice = renderedOf(await read(reader, { url: `${origin}/forbidden.html` }))
          assert.equal(slice.document.status, 403)
          assert.match(slice.text, /Forbidden/)
          assert.doesNotMatch(slice.document.limitations.join('\n'), /signed-in profile/)
          assert.equal(
            seen.slice(before).filter(item => item.url === '/forbidden.html').length,
            2,
            'one static fetch and one browser load'
          )
        }
      ),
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

    await claim(
      'the signed-in Chrome copy also sends a regular Chrome user agent to a site that refuses headless ones',
      async () => {
        const slice = renderedOf(
          await read(reader, { url: `${origin}/headless-gate.html`, render: 'authenticated' })
        )
        assert.match(slice.text, /# Past the gate/)
      }
    )

    await claim(
      'render: "browser" uses clean unauthenticated Chrome while render: "authenticated" opens the signed-in profile copy',
      async () => {
        seen.length = 0
        const autoSlice = documentOf(await read(reader, { url: `${origin}/teaser.html` }))
        assert.equal(autoSlice.document.method, 'html')
        assert.match(autoSlice.text, /Sign in to view/)
        assert.equal(seen.filter(item => item.url === '/teaser.html').length, 1)

        seen.length = 0
        const browserSlice = renderedOf(
          await read(reader, { url: `${origin}/teaser.html`, render: 'browser' })
        )
        assert.match(browserSlice.text, /Sign in to view/)
        assert.doesNotMatch(browserSlice.text, /FULL AUTHENTICATED POST/)

        seen.length = 0
        const authedSlice = renderedOf(
          await read(reader, { url: `${origin}/teaser.html`, render: 'authenticated' })
        )
        assert.match(authedSlice.text, /FULL AUTHENTICATED POST/)
        assert.match(
          authedSlice.document.limitations.join('\n'),
          /Chrome used a separate copy of your signed-in profile\. The site may have recorded the visit\./
        )
        assert.equal(
          seen.filter(item => item.url === '/teaser.html').length,
          1,
          'authenticated mode went straight to Chrome with a single request'
        )
      }
    )

    await claim(
      'authenticated mode refuses cross-site top-level HTTP and post-load JS redirects leaving the approved target',
      async () => {
        seen.length = 0
        const [refusedRes, jsRefusedRes] = await Promise.all([
          read(reader, { url: `${origin}/auth-bounce-other`, render: 'authenticated' }),
          read(reader, { url: `${origin}/auth-js-bounce.html`, render: 'authenticated' }),
        ])
        const refused = failureOf(refusedRes)
        assert.match(refused, /Authenticated navigation to .*other\.fixture\.invalid.* was refused/)
        assert.match(refused, /render: "authenticated"/)
        const jsRefused = failureOf(jsRefusedRes)
        assert.match(
          jsRefused,
          /Authenticated navigation to .*other\.fixture\.invalid.* was refused/
        )
        assert.match(jsRefused, /render: "authenticated"/)
        assert.ok(
          !seen.some(item => item.url === '/account' && item.headers.host?.startsWith('other.')),
          'the cross-site redirect targets never received a request'
        )
      }
    )

    await claim(
      'copied fixture cookies authenticate render: "authenticated" pages (never render: "auto"), and a live copy refuses a second acquisition instead of being overwritten',
      async () => {
        const cleanSlice = renderedOf(await read(reader, { url: `${origin}/account` }))
        assert.match(cleanSlice.text, /ANONYMOUS VISITOR/)
        assert.doesNotMatch(cleanSlice.text, /ACCOUNT MARKER/)

        const slice = renderedOf(
          await read(reader, { url: `${origin}/account`, render: 'authenticated' })
        )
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
      'a fresh authenticated browser launch refreshes authentication data from the source, and the copy is released once the browser settles',
      async () => {
        await Effect.runPromise(reader.endSession('refresh test'))
        await assertCopyReleased(profileOptions, 'after endSession closed the browser')
        writeCookies(ROTATED)
        const slice = renderedOf(
          await read(reader, { url: `${origin}/account`, render: 'authenticated' })
        )
        assert.match(slice.text, /ACCOUNT MARKER ROTATED/)
      }
    )

    await claim(
      'a cookie database locked exclusively by Chrome fails render: "authenticated" with an actionable error without launching, while clean render: "auto" still succeeds',
      async () => {
        await Effect.runPromise(reader.endSession('locked cookie test'))
        rmSync(join(dataHome, 'browser', 'copy-state.json'), { force: true })
        const holder = new DatabaseSync(cookiesPath)
        holder.exec('BEGIN EXCLUSIVE')
        try {
          const authFailure = failureOf(
            await read(reader, { url: `${origin}/account`, render: 'authenticated' })
          )
          assert.match(
            authFailure,
            /Couldn't copy Chrome's cookie database\. Close Chrome or retry/
          )
          const cleanSlice = renderedOf(await read(reader, { url: `${origin}/account` }))
          assert.match(cleanSlice.text, /ANONYMOUS VISITOR/)
        } finally {
          holder.exec('ROLLBACK')
          holder.close()
        }
        const status = await Effect.runPromise(makeBrowserProfileOwner(profileOptions).status)
        assert.equal(status.inUse, false)
        assert.equal(
          status.copy?.complete,
          false,
          'the interrupted refresh is recorded as incomplete'
        )
      }
    )

    await Promise.all([
      claim('blob and anchor downloads triggered by a rendered page land nowhere', async () => {
        const before = seen.length
        renderedOf(
          await read(reader, { url: `${origin}/blob-download.html`, render: 'authenticated' })
        )
        assert.ok(
          seen.slice(before).some(item => item.url === '/attachment?source=anchor'),
          'the anchor target was requested'
        )
        assert.deepEqual(readdirSync(source.downloads), [], 'nothing was downloaded')
        renderedOf(await read(reader, { url: `${origin}/blob-download.html`, render: 'browser' }))
        assert.deepEqual(readdirSync(source.downloads), [], 'nothing was downloaded in clean mode')
      }),
      claim(
        'a rendered page cannot save files: an attachment frame is fetched but nothing lands in the download directory of the copied preferences',
        async () => {
          const before = seen.length
          const slice = renderedOf(
            await read(reader, { url: `${origin}/download.html`, render: 'authenticated' })
          )
          assert.match(slice.text, /Download page/)
          assert.ok(
            seen.slice(before).some(item => item.url === '/attachment?source=frame'),
            'the attachment was requested'
          )
          assert.deepEqual(readdirSync(source.downloads), [], 'nothing was downloaded')
        }
      ),
      claim(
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
      ),
    ])

    await claim(
      'concurrent authenticated readers use an ephemeral APFS CoW copy when the primary lock is held, interrupt cleanly on endSession, and remove ephemeral copies on exit',
      async () => {
        const priorClean = new Set(
          readdirSync(join(dataHome, 'browser')).filter(name => name.startsWith('clean-'))
        )
        const ending = await openReader()
        const peer = await openReader()
        const pending = read(ending, { url: `${origin}/hanging.html`, render: 'authenticated' })
        await waitUntil(
          'Chrome to request the hanging script',
          () => hanging.length,
          requests => requests > 0,
          { attempts: 200, intervalMs: 50 }
        )
        const peerSlice = renderedOf(
          await read(peer, { url: `${origin}/account`, render: 'authenticated' })
        )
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
          readdirSync(join(dataHome, 'browser')).filter(
            name =>
              name.startsWith('ephemeral-') || (name.startsWith('clean-') && !priorClean.has(name))
          ),
          [],
          'ephemeral and newly created clean profile directories were removed on session end'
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

  await claim(
    'no tool result, model-facing text or limitation produced during this run carries fixture credentials',
    () => {
      assert.ok(outputs.length > 20)
      const everything = JSON.stringify(outputs)
      assert.ok(!everything.includes(SECRET) && !everything.includes(ROTATED))
    }
  )
} finally {
  await Effect.runPromise(Scope.close(readerScope, Exit.void))
  server.close()
  rmSync(fixture, { recursive: true, force: true })
}

console.log(JSON.stringify({ result: 'passed', checks: passed }, null, 2))
