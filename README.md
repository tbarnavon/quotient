<div align="center">
  <img src="./t3/assets/quotient.svg" alt="Quotient logo" width="96">
  <h1>Quotient</h1>
  <p><strong>Early access</strong> · Most features are unfinished or still untested.</p>
</div>

Backing up the server: [Server backups](docs/19-backup.md).

Saving tokens, research and options: [Token optimisation](docs/20-token-optimisation/README.md).

## Downloads from sandboxes

Sandboxes have no network. The `gateway` service (`quotient gateway`) can let them download packages from the sources and domains you allow, in Settings or when a model asks with `request_network`; nothing is allowed by default, and nothing can be uploaded. Details: [Execution model](docs/04-execution-model.md#network-access) and [Security](docs/10-security.md).

The compose files already include it, and the desktop app's local stack starts it only when it is needed (a `quotient.yaml` of your own needs `gateway: { directory: /gateway }`), and it needs no token: only the spawner controls it, over a Unix socket in the `gateway` volume. To run without it, remove the `gateway` service and the `gateway:` key from the configuration. When running the spawner on the host, set `gateway.directory` to a short absolute path (58 characters at most) and run `quotient gateway` as the same user.

## Interactive replies

See [Native forms in chat](docs/17-native-forms.md) for the A2UI subset and safety limits.
