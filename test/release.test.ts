import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const root = new URL('../../', import.meta.url);
const { androidManifest, checkSigner, outdatedPreviews, releaseVersion, waitForMac } = await import(new URL('scripts/release.mjs', root).href);
const now = new Date('2026-12-25T10:00:00Z');
const input = { ref: 'refs/heads/main', tags: [] as string[], packageVersion: '0.1.16', runNumber: 42, now };

test('a build of main becomes a Preview that is newer than every release', () => {
  assert.deepEqual(releaseVersion(input), {
    channel: 'preview', tag: 'v0.1.17-nightly.20261225.42', version: '0.1.17-nightly.20261225.42', versionCode: Math.floor(now.getTime() / 60_000),
  });
  assert.equal(releaseVersion({ ...input, tags: ['v0.1.9', 'v0.1.20', 'v0.1.30-nightly.20261224.1', 'update-feed'] }).version, '0.1.21-nightly.20261225.42');
});

test('only a plain version tag becomes a Release', () => {
  const release = releaseVersion({ ...input, ref: 'refs/tags/v0.2.0' });
  assert.equal(release.channel, 'release');
  assert.equal(release.version, '0.2.0');
  assert.ok(release.versionCode < 2_100_000_000);
  assert.throws(() => releaseVersion({ ...input, ref: 'refs/tags/v0.2.0-beta' }), /looks like/);
});

test('old Previews and abandoned drafts go, releases and the feed stay', () => {
  const preview = (run: number, isDraft = false) => ({ tagName: `v0.1.17-nightly.20261225.${run}`, isDraft });
  const releases = [preview(5), preview(4, true), { tagName: 'v0.1.16', isDraft: false }, preview(3), { tagName: 'update-feed', isDraft: false }, preview(2)];
  assert.deepEqual(outdatedPreviews(releases, 2), ['v0.1.17-nightly.20261225.4', 'v0.1.17-nightly.20261225.2']);
});

test('the Android manifest describes the exact file', () => {
  const data = Buffer.from('apk');
  assert.deepEqual(androidManifest({ tag: 'v1.0.0', version: '1.0.0', versionCode: 7, file: 'a.apk', data }), {
    tag: 'v1.0.0', version: '1.0.0', versionCode: 7, file: 'a.apk', size: 3, sha256: createHash('sha256').update(data).digest('hex'),
  });
});

test('once an APK is published with the private key, only that key may follow', () => {
  const data = Buffer.from('apk');
  const signed = androidManifest({ tag: 'v1.0.0', version: '1.0.0', versionCode: 7, file: 'a.apk', data, signer: 'aa' });
  assert.equal(signed.signer, 'aa');
  checkSigner([], '');
  checkSigner([], 'aa');
  // Releases from before the private key carry no signer.
  checkSigner([{}, {}], 'aa');
  checkSigner([{}, signed], 'aa');
  assert.throws(() => checkSigner([{}, signed], ''), /public development key.*refuse/s);
  assert.throws(() => checkSigner([signed], 'bb'), /Phones would refuse/);
});

test('the key reaches only the signing step of a publishing build', () => {
  const read = (name: string) => parse(readFileSync(new URL(`.github/workflows/${name}`, root), 'utf8'));
  const { jobs } = read('client-android.yml');
  assert.equal(jobs.sign.if, "inputs.channel != ''");
  assert.doesNotMatch(JSON.stringify(jobs.build), /QUOTIENT_ANDROID_KEYSTORE/);
  assert.deepEqual(jobs.sign.steps.filter((step: object) => JSON.stringify(step).includes('secrets.')).map((step: { id: string }) => step.id), ['sign']);
  assert.equal(jobs.sign.steps.find((step: { name?: string }) => step.name === 'Delete the key').if, 'always()');
  const publish = read('publish.yml').jobs.publish.steps.map((step: { run?: string }) => step.run ?? '').join('\n');
  // The check comes before anything is uploaded, and the manifest is made from the signed APK.
  assert.ok(publish.indexOf('release.mjs signer') < publish.indexOf('gh release create'));
  assert.match(publish, /built\/quotient-android\/\*\.apk/);
});

test('only main and version tags publish, and the builds themselves cannot write', () => {
  const read = (name: string) => parse(readFileSync(new URL(`.github/workflows/${name}`, root), 'utf8'));
  const publish = read('publish.yml');
  assert.deepEqual(Object.keys(publish.on), ['push']);
  assert.deepEqual(publish.on.push.branches, ['main']);
  assert.deepEqual(publish.jobs.publish.needs, ['version', 'desktop', 'mac', 'android']);
  assert.deepEqual(publish.permissions, { contents: 'read' });
  for (const name of ['client-desktop.yml', 'client-android.yml']) assert.equal(read(name).on.push, undefined);
});

/** The Mac run as GitHub reports it, one entry per look; the clock moves as the wait sleeps. */
async function macRun(looks: (minutes: number) => { status: string; jobs: [string, string, string?][] }) {
  let now = 0;
  let cancelledAt: number | undefined;
  const result = await waitForMac({
    now: () => now,
    sleep: async (ms: number) => { now += ms; },
    cancel: () => { cancelledAt = now / 60_000; },
    read: () => {
      const { status, jobs } = looks(now / 60_000);
      return { status, jobs: jobs.map(([name, state, conclusion]) => ({ name, status: state, conclusion: conclusion ?? null, created_at: new Date(0).toISOString() })) };
    },
  });
  return { ...result, cancelledAt };
}

test('a Preview takes the Mac builds that succeed and names the ones that did not', async () => {
  assert.deepEqual(await macRun(minutes => minutes < 20
    ? { status: 'in_progress', jobs: [['mac-arm64', 'in_progress'], ['mac-x64', 'in_progress']] }
    : { status: 'completed', jobs: [['mac-arm64', 'completed', 'success'], ['mac-x64', 'completed', 'success']] }),
  { built: ['mac-arm64', 'mac-x64'], missing: [], cancelledAt: undefined });
  assert.deepEqual(await macRun(() => ({ status: 'completed', jobs: [['mac-arm64', 'completed', 'success'], ['mac-x64', 'completed', 'failure']] })),
    { built: ['mac-arm64'], missing: ['mac-x64'], cancelledAt: undefined });
});

test('a Mac build GitHub never starts is cancelled before GitHub marks its run as failed', async () => {
  const starved = await macRun(() => ({ status: 'in_progress', jobs: [['mac-arm64', 'completed', 'success'], ['mac-x64', 'queued']] }));
  assert.deepEqual(starved, { built: ['mac-arm64'], missing: ['mac-x64'], cancelledAt: 14 });
  // A run that never shows a job, or cannot be read, ends too.
  assert.equal((await macRun(() => ({ status: 'queued', jobs: [] }))).cancelledAt, 75);
  assert.deepEqual((await macRun(() => { throw new Error('GitHub is unreachable'); })).missing, ['mac-arm64', 'mac-x64']);
});

test('only a Release has Mac jobs in the publishing run, and it needs every build', () => {
  const read = (name: string) => parse(readFileSync(new URL(`.github/workflows/${name}`, root), 'utf8'));
  const { jobs } = read('publish.yml');
  assert.equal(jobs.desktop.with.platforms, "${{ needs.version.outputs.channel == 'preview' && 'no-mac' || 'all' }}");
  assert.equal(jobs.mac.if, "needs.version.outputs.channel == 'preview'");
  // Another platform failing stops the publication; the Mac wait never does.
  assert.match(jobs.publish.if, /needs\.desktop\.result == 'success'/);
  assert.match(jobs.publish.if, /needs\.android\.result == 'success'/);
  assert.doesNotMatch(jobs.publish.if, /needs\.mac|channel/);
  assert.equal(jobs['continue-on-error'], undefined);

  const plan = read('client-desktop.yml').jobs.plan.steps[0];
  const builds = (platforms: string) => {
    const out = execFileSync('bash', ['-c', `GITHUB_OUTPUT=$(mktemp); ${plan.run}\ncat "$GITHUB_OUTPUT"; rm "$GITHUB_OUTPUT"`], { env: { ...process.env, PLATFORMS: platforms, BUILDS: plan.env.BUILDS }, encoding: 'utf8' });
    return JSON.parse(out.replace(/^matrix=/, '')).map((build: { platform: string; arch: string }) => `${build.platform}-${build.arch}`);
  };
  assert.deepEqual(builds('all'), ['linux-x64', 'win-x64', 'mac-arm64', 'mac-x64']);
  assert.deepEqual(builds('no-mac'), ['linux-x64', 'win-x64']);
  assert.deepEqual(builds('mac'), ['mac-arm64', 'mac-x64']);
});
