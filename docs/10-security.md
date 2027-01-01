# Security

[← Knowledge layer](09-knowledge.md) · [Index](../README.md) · [Evaluation →](11-evaluation.md)

---

| Risk | Mitigation |
|---|---|
| Executed code steals CLI credentials | Credentials only in orchestrator; sandboxes have none |
| Prompt-injected agent reads credentials via file tools | Per-session Unix user, path deny rules |
| Agent steals or misuses the GitHub sign-in | `gh` and authenticated git run in the core, never in a sandbox. Agents pass arguments to an allowlist that refuses local files, other hosts and token output; git never runs inside the agent-writable checkout. Changes to GitHub follow the chat's permission mode, and evaluations cannot reach GitHub |
| A secret set on GitHub ends up in the chat or its records | `set_github_secret` takes a workspace file path or a length, never a value, and `gh secret` is refused by the `github` tool. The core reads the file only if it is a regular file in the chat's workspace, reached through no link, and passes it to `gh secret set` on standard input, where gh encrypts it for GitHub. The approval (same rules as other GitHub changes) names the repository, secret, environment and file name; errors from gh are redacted. Accepted risk: the file itself stays in the workspace, where the agent can read it |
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
| Downloaded packages are malicious, or their install scripts misbehave | Accepted risk: install scripts run in the sandbox, which can change the workspace. They have no credentials, no Docker socket and no upload route, and the caches are deleted 24 hours after the sandbox stops; until then only the same worker or chat gets them again |
| The gateway is used to reach the host or private network, also by DNS rebinding | It resolves names itself, refuses non-public addresses and connects to the address it checked; HTTPS on port 443 to hostnames only |
| The local stack's images or AI CLIs are swapped for others | The app names its images by digest, and only the publishing workflow can write them. The CLIs come from npm with the hashes of a committed lockfile; npm and its install scripts run as an unprivileged user that sees no tokens, logins or chats, and agents cannot write to the result |
| A compromised gateway | It holds no Docker socket, credentials, workspace or data, runs unprivileged on its own network, and only the spawner can control it. It does see everything sandboxes download |
| The gateway's TLS key is stolen | The CA is created at each start and stays in the gateway; only sandboxes trust it |
| Downloads fill the disk | Accepted risk: a sandbox's cache volume has no size limit; it is deleted 24 hours after the sandbox stops |
| Poisoned instruction updates | Updater proposes diffs, human approves |
| Agent leaks data through web tools (search queries, fetched URLs) | Accepted risk: CLI web tools are enabled because research and current docs need them. They run outside the sandbox. Don't put secrets in prompts; research findings and orchestrator notes stay pending until approved |
| Poisoned research findings | Every finding needs an https source, stays pending until approved, and only approved data reaches prompts |
| A guide edit or proposal weakens safety rules | Safety rules live in the read-only `knowledge/orchestrator/boundaries.md`, always sent after the guides. Research and the orchestrator can only propose model-guide changes, which stay pending until approved |
| Runaway loops burning quota | Per-prompt budget, ask above it |
| Quota bursts from fan-out | Parallelism off by default; when on, capped by `max_workers` and still bound by the per-prompt budget |
| ToS | Official CLIs only, on-demand use, no OAuth reuse in third-party proxies |

## Backups

[Backup and restore](19-backup.md). Only administrators see or change backups in the app.

| Risk | Mitigation |
|---|---|
| Someone reads the backups on the server | Not encrypted, mode `0600`, readable by root only. Accepted risk: root on the server already has the data |
| A copy sent away is read, or changed on the way or where it is kept | Encrypted before it leaves (AES-256-GCM in chunks, new salt each time) with a key from a 160-bit recovery code. Cut, reordered, changed and extended files are refused |
| Backups go somewhere nobody chose | Off by default. Only an administrator picks the computer, and that computer's user must separately accept backups from this one |
| The recovery code leaks | It is shown once, sent only in the answer that turns the feature on, never stored or logged. The command line asks for it or reads an environment variable |
| The key on the server is stolen | `offsite.json`, mode `0600`, outside what sandboxes and CLI sessions can read. Accepted risk: whoever can read it can read the data itself |
| A paired computer fills the disk or writes elsewhere | Refused unless allowed, checked on every message. The receiver chooses folder and file names, takes one transfer per sender, 4 GB each by default, keeps 7, and checks the whole file's hash |
| A compromised sender pushes junk until good copies are rotated out | Accepted risk: only the last 7 are kept |
| An agent plants files that end up in a backup | Only real folders named `.git/quotient-android-key` are added to the encrypted copy, and links out of the projects are not followed. Accepted risk: it can make them large |
| The Android signing key is exposed by a backup | With projects left out it is only in the encrypted copy. With projects included it is in the local backups too |

## Claude logins of deleted account entries

The app tells the core which Claude entries disappeared between two lists it read, and once at startup which ones `settings.json` names; the core removes the stored login of a deleted entry. It never removes the main login, a login a remaining entry uses, or one from the configuration file. A missing, `{}` or unreadable settings file removes nothing, and at startup orphans are removed only if the file still names at least one added account, so a reset signs nobody out. Accepted limit: an orphan can stay (delete the only added account while the core is unreachable, then restart); and a settings file rewritten by hand without an entry counts as deleting it. This assumes one app server per core.

## Devices paired over the relay

The QR code of [Devices](02-architecture.md) holds a link invitation and a one-time pairing code. It works once and expires after 10 minutes; it is never logged or stored by the server. Creating it needs the permission to manage access, and the device gets at most the standard scopes of the person who created it. A computer that joins by the code decides whether the inviting computer may use it in return, with at most the standard scopes of the person joining.

| Risk | Mitigation |
|---|---|
| Someone else scans or copies the code | Handle it like a password. Closing the dialog cancels it, and the paired device is listed by name |
| The relay reads or forges traffic | The same end-to-end channels as between environments |
| A device's requests look local, because they arrive over loopback | Every tunnel socket is marked with the device it carries: such a request is not a direct or Tailscale route, and its `X-Forwarded-For` is ignored |
| A paired device sends malformed or huge data | Streams lead only to this server's own port and are bounded in number, size and rate. Two computers dial in separate halves of the stream ids |
| A device that is no longer allowed keeps using this computer | **Allowed** off ends the streams it opened, refuses its requests except the device-to-device API, signs out the sessions issued over its tunnel (also a phone's) and turns its orchestrator's work off. **Remove** does the same, forgets the pairing and the core pairing made for it, and tells the other computer |
| A paired computer pretends to be someone else, or asks for more | The device-to-device API (`/device-peer/v1/`) answers only requests that arrive over an open tunnel socket, and knows the caller only from that socket. Everything it sends is validated and bounded, names lose control characters, the routes are rate limited, and a one-time code for it never has more than standard client scopes and what its inviter held |
| The other computer's pages act as this server | What comes back through `/device-link/<secret>/` is served from this server's origin, so cookies are never forwarded either way, `Service-Worker-Allowed` and similar headers are dropped, the other computer's CORS headers are replaced by this server's usual wildcard without credentials (the desktop app is another origin), and every response gets `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`. Those paths are answered before request logging and tracing, so the secret is not logged. They never lead anywhere but the paired computer's own server, and over a tunnel only a phone may use its own |
| A core invitation reaches the wrong peer | It is made only for a paired computer that says it has a core and is not yet paired with this one, and handed over on its own tunnel. The core's single invitation slot is never taken from an invitation made by hand |

**What a client can reach.** Any client of a computer, not only an administrator, can open the computers it is paired with and that allow it (the orchestrator there can use them too): seeing and opening them takes only the scope to operate; inviting, joining, allowing and removing take the scope to manage access. So **pairing a phone with one computer also gives it every computer that one is allowed to use**, and a client's reach is that of the computer it uses. The other computer issues a one-time code with no more than the standard scopes, what it granted this computer, and the asking client's own scopes; it counts all those clients as this computer, so disallowing or removing this computer there signs them all out. Each path secret belongs to one client session and one computer, lives only in memory, and ends with that session (revoked, expired, or signed out because its device was disallowed or removed here), cutting its open streams and WebSockets. A phone may use its own paths over its tunnel; a computer may not use any. It is **one hop only**: a client that came through another computer's tunnel sees no computers here and cannot open them, so pairings do not chain and B's clients never reach A's other computers.

| Risk | Mitigation |
|---|---|
| A lost or shared phone reaches more than its own computer | Accepted risk, by design. Disallow or remove it on its computer: its sessions end, and with them every path it had |
| A path secret leaks, for example from a client's memory | It works only for that client's session, ends with it, never over another computer's tunnel, and the other computer still needs its own token |

**The desktop app without a server.** While the local environment is off, the desktop app pairs by itself and opens other computers through a port on `127.0.0.1`. Its link identity and pairings are in `device-link.json`, encrypted with the system's secure storage; without that, including Linux's unprotected `basic_text` fallback, pairing fails and nothing is written. The pasted link goes to the main process only, from the app's own window, and is not logged, stored or repeated in an error.

| Risk | Mitigation |
|---|---|
| A web page or another program uses the loopback port | Each paired computer is served only at `/device-link/<secret>/`, with a random 256-bit secret made anew each time the app starts. The `Host` must be `127.0.0.1` with this port, which stops DNS rebinding, and an `Origin` must be the app's own. The other computer still asks for its token. **What remains:** any local program or page can see that the port is open and get refusals from it, and one that can read the app's memory can read the secret |
| The other computer opens something here | Streams it opens are refused: only the app dials |
| The other computer's pages act as the app | Its responses are filtered and sandboxed as on a server's `/device-link/<secret>/` |

**Automatic environment links.** A computer that is allowed here also gets a [linked environment](../t3/docs/user/remote-access.md#link-another-environment) to this one, over the relay and without anyone typing a code. It asks over the device-to-device API, and gets a one-time code for **Supervised** access, or read-only if what it was granted covers no more; never higher. A higher level takes a link made by hand.

| Risk | Mitigation |
|---|---|
| Something else is reached under the paired computer's name | The link stores the computer's lasting link address, never a port, secret path or URL, and only this server dials it. No user, agent or remote input can name this transport as an address, and plain http addresses are still refused. The computer that answers must identify itself as the environment expected before any code or token is sent |
| The routes a link needs (`/mcp`, its sign-in, linked thread reads, client pairing) let outside agents in | They answer only a request on a tunnel socket this server opened itself for a paired computer that is allowed now, known by both ends of the connection, which no header, client or other local program can claim, and only the link's own sign-in client. Everywhere else (LAN, public domain, loopback, a phone's tunnel) they are a 404 before any sign-in is looked at, as are the discovery documents and approval pages. After that, the link's own token and access level still apply |
| A client uses its computer's tunnel to act as that computer | `/device-link/<secret>/` refuses the link routes and the whole device-to-device API, however the path is spelled, so a client reaches only what clients may use |
| The code is used by someone else, or later | The code, and the sign-in it starts, are bound to the paired computer and to its permission of that moment. They work only over its own link, not at another address of this server, and are over as soon as **Allowed** goes off or it is removed, also after it is allowed or paired again. This is checked again when the token is issued |
| The link outlives the permission | Its session is one issued over the device's tunnel: **Allowed** off or **Remove** signs it out here, and the other computer drops it. Every session issued to a device is kept track of while it is valid: past 200 the oldest are signed out, never just forgotten, and the automatic link's is not among them. If signing out fails, the device stays refused and listed, and an error asks to try again. Allowing again makes a new one. This also signs out a link made by hand over the relay, which must then be made again by hand |
| A link the user removed comes back | A link removed on either side stays gone, also after Allowed is switched off and on, until the user links by hand or pairs the two again. An app connected to both computers pairs them when the user links them there; that takes the scope to manage access on both, and gives the other computer no more than the caller's own standard scopes |
| Links chain to a third computer | One hop only: a link leads to a directly paired computer, and linked work there cannot use that computer's own links |
| A paired computer lies about which environment it is | Its environment id is its own claim, so a link stays with the computer or the addresses it was made with. Another computer that claims the id gets neither the link, a code nor a token, and does not disturb it; renewing by hand does not move the link to a paired computer either, unless it is forgotten first. Without a link, an id claimed by two paired computers is used for neither. **What remains:** a computer that is the only one to claim an id, when no link to that environment exists, is believed |
| A paired computer answers a sign-in with something harmful | Discovery and sign-in answers over the relay are read up to 256 KiB. What it writes in a refusal is not shown or logged, as it could repeat the code it was just sent; the messages are this server's own |

Managed policy and the server's own rules apply as to links made by hand: with linked environments off on either side, nothing is linked.

Device pairing is off when the server runs without sign-in or a policy refuses remote clients.

## Links between environments

Two environments can pair and exchange encrypted messages through a relay (protocol: `docs/link.md` in the relay's repository). Quotient uses the link (`src/link.ts`, `src/remote.ts`) for [remote workers](06-delegation.md#remote-workers): the orchestrator of one environment runs a worker on another. Pairing two computers under [Devices](#devices-paired-over-the-relay) turns it on and pairs the two cores, with work allowed exactly when the device is allowed. Without that it is **off until turned on in the settings**, and receiving work is off until it is allowed for each paired environment.

| Risk | Mitigation |
|---|---|
| The relay reads or forges messages | End-to-end Noise channels between keys the two environments exchanged at pairing. The relay knows addresses only |
| The relay pairs in someone's place | Pairing needs a key that travels in the link and never reaches the relay |
| The relay drops, delays or repeats messages, or cuts connections | Accepted risk: it can always deny service. A repeated or missing message ends the channel, which is set up again; delivery is never confirmed |
| The relay learns who talks to whom | Accepted risk: it sees addresses, IP addresses, when and how much |
| A hostile relay sends huge or malformed data | Every message is validated and size-bounded, and compression is refused. Accepted risk: Node's WebSocket buffers a whole message before its size can be checked |
| Someone else gets the pairing link | It pairs once and expires after 10 minutes. Handle it like a password |
| The identity keys are stolen | Kept in `link.json`, mode 0600. Accepted risk: whoever can read the file can act as this environment until the others forget it |
| A paired environment turns hostile | Forgetting it ends the channel at once and cancels its tasks. Everything it sends is validated and size-bounded: messages up to 1 MiB, at most 32 open requests. Images for a task arrive in pieces before it starts, only from an environment allowed to send work, at most 20 and 20 million base64 characters per task, held for at most 4 tasks or messages that wait to run and 4 messages to running tasks at a time. Their count, size, encoding and real content are checked, and unfinished uploads are dropped |
| A paired environment sends a harmful copy of a project, or a harmful result | The list of files is checked before anything is written: no absolute paths, `..`, `.git` in any letter case, Windows forms, control characters, or names that are double or differ only in case; links may not lead outside, and nothing is written through one. Number, size and hash are checked for every file, also while unpacking. This side compares the files itself and takes no diff from the other. A result never touches a file that was left out of the copy because it is ignored |
| It fills the disk with files | 4 uploads at a time, 1 GiB each, 5 GiB kept per environment in a store of its own; old and unfinished ones are removed |

A paired environment is authenticated, not trusted. It may be hostile or compromised:

| Risk | Mitigation |
|---|---|
| It runs work here that nobody agreed to | Off by default for each paired environment, also after pairing again. Turning it off cancels its running tasks. Received tasks are listed in the settings and can be stopped |
| With work allowed, it reads or changes files | A task gets one project, a copy or an empty folder. It has no GitHub, artifacts, memory or usage data. Accepted risk: allowing work is consent to sandboxed commands and edits **in any project, without approvals**, and what the worker reads can go back in its report |
| Worker activity exposes data from this computer | Tool inputs and outputs, including command output and file contents the worker sees, can be sent to the starting computer and kept in its chat. Entries are checked, size-bounded and for display only. They cannot request approvals, apply changes, open forms or enter model prompts |
| It installs software or allows downloads | Allowing work from a computer also lets its user approve Debian installs and download-only access for that work's sandboxes. The starting chat asks in every permission mode. Only these two requests can cross the link, with checked arguments and answers tied to the task and sender. Changes apply to the project here. Copies share them only for the same sender and project. Empty workspaces keep them only for the task. |
| With work allowed, it uses up quota | Budgets, the quota switch threshold, blocked models and timeouts of this environment apply. Budget increases and other approvals are refused. Ten tasks at a time per environment; a task nobody asks about for 10 minutes is cancelled. Accepted risk: it can start further tasks while it is allowed to |
| It touches another environment's task | A task belongs to the environment that started it, and so do its upload, its files and its changes. Files received from one environment are never offered to another, nor is it told that they exist |
| Its report or names carry instructions for the orchestrator (prompt injection) | Reports are labelled as another model's output and bounded; names lose control characters and never enter the system instructions. Accepted risk: a model can still be misled, above all with full access |
| Project files leave this computer | Only with `copy_project`, and only after an approval in every permission mode that names their number and size; an earlier approval without project files does not count. Ignored files and `.git` are never sent, nor are `.env` files in a folder without git. Accepted risk: a secret in a file git does not ignore is sent, and later copies in the same chat are not asked about again |
| The orchestrator here sends it more than intended | The first remote worker of a chat for each environment asks for approval in every permission mode, naming the number of attached images it sends, and asks again before images are sent for the first time. Accepted risk: later ones do not, images attached later included, and the brief includes the original request. Images attached later go with a message to that worker only once images to that computer were approved in the chat, and the question names their number |

## Changes from workers on a copy

[Workers on a copy of the project](06-delegation.md#workers-on-a-copy-of-the-project) hand in a diff, which the core applies to the project.

| Risk | Mitigation |
|---|---|
| The worker reaches the original or another copy | Its sandbox mounts only its copy, its file tools are checked against it, and its Unix user has rights on nothing else. Installed packages of the project are mounted read-only |
| A diff writes outside the project, into `.git` or to an ignored file | Every path is checked again when it is applied; folders are opened one by one without following links. A path the project ignores or that was not in the copy is a clash |
| The project's git settings run code or change files | Git always runs with a git folder of Quotient's own, outside the workspace, with fixed settings. To list the files it gets a copy of the project's index and ignore rules, nothing else: the repository's hooks, filters, file monitor, settings and includes never take effect. Comparing and merging do not read the project's attributes |
| Files change while they are copied or a diff is applied | Each file is read through one open handle and its hash is of what was read. Before a file is replaced it must still be what was merged; otherwise everything is undone and reported as a clash. Accepted risk: an edit in the instant between that check and the replacement can be lost |
| An agent swaps the `.quotient-apply-…` folder while a diff is applied, to lead the core to files elsewhere | The folder is readable by the core only, checked for its owner, mode and identity, and used through one open handle, so whatever takes its name is never read, changed or deleted |
| A half-applied diff after a crash | A journal and the old files are written first, and are kept until everything is verified to be back; the next start puts them back before anything works in the project. An added or changed file is only removed while its content is still what was applied; one edited since then stays, and the old version is kept beside it and reported. What cannot be put back is kept, reported and tried again |
| A diff carries instructions for the orchestrator (prompt injection) | It is labelled as data. Accepted risk: in modes other than Supervised the orchestrator decides alone, as it does for file edits |
| File contents end up in logs | Only counts and errors without content are logged. The patch is kept in the state folder, readable by the core only |

---

[← Knowledge layer](09-knowledge.md) · [Index](../README.md) · [Evaluation →](11-evaluation.md)
