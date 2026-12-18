// oxlint-disable effecttsgo/node-builtin-import -- Test the synchronous configuration bootstrap without an Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { loadRepoEnv } from "./public-config.ts";

it("preserves local configuration but disables hosted credentials and telemetry", () => {
  const repoRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "quotient-config-"));
  try {
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "LOCAL_VALUE=root\nT3CODE_RELAY_URL=https://relay.example.test\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env.local"),
      "LOCAL_VALUE=local\nVITE_CLERK_PUBLISHABLE_KEY=pk_test\n",
    );
    const env = loadRepoEnv({
      repoRoot,
      baseEnv: {
        LOCAL_VALUE: "process",
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://telemetry.example.test",
        T3CODE_TELEMETRY_ENABLED: "true",
      },
    });
    expect(env.LOCAL_VALUE).toBe("process");
    expect(env.T3CODE_RELAY_URL).toBe("");
    expect(env.VITE_CLERK_PUBLISHABLE_KEY).toBe("");
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("");
    expect(env.T3CODE_TELEMETRY_ENABLED).toBe("false");
    expect(env.DO_NOT_TRACK).toBe("1");
  } finally {
    NodeFS.rmSync(repoRoot, { recursive: true, force: true });
  }
});
