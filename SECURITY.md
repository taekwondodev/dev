# Security

Dev is a local agent runtime for Pi maintained by one person. It runs with your account's permissions and has no sandbox. Read this before installing it.

## What dev trusts

Dev runs these as your own code, without review or isolation:

- Pi and everything installed into it: extensions, packages, skills, prompts and themes.
- `.pi/` extensions of any folder you trust in Pi. They run before dev's workspace checks, so trust only folders whose code you would run yourself.
- Your profiles, `~/.agents/skills`, and the `AGENTS.md` and skills of every repository dev works in. They steer the agent, and a malicious one can make it do anything your tools allow.
- Dev's own code, its native addon, and Google Chrome, which `read_url` drives with a copy of your signed-in profile ([Read URL security](docs/web-read-security.md)).

## What to watch for

- **No sandbox.** Read-only children and workspace checks limit dev's own agents, not shell commands, trusted extensions or external programs.
- **Provider extensions run in every child**, read-only ones included, and share the lead's process and environment. One that runs its own agent brings that agent's tools and configuration, including project configuration that Pi's folder trust does not control.
- **`!` commands.** A global extension with a `user_bash` handler can bypass dev's shell. Check for one before installing.
- **Credentials.** `~/.pi/agent/auth.json` is shared by Pi, dev and every child. Pi's history keeps tool inputs, so pass secrets through the environment, never inline. OpenStack credentials for `dev --orb` live in `<data-home>/openstack.json` (mode `600`, read without echo by `dev orb setup`, never read from `OS_*` or sent to orbit).
- **Web pages are untrusted text**, including pages read through your signed-in profile.
- **Same-account software.** File permissions and the Git-ignored `.dev/` keep out other users, not other programs running as you.

## Orb execution

Under `dev --orb` the lead's tools, `!` commands and `work process` run on an [orb](docs/orb.md) with the privileges of the orb's SSH user, passwordless `sudo` included. Pi, the model, dev's extensions and every credential stay on the Mac. SSH uses an explicit configuration (`-F /dev/null`): no agent, no X11 or port forwarding, and no environment variable of the Mac reaches the orb. The `bash` tool, `!` commands and `work process` set fixed `GIT_PAGER=cat` and `PAGER=cat` values on the orb. The read-only Git probes that `work` runs on the orb and a read-only child's `git_inspect` set their Git variables on their own command line. Dev's `read_url` is not loaded for the lead or any child, so dev gives the model no tool that fetches from the Mac's network or uses the signed-in Chrome profile.

Read-only children run in-process on the Mac and read the lead's orb with the lead's key, pinned host keys and SSH options; the controller gives them the record's paths, not the key itself. On the orb they run only the readers' fixed commands and `git_inspect`'s validated operations, with the same safe Git options and configuration isolation as on the Mac; no shell, edit or caller-supplied command. The orb's repository configuration stays in the lead's trust domain: the lead's `bash` can change it, and Git settings the safe options do not override still apply to the child's Git there.

A writing child runs its tools on its own orb, in the same trust domain as the lead's orb. The lead creates and deletes that orb; the child receives the record's key and `known_hosts` paths and the lead's SSH control socket, never an OpenStack credential, and never calls orbit. Its return into its own worktree is a [return](#returns) under its writer grant, with the same Git hardening and applier rules. The lead then pushes the worktree's commits and a snapshot of its uncommitted changes to its own orb, or the coordinator's, and adds them there as a worktree at the same path. Git there runs with hooks disabled but under that orb's repository configuration, which is already the lead's trust domain.

Orb mode isolates tool execution, not the project's Pi resources. Pi's folder trust decides on the Mac checkout as in plain dev: a trusted folder's `.pi/` extensions, settings and skills load and run on the Mac, and `AGENTS.md` and context files are read on the Mac.

### Orb network boundary

Dev does not enforce or validate orb egress restrictions. `ssh_allowed_cidr` limits inbound SSH only. orbit/OpenStack owns outbound enforcement, outside guest-root control because the orb's user has passwordless `sudo`. See orbit's [default-deny egress policy](https://github.com/taekwondodev/orbit/blob/main/docs/adr/0009-default-deny-egress.md) for destination rules, proxy restrictions and operator responsibilities.

A deployment without orbit's default-deny policy provides no egress-isolation guarantee. Protection from private networks and cloud-management services depends on the deployment's allowed destinations and proxy policy. DNS or transport failures do not establish a security boundary. Reaching an unauthenticated management discovery endpoint does not imply permission to perform administrative actions. orbit's [deployment verification](https://github.com/taekwondodev/orbit/pull/18) records the tested scope and verification limits; dev makes no broader isolation guarantee.

Allowed destinations, domains admitted by the proxy and the SSH connection can carry out any data code can read. Domain filtering does not restrict which repository receives a Git push. SSH can also carry tunnels, although dev's own SSH configuration disables forwarding. Network filtering is not an absolute exfiltration-prevention guarantee. Credentials remain on the Mac; the owner must still choose what data to upload to the orb.

### Returns

The return can do no more than `write` and `edit`. Before writing, it refuses the whole return if an entry:

- has a path component `.git`, in any letter case;
- is a symlink whose target leaves the checkout;
- would be written through an existing symlinked directory;
- replaces an existing file with more than one hard link;
- has a mode other than 0644 or 0755, such as a submodule.

The return's Git runs on the Mac with hooks disabled, no clean, smudge or process filter, Git's own text merge in place of every configured merge driver, and no attributes from the checkout's files, so a returned `.gitattributes` cannot start a filter or merge driver. Objects received from the orb are checked with `fsck`, and a symlink pointing into `.git` is refused like one leaving the checkout. It reaches the orb only through the orb's key and pinned host keys. Returned files carry the same risk as files the agent writes in plain dev: returned `.pi/` or `.agents/` content is loaded by the next trusted launch.

A divergent return, or the [recovery](docs/orb.md#recovery) of an orb a crashed session left, writes no file. dev only creates or moves a `dev/orb-return/` or `dev/orb-recovery/` branch, under the repository structure gate, never one that is checked out, and the authority accepts no other branch name, no other branch to move than that name or its numeric suffixes, and only full commit ids for this operation. The applier never inspects that branch: merging it runs the user's own Git, with the checkout's hooks, filters and attributes, so review it as content from the orb before merging.

### Recovery

Recovery runs before the new session is admitted and acts only on records whose owner lock it takes, so a running session's orb is never touched. It reuses the record's key and pinned host keys and refuses an orb whose record has no `known_hosts`. The authority operation that settles the ended session's workspace use accepts only an active writer use without execution or parent use, of the named checkout, whose incarnation gate is free; it changes no file or commit. Orbs no record names are deleted only after the user types `y` at an interactive terminal, because orbit cannot prove they belong to this data home; dev rereads the records after the answer, keeps an orb a running session recorded meanwhile, and deletes nothing while a record cannot be read.

### Key material

Each orb gets a fresh ed25519 key pair. The private key and `known_hosts` live in the orb record under the data home with mode 0600; the public key is the only key material orbit receives. Host trust rests on the host keys orbit reads from the orb's console, so it is as trustworthy as orbit and the cloud's console log. Everything in the uploaded snapshot reaches the orb, untracked files included; ignored files do not.

## Reporting

This repository has one maintainer and no disclosure process. Open a GitHub issue in `taekwondodev/dev`.
