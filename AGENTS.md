# Working on dev

## Objectives and anti-drift

- **Primary measure & critical path:** Minimize human time to an accepted result: cold startup, prompt-cache/compaction, tool-turn friction, Git/worktree ops, and `teca` parity.
- **Complexity budget:** Spend complexity only on the critical path or `docs/performance/usage-baseline.json` evidence; delete unused cold-path state. Reject speculative code, silent fallbacks, permanent daemons, and divergent Pi forks.
- **Scope:** Single macOS user, Split-Brain `teca` VM sandbox (shells in `teca`; `!`/files/`git_inspect`/`lavagna` on host; `--yolo`; [Security](SECURITY.md)), 4 tools (`workspace`, `work`, `read_url`, `lavagna`) + overrides (`read`, `edit`, `write`, `bash`).

## Boundaries

- Leave credentials, `~/.pi/agent/` state, other agent environments, and untracked `profiles/` untouched; keep `vendor/dev-foundation` minimal on `taekwondodev/dev-foundation` `dev` (ADR 0013).
- Mutate dev-owned formats in place and delete obsolete state: no backward-compatibility shims, legacy fallbacks, or migration layers; preserve schema validation, ownership, fences, and release semantics.

## Text the model and user read

Write model-visible and user-facing strings for an agent that knows Git and Pi tools but not dev. Lead with what happened, what did not run, and what to do next; put internal paths after only when needed. Keep tool, parameter, and enum names exact at first mention.

## Reference map

[Architecture & ADRs](docs/ARCHITECTURE.md) · [Glossary](GLOSSARY.md) · [Security](SECURITY.md) · [Read URL security](docs/web-read-security.md)
