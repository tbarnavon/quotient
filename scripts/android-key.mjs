#!/usr/bin/env node
// The private key that signs published Android APKs (docs/18-releases.md).
//
// Published APKs used to be signed with Expo's public development key, which anyone has. Android lets an app move
// to a new key without reinstalling when the APK carries a "lineage": the old key's statement that the new one
// replaces it (APK Signature Scheme v3, Android 9 and later).
//
// Usage:
//   android-key.mjs create [--dir DIR] [--set-secrets] [--repo OWNER/NAME]   once, on your own computer
//   android-key.mjs secrets [--dir DIR] [--repo OWNER/NAME]                  set the GitHub secrets again
//   android-key.mjs sign <apk> <output> --old-keystore FILE                  in CI, keys from the environment
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const keystoreSecret = 'QUOTIENT_ANDROID_KEYSTORE';
export const passwordSecret = 'QUOTIENT_ANDROID_KEYSTORE_PASSWORD';
const alias = 'quotient';
const keystoreName = 'quotient-release.p12';
// The certificate of Expo's and React Native's debug.keystore, which signed every APK published so far.
export const developmentCertificate = 'fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c';
// Android 9 is the first that reads a lineage. Without this, apksigner would use the new key from Android 13 only.
// The app's minSdkVersion (t3/apps/mobile/app.config.ts) is the same: older Android would accept the old key alone.
const rotationMinSdk = '28';
const repository = fileURLToPath(new URL('..', import.meta.url));

function run(command, args, { input, env = process.env, encoding = 'utf8', hint } = {}) {
  const result = spawnSync(command, args, { input, env, encoding, maxBuffer: 16 * 1024 * 1024 });
  if (result.error?.code === 'ENOENT') throw new Error(`${command} was not found. ${hint}`);
  if (result.error) throw result.error;
  // Never print the arguments: they name the key files.
  if (result.status !== 0) throw new Error(`${command} failed:\n${String(result.stderr).trim() || String(result.stdout).trim()}`);
  return result.stdout;
}

const javaHint = 'Install a Java JDK (Debian: apt install default-jdk-headless) and try again.';
const ghHint = 'Setting secrets needs the GitHub CLI (https://cli.github.com), signed in with `gh auth login`.';

/** The SHA-256 of a keystore's certificate, as apksigner prints it. */
function certificate(keystore, keyAlias, password) {
  const der = run('keytool', ['-exportcert', '-keystore', keystore, '-alias', keyAlias, '-storepass:env', 'STORE_PASSWORD'],
    { env: { ...process.env, STORE_PASSWORD: password }, encoding: 'buffer', hint: javaHint });
  return createHash('sha256').update(der).digest('hex');
}

function findApksigner() {
  if (process.env.APKSIGNER) return process.env.APKSIGNER;
  const tools = process.env.ANDROID_HOME && join(process.env.ANDROID_HOME, 'build-tools');
  const newest = tools && existsSync(tools)
    ? readdirSync(tools).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).reverse().map(version => join(tools, version, 'apksigner')).find(existsSync)
    : undefined;
  return newest ?? 'apksigner';
}

const signerDigests = output => [...output.matchAll(/certificate SHA-256 digest: ([0-9a-f]{64})/g)].map(match => match[1]);

/**
 * Re-signs `apk` with the old and the new key, and checks what each Android version will see.
 * Returns the new certificate's SHA-256.
 */
export function signApk({ apk, output, oldKeystore, keystore, password, work }) {
  const apksigner = findApksigner();
  const env = { ...process.env, [passwordSecret]: password };
  const tool = args => run(apksigner, args, { env, hint: 'Install the Android build tools, or set APKSIGNER to the program.' });
  // A lineage that starts anywhere else would not update a single installed app.
  if (certificate(oldKeystore, 'androiddebugkey', 'android') !== developmentCertificate) {
    throw new Error('The development keystore is not the one installed apps were signed with. Did Expo change its template?');
  }
  const expected = certificate(keystore, alias, password);
  if (expected === developmentCertificate) throw new Error(`${keystoreSecret} holds the public development key`);
  const oldSigner = ['--ks', oldKeystore, '--ks-key-alias', 'androiddebugkey', '--ks-pass', 'pass:android'];
  const newSigner = ['--ks', keystore, '--ks-key-alias', alias, '--ks-pass', `env:${passwordSecret}`];
  const lineage = join(work, 'lineage');
  rmSync(lineage, { force: true });
  // The old key may only hand its data over. Above all no rollback: an APK signed with it must never
  // replace one signed with the new key.
  tool(['rotate', '--out', lineage,
    '--old-signer', ...oldSigner, '--set-installed-data', 'true', '--set-shared-uid', 'false', '--set-permission', 'false',
    '--set-rollback', 'false', '--set-auth', 'false',
    '--new-signer', ...newSigner]);
  tool(['sign', ...oldSigner, '--next-signer', ...newSigner, '--lineage', lineage,
    '--rotation-min-sdk-version', rotationMinSdk, '--v4-signing-enabled', 'false', '--out', output, apk]);
  tool(['verify', output]);
  for (const [range, wanted] of [
    [['--min-sdk-version', rotationMinSdk], expected],
    // The signature for older Android keeps the old key. The app needs Android 9, so no phone relies on it, but
    // the range must be explicit: apksigner otherwise takes the APK's minSdk as its lower end and refuses.
    [['--min-sdk-version', '24', '--max-sdk-version', String(Number(rotationMinSdk) - 1)], developmentCertificate],
  ]) {
    const found = signerDigests(tool(['verify', '--print-certs', ...range, output]));
    if (!found.length || found.some(digest => digest !== wanted)) {
      throw new Error(`The signed APK shows ${found.join(', ') || 'no certificate'} for ${range.join(' ')}, expected ${wanted}`);
    }
  }
  return expected;
}

function signInCi(apk, output, oldKeystore) {
  const encoded = process.env[keystoreSecret] ?? '';
  const password = process.env[passwordSecret] ?? '';
  if (Boolean(encoded) !== Boolean(password)) throw new Error(`Set both ${keystoreSecret} and ${passwordSecret}, or neither`);
  mkdirSync(dirname(resolve(output)), { recursive: true });
  let signer = '';
  if (!encoded) {
    console.log(`::warning title=Android signing::${keystoreSecret} is not set, so this APK has the public development signature: anyone can sign an update Android accepts. See docs/18-releases.md.`);
    copyFileSync(apk, output);
  } else {
    const work = join(process.env.RUNNER_TEMP || tmpdir(), 'quotient-android-key');
    mkdirSync(work, { recursive: true, mode: 0o700 });
    try {
      const keystore = join(work, keystoreName);
      writeFileSync(keystore, Buffer.from(encoded, 'base64'), { mode: 0o600 });
      signer = signApk({ apk, output, oldKeystore, keystore, password, work });
      console.log(`Signed with the private key, certificate SHA-256 ${signer}`);
    } finally { rmSync(work, { recursive: true, force: true }); }
  }
  // Empty means development signing; publish.yml refuses that once the private key has been published.
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `signer=${signer}\n`);
}

function insideRepository(path) {
  // The nearest folder that exists tells where links lead.
  let existing = resolve(path);
  while (!existsSync(existing)) existing = dirname(existing);
  const from = relative(realpathSync(repository), join(realpathSync(existing), relative(existing, resolve(path))));
  return from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}

function setSecrets(directory, repo) {
  const values = [
    [passwordSecret, readFileSync(join(directory, 'password.txt'), 'utf8').trim()],
    [keystoreSecret, readFileSync(join(directory, keystoreName)).toString('base64')],
  ];
  // Values go through standard input, so they never show in the process list.
  for (const [name, value] of values) run('gh', ['secret', 'set', name, '--repo', repo], { input: value, hint: ghHint });
  console.log(`Set ${values.map(([name]) => name).join(' and ')} on ${repo}.`);
}

function create(directory, repo, upload) {
  if (insideRepository(directory)) throw new Error('Keep the key outside the repository');
  const keystore = join(directory, keystoreName);
  if (existsSync(keystore)) throw new Error(`${keystore} already exists. A second key could not update apps signed with this one; to upload it, use \`android-key.mjs secrets\`.`);
  // Fail before there is a key that was never uploaded.
  if (upload) run('gh', ['auth', 'status'], { hint: ghHint });
  run('keytool', ['-help'], { hint: javaHint });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const password = randomBytes(32).toString('base64url');
  writeFileSync(join(directory, 'password.txt'), `${password}\n`, { mode: 0o600, flag: 'wx' });
  try {
    run('keytool', ['-genkeypair', '-keystore', keystore, '-storetype', 'PKCS12', '-alias', alias, '-keyalg', 'RSA', '-keysize', '4096',
      '-validity', '10950', '-dname', 'CN=Quotient', '-storepass:env', 'STORE_PASSWORD', '-keypass:env', 'STORE_PASSWORD'],
    { env: { ...process.env, STORE_PASSWORD: password }, hint: javaHint });
  } catch (error) {
    rmSync(join(directory, 'password.txt'));
    throw error;
  }
  chmodSync(keystore, 0o600);
  writeFileSync(join(directory, 'keystore.base64'), readFileSync(keystore).toString('base64'), { mode: 0o600 });
  console.log(`Created ${keystore}
Certificate SHA-256: ${certificate(keystore, alias, password)}

BACK UP ${directory} NOW, somewhere private and not only on this computer.
If this key is lost, or the GitHub secrets are replaced by another key, installed apps can never be updated
again: every user has to uninstall Quotient and install it anew. Anyone who gets the key can sign updates.
`);
  if (upload) setSecrets(directory, repo);
  else console.log(`Set these repository secrets (or run \`node scripts/android-key.mjs secrets\`):
  gh secret set ${passwordSecret} --repo ${repo} < "${join(directory, 'password.txt')}"
  gh secret set ${keystoreSecret} --repo ${repo} < "${join(directory, 'keystore.base64')}"`);
}

function main() {
  const { values, positionals: [command, ...rest] } = parseArgs({ allowPositionals: true, options: {
    dir: { type: 'string', default: join(homedir(), '.quotient-android-key') }, repo: { type: 'string', default: 'tbarnavon/quotient' },
    'set-secrets': { type: 'boolean' }, 'old-keystore': { type: 'string' },
  } });
  if (command === 'create') create(resolve(values.dir), values.repo, values['set-secrets']);
  else if (command === 'secrets') setSecrets(resolve(values.dir), values.repo);
  else if (command === 'sign' && rest.length === 2 && values['old-keystore']) signInCi(rest[0], rest[1], values['old-keystore']);
  else throw new Error('Usage: android-key.mjs create [--set-secrets] | secrets | sign <apk> <output> --old-keystore FILE');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
