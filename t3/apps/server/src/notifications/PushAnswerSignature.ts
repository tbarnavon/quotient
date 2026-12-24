import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const PUSH_ANSWER_ROUTE = "/api/notifications/answer";

/** Names a key without revealing it. */
export function answerKeyId(key: string): string {
  return createHash("sha256").update(Buffer.from(key, "base64url")).digest("hex");
}

/** The route is signed too, so a signature is worth nothing anywhere else. */
export function answerSignature(key: string, body: string): string {
  return createHmac("sha256", Buffer.from(key, "base64url"))
    .update(`${PUSH_ANSWER_ROUTE}\n${body}`)
    .digest("base64url");
}

export function signsAnswer(key: string, body: string, signature: string): boolean {
  const expected = Buffer.from(answerSignature(key, body));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
