<p align="center">
  <img src="docs/logo.png" alt="dev logo" width="200">
</p>

<h1 align="center">dev</h1>

<p align="center">A local agent runtime for <a href="https://github.com/earendil-works/pi">Pi</a> — concurrent Git workspaces, in-process delegation, background work, and shared host capabilities.</p>

## Why I made this

I wanted a terminal-first runtime built on Pi, which already owns inference, sessions, and the TUI, keeping only the parts Pi does not have:

- **`workspace`** coordinates concurrent sessions and delegated writers on one Git repository, allocating and releasing disposable worktrees.
- **`work`** runs background commands and in-process delegated Pi children with per-skill model dispatch and branch-aware outcome delivery.
- **`read_url`** retrieves and extracts web pages, escalating to a shared authenticated Chrome profile copy when needed.
- **Background compaction** prepares long-session summaries while work continues.
- **`dev`** launches Pi with selectable guidance/skills profiles and keeps private state out of project Git repos.

## Install and use

Read [SECURITY](SECURITY.md) before installing.

```bash
curl -fsSL https://raw.githubusercontent.com/taekwondodev/dev/main/scripts/install.sh | sh
```

From any Git project — or outside Git to pick a repository or open a non-Git session — run `dev` (see `dev --help` for all options, subcommands, and personal `profiles/manifest.json` / `profiles/crew-dispatch.json` shapes; never edit the defaults under `config/`). Non-Git sessions keep profiles, `read_url`, background compaction, and background `process` / `read-only` delegation, omit `workspace`, and refuse `write`/`edit` calls targeting files inside Git repositories.

## Documentation

- [SECURITY](SECURITY.md) and [Read URL security](docs/web-read-security.md): trust boundary and accepted limits
- [Architecture](docs/ARCHITECTURE.md) and [GLOSSARY](GLOSSARY.md): ownership map, decision records, and domain terms
- [Development](docs/DEVELOPMENT.md), [Private state](docs/private-state.md), and [Upgrade](docs/upgrade.md): contributor setup, recovery, and upgrades
- [AGENTS.md](AGENTS.md): contributor agent instructions

## Performance

Measured on my own sessions in my data home (abandoned branches included); tool success rate measures returned calls, not task correctness. Regenerate committed charts with `npm run profile -- --export docs/performance` (never commit private `<data-home>/usage/` reports or run `--conversations`/`--timeline` from an agent).

<p align="center">
  <img src="docs/performance/usage.svg" alt="Lead cache-read share, tool calls without and with error across all sessions, mean children per lead session, p50 model latency and mean tool result size">
</p>
