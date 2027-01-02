<p align="center">
  <img src="docs/logo.png" alt="dev logo" width="200">
</p>

<h1 align="center">dev</h1>

<p align="center">Agent runtime: concurrent Git workspaces, in-process delegation, background work, <a href="https://github.com/taekwondodev/lavagna">lavagna</a> visual panes, <a href="https://github.com/taekwondodev/teca">teca</a> sandboxed shells and shared host capabilities.</p>

## Why I made this

I wanted a terminal-first runtime built on Pi, which already owns inference, sessions, and the TUI, keeping only the parts Pi does not have:

- **`workspace`** coordinates concurrent sessions and delegated writers on one Git repository, allocating and releasing disposable worktrees.
- **`work`** runs background commands and in-process delegated Pi child sessions with per-skill model dispatch and branch-aware outcome delivery.
- **`read_url`** retrieves and extracts web pages, escalating to a clean headless Chrome when a plain fetch is not enough.
- **`lavagna`** opens a native review pane for diffs, specs, visuals, and benchmarks, returning structured feedback directly to the lead session.
- **`background compaction`** prepares long-session summaries while work continues.
- **`dev`** launches Pi with selectable guidance/skills profiles and keeps private state out of project Git repos.

## Install and use

Read [SECURITY](SECURITY.md) before installing.

```bash
curl -fsSL https://raw.githubusercontent.com/taekwondodev/dev/main/scripts/install.sh | sh
```

Requires Apple Silicon macOS and an authenticated `gh` CLI (`gh auth login`) so the installer can download [teca](https://github.com/taekwondodev/teca) and build the Golden Image on first run (`--yolo` runs shells directly on the host).

Run `dev` from any directory. See `dev --help` for all options; never edit the defaults under `config/`.

## Documentation

- [SECURITY](SECURITY.md) and [Read URL security](docs/web-read-security.md): trust boundary and accepted limits
- [Architecture](docs/ARCHITECTURE.md) and [GLOSSARY](GLOSSARY.md): ownership map, decision records, and domain terms
- [Development](docs/DEVELOPMENT.md), [Private state](docs/private-state.md), and [Upgrade](docs/upgrade.md): contributor setup, recovery, and upgrades
- [AGENTS.md](AGENTS.md): contributor agent instructions

## Performance

Measured on my own sessions in my data home (abandoned branches included); operation success measures completed calls without error, not task correctness. Regenerate the committed chart and baseline with `npm run profile -- --export docs/performance` (never commit private `<data-home>/usage/` reports or run `--conversations`/`--timeline` from an agent).

<p align="center">
  <img src="docs/performance/usage.svg" alt="Lead cache-read share, operation success rate across all sessions, mean children per lead session, p50 model latency and mean operations per codemode script">
</p>
