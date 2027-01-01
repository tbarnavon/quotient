# Execution model

[← Providers & orchestrator model](03-providers.md) · [Index](../README.md) · [Routing policy →](05-routing.md)

---

The CLIs run in the orchestrator, but their **effects** happen in a per-conversation sandbox container.

| CLI action | How it's redirected |
|---|---|
| **Shell commands** | Native shell tool disabled (`--disallowedTools Bash`, `excludeTools`, …). Replaced by an MCP `exec(cmd)` tool → spawner → `docker exec conv-<id> bash -c "…"`. |
| **File read/edit** | Native file tools kept (models are trained on them). The chat's workspace is mounted at the **same path** in the orchestrator and in the sandbox, so both see the same files. |
| **Missing software** | `install_packages` asks the user, every time and in every permission mode, then the spawner installs the Debian packages in a separate container and saves the result as that project's sandbox image. Later sandboxes in the project start from it, and running ones are replaced before their next command, keeping `$HOME` (the disk volume below) but not `/tmp` or background processes; local chats without a project share one image. A remote worker asks in the chat that started it. A worktree counts as its own project folder. Only apt packages; npm, pip, cargo and the like come through network access below. When the base sandbox image changes, the project image keeps its old base until the next install, which rebuilds it. |
| **CPU and memory** | A sandbox gets 1 CPU core and 1 GB of memory, without swap. Settings → Providers → Quotient raises both, up to what the Docker host has; its process limit (128 per core) and `/tmp` (a quarter of the memory) grow with them. Worker sandboxes (under Workers) and the chat's own sandbox (under Limits), which the orchestrator or a directly chosen model uses, are set apart. Changes apply to sandboxes started afterwards. Each parallel worker gets the full amount. |
| **GitHub** | `github` runs the GitHub CLI and `github_git` clones, fetches and pushes, both from the orchestrator with the operator's sign-in (Settings → Providers → Quotient → GitHub). Sandboxes cannot use git over the network, so local git work happens there and only transfers go through these tools. Shallow clones and Git LFS are not supported. `set_github_secret` (orchestrator and direct chats) sets an Actions secret of a repository or environment from a workspace file of at most 48 KB, or a new random value of a given length, without the value passing through the chat; secrets cannot be read or listed. |
| **Downloads** (off by default) | Sandboxes keep `--network none`. `request_network` (or Settings) allows package sources or domains, per project or globally; `quotient gateway` then serves those hosts to the sandbox, download-only. Allowing work from a computer also lets its user approve installs and download-only access for that work's sandboxes. See [Network access](#network-access). |
| **Making images** | `generate_image` runs one separate Codex call with the ChatGPT subscription, so any orchestrator or worker can use it. That call has no Quotient tools, no web and no shell; Codex saves the picture in its own home, and Quotient copies it to a new file in the workspace (never over an existing one). It exists only when a Codex model is configured, asks first in Supervised mode, and counts towards the turn and the subscription. Reference images come from the workspace or from the message. In normal Codex sessions the built-in image tool is off, because its files would stay in that home. |
| **Web fetch/search** | Each CLI's own web tools are enabled for the orchestrator and workers (Claude `WebSearch`/`WebFetch`, Codex `web_search="live"`, Qoder `WebSearch`/`WebFetch`, Kimi `WebSearch`/`FetchURL`). They run on the CLI vendor's side or in the orchestrator, not in the sandbox: a known limitation, see [Security](10-security.md). |

```
orchestrator
├── chat A  cwd=/projects/foo ──────┐ same path, same files
│      exec() → spawner ───────────┼──→ conv-A sandbox (mounts /projects/foo)
└── chat B  cwd=/scratch/2026-…-b ─┼──→ conv-B sandbox (mounts /scratch/2026-…-b)
```

**Workspaces work exactly like T3 Code:** a chat belongs to a **project** (any folder, git or not, optional worktrees) or to a **scratch** folder for chats without a project. Nothing is tied to git. The sandbox mounts only that chat's folder. Chats in the same project share its folder, as in T3 Code.

**A worker with its own copy** ([delegation](06-delegation.md#workers-on-a-copy-of-the-project)) is the exception: its working folder is a new folder below the scratch root, and its sandbox, its file tools and its Unix user reach only that folder, not the project or another copy. The project's ignored `node_modules` folders (at most 20) are mounted into that sandbox read-only, at the same place in the copy. That needs the projects folder to be a named Docker volume, because Docker then keeps the path inside the volume; with a folder of the host (the local stack) they are left out. Nothing may install into them, so a task that changes dependencies should not use a copy. The sandbox uses the project's image and allowed hosts.

Each chat runs at most `max_workers` worker sandboxes at a time (1 by default, and in Efficient never more than 3); separate chats can always run in parallel.

**Command timeouts and sandbox lifetime:** a sandbox lasts across commands, with its `$HOME`, `/tmp` and background processes. A command that reaches its `timeout_ms` is killed together with everything it started, in whatever process group (`setsid`, `nohup`), and the sandbox stays. An exit 124 or 137 from the command itself, such as an inner `timeout` or an out-of-memory kill, is an ordinary failure. Processes are recognised by a mark of their command, an environment variable and an unlinked file on descriptor 199, and by their parent; one that dropped both, left the process group and lost its parent is not recognised and keeps running. The sandbox is removed instead when that cleanup fails or cannot confirm it, when Docker did not answer the command in time, when the command stopped the container, or when the turn is aborted. The `exec` result then says `sandbox_replaced`: the workspace and `$HOME` are kept, `/tmp` and background processes are not. `$HOME` is never deleted while its worker or chat is at work, and stays for 24 hours after the sandbox stops, so a worker that is resumed or a chat that goes on finds its tools again. This holds across a restart of the spawner; a chat that moves to another account gets a new `$HOME`. Without the network gateway, `$HOME` is below `/tmp` and goes with the sandbox. The same notice follows when the spawner had already lost the sandbox and a new one had to be made for the command.

**Git in sandboxes:** each sandbox runs as its own user, so Git would refuse the workspace as "dubious ownership". The spawner trusts the mounted folder and what is inside it through `GIT_CONFIG_*` environment variables, with no new sandbox image. That is safe there: anything a repository's hooks or settings run is confined to the sandbox, as the user and with the access the command calling Git already has.

**Approvals** wait 10 minutes by default (Settings, up to an hour); waiting does not count as silence. An install that saved the old 60-second default is raised once. This holds for every provider: the core streams its tool answers to Codex, Qoder and Kimi with a keep-alive every 15 seconds, and each CLI is given a 14-hour tool timeout (Kimi's own default is 60 seconds).

**Messages sent during a turn** reach the orchestrator before its next tool call, or as soon as it finishes answering. Quotient stops that model call and resumes the same session with the message; finished work is kept and workers keep running. If the turn is already over, T3 sends the message as the next turn.

**Task list:** in an Orchestrator chat, `update_tasks` must hold a list before the first command, worker, install, GitHub call or file change. The same work is refused while no task is in progress, after a new message from the user, and after 10 steps without an update. Ending the turn with open tasks sends the model back to them, at most five times. The list shows in Thread details (item **Agent tasks**) and on the phone above the message box.

**Overview:** the **Overview** page (sidebar, command palette; on the phone, the home menu) lists the chats that need you, those at work and those finished in the last day, each with its current task and how many are done.

**Recap:** a chat reopened after six hours or more starts with a card: the last request, the tasks done and the next one, and how the run ended. It is read from the stored chat; no model is called.

**Several accounts of one provider:** each Claude, Codex, Qoder or Kimi entry added in Settings → Providers has its own login. The first entry uses the core's own login; the others are kept in `.quotient-accounts` beside it. Claude and Codex entries show the email they are signed in with. Signing out an added entry removes its login and its models; sign out before deleting an entry, because deleting it alone leaves the login on the server.

**Backup orchestrator** (setting, or `orchestrator.backup_model`) takes over an Orchestrator chat's request when the main model cannot run: its login expired or was refused, a quota or rate limit blocks it, its CLI cannot start or crashes, or its provider is down after the CLI's own retries. Cancellation, a denied permission, an exhausted budget or time limit, an invalid request and ordinary task failures do not switch. Midway, the backup gets the request, recent conversation, the work so far and the workers, which keep running; budget, permissions and approvals carry over. It switches at most once per message. Until a backup or None is saved, the same model on another signed-in account is used, if there is one. The next message tries the main model again, unless its quota reset is still ahead or its login was refused in the last 10 minutes.

**Benefits:** credentials stay out of sandboxes, the orchestrator sees every transcript, sandboxes need no CLI (one general-purpose image), usage logging is centralised.

**On the user's computer** (`compose.local.yaml`), the projects root is a folder of the host instead of a volume. The spawner allows that only for the root named in `QUOTIENT_BIND_WORKSPACE`, takes the host path from `docker inspect` of itself (Docker Desktop reports a path inside its VM) and still mounts only the chat's folder.

File ownership depends on the host:

- **Linux, Docker Engine:** agents run in the user's own group, so agent files are the user's to edit and the reverse, where permissions include the group (`664`/`775`, the usual default for a user's own group). Only the projects folder itself is made group-writable and setgid; existing files are never changed. Agents can read but not edit files without group write (`644`); `chmod -R g+rwX` on a project gives them that. Git on the host may call a repository an agent or T3 created unsafe until it is listed in `safe.directory`.
- **Windows and macOS, Docker Desktop:** ownership and modes come from Docker's file sharing and may be ignored. Not yet tried on those systems.
- **Linux, Docker Desktop or rootless Docker:** both map container users to subordinate ids, so agents are expected **not** to be able to write. The desktop app refuses them and asks for Docker Engine.

## Network access

```
sandbox (--network none)                      gateway (internet, nothing else)
 tools → 127.0.0.1:3128 → forwarder → Unix socket → policy → DNS → TLS → host
```

- The **gateway** is its own process with no Docker socket, credentials, workspace or data. The spawner is its only controller, over a Unix socket in the gateway's folder.
- Each sandbox gets its **own folder** (socket, the gateway's CA certificate, the forwarder script), mounted read-only and alone, so the socket identifies the sandbox and its project.
- The gateway ends TLS with a CA it creates at startup and forwards only `GET` and `HEAD` without a body, over verified TLS to a public address. It does not follow redirects; each new host is checked.
- **Policy** is global plus per project (local scratch chats share one entry), saved by the core, empty by default. Changes apply to running sandboxes; removed access closes open connections. A refused host shows up as a 403 and in the `exec` result's `blocked_domains`.
- **Remote workers** use the running computer's global rules. A project there keeps its usual packages and allowed sites. Copies share packages and sites only with later copies of the same project from the same computer. In an empty workspace they last for that task only.
- Proxy and CA settings for common tools are set through the environment, plus `~/.m2/settings.xml` and pnpm's global config. Project files are not touched. `HOME` and all caches move from the 256 MB `/tmp` to a disk volume that is deleted 24 hours after the sandbox stops, unless it is used again.
- On the user's computer the gateway's container is created but **not started**. The spawner starts it for the first sandbox that is allowed any download, also while the stack runs, and it stays on until the stack stops. Until then a sandbox's own forwarder refuses every host, with the same 403 and `blocked_domains`. On a server it always runs.
- Without a configured or reachable gateway, sandboxes start as before, with no network. One started that way gets access only when it is replaced.

**Does not work, by design:** `git clone/fetch` over HTTPS (it needs POST), publishing, logins, npm audit, and anything served from shared hosting that is not allowed, notably GitHub release downloads (Gradle's own distribution, many npm install scripts, Composer dist archives, uv's Python builds) and `storage.googleapis.com` (some large Go modules and Go toolchains).

**Caveats:**
- CLI file tools run in the orchestrator → each session runs as **its own Unix user** limited to its chat's workspace folder; credentials readable only via a dedicated group; CLI deny rules as a second layer.
- Built-in CLI sandboxes (e.g. Codex) must be relaxed — the container is the isolation.
- Orchestrator is a single point of failure → sessions resumable (`--resume`), volumes outside the container.

> **First milestone:** validate this with Claude Code alone (shell disabled + MCP exec + shared volume) and check it codes as well as with its native shell.

---

[← Providers & orchestrator model](03-providers.md) · [Index](../README.md) · [Routing policy →](05-routing.md)

## Moving a long conversation to another account

A provider session belongs to one account. When a chat's orchestrator continues on another subscription or account, between two turns or through the backup, and the conversation holds more than 50,000 tokens, Quotient first has it summarised. No CLI can compact a session on request, so the summary is an ordinary call whose tools are all refused:

1. The old account writes it in its own session, when it is signed in and has quota.
2. Otherwise, or if that fails, or after the backup took over, the new account writes it from the chat's recorded events.

The new session starts from the summary, plus the open tasks and changed files taken from the record. The chat shows one line saying so. If no summary can be written, the new session gets the recent history as before. The chat and its history are never removed. Below 50,000 tokens nothing changes, unless the chat already holds a summary from a move or a compaction: recent history alone would lose it, so it is summarised whatever its size. If that fails, the earlier summary moves along with the recent messages. The size is what Claude reported for the session, else an estimate from the record.

**Staying on a warm account.** A move costs the prompt cache, so an Orchestrator chat whose session is on another account of the main model, usually after the backup took over, stays there while Claude's one-hour cache is warm. It returns to the main model at the next message when the cache is cold, that account is at its limit or signed out, or you chose another orchestrator model in settings since the session's last call. If the account it stays on fails during a turn, the main model takes over when it can run, whatever backup is set, else the configured backup. Other CLIs give no cache lifetime, so their chats return at once.

T3 has its own handoff too. It starts a new provider session and puts a raw excerpt of the thread in front of the next message when:

- the thread moves to another provider entry (each entry is its own core chat), with the whole thread, or with what the entry missed when it has been used in this thread before;
- a session cannot be resumed (`session/load` fails, the session lacks turns the thread kept, delivery of history was uncertain or rejected, or its context budget ran out);
- a fork, side chat or merge back passes history on.

A model change within one Quotient entry, and a restart where the session loads again, cause no handoff. The Quotient adapter passes the excerpt to the core separately as well. When the excerpt names earlier core chats of the same workspace and their record holds more than 50,000 tokens or an earlier summary, the core replaces the excerpt with a summary of them, written by the old account, or by the new one if the old one is blocked or busy. If there is no such chat, the excerpt also holds another agent’s turns, it is shorter, the summary fails, or the core is older, the excerpt stays as T3 built it. The user's message is never changed, and the summary is marked as reference data.
