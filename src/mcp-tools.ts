import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { toolSchemas } from './orchestrator.js';

/** Models copy this, so a test keeps it valid. */
export const showUiExample = '{"version":"1.0","createSurface":{"surfaceId":"deploy","catalogId":"https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json","components":[{"id":"root","component":"Column","children":["target","send"]},{"id":"target","component":"ChoicePicker","label":"Deploy to","value":{"@path":"/target"},"variant":"mutuallyExclusive","options":[{"label":"Staging","value":"staging"},{"label":"Production","value":"production"}]},{"id":"send","component":"Button","child":"caption","action":{"event":{"name":"submit"}}},{"id":"caption","component":"Text","text":"Send"}]}}';
const descriptions: Record<string, string> = {
  show_ui: 'Show a native form or table in the chat. Use it when picking or filling in is easier for the user than typing: a choice between options, several values at once, or a table with buttons. Use plain Markdown for everything else, including tables to read. Not for approvals or secrets. Ask only what you need, then end your turn: the reply arrives as a user message. json is one A2UI 1.0 message, for example ' + showUiExample + '. Components: Row and Column (children), Card (child), Text (text), Button (child is a Text id, action), TextField (label, value), ChoicePicker (label, value, options, variant mutuallyExclusive or multipleSelection), Table (@catalogId "urn:quotient:tables:1", columns of strings, rows of string arrays). Each input binds its own @path.',
  exec: 'Run a shell command inside the chat sandbox. No host execution. The sandbox has no network of its own; it can only download (GET and HEAD over HTTPS) from hosts the user allowed, see request_network. blocked_domains in the result lists hosts that were refused. Set description to a few words saying what the command does; the user sees it as the title of the call.',
  install_packages: 'Install Debian packages for this project’s sandboxes when a command you need is missing. Give exact Debian (trixie) package names, all in one call, and a short reason; the user is asked to approve every install. Packages stay installed for later chats in the same project. Only apt packages: for npm, pip and other registries use request_network and then their own tools in exec. A long install returns status "installing"; call again with the same packages to keep waiting.',
  request_network: 'Ask the user to let this project’s sandboxes download from package sources (npm, python, java, rust, go, ruby, php, dotnet) or from named domains (example.com or *.example.com). Download-only: GET and HEAD over HTTPS, so nothing can be published or uploaded, and git clone, fetch and pull still do not work (use github_git). Give a short reason and ask for only what the task needs, all in one call. The user approves every new request, in every permission mode; access is kept for this project and works in running sandboxes at once. Returns immediately when everything is already allowed.',
  github: 'Run the GitHub CLI outside the sandbox with the operator’s sign-in. args are the words after "gh", for example ["pr","list","--state=open"]. Set repo to owner/name; there is no checkout to infer it from. Long flags only. Pass long text through input with --body-file=- . Covers pr, issue, run, workflow, release, repo, label and search commands, and gh api for the rest. Changes to GitHub follow the chat’s permission mode.',
  github_git: 'Clone, fetch from or push to a GitHub repository. The sandbox cannot use git over the network (downloads there are GET-only, and git needs uploads even to fetch), so git clone, fetch, pull and push do not work through exec; commit, merge and rebase there, then use this. clone fills an empty directory; fetch updates origin/* and tags without touching your branches; push sends one committed local branch. directory is relative to the workspace.',
  publish_artifact: 'Record an immutable downloadable copy of a generated file owned by this chat workspace. Maximum 16 MiB. Files outside the workspace and credential files are rejected.',
  get_usage: 'Read usage, quota windows, model catalog and current prompt budget.',
  read_sql: 'Query usage.db with read-only SELECTs over calls, conversations, quota_snapshots and non-content prompt columns. No mutations, attached databases, extensions, transcripts or approval details. Limited to 200 rows, 256 KiB and 2 seconds.',
  record_task: 'Record a faithful rewritten task summary and task type for usage analysis without changing the original user prompt. Do not add unstated requirements.',
  request_budget: 'Request an explicit human-approved prompt budget increase. No increase occurs without approval.',
  start_worker: 'Start a worker within the configured per-chat cap (one by default) with a self-contained task and context/files/expected output. Give a title of 2 to 6 words naming the task, which the user sees on the worker’s card, and a concise routing reason for the selected model and subscription. Original prompt is attached automatically. Wait before your own workspace work.',
  pause_for_quota: 'After workers finish, save this run for continuation when an observed quota block prevents further useful progress. Supply the blocked model ID and explain why waiting fits this task. Quotient uses the observed reset time when available.',
  record_quota_decision: 'Record how and why you continued after an observed quota block, for the user’s Orchestrator summary.',
  get_worker_status: 'Passive worker snapshot; does not interrupt or spend worker tokens. For one look, not for waiting: repeated checks of a running worker wait like wait_worker.',
  ask_worker: 'Queue a question for the next worker turn boundary. The reply consumes the shared prompt budget; wait_worker for completion.',
  redirect_worker: 'Queue revised instructions for the next worker turn boundary without interrupting an in-flight tool. The original user prompt is preserved.',
  wait_worker: 'Wait for the worker. Returns as soon as any running worker finishes or escalates, or the user sends a message; otherwise returns a short snapshot when a worker goes quiet or the wait gets long, and you call it again. This is the cheapest way to wait.',
  stop_worker: 'Cancel the worker; workspace changes remain.',
  report_progress: 'Record the current milestone, completed work and next step.',
  escalate: 'Stop and report a blocker, missing decision or underestimated scope.',
  record_model_note: 'Propose a short note about a catalog model for the operator’s model cheat sheet: a repeated failure, a clear strength, a quirk or a cost surprise. Scope "project" limits it to this chat’s project. Notes stay pending until the operator approves them. At most three per prompt.',
  propose_model_profile: 'Propose sourced findings about a model under research: strength, weakness, vision ("yes"/"no") or context_tokens (a number). Every finding needs an https source_url you read. Findings stay pending until the operator approves them.',
  propose_prompt_guide: 'Propose a revised prompting guide for a provider under research (full text), or a short addition for one of its models (give model as a catalog ID). Needs the https source_urls of the official documentation you read. Proposals stay pending until the operator approves them.',
  propose_prompt_guide_change: 'Propose a short addition (one or two sentences) to the prompting guide of a provider or a catalog model, when briefs written for it were misunderstood or failed in a way a guide line would prevent, more than once. Give either provider or model, the reason, and the worker_id that showed it when there is one. Proposals stay pending until the operator approves them; the chat does not wait. At most two per prompt.',
};
export function makeToolServer(names: readonly string[], call: (name: string, args: unknown) => Promise<unknown>): Server {
  const server = new Server({ name: 'quotient', version: '0.0.1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: names.map(name => ({
    name, description: descriptions[name], inputSchema: z.toJSONSchema(toolSchemas[name as keyof typeof toolSchemas]) as { type: 'object' },
  })) }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      if (!names.includes(request.params.name)) throw new Error('Tool unavailable');
      const result = await call(request.params.name, request.params.arguments ?? {});
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (e) { return { isError: true, content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }] }; }
  });
  return server;
}
