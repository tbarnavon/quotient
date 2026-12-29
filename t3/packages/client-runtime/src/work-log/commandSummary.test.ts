import { describe, expect, it } from "vite-plus/test";
import { mSource } from "gt-i18n";

import { summarizeShellCommand } from "./commandSummary.ts";
import { commandStatusLabel, workEntryCommandDescription } from "./presentation.ts";

const done = (command: string) => {
  const found = summarizeShellCommand(command);
  return found ? mSource(found.done) : null;
};

describe("summarizeShellCommand", () => {
  it.each([
    ["git status --short", "Checked git status"],
    ['git commit -m "fix: x"', "Committed changes"],
    ["git -C t3 --no-pager log --oneline", "Viewed git history"],
    ["git diff --check", "Viewed changes"],
    ['git grep -n "Ran command" -- src', "Searched for “Ran command”"],
    ["grep -rn -A 3 needle src", "Searched for “needle”"],
    ["rg --files src", "Listed files"],
    ["cat src/file.ts", "Read file.ts"],
    ["sed -n '1,20p' a/file.ts", "Read file.ts"],
    ["head -n 5 a/file.ts 2>/dev/null", "Read file.ts"],
    ["cat a.ts b.ts", "Read files"],
    ["ls -la src", "Listed files"],
    ["find . -name '*.ts'", "Looked for files"],
    ["pnpm test", "Ran tests"],
    ["npm run test:unit", "Ran tests"],
    ["npx vitest run", "Ran tests"],
    ["vp test run src/a.test.ts", "Ran tests"],
    ["node --test", "Ran tests"],
    ["npx tsc --noEmit", "Checked types"],
    ["pnpm run typecheck", "Checked types"],
    ["npm run build", "Built the project"],
    ["pnpm lint", "Ran linter"],
    ["npm ci", "Installed dependencies"],
    ["mkdir -p a/b", "Created a folder"],
    ["rm -rf dist", "Removed files"],
    [
      "curl -sH 'Authorization: Bearer abc' https://user:pw@api.example.com/v1?token=abc",
      "Requested api.example.com",
    ],
  ])("names %s", (command, expected) => {
    expect(done(command)).toBe(expected);
  });

  it.each([
    ["cd t3 && git status", "Checked git status"],
    ["cd t3; git status | head", "Checked git status"],
    ["CI=1 timeout 60 pnpm test > /dev/null 2>&1", "Ran tests"],
    ["sudo -u root rm x", "Removed files"],
    ["bash -lc 'cd a && git status'", "Checked git status"],
    ["cd a && timeout 5 bash -c 'cat x.ts'", "Read x.ts"],
    ["set -e\n# look\necho ---\ngit log; rm x", "Viewed git history"],
  ])("looks past the setup of %s", (command, expected) => {
    expect(done(command)).toBe(expected);
  });

  it.each([
    "sed -i s/a/b/ file.ts",
    "git stash drop",
    "git checkout -- file.ts",
    "git push origin --delete main",
    "cat > file.ts <<'EOF'\ngit status\nEOF",
    "echo hi > file.ts",
    "find . -name x -delete",
    "eslint --fix .",
    "tsc -b",
    "for f in *; do cat $f; done",
    "frobnicate --all && git status",
    "",
  ])("does not guess about %s", (command) => {
    expect(done(command)).toBeNull();
  });

  it("keeps possible secrets out of the title", () => {
    expect(done("grep ghp_abcdefgh src")).toBe("Searched files");
    expect(done("API_TOKEN=abc123 git status")).toBe("Checked git status");
    expect(done("curl $URL")).toBe("Sent a web request");
  });
});

describe("command row labels", () => {
  it("claims no result for a call that did not succeed, and names unknown programs", () => {
    expect(commandStatusLabel("git commit", "completed")).toBe("Committed changes");
    expect(commandStatusLabel("git commit", "failed")).toBe("Failed · Commit changes");
    expect(commandStatusLabel("git commit", "inProgress")).toBe("Running · Commit changes");
    expect(commandStatusLabel("make all", "completed")).toBe("Ran make");
    expect(commandStatusLabel("", "completed")).toBeNull();
  });

  const stored = (input: unknown, toolName = "Ran command") => ({
    structuredPayload: { type: "dynamic_tool", toolName, input, status: "completed" },
    toolLifecycleStatus: "completed",
  });
  const label = (entry: ReturnType<typeof stored>) =>
    workEntryCommandDescription(entry as never, mSource);

  it("titles a command row with its description", () => {
    const entry = {
      structuredPayload: { type: "command_execution", input: "git status", description: "Look" },
      toolLifecycleStatus: "inProgress",
    };
    expect(workEntryCommandDescription(entry as never, mSource)).toBe("Running · Look");
  });

  it("titles a command stored as a plain tool call", () => {
    expect(label(stored({ command: "git status", description: "Look around" }))).toBe(
      "Look around",
    );
    expect(label(stored({ command: "git status" }))).toBe("Checked git status");
    expect(label(stored({ command: "make" }))).toBe("Ran make");
    expect(label(stored({}))).toBeUndefined();
    expect(label(stored({ command: "git status" }, "Report progress"))).toBeUndefined();
  });
});
