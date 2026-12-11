# Orb

`dev --orb` runs a lead session whose tools execute on a fresh [orbit](https://github.com/taekwondodev/orbit) orb, an ephemeral OpenStack machine reached over SSH. Pi, the model and every credential stay on the Mac; the work returns to the local checkout as commits and working-tree changes. Plain `dev` loads no orb code and reads neither [orb file](#configuration). [GLOSSARY](../GLOSSARY.md#orb) defines the terms; [SECURITY](../SECURITY.md#orb-execution) states the trust boundary.

## Use

```bash
dev orb setup   # once: the OpenStack credentials and orb settings, verified with Keystone
dev --orb       # create an orb, upload this checkout, open the TUI
```

In the session:

| Command     | Effect                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------- |
| `/orb`      | Show the orb id, its SSH destination, the checkout, the record directory and the spare orb  |
| `/orb sync` | Return the orb's commits and working-tree changes to the Mac checkout; the orb stays        |
| `/quit`     | Stop work processes, return the work, delete the orb and wait for orbit to report `DELETED` |

`--orb` cannot be combined with `--diagnostics` or `--probe-runtime`.

Outside a session:

| Command                   | Effect                                                                                                                                             |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev orb setup`           | Ask for the [configuration](#configuration), verify the credentials with Keystone and write both files; needs an interactive terminal              |
| `dev orb delete <orb-id>` | Delete the orb, wait for `DELETED` and remove the orb record that names it; the command every message prints when an orb is left to delete by hand |

`dev orb delete` refuses an orb whose session still runs, since that session deletes it at quit, an orb whose record belongs to another Keystone URL or project, and any orb while an orb record of the data home cannot be read, since that record may name it. Before deleting an orb whose work has not returned, it warns that the work is discarded; the ended session's writer use is then [settled](#recovery) as at recovery. It is the way out of an orb that recovery keeps on every launch: one in `ERROR` that holds work, one whose work cannot return, or one taking the capacity a `409` reports.

### Configuration

Two private, unversioned files in the data home hold the configuration, and `dev orb setup` prompts for and writes both:

- `<data-home>/openstack.json` holds the OpenStack credentials and endpoint settings. dev reads it only with mode `600` and prints the `chmod` that fixes it otherwise.
- `<data-home>/orb.json` selects the size and requires `ssh_allowed_cidr`, the network orbit lets reach the orb over SSH.

The [configuration schemas](../src/orb/domain.ts) own the accepted fields; [configuration loading](../src/orb/config.ts) owns defaults.

Without either file, or with an excess or missing required field, `dev --orb` refuses to start and names the path and `dev orb setup`. One data home holds one project; another project needs another data home. Obsolete configuration and spare records are not migrated or reset at startup; follow [discard obsolete state](private-state.md#discarding-obsolete-state) before restarting on a changed format.

`dev orb setup` proposes the stored value of each field, Enter keeps it and `-` clears an optional one. The password is read without echo, and Enter keeps the stored one. dev authenticates with the answers and writes nothing unless Keystone accepts them. For `ssh_allowed_cidr` it proposes the stored value, otherwise the Mac's own address on its route to the Keystone host, as `<address>/32`. Each file is replaced through a temporary file and a rename, with mode `600`.

The Mac must route to orbit's floating IPs. Follow orbit's [deployment instructions](https://github.com/taekwondodev/orbit#installation) to make them reachable.

Every orb boots orbit's single image; dev does not choose one. See orbit's [ADR 0010](https://github.com/taekwondodev/orbit/blob/main/docs/adr/0010-one-orb-image.md) and [the orb image](https://github.com/taekwondodev/orbit/blob/main/docs/architecture.md#the-orb-image) for its tools and proxy initialization.

### Network access

See the [orb network boundary](../SECURITY.md#orb-network-boundary) for enforcement ownership and protection limits.

Git clone, fetch and push, package installation and dependency downloads need destinations admitted by the deployment. For external destinations, use tools that honor the egress proxy settings orbit supplies; the proxy resolves external names, so these requests need no guest DNS resolver. Git needs HTTPS remotes. Network access does not provide repository authentication; dev does not forward an SSH agent. Local Git operations need no network. Keep the required tools preinstalled in the image rather than relying on a download during startup.

## Behavior

### Startup

Before the TUI opens, dev goes through these phases, shown as the [start display](#start-display):

1. It authenticates to Keystone with `openstack.json` and finds orbit as the public endpoint of catalog type `orbit`.
2. It [recovers](#recovery) the orbs that ended sessions left behind.
3. It admits the session as writer of the checkout, so another dev task that wants to write it gets an isolated worktree.
4. It takes the data home's [spare orb](#spare-orb) when one is valid. Otherwise it writes the [orb record](#state), with a fresh key, and creates the orb. Either way it shows orbit's status (`RESERVING`, `BUILDING`, `ACTIVE`).
5. It connects with strict host key checking against the host keys orbit read from the orb's console.
6. It uploads a snapshot of the checkout to the same absolute path on the orb: `HEAD` as a commit and the uncommitted changes, untracked files included, as uncommitted changes. Ignored files stay on the Mac.
7. It requests a new spare orb in the background.

The checkout must be on a branch with at least one commit. The footer shows the orb's id and state for the whole session.

A failed step refuses the launch without retrying it: orbit's refusal (`401`, `403`, `409`, `502`, `503`), an orb that reaches `ERROR` (orbit's fault is printed; this includes orbit's ready timeout) or a failed upload. dev deletes the orb it created, waits for `DELETED`, removes the record, [withdraws](#recovery) the session's writer use and, on a pre-existing checkout, the reservation the launch took, prints the cause and exits with code 1. The next launch therefore writes the same checkout. For a `409`, the message also lists the project's orbs that are not being deleted and the command that deletes one. Only the SSH connection after `ACTIVE` gets bounded retries, because the orb's SSH server may not be listening yet.

#### Start display

The start uses the presentation of the [quit display](#quit-display), on the same two-row strip, when Pi's terminal detection reports Kitty graphics and the terminal answers the cell-size query. That detection reads the environment alone: Pi's `terminal.images` setting, which the quit display follows, does not reach the start ([ADR 0002](adr/0002-session-owned-background-work.md#rationale-and-rejected-alternatives)). The orb takes the place where the quit finds it, at the head of a branch above the checkout's line:

| Phase                      | Strip                                                                                    |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| Until orbit assigns an orb | A white satellite circles an empty tilted orbit, after orbit's logo                      |
| `RESERVING`                | A hollow blue ring appears inside the orbit                                              |
| `BUILDING`                 | The ring fills while it breathes                                                         |
| `ACTIVE`, SSH connection   | The orb turns solid blue; the satellite keeps circling until SSH answers                 |
| Upload                     | The orbit docks and the branch grows from the line up to the orb, carrying the checkout  |
| Ready                      | The orb and its branch stay blue, the scene the quit starts from                         |
| Failed or cancelled start  | A failure turns the orb red; the orb fades in and out while it is deleted, then vanishes |

A settled phase repeats, so dev sends its loop to the terminal once, as Kitty animation frames that carry only the pixels that changed, and from then on only names the frame to show; it sends images again while a phase changes. The terminal must therefore support Kitty animation frames, as Rex, kitty and Ghostty 1.4 do. [ADR 0008](adr/0008-terminal-held-animation-loops.md) holds the reasons and the rules for a new animation.

Beside the strip stand the current phase, orbit's status and the time since launch. Recovery and the spare step print above the strip only what the user must read or act on: work written to a branch, an orb or record kept, a checkout use left, an orb that cannot be confirmed deleted. Routine cleanup, such as removing the record of an orb orbit no longer has or of another project, or deleting an orb that holds no work or a spare that cannot be taken, prints nothing: the label reads `Deleting an old orb` while orbit deletes one. A recovery prompt removes the strip until it is answered. The strip is transient: it leaves no image or empty rows, then one line remains, such as `✓ orb ready · main at <commit> · 1 old orb cleaned up · 74.2s`, or what happened to the orb of a failed or cancelled start. The footer and `/orb` name the orb. A ready start fades the strip at once, so the TUI opens without waiting; a failed or cancelled start holds its last frame as the quit does. Without graphics a live terminal shows a spinner line and the same receipt; without a terminal dev prints one line per phase with the elapsed time, and every recovery and spare step line, routine cleanup included.

### Spare orb

To avoid waiting for a fresh boot, dev keeps one spare orb per data home, created ahead of the launch that uses it. orbit brings a spare to `ACTIVE` even when no dev reads it during its boot.

Once its own orb is ready, a session requests a spare with the current `orb.json` when no orb record of the data home is a spare. It prints nothing while the TUI is open; a `409` or another refusal leaves the session without one. The check and the request are not atomic: two sessions whose orbs become ready together can each leave a spare, and a later launch takes one and leaves the other until it expires. A [writing child](#writing-children) takes the session's spare, still booting or ready, instead of creating an orb; after a child's orb is deleted, the session requests a spare again if it holds none.

At quit, dev lets an in-flight spare request finish, so its record names the orb, and does not wait for `ACTIVE`. A spare needs nothing from the user, so the [quit receipt](#quit-display) leaves it out; the strip shows a ready spare as a ring. `/orb` names the spare's id, the time until which it stays valid and its `dev orb delete` command, a request still in flight, or why no spare was left. The receipt names a spare only when orbit created it but its record could not name it, with its delete command.

The next launch takes the spare, through the record's owner lock, when its Keystone URL and project match the credentials, its size and `ssh_allowed_cidr` equal the current `orb.json`, orbit reports it `RESERVING`, `BUILDING` or `ACTIVE`, and it has not expired. It assigns the spare's record to the checkout in place and shows the spare's id and status beside the strip, or prints them with its age without a terminal; a spare still booting is awaited like a new orb. Any other spare is deleted, and `DELETED` awaited before the launch requests its own orb, because the spare would take the capacity it needs: a spare whose machine stopped is in `ERROR`. A spare that orbit no longer has loses its record; one orbit cannot read and one a running session holds are left as they are.

No dev process runs between sessions, so a spare holds its reservation until a launch takes or deletes it, or `dev orb delete` removes it.

Ctrl-C before the TUI cancels the launch. dev lets an in-flight creation request finish, so the orb it created is known, then deletes the orb, waits for `DELETED`, removes the record, withdraws the writer use as above and exits with code 130. A second Ctrl-C stops the wait for `DELETED`, once a pending orbit request has answered or timed out: dev prints the orb's id and delete command and leaves the record to the next `dev --orb`, which [recovers](#recovery) it; the writer use is withdrawn all the same, since the orb holds no work.

### Tools

`bash`, `read`, `write`, `edit`, `grep`, `find`, `ls`, `!` commands and `work process` run on the orb, at the same absolute paths as on the Mac. `grep`, `find` and `ls` stay inactive unless enabled, as in plain dev. Three Mac-side homes are the exception:

- Pi's tool output spill files (`pi-<kind>-<hex>.<ext>` directly in the Mac's temporary directory) are read on the Mac; every other temporary path goes to the orb.
- Skill files outside the checkout are read on the Mac.
- The task artifact directory is read and written on the Mac.

Tool calls are not admitted one by one: none can change the Mac checkout.

`read_url` is not available in orb mode, to the lead or to any delegated agent, because it would fetch from the Mac's network with your signed-in Chrome profile. Fetch public pages with `bash` on the orb instead; network access there depends on the deployment.

An `orb` section of the system prompt tells the model which tools run on the orb, that the Git state they show is the orb's, and that its work reaches the Mac checkout only through `/orb sync` or quit. Read-only and writing children get their own version of that section.

A delegated agent that can write gets [its own orb](#writing-children). A read-only agent gets none: its `read`, `grep`, `find`, `ls` and `git_inspect` read over SSH, at the same paths, the orb that holds its workspace, so it sees that orb's current files, uncommitted ones included. That is the lead's orb, or a writing coordinator's orb for that coordinator's read-only leaves. The same three Mac-side homes apply, using the child's own skill files. Its tool calls keep their workspace check on every call.

When the orb cannot be reached, a tool call fails with SSH's error, which reaches the model, and the footer reads `orb <id>: unreachable` until a call reaches the orb again. Git transfers for delegation, upload, return and copying child work also update reachability; after a failed Git transfer, dev probes SSH so a Git error alone does not mark the orb unreachable. `/orb sync` fails with the reason. The session stays usable, and dev never recreates the orb. The Keystone token serves only orbit's API, so a token that can no longer be renewed fails only the deletion at quit, which then keeps the orb as below. Commands with a terminal use a pseudo-terminal on the orb, so `work process` logs merge standard error into standard output. Paging commands print their output without waiting for terminal input; [orb execution](../SECURITY.md#orb-execution) defines the environment controls. Stopping a command ends its SSH client, which hangs up the orb's terminal.

Refused in orb mode: `/new`, `/resume`, `/fork`, conversation import, a workspace switch through the `workspace` tool or `/workspace resume`, a delegation whose `cwd` lies outside the orb's checkout, and `work process` outside the session's directory. Quit and relaunch instead.

### Writing children

`work delegate` with `access: write` returns as in plain dev, once the child run is started. Before that, dev fetches the lead orb's committed `HEAD` into the pinned ref `refs/dev/orb/<lead-record-id>/fork/<attempt>` and allocates the child's managed worktree from that commit; uncommitted files on the lead's orb are not copied. If the lead's orb cannot be reached, the delegation is refused and no attempt is recorded. A writing leaf also starts from the lead orb's commit.

The lead then creates the child's orb in the background, or takes the session's [spare](#spare-orb), with its own [orb record](#state), key and owner lock held by the lead's process. Until the orb is ready, the attempt is `provisioning` and the live work view carries orbit's phase. dev uploads the worktree to the same absolute path on the child's orb, on a detached `HEAD` like the worktree, and only then starts the child, giving it the orb's SSH address, the record's key and `known_hosts` paths and the lead's SSH connection to that orb. The child never calls orbit.

The child's `bash`, `read`, `write`, `edit`, `grep`, `find` and `ls` run on its orb, with the Mac-side homes of the [tools](#tools) and its tool calls' workspace check. How it ends decides where its work goes:

| End                                                | Work                                                                                                                                                                                                                                                                          |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Its session finished, even with a provider failure | Before reporting, the child [returns](#return) its orb's commits and uncommitted changes into its worktree. If its orb rewrote the start commit, the worktree stays untouched and dev writes the work to `dev/orb-return/<record-id>`.                                        |
| It crashed or was stopped, or its return failed    | dev writes the orb's work to `dev/orb-recovery/<record-id>` when it changed since the upload, never touching the worktree; a child stopped while returning can leave its worktree partly written, so compare it with that branch. The attempt fails or is cancelled as usual. |

Then dev copies the worktree, uncommitted changes included, to the same absolute path on the lead's orb, together with any branch it wrote, so the lead reads the result at the attempt's `worktree.path`; a writing leaf's result goes to its coordinator's orb instead. The copy disappears with that orb. Last, dev deletes the child's orb. The attempt's `orb` field records the orb's state, `DELETED` or `kept`, and where the work went. If the work cannot be saved, dev keeps the orb and its record, and the report names its id and delete command; the next `dev --orb` [recovers](#recovery) it like a crashed session's orb. A failed copy is reported and does not keep the orb, whose work is on the Mac.

dev sets no limit on child orbs. orbit's `409` fails the attempt with `orbit capacity exhausted: <n> active orbs in the project; wait for a delegated agent to finish`, and running children are unaffected. An orb that reaches `ERROR`, or whose SSH cannot be reached after `ACTIVE`, is deleted and the attempt fails with the fault. Stopping a child during provisioning deletes its orb. A writing coordinator's orb outlives its leaves: dev ends it only after they settle.

### Return

`/orb sync` and quit build a snapshot of the orb's working tree, fetch it and apply it to the Mac checkout as one admitted write:

- The orb's commits fast-forward the local branch with the same SHAs.
- The orb's uncommitted changes and local edits are merged three ways against the last synchronized state; local edits that do not overlap are kept.
- The index is reset to the new `HEAD`, so staged and unstaged changes are no longer distinguished.

An orb with no new commits or changes since the last return returns nothing, whatever happened on the Mac. The return refuses entries the [applier rules](../SECURITY.md#returns) forbid and then writes nothing.

#### Divergence

The return diverges when the orb's commits cannot fast-forward the local branch, because it moved on the Mac or the orb rewrote the uploaded commit (`--amend`, rebase), when the checkout switched branch, or when local edits overlap the orb's changes. The checkout, its branch and its index stay untouched. Instead, dev writes the orb's commits, topped by a snapshot commit of its uncommitted changes when it has any, to the local branch `dev/orb-return/<record-id>`, under the repository structure gate and without writer admission. The message names the case, the branch and the command to merge it, `git merge dev/orb-return/<record-id>`.

Every later `/orb sync`, and the quit-time return, first retries the normal return; an overlap clears once the local edits are set aside, while committing them moves the branch, which stays diverged for the session. If the return diverges again, dev moves the branch to the orb's new state while it still points where dev left it and is not checked out. Otherwise, dev writes a branch with the next numeric suffix, `dev/orb-return/<record-id>-2` and so on.

#### At quit

dev deletes the orb once the return completed or its work is on a `dev/orb-return/` branch. A failed return (orb unreachable or in `ERROR`, a local Git error, a refused admission or entry) never deletes the orb:

- With an interactive terminal, dev prints the failure and asks `Retry the return? [y = retry, Enter = keep the orb]`: `y` retries the return; anything else, Ctrl-C at the prompt or a `SIGTERM` while it waits quits and keeps the orb.
- Without one, dev keeps the orb.
- Ctrl-C during the return lets the started step finish, so the checkout is never half-written. If the return then failed, dev keeps the orb without asking.

For a kept orb the receipt names where its work is, that the next `dev --orb` [recovers](#recovery) it, and its `dev orb delete` command.

Once the work has returned, dev sends `DELETE` and waits a bounded time for orbit to report `DELETED`, showing the current state. If the wait ends first, or Ctrl-C stops it, dev exits; the receipt gives the orb's delete command and leaves the record to the next `dev --orb`, which deletes the orb.

#### Quit display

The orb step precedes the workspace sweep and uses its presentation. When Pi reports Kitty graphics support and the terminal has room, a two-row strip shows the orb as a blue node whose branch carries the work toward the checkout's line, with the step and its elapsed time beside it:

| Outcome                 | Strip                                                                  |
| ----------------------- | ---------------------------------------------------------------------- |
| Returned                | The work slides into the line and lands green                          |
| Nothing to return       | The branch retracts                                                    |
| Diverged                | The work lands yellow on a parallel line, the `dev/orb-return/` branch |
| Return failed, orb kept | The orb and its branch turn red                                        |
| Deleting                | The orb fades in and out until orbit reports `DELETED`, then vanishes  |
| Deletion not confirmed  | The orb turns red                                                      |

The line turns green when the work returned, or had nothing to return, and the orb was deleted. A spare left for the next launch is a hollow ring beside the line. A return or a deletion in progress reaches the terminal as the [start display](#start-display) does: its loop once, then the frame to show. Without graphics a live terminal shows a spinner line; without a terminal dev prints one line per step.

The strip is transient, like the sweep's: it leaves no image or empty rows, and an interrupt notice waits until it is gone. A failed return that dev offers to retry ends its strip before the prompt, and a retry starts a new one. The receipt follows: one summary line with the return, the deletion and the elapsed time, such as `✓ 2 commits returned to main at <commit> · orb deleted · 6.1s`, then each command left to run with its reason, such as `git merge dev/orb-return/<record-id>` for diverged work. A clean quit leaves only the summary line.

### Recovery

A session that crashed, was killed or kept its orb at quit leaves its orb record behind, and so does each of its [writing children](#writing-children) whose orb it had not deleted; the record of a child names the child's worktree as its checkout. Every `dev --orb` recovers such records of its data home after authenticating and before admitting itself, whatever checkout each record names. It takes each record's owner lock without waiting and skips a record whose session still runs. A record of another Keystone URL or project, left after credentials or the deployment changed, is removed as routine cleanup without contacting orbit, and any checkout use it left is settled.

| Record                                                                  | Recovery                                                                                                                                                |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Its orb is gone from orbit, `DELETING` or `DELETED`                     | The record is removed                                                                                                                                   |
| A [spare](#spare-orb) that names its orb                                | Left to the launch's spare step                                                                                                                         |
| Created or being deleted, before any upload                             | dev deletes the orb and waits for `DELETED`                                                                                                             |
| Uploaded, its orb `ACTIVE`                                              | dev fetches the orb's work and writes it to the local branch `dev/orb-recovery/<record-id>` when it changed since its last return, then deletes the orb |
| Uploaded, its orb in another state or unreachable, or its checkout gone | The orb and its record are kept and dev prints the delete command; the next `dev --orb` tries again                                                     |

The recovery branch holds the orb's commits, topped by a snapshot commit of its uncommitted changes when it has any. dev writes it like a [divergent return](#divergence), never touching the checkout's files, branch or index; merge it with `git merge dev/orb-recovery/<record-id>`. An orbit read error keeps the orb and its record.

A session that ended between the creation request and orbit's answer recorded no orb id, and orbit cannot tell which orb answered it. dev lists the project's orbs that are not being deleted, that no record of the data home names, and that orbit created since the earliest such request, allowing one minute of clock skew; an orb whose creation time dev cannot read is left out. While any orb record of the data home cannot be read, dev deletes none of them and keeps the records. Without such orbs the records are removed. Otherwise dev prints them, warning that another data home or client may own them. At an interactive terminal, `y` deletes them, except one a running `dev --orb` recorded while dev was asking, and removes the records; anything else, or no terminal, keeps everything and the next `dev --orb` asks again.

Recovery settles the ended session's writer use without confirmation under the [settlement boundary](../SECURITY.md#recovery). It deletes that session's use records in the checkout and releases its task's reservation of a pre-existing checkout only when no other use of that task remains. Earlier sessions' recorded uses preserve an existing reservation; managed worktrees stay reserved. `dev workspace inspect` names orb recovery as the decider. Settlement removes the ended session's write blocker without releasing unrelated work.

A failed or cancelled launch before the TUI opens withdraws its own writer use through the same settlement and names the failed start as decider. No orb tool or return ran, so it never wrote the checkout. If withdrawal fails, the launch prints the release command.

A session that ended while returning work may have left the checkout half-written, so its use stays and dev prints the command that clears it, `dev workspace release <task-id>` while the session's task reserves the checkout, otherwise `dev workspace release pre-existing`. Check the checkout before running it.

## State

| Location                                  | Content                                                                                                                                                                                                          |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<data-home>/openstack.json`              | The OpenStack [credentials](#configuration), mode `600`                                                                                                                                                          |
| `<data-home>/orb.json`                    | The [configuration](#configuration) of new orbs                                                                                                                                                                  |
| `<data-home>/orbs/<record-id>/`           | The orb record: `record.json`, the private `key`, `known_hosts`, the owner lock `owner.lock`; a spare's `record.json` holds its size and SSH network in place of the checkout until a launch or a child takes it |
| `refs/dev/orb/<record-id>/base`, `/end`   | The last synchronized snapshot and the orb's latest snapshot, in the local repository                                                                                                                            |
| `refs/dev/orb/<record-id>/fork/<attempt>` | The lead orb's commit a [writing child](#writing-children) starts from, until its worktree exists                                                                                                                |
| `dev/orb-return/<record-id>[-<n>]`        | The orb's work after a [divergent return](#divergence), a local branch dev never deletes                                                                                                                         |
| `dev/orb-recovery/<record-id>`            | The work of an orb left by an ended session, written at [recovery](#recovery), never deleted                                                                                                                     |

The record exists from before the creation request until orbit reports `DELETED`. The owning `dev --orb` holds its lock for the whole session, and a recovering `dev --orb` while it recovers the record.
