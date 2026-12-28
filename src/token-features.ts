import { z } from 'zod';

/** Ways to use fewer tokens, each with its own switch, so that a benchmark can compare sessions with and without one. */
export const tokenFeatures = ['repeat_reads', 'parallel_reads', 'task_compaction', 'instructions_once', 'task_tools', 'plain_exec', 'failure_warning'] as const;
export type TokenFeature = typeof tokenFeatures[number];
export type TokenFeatures = Record<TokenFeature, boolean>;

export const tokenFeaturesSchema = z.object({
  /** A file read again in a session comes back as "unchanged" or as its differences. */
  repeat_reads: z.boolean().default(true),
  /** Native reads and searches may run at the same time; writes stay exclusive. */
  parallel_reads: z.boolean().default(true),
  /** A large chat is compacted when a message starts a new task. */
  task_compaction: z.boolean().default(true),
  /** Codex and Kimi get their instructions once per session instead of with every message. */
  instructions_once: z.boolean().default(true),
  /** Tools a session cannot use are left out, decided when it starts. */
  task_tools: z.boolean().default(true),
  /** Command results are plain text instead of JSON. */
  plain_exec: z.boolean().default(true),
  /** A worker is told about a repeated failure before the one that stops it. */
  failure_warning: z.boolean().default(true),
}).strict();

/** Whether a feature is on for a turn: an evaluation's own choice comes before the configuration. */
export function tokenFeature(config: { token_features: TokenFeatures }, turn: { evaluation?: { features?: Partial<TokenFeatures> | undefined } | undefined } | undefined, name: TokenFeature): boolean {
  return turn?.evaluation?.features?.[name] ?? config.token_features[name];
}
