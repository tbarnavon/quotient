import { describe, expect, it } from "vite-plus/test";

import {
  createAdvertisedEndpoint,
  type CreateAdvertisedEndpointInput,
  deriveWsBaseUrl,
  endpointBasePath,
  environmentEndpointUrl,
  environmentSocketUrl,
  normalizeHttpBaseUrl,
  resolveEnvironmentUrl,
} from "./advertisedEndpoint.ts";

describe("createAdvertisedEndpoint", () => {
  const input = {
    id: "e1",
    label: "Local",
    provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
    reachability: "loopback",
    source: "desktop-core",
  } satisfies Omit<CreateAdvertisedEndpointInput, "httpBaseUrl">;

  it("marks plain-http endpoints as mixed-content blocked for hosted apps", () => {
    const endpoint = createAdvertisedEndpoint({
      ...input,
      httpBaseUrl: "http://192.168.1.10:8317",
    });
    expect(endpoint.compatibility.hostedHttpsApp).toBe("mixed-content-blocked");
    expect(endpoint.compatibility.desktopApp).toBe("compatible");
    expect(endpoint.wsBaseUrl).toBe("ws://192.168.1.10:8317/");
  });
});

describe("environment URLs under a path prefix", () => {
  const plain = "https://host.example:8443/";
  const prefixed = "https://desk.example/device-link/s3cret/";

  it("keeps a folder path and treats anything else as the root", () => {
    expect(endpointBasePath(plain)).toBe("/");
    expect(endpointBasePath("https://host.example")).toBe("/");
    expect(endpointBasePath("https://host.example/pair")).toBe("/");
    expect(endpointBasePath(prefixed)).toBe("/device-link/s3cret/");
  });

  it("builds endpoint URLs at the root without a prefix, as before", () => {
    expect(environmentEndpointUrl(plain, "/oauth/token")).toBe("https://host.example:8443/oauth/token");
    expect(environmentEndpointUrl("https://host.example/page?x=1#y", "/oauth/token")).toBe(
      "https://host.example/oauth/token",
    );
  });

  it("builds endpoint URLs under the prefix", () => {
    expect(environmentEndpointUrl(prefixed, "/oauth/token")).toBe(
      "https://desk.example/device-link/s3cret/oauth/token",
    );
    expect(environmentEndpointUrl(`${prefixed}?q=1`, ".well-known/t3/environment")).toBe(
      "https://desk.example/device-link/s3cret/.well-known/t3/environment",
    );
  });

  it("puts the socket at /ws, or under the prefix", () => {
    expect(environmentSocketUrl("wss://host.example/").toString()).toBe("wss://host.example/ws");
    expect(environmentSocketUrl("wss://host.example").toString()).toBe("wss://host.example/ws");
    expect(environmentSocketUrl("ws://host.example/custom").toString()).toBe(
      "ws://host.example/custom",
    );
    expect(environmentSocketUrl("wss://desk.example/device-link/s3cret/").toString()).toBe(
      "wss://desk.example/device-link/s3cret/ws",
    );
  });

  it("keeps root-relative URLs the environment returns under the prefix", () => {
    expect(resolveEnvironmentUrl("/api/assets/a.png?t=1", plain)).toBe(
      "https://host.example:8443/api/assets/a.png?t=1",
    );
    expect(resolveEnvironmentUrl("/api/assets/a.png?t=1", prefixed)).toBe(
      "https://desk.example/device-link/s3cret/api/assets/a.png?t=1",
    );
    expect(resolveEnvironmentUrl("https://cdn.example/x.png", prefixed)).toBe(
      "https://cdn.example/x.png",
    );
    expect(resolveEnvironmentUrl("//cdn.example/x.png", prefixed)).toBe("https://cdn.example/x.png");
  });

  it("normalizes base URLs and keeps a prefix", () => {
    expect(normalizeHttpBaseUrl("wss://host.example/ws?x#y")).toBe("https://host.example/");
    expect(normalizeHttpBaseUrl(`${prefixed}?x`)).toBe(prefixed);
    expect(deriveWsBaseUrl("http://127.0.0.1:4100")).toBe("ws://127.0.0.1:4100/");
    expect(deriveWsBaseUrl(prefixed)).toBe("wss://desk.example/device-link/s3cret/");
  });
});
