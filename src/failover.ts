import { loginRejected, type ProviderEvent } from './types.js';

/** Why an orchestrator model cannot run. Anything else is an ordinary failure, which never switches models. */
export type Unavailable = 'login' | 'quota' | 'launch' | 'crash' | 'outage';

const invalidRequest = /invalid_request|invalid[_ ]argument|prompt is too long|context[_ ](?:length|window)|(?:http|status(?: code)?|api error)\s*[:=]?\s*400\b/i;
/** Only matched against a CLI's final error, so the CLI's own retries are already spent. */
const outage = /(?:api error|http|status(?: code)?|unexpected status)\s*[:=]?\s*5(?:00|02|03|04|29)\b|overloaded|service (?:is )?(?:temporarily )?unavailable|internal server error|bad gateway|gateway time-?out|connection error|\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b|fetch failed|stream disconnected|exceeded retry limit/i;

/** Quota blocks are recognised by the caller, which also sees the provider's quota events. */
export function unavailableCause(event: Extract<ProviderEvent, { type: 'error' }>): Exclude<Unavailable, 'quota'> | undefined {
  // Codex reports each of its own retries as an error.
  if (/^reconnecting\b/i.test(event.message)) return undefined;
  if (loginRejected.test(event.message)) return 'login';
  if (invalidRequest.test(event.message)) return undefined;
  return event.unavailable ?? (outage.test(event.message) ? 'outage' : undefined);
}

export const unavailableReasons: Record<Unavailable, string> = {
  login: 'login expired or rejected',
  quota: 'usage limit reached',
  launch: 'its CLI could not start',
  crash: 'its CLI stopped unexpectedly',
  outage: 'provider outage',
};
