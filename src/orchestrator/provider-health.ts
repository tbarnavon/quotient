import type { Context } from './types.js';

/** How long a broken provider account stays out of the suggestions, unless one of its tool calls succeeds. */
export const brokenProviderMs = 30 * 60_000;

/** What a worker's call showed about its tools: what Quotient received, and what the CLI says it tried. */
export type ToolUse = {
  /** Tool calls that reached Quotient, whatever it answered: a denial or policy refusal is a working connection. */
  reached: number;
  /** The CLI asked for the tool list. Only CLIs that reach the tools over HTTP can be seen doing so. */
  connected: boolean;
  /** The CLI said Quotient's tool server failed. */
  serverFailed: boolean;
  calls: Set<string>; refused: number; succeeded: number;
};
export const newToolUse = (): ToolUse => ({ reached: 0, connected: false, serverFailed: false, calls: new Set(), refused: 0, succeeded: 0 });

/** Whether a tool a CLI names is one of Quotient's. Listing tools is the CLI's own business. */
export const isQuotientTool = (name: string, offered: readonly string[]): boolean =>
  name.startsWith('mcp__quotient__') || name === 'mcp_call' || offered.includes(name);

const complaint = /\b(?:tools?|mcp|quotient)\b[^.\n]{0,80}?\b(?:unavailable|not available|denied|refused|rejected|blocked|not (?:permitted|allowed)|failed to connect)\b|\b(?:unable to|cannot|can't|could not|couldn't)\b[^.\n]{0,40}?\b(?:use|call|access|invoke|run)\b[^.\n]{0,40}?\b(?:tools?|mcp)\b/i;

/**
 * Why a call that ended well shows a broken provider, or undefined. Nothing may have reached Quotient.
 * An answer that needed no tool is a normal success, so one sign alone needs the model to say so too.
 */
export function brokenReason(context: Pick<Context, 'provider' | 'nativeFiles'>, use: ToolUse, answer: string): string | undefined {
  if (use.reached || use.succeeded) return undefined;
  const complains = complaint.test(answer);
  const reason = use.serverFailed ? 'its CLI could not connect to Quotient’s tools'
    : use.refused >= 2 || (use.refused && complains) ? `its CLI refused every Quotient tool call (${use.refused}; none reached Quotient)`
      : !context.nativeFiles && !use.connected && complains ? 'its CLI never connected to Quotient’s tools'
        : undefined;
  return reason && `Provider broken: ${context.provider} failed because ${reason}. The task was not done with tools, so treat the report as unverified.`;
}
