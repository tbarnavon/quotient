# Security

[← Knowledge layer](09-knowledge.md) · [Index](../README.md) · [Evaluation →](11-evaluation.md)

---

| Risk | Mitigation |
|---|---|
| Executed code steals CLI credentials | Credentials only in orchestrator; sandboxes have none |
| Prompt-injected agent reads credentials via file tools | Per-session Unix user, path deny rules |
| Agent steals or misuses the GitHub sign-in | `gh` and authenticated git run in the core, never in a sandbox. Agents pass arguments to an allowlist that refuses local files, other hosts and token output; git never runs inside the agent-writable checkout. Changes to GitHub follow the chat's permission mode, and evaluations cannot reach GitHub |
| Agent plants a git hook or command in a repository T3 also uses | T3's git (`native/git.c`) can only start git, its own helpers and `gh`, enforced by Landlock, and refuses repository settings that redirect connections. Repository hooks and `git submodule` therefore do not run from T3. Accepted risk: git run by hand in a T3 terminal is plain git and does run hooks |
| A planted link redirects an attached file | Files the user attaches are saved in the project's `.quotient-attachments/`, which git ignores. The core creates each one by open directory, never follows links there and never overwrites. They stay until deleted by hand |
| Someone answers an approval in the user's place through the notification route | Each answer is signed with a key held by one paired phone, tied to its session and to this route, and expires after 5 minutes. The phone must be unlocked. The server offers **Allow** only when the notification shows the whole request, and enforces that itself |
| LLM controls Docker | No socket in orchestrator; spawner exposes whitelisted actions only (images, CPU/RAM limits, no privileged) |
| A requested package is malicious or its install script misbehaves | The user approves every install, by exact Debian package name. It runs in a throwaway container with network access and limited root, but no workspace, credentials or Docker socket. The resulting image is only used by that project's sandboxes, which have no network of their own and run unprivileged. Accepted risk: during an install, that container can reach the host's network |
| A local stack exposes the user's computer | Only the projects folder is mounted, and each sandbox only its chat's folder of it. Docker follows host links in a bind source, so below that folder the spawner checks that the folder it verified is the one mounted before any command runs. The app's port is on `127.0.0.1`; pairing credentials are one-time and never logged |
| The spawner's Docker socket is the user's own Docker | Accepted risk, as on the server: the spawner is the only holder and exposes whitelisted actions only. Docker access on a computer amounts to control of it |
| Sandboxes reach each other | No sandbox network; each mounts only its own gateway socket |
| A prompt-injected agent publishes the user's code through an allowed host | Downloads only: the gateway ends TLS and forwards `GET` and `HEAD` without a body, drops `Authorization`, `Cookie` and method-override headers, and refuses upgrades. Nothing is allowed until the user approves the exact domains, in every permission mode; evaluations and research cannot ask |
| Data leaks in the requested URLs or headers of a download | Accepted risk: anything a sandbox can read can be encoded in a request. Every new domain needs approval and each request's host is logged |
| An allowed domain's operator learns those URLs, or changes data on a `GET` | Accepted risk: chosen domains see what is requested from them. Allow only domains you trust; a wildcard also allows names that carry data |
| Downloaded packages are malicious, or their install scripts misbehave | Accepted risk: install scripts run in the sandbox, which can change the workspace. They have no credentials, no Docker socket and no upload route, and the caches are deleted with the sandbox |
| The gateway is used to reach the host or private network, also by DNS rebinding | It resolves names itself, refuses non-public addresses and connects to the address it checked; HTTPS on port 443 to hostnames only |
| A compromised gateway | It holds no Docker socket, credentials, workspace or data, runs unprivileged on its own network, and only the spawner can control it. It does see everything sandboxes download |
| The gateway's TLS key is stolen | The CA is created at each start and stays in the gateway; only sandboxes trust it |
| Downloads fill the disk | Accepted risk: a sandbox's cache volume has no size limit; it is deleted with the sandbox |
| Poisoned instruction updates | Updater proposes diffs, human approves |
| Agent leaks data through web tools (search queries, fetched URLs) | Accepted risk: CLI web tools are enabled because research and current docs need them. They run outside the sandbox. Don't put secrets in prompts; research findings and orchestrator notes stay pending until approved |
| Poisoned research findings | Every finding needs an https source, stays pending until approved, and only approved data reaches prompts |
| A guide edit or proposal weakens safety rules | Safety rules live in the read-only `knowledge/orchestrator/boundaries.md`, always sent after the guides. Research and the orchestrator can only propose model-guide changes, which stay pending until approved |
| Runaway loops burning quota | Per-prompt budget, ask above it |
| Quota bursts from fan-out | Parallelism off by default; when on, capped by `max_workers` and still bound by the per-prompt budget |
| ToS | Official CLIs only, on-demand use, no OAuth reuse in third-party proxies |

## Phones paired over the relay

The QR code of [Pair a phone](02-architecture.md) holds a link invitation and a one-time pairing code. It works once and expires after 10 minutes; it is never logged or stored by the server. Creating it needs the permission to manage access, and the phone gets at most the standard scopes of the person who created it.

| Risk | Mitigation |
|---|---|
| Someone else scans or copies the code | Handle it like a password. Closing the dialog cancels it, and the paired phone is listed by name |
| The relay reads or forges traffic | The same end-to-end channels as between environments |
| A phone's requests look local, because they arrive over loopback | Every tunnel socket is marked: such a request is not a direct or Tailscale route, and its `X-Forwarded-For` is ignored |
| A paired phone sends malformed or huge data | Streams lead only to this server's own port and are bounded in number, size and rate |
| A removed phone keeps its session | **Remove** ends the relay link only. Also revoke the phone under Authorized clients, above all if it could reach the server another way |

Phone pairing is off when the server runs without sign-in or a policy refuses remote clients.

## Links between environments

Two environments can pair and exchange encrypted messages through a relay (protocol: `docs/link.md` in the relay's repository). Quotient uses the link (`src/link.ts`, `src/remote.ts`) for [remote workers](06-delegation.md#remote-workers): the orchestrator of one environment runs a worker on another. It is **off until turned on in the settings**, and receiving work is off until it is allowed for each paired environment.

| Risk | Mitigation |
|---|---|
| The relay reads or forges messages | End-to-end Noise channels between keys the two environments exchanged at pairing. The relay knows addresses only |
| The relay pairs in someone's place | Pairing needs a key that travels in the link and never reaches the relay |
| The relay drops, delays or repeats messages, or cuts connections | Accepted risk: it can always deny service. A repeated or missing message ends the channel, which is set up again; delivery is never confirmed |
| The relay learns who talks to whom | Accepted risk: it sees addresses, IP addresses, when and how much |
| A hostile relay sends huge or malformed data | Every message is validated and size-bounded, and compression is refused. Accepted risk: Node's WebSocket buffers a whole message before its size can be checked |
| Someone else gets the pairing link | It pairs once and expires after 10 minutes. Handle it like a password |
| The identity keys are stolen | Kept in `link.json`, mode 0600. Accepted risk: whoever can read the file can act as this environment until the others forget it |
| A paired environment turns hostile | Forgetting it ends the channel at once and cancels its tasks. Everything it sends is validated and size-bounded: messages up to 1 MiB, a limited number of requests at a time |

A paired environment is authenticated, not trusted. It may be hostile or compromised:

| Risk | Mitigation |
|---|---|
| It runs work here that nobody agreed to | Off by default for each paired environment, also after pairing again. Turning it off cancels its running tasks. Received tasks are listed in the settings and can be stopped |
| With work allowed, it reads or changes files | A task gets one folder inside the projects folder (or an empty one) and only `exec`, `report_progress`, `escalate` and the file and web tools of a worker: no GitHub, package installs, network requests, artifacts, memory or usage data. Accepted risk: allowing work is consent to sandboxed commands and edits **in any project, without approvals**, and what the worker reads can go back in its report |
| With work allowed, it uses up quota | Budgets, the quota switch threshold, blocked models and timeouts of this environment apply; anything that would ask for approval fails instead. Two tasks at a time per environment; a task nobody asks about for 10 minutes is cancelled. Accepted risk: it can start further tasks while it is allowed to |
| It touches another environment's task | A task belongs to the environment that started it |
| Its report or names carry instructions for the orchestrator (prompt injection) | Reports are labelled as another model's output and bounded; names lose control characters and never enter the system instructions. Accepted risk: a model can still be misled, above all with full access |
| The orchestrator here sends it more than intended | The first remote worker of a chat for each environment asks for approval in every permission mode. Accepted risk: later ones do not, and the brief includes the original request |

---

[← Knowledge layer](09-knowledge.md) · [Index](../README.md) · [Evaluation →](11-evaluation.md)
