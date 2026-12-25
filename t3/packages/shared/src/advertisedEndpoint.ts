import type {
  AdvertisedEndpoint,
  AdvertisedEndpointHostedHttpsCompatibility,
  AdvertisedEndpointProvider,
  AdvertisedEndpointReachability,
  AdvertisedEndpointSource,
  AdvertisedEndpointStatus,
} from "@t3tools/contracts";

export interface CreateAdvertisedEndpointInput {
  readonly id: string;
  readonly label: string;
  readonly provider: AdvertisedEndpointProvider;
  readonly httpBaseUrl: string;
  readonly reachability: AdvertisedEndpointReachability;
  readonly hostedHttpsCompatibility?: AdvertisedEndpointHostedHttpsCompatibility;
  readonly source: AdvertisedEndpointSource;
  readonly status?: AdvertisedEndpointStatus;
  readonly isDefault?: boolean;
  readonly description?: string;
}

/**
 * The path a base URL puts in front of every endpoint of its environment, always ending in "/".
 * A base reached through another server, such as `https://host/device-link/<secret>/`, keeps its
 * path; a path that does not end in "/" names a page rather than a folder, and counts as "/", as
 * does a bare origin.
 */
export function endpointBasePath(baseUrl: string | URL): string {
  const pathname = (typeof baseUrl === "string" ? new URL(baseUrl) : baseUrl).pathname;
  return pathname.endsWith("/") && pathname.startsWith("/") ? pathname : "/";
}

/** An environment endpoint (`/oauth/token`) under the base URL's path, without query or hash. */
export function environmentEndpointUrl(baseUrl: string, pathname: string): string {
  const url = new URL(baseUrl);
  url.pathname = endpointBasePath(url) + pathname.replace(/^\/+/, "");
  url.search = "";
  url.hash = "";
  return url.toString();
}

/**
 * Resolves a URL the environment returned, such as `/api/assets/…`, against its base URL. A
 * root-relative one stays under the base's path, so it reaches the same environment.
 */
export function resolveEnvironmentUrl(relativeUrl: string, baseUrl: string): string {
  const base = new URL(baseUrl);
  if (relativeUrl.startsWith("/") && !relativeUrl.startsWith("//")) {
    return new URL(endpointBasePath(base) + relativeUrl.slice(1), base).toString();
  }
  return new URL(relativeUrl, base).toString();
}

/**
 * The environment's RPC socket. A base whose path ends in "/" (`ws://host/`, or
 * `wss://host/device-link/<secret>/`) gets `ws` under it; any other path is the socket itself.
 */
export function environmentSocketUrl(wsBaseUrl: string): URL {
  const url = new URL(wsBaseUrl);
  if (url.pathname === "" || url.pathname.endsWith("/")) {
    url.pathname = `${url.pathname === "" ? "/" : url.pathname}ws`;
  }
  return url;
}

export function normalizeHttpBaseUrl(rawValue: string): string {
  const url = new URL(rawValue);
  if (url.protocol === "ws:") {
    url.protocol = "http:";
  } else if (url.protocol === "wss:") {
    url.protocol = "https:";
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Endpoint must use HTTP or HTTPS. Received ${url.protocol}`);
  }

  // A base reached under a path, such as through another server, keeps it.
  url.pathname = endpointBasePath(url);
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function deriveWsBaseUrl(httpBaseUrl: string): string {
  const url = new URL(normalizeHttpBaseUrl(httpBaseUrl));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

function classifyHostedHttpsCompatibility(
  httpBaseUrl: string,
  fallback: AdvertisedEndpointHostedHttpsCompatibility = "unknown",
): AdvertisedEndpointHostedHttpsCompatibility {
  const url = new URL(normalizeHttpBaseUrl(httpBaseUrl));
  if (url.protocol === "http:") {
    return "mixed-content-blocked";
  }
  return fallback === "mixed-content-blocked" ? "unknown" : fallback;
}

export function createAdvertisedEndpoint(input: CreateAdvertisedEndpointInput): AdvertisedEndpoint {
  const httpBaseUrl = normalizeHttpBaseUrl(input.httpBaseUrl);
  return {
    id: input.id,
    label: input.label,
    provider: input.provider,
    httpBaseUrl,
    wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
    reachability: input.reachability,
    compatibility: {
      hostedHttpsApp:
        input.hostedHttpsCompatibility ?? classifyHostedHttpsCompatibility(httpBaseUrl),
      desktopApp: "compatible",
    },
    source: input.source,
    status: input.status ?? "available",
    ...(input.isDefault === undefined ? {} : { isDefault: input.isDefault }),
    ...(input.description === undefined ? {} : { description: input.description }),
  };
}
