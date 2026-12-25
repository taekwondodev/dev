# Security

Dev is a local agent runtime for Pi maintained by one person. It runs with your account's permissions and has no sandbox. Read this before installing it.

## What dev trusts

Dev runs these as your own code, without review or isolation:

- Pi and everything installed into it: extensions, packages, skills, prompts, themes, and MCP servers configured in `~/.pi/agent/mcp.json`.
- `.pi/` extensions and `.pi/mcp.json` of any folder you trust in Pi. Trusted extensions run before dev's workspace checks, and stdio MCP servers run as external programs outside workspace write checks, so trust only folders whose code you would run yourself.
- Your profiles, `~/.agents/skills`, and the `AGENTS.md` and skills of every repository dev works in. They steer the agent, and a malicious one can make it do anything your tools allow.
- Dev's own code, its native addon, and Google Chrome, which `read_url` drives with a clean ephemeral profile by default and with a copy of your signed-in profile only on approved `render: "authenticated"` reads in the main conversation ([Read URL security](docs/web-read-security.md)).

## What to watch for

- **No sandbox.** Read-only children and workspace checks limit dev's own agents, not shell commands, trusted extensions or external programs.
- **Provider extensions run in every child**, read-only ones included, and share the lead's process and environment. One that runs its own agent brings that agent's tools and configuration, including project configuration that Pi's folder trust does not control.
- **`!` commands.** A global extension with a `user_bash` handler can bypass dev's shell. Check for one before installing.
- **Credentials.** `~/.pi/agent/auth.json` is shared by Pi, dev and every child; `~/.pi/agent/mcp-auth.json` is owned by Pi and used by dev lead sessions only. Pi's history keeps tool inputs, so pass secrets through the environment, never inline.
- **Web pages are untrusted text**, including pages read through your signed-in profile.
- **Same-account software.** File permissions and the Git-ignored `.dev/` keep out other users, not other programs running as you.

## Reporting

This repository has one maintainer and no disclosure process. Open a GitHub issue in `taekwondodev/dev`.
