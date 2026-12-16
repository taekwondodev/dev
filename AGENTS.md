# Working on dev

Use `dev-cycle` from the shared workflow library for development work.

## Objectives and anti-drift

- **Primary measure & critical path:** Optimize human time to an accepted result and actively maximize performance on the critical path (cold startup, concurrent Git checkouts/worktrees, lead turn latency, and prompt-cache hit rate).
- **Asymmetric complexity budget:** Justify high internal complexity only on the critical path or with observed real-session usage or failures (`docs/performance/usage-baseline.json`). Do not add speculative commands, background daemons, fallbacks, same-account local-attacker checks, nested delegation, or Pi forks.
- **Scope:** Single macOS user, cooperative trust without an OS sandbox ([Security](SECURITY.md)), 3-tool model surface (`workspace`, `work`, `read_url`), and cohesive `src/` TypeScript modules under 1,000 lines with zero source comments (`scripts/code-policy.ts`).

## Boundaries

- Leave credentials, other agent environments, the owner's untracked `profiles/`, and the Pi installation unchanged unless explicitly authorized.
- Dev is unreleased: change dev-owned formats in place and delete obsolete local dev state in the same change without asking ([private state](docs/private-state.md)), while preserving current-schema validation, ownership checks, live revision/generation fences, and release semantics.

## Text the model and user read

Write every model-visible and user-facing string for an agent that knows Git and Pi's tools but not dev. Lead with what happened, what did not run, and what to do next; put internal paths or records after only when needed for the next action. Keep tool, parameter, and enum names exact and self-explanatory at first mention.

## Reference map

[Architecture & ADRs](docs/ARCHITECTURE.md) · [Glossary](GLOSSARY.md) · [Security](SECURITY.md) · [Read URL security](docs/web-read-security.md) · [Development](docs/DEVELOPMENT.md) · [Upgrade](docs/upgrade.md) · [Delivery](docs/agents/delivery.md) · [Domain](docs/agents/domain.md) · [Issues](docs/agents/issue-tracker.md) · [Labels](docs/agents/triage-labels.md)
