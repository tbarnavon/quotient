import { taskListSchema } from '../task-list.js';
import { githubGitSchema, githubSchema, secretSchema, waitRunSchema } from '../github.js';
import { z } from 'zod';
import { cheatSheetLimits, noteKinds, proposedItem } from '../cheat-sheet.js';
import { networkDomain, networkSourceId } from '../settings.js';
import { noteText } from '../memory.js';
import { proposedGuide, proposedGuideChange } from '../prompting.js';
import { maxExecMs, packageList } from '../spawner.js';
import { efforts, taskTypes } from '../types.js';
import type { Turn, Context } from './types.js';

const compactHint = 'First have the worker summarise its session and go on in a new one with its brief and that summary. Reads the whole context once and loses detail, so use it for a large context (contextTokens well above 100000) with many steps still to do, not for a short finish. A context under 50000 tokens stays as it is, and so does the session when the summary fails; compaction in the worker status says which';
export const toolSchemas = {
  show_ui: z.object({ json: z.string().max(16384) }).strict(),
  update_tasks: taskListSchema,
  // The description only titles the chat row, so no length of it may refuse the command.
  exec: z.object({ command: z.string().min(1).max(65536), timeout_ms: z.number().int().min(100).max(maxExecMs).default(30000).describe('30000 by default, at most 600000. Run a long build or test with a long timeout instead of polling it in the background'), description: z.string().optional().describe('A few words saying what the command does') }).strict(),
  install_packages: z.object({ packages: packageList, reason: z.string().trim().min(1).max(500) }).strict(),
  request_network: z.object({ sources: z.array(networkSourceId).max(20).optional(), domains: z.array(networkDomain).max(20).optional(), reason: z.string().trim().min(1).max(500) }).strict(),
  github: githubSchema,
  github_git: githubGitSchema,
  wait_github_run: waitRunSchema,
  set_github_secret: secretSchema,
  get_usage: z.object({ detail: z.boolean().optional().describe('Also the all-time usage history and the model catalog; long') }).strict(),
  read_output: z.object({ id: z.uuid(), offset: z.number().int().min(1).optional().describe('First line, from 1'), limit: z.number().int().min(1).max(5000).optional().describe('500 by default'), pattern: z.string().min(1).max(1000).optional().describe('Only lines containing this exact text; not a regular expression') }).strict(),
  read_sql: z.object({ sql: z.string().min(1).max(10000) }).strict(),
  publish_artifact: z.object({ path: z.string().min(1).max(4096) }).strict(),
  generate_image: z.object({ prompt: z.string().trim().min(1).max(8000), path: z.string().min(1).max(1024).optional(), reference_paths: z.array(z.string().min(1).max(4096)).max(5).optional(), use_attached_images: z.boolean().optional() }).strict(),
  record_task: z.object({ task_type: z.enum(taskTypes), summary: z.string().min(1).max(4000) }).strict(),
  request_budget: z.object({ max_tokens: z.number().int().min(100).max(10000000).optional(), max_tool_calls: z.number().int().min(1).max(10000).optional(), max_delegations: z.number().int().min(1).max(100).optional(), reason: z.string().min(1).max(2000) }).strict(),
  start_worker: z.object({ model: z.string(), title: z.string().trim().min(1).max(80).optional(), reason: z.string().min(1).max(500).optional(), task: z.string().min(1).max(65536), context: z.string().max(65536), task_type: z.enum(taskTypes).default('code'), effort: z.enum(efforts).optional().describe('Reasoning effort, for every call of this worker: low for mechanical, easily checked work; medium for ordinary scoped work; high or unset for hard, risky or ambiguous work. Unset uses the CLI default'), keep_account: z.boolean().optional().describe('Only when the user asked for the account of this model ID; otherwise Quotient picks the account of the same model with the most room'),
    short: z.boolean().optional().describe('Only for a task expected to finish quickly, with no command that runs over five minutes: it then uses a cheaper five-minute prompt cache. Default false'),
    separate_copy: z.boolean().optional().describe('Give the worker its own copy of the project; its changes come back as a diff to accept or deny. Use it when several workers change the same project at once. Default false: it works in the project itself'),
  }).strict(),
  resume_worker: z.object({ id: z.uuid(), instruction: z.string().min(1).max(16000).optional(), compact: z.boolean().describe(compactHint).optional() }).strict(),
  list_environments: z.object({}).strict(),
  start_remote_worker: z.object({ environment: z.string().min(1).max(200), project: z.string().min(1).max(4096).nullable(), model: z.string().min(1).max(200), title: z.string().trim().min(1).max(80).optional(), reason: z.string().min(1).max(500).optional(), task: z.string().min(1).max(65536), context: z.string().max(65536), task_type: z.enum(taskTypes).default('code'), effort: z.enum(efforts).optional().describe('Reasoning effort, for every call of this worker: low for mechanical, easily checked work; medium for ordinary scoped work; high or unset for hard, risky or ambiguous work. Unset uses the CLI default'), copy_project: z.boolean().optional().describe('Send a copy of this chat’s project, with uncommitted and new files but without what git ignores, and let the worker work in it; project must then be null. Its changes come back as a diff to accept or deny') }).strict().refine(args => !args.copy_project || args.project === null, 'Give either project or copy_project'),
  read_changes: z.object({ change_id: z.uuid().optional().describe('The id of the changes, or of their worker for its newest ones. Without it, all changes of this chat are listed'), path: z.string().min(1).max(4096).optional().describe('Only the diff of this file'), page: z.number().int().min(1).max(100_000).optional(), offset: z.number().int().min(0).max(1_000_000).optional().describe('Where a long list of files or changes goes on') }).strict(),
  accept_changes: z.object({ change_id: z.uuid() }).strict(),
  deny_changes: z.object({ change_id: z.uuid(), reason: z.string().trim().min(1).max(8000), send_to_worker: z.boolean().optional().describe('Also send the reason to the worker, so that it corrects its work in its copy') }).strict(),
  pause_for_quota: z.object({ model: z.string(), reason: z.string().trim().min(1).max(500) }).strict(),
  record_quota_decision: z.object({ reason: z.string().trim().min(1).max(500) }).strict(),
  get_worker_status: z.object({ id: z.uuid() }).strict(),
  ask_worker: z.object({ id: z.uuid(), question: z.string().min(1).max(16000) }).strict(),
  redirect_worker: z.object({ id: z.uuid(), instruction: z.string().min(1).max(16000), compact: z.boolean().describe(compactHint).optional() }).strict(),
  // The server decides how long to wait; a timeout_ms from an older session is ignored.
  wait_worker: z.object({ id: z.uuid() }),
  stop_worker: z.object({ id: z.uuid() }).strict(),
  report_progress: z.object({ step: z.string().max(2000), done: z.string().max(4000), next: z.string().max(4000) }).strict(),
  report_bug: z.object({ summary: z.string().trim().min(1).max(200).describe('One sentence'), details: z.string().trim().min(1).max(4000).describe('What you called, what you expected, what happened (the exact error), and any workaround'), tool: z.string().trim().min(1).max(100).optional().describe('The Quotient tool or feature concerned') }).strict(),
  escalate: z.object({ status: z.enum(['blocked', 'needs_decision', 'scope_too_large']), report: z.string().min(1).max(16000) }).strict(),
  remember: z.object({ text: noteText.nullable(), id: z.string().max(100).optional() }).strict()
    .refine(note => note.text !== null || note.id !== undefined, 'Give a text, or the id of the note to delete'),
  record_model_note: z.object({ model: z.string().min(1).max(200), kind: z.enum(noteKinds), text: z.string().trim().min(1).max(500), scope: z.enum(['global', 'project']).default('global') }).strict(),
  propose_model_profile: z.object({ model: z.string().min(1).max(200), items: z.array(proposedItem).min(1).max(cheatSheetLimits.itemsPerProposal) }).strict(),
  propose_prompt_guide: proposedGuide,
  propose_prompt_guide_change: proposedGuideChange,
};
export const researchOrchestratorTools = ['get_usage', 'start_worker', 'get_worker_status', 'wait_worker', 'stop_worker', 'propose_model_profile', 'propose_prompt_guide'];
export const researchWorkerTools = ['propose_model_profile', 'propose_prompt_guide', 'report_progress', 'escalate'];
export const workerTools = ['exec', 'read_output', 'install_packages', 'request_network', 'github', 'github_git', 'wait_github_run', 'get_usage', 'publish_artifact', 'report_progress', 'report_bug', 'escalate'];
export const directTools = ['show_ui', 'remember', 'exec', 'read_output', 'install_packages', 'request_network', 'github', 'github_git', 'set_github_secret', 'wait_github_run', 'get_usage', 'publish_artifact', 'read_sql', 'record_task', 'request_budget', 'report_bug'];
/** Evaluations repeat tasks, so they must not reach GitHub or change the project's sandbox image, network access or memory. */
const evaluationTools = (names: string[]) => names.filter(name => !['update_tasks', 'resume_worker', 'read_changes', 'accept_changes', 'deny_changes', 'remember', 'report_bug','github', 'github_git', 'set_github_secret', 'wait_github_run', 'install_packages', 'request_network'].includes(name));
/** Of no use without a GitHub sign-in. github_git stays: it can still clone and fetch a public repository. */
export const githubTools = ['github', 'wait_github_run', 'set_github_secret'];
/** Work the orchestrator may only start once it has written its task list for the turn. */
export const listedWork = ['start_worker', 'resume_worker', 'start_remote_worker', 'exec', 'install_packages', 'github', 'github_git', 'set_github_secret', 'publish_artifact', 'generate_image', 'accept_changes'];
/** Work from another environment stays in its sandbox and workspace: nothing that reaches further or asks the user. */
export const remoteTools = ['exec', 'read_output', 'report_progress', 'escalate'];
/** Only offered while there is an environment to reach, so nobody else pays for them in their prompts. */
export const environmentTools = ['list_environments', 'start_remote_worker'];
export const orchestratorTools = [...directTools, 'update_tasks', 'start_worker', 'resume_worker', 'get_worker_status', 'ask_worker', 'redirect_worker', 'wait_worker', 'stop_worker', 'read_changes', 'accept_changes', 'deny_changes'];
export const ownWorkTools = ['exec', 'install_packages', 'github', 'github_git', 'set_github_secret', 'publish_artifact'];
const imageTools = ['generate_image'];
const noteTools = ['record_model_note', 'propose_prompt_guide_change'];
const runTools = ['pause_for_quota', 'record_quota_decision'];
/** Every tool a role could ever be offered. The tool server drops any other name, so each list `roleTools` uses belongs here. */
export const offerableTools = (role: 'orchestrator' | 'worker'): string[] => [...new Set(role === 'worker'
  ? [...workerTools, ...researchWorkerTools, ...remoteTools, ...imageTools]
  : [...orchestratorTools, ...researchOrchestratorTools, ...environmentTools, ...imageTools, ...noteTools, ...runTools])];
/** The tools a model call may use. */
export function allowedTools(ctx: Context, available: { images(): boolean; environments(turn: Turn): boolean }): string[] {
  const names = roleTools(ctx, available);
  const offered = ctx.turn.evaluation ? evaluationTools(names) : names;
  // Only ever takes away, so a stored list cannot bring back a tool the role no longer has.
  const gone = offered.filter(name => ctx.withheld?.includes(name));
  if (!gone.length) return offered;
  // "-request_network" is no tool: it tells the MCP layer that no description may point to it.
  return [...offered.filter(name => !gone.includes(name)), ...(gone.includes('request_network') ? ['-request_network'] : [])];
}
function roleTools(ctx: Context, available: { images(): boolean; environments(turn: Turn): boolean }): string[] {
  if (ctx.turn.operation) return [];
  if (ctx.turn.remote) return remoteTools;
  if (ctx.turn.research) return ctx.role === 'worker' ? researchWorkerTools : researchOrchestratorTools;
  const images = !ctx.turn.evaluation && available.images() ? imageTools : [];
  if (ctx.role === 'worker') return [...workerTools, ...images];
  if (ctx.turn.evaluation?.mode === 'delegated') return ['start_worker', 'wait_worker', 'get_worker_status', 'stop_worker', 'get_usage'];
  if (!ctx.turn.orchestratorMode || ctx.turn.evaluation?.mode === 'standalone') return [...directTools, ...images];
  const notes = ctx.turn.evaluation ? [] : noteTools;
  const names = [...orchestratorTools, ...images, ...(available.environments(ctx.turn) ? environmentTools : []), ...notes];
  return ctx.turn.run ? [...names, ...runTools] : names;
}
