import { createCipheriv, randomBytes } from "node:crypto";

export function pushRelayUrl(value: string | undefined): string | undefined {
  if (!value?.trim()) return;
  try {
    const url = new URL(value.trim());
    if (url.username || url.password || url.search || url.hash) return;
    if (
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    ) {
      return url.href.replace(/\/+$/, "");
    }
  } catch {
    return;
  }
}

export function encryptRelayAlert(
  data: object,
  sender: string,
  key: Buffer,
  nonce = randomBytes(12),
): string {
  const json = Buffer.from(JSON.stringify(data));
  const padded = Buffer.alloc(Math.ceil(json.length / 512) * 512, 0x20);
  json.copy(padded);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(sender));
  return Buffer.concat([nonce, cipher.update(padded), cipher.final(), cipher.getAuthTag()]).toString(
    "base64url",
  );
}
