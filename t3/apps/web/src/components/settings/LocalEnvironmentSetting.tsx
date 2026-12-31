import { useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function localControls(phase: string, failure: string) {
  const busy = phase !== "off" && phase !== "ready";
  return {
    checked: phase === "ready" || phase === "stopping",
    busy,
    cancel: busy && phase !== "stopping" && phase !== "folder",
    retry: !!failure && !busy,
  };
}

export function LocalEnvironmentSetting() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const bridge = window.desktopBridge;
  const read = bridge?.getLocalEnvironmentStatus;
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [{ phase, failure, detail }, setStatus] = useState(() => ({
    phase: bridge?.getLocalEnvironmentEnabled() ? "ready" : "off",
    failure: "",
    detail: "",
  }));
  useEffect(() => {
    if (!read) return;
    let active = true;
    let timer: number;
    async function refresh() {
      if (!read) return;
      try {
        const state = await read();
        if (active) setStatus(state);
      } catch {
        if (active) setStatus((current) => ({ ...current, failure: "ipc" }));
      }
      if (active) timer = window.setTimeout(refresh, 600);
    }
    void refresh();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [read]);
  if (!bridge?.setLocalEnvironmentEnabled) return null;
  const { checked, busy, cancel, retry } = localControls(phase, failure);
  const change = async (value: boolean) => {
    const before = bridge.getLocalEnvironmentEnabled();
    try {
      await bridge.setLocalEnvironmentEnabled(value);
      // Parts of the app read this once when the window opens. Elsewhere in the app, the connection just appears.
      if (mounted.current && bridge.getLocalEnvironmentEnabled() !== before) {
        window.location.reload();
        return;
      }
      if (read) setStatus(await read());
    } catch {
      setStatus({ phase: checked ? "ready" : "off", failure: "ipc", detail: "" });
    }
  };
  const messages: Record<string, string> = {
    off: gt`Run agents here with Docker. Choose a projects folder to start.`,
    ready: gt`Docker is running. Turning this off stops local agents and keeps your data.`,
    checking: gt`Checking Docker…`,
    folder: gt`Choose your projects folder.`,
    downloading: gt`Downloading Docker images. This can take several minutes.`,
    installing: gt`Installing the AI command-line programs. This can take several minutes.`,
    starting: gt`Starting the local environment…`,
    stopping: gt`Stopping the local environment…`,
    context: gt`Select a local Docker context and try again.`,
    missing: gt`Install Docker to use this computer.`,
    daemon: gt`Docker is not responding. Start Docker and try again.`,
    windows: gt`Switch Docker to Linux containers.`,
    "desktop-linux": gt`Docker Desktop for Linux cannot give agents write access to your folder. Install Docker Engine and select its context.`,
    rootless: gt`Rootless Docker cannot give agents write access to your folder. Use the standard Docker Engine.`,
    permission: gt`Permission denied. Check access to the Docker socket.`,
    compose: gt`Install Docker Compose v2 or later.`,
    storage: gt`Check the projects folder, app files and system keychain.`,
    images: gt`This app build has no Docker images. Install a released version of the app.`,
    offline: gt`Could not download. Check your internet connection and try again.`,
    download: gt`Docker could not download the images. Check your network and disk space.`,
    install: gt`Could not install the AI command-line programs. Check your network and disk space.`,
    start: gt`Docker could not start the stack. Check Docker and folder sharing.`,
    stop: gt`Docker could not stop the stack. Check Docker and try again.`,
    auth: gt`Could not sign in to the local environment.`,
    ipc: gt`Could not reach the desktop app.`,
  };
  return (
    <SettingsRow
      {...searchableSetting("local-environment")}
      description={
        <span role="status">
          {messages[failure || phase]}
          {failure && detail ? (
            <span className="mt-1 block font-mono text-xs break-words opacity-70">{detail}</span>
          ) : null}
        </span>
      }
      control={
        <div className="flex items-center gap-2">
          {cancel ? (
            <Button variant="outline" onClick={() => void change(false)}>{gt`Cancel`}</Button>
          ) : null}
          {retry ? (
            <Button variant="outline" onClick={() => void change(!checked)}>{gt`Retry`}</Button>
          ) : null}
          <Switch
            checked={checked}
            disabled={busy}
            onCheckedChange={() => void change(!checked)}
            aria-label={gt`Local environment`}
          />
        </div>
      }
    />
  );
}
