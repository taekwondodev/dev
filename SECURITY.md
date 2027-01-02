# Security Policy

## Trust model

`dev` is a single-maintainer macOS runtime for Pi. Agent shell commands run in a [teca](https://github.com/taekwondodev/teca) VM by default, while file tools, `read_url`, and interactive `!` commands run on the host (`--yolo` disables the VM). By default, concurrent repositories of the same profile share `teca`'s per-profile VM pool (`shared-<profile>`) and therefore the same guest OS and memory space, while host credentials, `.git/config`, hooks, and per-slot `TECA_GIT_TOKEN` grants stay isolated on the host (`GovernancePolicy.disableSharedVM: true` in `teca` forces per-repo isolated VMs).

`dev` trusts and runs under your local user account:

- Pi and its installed extensions, packages, skills, prompts, themes, and MCP servers.
- Project `.pi/` extensions and MCP servers in folders you trust in Pi.
- Your profiles, skills, and repository instructions (`AGENTS.md` and project skills).
- `dev`, its native addon, `teca`, and Google Chrome (used by `read_url` with an ephemeral profile; see [Read URL security](docs/web-read-security.md)).

## Reporting a vulnerability

This repository has one maintainer and no private disclosure process. Open an issue in `taekwondodev/dev`.
