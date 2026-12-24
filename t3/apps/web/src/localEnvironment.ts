/** With the Docker stack, this computer's paths mean nothing to its own environment either. */
export function areHostFoldersUnavailable(): boolean {
  return (
    isLocalEnvironmentDisabled() ||
    (typeof window !== "undefined" && window.desktopBridge?.getLocalEnvironmentStatus !== undefined)
  );
}

export function isLocalEnvironmentDisabled(): boolean {
  return (
    typeof window !== "undefined" && window.desktopBridge?.getLocalEnvironmentEnabled() === false
  );
}
