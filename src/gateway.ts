// The download-only gateway: the one process that gives sandboxes anything from the internet. It holds no Docker
// socket, credentials, workspace or data, and uses Node built-ins only.
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect as tlsConnect, createSecureContext, rootCertificates, TLSSocket, type SecureContext } from 'node:tls';
import { Transform, type Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import { pipeline } from 'node:stream/promises';
import { lookup } from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { blockedAddress, domainAllowed, isHostname, type NetworkPolicy } from './network-rules.js';

export type GatewayState = { policy: NetworkPolicy; sandboxes: Record<string, string> };
export type Address = { address: string; family: number };
export type GatewayOptions = {
  directory: string;
  resolve?: (host: string) => Promise<Address[]>;
  /** Returns a TLS connection to `address` that verifies the certificate for `host`. */
  connect?: (address: string, host: string) => TLSSocket;
  log?: (line: string) => void;
  idleMs?: number;
  maxConnections?: number;
};
export type Gateway = { setState(state: GatewayState): Promise<void>; takeBlocked(id: string): string[]; close(): Promise<void> };

/** A Unix socket path holds about 107 bytes; `<directory>/<uuid>/proxy.sock` must fit. */
export const maxDirectory = 58;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const maxBlocked = 50;

const forwarder = (serve: string) => `import { createServer, connect } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
const socket = process.env.QUOTIENT_PROXY_SOCKET ?? '/run/quotient/proxy.sock';
const port = Number(process.env.QUOTIENT_PROXY_PORT ?? 3128);
const home = process.env.HOME;
for (const dir of [home + '/.m2', home + '/.config/pnpm', process.env.TMPDIR]) if (dir) mkdirSync(dir, { recursive: true });
const create = (path, content) => { try { writeFileSync(path, content, { flag: 'wx' }); } catch (error) { if (error.code !== 'EEXIST') throw error; } };
// pnpm 10 and older; newer ones read pnpm_config_store_dir. npm would warn about that key in an environment variable.
create(home + '/.config/pnpm/rc', 'store-dir=' + home + '/.pnpm-store\\n');
// Maven's own transport ignores the JVM's proxy properties. An existing file is left alone.
const proxy = protocol => '<proxy><id>quotient-' + protocol + '</id><active>true</active><protocol>' + protocol + '</protocol><host>127.0.0.1</host><port>' + port + '</port><nonProxyHosts>localhost|127.0.0.1</nonProxyHosts></proxy>';
create(home + '/.m2/settings.xml', '<settings><proxies>' + proxy('https') + proxy('http') + '</proxies></settings>\\n');
createServer(client => {
${serve}
}).listen(port, '127.0.0.1');
`;
/** Runs inside each sandbox: pipes a local port to the sandbox's gateway socket, the only way out. */
export const forwarderScript = forwarder(`  const upstream = connect(socket);
  client.on('error', () => upstream.destroy()); upstream.on('error', () => client.destroy());
  client.pipe(upstream).pipe(client);`);
/** The same for a sandbox made while the gateway is not running: until it is, this refuses and logs the host. */
export const waitingForwarderScript = forwarder(`  let connected = false;
  const upstream = connect(socket, () => { connected = true; client.pipe(upstream).pipe(client); });
  client.on('error', () => upstream.destroy());
  upstream.on('error', error => {
    if (connected || !['ENOENT', 'ECONNREFUSED'].includes(error.code)) return client.destroy();
    client.setTimeout(10000, () => client.destroy());
    client.once('data', head => {
      const host = /^CONNECT ([a-z0-9._-]+):\\d+ /i.exec(head.toString('latin1'))?.[1].toLowerCase();
      if (host) console.log('quotient-refused ' + host);
      const text = 'Quotient: ' + (host ? host + ' is not allowed for this sandbox. Ask for access with the request_network tool, then retry.' : 'plain HTTP is refused. Use an https:// URL.') + '\\n';
      client.end('HTTP/1.1 403 Forbidden\\r\\nContent-Type: text/plain; charset=utf-8\\r\\nContent-Length: ' + text.length + '\\r\\nConnection: close\\r\\n\\r\\n' + text);
    });
  });`);

const hopByHop = ['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
// Credentials, and headers that would turn a GET into another method on some servers.
const stripped = ['authorization', 'proxy-authorization', 'proxy-authenticate', 'cookie', 'cookie2', 'x-http-method', 'x-http-method-override', 'x-method-override', 'expect', 'content-length'];
function forwardHeaders(headers: IncomingHttpHeaders, drop: readonly string[]): Record<string, string | string[]> {
  const named = String(headers.connection ?? '').toLowerCase().split(',').map(name => name.trim());
  return Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string | string[]] =>
    entry[1] !== undefined && !hopByHop.includes(entry[0]) && !named.includes(entry[0]) && !drop.includes(entry[0])));
}

const run = promisify(execFile);
const openssl = (args: string[]) => run('openssl', args, { timeout: 20000 });
/** The CA lives in a private temporary folder for as long as the process; only its certificate is copied out. */
async function certificates() {
  const directory = await mkdtemp(join(tmpdir(), 'quotient-ca-'));
  const path = (name: string) => join(directory, name);
  for (const name of ['ca.key', 'leaf.key']) await writeFile(path(name), generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  await openssl(['req', '-x509', '-new', '-key', path('ca.key'), '-subj', '/CN=Quotient gateway CA', '-days', '3650', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-out', path('ca.pem')]);
  // Java reads only entries marked as trusted.
  await openssl(['pkcs12', '-export', '-nokeys', '-in', path('ca.pem'), '-out', path('truststore.p12'), '-passout', 'pass:changeit', '-jdktrust', 'anyExtendedKeyUsage']);
  const ca = await readFile(path('ca.pem'), 'utf8'), truststore = await readFile(path('truststore.p12')), key = await readFile(path('leaf.key'));
  const contexts = new Map<string, Promise<SecureContext>>();
  let serial = 0;
  async function issue(host: string): Promise<SecureContext> {
    const out = path(`leaf-${++serial}.pem`);
    await openssl(['req', '-x509', '-new', '-key', path('leaf.key'), '-subj', '/CN=quotient', '-CA', path('ca.pem'), '-CAkey', path('ca.key'), '-days', '397',
      '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'keyUsage=critical,digitalSignature', '-addext', 'extendedKeyUsage=serverAuth', '-addext', `subjectAltName=DNS:${host}`, '-out', out]);
    const cert = await readFile(out, 'utf8'); await rm(out);
    return createSecureContext({ key, cert });
  }
  return {
    ca, truststore,
    context(host: string): Promise<SecureContext> {
      let context = contexts.get(host);
      if (!context) {
        context = issue(host); contexts.set(host, context);
        context.catch(() => contexts.delete(host));
        if (contexts.size > 500) contexts.delete(contexts.keys().next().value!);
      }
      return context;
    },
    close: () => rm(directory, { recursive: true, force: true }),
  };
}

type Connection = { socket: Duplex; host: string };
type Sandbox = { id: string; project: string; server: Server; connections: Set<Connection>; blocked: Set<string> };

export async function startGateway(options: GatewayOptions): Promise<Gateway> {
  const { directory } = options;
  if (Buffer.byteLength(directory) > maxDirectory) throw new Error(`The gateway directory path must be at most ${maxDirectory} characters`);
  const resolve = options.resolve ?? (host => lookup(host, { all: true }));
  const connect = options.connect ?? ((address, host) => tlsConnect({ host: address, port: 443, servername: host, ALPNProtocols: ['http/1.1'] }));
  const log = options.log ?? (line => console.log(line));
  const idleMs = options.idleMs ?? 120_000;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const certs = await certificates();
  const sandboxes = new Map<string, Sandbox>();
  let policy: NetworkPolicy = { global: [], projects: {} }, total = 0;
  const allowed = (sandbox: Sandbox, host: string) => sandboxes.get(sandbox.id) === sandbox
    && domainAllowed(host, [...policy.global, ...(Object.hasOwn(policy.projects, sandbox.project) ? policy.projects[sandbox.project]! : [])]);
  const record = (sandbox: Sandbox, host: string) => { if (sandbox.blocked.size < maxBlocked) sandbox.blocked.add(host); };
  const report = (sandbox: Sandbox, host: string, method: string, status: number, bytes: number) =>
    log(`${new Date().toISOString()} sandbox=${sandbox.id} host=${host} method=${method} status=${status} bytes=${bytes}`);
  const text = (res: ServerResponse, status: number, message: string) => {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(message), Connection: 'close' });
    res.end(message);
  };
  const answer = (socket: Duplex, status: string, message: string) =>
    socket.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(message)}\r\nConnection: close\r\n\r\n${message}`);

  async function open(host: string, addresses: Address[]): Promise<TLSSocket> {
    let failure: unknown;
    // IPv4 first: many hosts have no IPv6 route.
    for (const { address } of [...addresses].sort((a, b) => a.family - b.family).slice(0, 4)) {
      const socket = connect(address, host);
      try {
        await new Promise<void>((done, fail) => {
          const timer = setTimeout(() => fail(new Error('Connection timed out')), 15_000);
          socket.once('secureConnect', () => { clearTimeout(timer); done(); });
          socket.once('error', error => { clearTimeout(timer); fail(error); });
        });
        if (!socket.authorized) throw socket.authorizationError;
        return socket;
      } catch (error) { failure = error; socket.destroy(); }
    }
    throw failure;
  }

  const sessions = new WeakMap<object, { sandbox: Sandbox; host: string }>();
  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { sandbox, host } = sessions.get(req.socket)!, method = req.method!;
    let bytes = 0;
    const refuse = (status: number, message: string) => { report(sandbox, host, method, status, 0); text(res, status, `Quotient gateway: ${message}\n`); };
    if (!allowed(sandbox, host)) {
      record(sandbox, host);
      return refuse(403, `${host} is not allowed for this sandbox. Ask for access with the request_network tool (domains: ["${host}"]), then retry.`);
    }
    if (method !== 'GET' && method !== 'HEAD') return refuse(405, `${method} is refused. Network access is download-only (GET and HEAD).`);
    if (req.headers.upgrade !== undefined) return refuse(403, 'Protocol upgrades are refused.');
    if (req.headers['transfer-encoding'] !== undefined || (req.headers['content-length'] ?? '0') !== '0') return refuse(400, 'Request bodies are refused. Network access is download-only.');
    const named = req.headers.host?.toLowerCase();
    if (named !== host && named !== `${host}:443`) return refuse(403, `The Host header differs from the connected host ${host}.`);
    let path = req.url!;
    if (!path.startsWith('/')) {
      let url: URL | undefined;
      try { url = new URL(path); } catch { /* refused below */ }
      if (url?.protocol !== 'https:' || url.hostname !== host || url.port || url.username || url.password) return refuse(403, `The request URL differs from the connected host ${host}.`);
      path = url.pathname + url.search;
    }
    let socket: TLSSocket;
    try {
      const addresses = (await resolve(host)).filter(entry => !blockedAddress(entry.address));
      if (!addresses.length) return refuse(403, `${host} does not resolve to a public address.`);
      socket = await open(host, addresses);
    } catch (error) { return refuse(502, `Cannot reach ${host}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`); }
    // Access can be removed while the address is being looked up and connected.
    if (res.destroyed || !allowed(sandbox, host)) { socket.destroy(); return void res.destroy(); }
    res.once('close', () => socket.destroy());
    socket.setTimeout(idleMs, () => socket.destroy());
    try {
      const upstream = await new Promise<IncomingMessage>((done, fail) => {
        const outgoing = request({ createConnection: () => socket, host, method, path, maxHeaderSize: 32 * 1024,
          headers: { ...forwardHeaders(req.headers, stripped), host, connection: 'close' } }, done);
        outgoing.on('error', fail);
        outgoing.on('upgrade', () => fail(new Error('Unexpected upgrade')));
        outgoing.on('close', () => fail(new Error('Connection closed')));
        outgoing.end();
      });
      res.writeHead(upstream.statusCode!, forwardHeaders(upstream.headers, ['proxy-authenticate']));
      await pipeline(upstream, new Transform({ transform(chunk, _encoding, done) { bytes += chunk.length; done(null, chunk); } }), res);
      report(sandbox, host, method, upstream.statusCode!, bytes);
    } catch (error) {
      if (!res.headersSent) return refuse(502, `Request to ${host} failed: ${(error as Error).message}`);
      report(sandbox, host, method, res.statusCode, bytes);
      res.destroy();
    } finally { socket.destroy(); }
  }
  // Never listens: it only parses the requests inside terminated tunnels.
  const inner = createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => { serve(req, res).catch(error => { console.error(String(error)); res.destroy(); }); });
  inner.on('upgrade', (req, socket) => {
    const { sandbox, host } = sessions.get(req.socket)!;
    report(sandbox, host, req.method!, 403, 0);
    answer(socket, '403 Forbidden', 'Quotient gateway: protocol upgrades are refused.\n');
  });

  async function tunnel(sandbox: Sandbox, req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => socket.destroy());
    const match = /^([^:]+):443$/.exec(req.url ?? ''), host = match?.[1]!.toLowerCase();
    if (!host || !isHostname(host)) {
      report(sandbox, 'refused', 'CONNECT', 403, 0);
      return void answer(socket, '403 Forbidden', 'Quotient gateway: only HTTPS to a hostname on port 443 is allowed.\n');
    }
    // A client waits for the reply before it starts TLS.
    if (head.length) return void socket.destroy();
    // A host that is not allowed still gets a tunnel, so the refusal inside it reaches the tool's output.
    const context = await certs.context(host);
    if (socket.destroyed) return;
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    // The TLS socket takes over the traffic, so the raw socket's idle timer would fire on a busy tunnel.
    (socket as Socket).setTimeout(0);
    const secure = new TLSSocket(socket as never, { isServer: true, secureContext: context, ALPNProtocols: ['http/1.1'] });
    secure.on('error', () => socket.destroy());
    secure.setTimeout(idleMs, () => socket.destroy());
    socket.once('close', () => secure.destroy());
    const connection = { socket, host };
    sandbox.connections.add(connection); socket.once('close', () => sandbox.connections.delete(connection));
    sessions.set(secure, { sandbox, host });
    inner.emit('connection', secure);
  }

  async function listen(server: Server, path: string, mode: number): Promise<void> {
    await rm(path, { force: true });
    await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(path, () => { server.off('error', fail); done(); }); });
    await chmod(path, mode);
  }
  async function add(id: string, project: string): Promise<void> {
    const folder = join(directory, id);
    // The folder itself is kept across restarts: a running sandbox has it mounted.
    await mkdir(folder, { recursive: true });
    await chmod(folder, 0o755);
    const files: Record<string, string | Buffer> = { 'ca.pem': certs.ca, 'bundle.pem': `${certs.ca}${rootCertificates.join('\n')}\n`, 'truststore.p12': certs.truststore, 'forward.mjs': forwarderScript };
    for (const [name, content] of Object.entries(files)) {
      await rm(join(folder, name), { force: true });
      await writeFile(join(folder, name), content);
      await chmod(join(folder, name), 0o644);
    }
    const sandbox: Sandbox = { id, project, connections: new Set(), blocked: new Set(), server: createServer({ maxHeaderSize: 16 * 1024 }) };
    const { server } = sandbox;
    server.maxConnections = options.maxConnections ?? 64;
    server.on('connection', socket => {
      if (++total > 512) socket.destroy();
      socket.once('close', () => total--);
      // Tunnels are forgotten by the HTTP server, so closing a sandbox destroys them from this list.
      const raw = { socket, host: '' };
      sandbox.connections.add(raw); socket.once('close', () => sandbox.connections.delete(raw));
      socket.setTimeout(idleMs, () => socket.destroy());
    });
    server.on('connect', (req, socket, head) => { tunnel(sandbox, req, socket, head).catch(error => { console.error(String(error)); socket.destroy(); }); });
    server.on('request', (req, res) => {
      let host = 'refused';
      try { const name = new URL(req.url!).hostname; if (isHostname(name)) host = name; } catch { /* not a proxy request */ }
      report(sandbox, host, req.method!, 403, 0);
      text(res, 403, 'Quotient gateway: plain HTTP is refused. Use an https:// URL.\n');
    });
    server.on('upgrade', (_req, socket) => answer(socket, '403 Forbidden', 'Quotient gateway: protocol upgrades are refused.\n'));
    // World-writable so any sandbox uid can connect; the parent directory and the single-folder mount keep others out.
    await listen(server, join(folder, 'proxy.sock'), 0o666);
    sandboxes.set(id, sandbox);
  }
  function drop(sandbox: Sandbox): void {
    sandboxes.delete(sandbox.id);
    sandbox.server.close();
    for (const connection of sandbox.connections) connection.socket.destroy();
  }
  async function apply(state: GatewayState): Promise<void> {
    // Only what was allowed until now is cut: a tunnel opened to report a refusal must be able to report it.
    const open = [...sandboxes.values()].flatMap(sandbox => [...sandbox.connections].filter(c => c.host && allowed(sandbox, c.host)).map(connection => ({ sandbox, connection })));
    policy = structuredClone(state.policy);
    for (const sandbox of [...sandboxes.values()]) if (!Object.hasOwn(state.sandboxes, sandbox.id)) drop(sandbox);
    for (const sandbox of sandboxes.values()) sandbox.project = state.sandboxes[sandbox.id]!;
    for (const { sandbox, connection } of open) if (!allowed(sandbox, connection.host)) connection.socket.destroy();
    for (const name of await readdir(directory)) if (uuid.test(name) && !Object.hasOwn(state.sandboxes, name)) await rm(join(directory, name), { recursive: true, force: true });
    for (const [id, project] of Object.entries(state.sandboxes)) if (uuid.test(id) && !sandboxes.has(id)) await add(id, project);
  }
  let applied: Promise<void> = Promise.resolve();
  const setState = (state: GatewayState): Promise<void> => {
    const next = applied.then(() => apply(state));
    applied = next.catch(() => {});
    return next;
  };
  const takeBlocked = (id: string): string[] => {
    const sandbox = sandboxes.get(id), hosts = [...sandbox?.blocked ?? []];
    sandbox?.blocked.clear();
    return hosts;
  };

  const control = createServer(async (req, res) => {
    const reply = (status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) { body += chunk; if (body.length > 1024 * 1024) return reply(413, {}); }
      if (req.method === 'PUT' && req.url === '/state') { await setState(parseState(JSON.parse(body))); return reply(200, { ok: true }); }
      if (req.method === 'POST' && req.url === '/blocked') return reply(200, { domains: takeBlocked(String(JSON.parse(body).id)) });
      reply(404, {});
    } catch (error) { console.error(`Gateway control request failed: ${String(error)}`); reply(400, { error: String(error) }); }
  });
  // Only the gateway's user, or root, can control it.
  await listen(control, join(directory, 'control.sock'), 0o600);

  return {
    setState, takeBlocked,
    async close() {
      await applied;
      control.closeAllConnections(); control.close();
      for (const sandbox of [...sandboxes.values()]) drop(sandbox);
      await certs.close();
    },
  };
}

function parseState(value: unknown): GatewayState {
  const state = value as GatewayState, strings = (list: unknown) => Array.isArray(list) && list.every(item => typeof item === 'string');
  const record = (entry: unknown): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry);
  if (!record(state) || !record(state.policy) || !strings(state.policy.global) || !record(state.policy.projects) || !Object.values(state.policy.projects).every(strings)
    || !record(state.sandboxes) || !Object.entries(state.sandboxes).every(([id, project]) => uuid.test(id) && typeof project === 'string')) throw new Error('Invalid gateway state');
  return state;
}

export type GatewayControl = { setState(state: GatewayState): Promise<void>; takeBlocked(id: string): Promise<string[]> };
export function gatewayControl(directory: string, timeoutMs = 10_000): GatewayControl {
  const send = <T>(method: string, path: string, value: unknown) => new Promise<T>((done, fail) => {
    const req = request({ socketPath: join(directory, 'control.sock'), method, path, agent: false, signal: AbortSignal.timeout(timeoutMs) }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('error', fail);
      res.on('end', () => {
        try { if (res.statusCode !== 200) throw new Error(`Gateway ${res.statusCode}: ${body.slice(0, 300)}`); done(JSON.parse(body) as T); }
        catch (error) { fail(error); }
      });
    });
    req.on('error', fail);
    req.end(JSON.stringify(value));
  });
  return {
    async setState(state) { await send('PUT', '/state', state); },
    async takeBlocked(id) { return (await send<{ domains: string[] }>('POST', '/blocked', { id })).domains; },
  };
}
