# 19 — Backup and restore

The `backup` service in [compose.yaml](../compose.yaml) saves the server's state once a day and keeps the last 7 backups. It is on by default.

**A backup on the same server does not protect you against losing the server.** Keep a copy on another machine: turn on [the encrypted copy](#the-encrypted-copy-on-another-computer), or copy the files yourself. The files on the server contain your logins and are not encrypted, so keep any copy of them private.

## In the app

In the settings of the Quotient provider, **Backups** shows the last backup and its size, the last failure and its reason, and the state of the copy on another computer. **Back up now** asks the `backup` service for one; it answers within seconds, also with `QUOTIENT_BACKUP_ENABLED=false`. Only administrators (the permission to manage access) see this section, and the server refuses everyone else. It is in the web and desktop apps, not on Android.

## What is saved

| Volume | Content |
| --- | --- |
| `data` | Chats, project memory, settings, usage, pairings with other environments |
| `claude-home` | Provider logins |
| `sessions` | The model CLIs' own conversation histories |
| `fork-state` | The app's threads, attachments, worktrees and paired devices |
| `github` | The GitHub sign-in |
| `projects` | **Only with `QUOTIENT_BACKUP_INCLUDE_PROJECTS=true`.** It can be large, and most of it is on GitHub |

Left out: `scratch`, `gateway`, caches, the stored files of [project copies](06-delegation.md#workers-on-a-copy-of-the-project), and backups received from other computers (volume `received-backups`).

**Android signing key.** While projects are left out, each project's `.git/quotient-android-key` folder ([releases](18-releases.md)) is still added, to the **encrypted copy only**, under `android-keys/<project>/`. A restore does not write it back: unpack it with `tar -xzf <decrypted archive> android-keys` and move it into the project's `.git`. With `QUOTIENT_BACKUP_INCLUDE_PROJECTS=true` the folder is part of the projects like any other file, in the local backups too.

Each backup is a `quotient-backup-<time>.tar.gz` with a `manifest.json` (checksums and app version). SQLite databases are copied through SQLite, so they are whole even while in use. Other files are read while Quotient runs, so the archive is not one single instant. The state is mounted read-only. Files are mode `0600` in a `0700` folder.

## Settings

Environment variables, in `.env` or in your hosting panel:

| Variable | Default | |
| --- | --- | --- |
| `QUOTIENT_BACKUP_ENABLED` | `true` | `false` stops automatic backups |
| `QUOTIENT_BACKUP_INTERVAL_HOURS` | `24` | |
| `QUOTIENT_BACKUP_KEEP` | `7` | Older ones are removed after a new one succeeds |
| `QUOTIENT_BACKUP_INCLUDE_PROJECTS` | `false` | |
| `QUOTIENT_BACKUP_PATH` | the `backups` volume | An absolute folder of the server; the files go in `quotient/` inside it |

A failed backup keeps the older ones, writes `BACKUP FAILED` to the service's log, makes the service **unhealthy** and is tried again within the hour.

## The encrypted copy on another computer

Off until you choose a computer. Nothing is encrypted or sent before that.

1. [Pair](02-architecture.md) the computer with the server. It must run a Quotient core to receive: another server, or the desktop app with its local environment on.
2. **On that computer**, in its Quotient settings under **Backups**, turn on **Accept its backups** for the server.
3. On the server's settings, press **Back up to this computer** next to it.
4. Write down the **recovery code**. It is shown once. Without it the copies cannot be opened, and nothing can show it again.

After each backup the `backup` service makes a second, encrypted archive and the core sends it over the pairing's encrypted link. If the other computer is off or unreachable, it is sent when it is back; an interrupted transfer goes on where it stopped. A failure is tried again after a minute, then less often, up to every 30 minutes. Only the newest copy waits on the server.

The other computer keeps the **last 7** from each sender, at most 4 GB each (`QUOTIENT_RECEIVED_BACKUP_MAX_MB`), in its `received-backups` volume, under names it chooses itself. Copy them out there with:

```sh
docker compose cp orchestrator:/received-backups ./received-backups   # the desktop app's local environment: docker cp quotient-local-orchestrator-1:/received-backups ./received-backups
```

**Turn off** stops sending and forgets the key. Copies already on the other computer stay there and still open with their code. Turning it on again, for the same or another computer, makes a **new** code.

**Where the key is.** The server must encrypt every day without you, so it keeps the key made from the code in `data`, at `quotient/backup/offsite.json`, mode `0600`, and never the code itself. Whoever can read that file can open the copies; they can read the server's data anyway.

**Format.** Encrypted copies are `.qtbk` files: AES-256-GCM over 64 KiB chunks, with a new random salt (so a new key and new nonces) for every file, and the key derived from the 160-bit recovery code with HKDF-SHA-256. A wrong code, a cut file, or changed, moved, dropped or added chunks are refused.

### Restoring from an encrypted copy

All it needs is the file and the recovery code. The code is asked for, or read from `QUOTIENT_RECOVERY_CODE`; it is never an argument.

```sh
node dist/src/cli.js decrypt-backup backup-….qtbk backup.tar.gz    # any computer with this repository built (npm run build)
```

The result is an ordinary archive: restore it as below. On a server without the repository, copy the `.qtbk` file into the backups folder and run:

```sh
docker compose run --rm --entrypoint node restore dist/src/cli.js decrypt-backup /backups/quotient/backup-….qtbk /backups/quotient/quotient-backup-restored.tar.gz
```

## The desktop app's own data

The desktop app backs up its own data folder (`~/.quotient/t3`), with the databases that the built-in server of older versions left there, into `backups/` inside it: once a day, keeping 7, without Docker. If the computer was off, it catches up a few minutes after the app starts. Databases are copied through SQLite, so the app can stay open.

Left out: `backups`, `caches`, `runtime`, `tools`, logs, speech models, the built-in browser's files, the local environment's files, and **`worktrees`** (project checkouts, including uncommitted work in them). The files are not encrypted and never leave the computer. It does not show in the app; a failure is written to `backups/status.json` and the app's output.

To restore, quit the app and unpack the archive: `tar -xzf quotient-backup-….tar.gz` gives a `desktop/` folder with the data.

This does not cover the [local environment](02-architecture.md)'s Docker volumes, which have no backup.

## Plain Docker

```sh
docker compose exec backup node dist/src/cli.js backup now     # one now
docker compose cp backup:/backups/quotient ./quotient-backups  # copy them out, then off this machine
```

Restore:

```sh
docker compose stop                                             # everything, backup included
docker compose run --rm --build restore list
docker compose run --rm restore quotient-backup-….tar.gz --yes
docker compose up --detach
```

## With a hosting panel

Run these on the server over SSH. They reuse the backup container's volumes, so you do not need to know the names the panel gave them.

```sh
docker ps --all --filter label=com.docker.compose.service=backup --format '{{.Names}}'
backup=…            # the name shown for your Quotient
project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$backup")
docker cp "$backup:/backups/quotient" ./quotient-backups        # copy them out
```

Restore. Use `docker stop`, not the panel's **Stop** button, which may remove the container these commands need:

```sh
containers=$(docker ps --quiet --filter "label=com.docker.compose.project=$project")
image=$(docker inspect --format '{{.Image}}' "$backup")
docker stop $containers
restore() {
  docker run --rm --network none --read-only --tmpfs /tmp --cap-drop ALL \
    --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add FSETID \
    --security-opt no-new-privileges --volumes-from "$backup:rw" "$image" node dist/src/cli.js restore "$@"
}
restore list
restore quotient-backup-….tar.gz --yes
docker start $containers
```

## A new server

Deploy Quotient once, stop it, copy the archive in, then restore as above:

```sh
docker cp quotient-backup-….tar.gz "$backup:/backups/quotient/"      # plain Docker: docker compose cp … backup:/backups/quotient/
```

## What restore does

It first checks the whole archive: checksums, and no path or link that leaves its volume. It refuses while Quotient seems to be running (after a crash, wait two minutes) and without `--yes`. The current content of each restored volume is set aside inside that volume and removed only when everything is back, so it needs the free space for both. If something fails, the previous state returns. If the restore is killed, run it again: it undoes the half-done one first.

## Limits

- The backups on the server are not encrypted; only the copy sent to another computer is. Its success does not change the `backup` service's health: check it in the app.
- A paired computer you send to could delete or withhold the copies. The server could also push newer ones until the old ones are rotated out.
- A core with a `data_dir` other than `/data/quotient` must point `QUOTIENT_BACKUP_CONTROL` of the `backup` service at `<data_dir>/backup`.
- A server started without Compose has no `backup` service, so the app says none is running.
- Restore with the same or a newer Quotient version. An older one may not read newer databases.
- Links that lead outside their volume are left out and listed in the manifest. This can affect virtual environments inside `projects`.
- Hard links come back as separate files. Extended attributes and ACLs are not saved.
- A database that is damaged in `data` or `fork-state` fails the backup. Elsewhere it is copied as it is, with a warning.
- The archive is checked for damage, not signed: restore only archives you trust.
