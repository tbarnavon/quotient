import { buildHostedPairingUrl, ownHostedAppUrl } from "../../hostedPairing";
import { setPairingTokenOnUrl } from "@t3tools/shared/remote";

export function resolveDesktopPairingUrl(endpointUrl: string, credential: string): string {
  const url = new URL(endpointUrl);
  url.pathname = "/pair";
  return setPairingTokenOnUrl(url, credential).toString();
}

/** Through this build's own web app, or null: the server's own `/pair` page then opens the link. */
export function resolveHostedPairingUrl(endpointUrl: string, credential: string): string | null {
  const appUrl = ownHostedAppUrl();
  if (appUrl === null || new URL(endpointUrl).protocol !== "https:") {
    return null;
  }

  return buildHostedPairingUrl({
    host: endpointUrl,
    token: credential,
    appUrl,
  });
}
