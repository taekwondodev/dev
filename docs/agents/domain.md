# Domain Docs

How dev-cycle skills consume this repo's domain documentation.

## Layout

This repo uses a single-context layout: [GLOSSARY.md](../../GLOSSARY.md) at the repo root and ADRs in `docs/adr/`.

## Consumer rules

- Read [GLOSSARY.md](../../GLOSSARY.md) when touching domain concepts, and use the [decision index](../ARCHITECTURE.md#decision-records) to find relevant ADRs or accepted issue decisions before changing a boundary.
- Use glossary terms consistently across issues, specs, tickets, tests, and internal code. Keep them out of model-visible and user-facing strings per `AGENTS.md` and `scripts/model-text-terms.ts`.
- Note missing terms for `domain-modeling` after checking whether an existing term already fits.
- Surface contradictions against an existing ADR explicitly, naming the record and proposed change, rather than overriding silently.
