import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { orchestratorTools, researchOrchestratorTools, researchWorkerTools, workerTools } from './orchestrator.js';
import { postTool } from './http.js';
import { makeToolServer } from './mcp-tools.js';

export async function main(): Promise<void> {
  const url = process.env.QUOTIENT_MCP_URL, token = process.env.QUOTIENT_MCP_TOKEN;
  if (!url || !token) throw new Error('Missing scoped MCP connection');
  // The server decides each context's tools; this only bounds what a role could ever be offered.
  const allowed = [...new Set(process.env.QUOTIENT_MCP_ROLE === 'worker'
    ? [...workerTools, ...researchWorkerTools]
    : [...orchestratorTools, ...researchOrchestratorTools, 'record_model_note', 'pause_for_quota', 'record_quota_decision'])];
  const requested = process.env.QUOTIENT_MCP_TOOLS;
  const wanted = requested?.split(',');
  // Entries starting with "-" name withheld tools, for the descriptions.
  const names = wanted === undefined ? allowed : [...allowed.filter(name => wanted.includes(name)), ...wanted.filter(name => name.startsWith('-'))];
  const server = makeToolServer(names, async (name, args) =>
    await postTool(url, token, { name, arguments: args }), process.env.QUOTIENT_MCP_PLAIN_EXEC === '1');
  await server.connect(new StdioServerTransport());
}
await main();
