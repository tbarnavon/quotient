# Open questions & decisions

[← Roadmap](12-roadmap.md) · [Index](../README.md) · [Model cheat sheet →](14-model-cheat-sheet.md)

---

- Subscriptions: **Claude Pro today, ChatGPT Plus soon.**
- Default orchestrator on Claude Pro (Opus always vs. **Sonnet, escalating to Opus**): **decided by the eval set**, Opus until then.
  - *Checked 2026-12-18:* Opus 5.5 is included in Pro and is Claude Code's default model on Pro since v2.1.280 (`opus` alias, default effort `medium`). The 5-hour and weekly limits are shared between claude.ai and Claude Code. There is no official Opus/Sonnet quota ratio (docs only say Opus uses more), so measure it in usage.db. There is no automatic usage-based fallback from Opus to Sonnet; `--fallback-model` only applies when a model is overloaded. Sources: [model config](https://code.claude.com/docs/en/model-config), [Pro/Max usage](https://support.claude.com/en/articles/11145838-using-claude-code-with-your-pro-or-max-plan).
- Host: any Linux machine with Docker (location doesn't matter). Size it for one orchestrator + a few light sandboxes.
- Which capabilities are actually available in each CLI (image gen, vision)? Tracked per model on the [model cheat sheet](14-model-cheat-sheet.md).
- **Qoder/Kimi subscription lookup, checked 2026-12-18:** Qoder CLI 1.2.0's `status -o json` reports login but not quota; native `/usage` reports plan and add-on credits. Quotient reads that view through a bounded Linux PTY without submitting a model prompt. Native statusline credits were found in the CLI source but did not emit during testing, so that route is not used. Per-turn Qoder token accounting remains unimplemented.
  - Kimi Code 2.9.0's official `web --json --host 127.0.0.1 --port 0` emits an ephemeral local bearer token and exposes `/api/v1/oauth/usage`. Quotient reads that native endpoint, not cloud OAuth credentials. Kimi K3 uses account-level subscription windows; reported five-hour, weekly and monthly windows are preserved when present, not invented when absent.
  - `usage --provider qoder|kimi` performs authenticated, cached lookup and persists successful quota/credit observations. This adds neither model execution nor MCP tools; the broader repository-doc corrections remain in progress: native file isolation and per-conversation/capped worker execution are implemented, while Docker validation, the dedicated fork driver, source-level stripping and FCM remain pending.
- Sandbox image: usage is broad (code, research, images, everything), so start with **one general-purpose image** (common languages, build tools, media tools) and let chats install extras per project with `install_packages` (user-approved). Split into specialised images only if it gets too big.
- Quota: **automatic, pull + push** (see [Quota awareness](08-usage-and-quota.md#quota-awareness-pull--push)). To check: what each CLI's usage command actually exposes in headless mode.
  - *Claude Code, checked 2026-12-18:*
    - **stream-json `rate_limit_event`** (official): `status` (`allowed` / `allowed_warning` / `rejected`), `resetsAt`, `rateLimitType` (`five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, `overage`) and an optional `utilization`. In practice `utilization` is often missing; a request to add it in headless mode was closed "not planned" ([#77018](https://github.com/anthropics/claude-code/issues/77018)). Units vary (seconds or ms, fraction or %), so parse defensively.
    - **Statusline JSON** (official): `rate_limits.five_hour/seven_day.used_percentage` + `resets_at`. It is the most precise source, but it's unclear whether it runs under `-p`. Spike to test.
    - **`/api/oauth/usage`** (undocumented, used by community tools): returns `five_hour` and `seven_day` utilization from the CLI's OAuth token. Use it only as a fallback, since it may break.
    - **`-p --output-format json`:** gives tokens and `total_cost_usd` (an estimate, not quota). Rate-limit failures give `is_error: true` with `subtype: "success"`, so always check `is_error`.
    - **Limit hit:** `rate_limit_event` with `status: "rejected"` + `resetsAt`. `-p` runs don't wait for the reset.
    - **Plan:** use real percentages when available (statusline, then rate_limit_event, then oauth/usage), and fall back to the token→quota estimate. Sources: [headless](https://code.claude.com/docs/en/headless), [SDK rate-limit event](https://code.claude.com/docs/en/agent-sdk/typescript#sdkratelimitevent), [statusline](https://code.claude.com/docs/en/statusline#rate-limit-usage).
- Switch threshold set to **90%**: little headroom for direct use outside the orchestrator, and quota estimates are approximate, so watch for limits being hit early; lower it if that happens.
- Mobile: **Android only** (signed APK, own app ID). No iOS build, no Apple developer account.
- Desktop: **Linux, Windows and macOS.** Without a paid Apple developer account the macOS build is unsigned and not notarized: Gatekeeper blocks it on first launch (allow it in System Settings → Privacy & Security, or `xattr -d com.apple.quarantine`), and auto-update may need a manual step. Fine for personal use; revisit if others use it.
- Android push uses **FCM through the operator’s Firebase project**. UnifiedPush or ntfy remain possible for users who want a Google-free option. [Push notifications](02-architecture.md#push-notifications)
- **Name conflict found (2026-12-18), name to reconsider:** Quotient AI (getquotient.ai, LLM evaluation and monitoring) ships a CLI, a Claude Code plugin and the `quotientai` packages on npm/PyPI. Live QUOTIENT trademarks exist in classes 9/42 (not verified on USPTO). `quotient-ai` / `quotient-cli` are free on npm, but the brand overlap remains.
- Open-sourcing: **MIT license** (decided; T3 Code's copyright notice kept), project name **Quotient** (decided; npm `quotient` is taken and the name is common, so the npm package / CLI may need a variant like `quotient-ai`; check for existing trademarks in software), and a clear note that each user is responsible for their providers' terms of service.

---

[← Roadmap](12-roadmap.md) · [Index](../README.md) · [Model cheat sheet →](14-model-cheat-sheet.md)
