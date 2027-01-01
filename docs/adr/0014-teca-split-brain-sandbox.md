# ADR 0014: Default Split-Brain macOS VM sandboxing via embedded `teca`

Dev routes agent shell execution (lead `bash`, delegated `write` child `bash`, and `work` `kind: 'process'` background commands) into a local air-gapped macOS VM managed by `teca` over persistent UDS `teca-rpc/1+bin` by default (`--no-sandbox` / `DEV_NO_SANDBOX=1` escape hatch), while keeping human `!` (`user_bash`), `read`/`edit`/`write`, and read-only `git_inspect` native on the host. This replaces the historical no-sandbox non-goal on branch `feat/teca-sandbox` with hypervisor-enforced isolation (`14/14` AC-2) at zero critical-path regression (`+0.0 ms` `attach+read` and `write admission`, `+1.1 ms` `dev --cwd . --help`, `15.1 ms` warm reopen, `100/100` concurrent `dev` worktrees in `542.7 ms` with `-8.0 MB` swap).

## Constraints and rejected alternatives

- **Pure TS `node:net` UDS client over C N-API or CLI spawn:** Empirically measured `node:net` multiplexed UDS RTT (`16.4 us` p50) within `4.9 us` of a blocking C N-API lower bound (`11.5 us`), eliminating native-addon complexity and `~24 ms` per-call CLI spawns while keeping `teca-client.ts` dynamically imported off cold startup (`tests/launcher-cache-check.ts`).
- **Strict Split-Brain (2A) over heuristic host bypass or in-VM file tools:** Never parse shell strings with regexes to let agent commands escape to the host; `.git` stays read-only and egress stays offline inside the VM, while human `!` stays on the host for instant `!git commit`/`!gh`. Keeping `read`/`edit`/`write` on the host preserves `0.02 ms` file I/O (4.5x faster than Gondolin `vm.fs`), `flock(2)` admission, and live IDE visibility without exposing `.git`.
- **Non-blocking Lifecycle C (`--idle-timeout 300`) over eager boot or `teca stop` on exit:** Starting `teca up --json --idle-timeout 300` asynchronously on launch adds `0 ms` to TUI startup; disconnecting and detaching sibling worktrees on exit enables `~15 ms` warm reopens and safe multi-`dev` concurrency while auto-stopping idle VMs with zero permanent resident daemon.
- **Ablation-verified `H2 + H1b` guidance over silent errors or naive hints:** A 7-cell `Gemini Helium (Low)` ablation caught naive `"Run ... via !<cmd>"` wording causing the model to run `!git` inside `bash`; pairing a static ~280-byte cached system-prompt note (`H2`) with explicit non-retry failure hints (`H1b`) achieved `0` wasted turns without hurting prompt-cache hits.

## Parallel iOS Simulator Multiplexing (`teca-sim`)

Running `N=4` iOS Simulators on a 16 GB Mac hits a swap cliff (`17,802 MB` `phys_footprint`, `+2,925 MB` swap), so `dev` multiplexes concurrent harnesses onto **one pre-booted Simulator** inside a shared `teca` VM (`ios-sim`, `8 GB` cap) via `teca-sim` (RW-lock hybrid lease pool on guest UDS `~/Library/Caches/teca/sim.sock`, unified with host `teca sim pool`).

- **Guidance decision (`C2` + `H1b`):** A 6-cell `Gemini Helium (Low)` prompt ablation (`C0..C5`, scenarios `S1..S6`) selected **`C2`** (`180 B` `$TECA_SIM_UDID` 1-liner: `4/4` iOS, `0/2` non-iOS FP, dynamic UDID) paired with `SIMULATOR_BUSY_HINT` (`H1b`). `C0` (`0 B`, `H1b` only) failed `S2/S3/S4` (`1/4`); `C1` (`175 B`) and `C3` (`204 B`) hardcoded `iPhone 16`; `C4` (`506 B`) bloated `2.8x` and double-wrapped `teca-sim`; `C5` (`106 B`) missed `teca-sim build` (`3/4`).
- **Live end-to-end results (`52` total leases, `1` `ios-sim` VM, `8 GB` cap):**
  - `--shared` real `arm64` `xctest`: **`N=8` `8/8` in `2.03 s` (`7.21x`)**; **`N=16` `16/16` (`16` PIDs) in `3.15 s` (`9.29x` speedup)**.
  - `--exclusive` install + launch + reentrant `teca-sim screenshot` + `uninstall` scrub (`789 ms` p50): **`N=8` `8/8` in `22.98 s`**; **`N=16` `16/16` (`0` collisions) in `23.22 s`** (`~1.45 s`/agent).
  - Crash safety & footprint: host `SIGKILL` recovery in **`104.6 ms`** (`0` leaked leases), **`-16.0 MB` host swap delta (`0.0 MB` added)**, `0` leaked VMs/Simulators.
  - Rejected alternatives: `simctl boot --disabledJob` (increased RAM `+533` to `+687 MB`) and bundle-ID rewriting (`1.02x` speedup due to SpringBoard serialization).
