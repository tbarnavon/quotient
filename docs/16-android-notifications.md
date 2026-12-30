# Android notifications

[← Prompting tab](15-prompting.md) · [Index](../README.md)

---

The phone gets an alert when a run needs approval, finishes or is blocked, and when a quota that needs a manual resume resets. It is off until you set it up. Not yet tested on a real device.

## Use a push relay

With a maintainer-published APK built for a relay, set `QUOTIENT_PUSH_RELAY_URL` in your server's Compose `.env` to the same HTTPS URL and restart the client service with `docker compose up --detach client`. In the app, open **Settings → Notifications**, switch on the environment, and allow notifications. This setup needs Google Play services on the phone and uses the relay operator's Firebase project. The same relay URL also serves [Devices](02-architecture.md) pairing unless `QUOTIENT_LINK_RELAY_URL` names another; pairing by QR code needs no Google services.

No hosted relay exists yet. To run your own relay, configure its Firebase project and build the APK with that project's `google-services.json`. Set the Android workflow's repository variable `QUOTIENT_PUSH_RELAY_URL` to the relay URL, or set that environment variable when building locally.

The paired server queues alerts and encrypts the event kind and routing IDs for the phone. The relay forwards ciphertext through Firebase Cloud Messaging (FCM). The phone supplies the notification text and opens the thread over its paired connection. Prompts, replies, and project names stay within the paired environment. Alerts expire after 5 minutes for an approval, 15 minutes for a finished or blocked run, and an hour for a quota reset or usage alert.

A usage alert is sent when a subscription's quota window reaches 80 %, and again at 95 %, once each until the window drops back. It carries the provider, the kind of limit and the percent, and opens the Usage page. It needs usage access for the Quotient provider and an app built with this feature; older apps ignore it.

## Answer from the notification

With an app built with this feature, a finished or blocked run has a **Reply** button; the reply waits its turn like any queued message. A request for approval shows what is asked, with **Allow** and **Deny**.

- The phone asks the server itself for that text, at the address the app uses to reach it. Neither the relay nor Google can read it or the answer. If the phone cannot reach the server at that moment (for example a home network without VPN), the alert still arrives, without details or approval buttons.
- **Allow** is missing when a notification cannot say everything that would be approved: a request longer than 1,000 characters, one with a warning, or one that grants full access. Open the app for those.
- The phone must be unlocked to answer.
- Over plain `http://`, the text and the answer cross the network unencrypted, as they do in the app.

Each answer is signed with a key that the phone and server share for this purpose only, replaced each time the app registers. The server refuses answers older than 5 minutes, answers to a request that is no longer open, and any answer once the phone is unpaired.

## Alternative: Use your own Firebase project directly

If the relay addresses do not match or no relay is configured, the app can register directly with a server that has an FCM service-account key. Google receives the event kind and routing IDs on this route, and the provider, limit and percent of a usage alert.

**1. Firebase project.** In the [Firebase console](https://console.firebase.google.com/), create a project (Analytics is not needed). Add an Android app with the package name `dev.quotient.app` and download `google-services.json`.

**2. Build the app with it.** Save the file's content as a GitHub Actions secret, then run the **Android client** workflow and install its APK. (The published builds in [18](18-releases.md) use the same secret, and only those update themselves.)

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

The mount is in `compose.override.yaml`, which `docker compose` loads by itself. A hosting panel that reads only `compose.yaml` does not load it, so use the relay there.

Only the `client` service mounts it, read-only. Sandboxes and the orchestrator never see it.

**4. Turn it on.** In the app, open **Settings → Notifications** and switch on the environment. Android asks for permission.

## If it does not work

| The app or log says | Cause |
|---|---|
| Private Android push is unavailable in this build | The APK was built without `google-services.json` |
| Private push is unavailable on this server | The relay URL does not match the APK and the server has no readable FCM key |
| `Could not load private Android push credentials` in the `client` log | The file is not a service-account key |
| Compose says the bind source path does not exist | The path in `QUOTIENT_FCM_KEY_FILE` is wrong |
| An approval alert has no buttons | The phone could not reach the server, or the request has to be read in the app |
| Switched on, but nothing arrives | The two files are from different projects, or the phone has no Google Play services |

To replace a leaked key, delete it under the service account, create a new one and restart the `client` service.

---

[← Prompting tab](15-prompting.md) · [Index](../README.md)
