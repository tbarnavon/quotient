import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { connect as tcpConnect, createServer as tcpServer, type AddressInfo } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { forwarderScript, gatewayControl, startGateway, type GatewayOptions } from '../src/gateway.js';
import { blockedAddress, domainAllowed, domainError, patternCovered } from '../src/network-rules.js';

const run = promisify(execFile);
const publicAddress = '93.184.216.34';

test('custom domains must be hostnames, and wildcards must not span unrelated owners', () => {
  for (const good of ['example.com', 'a.b.example.co.uk', 'xn--bcher-kva.example', '*.example.com', '*.docs.github.io', 'co.uk', 'my_bucket.example.com']) assert.equal(domainError(good), undefined, good);
  for (const bad of ['Example.com', 'localhost', 'example', '127.0.0.1', '10.0.0.1', '[::1]', '::1', '0x7f.0x1', 'example.com:443', 'example.com/path', 'https://example.com', 'example.com.', '-a.com', 'a..com', 'bücher.de', '*', '*.com', '*.co.uk', '*.com.au', '*.github.io', '*.amazonaws.com', '*.s3.amazonaws.com', 'a.*.com', '*example.com']) {
    assert.ok(domainError(bad), bad);
  }
});

test('wildcards cover subdomains only', () => {
  assert.ok(domainAllowed('a.example.com', ['*.example.com'])); assert.ok(domainAllowed('a.b.example.com', ['*.example.com']));
  assert.ok(!domainAllowed('example.com', ['*.example.com'])); assert.ok(!domainAllowed('badexample.com', ['*.example.com', 'example.com.evil.net']));
  assert.ok(patternCovered('*.a.example.com', ['*.example.com'])); assert.ok(patternCovered('x.example.com', ['*.example.com']));
  assert.ok(!patternCovered('*.example.com', ['example.com', 'a.example.com'])); assert.ok(!patternCovered('*.example.com', ['*.a.example.com']));
});

test('only public unicast addresses may be connected to', () => {
  for (const address of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.168.1.1', '198.18.0.1', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:93.184.216.34', '64:ff9b::a00:1', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd12:3456::1', 'ff02::1', '2001::1', '2001:db8::1', '2002:7f00:1::', '100::1', 'not-an-address']) assert.ok(blockedAddress(address), address);
  for (const address of [publicAddress, '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '2a00:1450:4001::200e']) assert.ok(!blockedAddress(address), address);
});

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
/** A real TLS server standing in for the internet, with its own CA. */
async function upstream(t: any, root: string, names: string[], handler: Handler) {
  const key = join(root, 'up.key'), cert = join(root, 'up.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=test', '-addext', `subjectAltName=${names.map(name => `DNS:${name}`).join(',')}`], { stdio: 'ignore' });
  const server = httpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, handler);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { port: (server.address() as AddressInfo).port, ca: readFileSync(cert, 'utf8') };
}

async function setup(t: any, handler: Handler, options: Partial<GatewayOptions> & { names?: string[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'qg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const names = options.names ?? ['allowed.test', 'other.test', 'registry.npmjs.org'];
  const server = await upstream(t, root, names, handler);
  const resolved: string[] = [], connected: [string, string][] = [], lines: string[] = [];
  const directory = join(root, 'g');
  const gateway = await startGateway({
    directory, log: line => lines.push(line),
    resolve: async host => { resolved.push(host); return [{ address: publicAddress, family: 4 }]; },
    connect: (address, host) => { connected.push([address, host]); return tlsConnect({ host: '127.0.0.1', port: server.port, servername: host, ca: server.ca }); },
    ...options,
  });
  t.after(() => gateway.close());
  const one = randomUUID(), two = randomUUID();
  const state = (global: string[], projects: Record<string, string[]> = {}) => gateway.setState({ policy: { global, projects }, sandboxes: { [one]: '/projects/one', [two]: 'scratch' } });
  return { root, directory, gateway, one, two, state, resolved, connected, lines, server };
}

/** CONNECT over the sandbox's socket; resolves with the reply status line and, when accepted, the socket. */
function open(directory: string, id: string, authority: string): Promise<{ status: number; body: string; socket: import('node:net').Socket }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: join(directory, id, 'proxy.sock'), method: 'CONNECT', path: authority });
    req.on('connect', (res, socket, head) => {
      if (res.statusCode === 200) return resolve({ status: 200, body: '', socket });
      let body = head.toString(); socket.on('data', d => { body += d; }); socket.on('end', () => resolve({ status: res.statusCode!, body, socket }));
    });
    req.on('error', reject); req.end();
  });
}
async function secure(directory: string, id: string, host: string): Promise<TLSSocket> {
  const tunnel = await open(directory, id, `${host}:443`);
  assert.equal(tunnel.status, 200);
  const socket = tlsConnect({ socket: tunnel.socket, servername: host, ca: readFileSync(join(directory, id, 'ca.pem'), 'utf8') });
  await new Promise<void>((done, fail) => { socket.once('secureConnect', done); socket.once('error', fail); });
  return socket;
}
/** Sends one raw request through a tunnel and returns the whole reply. */
async function send(directory: string, id: string, host: string, head: string, body = ''): Promise<{ status: number; text: string }> {
  const socket = await secure(directory, id, host);
  socket.write(`${head}\r\nConnection: close\r\n\r\n${body}`);
  let text = '';
  for await (const chunk of socket) { text += chunk; }
  return { status: Number(text.split(' ')[1]), text };
}
const get = (s: Awaited<ReturnType<typeof setup>>, id: string, host: string, path = '/') => send(s.directory, id, host, `GET ${path} HTTP/1.1\r\nHost: ${host}`);

test('only bodiless GET and HEAD reach the host, without credentials, and the log has no paths', async t => {
  const seen: { method: string; url: string; headers: IncomingMessage['headers'] }[] = [];
  const s = await setup(t, (req, res) => {
    seen.push({ method: req.method!, url: req.url!, headers: req.headers });
    if (req.url === '/redirect') { res.writeHead(302, { Location: 'https://elsewhere.test/x' }); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(req.method === 'HEAD' ? undefined : 'payload');
  });
  await s.state(['allowed.test']);
  const ok = await send(s.directory, s.one, 'allowed.test', 'GET /secret?q=1 HTTP/1.1\r\nHost: allowed.test\r\nAuthorization: Bearer t\r\nProxy-Authorization: Basic x\r\nCookie: a=b\r\nX-HTTP-Method-Override: PUT\r\nAccept: */*');
  assert.equal(ok.status, 200); assert.match(ok.text, /payload/);
  assert.equal(seen[0]!.url, '/secret?q=1'); assert.equal(seen[0]!.headers.host, 'allowed.test'); assert.equal(seen[0]!.headers.accept, '*/*');
  for (const name of ['authorization', 'proxy-authorization', 'cookie', 'x-http-method-override']) assert.equal(seen[0]!.headers[name], undefined, name);
  assert.equal((await send(s.directory, s.one, 'allowed.test', 'HEAD / HTTP/1.1\r\nHost: allowed.test:443')).status, 200);
  assert.equal((await send(s.directory, s.one, 'allowed.test', 'GET https://allowed.test/abs HTTP/1.1\r\nHost: allowed.test')).status, 200);
  assert.equal(seen.at(-1)!.url, '/abs');
  const redirect = await get(s, s.one, 'allowed.test', '/redirect');
  assert.equal(redirect.status, 302); assert.match(redirect.text, /location: https:\/\/elsewhere\.test\/x/i);
  const reached = seen.length;
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'PROPFIND']) assert.equal((await send(s.directory, s.one, 'allowed.test', `${method} / HTTP/1.1\r\nHost: allowed.test`)).status, 405, method);
  assert.equal((await send(s.directory, s.one, 'allowed.test', 'GET / HTTP/1.1\r\nHost: allowed.test\r\nContent-Length: 4', 'data')).status, 400);
  assert.equal((await send(s.directory, s.one, 'allowed.test', 'GET / HTTP/1.1\r\nHost: allowed.test\r\nTransfer-Encoding: chunked', '0\r\n\r\n')).status, 400);
  for (const head of ['GET / HTTP/1.1\r\nHost: other.test', 'GET https://other.test/ HTTP/1.1\r\nHost: allowed.test', 'GET http://allowed.test/ HTTP/1.1\r\nHost: allowed.test', 'GET https://allowed.test:8443/ HTTP/1.1\r\nHost: allowed.test']) {
    assert.equal((await send(s.directory, s.one, 'allowed.test', head)).status, 403, head);
  }
  // Connection: close from the helper would hide the upgrade, so send it raw.
  const socket = await secure(s.directory, s.one, 'allowed.test');
  socket.write('GET / HTTP/1.1\r\nHost: allowed.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  let upgraded = ''; for await (const chunk of socket) upgraded += chunk;
  assert.match(upgraded, /^HTTP\/1\.1 403/);
  assert.equal(seen.length, reached);
  assert.match(s.lines[0]!, new RegExp(`^\\S+ sandbox=${s.one} host=allowed\\.test method=GET status=200 bytes=7$`));
  assert.doesNotMatch(s.lines.join('\n'), /secret|q=1/);
});

test('other ports, IP literals and plain HTTP are refused', async t => {
  const s = await setup(t, (_req, res) => res.end('no'));
  await s.state(['allowed.test']);
  for (const authority of ['allowed.test:80', 'allowed.test:8443', '127.0.0.1:443', '93.184.216.34:443', '[::1]:443', 'localhost:443']) {
    const refused = await open(s.directory, s.one, authority);
    assert.equal(refused.status, 403, authority);
  }
  const plain = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ socketPath: join(s.directory, s.one, 'proxy.sock'), method: 'GET', path: 'http://allowed.test/a', headers: { host: 'allowed.test' } }, res => {
      let body = ''; res.on('data', d => { body += d; }); res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('error', reject); req.end();
  });
  assert.equal(plain.status, 403); assert.match(plain.body, /plain HTTP/);
  assert.equal(s.connected.length, 0);
});

test('a refused domain is named with the way to ask for it, recorded per sandbox, and never looked up', async t => {
  const s = await setup(t, (_req, res) => res.end('yes'));
  await s.state([], { '/projects/one': ['allowed.test'] });
  assert.equal((await get(s, s.one, 'allowed.test')).status, 200);
  const other = await get(s, s.two, 'allowed.test');
  assert.equal(other.status, 403); assert.match(other.text, /allowed\.test is not allowed.*request_network/);
  await get(s, s.two, 'allowed.test');
  assert.deepEqual(s.gateway.takeBlocked(s.one), []);
  assert.deepEqual(await gatewayControl(s.directory).takeBlocked(s.two), ['allowed.test']);
  assert.deepEqual(s.gateway.takeBlocked(s.two), []);
  assert.deepEqual(s.resolved, ['allowed.test']);
  // One sandbox's folder holds only its own socket.
  assert.ok(existsSync(join(s.directory, s.one, 'proxy.sock')));
  assert.ok(!existsSync(join(s.directory, s.one, 'control.sock')));
});

test('a name is resolved once, private answers are refused, and the checked address is the one used', async t => {
  let answers = [{ address: publicAddress, family: 4 }], lookups = 0;
  const s = await setup(t, (_req, res) => res.end('yes'), { resolve: async () => { lookups++; return answers; } });
  await s.state(['allowed.test']);
  assert.equal((await get(s, s.one, 'allowed.test')).status, 200);
  assert.equal(lookups, 1); assert.deepEqual(s.connected, [[publicAddress, 'allowed.test']]);
  for (const address of ['127.0.0.1', '169.254.169.254', '10.0.0.5', '::1', '::ffff:10.0.0.1', 'fd00::1']) {
    answers = [{ address, family: address.includes(':') ? 6 : 4 }];
    const refused = await get(s, s.one, 'allowed.test');
    assert.equal(refused.status, 403, address); assert.match(refused.text, /public address/);
  }
  assert.equal(s.connected.length, 1);
  answers = [{ address: '10.0.0.5', family: 4 }, { address: publicAddress, family: 4 }];
  assert.equal((await get(s, s.one, 'allowed.test')).status, 200);
  assert.equal(s.connected.at(-1)![0], publicAddress);
});

test('a certificate that does not verify for the host is refused', async t => {
  const s = await setup(t, (_req, res) => res.end('forged'), { names: ['someone-else.test'] });
  await s.state(['allowed.test']);
  const reply = await get(s, s.one, 'allowed.test');
  assert.equal(reply.status, 502); assert.doesNotMatch(reply.text, /forged/);
});

test('removing access or a sandbox closes what it no longer allows', async t => {
  let closed = 0;
  const s = await setup(t, (req, res) => { res.writeHead(200); res.write('start'); req.socket.once('close', () => closed++); });
  const both = () => s.state([], { '/projects/one': ['allowed.test', 'other.test'], scratch: ['allowed.test'] });
  await both();
  const streams = await Promise.all([[s.one, 'allowed.test'], [s.one, 'other.test'], [s.two, 'allowed.test']].map(async ([id, host]) => {
    const socket = await secure(s.directory, id!, host!);
    const state = { closed: false };
    socket.on('close', () => { state.closed = true; }); socket.on('error', () => {});
    socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
    await new Promise<void>(done => socket.once('data', () => done()));
    return state;
  }));
  await s.state([], { '/projects/one': ['other.test'], scratch: ['allowed.test'] });
  await delay(100);
  assert.deepEqual(streams.map(stream => stream.closed), [true, false, false]); assert.equal(closed, 1);
  await s.gateway.setState({ policy: { global: ['allowed.test', 'other.test'], projects: {} }, sandboxes: { [s.one]: '/projects/one' } });
  await delay(100);
  assert.deepEqual(streams.map(stream => stream.closed), [true, false, true]);
  assert.ok(!existsSync(join(s.directory, s.two)));
});

test('the connection limit and idle timeout are enforced per sandbox', async t => {
  const s = await setup(t, (_req, res) => res.end(), { maxConnections: 2, idleMs: 300 });
  await s.state(['allowed.test']);
  const first = await secure(s.directory, s.one, 'allowed.test'), second = await secure(s.directory, s.one, 'allowed.test');
  await assert.rejects(open(s.directory, s.one, 'allowed.test:443'));
  (await secure(s.directory, s.two, 'allowed.test')).destroy();
  first.on('error', () => {}); second.on('error', () => {});
  await Promise.all([first, second].map(socket => new Promise<void>(done => { socket.once('close', () => done()); socket.resume(); })));
  (await secure(s.directory, s.one, 'allowed.test')).destroy();
});

test('a restarted gateway serves a mounted sandbox folder again, with the policy it is sent', async t => {
  const s = await setup(t, (_req, res) => res.end('yes'));
  await s.state(['allowed.test']);
  const folder = join(s.directory, s.one), before = readFileSync(join(folder, 'ca.pem'), 'utf8');
  await s.gateway.close();
  const again = await startGateway({ directory: s.directory, log: () => {} });
  t.after(() => again.close());
  assert.ok(existsSync(folder));
  await gatewayControl(s.directory).setState({ policy: { global: [], projects: {} }, sandboxes: { [s.one]: 'scratch' } });
  assert.notEqual(readFileSync(join(folder, 'ca.pem'), 'utf8'), before);
  assert.equal((await get(s as never, s.one, 'allowed.test')).status, 403);
  await assert.rejects(gatewayControl(s.directory).setState({ policy: { global: [], projects: {} }, sandboxes: { '../x': 'scratch' } }), /Invalid gateway state/);
});

/** Runs the forwarder as a sandbox would and returns the environment its tools get. */
async function forwarder(t: any, s: Awaited<ReturnType<typeof setup>>) {
  const free = tcpServer(); await new Promise<void>(done => free.listen(0, '127.0.0.1', done));
  const port = (free.address() as AddressInfo).port; await new Promise(done => free.close(done));
  const folder = join(s.directory, s.one), home = join(s.root, 'home');
  const child = spawn(process.execPath, [join(folder, 'forward.mjs')], { env: { PATH: process.env.PATH, HOME: home, TMPDIR: join(s.root, 'tmp'), QUOTIENT_PROXY_SOCKET: join(folder, 'proxy.sock'), QUOTIENT_PROXY_PORT: String(port) }, stdio: ['ignore', 'inherit', 'inherit'] });
  t.after(() => { child.kill('SIGKILL'); });
  for (let attempt = 0; ; attempt++) {
    const up = await new Promise<boolean>(done => { const socket = tcpConnect(port, '127.0.0.1', () => { socket.destroy(); done(true); }); socket.on('error', () => done(false)); });
    if (up) break;
    assert.ok(attempt < 100, 'forwarder did not start'); await delay(50);
  }
  return { home, proxy: `http://127.0.0.1:${port}`, folder };
}

test('curl downloads through the forwarder and the sandbox socket, and nothing else gets out', async t => {
  const s = await setup(t, (_req, res) => res.end('through the gateway'));
  await s.state(['allowed.test']);
  const { home, proxy, folder } = await forwarder(t, s);
  assert.match(forwarderScript, /127\.0\.0\.1/);
  assert.match(readFileSync(join(home, '.m2/settings.xml'), 'utf8'), /<protocol>https<\/protocol><host>127\.0\.0\.1<\/host>/);
  assert.equal(readFileSync(join(home, '.config/pnpm/rc'), 'utf8'), `store-dir=${home}/.pnpm-store\n`);
  const curl = (...args: string[]) => run('curl', ['-sS', '--noproxy', '', '--proxy', proxy, '--cacert', join(folder, 'bundle.pem'), '-w', ' %{http_code}', ...args]).then(r => r.stdout);
  assert.equal(await curl('https://allowed.test/file'), 'through the gateway 200');
  assert.match(await curl('https://other.test/'), /other\.test is not allowed.*request_network.*\n 403$/);
  assert.match(await curl('--data', 'code', 'https://allowed.test/'), /download-only.*\n 405$/);
  assert.match(await curl('--upload-file', join(folder, 'ca.pem'), 'https://allowed.test/'), /405$/);
  assert.deepEqual(s.gateway.takeBlocked(s.one), ['other.test']);
  // Python's strict certificate checks are the pickiest of the common tools.
  const python = await run('python3', ['-I', '-c', 'import ssl,sys,urllib.request as u\nc=ssl.create_default_context(cafile=sys.argv[2])\nc.verify_flags|=ssl.VERIFY_X509_STRICT\nprint(u.build_opener(u.ProxyHandler({"https":sys.argv[1]}),u.HTTPSHandler(context=c)).open("https://allowed.test/").read().decode())', proxy, join(folder, 'ca.pem')]);
  assert.equal(python.stdout.trim(), 'through the gateway');
});

test('npm installs from a registry behind the gateway', async t => {
  let tarball = Buffer.alloc(0);
  const methods: string[] = [];
  const s = await setup(t, (req, res) => {
    methods.push(req.method!);
    if (req.url === '/quotient-probe/-/quotient-probe-1.0.0.tgz') return void res.end(tarball);
    if (req.url !== '/quotient-probe') { res.writeHead(404); return void res.end('{}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ name: 'quotient-probe', 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { name: 'quotient-probe', version: '1.0.0', dist: {
      tarball: 'https://registry.npmjs.org/quotient-probe/-/quotient-probe-1.0.0.tgz', integrity: `sha512-${createHash('sha512').update(tarball).digest('base64')}` } } } }));
  });
  const source = join(s.root, 'source'), project = join(s.root, 'project');
  mkdirSync(source); mkdirSync(project);
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'quotient-probe', version: '1.0.0' }));
  writeFileSync(join(project, 'package.json'), '{}');
  execFileSync('npm', ['pack', '--pack-destination', s.root], { cwd: source, stdio: 'ignore', env: { PATH: process.env.PATH, HOME: join(s.root, 'pack-home') } });
  tarball = readFileSync(join(s.root, 'quotient-probe-1.0.0.tgz'));
  await s.state(['registry.npmjs.org']);
  const { home, proxy, folder } = await forwarder(t, s);
  await run('npm', ['install', 'quotient-probe'], { cwd: project, timeout: 60_000, env: { PATH: process.env.PATH, HOME: home, HTTPS_PROXY: proxy, NODE_EXTRA_CA_CERTS: join(folder, 'ca.pem'),
    npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false', npm_config_registry: 'https://registry.npmjs.org/' } });
  assert.ok(existsSync(join(project, 'node_modules/quotient-probe/package.json')));
  assert.deepEqual([...new Set(methods)], ['GET']);
});
