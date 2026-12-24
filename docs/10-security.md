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

## Links between environments

Two environments can pair and exchange encrypted messages through a relay (protocol: `docs/link.md` in the relay's repository). Only the library exists (`src/link.ts`): nothing in Quotient uses it yet, and **remote work is not built**.

| Risk | Mitigation |
|---|---|
| The relay reads or forges messages | End-to-end Noise channels between keys the two environments exchanged at pairing. The relay knows addresses only |
| The relay pairs in someone's place | Pairing needs a key that travels in the link and never reaches the relay |
| The relay drops, delays or repeats messages, or cuts connections | Accepted risk: it can always deny service. A repeated or missing message ends the channel, which is set up again; delivery is never confirmed |
| The relay learns who talks to whom | Accepted risk: it sees addresses, IP addresses, when and how much |
| A hostile relay sends huge or malformed data | Every message is validated and size-bounded, and compression is refused. Accepted risk: Node's WebSocket buffers a whole message before its size can be checked |
| Someone else gets the pairing link | It pairs once and expires after 10 minutes. Handle it like a password |
| The identity keys are stolen | Kept in `link.json`, mode 0600. Accepted risk: whoever can read the file can act as this environment until the others forget it |
| A paired environment turns hostile | Forgetting it ends the channel at once. Messages are opaque bytes; whatever uses them must treat them as untrusted |

---

[← Knowledge layer](09-knowledge.md) · [Index](../README.md) · [Evaluation →](11-evaluation.md)
