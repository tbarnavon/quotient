# Open questions & decisions

[← Roadmap](12-roadmap.md) · [Index](../README.md)

---

- Subscriptions: **Claude Pro today, ChatGPT Plus soon.**
- Default orchestrator on Claude Pro (Opus always vs. **Sonnet, escalating to Opus**): **decided by the eval set**, Opus until then. Also verify Opus 5.5 availability/limits in Claude Code on Pro.
- Host: any Linux machine with Docker (location doesn't matter). Size it for one orchestrator + a few light sandboxes.
- Which capabilities are actually available in each CLI (image gen, vision)?
- Does Qoder CLI expose token usage?
- Sandbox image: usage is broad (code, research, images, everything), so start with **one general-purpose image** (common languages, build tools, media tools) and let chats install extras inside their sandbox. Split into specialised images only if it gets too big.
- Quota: **automatic, pull + push** (see [Quota awareness](08-usage-and-quota.md#quota-awareness-pull--push)). To check: what each CLI's usage command actually exposes in headless mode.
- Switch threshold set to **90%**: little headroom for direct use outside the orchestrator, and quota estimates are approximate, so watch for limits being hit early; lower it if that happens.
- Mobile: **Android only** (signed APK, own app ID). No iOS build, no Apple developer account.
- Desktop: **Linux and Windows** builds only (no macOS).
- Open-sourcing: **MIT license** (decided; T3 Code's copyright notice kept), project name **Quotient** (decided; npm `quotient` is taken and the name is common, so the npm package / CLI may need a variant like `quotient-ai`; check for existing trademarks in software), and a clear note that each user is responsible for their providers' terms of service.

---

[← Roadmap](12-roadmap.md) · [Index](../README.md)
