import { createServer, type Server } from 'node:http';
import { z } from 'zod';
import type { Orchestrator } from './orchestrator.js';
import { authorized, body, failure, HttpError, json } from './http.js';
import { workspace } from './spawner.js';
import type { UsageLookup } from './usage-lookup.js';

export function apiServer(engine: Orchestrator, token: string, usageLookup?: UsageLookup): Server {
  const server = createServer(async (req, res) => {
    try {
      if ((req.url === '/tools' || req.url === '/native-tools') && req.method === 'POST') {
        const cap = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
        if (!engine.hasContext(cap)) throw new HttpError(401, 'Expired tool capability');
        if (req.url === '/native-tools') return json(res, 200, await engine.nativeTool(cap, await body(req)));
        const request = z.object({ name: z.string(), arguments: z.unknown() }).strict().parse(await body(req));
        return json(res, 200, await engine.tool(cap, request.name, request.arguments));
      }
      if (!authorized(req, token)) throw new HttpError(401, 'Unauthorized');
      if (req.method === 'GET' && req.url === '/health') return json(res, 200, { name: 'Quotient', version: '0.0.1' });
      if (req.method === 'GET' && req.url === '/usage') return json(res, 200, engine.store.usage());
      const usageMatch = /^\/usage\/([^/?]+)$/.exec(req.url ?? '');
      if (req.method === 'GET' && usageMatch) {
        const provider = usageMatch[1];
        if (provider !== 'qoder' && provider !== 'kimi') throw new HttpError(400, 'Unsupported usage provider');
        if (!usageLookup) throw new HttpError(503, 'Usage lookup unavailable');
        return json(res, 200, await usageLookup.lookup(provider));
      }
      if (req.method === 'GET' && req.url === '/chats') return json(res, 200, engine.store.chats());
      if (req.method === 'POST' && req.url === '/chats') {
        const data = z.object({ workspace: z.string(), model: z.string().optional() }).strict().parse(await body(req));
        const model = data.model ?? engine.config.orchestrator.model;
        if (!engine.config.models.some(m => m.id === model)) throw new HttpError(400, 'Unknown model');
        if (engine.config.models.find(m => m.id === model)?.provider === 'codex') throw new HttpError(400, 'Codex execution is disabled in v0');
        const path = await workspace(data.workspace, engine.config.workspace_roots);
        return json(res, 201, engine.store.createChat(path, model));
      }
      const chatMatch = /^\/chats\/([a-f0-9-]{36})$/.exec(req.url ?? '');
      if (chatMatch && req.method === 'GET') {
        const chat = engine.store.chat(chatMatch[1]);
        if (!chat) throw new HttpError(404, 'Unknown chat');
        return json(res, 200, { ...chat, prompts: engine.store.transcript(chat.id), events: engine.store.history(chat.id) });
      }
      if (chatMatch && req.method === 'PATCH') {
        const data = z.object({ model: z.string() }).strict().parse(await body(req));
        engine.setModel(chatMatch[1], data.model);
        return json(res, 200, engine.store.chat(chatMatch[1]));
      }
      const match = /^\/chats\/([a-f0-9-]{36})\/(turns|stop|events)$/.exec(req.url ?? '');
      if (match && req.method === 'GET' && match[2] === 'events') {
        if (!engine.store.chat(match[1])) throw new HttpError(404, 'Unknown chat');
        return json(res, 200, engine.store.history(match[1]));
      }
      if (match && req.method === 'POST' && match[2] === 'stop') { engine.stop(match[1]); return json(res, 200, { stopping: true }); }
      if (match && req.method === 'POST' && match[2] === 'turns') {
        const data = z.object({ prompt: z.string().min(1).max(65536) }).strict().parse(await body(req));
        const controller = new AbortController();
        res.on('close', () => { if (!res.writableEnded) controller.abort(new Error('Client disconnected')); });
        await engine.turn(match[1], data.prompt, event => {
          if (res.destroyed) return;
          if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
          res.write(`${JSON.stringify(event)}\n`);
          if (res.writableLength > 1024 * 1024) { controller.abort(new Error('Slow client')); res.destroy(); }
        }, controller.signal);
        return res.end();
      }
      throw new HttpError(404, 'Not found');
    } catch (e) { failure(res, e); }
  });
  server.requestTimeout = 150000;
  return server;
}
export async function listen(server: Server, port: number, host: string): Promise<void> {
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); });
}
