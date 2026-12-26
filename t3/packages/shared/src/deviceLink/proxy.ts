// A client of this server reaches a paired computer's own server at `/device-link/<secret>/…`.
// Requests and WebSocket upgrades go over a stream of the encrypted link, without the prefix.
// What comes back is served from this server's origin, so it is kept from acting as this server:
// no cookies either way, no service worker scope, and every response is sandboxed.
// oxlint-disable effecttsgo/node-builtin-import -- raw Node HTTP over link streams.
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

import { DEVICE_LINK_PATH_PREFIX } from "@t3tools/contracts";

import {
  browserApiCorsAllowedHeaders,
  browserApiCorsAllowedMethods,
  browserApiCorsExposedHeaders,
} from "../browserApiCors.ts";

const MAX_HEADER = 16 * 1024;

/** Not passed on to the other computer. */
const DROPPED_REQUEST = new Set([
  "cookie",
  "cookie2",
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "origin",
  "referer",
  "forwarded",
  "x-real-ip",
]);

/** Not passed back to the client. */
const DROPPED_RESPONSE = new Set([
  "set-cookie",
  "set-cookie2",
  "service-worker-allowed",
  "clear-site-data",
  "strict-transport-security",
  "alt-svc",
  "content-security-policy",
  "content-security-policy-report-only",
  "x-content-type-options",
  "referrer-policy",
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "transfer-encoding",
  "upgrade",
  "trailer",
]);

const FORCED_RESPONSE: Readonly<Record<string, string>> = {
  "content-security-policy": "sandbox",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  // As this server's own API: the desktop app and the hosted website are other origins. Nothing
  // here goes by cookies; the path is a secret and the computer behind it asks for a token.
  "access-control-allow-origin": "*",
  "access-control-expose-headers": browserApiCorsExposedHeaders.join(", "),
};

const SECRET = /^[A-Za-z0-9_-]{43}$/;

/** The secret and the path behind it, or undefined when the URL is not under the prefix. */
export function splitDevicePath(
  url: string,
): { readonly secret: string; readonly path: string } | undefined {
  if (!url.startsWith(DEVICE_LINK_PATH_PREFIX)) return undefined;
  const rest = url.slice(DEVICE_LINK_PATH_PREFIX.length);
  const end = rest.search(/[/?#]/);
  const secret = end === -1 ? rest : rest.slice(0, end);
  const tail = end === -1 ? "" : rest.slice(end);
  if (!SECRET.test(secret)) return { secret: "", path: "/" };
  return { secret, path: tail.startsWith("/") ? tail : `/${tail}` };
}

function requestHeaders(
  request: NodeHttp.IncomingMessage,
  upgrade: boolean,
): Record<string, string | Array<string>> {
  const headers: Record<string, string | Array<string>> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || DROPPED_REQUEST.has(name)) continue;
    if (name.startsWith("x-forwarded-") || name.startsWith("cf-")) continue;
    headers[name] = value;
  }
  if (upgrade) {
    headers.connection = "Upgrade";
    headers.upgrade = String(request.headers.upgrade ?? "websocket");
  } else {
    headers.connection = "close";
  }
  return headers;
}

function responseHeaders(
  incoming: NodeHttp.IncomingMessage,
): Record<string, string | Array<string>> {
  const headers: Record<string, string | Array<string>> = {};
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value === undefined || DROPPED_RESPONSE.has(name)) continue;
    if (name.startsWith("access-control-")) continue;
    headers[name] = value;
  }
  return { ...headers, ...FORCED_RESPONSE };
}

function refuse(response: NodeHttp.ServerResponse, status: number): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, { "content-length": 0, ...FORCED_RESPONSE, "cache-control": "no-store" });
  response.end();
}

function refuseUpgrade(socket: NodeStream.Duplex, status: number, text: string): void {
  const forced = Object.entries(FORCED_RESPONSE)
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join("");
  socket.end(`HTTP/1.1 ${status} ${text}\r\n${forced}Content-Length: 0\r\nConnection: close\r\n\r\n`);
}

/** Opens a stream to the computer behind a secret, or undefined for an unknown one. */
export type DialSecret = (secret: string) => (() => NodeStream.Duplex) | undefined;

export function proxyRequest(
  dial: DialSecret,
  request: NodeHttp.IncomingMessage,
  response: NodeHttp.ServerResponse,
): void {
  response.on("error", () => undefined);
  if (request.method === "OPTIONS") {
    request.resume();
    response.writeHead(204, {
      ...FORCED_RESPONSE,
      "access-control-allow-methods": browserApiCorsAllowedMethods.join(", "),
      "access-control-allow-headers": browserApiCorsAllowedHeaders.join(", "),
      "access-control-max-age": "600",
    });
    response.end();
    return;
  }
  const target = splitDevicePath(request.url ?? "");
  const connect = target === undefined ? undefined : dial(target.secret);
  if (target === undefined || connect === undefined) {
    request.resume();
    return refuse(response, 404);
  }
  let outgoing: NodeHttp.ClientRequest;
  try {
    outgoing = NodeHttp.request({
      method: request.method ?? "GET",
      path: target.path,
      headers: requestHeaders(request, false),
      maxHeaderSize: MAX_HEADER,
      createConnection: () => connect() as never,
    });
  } catch {
    request.resume();
    return refuse(response, 502);
  }
  outgoing.once("error", () => refuse(response, 502));
  outgoing.once("response", (incoming) => {
    response.writeHead(incoming.statusCode ?? 502, responseHeaders(incoming));
    incoming.pipe(response);
    incoming.once("error", () => response.destroy());
    incoming.once("aborted", () => response.destroy());
  });
  response.once("close", () => {
    if (!response.writableFinished) outgoing.destroy();
  });
  request.pipe(outgoing);
}

export function proxyUpgrade(
  dial: DialSecret,
  request: NodeHttp.IncomingMessage,
  socket: NodeStream.Duplex,
  head: Buffer,
): void {
  socket.on("error", () => undefined);
  const target = splitDevicePath(request.url ?? "");
  const connect = target === undefined ? undefined : dial(target.secret);
  if (target === undefined || connect === undefined) return refuseUpgrade(socket, 404, "Not Found");
  let outgoing: NodeHttp.ClientRequest;
  try {
    outgoing = NodeHttp.request({
      method: request.method ?? "GET",
      path: target.path,
      headers: requestHeaders(request, true),
      maxHeaderSize: MAX_HEADER,
      createConnection: () => connect() as never,
    });
  } catch {
    return refuseUpgrade(socket, 502, "Bad Gateway");
  }
  outgoing.once("error", () => {
    if (socket.writable) refuseUpgrade(socket, 502, "Bad Gateway");
    else socket.destroy();
  });
  socket.once("close", () => outgoing.destroy());
  outgoing.once("upgrade", (incoming, upstream, upstreamHead) => {
    upstream.on("error", () => socket.destroy());
    const lines = [`HTTP/1.1 101 Switching Protocols`];
    for (const [name, value] of Object.entries(responseHeaders(incoming))) {
      for (const entry of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${entry}`);
    }
    lines.push("Connection: Upgrade", `Upgrade: ${String(incoming.headers.upgrade ?? "websocket")}`);
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (upstreamHead.length > 0) socket.write(upstreamHead);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
    upstream.once("close", () => socket.destroy());
    socket.once("close", () => upstream.destroy());
  });
  outgoing.once("response", (incoming) => {
    const lines = [`HTTP/1.1 ${incoming.statusCode ?? 502} ${incoming.statusMessage ?? ""}`];
    for (const [name, value] of Object.entries(responseHeaders(incoming))) {
      for (const entry of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${entry}`);
    }
    if (incoming.headers["content-length"] === undefined) lines.push("Connection: close");
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    incoming.pipe(socket);
  });
  outgoing.end();
}
