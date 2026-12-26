#!/usr/bin/env node
// The decisions behind .github/workflows/publish.yml, which feeds the apps' two update channels:
//   Release: a vX.Y.Z tag, published as a normal GitHub release.
//   Preview: every successful build of the default branch, published as a prerelease. Its version uses the
//            "nightly" identifier because the desktop updater already knows that channel by this name.
// Usage: release.mjs version | android <apk> <output> | signer | outdated     (tags, manifests or releases are read from stdin)
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

const stable = /^v(\d+)\.(\d+)\.(\d+)$/;
const preview = /^v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/;
const kept = 10;

function compare(left, right) {
  for (let index = 0; index < 3; index += 1) if (left[index] !== right[index]) return left[index] - right[index];
  return 0;
}

/**
 * @param {{ ref: string, tags: string[], packageVersion: string, runNumber: number, now: Date }} input
 * `versionCode` counts minutes, so Android accepts any later build over an earlier one, whatever its channel.
 */
export function releaseVersion({ ref, tags, packageVersion, runNumber, now }) {
  const versionCode = Math.floor(now.getTime() / 60_000);
  if (ref.startsWith('refs/tags/')) {
    const tag = ref.slice('refs/tags/'.length);
    if (!stable.test(tag)) throw new Error(`A release tag looks like v1.2.3, not ${tag}`);
    return { channel: 'release', tag, version: tag.slice(1), versionCode };
  }
  // The next patch after everything released, so a Preview is newer than the last Release and older than the next.
  const released = [`v${packageVersion}`, ...tags].map(tag => stable.exec(tag)?.slice(1).map(Number)).filter(Boolean).sort(compare).at(-1);
  if (!released) throw new Error(`Cannot read the package version ${packageVersion}`);
  const day = now.toISOString().slice(0, 10).replaceAll('-', '');
  const version = `${released[0]}.${released[1]}.${released[2] + 1}-nightly.${day}.${runNumber}`;
  return { channel: 'preview', tag: `v${version}`, version, versionCode };
}

/** Preview releases to delete, given every release newest first. Releases and unrelated tags are never listed. */
export function outdatedPreviews(releases, keep = kept) {
  const previews = releases.filter(release => preview.test(release.tagName));
  const published = previews.filter(release => !release.isDraft).slice(0, keep);
  return previews.filter(release => !published.includes(release)).map(release => release.tagName);
}

/** What the Android app reads to find, download and check its update. */
export function androidManifest({ tag, version, versionCode, file, data, signer }) {
  return { tag, version, versionCode, file, size: data.length, sha256: createHash('sha256').update(data).digest('hex'), ...(signer ? { signer } : {}) };
}

/**
 * Installed apps only take updates signed with the key they already have. `signer` is recorded in the manifest of
 * every APK published with the private key (empty for development signing), so once one is out, a build without
 * that key stops here instead of reaching phones that would refuse it.
 */
export function checkSigner(published, signer) {
  const used = published.map(manifest => manifest.signer).find(value => value && value !== signer);
  if (!used) return;
  throw new Error(`An APK signed with certificate ${used} is already published, but this one is signed with ${signer || 'the public development key'}. `
    + 'Phones would refuse it. Set the QUOTIENT_ANDROID_KEYSTORE secrets to the original key (docs/18-releases.md).');
}

function main([command, ...args]) {
  const env = process.env;
  if (command === 'version') {
    const packageVersion = JSON.parse(readFileSync(new URL('../t3/apps/desktop/package.json', import.meta.url), 'utf8')).version;
    const tags = readFileSync(0, 'utf8').split('\n').map(line => line.trim().replace(/^refs\/tags\//, '')).filter(Boolean);
    const { versionCode, ...release } = releaseVersion({ ref: env.GITHUB_REF, tags, packageVersion, runNumber: Number(env.GITHUB_RUN_NUMBER), now: new Date() });
    const lines = Object.entries({ ...release, version_code: versionCode }).map(([key, value]) => `${key}=${value}\n`).join('');
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, lines);
    process.stdout.write(lines);
  } else if (command === 'android' && args.length === 2) {
    const [apk, output] = args;
    if (!statSync(apk).isFile()) throw new Error(`${apk} is not a file`);
    const manifest = androidManifest({ tag: env.TAG, version: env.VERSION, versionCode: Number(env.VERSION_CODE), file: basename(apk), data: readFileSync(apk), signer: env.ANDROID_SIGNER });
    writeFileSync(output, `${JSON.stringify(manifest)}\n`);
  } else if (command === 'signer') {
    checkSigner(JSON.parse(readFileSync(0, 'utf8')), env.ANDROID_SIGNER ?? '');
  } else if (command === 'outdated') {
    process.stdout.write(outdatedPreviews(JSON.parse(readFileSync(0, 'utf8'))).map(tag => `${tag}\n`).join(''));
  } else throw new Error('Usage: release.mjs version | android <apk> <output> | signer | outdated');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
