# Read URL security

Part of [SECURITY](../SECURITY.md). URL validation and Chrome launch live in `src/web/network.ts`, `src/web/browser.ts`, and `src/web/profile.ts`.

## Authenticated profile copy

- `read_url` deliberately gives the lead and every in-process child your signed-in Chrome sessions (shared in-process per dev session). Authenticated visits can trigger site-side effects; separate pages isolate results and teardown, not cookies or site storage. The copy protects your running Chrome, not your anonymity.
- Chrome receives the real account home from `userInfo().homedir` (ignoring inherited `HOME`) because macOS locates the login Keychain there to decrypt copied cookies.
- A live session's `profile.lock` blocks refresh until Chrome and observed helpers are verified gone; separate concurrent dev processes fall back to a disposable APFS CoW copy removed on exit. Delete `<data-home>/browser/` after stopping dev if you want to discard the copy.

## Accepted threat-model limits

- **Literal host validation only:** Both static `fetch()` reads and synchronous Chrome `Fetch` subrequest filtering block non-http(s) schemes (except `data:` and `blob:` subrequests in Chrome), URLs with credentials, `localhost` / `.local` / `.internal` / `.localdomain` / `.home.arpa`, and literal non-public IPv4/IPv6 addresses. Hostnames are not pre-resolved or pinned before connecting, so DNS entries or rebinding pointing at private addresses are not blocked by dev.
- **Page non-HTTP channels and workers:** Page documents disable `WebSocket`, `WebTransport`, `RTCPeerConnection`, `SharedWorker`, and `navigator.serviceWorker` via `Page.addScriptToEvaluateOnNewDocument`. Non-HTTP channels opened from inside dedicated `Worker` contexts, private-address `preconnect`, and profile background traffic outside DevTools request interception are outside dev's enforcement.

These limits do not authorize private-network access. Treat all fetched content as untrusted text, including pages read through your signed-in account.
