import type { Config } from '../../config.js';
import { ModelCheatSheet } from '../../cheat-sheet.js';
import { MemoryStore } from '../../memory.js';
import type { ReadMemory } from '../../read-memory.js';
import { PromptingGuides } from '../../prompting.js';
import type { Sandbox } from '../../spawner.js';
import { Store } from '../../store.js';
import type { Provider } from '../../types.js';
import type { Context, Host } from '../types.js';
import { TurnLog } from '../turn-log.js';
import { Approvals, Budgets } from '../approvals.js';
import { Runtimes } from '../runtimes.js';
import { ModelCatalog } from '../catalog.js';
import { QuotaRouting } from '../quota-room.js';
import { Workers } from '../workers.js';
import { ImageGeneration } from '../image-generation.js';
import { RemoteWorkers } from '../remote-workers.js';

/** What a tool handler works with. */
export interface ToolDeps {
  config: Config; store: Store; providers: Record<string, Provider>; sandbox: Sandbox; host: Host;
  log: TurnLog; approvals: Approvals; budgets: Budgets; runtimes: Runtimes; models: ModelCatalog; quota: QuotaRouting;
  workers: Workers; images: ImageGeneration; remotes: RemoteWorkers; cheatSheet: ModelCheatSheet; prompting: PromptingGuides; memory: MemoryStore; reads: ReadMemory;
}
/** For a result that was made smaller: the characters it would have had. Kept beside it, so the model sees nothing of it. */
export const rawSizes = new WeakMap<object, number>();
/** Runs one tool for a model. `args` already passed the tool's schema in toolSchemas; `name` is the tool called. */
export type ToolHandler = (ctx: Context, args: Record<string, any>, name: string) => Promise<unknown>;
