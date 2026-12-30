import {
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
} from "@t3tools/contracts";

import { MCP_HTTP_PATH } from "../httpCors.ts";

/** Every request a linked environment makes, besides reading the public descriptor. */
const LINK_ROUTES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["/oauth/mcp/register", new Set(["POST"])],
  ["/oauth/mcp/decision", new Set(["POST"])],
  ["/oauth/mcp/token", new Set(["POST"])],
  ["/oauth/mcp/revoke", new Set(["POST"])],
  [MCP_HTTP_PATH, new Set(["POST", "GET", "DELETE"])],
  ["/api/peer-link/client-pairing", new Set(["POST"])],
  [PEER_LINK_THREAD_STREAM_ROUTE, new Set(["GET"])],
  [PEER_LINK_THREAD_HISTORY_ROUTE, new Set(["GET"])],
  [PEER_LINK_THREAD_ITEM_ROUTE, new Set(["GET"])],
]);

const pathOf = (url: string) => url.split("?", 1)[0] ?? "";

/** Exact on purpose: another spelling of a path that the router still accepts is not a link route. */
export const isLinkRequest = (method: string, url: string): boolean =>
  LINK_ROUTES.get(pathOf(url))?.has(method) === true;

export const isLinkRoutePath = (url: string): boolean => LINK_ROUTES.has(pathOf(url));
