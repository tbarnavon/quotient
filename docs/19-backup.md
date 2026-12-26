# 19 — Backup and restore

The `backup` service in [compose.yaml](../compose.yaml) saves the server's state once a day and keeps the last 7 backups. It is on by default.

**A backup on the same server does not protect you against losing the server. Copy the files to another machine.** They contain your logins and are not encrypted, so keep the copies private.

## What is saved

| Volume | Content |
| --- | --- |
| `data` | Chats, project memory, settings, usage, pairings with other environments |
| `claude-home` | Provider logins |
| `sessions` | The model CLIs' own conversation histories |
| `fork-state` | The app's threads, attachments, worktrees and paired devices |
| `github` | The GitHub sign-in |
| `projects` | **Only with `QUOTIENT_BACKUP_INCLUDE_PROJECTS=true`.** It can be large, and most of it is on GitHub |

Left out: `scratch`, `gateway` and caches.

Each backup is a `quotient-backup-<time>.tar.gz` with a `manifest.json` (checksums and app version). SQLite databases are copied through SQLite, so they are whole even while in use. Other files are read while Quotient runs, so the archive is not one single instant. The state is mounted read-only. Files are mode `0600` in a `0700` folder.

## Settings

Environment variables, in `.env` or in Coolify:

| Variable | Default | |
| --- | --- | --- |
| `QUOTIENT_BACKUP_ENABLED` | `true` | `false` stops automatic backups |
| `QUOTIENT_BACKUP_INTERVAL_HOURS` | `24` | |
| `QUOTIENT_BACKUP_KEEP` | `7` | Older ones are removed after a new one succeeds |
| `QUOTIENT_BACKUP_INCLUDE_PROJECTS` | `false` | |
| `QUOTIENT_BACKUP_PATH` | the `backups` volume | An absolute folder of the server; the files go in `quotient/` inside it |

A failed backup keeps the older ones, writes `BACKUP FAILED` to the service's log, makes the service **unhealthy** and is tried again within the hour.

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

## Coolify

Run these on the server over SSH. They reuse the backup container's volumes, so you do not need to know the names Coolify gave them.

```sh
docker ps --all --filter label=com.docker.compose.service=backup --format '{{.Names}}'
backup=…            # the name shown for your Quotient
project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$backup")
docker cp "$backup:/backups/quotient" ./quotient-backups        # copy them out
```

Restore. Use `docker stop`, not Coolify's **Stop** button, which may remove the container these commands need:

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

- No encryption and no upload to another machine; that is yours to set up.
- Restore with the same or a newer Quotient version. An older one may not read newer databases.
- Links that lead outside their volume are left out and listed in the manifest. This can affect virtual environments inside `projects`.
- Hard links come back as separate files. Extended attributes and ACLs are not saved.
- A database that is damaged in `data` or `fork-state` fails the backup. Elsewhere it is copied as it is, with a warning.
- The archive is checked for damage, not signed: restore only archives you trust.
