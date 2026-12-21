import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { orchestratorTools, researchOrchestratorTools, researchWorkerTools, workerTools } from './orchestrator.js';
import { post } from './http.js';
import { makeToolServer } from './mcp-tools.js';

export async function main(): Promise<void> {
  const url = process.env.QUOTIENT_MCP_URL, token = process.env.QUOTIENT_MCP_TOKEN;
  if (!url || !token) throw new Error('Missing scoped MCP connection');
  // The server decides each context's tools; this only bounds what a role could ever be offered.
  const allowed = [...new Set(process.env.QUOTIENT_MCP_ROLE === 'worker'
    ? [...workerTools, ...researchWorkerTools]
    : [...orchestratorTools, ...researchOrchestratorTools, 'record_model_note', 'pause_for_quota', 'record_quota_decision'])];
  const requested = process.env.QUOTIENT_MCP_TOOLS;
  const names = requested === undefined ? allowed : allowed.filter(name => requested.split(',').includes(name));
  const server = makeToolServer(names, async (name, args) =>
    await post(url, token, { name, arguments: args }, AbortSignal.timeout(650000)));
  await server.connect(new StdioServerTransport());
}
await main();
