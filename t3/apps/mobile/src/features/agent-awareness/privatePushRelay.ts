export type PushStatus = { available: boolean; enabled: boolean; relayUrl?: string };
type Device = { id: string; key: string };
type Sender = { id: string; key: string };
type Registration = { deviceId: string; senderId: string };

export function pushRoute(status: PushStatus | null, relayUrl: string | undefined) {
  if (relayUrl && status?.relayUrl === relayUrl) return "relay";
  return status?.available ? "direct" : null;
}

export class RelayDeviceGone extends Error {}

export function makePushRelay(deps: {
  loadDevice: () => Promise<Device | null>;
  saveDevice: (device: Device) => Promise<void>;
  registerDevice: (token: string) => Promise<Device>;
  refreshDevice: (device: Device, token: string) => Promise<void>;
  createSender: (device: Device) => Promise<Sender>;
  deleteSender: (device: Device, sender: string) => Promise<void>;
  registrations: () => Record<string, Registration>;
  setRegistration: (id: string, registration: Registration | null, key: string | null) => void;
  newAlertKey: () => Promise<string>;
  handOver: (id: string, sender: Sender, alertKey: string) => Promise<boolean>;
}) {
  let pending: Promise<unknown> = Promise.resolve();
  const disabled = new Set<string>();
  let lastToken: string | undefined;
  let connectedEnvironments: readonly string[] = [];
  const serialize = <A>(work: () => Promise<A>): Promise<A> => {
    const next = pending.then(work);
    pending = next.catch(() => undefined);
    return next;
  };
  const register = async (token: string) => {
    const device = await deps.registerDevice(token);
    await deps.saveDevice(device);
    return device;
  };
  const remove = async (device: Device | null, current: Registration | undefined) => {
    if (device && current?.deviceId === device.id)
      await deps.deleteSender(device, current.senderId).catch((error) => {
        if (error instanceof RelayDeviceGone) throw error;
      });
  };
  const enable = async (id: string, device: Device) => {
    if (disabled.has(id)) return false;
    const current = deps.registrations()[id];
    const alertKey = await deps.newAlertKey();
    const sender = await deps.createSender(device);
    let enabled = false;
    try {
      if (disabled.has(id) || !(await deps.handOver(id, sender, alertKey)) || disabled.has(id))
        return false;
      deps.setRegistration(id, { deviceId: device.id, senderId: sender.id }, alertKey);
      enabled = true;
      await remove(device, current);
      return true;
    } finally {
      if (!enabled) await remove(device, { deviceId: device.id, senderId: sender.id });
    }
  };
  const restore = async (device: Device, except?: string) => {
    const registrations = deps.registrations();
    for (const id of connectedEnvironments) {
      if (id !== except && registrations[id] && registrations[id].deviceId !== device.id) {
        await enable(id, device).catch(() => undefined);
      }
    }
  };
  return {
    enable: (id: string, token: string) => {
      disabled.delete(id);
      lastToken = token;
      return serialize(async () => {
        const device = (await deps.loadDevice()) ?? (await register(token));
        try {
          return await enable(id, device);
        } catch (error) {
          if (!(error instanceof RelayDeviceGone)) throw error;
          const replacement = await register(token);
          await restore(replacement, id);
          return enable(id, replacement);
        }
      });
    },
    sync: (token: string, connected: readonly string[], saved: ReadonlySet<string>) => {
      lastToken = token;
      connectedEnvironments = connected.filter((id) => saved.has(id));
      return serialize(async () => {
        let device = await deps.loadDevice();
        if (!device && !Object.keys(deps.registrations()).some((id) => saved.has(id))) return;
        try {
          if (device) await deps.refreshDevice(device, token);
        } catch (error) {
          if (!(error instanceof RelayDeviceGone)) throw error;
          device = null;
        }
        device ??= await register(token);
        await restore(device);
      });
    },
    disable: async (id: string) => {
      disabled.add(id);
      const current = deps.registrations()[id];
      if (!current) return;
      deps.setRegistration(id, null, null);
      await serialize(async () => {
        try {
          await remove(await deps.loadDevice(), current);
        } catch (error) {
          if (!(error instanceof RelayDeviceGone)) throw error;
          if (lastToken) await restore(await register(lastToken));
        }
      });
    },
  };
}
