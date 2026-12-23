import { describe, expect, it } from "vite-plus/test";

import {
  networkChange,
  networkProjectFolder,
  networkSourceName,
  parseNetworkDomain,
  projectsWithNetworkAccess,
  withNetworkDomain,
  withNetworkSource,
  withoutNetworkDomain,
} from "./quotientNetwork.ts";

const access = { sources: ["npm"], domains: ["example.com"] };

describe("parseNetworkDomain", () => {
  it("accepts domains, wildcards and pasted https URLs", () => {
    for (const [text, domain] of [
      [" Example.COM. ", "example.com"],
      ["*.example.com", "*.example.com"],
      ["https://repo.maven.apache.org/maven2/?a=1", "repo.maven.apache.org"],
      ["HTTPS://example.com:8443/path", "example.com"],
      ["xn--bcher-kva.example", "xn--bcher-kva.example"],
    ] as const) {
      expect(parseNetworkDomain(text)).toEqual({ domain });
    }
  });

  it("says what is wrong with anything else", () => {
    for (const [text, problem] of [
      ["  ", "empty"],
      ["http://example.com", "insecure"],
      ["https://user:secret@example.com", "credentials"],
      ["user@example.com", "credentials"],
      ["example.com/path", "path"],
      ["example.com:443", "port"],
      ["*", "wildcard"],
      ["*.com", "wildcard"],
      ["api.*.example.com", "wildcard"],
      ["127.0.0.1", "address"],
      ["https://[::1]/", "address"],
      ["localhost", "single-label"],
      ["exa mple.com", "invalid"],
      ["-example.com", "invalid"],
      ["example..com", "invalid"],
    ] as const) {
      expect(parseNetworkDomain(text), text).toEqual({ problem });
    }
  });
});

describe("network access changes", () => {
  it("adds and removes without duplicating or touching the input", () => {
    expect(withNetworkSource(access, "java", true).sources).toEqual(["npm", "java"]);
    expect(withNetworkSource(access, "npm", true).sources).toEqual(["npm"]);
    expect(withNetworkSource(access, "npm", false)).toEqual({
      sources: [],
      domains: ["example.com"],
    });
    expect(withNetworkDomain(access, "example.com").domains).toEqual(["example.com"]);
    expect(withNetworkDomain(access, "other.dev").domains).toEqual(["example.com", "other.dev"]);
    expect(withoutNetworkDomain(access, "example.com").domains).toEqual([]);
    expect(access).toEqual({ sources: ["npm"], domains: ["example.com"] });
    expect(networkChange(null, access)).toEqual({ project: null, ...access });
  });

  it("describes the projects to show", () => {
    const view = {
      available: true,
      sources: [{ id: "npm", name: "npm", domains: ["registry.npmjs.org"] }],
      global: access,
      projects: [
        { project: "scratch", sources: [], domains: [] },
        { project: "/work/app", sources: ["npm"], domains: [] },
      ],
    };
    expect(projectsWithNetworkAccess(view).map((entry) => entry.project)).toEqual(["/work/app"]);
    expect(networkSourceName(view, "npm")).toBe("npm");
    expect(networkSourceName(view, "unknown")).toBe("unknown");
    expect(networkProjectFolder("/work/app/")).toBe("app");
    expect(networkProjectFolder("C:\\work\\app")).toBe("app");
    expect(networkProjectFolder("/")).toBe("/");
  });
});
