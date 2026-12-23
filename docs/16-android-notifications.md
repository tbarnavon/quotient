# Android notifications

[← Prompting tab](15-prompting.md) · [Index](../README.md)

---

The phone gets an alert when a run needs approval, finishes or is blocked, and when a quota that needs a manual resume resets. It is off until you set it up. Not yet tested on a real device.

## How it works

1. The app asks Google for a device token and gives it to the paired server.
2. The server watches its own events and queues an alert, which survives a restart.
3. It sends the alert through Firebase Cloud Messaging (FCM), in your own Firebase project.
4. The app shows its own text and opens the thread over its normal connection.

Google sees the kind of alert and the thread, environment and request IDs. It never sees prompts, replies or project names. An alert is dropped when it is no longer useful: 5 minutes for an approval, 15 for a finished or blocked run, an hour for a quota reset. Unpairing a device stops its alerts.

Two files connect the pieces, both from the same Firebase project:

| File | Used by | Secret? |
|---|---|---|
| `google-services.json` | The Android build | No, it ships inside the APK |
| Service-account key | The server | **Yes**, it can send messages in your project |

## Setup

**1. Firebase project.** In the [Firebase console](https://console.firebase.google.com/), create a project (Analytics is not needed). Add an Android app with the package name `dev.quotient.app` and download `google-services.json`.

**2. Build the app with it.** Save the file's content as a GitHub Actions secret, then run the **Android client** workflow and install its APK:

```sh
gh secret set QUOTIENT_GOOGLE_SERVICES_JSON < google-services.json
gh workflow run client-android.yml
```

For a local build, set `QUOTIENT_ANDROID_GOOGLE_SERVICES_FILE` to the file's absolute path before `expo prebuild`.

**3. Key for the server.** In the Google Cloud console of the same project, open **IAM & Admin → Service accounts**. Create an account with only the role **Firebase Cloud Messaging API Admin** (`roles/firebasecloudmessaging.admin`), then add a JSON key. Firebase's own **Generate new private key** button also works, but that key can do much more in the project.

Put the key on the Docker host, outside any project folder, and give its path to Compose in `.env`:

```sh
sudo install -D -m 600 key.json /etc/quotient/fcm.json
echo 'QUOTIENT_FCM_KEY_FILE=/etc/quotient/fcm.json' >> .env
docker compose up --detach client
```

Only the `client` service mounts it, read-only. Sandboxes and the orchestrator never see it.

**4. Turn it on.** In the app, open **Settings → Notifications** and switch on the environment. Android asks for permission.

## If it does not work

| The app or log says | Cause |
|---|---|
| Private Android push is unavailable in this build | The APK was built without `google-services.json` |
| Private push is unavailable on this server | `QUOTIENT_FCM_KEY_FILE` is not set, or the key cannot be read |
| `Could not load private Android push credentials` in the `client` log | The file is not a service-account key |
| Compose says the bind source path does not exist | The path in `QUOTIENT_FCM_KEY_FILE` is wrong |
| Switched on, but nothing arrives | The two files are from different projects, or the phone has no Google Play services |

To replace a leaked key, delete it under the service account, create a new one and restart the `client` service.

---

[← Prompting tab](15-prompting.md) · [Index](../README.md)
