export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; estimated: boolean };
export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, estimated: false });
export const totalUsage = (u: Usage): number => u.input + u.output + u.cacheRead + u.cacheWrite;
export type Quota = { subscription: string; window: string; percent: number | null; resetsAt: number | null; limited: boolean; source: string };
export type ProviderEvent =
  | { type: 'session'; id: string }
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string; input: unknown }
  | { type: 'tool_result'; error: boolean }
  | { type: 'usage'; usage: Usage }
  | { type: 'quota'; quota: Quota }
  | { type: 'error'; message: string; rateLimited?: boolean }
  | { type: 'done' };
export type RunRequest = {
  model: string; prompt: string; instructions: string; cwd: string; sessionId?: string; identity?: string;
  isolatedHome?: string;
  mcpUrl: string; mcpToken: string; role: 'orchestrator' | 'worker'; signal: AbortSignal;
};
export interface Provider {
  run(request: RunRequest): AsyncIterable<ProviderEvent>;
  auth(): Promise<{ loggedIn: boolean; detail: string }>;
}
export type Event = { type: string; [key: string]: unknown };
