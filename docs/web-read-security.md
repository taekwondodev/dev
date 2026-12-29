# Read URL security

Part of [SECURITY](../SECURITY.md). URL validation, DNS resolution, and Chrome launch live in `src/web/network.ts`, `src/web/session-renderer.ts`, and `src/web/browser.ts`.

## Clean Chrome only

- `read_url` never uses your signed-in Chrome profile, cookies, or Keychain. `render: "auto"` (the default) and `render: "browser"` use an ephemeral headless Chrome profile (`<data-home>/browser/clean-*`, removed on close) with a per-page disposable incognito browser context (`Target.createBrowserContext`) that denies downloads. Cookies and site storage are not shared across pages.
- Pages that need a login are not readable; `read_url` returns what an anonymous visitor sees.

## Network filtering and accepted threat-model limits

- **Static HTTP reads (`fetchPublic`):** Block non-http(s) schemes, URLs with credentials, `localhost` / `.local` / `.internal` / `.localdomain` / `.home.arpa`, and literal non-public IPv4/IPv6 addresses. Hostnames are resolved via DNS before connecting, all returned addresses must be public, and the validated IP is pinned on the TCP/TLS connection (preventing DNS rebinding across initial requests and redirect hops).
- **Chrome subrequests (`render-host.ts`):** Synchronous `Fetch` interception fails closed on unowned requests, blocks cross-origin `Document` subframes (preventing Out-Of-Process Iframes from bypassing page channel restrictions), applies URL and literal-IP validation (allowing `data:` and `blob:` subrequests), and resolves non-literal hostnames via DNS (cached per render) before continuing, blocking hosts that resolve to private addresses. True DNS rebinding between our pre-check and Chrome's own resolver, private-address `preconnect`, and profile background traffic outside DevTools request interception remain outside dev's enforcement.
- **Page non-HTTP channels and workers:** Page documents disable `WebSocket`, `WebTransport`, `RTCPeerConnection`, `Worker`, `SharedWorker`, and `navigator.serviceWorker` via `Page.addScriptToEvaluateOnNewDocument`.

These limits do not authorize private-network access. Treat all fetched content as untrusted text.
