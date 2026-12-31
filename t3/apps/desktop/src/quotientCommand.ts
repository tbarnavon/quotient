// oxlint-disable effecttsgo/node-builtin-import -- The terminal command starts here, on Node alone.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { runTerminalCommand } from "./app/DesktopTerminalCommand.ts";

// The packaged app's package.json, two folders above apps/desktop.
const { version } = JSON.parse(
  NodeFS.readFileSync(NodePath.join(__dirname, "../../../package.json"), "utf8"),
);

void runTerminalCommand({
  args: process.argv.slice(2),
  app: process.env.QUOTIENT_APP || process.execPath,
  version,
  env: process.env,
  cwd: process.cwd(),
  home: NodeOS.homedir(),
  tempDir: NodeOS.tmpdir(),
  platform: process.platform,
  userId: process.getuid?.(),
  out: (text) => process.stdout.write(`${text}\n`),
  error: (text) => process.stderr.write(`${text}\n`),
}).then((code) => {
  process.exitCode = code;
});
