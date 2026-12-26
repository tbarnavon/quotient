import { describe, expect, it, vi } from "vite-plus/test";
import { makePushRelay, pushRoute, RelayDeviceGone } from "./privatePushRelay";

const url = "https://relay.example";
const oldDevice = { id: "old-device", key: "old-key" };
const newDevice = { id: "new-device", key: "new-key" };
const newSender = { id: "new-sender", key: "sender-key" };

function fixture() {
  let device = oldDevice;
  const records = { env: { deviceId: oldDevice.id, senderId: "old-sender" } } as Record<
    string,
    { deviceId: string; senderId: string }
  >;
  const deps = {
    loadDevice: async () => device,
    saveDevice: async (registration: typeof device) => { device = registration; },
    registerDevice: vi.fn(async (_token: string) => newDevice),
    refreshDevice: vi.fn(async (_device: typeof device, _token: string) => {}),
    createSender: vi.fn(async (_device: typeof device) => newSender),
    deleteSender: vi.fn(async (_device: typeof device, _sender: string) => {}),
    registrations: () => records,
    setRegistration: (id: string, registration: (typeof records)[string] | null) => {
      if (registration) records[id] = registration;
      else delete records[id];
    },
    newAlertKey: async () => "alert-key",
    handOver: vi.fn(async (_id: string, _sender: typeof newSender, _key: string) => true),
  };
  return { deps, relay: makePushRelay(deps), records };
}

describe("Android push relay", () => {
  it("chooses matching relays, falls back to direct and handles older statuses", () => {
    expect(pushRoute({ available: false, enabled: false, relayUrl: url }, url)).toBe("relay");
    expect(pushRoute({ available: true, enabled: false, relayUrl: url }, "https://other.example")).toBe("direct");
    expect(pushRoute({ available: true, enabled: false }, url)).toBe("direct");
    expect(pushRoute({ available: false, enabled: false, relayUrl: url }, undefined)).toBeNull();
  });

  it("recreates enabled senders after a device 401 and serializes refreshes", async () => {
    const { deps, relay, records } = fixture();
    deps.refreshDevice.mockRejectedValueOnce(new RelayDeviceGone());
    await Promise.all([
      relay.sync("token", ["env"], new Set(["env"])),
      relay.sync("token", ["env"], new Set(["env"])),
    ]);
    expect(deps.registerDevice).toHaveBeenCalledExactlyOnceWith("token");
    expect(deps.createSender).toHaveBeenCalledExactlyOnceWith(newDevice);
    expect(deps.handOver).toHaveBeenCalledExactlyOnceWith("env", newSender, "alert-key");
    expect(records.env).toEqual({ deviceId: newDevice.id, senderId: newSender.id });
  });

  it("deletes a newly created sender when hand-over fails", async () => {
    const { deps, relay, records } = fixture();
    deps.handOver.mockResolvedValueOnce(false);
    expect(await relay.enable("env", "token")).toBe(false);
    expect(deps.deleteSender).toHaveBeenCalledExactlyOnceWith(oldDevice, newSender.id);
    expect(records.env?.senderId).toBe("old-sender");
  });

  it("drops the local registration when the relay is offline during unpair", async () => {
    const { deps, relay, records } = fixture();
    deps.deleteSender.mockRejectedValueOnce(new Error("offline"));
    await relay.disable("env");
    expect(records.env).toBeUndefined();
    expect(deps.deleteSender).toHaveBeenCalledExactlyOnceWith(oldDevice, "old-sender");
  });
});
