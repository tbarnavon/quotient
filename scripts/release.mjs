#!/usr/bin/env node
// The decisions behind .github/workflows/publish.yml, which feeds the apps' two update channels:
//   Release: a vX.Y.Z tag, published as a normal GitHub release.
//   Preview: every successful build of the default branch, published as a prerelease. Its version uses the
//            "nightly" identifier because the desktop updater already knows that channel by this name.
// Usage: release.mjs version | android <apk> <output> | signer | outdated     (tags, manifests or releases are read from stdin)
//        release.mjs mac <run id>                                             (waits for a Preview's Mac builds)
//        release.mjs images <version>                                         (deletes the images of old Previews)
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

const stable = /^v(\d+)\.(\d+)\.(\d+)$/;
const preview = /^v\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/;
/** A Preview's image: <version>-<service>, joined from <version>-<service>-<architecture>. */
const previewImage = /^(\d+\.\d+\.\d+-nightly\.\d{8}\.(\d+))-(?:orchestrator|client|spawner|gateway|sandbox)(?:-(?:amd64|arm64))?$/;
const kept = 10;
const macBuilds = ['mac-arm64', 'mac-x64'];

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

/**
 * Entries of the image package to delete once Preview `version` is out: those of Previews without a release, because
 * it was removed or their build failed. Everything else stays: Releases, Previews still offered or being built after
 * this one, and entries without a tag, which an installed app may name by digest.
 *
 * @param {{ entries: { id: number, tags: string[] }[], releases: { tagName: string }[], version: string }} input
 */
export function outdatedImages({ entries, releases, version }) {
  const offered = new Set(releases.map(release => release.tagName));
  if (!preview.test(`v${version}`) || !offered.has(`v${version}`)) throw new Error(`${version} is not a published Preview`);
  const run = Number(version.split('.').at(-1));
  const old = tag => {
    const match = previewImage.exec(tag);
    return match && !offered.has(`v${match[1]}`) && Number(match[2]) < run;
  };
  return entries.filter(({ tags }) => tags.length > 0 && tags.every(old));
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

/**
 * A Preview builds its Macs in a workflow run of their own, because GitHub often has no Mac free and marks a run
 * as failed when one of its jobs never gets a runner. This waits for that run and names what it built. It cancels
 * a queued build before GitHub gives up on it (15 minutes), which leaves that run cancelled rather than failed.
 *
 * @param {{ read: () => { status: string, jobs: { name: string, status: string, conclusion: string | null, created_at: string }[] }, cancel: () => void, sleep: (ms: number) => Promise<unknown>, now?: () => number, queueMinutes?: number, totalMinutes?: number }} input
 */
export async function waitForMac({ read, cancel, sleep, now = Date.now, queueMinutes = 14, totalMinutes = 75 }) {
  const started = now();
  let jobs = [];
  for (;;) {
    let run;
    // A request that fails is tried again; the time limit below still ends the wait.
    try { run = read(); jobs = run.jobs; } catch (error) { console.log(error.message); }
    if (run?.status === 'completed') break;
    const starved = jobs.some(job => macBuilds.includes(job.name) && job.status !== 'in_progress' && job.status !== 'completed'
      && now() - Date.parse(job.created_at) >= queueMinutes * 60_000);
    if (starved || now() - started >= totalMinutes * 60_000) {
      try { cancel(); } catch (error) { console.log(error.message); }
      break;
    }
    await sleep(30_000);
  }
  const built = macBuilds.filter(name => jobs.some(job => job.name === name && job.conclusion === 'success'));
  return { built, missing: macBuilds.filter(name => !built.includes(name)) };
}

function gh(...args) {
  const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`gh ${args.join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

function images(version) {
  const { GITHUB_REPOSITORY, OWNER_TYPE } = process.env;
  const [owner, name] = GITHUB_REPOSITORY.toLowerCase().split('/');
  const url = `${OWNER_TYPE === 'Organization' ? 'orgs' : 'users'}/${owner}/packages/container/${name}/versions`;
  // The release is already out, so nothing here may fail its run.
  const warn = error => console.log(`::warning title=Old images were not removed::${error.message.replaceAll('\n', ' ')}`);
  try {
    const releases = JSON.parse(gh('release', 'list', '--repo', GITHUB_REPOSITORY, '--limit', '200', '--json', 'tagName'));
    const entries = gh('api', '--paginate', `${url}?per_page=100`, '--jq', '.[] | {id, tags: .metadata.container.tags} | @json')
      .split('\n').filter(Boolean).map(line => JSON.parse(line));
    for (const { id, tags } of outdatedImages({ entries, releases, version })) {
      try { gh('api', '--method', 'DELETE', `${url}/${id}`); console.log(`Removed ${tags.join(', ')}`); } catch (error) { warn(error); }
    }
  } catch (error) { warn(error); }
}

async function mac(runId) {
  const env = process.env;
  const url = `repos/${env.GITHUB_REPOSITORY}/actions/runs/${runId}`;
  const { built, missing } = await waitForMac({
    read: () => ({ status: JSON.parse(gh('api', url)).status, jobs: JSON.parse(gh('api', `${url}/jobs?per_page=100`)).jobs }),
    cancel: () => gh('api', '--method', 'POST', `${url}/cancel`),
    sleep: milliseconds => new Promise(done => setTimeout(done, milliseconds)),
  });
  console.log(`Built: ${built.join(', ') || 'none'}. Missing: ${missing.join(', ') || 'none'}.`);
  // The app's update feed covers both Macs, so a Preview takes both or neither.
  const lines = `missing=${missing.join(' and ')}\nrun=${missing.length ? '' : runId}\n`;
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, lines);
}

async function main([command, ...args]) {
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
  } else if (command === 'mac' && /^\d+$/.test(args[0] ?? '')) {
    await mac(args[0]);
  } else if (command === 'images' && args.length === 1) {
    images(args[0]);
  } else throw new Error('Usage: release.mjs version | android <apk> <output> | signer | outdated | mac <run id> | images <version>');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
