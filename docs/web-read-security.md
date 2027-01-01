# Read URL security

Part of [SECURITY](../SECURITY.md). URL validation, DNS resolution, Chrome launch, and the loopback proxy live in `src/web/network.ts`, `src/web/session-renderer.ts`, `src/web/browser/launch.ts`, `src/web/browser/proxy.ts`, and `src/web/browser/render-host.ts`.

## Clean Chrome only

- `read_url` never uses your signed-in Chrome profile, cookies, or Keychain. `render: "auto"` (the default) and `render: "browser"` use an ephemeral headless Chrome profile (`<data-home>/browser/clean-*`, removed on close) with a per-page disposable incognito browser context (`Target.createBrowserContext`) that denies downloads. Cookies and site storage are not shared across pages.
- Chrome spawns with a minimal environment allowlist (`PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `USER`, `LOGNAME`, `SHELL`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`) so host credentials (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GH_TOKEN`, etc.) are never exposed to the browser process.
- Pages that need a login are not readable; `read_url` returns what an anonymous visitor sees.

## Network filtering and accepted threat-model limits

- **Static HTTP reads (`fetchPublic`):** Block non-http(s) schemes, URLs with credentials, `localhost` / `.local` / `.internal` / `.localdomain` / `.home.arpa`, and literal non-public IPv4/IPv6 addresses. Hostnames are resolved via DNS before connecting, all returned addresses must be public, and the validated IP is pinned on the TCP/TLS connection (preventing DNS rebinding across initial requests and redirect hops). Invalid redirect locations fail directly without escalating to Chrome.
- **Browser pre-flight DNS check (`reader.ts`):** Direct `render: "browser"` reads resolve the target hostname via `resolvePublicAddresses` before spawning host Chrome, so private-DNS targets fail immediately without launching a browser.
- **Loopback DNS-pinned proxy (`proxy.ts`):** Each Chrome launch starts an ephemeral `node:http` proxy bound strictly to `127.0.0.1:0` in the same Effect `Scope` (`--proxy-server=http://127.0.0.1:<port>`, `--proxy-bypass-list=<-loopback>`). DevTools uses `--remote-debugging-pipe` over stdio rather than TCP. Both `CONNECT` tunnels and plain HTTP proxy requests validate the destination with `validateUrlSync`, resolve hostnames via `resolvePublicAddresses`, reject non-public/private targets with `403`, and dial the pinned public IP directly, closing DNS rebinding, private-address `preconnect`, and unintercepted background traffic.
- **Chrome subrequests (`render-host.ts`):** As defense-in-depth, synchronous `Fetch` interception fails closed on unowned requests, blocks cross-origin `Document` subframes (preventing Out-Of-Process Iframes from bypassing page channel restrictions), applies URL and literal-IP validation (allowing `data:` and `blob:` subrequests), and resolves non-literal hostnames via DNS (cached per render) before continuing, blocking hosts that resolve to private addresses.
- **Page non-HTTP channels and workers:** Page documents disable `WebSocket`, `WebTransport`, `RTCPeerConnection`, `Worker`, `SharedWorker`, and `navigator.serviceWorker` via `Page.addScriptToEvaluateOnNewDocument`.

These limits do not authorize private-network access. Treat all fetched content as untrusted text.
