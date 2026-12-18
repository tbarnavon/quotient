import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { orchestratorTools, workerTools, toolSchemas } from './orchestrator.js';
import { post } from './http.js';

const descriptions: Record<string, string> = {
  exec: 'Run a shell command inside the network-disabled chat sandbox. No host execution.',
  get_usage: 'Read usage, quota windows, model catalog and current prompt budget.',
  start_worker: 'Start a worker within the configured per-chat cap (one by default) with a self-contained task and context/files/expected output. Original prompt is attached automatically. Wait before your own workspace work.',
  get_worker_status: 'Passive worker snapshot; does not interrupt or spend worker tokens.',
  wait_worker: 'Wait for the worker to complete/escalate, or return its snapshot on timeout.',
  stop_worker: 'Cancel the worker; workspace changes remain.',
  report_progress: 'Record the current milestone, completed work and next step.',
  escalate: 'Stop and report a blocker, missing decision or underestimated scope.',
};
export async function main(): Promise<void> {
  const url = process.env.QUOTIENT_MCP_URL, token = process.env.QUOTIENT_MCP_TOKEN;
  if (!url || !token) throw new Error('Missing scoped MCP connection');
  const names = process.env.QUOTIENT_MCP_ROLE === 'worker' ? workerTools : orchestratorTools;
  const server = new Server({ name: 'quotient', version: '0.0.1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: names.map(name => ({
    name, description: descriptions[name], inputSchema: z.toJSONSchema(toolSchemas[name as keyof typeof toolSchemas]) as any,
  })) }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    try {
      if (!names.includes(request.params.name)) throw new Error('Tool unavailable');
      const result = await post(url, token, { name: request.params.name, arguments: request.params.arguments ?? {} }, AbortSignal.timeout(150000));
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (e) { return { isError: true, content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }] }; }
  });
  await server.connect(new StdioServerTransport());
}
await main();
