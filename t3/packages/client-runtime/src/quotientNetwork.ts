/** What sandboxed commands may download from: parsing and list changes for web and mobile. */
import type { QuotientNetworkChange, QuotientNetworkView } from "@t3tools/contracts";

export type NetworkAccess = QuotientNetworkView["global"];

export type NetworkDomainProblem =
  | "empty"
  | "insecure"
  | "credentials"
  | "path"
  | "port"
  | "wildcard"
  | "address"
  | "single-label"
  | "invalid";

export type NetworkDomainResult =
  | { readonly domain: string }
  | { readonly problem: NetworkDomainProblem };

const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;

/** Reads `example.com`, `*.example.com` or a pasted https URL, of which only the hostname counts. */
export function parseNetworkDomain(text: string): NetworkDomainResult {
  let host = text.trim().toLowerCase();
  if (host === "") return { problem: "empty" };
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//.exec(host);
  if (scheme) {
    if (scheme[1] !== "https") return { problem: "insecure" };
    // Parsed by hand: React Native's URL does not reliably read a hostname.
    const authority = host.slice(scheme[0].length).split(/[/?#\\]/)[0]!;
    if (authority.includes("@")) return { problem: "credentials" };
    host = authority.replace(/:\d*$/, "");
  } else {
    if (host.includes("@")) return { problem: "credentials" };
    if (/[/?#\\]/.test(host)) return { problem: "path" };
    if (/^[^:]+:\d*$/.test(host)) return { problem: "port" };
  }
  host = host.replace(/\.$/, "");
  const wildcard = host.startsWith("*.");
  const name = wildcard ? host.slice(2) : host;
  if (name.includes("*")) return { problem: "wildcard" };
  if (name.includes(":") || name.startsWith("[") || /^[\d.]+$/.test(name)) {
    return { problem: "address" };
  }
  const labels = name.split(".");
  if (name.length > 253 || !labels.every((label) => LABEL.test(label))) {
    return { problem: "invalid" };
  }
  if (labels.length < 2) return { problem: wildcard ? "wildcard" : "single-label" };
  return { domain: host };
}

const without = (list: ReadonlyArray<string>, item: string) =>
  list.filter((entry) => entry !== item);

export function withNetworkSource(access: NetworkAccess, id: string, on: boolean): NetworkAccess {
  const rest = without(access.sources, id);
  return { sources: on ? [...rest, id] : rest, domains: access.domains };
}

export function withNetworkDomain(access: NetworkAccess, domain: string): NetworkAccess {
  return { sources: access.sources, domains: [...without(access.domains, domain), domain] };
}

export function withoutNetworkDomain(access: NetworkAccess, domain: string): NetworkAccess {
  return { sources: access.sources, domains: without(access.domains, domain) };
}

/** The request replacing one project's access, or everyone's when `project` is null. */
export function networkChange(
  project: string | null,
  access: NetworkAccess,
): QuotientNetworkChange {
  return { project, sources: [...access.sources], domains: [...access.domains] };
}

/** Projects with something left to show. */
export function projectsWithNetworkAccess(view: QuotientNetworkView) {
  return view.projects.filter((entry) => entry.sources.length > 0 || entry.domains.length > 0);
}

export function networkSourceName(view: QuotientNetworkView, id: string): string {
  return view.sources.find((source) => source.id === id)?.name ?? id;
}

/** The last folder of a workspace path, POSIX or Windows. */
export function networkProjectFolder(path: string): string {
  return path.split(/[/\\]/).filter(Boolean).pop() ?? path;
}
