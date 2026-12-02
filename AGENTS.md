# Working on dev

Use `dev-cycle` from the shared workflow library for development work.

## Boundaries

Credentials, other agent environments, the owner's untracked `profiles/` and the Pi installation stay unchanged unless the user explicitly authorizes the change. Tests use disposable profile fixtures, never the real `profiles/`.

Treat dev as unreleased: dev-owned state has exactly one schema, the final one. Change formats in place and delete old-shape dev data in the same change, following [discard obsolete state](docs/private-state.md#discard-obsolete-state); this deletion needs no confirmation. Write no schema versions, compatibility checks, migrations or legacy fields, and remove any you find. Preserve current-schema validation, integrity and ownership checks, live revision and generation fences, and release-decision semantics: they protect current data, not old formats.

## Verification

- `npm run lint`: ShellCheck, native Clang static analysis, TypeScript, strict Effect diagnostics, and Oxlint.
- `npm run format:check`: check formatting (`npm run format` writes).
- `npm run check`: run all local check suites (or `node tests/run-checks.ts <suite>...` for targeted suites; see [Development](docs/DEVELOPMENT.md#verification)).

Layer 0 review checks live in `docs/agents/review-rules.json`.

## Read for the change

- **Domain:** read [GLOSSARY](GLOSSARY.md) before changing related behavior. See [domain conventions](docs/agents/domain.md).
- **Ownership:** before changing component, storage, admission or release boundaries, read [Architecture](docs/ARCHITECTURE.md) and the relevant record in its [decision index](docs/ARCHITECTURE.md#decision-records). When adding a tool or ADR, link it in `docs/ARCHITECTURE.md` (and add a reading trigger here when future edits need it).
- **Security:** before changing extensions, resource loading or project effects through tools, event handlers or children, read [SECURITY](SECURITY.md). Before changing the URL reader's network policy, Chrome launch, profile copy or the shared browser owner and its IPC, also read [Read URL security](docs/web-read-security.md).
- **Behavior:** read the owning guide when changing user-facing commands, behavior, limits or recovery, and update it only when those change: [launcher](docs/launcher.md), [work](docs/work.md), [workspace](docs/workspace.md), [read URL](docs/web-read.md), [compaction](docs/compaction.md) or [usage profile](docs/usage-profile.md).
- **Animation:** before adding or changing an animation of the sweep or quit strip, read [ADR 0008](docs/adr/0008-terminal-held-animation-loops.md).
- **Maintenance:** use [Development](docs/DEVELOPMENT.md) for setup, Pi declarations and suite details, and [private state](docs/private-state.md) for relocating or discarding dev's data. Before dependency or Pi upgrades, read [Upgrade](docs/upgrade.md).
- **Tracker:** before issue operations, read [issue conventions](docs/agents/issue-tracker.md) and [label mappings](docs/agents/triage-labels.md).
- **Delivery:** before implementation or delivery, read [delivery policy](docs/agents/delivery.md).

## Text the model reads

Agents read dev's text while working on other repositories, without dev's GLOSSARY, docs or source. Write every model-visible string for an agent that knows Git and Pi's tools but not dev. These strings include tool and parameter descriptions, output schemas, messages sent into a conversation, tool results, refusals, errors a tool returns and the prompts given to delegated agents.

- Say what happened, what did not run and what the agent can do next. Put internal detail, such as a record or path, after that and only when it helps the next action.
- Use the outward vocabulary in [`scripts/model-text-terms.ts`](scripts/model-text-terms.ts) instead of the GLOSSARY terms; the `dev/no-internal-terms` lint error prints the wording for the term it finds.
- Never name a skill, workflow or ADR the agent may not have, such as `dev-cycle`.
- Keep tool names, parameter names and enum values exact; explain them where the agent first reads them. Choose a structured value that an outside agent understands without a definition.
- Replace jargon with plain wording of about the same length; add words only for a fact the next action depends on.

Text dev prints in the terminal for the user uses the same outward vocabulary, so the user and the agent name things alike.

## Learning more about Effect

Before writing Effect code, read `node_modules/effect/AGENTS.md` completely and follow its applicable links. Use `node_modules/effect/src` for APIs the guide does not cover; the installed package is authoritative for this pinned release. Read the [Effect boundary](docs/adr/0009-effect-boundary.md) before adding Promise code outside Pi's calling points.
