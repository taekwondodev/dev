# Read URL security

Part of [SECURITY](../SECURITY.md). Network policy and Chrome flags live in `src/web-network.ts`, `src/web-browser.ts`, and `src/web-profile.ts`.

## Authenticated profile copy

- `read_url` deliberately gives the lead and every child your signed-in Chrome sessions. Authenticated visits can trigger site-side effects; separate pages isolate results and teardown, not cookies or site storage. The copy protects your running Chrome, not your anonymity.
- Chrome receives the real account home from `userInfo().homedir` (ignoring inherited `HOME`) because macOS locates the login Keychain there to decrypt copied cookies.
- A live owner's `profile.lock` blocks refresh or deletion until Chrome and observed helpers are verified gone. Owner death releases that lock even if helpers survive; follow [browser recovery](private-state.md#browser-recovery-after-owner-death).

## Accepted threat-model limits

- **Chrome DNS rebinding:** Chrome resolves hostnames independently after DevTools admission, so DNS rebinding can reach private services if Chrome's own protections allow it. Static retrieval pins connections and does not share this gap.
- **`preconnect`:** A private-address `preconnect` can open a data-less TCP handshake. Profile or background traffic outside DevTools interception is outside dev's enforcement.
- **HTTPS `WebTransport` removal:** Removing `WebTransport` has not been verified on an HTTPS page ([PR #143](https://github.com/taekwondodev/dev/pull/143)).

These limits do not authorize private-network access. Treat all fetched content as untrusted text, including pages read through your signed-in account.
