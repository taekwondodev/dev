# Working on dev

## Objectives and anti-drift

- **Primary measure & critical path:** Optimize human time to an accepted result and maximize critical-path speed (cold startup, concurrent Git checkouts/worktrees, lead turn latency, prompt-cache hit rate).
- **Complexity budget:** Justify high internal complexity only on the critical path or with observed real-session usage or failures (`docs/performance/usage-baseline.json`). Never add speculative features, unmeasured fallbacks, detached daemons, or divergent Pi forks.
- **Scope:** Single macOS user, cooperative trust with no OS sandbox ([Security](SECURITY.md)), 3-tool surface (`workspace`, `work`, `read_url`).

## Boundaries

- Leave credentials, `~/.pi/agent/` state, other agent environments, and untracked `profiles/` unchanged unless authorized; keep `vendor/pi` seam-only on `taekwondodev/pi` `dev` (ADR 0013).
- Dev is unreleased: change dev-owned formats in place and delete obsolete local state in the same change without asking, preserving schema validation, ownership checks, revision/generation fences, and release semantics.

## Text the model and user read

Write model-visible and user-facing strings for an agent that knows Git and Pi's tools but not dev. Lead with what happened, what did not run, and what to do next; put internal paths after only when needed. Keep tool, parameter, and enum names exact at first mention.

## Reference map

[Architecture & ADRs](docs/ARCHITECTURE.md) · [Glossary](GLOSSARY.md) · [Security](SECURITY.md) · [Read URL security](docs/web-read-security.md)
