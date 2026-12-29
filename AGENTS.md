# Working on dev

## Objectives and anti-drift

- **Primary measure & critical path:** Optimize human time to an accepted result and speed on cold startup, prompt-cache/compaction continuity, tool-turn friction, and concurrent Git/worktree ops.
- **Complexity budget:** Spend complexity only on the critical path or observed evidence (`docs/performance/usage-baseline.json`); delete unused cold-path state. Reject speculative code, silent fallbacks, resident daemons, and divergent Pi forks.
- **Scope:** Single macOS user, cooperative trust without OS sandbox ([Security](SECURITY.md)), 3 dev tools (`workspace`, `work`, `read_url`) plus surgical built-in overrides (`read`, `edit`, `write`, `bash`).

## Boundaries

- Leave credentials, `~/.pi/agent/` state, other agent environments, and untracked `profiles/` unchanged unless authorized; keep `vendor/pi` seam-only on `taekwondodev/pi` `dev` (ADR 0013).
- Mutate dev-owned formats in place and delete obsolete local state without migration layers, preserving schema validation, ownership checks, revision/generation fences, and release semantics.

## Text the model and user read

Write model-visible and user-facing strings for an agent that knows Git and Pi's tools but not dev. Lead with what happened, what did not run, and what to do next; put internal paths after only when needed. Keep tool, parameter, and enum names exact at first mention.

## Reference map

[Architecture & ADRs](docs/ARCHITECTURE.md) · [Glossary](GLOSSARY.md) · [Security](SECURITY.md) · [Read URL security](docs/web-read-security.md)
