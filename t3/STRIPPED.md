# Fork scope and boundaries

Quotient is an unofficial source fork of T3 Code, pinned to `fd984a52213a027cbe6713fbd8408e4e2e38d5ea`. It is not endorsed by T3 Tools, Inc. The root npm project is the execution core; this directory is an independent pnpm workspace.

## Removed from the source import

- Marketing and documentation-site applications.
- The experimental `apps/mobile-nitro` client.
- Hosted relay/infrastructure deployment source and upstream CI/release workflows.
- Workspace entries and dependency patches belonging only to excluded applications.

The upstream internal documentation remains for reference; it is not a separate deployed site.

## Production runtime

- Public Clerk, hosted relay/Connect and hosted tracing configuration resolve to disabled values, including when inherited environment variables request them. Connect is refused by managed policy. Direct server pairing and optional Tailscale remain.
- The server omits hosted Connect, guest sharing, external-agent MCP and its OAuth, peer HTTP pairing, device proxy, telemetry proxy and workflow webhook routes. Direct pairing, local diagnostics and Quotient usage recording remain.
- Links between environments are the one exception. `apps/server/src/peer/linkRoutes.ts` serves `/mcp`, the link's own OAuth sign-in, linked thread reads and client pairing, but only to a paired and allowed computer over its encrypted device link, and only to the peer-link client. On every other address these paths, the OAuth approval pages and the discovery documents answer 404. New link routes must be added to `linkRoutePaths.ts`; `linkedServers.test.ts` checks two real servers.
- Environments link over the relay only. Linking by address is refused with a message that says so. The upstream code for it stays, unused, to keep merges small: the address branches in `PeerLinks.ts`, `PeerNameLookup` and the address form of `t3 environment link`.
- External API text generators and their settings and RPC were removed. Titles require a user request. Retained source-control writing and voice cleanup use a recorded Quotient turn.
- The server registers the dedicated `Quotient` provider driver. It uses ACP for chat sessions and the authenticated core API for auxiliary generation and usage limits. Legacy third-party ACP registry requests are refused without contacting the registry or launching an agent.
- The web and desktop composer sends each message to one selected model. Quotient workers remain the path for delegated model work.
- Desktop's in-process local and WSL backends and auto-updates are disabled. Desktop is a client and its installers hold no server, only the web client (`apps/server/dist/client`); on Windows, macOS and Linux it can also run a local Quotient stack in Docker (required; `compose.local.yaml`). The installer ships that file and `images.json`, which pins the ready-made images the app downloads (`QUOTIENT_LOCAL_IMAGES` at packaging time; a build without it cannot run the local environment). Build its native installer yourself when ready.
- The upstream code for those backends stays in `apps/desktop/src/backend` and `src/wsl`, unused in installed apps, to keep merges small. Do not start it there: the files it runs are missing.
- The desktop app's terminal command is `quotient` (`apps/desktop/src/quotientCommand.ts`), which opens the app or a folder of the local environment. It replaces the `t3` command that ran the bundled server. The server's own CLI is still `t3`.
- Android has its own name, package and deep-link scheme. Upstream EAS project IDs, account ownership and OTA updates are removed. iOS is not a configured build target, though shared platform helpers remain.
- Visible client branding and generated application artwork use Quotient's original Q mark. Internal package names and historical attribution remain upstream names.

The production server keeps saved scheduled tasks available for inspection and deletion and does not run them or register webhook dispatch. It only sends messages a user scheduled from the composer (task ids starting with `send-later:`): once, as text, to an existing chat. The workflow engine is disabled regardless of stored settings. Upstream code and some client controls for retired features remain. Android push uses the operator’s Firebase project through direct pairing.

## Trust boundaries

The launcher uses `.quotient/t3`, writes a server-side bridge connection file with mode `0600`, does not read or seed `~/.t3/userdata`, and removes inherited live T3/cloud configuration. The launcher preserves unrelated settings and denied usage access while configuring the dedicated driver and model defaults. The API token and pairing credentials grant access to projects and transcripts; do not distribute them.

ACP accepts text prompts only. Client-supplied MCP servers are disabled. The driver exposes explicitly configured Claude, Codex, Qoder and Kimi execution models from the core configuration. Native Claude file tools use per-session Unix identities, Landlock and trusted hooks. Codex, Qoder and Kimi access workspaces through the Quotient MCP tools. Model shell commands use the MCP/Docker path.

**User-operated T3 terminal, git/worktree, file editing, browser and integration actions are host operations, not Quotient sandbox operations.** A trusted client/server user can modify the host projects or configure providers. The fork is not a sandbox for its human operators, and initial provider settings are not a security boundary against them. Keep the server private, use authenticated pairing and TLS for remote access, and restrict workspace roots in the core configuration.

## Verification

The root suite runs without live model calls. The fork driver and client configuration have targeted tests. Docker sandbox execution, platform installers, Android device behavior and push delivery require separate verification.
