// oxlint-disable effecttsgo/node-builtin-import -- Configuration must load synchronously before the Effect runtime starts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

type Environment = Readonly<Record<string, string | undefined>>;
const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");
export function loadRepoEnv({
  baseEnv = process.env,
  repoRoot = REPO_ROOT,
}: { readonly baseEnv?: Environment; readonly repoRoot?: string } = {}): Record<
  string,
  string | undefined
> {
  const env = {
    ...readEnvFile(NodePath.join(repoRoot, ".env")),
    ...readEnvFile(NodePath.join(repoRoot, ".env.local")),
    ...baseEnv,
  };
  for (const key of Object.keys(env)) {
    if (
      /^(T3CODE_(CLERK|RELAY|HOSTED|OTLP|MOBILE_OTLP)|VITE_(CLERK|T3CODE_RELAY|RELAY_OTLP|HOSTED)|EXPO_PUBLIC_(CLERK|OTLP)|OTEL_)/.test(
        key,
      )
    )
      env[key] = "";
  }
  env.T3CODE_TELEMETRY_ENABLED = "false";
  env.DO_NOT_TRACK = "1";
  return env;
}
function readEnvFile(path: string): Record<string, string | undefined> {
  return NodeFS.existsSync(path) ? NodeUtil.parseEnv(NodeFS.readFileSync(path, "utf8")) : {};
}
