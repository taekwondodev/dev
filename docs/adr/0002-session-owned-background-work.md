# ADR 0002: Session-owned background work with in-process Pi children

Run delegated children as in-process `AgentSession` instances inside the lead process under one lead controller ([#12](https://github.com/taekwondodev/dev/issues/12), [#24](https://github.com/taekwondodev/dev/issues/24), [#19](https://github.com/taekwondodev/dev/issues/19), [PR #412](https://github.com/taekwondodev/dev/pull/412)).

## Rationale and rejected alternatives

- **In-process children:** Reuses the lead's loaded Pi bundle, model runtime, profile, and provider extensions instead of paying per-process Node/V8/Pi/`jiti` memory or maintaining a standby child pool. Children start from a focused assignment rather than the lead transcript.
- **Single lead controller & flat delegation:** All delegated children run one level deep directly under the lead controller (`lead -> child`) without `work` tool access. Nested `coordinator -> leaf` delegation was removed in [#464](https://github.com/taekwondodev/dev/issues/464) after showing zero usage across 112 baseline sessions while adding state branching across the controller and workspace admission.
- **Pi owns receipts:** Reading delivery receipts from Pi's active raw branch prevents compaction from erasing them and prevents abandoned branches from acknowledging current delivery. The inbox only schedules delivery. Dispatch happens after settlement handlers, outside Pi's deferred-send window.
- **Native `/skill:name` expansion:** Chosen over injecting skill bodies ([#19](https://github.com/taekwondodev/dev/issues/19)) so Pi owns skill expansion while dev pre-validates the skill name.
- **Bundled Pi build & event-bus terminal handoff:** Loading Pi's bundled build cuts startup time, but holds private module instances. Path imports into Pi must never depend on Pi's mutable module state or class identity; shared terminal state comes through `src/core/terminal-module-extension.ts` on Pi's event bus (a process-wide slot was rejected because nothing owned it and two runtimes in one process would collide).
- **Ownership split:** `WorkOwner` owns attempt/process observation; `WorkspaceLifecycle` owns reservation/binding state ([#30](https://github.com/taekwondodev/dev/issues/30#issuecomment-5797305294)). Attempt completion does not prove workspace quiescence ([ADR 0005](0005-scoped-runtime-coordination.md)).
