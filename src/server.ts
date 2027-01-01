import { chatUsage } from './orchestrator/chat-usage.js';
import { createServer, type Server } from 'node:http';
import { z } from 'zod';
import type { Orchestrator } from './orchestrator.js';
import { authorized, body, failure, HttpError, json } from './http.js';
import type { UsageLookup } from './usage-lookup.js';
import { readUsageSql } from './analytics-query.js';
import { imageLimits, imageTypes, taskTypes, generationOperations, orchestratorModes } from './types.js';
import { Artifacts, maxArtifactBytes } from './artifacts.js';
import { evaluate } from './evaluation.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { makeToolServer } from './mcp-tools.js';
import { OrchestratorRunInterrupted, orchestratorRunActivity } from './orchestrator-run.js';
import { updateUsageData, usageData } from './usage-data.js';
import { projectUsage, usageDashboard, usageDayMs, usageRecords } from './usage-dashboard.js';
import { executionProvider } from './config.js';
import { NativeAuth, nativeAuthRequest, nativeInstance } from './native-auth.js';
import { githubAuthAction, type GitHubAuth } from './github.js';
import { removeDeletedAccounts } from './account-cleanup.js';
import type { CoreBackups } from './backup-core.js';

const attachedImages = {
  images: z.array(z.object({ mimeType: z.enum(imageTypes), data: z.string().min(1).max(imageLimits.each).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict()).max(imageLimits.count).default([]),
  omitted_images: z.number().int().min(0).default(0),
};
export function apiServer(engine: Orchestrator, token: string, usageLookup?: UsageLookup, nativeAuth?: NativeAuth, githubAuth?: GitHubAuth, backups?: CoreBackups): Server {
  const server = createServer(async (req, res) => {
    try {
      const providerTools = /^\/(codex|qoder|kimi)-tools$/.exec(req.url ?? '');
      if (providerTools) {
        const cap = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
        const names = engine.providerToolNames(cap, providerTools[1]);
        if (req.method !== 'POST') {
          res.setHeader('Allow', 'POST');
          throw new HttpError(405, 'This tool endpoint accepts POST only');
        }
        const input = await body(req);
        // A streamed answer starts at once and carries a keep-alive every 15 s. A silent JSON answer made Kimi give up
        // after 5 minutes and send the call again, while a question to the user may wait up to an hour.
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        const mcp = makeToolServer(names, (name, args) => engine.tool(cap, name, args), engine.plainExec(cap));
        res.once('close', () => {
          if (!res.writableEnded) engine.cancelContext(cap);
          void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, input);
        return;
      }
      if ((req.url === '/tools' || req.url === '/native-tools') && req.method === 'POST') {
        const cap = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
        if (!engine.hasContext(cap)) throw new HttpError(401, 'Expired tool capability');
        res.on('close', () => { if (!res.writableEnded) engine.cancelContext(cap); });
        if (req.url === '/native-tools') return json(res, 200, await engine.nativeTool(cap, await body(req)));
        const request = z.object({ name: z.string(), arguments: z.unknown() }).strict().parse(await body(req));
        return json(res, 200, await engine.tool(cap, request.name, request.arguments));
      }
      if (!authorized(req, token)) throw new HttpError(401, 'Unauthorized');
      if (req.method === 'GET' && req.url === '/health') return json(res, 200, { name: 'Quotient', version: '0.0.1' });
      if (req.method === 'GET' && req.url?.split('?')[0] === '/usage') {
        const params = Object.fromEntries(new URLSearchParams(req.url.split('?')[1]));
        const range = z.object({ from: z.coerce.number().int().nonnegative().default(0), to: z.coerce.number().int().nonnegative().default(Date.now()) }).strict().refine(v => v.to >= v.from, 'to must be at or after from').parse(params);
        return json(res, 200, engine.store.usage(range.from, range.to));
      }
      if (req.method === 'POST' && req.url === '/usage/query') {
        const { sql } = z.object({ sql: z.string().min(1).max(10000) }).strict().parse(await body(req));
        const controller = new AbortController();
        res.on('close', () => { if (!res.writableEnded) controller.abort(); });
        return json(res, 200, await readUsageSql(engine.store.path, sql, controller.signal));
      }
      if (req.method === 'GET' && req.url?.split('?')[0] === '/usage/dashboard') {
        const now = Date.now();
        const params = new URLSearchParams(req.url.split('?')[1]);
        const { from, to } = z.object({
          from: z.coerce.number().int().nonnegative().default(now - 30 * usageDayMs),
          to: z.coerce.number().int().positive().max(8.64e15).default(now),
        }).strict().refine(range => range.to > range.from && range.to - range.from <= 92 * usageDayMs, 'Choose a usage window up to 92 days').parse(Object.fromEntries(params));
        return json(res, 200, usageDashboard(engine.store, engine.config.models, from, to, now, engine.emails));
      }
      if (req.method === 'GET' && ['/usage/records', '/project-usage'].includes(req.url?.split('?')[0] ?? '')) {
        const [path, query] = req.url!.split('?');
        const { from, to } = z.object({
          from: z.coerce.number().int().nonnegative(), to: z.coerce.number().int().positive().max(8.64e15),
        }).strict().refine(range => range.to > range.from, 'to must be after from').parse(Object.fromEntries(new URLSearchParams(query)));
        return json(res, 200, path === '/project-usage' ? await projectUsage(engine.store, engine.config, from, to) : usageRecords(engine.store, from, to));
      }
      const usageMatch = /^\/usage\/([^/?]+)$/.exec(req.url?.split('?')[0] ?? '');
      if (req.method === 'GET' && usageMatch) {
        const provider = usageMatch[1];
        if (provider !== 'qoder' && provider !== 'kimi') throw new HttpError(400, 'Unsupported usage provider');
        if (!usageLookup) throw new HttpError(503, 'Usage lookup unavailable');
        const { account } = z.object({ account: z.string().regex(/^[a-zA-Z0-9._-]+$/).optional() }).strict()
          .parse(Object.fromEntries(new URLSearchParams(req.url?.split('?')[1])));
        if (account && (provider !== 'qoder' || !engine.config.accounts.some(entry => entry.provider === provider && entry.id === account))) throw new HttpError(404, 'Unknown usage account');
        return json(res, 200, await usageLookup.lookup(provider, account));
      }
      if (req.method === 'GET' && req.url === '/evaluation-results') return json(res, 200, engine.store.evaluationResults());
      if (req.method === 'POST' && req.url === '/evaluate') {
        const data = await body(req), controller = new AbortController();
        res.on('close', () => { if (!res.writableEnded) controller.abort(new Error('Client disconnected')); });
        return json(res, 200, await evaluate(engine, data, controller.signal));
      }
      if (req.method === 'POST' && req.url === '/generate') {
        const data = z.object({ workspace: z.string().min(1).optional(), model: z.string().min(1), prompt: z.string().min(1).max(262144), operation: z.enum(generationOperations) }).strict().parse(await body(req));
        const controller = new AbortController();
        res.on('close', () => { if (!res.writableEnded) controller.abort(new Error('Client disconnected')); });
        return json(res, 200, await engine.generate(data.workspace, data.model, data.prompt, data.operation, controller.signal));
      }
      if (req.method === 'GET' && req.url === '/models') return json(res, 200, engine.catalog());
      if (req.method === 'GET' && req.url === '/cheatsheet') return json(res, 200, await engine.cheatSheetView());
      if (req.method === 'POST' && req.url === '/cheatsheet/actions') return json(res, 200, await engine.applyCheatSheetAction(await body(req)));
      if (req.method === 'GET' && req.url === '/prompting') return json(res, 200, engine.promptingView());
      if (req.method === 'POST' && req.url === '/prompting/actions') return json(res, 200, engine.applyPromptingAction(await body(req)));
      if (req.method === 'GET' && req.url?.split('?')[0] === '/prompting/briefs') {
        const filter = z.object({
          cursor: z.string().regex(/^\d+_[a-f0-9-]{36}$/).optional(), provider: z.string().max(40).optional(), model: z.string().max(200).optional(),
          project: z.string().max(4096).optional(), outcome: z.enum(['running', 'ok', 'escalated', 'failed', 'cancelled']).optional(),
        }).strict().parse(Object.fromEntries(new URLSearchParams(req.url.split('?')[1])));
        return json(res, 200, engine.prompting.briefs(filter));
      }
      if (req.method === 'GET' && req.url?.split('?')[0] === '/prompting/versions') {
        const { target } = z.object({ target: z.string().max(4000) }).strict().parse(Object.fromEntries(new URLSearchParams(req.url.split('?')[1])));
        return json(res, 200, engine.promptGuideVersions(target));
      }
      const login = /^\/settings\/native-auth\/([a-z]+)$/.exec(req.url ?? '');
      if (req.method === 'POST' && login && nativeAuth) {
        res.setHeader('Cache-Control', 'no-store');
        const provider = executionProvider.parse(login[1]);
        const input = nativeAuthRequest.parse(await body(req));
        const account = engine.nativeAccount(provider, input.instance);
        const state = await nativeAuth.handle(provider, input, account);
        if (input.action === 'status' && state.phase === 'succeeded') engine.invalidateNativeModelDiscovery(provider, account?.id);
        if (input.action === 'logout') engine.signedOut(provider, account!.id);
        return json(res, 200, state);
      }
      if (req.method === 'POST' && req.url === '/settings/native-accounts' && nativeAuth) return json(res, 200, await removeDeletedAccounts(engine, nativeAuth, await body(req)));
      if (req.url === '/settings/backup' && backups) {
        // The answer to turning it on holds the recovery code.
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'GET') return json(res, 200, await backups.view());
        if (req.method === 'POST') return json(res, 200, await backups.apply(await body(req)));
      }
      if (req.method === 'POST' && req.url === '/settings/native-provider') {
        const { provider, model, readUsage, instance } = z.object({
          provider: executionProvider, model: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,99}$/).optional(),
          readUsage: z.boolean().optional(), instance: nativeInstance.optional(),
        }).strict().parse(await body(req));
        const account = engine.nativeAccount(provider, instance)?.id;
        if (readUsage) void engine.refreshNativeLimits(provider, account);
        await engine.registerNativeProvider(provider, model, provider === 'qoder' ? 100 : 2_500, account);
        return json(res, 200, { ...engine.catalog(), ...(instance ? { instance: engine.instanceModels(provider, account) } : {}) });
      }
      if (req.url === '/settings/values') {
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'GET') return json(res, 200, engine.settings.view());
        if (req.method === 'PUT') return json(res, 200, engine.settings.update(await body(req)));
        if (req.method === 'DELETE') return json(res, 200, engine.settings.reset());
      }
      if (req.url === '/settings/github' && githubAuth) {
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'GET') return json(res, 200, await githubAuth.view());
        if (req.method === 'POST') return json(res, 200, await githubAuth.handle(githubAuthAction.parse(await body(req))));
      }
      if (req.url === '/settings/network') {
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'GET') return json(res, 200, await engine.networkView());
        if (req.method === 'PUT') return json(res, 200, await engine.updateNetwork(await body(req)));
      }
      if (req.url === '/settings/environments' && engine.remote) {
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'GET') return json(res, 200, engine.remote.view());
        if (req.method === 'POST') return json(res, 200, await engine.remote.apply(await body(req)));
      }
      if (req.url === '/settings/usage-data') {
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'PUT') updateUsageData(engine.store, await body(req));
        if (req.method === 'GET' || req.method === 'PUT') return json(res, 200, usageData(engine.store));
      }
      if (req.url === '/settings/memory') {
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'PUT') await engine.memory.update(await body(req));
        if (req.method === 'GET' || req.method === 'PUT') return json(res, 200, engine.memory.view());
      }
      if (req.method === 'PATCH' && req.url === '/settings/orchestrator') {
        const update = z.object({ model: z.string().min(1).optional(), backup: z.string().min(1).nullable().optional() }).strict()
          .refine(value => (value.model === undefined) !== (value.backup === undefined), 'Set either model or backup').parse(await body(req));
        if (update.model !== undefined) engine.setOrchestratorModel(update.model);
        else engine.setBackupOrchestratorModel(update.backup!);
        // Without a backup the answer is what clients got before there was one.
        return json(res, 200, { model: engine.orchestratorModel, ...(update.backup !== undefined || engine.backupOrchestratorModel !== null
          ? { backup: engine.backupOrchestratorModel, backupSharesAccount: engine.backupSharesAccount } : {}) });
      }
      if (req.method === 'GET' && req.url === '/chats') return json(res, 200, engine.store.chats());
      if (req.method === 'POST' && req.url === '/chats') {
        const data = z.object({ workspace: z.string().min(1).optional(), model: z.string().optional(), orchestrator_mode: z.enum(orchestratorModes).optional() }).strict().parse(await body(req));
        return json(res, 201, await engine.createChat(data.workspace, data.model, data.orchestrator_mode));
      }
      const chatMatch = /^\/chats\/([a-f0-9-]{36})$/.exec(req.url ?? '');
      if (chatMatch && req.method === 'GET') {
        const chat = engine.store.chat(chatMatch[1]);
        if (!chat) throw new HttpError(404, 'Unknown chat');
        return json(res, 200, { ...chat, model: engine.activeModelId(chat.model), prompts: engine.store.transcript(chat.id), events: engine.store.replay(chat.id), runs: engine.store.orchestratorRuns(chat.id).map(orchestratorRunActivity) });
      }
      if (chatMatch && req.method === 'PATCH') {
        const data = z.union([
          z.object({ model: z.string().optional(), runtime_mode: z.enum(['supervised', 'auto-edits', 'full-access']).optional() }).strict(),
          z.object({ orchestrator_mode: z.enum(orchestratorModes) }).strict(),
        ]).parse(await body(req));
        if ('orchestrator_mode' in data) {
          engine.setOrchestratorMode(chatMatch[1], data.orchestrator_mode);
          return json(res, 200, engine.store.chat(chatMatch[1]));
        }
        if (data.model !== undefined) engine.setModel(chatMatch[1], data.model);
        if (data.runtime_mode !== undefined) engine.setMode(chatMatch[1], data.runtime_mode);
        return json(res, 200, engine.store.chat(chatMatch[1]));
      }
      const spent = /^\/chats\/([a-f0-9-]{36})\/usage$/.exec(req.url ?? '');
      if (spent && req.method === 'GET') return json(res, 200, chatUsage(engine.store, spent[1]));
      const artifacts = /^\/chats\/([a-f0-9-]{36})\/(artifacts|attachments)$/.exec(req.url ?? '');
      if (artifacts && req.method === 'GET') {
        if (!engine.store.chat(artifacts[1])) throw new HttpError(404, 'Unknown chat');
        return json(res, 200, engine.store.artifacts(artifacts[1]).filter(a => a.kind === (artifacts[2] === 'attachments' ? 'attachment' : 'artifact')));
      }
      if (artifacts && artifacts[2] === 'attachments' && req.method === 'POST') {
        const data = z.object({ filename: z.string().min(1).max(255), data: z.string().max(Math.ceil(maxArtifactBytes / 3) * 4) }).strict().parse(await body(req, Math.ceil(maxArtifactBytes / 3) * 4 + 4096));
        return json(res, 201, await new Artifacts(engine.store).upload(artifacts[1], data.filename, data.data));
      }
      const files = /^\/chats\/([a-f0-9-]{36})\/files\?/.exec(req.url ?? '');
      if (files && req.method === 'POST') {
        const { name } = z.object({ name: z.string().min(1).max(1024) }).strict().parse(Object.fromEntries(new URLSearchParams(req.url!.slice(files[0].length))));
        return json(res, 201, { path: await engine.attachFile(files[1], name, req) });
      }
      const artifact = /^\/artifacts\/([a-f0-9-]{36})(\/preview)?$/.exec(req.url ?? '');
      if (artifact && req.method === 'GET') {
        const result = await new Artifacts(engine.store).read(artifact[1]);
        if (artifact[2] && result.artifact.mime !== 'text/html') throw new HttpError(400, 'Only HTML artifacts support this preview');
        res.writeHead(200, { 'Content-Type': result.artifact.mime, 'Content-Length': result.data.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': artifact[2] ? 'inline' : `attachment; filename*=UTF-8''${encodeURIComponent(result.artifact.filename)}`, 'Content-Security-Policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'; frame-ancestors 'self'" });
        return res.end(result.data);
      }
      const approvals = /^\/chats\/([a-f0-9-]{36})\/approvals(?:\/([a-f0-9-]{36}))?$/.exec(req.url ?? '');
      if (approvals && !approvals[2] && req.method === 'GET') {
        if (!engine.store.chat(approvals[1])) throw new HttpError(404, 'Unknown chat');
        return json(res, 200, engine.store.approvals(approvals[1]));
      }
      if (approvals?.[2] && req.method === 'POST') {
        const decision = z.object({ allowed: z.boolean() }).strict().parse(await body(req));
        engine.approve(approvals[1], approvals[2], decision.allowed);
        return json(res, 200, { recorded: true });
      }
      const match = /^\/chats\/([a-f0-9-]{36})\/(turns|steer|stop|compact|events|close|runs)$/.exec(req.url ?? '');
      if (match && req.method === 'GET' && ['events', 'runs'].includes(match[2])) {
        if (!engine.store.chat(match[1])) throw new HttpError(404, 'Unknown chat');
        return json(res, 200, match[2] === 'runs' ? engine.store.orchestratorRuns(match[1]) : engine.store.history(match[1]));
      }
      if (match && req.method === 'POST' && match[2] === 'close') { await engine.closeChatRuntime(match[1]); return json(res, 200, { closed: true }); }
      if (match && req.method === 'POST' && match[2] === 'stop') { engine.stop(match[1]); return json(res, 200, { stopping: true }); }
      if (match && req.method === 'POST' && match[2] === 'compact') {
        if (!engine.store.chat(match[1])) throw new HttpError(404, 'Unknown chat');
        const controller = new AbortController();
        res.on('close', () => { if (!res.writableEnded) controller.abort(new Error('the request was cancelled')); });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        // Sent at once and repeated: a compaction can outlast a client's wait. JSON allows the blank lines.
        res.flushHeaders();
        const heartbeat = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write('\n'); }, 60_000);
        res.on('close', () => clearInterval(heartbeat));
        const reason = await engine.idleCompaction.compact(match[1], controller.signal);
        return res.end(JSON.stringify(reason ? { compacted: false, reason } : { compacted: true }));
      }
      if (match && req.method === 'POST' && match[2] === 'steer') {
        const data = z.object({ prompt: z.string().min(1).max(65536), ...attachedImages }).strict().parse(await body(req, imageLimits.total + 1024 * 1024));
        engine.steer(match[1], data.prompt, { images: data.images, omitted: data.omitted_images });
        return json(res, 202, { accepted: true });
      }
      if (match && req.method === 'POST' && match[2] === 'turns') {
        const data = z.object({ prompt: z.string().min(1).max(65536), task_type: z.enum(taskTypes).default('general'), resume: z.boolean().optional(),
          handoff_excerpt: z.string().max(65536).optional(),
          ...attachedImages,
        }).strict().parse(await body(req, imageLimits.total + 1024 * 1024));
        const controller = new AbortController();
        res.on('close', () => { if (!res.writableEnded) controller.abort(new OrchestratorRunInterrupted('Client disconnected')); });
        // Clients drop a stream that is silent for 5 minutes. They skip blank lines.
        const heartbeat = setInterval(() => { if (res.headersSent && !res.writableEnded && !res.destroyed) res.write('\n'); }, 60_000);
        res.on('close', () => clearInterval(heartbeat));
        await engine.turn(match[1], data.prompt, event => {
          if (res.destroyed) return;
          if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          res.write(`${JSON.stringify(event)}\n`);
          if (res.writableLength > 1024 * 1024) { controller.abort(new OrchestratorRunInterrupted('Slow client')); res.destroy(); }
        }, controller.signal, data.task_type, undefined, undefined, data.resume, undefined, { images: data.images, omitted: data.omitted_images }, undefined, data.handoff_excerpt);
        return res.end();
      }
      throw new HttpError(404, 'Not found');
    } catch (e) { failure(res, e); }
  });
  server.requestTimeout = 150000;
  // Codex keeps an idle connection for 90 seconds. Node's 5 second default closes it first, so Codex could send a tool
  // call into a closed connection and lose it.
  server.keepAliveTimeout = 95_000;
  return server;
}
export async function listen(server: Server, port: number, host: string): Promise<void> {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); });
}
