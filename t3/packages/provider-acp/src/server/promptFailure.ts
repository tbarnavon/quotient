import { AcpRequestError } from "effect-acp/errors";
import * as Schema from "effect/Schema";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";

const isRequestError = Schema.is(AcpRequestError);
const limitMessage =
  /(?:rate|usage)[\s_.-]*limit|too many requests|(?:exceeded|exhausted|insufficient)[\s_.-]+(?:your\s+)?quota|(?:quota|resource)[\s_.-]*(?:exceeded|exhausted)|insufficient credits|(?:http|status(?: code)?)\s*[:=]?\s*429\b/i;
const record = (value: unknown) =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};

export function acpPromptFailure(cause: unknown) {
  if (!isRequestError(cause)) return makeProviderFailure({ cause, class: "provider_error" });
  const data = record(cause.data);
  const detail = record(data.error);
  const code = detail.code ?? data.code ?? cause.code;
  const status = detail.status ?? detail.statusCode ?? data.status ?? data.statusCode;
  const usageLimited =
    [code, status].some((value) => value === 429 || value === "429") ||
    (typeof code === "string" && limitMessage.test(code)) ||
    limitMessage.test(cause.errorMessage);
  if (!usageLimited) return makeProviderFailure({ cause, class: "provider_error" });

  const timing = { ...detail, ...data };
  const absolute =
    timing.resetAt ??
    timing.resetsAt ??
    timing.reset_at ??
    timing.resets_at ??
    /\b(?:resets?(?: at)?|retry (?:at|after))\s*[:=]?\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i.exec(
      cause.errorMessage,
    )?.[1];
  const absoluteMs =
    typeof absolute === "number" && absolute > 0
      ? absolute < 1e12
        ? absolute * 1000
        : absolute
      : typeof absolute === "string" &&
          /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(absolute)
        ? Date.parse(absolute)
        : NaN;
  const now = Date.now();
  const delayMs = timing.retryAfterMs ?? timing.retry_after_ms;
  const delaySeconds = timing.retryAfterSeconds ?? timing.retry_after;
  const resetMs = Number.isFinite(absoluteMs)
    ? absoluteMs
    : typeof delayMs === "number" && delayMs > 0
      ? now + delayMs
      : typeof delaySeconds === "number" && delaySeconds > 0
        ? now + delaySeconds * 1000
        : NaN;
  return makeProviderFailure({
    cause,
    class: "usage_limit",
    code: String(code),
    resetAt: resetMs > now && resetMs <= 8.64e15 ? new Date(resetMs).toISOString() : null,
  });
}
