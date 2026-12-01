# ADR 0002: Session-owned background work with in-process Pi children

Run delegated attempts as in-process `AgentSession` instances inside the lead process on the installed Pi SDK, with one controller owning the lead conversation's work. Running in-process reuses the lead's loaded Pi bundle, model runtime, profile, codemode output-limit hooks and provider-registering global extensions instead of paying per-process Node, V8, Pi-bundle and `jiti` memory for each delegated child or maintaining an idle standby child process. Preserve native resources and project instructions, but start from a focused assignment rather than the lead's transcript.

Accepted in [#12](https://github.com/taekwondodev/dev/issues/12), refined for conversation lifetime and delivery in [#24](https://github.com/taekwondodev/dev/issues/24), extended to bounded nesting in [#19](https://github.com/taekwondodev/dev/issues/19), and unified to in-process read-only and write children without per-child processes or a standby pool in [PR #412](https://github.com/taekwondodev/dev/pull/412). Read this record before changing controller ownership, nesting, outcome delivery, the Pi build dev loads or how dev reaches Pi's module state. [Work](../work.md) owns operator behavior.

## One controller, bounded nesting

A lead-authorized coordinator starts leaves through an in-memory link scoped directly to its attempt by the lead controller. Identity is bound by closure in the controller, never to a message-supplied identity. Aborting a coordinator's `work` tool call interrupts only its local wait for the reply, while the controller-scoped fiber completes or refuses admission. The controller remains the only authority for admission, launch, records, observation, cancellation, quota and usage. A controller per coordinator would split those responsibilities; unrestricted recursion would leave session attempts unbounded.

Leaves report to their coordinator. Completion is enforced by the in-process coordination loop rather than the coordinator model's claim: a coordinator finishes only after pending requests settle, live leaves finish and their outcomes are acknowledged. Child messages pass directly in memory as typed values without IPC wire decoding. Access never expands during delegation.

Children load no ordinary global extensions, `.pi/` project extensions, themes or prompt templates; only user-scoped provider-registering extensions already loaded in the lead are forwarded, with non-provider surface removed ([trusted base](../../SECURITY.md#trusted-base)). Forwarded handlers execute under a child-scoped runtime proxy bound to the child's runtime so child lifecycle events cannot mutate lead tools or session state, unregister lead providers or fail after a lead `/reload`. Subprocesses spawned by a child are tracked per attempt for cancellation and quiescence ([ADR 0005](0005-scoped-runtime-coordination.md#process-observation)), and raw `git_inspect` output streams to the attempt's log files rather than the lead's stdio. Read-only tools and workspace admission constrain cooperating participants; [SECURITY](../../SECURITY.md#outside-the-protection) records what remains outside that protection.

## Conversation-owned delivery

Keep one producer per child transcript. Pi owns conversation history and delivery receipts; an inbox schedules delivery but is not another receipt database. Read acknowledgments from the active raw branch, so compaction cannot erase them and abandoned branches cannot acknowledge current delivery. The coordinator's incremental receipt index rebuilds when the branch no longer extends its last observed entry.

Reserve an entire delivery batch before yielding and fence acknowledgments by that reservation. A stale inspection must not overwrite a newer send. Pi can defer a triggered send until a lead run ends; that wait must not prevent the run's boundary from publishing other outcomes. Dispatch after settlement handlers, outside Pi's deferred-send window.

Confirmed tree navigation invalidates attempts without closing the controller; cancelled navigation preserves work. Child conversations remain outside lead-session discovery and transient-result retention.

## Native skill invocation

Load a delegated skill through Pi's `/skill:name` expansion instead of injecting its body ([#19](https://github.com/taekwondodev/dev/issues/19)). The child's [catalog filter](../work.md#execution-and-access) only shortens requests; it loads no skill. Because ordinary global extensions and prompt templates are not loaded in children, their commands and templates cannot expand or collide with skills; dev still validates the skill before any model request, then enables expansion only for that verified invocation.

## Pi build

The lead loads the library build that Pi bundles for its own command, not the package entry, and shares that loaded module with in-process children. The bundled build imports in less time and holds private copies of Pi's modules: a module imported from the release by path is then a second instance whose state Pi never updates. A path import must therefore not depend on module state or class identity that the running Pi owns. Helpers that work from their arguments and the file system qualify, and so does a component that initializes its own state, such as the repository picker.

Module state comes through Pi's extension loader, which gives an extension the module instances Pi itself runs. The lead's terminal and its quit animation come from the terminal module that one dev extension file receives this way. The launcher constructs from it the terminal it passes to interactive mode, because a terminal records the negotiated keyboard protocol in module state that a second instance would keep from Pi, and the animation reads image support and cell size from it. That file answers a request on Pi's event bus, which a dev extension sends as it loads, after the loader has loaded that file and before interactive mode exists, and whose last answer the launcher keeps: the bus delivers nothing once the session is disposed, and the [sweep runs after that](0012-workspace-release.md#sweep-and-quit). A process-wide slot was rejected because nothing owned it and two runtimes in one process would share it. That file must stay TypeScript: the loader imports a JavaScript file of this package natively, and Node then resolves Pi's packages to the copies on disk. The package declarations type the bundled build, so both must export the same names.

## Workspace boundary

The [workspace integration decision](https://github.com/taekwondodev/dev/issues/30#issuecomment-5797305294) keeps WorkOwner as process/attempt authority and WorkspaceLifecycle as reservation/binding authority. Both local commands and in-process delegated agents publish execution facts to WorkspaceLifecycle before running and report quiescence only after observed teardown.

Attempt completion does not establish workspace quiescence. [ADR 0005](0005-scoped-runtime-coordination.md#process-observation) owns the process-observation criterion; [ADR 0012](0012-workspace-release.md) separates automatic disposal from explicit task release. [ADR 0004](0004-authoritative-lifecycle-incremental-store.md) owns lifecycle persistence.
