# Work

## Purpose

`work` runs commands and delegated agents in the background while the lead conversation stays available. Dev owns execution, observation, and outcome delivery; the caller decides what to delegate and [verifies the result](#delivery-and-verification).

[Work notices and status](work-status.md) covers quiet-command notices, terminal program status, and the live view.

## Use

Ask the agent to run a command (`action: "process"`) or delegate an assignment (`action: "delegate"`). There is no `/work start`.

- `delegate` takes a local `taskId` label, a focused prompt (paths, facts, acceptance criteria), and `access` (`read-only` or `write`). `workflowTaskId` is separate and used with `workspace` `resume`.
- `skill` loads that skill first and selects its [configured model and effort](../config/README.md#resolution) (a leading `/skill:name` in the prompt has the same effect when `skill` is unset). Leave `model` and `effort` unset unless explicitly requested.
- Set `coordinate: true` only to delegate a multi-step phase; a coordinator can launch leaves that cannot delegate further, and only its final report returns to the lead.

```text
/work                         list runs, including which run started each delegated run
/work dispatch                show configured models and effort
/work inspect <run>           show run details, tracked-file changes and available streams
/work inspect <run> stdout 0  read stdout by byte offset; continue with nextOffset until null
/work inspect <run> stderr 0  read stderr; use result for a delegated agent's answer
/work stop <run>              stop a run and any agents it started
/work stop                    stop all runs from this conversation, even while idle
```

Use `describeTool('work')` for the current schema. Writing agents report their worktree path as `blocked` if still in use, otherwise `review-required`; neither authorizes deletion (see [Workspace](workspace.md)).

## Behavior

### Execution and access

- Local `process` runs Bash with the user's permissions under the lead checkout's writer admission. Omit `cwd` or choose a directory inside this checkout; to run elsewhere, `cd` inside the command.
- Every child runs in-process inside the lead with the working project's instructions, Pi's base prompt, and profile guidance, not the lead's transcript. Children load no ordinary global extensions, `.pi/` project extensions, themes, or prompt templates; only lead-loaded provider-registering global extensions are forwarded ([security](../SECURITY.md#what-to-watch-for)).
- A child's skill catalog lists only `skill` and skills named in the prompt; name extra skills explicitly if needed. Pi expands a verified leading skill invocation once.
- Read-only children have inspection tools, `read_url`, `codemode`, and `work` (for coordinators), with no shell, edit, or `gh`. Put issue/PR text in the prompt or a file. Writing children follow [native writes](workspace-admission.md#native-writes).
- Every child runs independent [background compaction](compaction.md). Pass secrets via environment variables, never inline ([security](../SECURITY.md#what-to-watch-for)).

### Codemode output limit

Dev raises codemode's default `max_output_tokens` from Pi's 10,000 to 25,000 unless the script specifies its own `// @options:` limit. When output is still cut and Pi saves the full text to a file, dev appends the `offset`/`limit` range for `read`.

### Delegation scope

- A delegated writer receives a fresh managed worktree from the source checkout's current commit, without uncommitted files ([admission](workspace-admission.md#admission-and-isolation)). Its reservation outlives the attempt.
- `delegate` may pass `cwd` inside another Git checkout; the child uses that repo's instructions, skills, and delivery policy ([workspace selection](workspace-admission.md#delegation-into-another-checkout)).
- Nesting stops at lead -> coordinator -> leaf. Leaves cannot select `cwd` or delegate; a coordinator in another checkout starts only read-only leaves. A read-only leaf reads its coordinator's workspace (including uncommitted files); a writing leaf gets a separate worktree from the lead's commit.
- Aborting a coordinator's `work` call cancels its local wait, not an already-submitted controller request. Stop the coordinator to cancel its owned leaves.

### Delivery and verification

While work runs, do independent work or end the turn so outcome delivery resumes it. Do not poll or sleep to wait for completion: dev refuses sleep-only waits while work is pending and leading long sleeps on the lead ([ADR 0007](adr/0007-observed-usage-wait-guard.md)).

Outcomes deliver answers that fit and command output tails when the current run settles (or at idle when late), continuing an eligible lead run automatically while preserving workflow checkpoints. Compaction does not erase delivery acknowledgments. A completed process or child report is not artifact verification: inspect real artifacts and retained workspaces before delivery.

### Cancellation and session changes

Esc during a lead run, `/work stop`, confirmed tree navigation, `/new`, `/resume`, `/fork`, and `/quit` stop owned work; cancelled previews preserve it. `/reload` closes work while keeping lead shells observed. Stopping a coordinator stops its leaves and drops late outcomes. Cancellation never rolls back already-performed edits.

### Failures and visibility

- Normal process exit is `completed` even with a nonzero `exitCode`; check `exitCode` rather than treating completion as success. `failed` means launch, signal, or provider failure; `cancelled` means requested stop; `unknown` means unobserved termination.
- Subscription exhaustion from any attempt blocks new agents, automatic continuation, and lead retries until a subsequent lead run finishes or the lead model is switched/cycled. A final lead provider/transport failure suspends automatic continuation until the next user message.

### Model-visible results

The model and `/work` read compact JSON; extensions use `details` or codemode's structured return ([`src/work-model-text.ts`](../src/work-model-text.ts) owns fields and limits). Plain `inspect` returns metadata and available streams; pass `stream: "result"` and `offset: 0` to read an omitted answer. A delayed lock close appears as `lockWarning` ([retries](workspace-admission.md#process-uses-and-gates)).

## State

| Path                                   | Content                                                         |
| -------------------------------------- | --------------------------------------------------------------- |
| `<data-home>/work/attempts.sqlite`     | Persisted attempt facts and ownership                           |
| `<data-home>/work/attempts/<attempt>/` | Full attempt logs                                               |
| `<data-home>/child-sessions/`          | Child conversations (excluded from lead `--continue` selection) |

Retention keeps 7 days and the newest 64 completed results (active and unresolved attempts stay; child transcripts follow [history cleanup](launcher-state.md#automatic-history-cleanup)). To back up the store, stop sessions and copy `attempts.sqlite` with its `-wal` and `-shm` files. Corrupt storage is refused with reset instructions rather than rebuilt; format changes follow [discard obsolete state](private-state.md#discard-obsolete-state). After a crash, reopening neither restarts work nor kills old PIDs, and an unresolved [workspace use](workspace-admission.md#process-uses-and-gates) can still block the checkout.
