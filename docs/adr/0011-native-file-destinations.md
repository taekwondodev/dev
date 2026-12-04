# ADR 0011: Native file destinations

Builds on [ADR 0005](0005-scoped-runtime-coordination.md).

- **Ordinary external files allowed ([#67](https://github.com/taekwondodev/dev/issues/67)):** Temp-only exceptions would block ordinary config edits outside Git repos. One classifier (`classifyWriteDestination` in `src/workspace-paths.ts`) serves lead, authority, and children; unreadable ancestry is never treated as proof of external access.
- **Foreign delegation ([#134](https://github.com/taekwondodev/dev/issues/134)):** Allocates a managed worktree for a child so it receives the foreign repo's guidance and writer scope while the lead keeps its own binding. Lead handoff and multi-binding leads were rejected because they mix foreign instructions and ownership into lead context.
- **Other checkouts ([#172](https://github.com/taekwondodev/dev/issues/172)):** Same-repository other-worktree writes refuse and ask for an explicit retry (silent path rewriting would make the model reason about a file it did not edit). Other-repository edits allow in-place reservation to avoid spawning a child/worktree for a small edit.
- **Accepted limits:** External writes use session-local permits without persistent registry; abrupt child interruption cannot identify the exact file being written; pathname validation + `O_NOFOLLOW` still retains an external link/ancestor race (narrowing it further would require descriptor-based Pi integration).
- **Task artifact directory ([#175](https://github.com/taekwondodev/dev/issues/175)):** Lives in the authority (checkout-local would depend on `.gitignore`; data-home would split task ownership). Discovery belongs exclusively to the `workspace` tool, not system prompts or `work` schemas.
