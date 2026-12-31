// oxlint-disable effecttsgo/node-builtin-import -- Tests use Node's glob matcher to verify electron-builder exclusions.
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { createPackageWithOptions } from "@electron/asar";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as FileSystem from "effect/FileSystem";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import desktopPackageJson from "../apps/desktop/package.json" with { type: "json" };
import {
  buildDesktopBundles,
  BuildCommandFailedError,
  readWorkspaceConfig,
  createBuildConfig,
  linkDebianCommand,
  LINUX_COMMAND_RESOURCE,
  LINUX_REQUIRED_RESOURCE_EXECUTABLES,
  PackagedAppInvalidError,
  pruneOnnxBindings,
  renderMacPasskeyEntitlements,
  resolveDesktopRuntimeDependencies,
  resolveMacFileExclusions,
  resolveMacWebAuthnEntitlements,
  resolveMacPasskeySigningConfiguration,
  stageDebianScripts,
  StagePackageMutationOutsideStageError,
  validateLinuxPackagedPayload,
  validateMacPackagedPayload,
  validateWindowsPackagedPayload,
  WindowsPackagedPayloadValidationError,
  writeLocalStackVersion,
} from "./build-desktop-artifact.ts";
import {
  ReleasePackageManifestError,
  releasePackageFiles,
} from "./update-release-package-versions.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const elfHeader = (machine: number) => {
  const header = new Uint8Array(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  header[16] = 3;
  header[18] = machine & 0xff;
  header[19] = machine >> 8;
  return header;
};
const ELF_MACHINE_X64 = 0x3e;
const ELF_MACHINE_AARCH64 = 0xb7;

const APP_RESOURCES = {
  win: "win-unpacked/resources",
  mac: "mac-arm64/Quotient.app/Contents/Resources",
  linux: "linux-unpacked/resources",
} as const;

/** A packaged app as electron-builder leaves it, with one native module unpacked beside app.asar. */
const makePackagedAppFixture = Effect.fn("test.makePackagedAppFixture")(function* (
  platform: keyof typeof APP_RESOURCES,
  options: { readonly omit?: string; readonly nativeElfMachine?: number } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-payload-test-" });
  const files = {
    "apps/desktop/dist-electron/boot.cjs": "",
    "apps/desktop/dist-electron/quotientCommand.cjs": "",
    "apps/server/dist/client/index.html": "",
    "node_modules/native/addon.node": elfHeader(options.nativeElfMachine ?? ELF_MACHINE_X64),
  };
  const sourceDir = path.join(tempDir, "app-source");
  for (const [file, contents] of Object.entries(files)) {
    if (file === options.omit) continue;
    const filePath = path.join(sourceDir, file);
    yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
    yield* fs.writeFile(
      filePath,
      typeof contents === "string" ? new TextEncoder().encode(contents) : contents,
    );
  }
  const stageDistDir = path.join(tempDir, "dist");
  const resourcesDir = path.join(stageDistDir, APP_RESOURCES[platform]);
  yield* fs.makeDirectory(resourcesDir, { recursive: true });
  yield* Effect.promise(() =>
    createPackageWithOptions(sourceDir, path.join(resourcesDir, "app.asar"), { unpack: "*.node" }),
  );
  if (platform === "linux") {
    for (const helper of LINUX_REQUIRED_RESOURCE_EXECUTABLES) {
      const helperPath = path.join(resourcesDir, helper);
      yield* fs.makeDirectory(path.dirname(helperPath), { recursive: true });
      yield* fs.writeFile(helperPath, elfHeader(ELF_MACHINE_X64));
    }
    if (options.omit !== LINUX_COMMAND_RESOURCE) {
      yield* fs.writeFileString(path.join(resourcesDir, LINUX_COMMAND_RESOURCE), "#!/bin/sh\n");
    }
  }
  return { stageDistDir, resourcesDir } as const;
});

const validatePayload = (platform: "win" | "mac" | "linux", stageDistDir: string) =>
  Effect.gen(function* () {
    if (platform === "win") yield* validateWindowsPackagedPayload({ stageDistDir });
    else if (platform === "mac") yield* validateMacPackagedPayload({ stageDistDir });
    else yield* validateLinuxPackagedPayload({ stageDistDir });
  });

it.layer(NodeServices.layer)("build-desktop-artifact", (it) => {
  it.effect(
    "builds web, server and desktop with the resolved version, restores changed manifests and preserves edits to matching ones",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-build-version-" });
        const packageJson = `{
          "name": "desktop-version-fixture",
          "version": "0.0.42",
          "scripts": { "build:desktop": "node build.cjs" }
        }`;
        yield* fs.writeFileString(path.join(root, "package.json"), packageJson);
        const version = "0.0.43-nightly.20260920.2018";
        const matchingPath = "packages/contracts/package.json";
        const originals = releasePackageFiles.map((relativePath, index) => ({
          relativePath,
          contents: `{ "version": "${relativePath === matchingPath ? version : `0.0.${index + 1}`}", "name": "${relativePath}" }\r\n`,
        }));
        const afterBuild = originals.map(({ relativePath, contents }) => ({
          relativePath,
          contents:
            relativePath === matchingPath
              ? `${JSON.stringify({ version, name: matchingPath, description: "edited during compilation" })}\n`
              : contents,
        }));
        for (const { relativePath, contents } of originals) {
          const filePath = path.join(root, relativePath);
          yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
          yield* fs.writeFileString(filePath, contents);
        }
        yield* fs.writeFileString(
          path.join(root, "build.cjs"),
          `require("node:fs").writeFileSync("version.txt", [
            process.env.APP_VERSION,
            require("./apps/web/package.json").version,
            require("./apps/server/package.json").version,
            require("./apps/desktop/package.json").version
          ].join("\\n"));
          const manifest = require("./${matchingPath}");
          manifest.description = "edited during compilation";
          require("node:fs").writeFileSync("${matchingPath}", JSON.stringify(manifest) + "\\n");`,
        );
        yield* buildDesktopBundles(root, version, false);
        assert.equal(
          yield* fs.readFileString(path.join(root, "version.txt")),
          [version, version, version, version].join("\n"),
        );
        for (const { relativePath, contents } of afterBuild) {
          assert.equal(yield* fs.readFileString(path.join(root, relativePath)), contents);
        }
        assert.equal(yield* fs.readFileString(path.join(root, "package.json")), packageJson);
        yield* fs.writeFileString(path.join(root, "build.cjs"), "process.exit(1);");
        const failure = yield* Effect.flip(buildDesktopBundles(root, "0.0.44", false));
        assert.instanceOf(failure, BuildCommandFailedError);
        for (const { relativePath, contents } of afterBuild) {
          assert.equal(yield* fs.readFileString(path.join(root, relativePath)), contents);
        }
        const invalidPath = releasePackageFiles[releasePackageFiles.length - 1]!;
        yield* fs.writeFileString(path.join(root, invalidPath), "invalid manifest");
        // A successful child would leave a marker if partial alignment accidentally starts it.
        yield* fs.writeFileString(
          path.join(root, "build.cjs"),
          'require("node:fs").writeFileSync("unexpected-build.txt", "started");',
        );
        const alignmentFailure = yield* Effect.flip(buildDesktopBundles(root, "0.0.44", false));
        assert.instanceOf(alignmentFailure, ReleasePackageManifestError);
        for (const { relativePath, contents } of afterBuild) {
          assert.equal(
            yield* fs.readFileString(path.join(root, relativePath)),
            relativePath === invalidPath ? "invalid manifest" : contents,
          );
        }
        assert.isFalse(yield* fs.exists(path.join(root, "unexpected-build.txt")));
        assert.isFalse(yield* fs.exists(path.join(root, ".desktop-build.lock")));
        assert.equal(yield* fs.readFileString(path.join(root, "package.json")), packageJson);
      }),
  );

  it.effect("omits update feeds for pull request preview builds", () =>
    Effect.gen(function* () {
      const preview = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.33-pr.8182.1",
        false,
        false,
        undefined,
        undefined,
      );
      const release = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.33",
        false,
        false,
        undefined,
        undefined,
      );

      const previewChannel = yield* createBuildConfig(
        "mac",
        "dmg",
        "0.0.41-preview.20260912.1589",
        false,
        false,
        undefined,
        undefined,
      );

      assert.isNull(preview.publish);
      assert.isNull(previewChannel.publish);
      assert.deepStrictEqual(release.publish, [
        {
          provider: "github",
          owner: "pingdotgg",
          repo: "t3code",
          releaseType: "release",
        },
      ]);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "pingdotgg/t3code" } }),
        ),
      ),
    ),
  );

  it.effect("packages every platform with Node inspector flags off and run-as-Node left on", () =>
    Effect.gen(function* () {
      const fuses = (platform: "mac" | "linux" | "win", target: string, signed: boolean) =>
        createBuildConfig(platform, target, "0.0.33", signed, false, undefined, undefined).pipe(
          Effect.map((config) => config.electronFuses),
        );

      // The desktop app starts its helpers and the `quotient` command by running its own binary as Node.
      assert.deepEqual(yield* fuses("linux", "AppImage", false), {
        enableNodeCliInspectArguments: false,
        resetAdHocDarwinSignature: false,
      });
      assert.deepEqual(yield* fuses("win", "nsis", false), {
        enableNodeCliInspectArguments: false,
        resetAdHocDarwinSignature: false,
      });
      // Nothing signs an unsigned macOS build after the flip, so the flip re-signs it ad hoc.
      assert.deepEqual(yield* fuses("mac", "dmg", false), {
        enableNodeCliInspectArguments: false,
        resetAdHocDarwinSignature: true,
      });
      assert.deepEqual(yield* fuses("mac", "dmg", true), {
        enableNodeCliInspectArguments: false,
        resetAdHocDarwinSignature: false,
      });
    }),
  );

  it.effect("names updatable AppImages without a version and alike on both channels", () =>
    Effect.gen(function* () {
      const appImageName = (version: string) =>
        createBuildConfig("linux", "AppImage", version, false, false, undefined, undefined).pipe(
          Effect.map((config) => (config.appImage as { artifactName: string }).artifactName),
        );

      const stable = yield* appImageName("0.0.37");
      const nightly = yield* appImageName("0.0.38-nightly.20261026.3740");

      assert.notInclude(stable, "${version}");
      assert.notInclude(nightly, "${version}");
      // Changing channel replaces the installed file.
      assert.equal(stable, nightly);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: { GITHUB_REPOSITORY: "pingdotgg/t3code" } }),
        ),
      ),
    ),
  );

  // pnpm writes "set this to true or false" placeholders into allowBuilds when a
  // tarball changes. pnpm ignores them, but the release build decode rejects them.
  it.effect("decodes the repo allowBuilds and every file: tarball it names exists", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { allowBuilds = {} } = yield* readWorkspaceConfig();
      const repoRoot = path.join(import.meta.dirname, "..");
      for (const key of Object.keys(allowBuilds)) {
        const tarball = key.split("@file:")[1]?.replace(/\(patch_hash=[a-f0-9]+\)$/, "");
        if (tarball === undefined) continue;
        assert.isTrue(
          yield* fs.exists(path.join(repoRoot, tarball)),
          `allowBuilds names a missing tarball: ${key}`,
        );
      }
    }),
  );

  it("drops the other architecture's Darwin prebuilds from single-architecture Mac builds", () => {
    const excludes = (arch: "arm64" | "x64" | "universal", file: string) =>
      resolveMacFileExclusions(arch).some((glob) => NodePath.matchesGlob(file, glob.slice(1)));
    const x64 = [
      "node_modules/objc-js/prebuilds/darwin-x64/node.napi.node",
    ];
    const arm64 = [
      "node_modules/objc-js/prebuilds/darwin-arm64/node.napi.armv8.node",
    ];

    for (const file of x64) {
      assert.isTrue(excludes("arm64", file), file);
      assert.isFalse(excludes("x64", file), file);
      assert.isFalse(excludes("universal", file), file);
    }
    for (const file of arm64) {
      assert.isTrue(excludes("x64", file), file);
      assert.isFalse(excludes("arm64", file), file);
      assert.isFalse(excludes("universal", file), file);
    }
  });

  it.effect("ships the web client without the server, its natives or its runtimes", () =>
    Effect.gen(function* () {
      for (const [platform, target] of [
        ["mac", "dmg"],
        ["linux", "AppImage"],
        ["win", "nsis"],
      ] as const) {
        const config = yield* createBuildConfig(
          platform,
          target,
          "1.2.3",
          false,
          false,
          undefined,
          undefined,
        );
        const resources = (config.extraResources as { to: string }[]).map(({ to }) => to);
        assert.include(resources, "quotient-local", platform);
        for (const removed of [
          ".",
          "wsl-runtime.tar.gz",
          "resource-monitor",
          "node_modules/@cursor",
        ]) {
          assert.notInclude(resources, removed, platform);
        }
        assert.notInclude(String(config.afterPack), "server-compile-cache", platform);
        const files = config.files as string[];
        assert.isFalse(
          files.some(
            (glob) =>
              glob.startsWith("!") &&
              NodePath.matchesGlob("apps/server/dist/client/index.html", glob.slice(1)),
          ),
          platform,
        );
        // The Mac updater reuses unpacked fonts; Electron reads them through app.asar either way.
        assert.equal(
          (config.asarUnpack as string[] | undefined)?.some((glob) =>
            NodePath.matchesGlob("apps/server/dist/client/assets/font.woff2", glob),
          ) ?? false,
          platform === "mac",
          platform,
        );
      }
    }),
  );

  it("installs only what the desktop bundle leaves external", () => {
    const { dependencies } = desktopPackageJson;
    const catalog = Object.fromEntries(Object.keys(dependencies).map((name) => [name, "1.0.0"]));
    const names = Object.keys(resolveDesktopRuntimeDependencies(dependencies, catalog));
    assert.include(names, "@napi-rs/keyring");
    for (const server of ["node-pty", "@cursor/sdk", "onnxruntime-node", "@ff-labs/fff-node"]) {
      assert.notInclude(names, server);
    }
  });

  it.effect.each(["win", "mac", "linux"] as const)("accepts a complete %s app", (platform) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { stageDistDir } = yield* makePackagedAppFixture(platform);
        yield* validatePayload(platform, stageDistDir);
      }),
    ),
  );

  it.effect.each(["win", "mac", "linux"] as const)(
    "rejects a %s app without its web client or with an unpacked file missing",
    (platform) =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const withoutClient = yield* makePackagedAppFixture(platform, {
            omit: "apps/server/dist/client/index.html",
          });
          const clientError = yield* Effect.flip(
            validatePayload(platform, withoutClient.stageDistDir),
          );
          assert.instanceOf(clientError, PackagedAppInvalidError);
          assert.deepStrictEqual(clientError.missingFiles, ["apps/server/dist/client/index.html"]);

          const withoutNative = yield* makePackagedAppFixture(platform);
          yield* fs.remove(path.join(withoutNative.resourcesDir, "app.asar.unpacked"), {
            recursive: true,
          });
          const nativeError = yield* Effect.flip(
            validatePayload(platform, withoutNative.stageDistDir),
          );
          assert.instanceOf(nativeError, PackagedAppInvalidError);
          assert.deepStrictEqual(nativeError.missingFiles, [
            "app.asar.unpacked/node_modules/native/addon.node",
          ]);
        }),
      ),
  );

  it.effect("rejects a Windows payload that regresses above the file-count budget", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { stageDistDir } = yield* makePackagedAppFixture("win");
        const error = yield* Effect.flip(
          validateWindowsPackagedPayload({ stageDistDir, fileLimit: 1 }),
        );
        assert.instanceOf(error, WindowsPackagedPayloadValidationError);
        assert.equal(error.reason, "file-limit-exceeded");
      }),
    ),
  );

  it.effect("rejects a Linux x64 app whose unpacked native is an aarch64 ELF", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { stageDistDir } = yield* makePackagedAppFixture("linux", {
          nativeElfMachine: ELF_MACHINE_AARCH64,
        });
        const error = yield* Effect.flip(validateLinuxPackagedPayload({ stageDistDir }));
        assert.include(error.message, "node_modules/native/addon.node");
      }),
    ),
  );

  it.effect("rejects a Linux app without the command the .deb links", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { stageDistDir } = yield* makePackagedAppFixture("linux", {
          omit: LINUX_COMMAND_RESOURCE,
        });
        const error = yield* Effect.flip(validateLinuxPackagedPayload({ stageDistDir }));
        assert.include(error.message, LINUX_COMMAND_RESOURCE);
      }),
    ),
  );

  it.effect("links /usr/bin/quotient of the .deb to the command, not to the app", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stageAppDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-deb-scripts-" });
        yield* stageDebianScripts({
          repoRoot: path.resolve(import.meta.dirname, ".."),
          stageAppDir,
        });
        const config = yield* createBuildConfig(
          "linux",
          "AppImage",
          "1.2.3",
          false,
          false,
          undefined,
          undefined,
        );
        const deb = config.deb as { afterInstall: string; afterRemove: string };
        const app = "'/opt/${sanitizedProductName}/${executable}'";
        const command = "'/opt/${sanitizedProductName}/resources/quotient-command'";
        const install = yield* fs.readFileString(path.join(stageAppDir, deb.afterInstall));
        assert.include(
          install,
          `update-alternatives --install '/usr/bin/\${executable}' '\${executable}' ${command} 100`,
        );
        assert.include(install, `ln -sf ${command} '/usr/bin/\${executable}'`);
        const remove = yield* fs.readFileString(path.join(stageAppDir, deb.afterRemove));
        assert.include(remove, `update-alternatives --remove '\${executable}' ${command}`);
        assert.notInclude(install + remove, app);
        assert.isUndefined(linkDebianCommand("#!/bin/bash\n"));
      }),
    ),
  );

  it.effect("runs the packaged command through the link of the .deb", () =>
    Effect.scoped(
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-deb command-" });
        const resources = path.join(root, "Quotient", "resources");
        yield* fs.makeDirectory(resources, { recursive: true });
        // copyFile keeps the executable bit, as the installer does.
        yield* fs.copyFile(
          path.resolve(
            import.meta.dirname,
            "../apps/desktop/resources/linux",
            LINUX_COMMAND_RESOURCE,
          ),
          path.join(resources, LINUX_COMMAND_RESOURCE),
        );
        const app = path.join(root, "Quotient", "quotient");
        yield* fs.writeFileString(
          app,
          `#!/bin/sh\nprintf '%s\\n' "$QUOTIENT_APP" "$ELECTRON_RUN_AS_NODE" "$@"\n`,
          { mode: 0o755 },
        );
        const link = path.join(root, "quotient");
        yield* fs.symlink(path.join(resources, LINUX_COMMAND_RESOURCE), link);
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const output = yield* spawner.string(ChildProcess.make(link, ["a folder"]));
        assert.deepStrictEqual(output.trimEnd().split("\n"), [
          app,
          "1",
          path.join(resources, "app.asar/apps/desktop/dist-electron/quotientCommand.cjs"),
          "a folder",
        ]);
      }),
    ),
  );

  it("derives macOS passkey signing configuration from the Clerk publishable key", () => {
    const configuration = resolveMacPasskeySigningConfiguration({
      T3CODE_APPLE_TEAM_ID: "abc1234567",
      T3CODE_MACOS_PROVISIONING_PROFILE: "/tmp/t3code.provisionprofile",
      T3CODE_CLERK_PUBLISHABLE_KEY: `pk_test_${btoa("example.clerk.accounts.dev$")}`,
    });

    assert.deepStrictEqual(configuration, {
      appId: "dev.quotient.app",
      teamId: "ABC1234567",
      rpDomains: ["example.clerk.accounts.dev"],
      provisioningProfilePath: "/tmp/t3code.provisionprofile",
    });
  });

  it("normalizes explicit macOS passkey RP domains and renders required entitlements", () => {
    const configuration = resolveMacPasskeySigningConfiguration({
      T3CODE_APPLE_TEAM_ID: "ABC1234567",
      T3CODE_MACOS_PROVISIONING_PROFILE: "/tmp/t3code.provisionprofile",
      T3CODE_CLERK_PASSKEY_RP_DOMAINS:
        " Clerk.Example.com,example.clerk.accounts.dev,clerk.example.com ",
    });
    const entitlements = renderMacPasskeyEntitlements(configuration, {
      touchIdKeychainAccessGroup: undefined,
      browserPasskeys: false,
    });

    assert.deepStrictEqual(configuration.rpDomains, [
      "clerk.example.com",
      "example.clerk.accounts.dev",
    ]);
    assert.include(entitlements, "<string>ABC1234567.dev.quotient.app</string>");
    assert.include(entitlements, "<string>webcredentials:clerk.example.com</string>");
    assert.include(entitlements, "<string>webcredentials:example.clerk.accounts.dev</string>");
    assert.include(entitlements, "<key>com.apple.security.cs.allow-jit</key>");
    assert.match(
      entitlements,
      /<key>com\.apple\.security\.automation\.apple-events<\/key>\s*<true\/>/u,
    );
    assert.match(entitlements, /<key>com\.apple\.security\.device\.camera<\/key>\s*<true\/>/u);
    assert.match(entitlements, /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/u);
    assert.notInclude(entitlements, "keychain-access-groups");
    assert.notInclude(entitlements, "com.apple.developer.web-browser.public-key-credential");
  });

  it("grants in-app browser passkey entitlements only when the provisioning profile does", () => {
    const configuration = { appId: "dev.quotient.app", teamId: "ABC1234567" };
    const profile = (entitlements: string, outside = "") =>
      `0\x82\x1f\x9a\x06\t*\x86H<?xml version="1.0"?><plist version="1.0"><dict>${outside}<key>Entitlements</key><dict>${entitlements}</dict></dict></plist>\x00\x01`;
    const teamWildcardGroups = `<key>keychain-access-groups</key>
      <array>
        <string>ABC1234567.*</string>
        <string>com.apple.token</string>
      </array>`;

    assert.deepStrictEqual(resolveMacWebAuthnEntitlements(profile(""), configuration), {
      touchIdKeychainAccessGroup: undefined,
      browserPasskeys: false,
    });
    assert.deepStrictEqual(
      resolveMacWebAuthnEntitlements(
        profile("<key>keychain-access-groups</key><array><string>OTHERTEAM1.*</string></array>"),
        configuration,
      ),
      { touchIdKeychainAccessGroup: undefined, browserPasskeys: false },
    );
    assert.deepStrictEqual(
      resolveMacWebAuthnEntitlements(
        profile(
          `<!-- ${teamWildcardGroups}
          <key>com.apple.developer.web-browser.public-key-credential</key><true/> -->
          <key>com.apple.developer.web-browser.public-key-credential</key><false/>`,
          teamWildcardGroups,
        ),
        configuration,
      ),
      { touchIdKeychainAccessGroup: undefined, browserPasskeys: false },
    );
    assert.deepStrictEqual(
      resolveMacWebAuthnEntitlements(
        profile(
          `${teamWildcardGroups}
          <key>com.apple.developer.web-browser.public-key-credential</key>
          <true/>`,
        ),
        configuration,
      ),
      {
        touchIdKeychainAccessGroup: "ABC1234567.dev.quotient.app.webauthn",
        browserPasskeys: true,
      },
    );

    const entitlements = renderMacPasskeyEntitlements(
      { ...configuration, rpDomains: ["clerk.example.com"], provisioningProfilePath: "" },
      resolveMacWebAuthnEntitlements(
        profile(
          `${teamWildcardGroups}<key>com.apple.developer.web-browser.public-key-credential</key><true/>`,
        ),
        configuration,
      ),
    );
    assert.match(
      entitlements,
      /<key>keychain-access-groups<\/key>\s*<array>\s*<string>ABC1234567\.com\.t3tools\.t3code\.webauthn<\/string>\s*<\/array>/u,
    );
    assert.match(
      entitlements,
      /<key>com\.apple\.developer\.web-browser\.public-key-credential<\/key>\s*<true\/>/u,
    );
  });

  it.effect("signs Windows builds with signtool on Windows and the jsign hook elsewhere", () =>
    Effect.gen(function* () {
      const signedWinConfig = (hostPlatform: string) =>
        createBuildConfig("win", "nsis", "1.2.3", true, false, undefined, undefined).pipe(
          Effect.map((config) => config.win as Record<string, unknown>),
          Effect.provideService(HostProcess.Platform, hostPlatform),
        );

      const onWindows = yield* signedWinConfig("win32");
      assert.equal((onWindows.azureSignOptions as Record<string, unknown>).publisherName, "T3");
      assert.notProperty(onWindows, "signtoolOptions");

      const onLinux = yield* signedWinConfig("linux");
      assert.notProperty(onLinux, "azureSignOptions");
      const signtoolOptions = onLinux.signtoolOptions as Record<string, unknown>;
      assert.match(signtoolOptions.sign as string, /scripts[\\/]lib[\\/]windows-jsign\.ts$/);
      assert.deepStrictEqual(signtoolOptions.signingHashAlgorithms, ["sha256"]);
      assert.deepStrictEqual(signtoolOptions.publisherName, ["T3"]);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              AZURE_TRUSTED_SIGNING_PUBLISHER_NAME: "T3",
              AZURE_TRUSTED_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net/",
              AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME: "profile",
              AZURE_TRUSTED_SIGNING_ACCOUNT_NAME: "account",
            },
          }),
        ),
      ),
    ),
  );

  it.effect("refuses to prune onnxruntime-node bindings that resolve outside the stage", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stage-gvs-guard-" });
        const externalStore = path.join(root, "global-virtual-store/onnxruntime-node");
        const stageDir = path.join(root, "stage");

        yield* fs.makeDirectory(path.join(externalStore, "bin/napi-v6/linux/x64"), {
          recursive: true,
        });
        yield* fs.makeDirectory(path.join(externalStore, "bin/napi-v6/darwin/arm64"), {
          recursive: true,
        });
        yield* fs.writeFileString(
          path.join(externalStore, "bin/napi-v6/darwin/arm64/onnxruntime_binding.node"),
          "darwin-binary",
        );
        yield* fs.makeDirectory(path.join(stageDir, "node_modules"), { recursive: true });

        if (symlinksSupported) {
          yield* fs.symlink(externalStore, path.join(stageDir, "node_modules/onnxruntime-node"));

          const exit = yield* Effect.exit(pruneOnnxBindings(stageDir, "linux", "x64"));
          assert.isTrue(Exit.isFailure(exit));
          if (Exit.isFailure(exit)) {
            const err = Cause.squash(exit.cause);
            assert.instanceOf(err, StagePackageMutationOutsideStageError);
          }
          assert.isTrue(
            yield* fs.exists(
              path.join(externalStore, "bin/napi-v6/darwin/arm64/onnxruntime_binding.node"),
            ),
          );

          yield* fs.remove(path.join(stageDir, "node_modules/onnxruntime-node"));
        }

        const localStore = path.join(
          stageDir,
          "node_modules/.pnpm/onnxruntime-node@1.0.0/node_modules/onnxruntime-node",
        );
        yield* fs.makeDirectory(path.join(localStore, "bin/napi-v6/linux/x64"), {
          recursive: true,
        });
        yield* fs.makeDirectory(path.join(localStore, "bin/napi-v6/linux/arm64"), {
          recursive: true,
        });
        yield* fs.makeDirectory(path.join(localStore, "bin/napi-v6/darwin/arm64"), {
          recursive: true,
        });
        if (symlinksSupported) {
          yield* fs.symlink(localStore, path.join(stageDir, "node_modules/onnxruntime-node"));
        } else {
          yield* fs.copy(localStore, path.join(stageDir, "node_modules/onnxruntime-node"));
        }

        yield* pruneOnnxBindings(stageDir, "linux", "x64");
        assert.isTrue(
          yield* fs.exists(
            path.join(stageDir, "node_modules/onnxruntime-node/bin/napi-v6/linux/x64"),
          ),
        );
        assert.isFalse(
          yield* fs.exists(
            path.join(stageDir, "node_modules/onnxruntime-node/bin/napi-v6/linux/arm64"),
          ),
        );
        assert.isFalse(
          yield* fs.exists(path.join(stageDir, "node_modules/onnxruntime-node/bin/napi-v6/darwin")),
        );
      }),
    ),
  );

  it.effect("keeps only the ONNX dylib the macOS binding loads", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stageDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stage-onnx-dylib-" });
        const machineDir = path.join(
          stageDir,
          "node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64",
        );
        yield* fs.makeDirectory(machineDir, { recursive: true });
        for (const file of [
          "onnxruntime_binding.node",
          "libonnxruntime.1.dylib",
          "libonnxruntime.1.31.1.dylib",
        ]) {
          yield* fs.writeFileString(path.join(machineDir, file), file);
        }

        yield* pruneOnnxBindings(stageDir, "mac", "arm64");

        assert.deepStrictEqual((yield* fs.readDirectory(machineDir)).toSorted(), [
          "libonnxruntime.1.dylib",
          "onnxruntime_binding.node",
        ]);
      }),
    ),
  );
});

it.layer(NodeServices.layer)("local stack version", (it) => {
  it.effect("changes when the compose file or the images change", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const version = Effect.fn("test.localStackVersion")(function* (
        name: string,
        content: string,
      ) {
        yield* fs.writeFileString(path.join(dir, name), content);
        yield* writeLocalStackVersion(dir);
        return yield* fs.readFileString(path.join(dir, "stack-version"));
      });
      const developer = yield* version("compose.local.yaml", "services: {}\n");
      const release = yield* version("images.json", "1");
      const images = yield* version("images.json", "2");
      const compose = yield* version("compose.local.yaml", "services: {a: {}}\n");
      assert.match(developer, /^[0-9a-f]{20}$/);
      assert.strictEqual(new Set([developer, release, images, compose]).size, 4);
      assert.strictEqual(yield* version("images.json", "2"), compose);
    }),
  );
});
