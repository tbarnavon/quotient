// Shared by the gateway and the core. Node built-ins only, so the gateway needs no packages.
import { BlockList, isIP } from 'node:net';

export type NetworkSource = { id: string; name: string; domains: string[] };
export type NetworkAccess = { sources: string[]; domains: string[] };
/** What the gateway enforces: domain patterns for everyone, and more per project key (workspace path, received copy or task, or "scratch"). */
export type NetworkPolicy = { global: string[]; projects: Record<string, string[]> };

export const networkSources: readonly NetworkSource[] = [
  { id: 'npm', name: 'npm and Node.js', domains: ['registry.npmjs.org', 'registry.yarnpkg.com', 'repo.yarnpkg.com', 'nodejs.org'] },
  { id: 'python', name: 'Python (PyPI)', domains: ['pypi.org', 'files.pythonhosted.org'] },
  { id: 'java', name: 'Java and Kotlin (Maven, Gradle, Android)', domains: ['repo1.maven.org', 'repo.maven.apache.org', 'services.gradle.org', 'downloads.gradle.org', 'plugins.gradle.org', 'plugins-artifacts.gradle.org', 'maven.google.com', 'dl.google.com'] },
  { id: 'rust', name: 'Rust (crates.io, rustup)', domains: ['crates.io', 'index.crates.io', 'static.crates.io', 'static.rust-lang.org'] },
  { id: 'go', name: 'Go modules', domains: ['proxy.golang.org', 'sum.golang.org'] },
  { id: 'ruby', name: 'Ruby (RubyGems)', domains: ['rubygems.org', 'index.rubygems.org'] },
  { id: 'php', name: 'PHP (Packagist)', domains: ['repo.packagist.org', 'packagist.org'] },
  { id: 'dotnet', name: '.NET (NuGet)', domains: ['api.nuget.org', 'globalcdn.nuget.org'] },
];

/** A lowercase ASCII (or punycode) hostname with at least two labels. An IP address is not one. */
export function isHostname(host: string): boolean {
  const labels = host.split('.');
  return host.length <= 253 && labels.length > 1 && !isIP(host)
    && labels.every(label => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label))
    && /[a-z]/.test(labels.at(-1)!) && !/^0x[0-9a-f]*$/.test(labels.at(-1)!);
}
// Not the whole public suffix list: the two-level country suffixes and shared hosting where a wildcard would mean "anyone".
const sharedSuffixes = new Set(['github.io', 'gitlab.io', 'bitbucket.io', 'pages.dev', 'workers.dev', 'r2.dev', 'trycloudflare.com', 'vercel.app', 'netlify.app', 'web.app', 'firebaseapp.com', 'appspot.com', 'run.app', 'cloudfunctions.net',
  'googleapis.com', 'googleusercontent.com', 'githubusercontent.com', 'herokuapp.com', 'amazonaws.com', 'cloudfront.net', 'azurewebsites.net', 'azureedge.net', 'windows.net', 'blob.core.windows.net', 'onrender.com', 'fly.dev', 'ngrok.io', 'ngrok.app', 'ngrok-free.app', 'surge.sh', 'glitch.me', 'repl.co', 'replit.app']);
/** Why a custom domain is refused, or undefined when it is fine. */
export function domainError(domain: string): string | undefined {
  const wildcard = domain.startsWith('*.'), host = wildcard ? domain.slice(2) : domain;
  if (!isHostname(host)) return `"${domain.slice(0, 100)}" is not a domain. Use a lowercase hostname such as example.com or *.example.com, without scheme, port or path; IP addresses are not allowed`;
  if (!wildcard) return undefined;
  const labels = host.split('.');
  if (sharedSuffixes.has(host) || host.endsWith('.amazonaws.com') || (labels.length === 2 && labels[1]!.length === 2 && /^(?:ac|co|com|edu|gob|gov|in|mil|ne|net|or|org|res|sch)$/.test(labels[0]!))) {
    return `"${domain}" would allow sites owned by unrelated people. Name the exact host, or a narrower wildcard`;
  }
  return undefined;
}
/** `*.example.com` covers subdomains only. */
export function domainAllowed(host: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern);
}
/** Whether everything `pattern` allows is already allowed. */
export function patternCovered(pattern: string, patterns: readonly string[]): boolean {
  return patterns.includes(pattern) || (pattern.startsWith('*.') ? patterns.some(p => p.startsWith('*.') && pattern.slice(1).endsWith(p.slice(1))) : domainAllowed(pattern, patterns));
}
export function accessDomains(access: NetworkAccess): string[] {
  return [...new Set([...networkSources.filter(source => access.sources.includes(source.id)).flatMap(source => source.domains), ...access.domains])];
}

const blocked = new BlockList(), global6 = new BlockList(), special6 = new BlockList();
for (const [network, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) blocked.addSubnet(network, prefix, 'ipv4');
// IPv6 is public only inside 2000::/3; that alone refuses loopback, link-local, unique-local, multicast, mapped and NAT64.
global6.addSubnet('2000::', 3, 'ipv6');
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) special6.addSubnet(network, prefix, 'ipv6');
/** True for anything that is not a public unicast address. */
export function blockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  return family !== 6 || address.includes('%') || !global6.check(address, 'ipv6') || special6.check(address, 'ipv6');
}
