# Usage profile

Offline profiler for recorded token consumption, tool errors, repeated work, and saved conversation timelines. It reads saved Pi transcripts only; it never calls a model, runs commands, or modifies transcripts.

## Run a report

```bash
npm run profile
npm run profile -- --data-home PATH
npm run profile -- --period 2026-09-01..2026-10-01
npm run profile -- --period ..2026-09-01 --period 2026-09-01..
```

Reads retained lead and child sessions from the [private data home](launcher-state.md#state) (copied fork history is deduplicated; [automatic cleanup](launcher-state.md#automatic-history-cleanup) reduces historical coverage). Periods use UTC `[start, end)` bounds; multiple `--period` flags compare later periods against the first. Prints to the terminal and writes `<data-home>/usage/<selection>.json` with mode `0600`.

## Find and follow a conversation

```bash
npm run profile -- --conversations
npm run profile -- --timeline REF
```

Reads retained conversations from dev's data home (not `~/.pi/agent/sessions/`), writes nothing, and accepts only `--data-home`. `--conversations` lists sessions newest first; `--timeline REF` prints one conversation's messages, tool calls/sizes, codemode call counts, delegations, answers, and compactions in file order (`REF` is a list reference or unique filename substring).

**Warning:** output includes user/answer text (truncated to 200 chars) and command lines, with only common key/token/password patterns redacted. Running either mode from an agent sends that text to the model provider.

## Read the results

- **Consumption and attribution:** Token totals are cumulative consumption, not current context size; reasoning is included in output tokens. Cache-read share is `cacheRead / (input + cacheRead + cacheWrite)`. Attribution reflects recorded session history; missing values stay `unknown`, and undecodable lines are counted separately.
- **Tool outcomes:** `returned` means no recorded error, not task correctness. Chart success rate is `returned / matched` across leads and children; other chart tiles are lead-only.
- **Reads and Git requests:** Direct `read` compares returned line ranges on the same branch; codemode `read` compares requested ranges as spelled. Git repetition covers `git_inspect` and recognizable shell `git` commands. Both are diagnostics, not billed-token proof or a complete shell audit.
- **Period comparisons:** Calls belong to the call's UTC period; read diagnostics and unmatched results belong to the result's period.

### Operations inside codemode

Private reports count internal codemode operations (`ok`, `error`, `unfinished`) separately from the outer script call, plus how many codemode results hit the [output limit](work.md#codemode-output-limit) or set a custom `max_output_tokens`. Pi does not record internal results, so internal Git output cannot be compared.

### Timing and compaction

Model latency is request-to-response time; tool and waiting times are wall-clock gaps (percentiles use nearest rank). [Background compaction](compaction.md) records private prep/readiness/application spans; compaction tokens are already inside totals, and overlap does not prove saved wall time or summary quality.

## Export for publication

```bash
npm run profile -- --export docs/performance
```

Accepts one period and writes `usage-baseline.json`, `usage.svg`, and `tools.svg` containing numeric aggregates and allowlisted categories only. Session IDs, paths, models, skills, compaction diagnostics, and drilldowns stay private; never publish the private JSON report.
