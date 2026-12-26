import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const root = new URL('../../', import.meta.url);
const { androidManifest, checkSigner, outdatedPreviews, releaseVersion } = await import(new URL('scripts/release.mjs', root).href);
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
  assert.deepEqual(publish.jobs.publish.needs, ['version', 'desktop', 'android']);
  assert.deepEqual(publish.permissions, { contents: 'read' });
  for (const name of ['client-desktop.yml', 'client-android.yml']) assert.equal(read(name).on.push, undefined);
});
