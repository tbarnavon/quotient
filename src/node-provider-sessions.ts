import { cliToolMs } from './http.js';
import { requireProviders } from './provider-install.js';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { parse, stringify } from 'smol-toml';
import { z } from 'zod';

export type NodeProvider = 'qoder' | 'kimi';
export const providerPackages = {
  qoder: { name: '@qoder-ai/qodercli', version: '1.2.1', entry: 'bundle/qodercli.js' },
  kimi: { name: '@moonshot-ai/kimi-code', version: '2.9.0', entry: 'dist/main.mjs' },
};

async function readFileBounded(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Unsupported CLI state file');
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(data);
    if (bytesRead !== stat.size) throw new Error('CLI state file changed while being read');
    return data.subarray(0, bytesRead).toString('utf8');
  } finally { await file.close(); }
}

export async function nodeProviderEntry(provider: NodeProvider, command: string): Promise<{ root: string; entry: string }> {
  requireProviders();
  const entry = await realpath(command), root = dirname(dirname(entry)), expected = providerPackages[provider];
  if (relative(root, entry) !== expected.entry) throw new Error(`Configure the official ${expected.name} entry`);
  const manifestPath = join(root, 'package.json');
  for (const path of [root, dirname(entry), entry, manifestPath]) {
    const stat = await lstat(path);
    if (stat.uid !== 0 || (stat.mode & 0o022) || stat.isSymbolicLink()) throw new Error('Provider installation must be root-owned and non-writable');
  }
  const manifest = JSON.parse(await readFileBounded(manifestPath));
  if (manifest.name !== expected.name || manifest.version !== expected.version) {
    throw new Error(`Expected ${expected.name}@${expected.version} for this adapter`);
  }
  return { root, entry };
}

const oauthKey = z.string().regex(/^oauth\/kimi-code(?:-env-[0-9a-f]{16})?$/);
const kimiProvider = z.object({
  type: z.literal('kimi'),
  base_url: z.enum(['https://api.kimi.ai/coding/v1', 'https://api.kimi.com/coding/v1']),
  api_key: z.literal('').optional(),
  oauth: z.object({ storage: z.literal('file'), key: oauthKey, oauth_host: z.enum(['https://auth.kimi.ai', 'https://auth.kimi.com']) }),
});
const kimiModel = z.object({
  provider: z.literal('managed:kimi-code'), model: z.string().min(1),
  max_context_size: z.number().int().positive().optional(), capabilities: z.array(z.string()).optional(),
  display_name: z.string().optional(), support_efforts: z.array(z.string()).optional(), default_effort: z.string().optional(),
});

export async function kimiSessionConfig(home: string, model?: string) {
  const path = join(home, '.kimi-code/config.toml');
  if (await realpath(path) !== path) throw new Error('Kimi login configuration must be a regular file');
  let input: { providers: Record<string, unknown>; models: Record<string, unknown>; default_model?: string };
  try {
    input = z.object({ providers: z.record(z.string(), z.unknown()), models: z.record(z.string(), z.unknown()), default_model: z.string().optional() })
      .parse(parse(await readFileBounded(path)));
  }
  catch { throw new Error('Could not read the official Kimi login configuration'); }
  const providerResult = kimiProvider.safeParse(input.providers['managed:kimi-code']);
  if (!providerResult.success) throw new Error('Kimi requires the official Kimi Code subscription login');
  const models: Record<string, z.infer<typeof kimiModel>> = {};
  for (const [id, raw] of Object.entries(input.models)) {
    if (!/^kimi-code\/[a-zA-Z0-9._-]+$/.test(id)) continue;
    const parsed = kimiModel.safeParse(raw);
    if (parsed.success) models[id] = parsed.data;
  }
  const requested = model ?? input.default_model;
  const selected = typeof requested === 'string' && (Object.hasOwn(models, requested) ? requested : Object.keys(models).find(key => models[key].model === requested));
  if (!selected) throw new Error('The configured Kimi model is not in this subscription’s official model list');
  const provider = providerResult.data;
  return {
    model: selected,
    models: Object.entries(models).map(([id, entry]) => ({ model: id, name: entry.display_name ?? id })),
    credential: `.kimi-code/credentials/${provider.oauth.key.slice('oauth/'.length)}.json`,
    contents: stringify({ default_model: selected, telemetry: false,
      providers: { 'managed:kimi-code': provider }, models,
      // Same services `kimi login` writes, derived from the validated subscription provider.
      services: {
        moonshot_search: { base_url: `${provider.base_url}/search`, api_key: '', oauth: provider.oauth },
        moonshot_fetch: { base_url: `${provider.base_url}/fetch`, api_key: '', oauth: provider.oauth },
      },
      tools: { enabled: ['mcp__quotient__*', 'WebSearch', 'FetchURL'] },
      // Kimi gives an MCP tool 60 s unless told otherwise; Quotient's wait for commands, workers and the user.
      mcp: { tool_timeout_ms: cliToolMs },
    }),
  };
}

export async function savedLogin(homeFor: (account?: string) => string, account: string | undefined, credential: string | ((home: string) => Promise<string>), provider: string) {
  try {
    const home = homeFor(account);
    const path = join(home, typeof credential === 'string' ? credential : await credential(home));
    const file = await lstat(path);
    const loggedIn = file.isFile() && file.size > 0 && (file.mode & 0o077) === 0;
    return { loggedIn, detail: loggedIn ? `Saved ${provider} login found. Live validity was not checked.` : `No private ${provider} login found`, ...(account ? { account } : {}) };
  } catch { return { loggedIn: false, detail: `No usable ${provider} login found`, ...(account ? { account } : {}) }; }
}
