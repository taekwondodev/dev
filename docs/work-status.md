# Work notices and status

Part of the [work guide](work.md).

## Quiet commands

When a running `process` produces no output on stdout, stderr, or tracked redirected output files for 2 minutes, dev raises a quiet notice with runtime, quiet time, redacted output tails, and process activity. Dev never kills quiet commands; the agent or user decides whether to wait, inspect, or stop them.

The first notice reaches the model only without triggering a cold request (on the next turn of a running lead, or waking a resting lead within 5 minutes of its last request when continuation is allowed). Otherwise it waits for the next run and sets [program status](#program-status) to `blocked`. Later silences for the same command are shown only to the user ([#322](https://github.com/taekwondodev/dev/issues/322)).

## Program status

For terminals supporting the [Program Status Protocol](https://www.superlogical.com/rex/docs/build/program-status), dev keeps reporting `working` instead of `done` while a resting lead still has unsettled background work or pending outcome delivery that will resume it. A quiet notice waiting on the user reports `blocked` with the quiet commands' task keys. Long-running servers or watchers keep reporting `working` until `/work stop` ends them ([ADR 0006](adr/0006-global-visual-layer.md)).

## Live view

When a UI is present, dev publishes replaceable `dev/work-view` snapshots on Pi's event bus (`src/work-view.ts` owns the schema; global extensions own rendering per [ADR 0006](adr/0006-global-visual-layer.md)). A batch holds active children plus children settled since the owner's last message, along with running/quiet local command counts. Live view state stays transient in controller memory, outside the store and model context.
