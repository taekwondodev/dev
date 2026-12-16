# Issue tracker

Issues, specs, and implementation tickets live in `taekwondodev/dev` on GitHub.

- Update an existing quick capture in place (preserving its number and comments) when expanding it into a full spec. Apply labels from [triage-labels.md](triage-labels.md).
- Tickets name the affected ownership area in [ARCHITECTURE.md](../ARCHITECTURE.md#ownership) and the desired outcome, without prescribing an implementation so agents form an independent diagnosis.
- When a bug report provides complete verified reproduction steps and observed outputs, trust them as the baseline instead of repeating manual reproduction.

## Relationships

| Relationship              | GitHub representation              | Fallback when unavailable                                |
| ------------------------- | ---------------------------------- | -------------------------------------------------------- |
| Map to tickets            | Native sub-issues of one map issue | Task list in the map and `Part of #<map>` in each child  |
| Ticket blocked by another | Native issue dependencies          | `Blocked by: #<n>, #<n>` at the top of the blocked issue |
| Claimed work              | Assignee is the driving developer  | None                                                     |

Native dependency APIs take the blocker's numeric database `id`, not its issue number or `node_id`. `issue_dependencies_summary.blocked_by` counts open blockers; in fallback mode inspect referenced issue states directly.

Wayfinding maps use `wayfinder:map`; children use `wayfinder:research`, `wayfinder:decision`, or `wayfinder:prerequisite`. Frontier follows map order among unassigned children with no open blockers.
