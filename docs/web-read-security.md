# Read URL security

Part of [SECURITY](../SECURITY.md). URL validation, DNS resolution, host approval, and Chrome launch live in `src/web/network.ts`, `src/web/authenticated-hosts.ts`, `src/web/session-renderer.ts`, `src/web/browser.ts`, and `src/web/profile.ts`.

## Unauthenticated default and authenticated opt-in

- `render: "auto"` (the default) and `render: "browser"` always use an unauthenticated ephemeral headless Chrome profile (`<data-home>/browser/clean-*`, removed on close) with a per-page disposable incognito browser context (`Target.createBrowserContext`). Neither the lead nor delegated children expose your signed-in Chrome sessions during normal HTTP or JS rendering, and cookies or site storage are not shared across pages.
- `render: "authenticated"` is available only in the main conversation (never in delegated children and never via automatic escalation). It launches a separate headless Chrome backed by an APFS CoW copy of your signed-in Chrome profile (`<data-home>/browser/user-data`).
- Before opening the signed-in profile for an unapproved host, `read_url` asks for interactive approval in the TUI: `Allow this session`, `Always allow <host>`, or `esc` to deny. Without the interactive TUI (delegated children, RPC, print mode) the read is refused. Approvals bind exact scheme and host (preventing subdomain wildcarding and `https:` to `http:` downgrade); permanently approved entries are stored in `<data-home>/browser/authenticated-hosts.json` (`0600`). Top-level document navigations and redirects that leave the approved target are refused.
- Authenticated visits can trigger site-side effects and run inside a profile containing your copied Chrome cookies; approve only sites you trust. Chrome receives the real account home from `userInfo().homedir` (ignoring inherited `HOME`) because macOS locates the login Keychain there to decrypt copied cookies.
- A live authenticated session's `profile.lock` blocks refresh until Chrome and observed helpers are verified gone; separate concurrent dev processes fall back to a disposable APFS CoW copy removed on exit. Delete `<data-home>/browser/` after stopping dev if you want to discard the copy or reset approved hosts.

## Network filtering and accepted threat-model limits

- **Static HTTP reads (`fetchPublic`):** Block non-http(s) schemes, URLs with credentials, `localhost` / `.local` / `.internal` / `.localdomain` / `.home.arpa`, and literal non-public IPv4/IPv6 addresses. Hostnames are resolved via DNS before connecting, all returned addresses must be public, and the validated IP is pinned on the TCP/TLS connection (preventing DNS rebinding across initial requests and redirect hops).
- **Chrome subrequests (`render-host.ts`):** Synchronous `Fetch` interception fails closed on unowned requests, blocks cross-origin `Document` subframes (preventing Out-Of-Process Iframes from bypassing page channel restrictions), applies URL and literal-IP validation (allowing `data:` and `blob:` subrequests), and resolves non-literal hostnames via DNS (cached per render) before continuing, blocking hosts that resolve to private addresses. True DNS rebinding between our pre-check and Chrome's own resolver, private-address `preconnect`, and profile background traffic outside DevTools request interception remain outside dev's enforcement.
- **Page non-HTTP channels and workers:** Page documents disable `WebSocket`, `WebTransport`, `RTCPeerConnection`, `Worker`, `SharedWorker`, and `navigator.serviceWorker` via `Page.addScriptToEvaluateOnNewDocument`.

These limits do not authorize private-network access. Treat all fetched content as untrusted text, including pages read through your signed-in account.
