# Working on dev

Use `dev-cycle` from the shared workflow library for development work.

## Boundaries

- Leave credentials, other agent environments, the owner's untracked `profiles/`, and the Pi installation unchanged unless explicitly authorized.
- Dev is unreleased: change dev-owned formats in place and delete obsolete local dev state in the same change without asking ([private state](docs/private-state.md)), while preserving current-schema validation, ownership checks, live revision/generation fences, and release semantics.

## Text the model and user read

Write every model-visible and user-facing string for an agent that knows Git and Pi's tools but not dev. Lead with what happened, what did not run, and what to do next; put internal paths or records after only when needed for the next action. Keep tool, parameter, and enum names exact and self-explanatory at first mention.

## Reference map

[Architecture & ADRs](docs/ARCHITECTURE.md) · [Glossary](GLOSSARY.md) · [Security](SECURITY.md) · [Read URL security](docs/web-read-security.md) · [Orb](docs/orb.md) · [Development](docs/DEVELOPMENT.md) · [Upgrade](docs/upgrade.md) · [Delivery](docs/agents/delivery.md) · [Domain](docs/agents/domain.md) · [Issues](docs/agents/issue-tracker.md) · [Labels](docs/agents/triage-labels.md)
