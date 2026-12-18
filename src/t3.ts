import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Config } from './config.js';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const bridgeConnectionSchema = z.object({ url: z.url(), token: z.string().min(32), configPath: z.string() }).strict();
export function configureFork(config: Config, configPath: string, url: string, token: string, home = join(projectRoot, '.quotient/t3')): string {
  const state = join(home, 'userdata'); mkdirSync(state, { recursive: true, mode: 0o700 }); chmodSync(home, 0o700); chmodSync(state, 0o700);
  const connection = join(home, 'bridge.json');
  writeFileSync(connection, JSON.stringify(bridgeConnectionSchema.parse({ url, token, configPath: resolve(configPath) })), { mode: 0o600 }); chmodSync(connection, 0o600);
  const settingsPath = join(state, 'settings.json');
  if (!existsSync(settingsPath)) {
    writeFileSync(settingsPath, JSON.stringify({
      providerInstances: {
        codex: { driver: 'codex', enabled: false }, claudeAgent: { driver: 'claudeAgent', enabled: false },
        quotient: { driver: 'acpRegistry', displayName: 'Quotient', enabled: true, usageAccess: 'denied', config: {
          source: 'local', enabled: true, commandPath: process.execPath,
          commandArgs: [join(projectRoot, 'dist/src/cli.js'), 'acp', '--connection', connection],
          customModels: config.models.filter(m => m.provider === 'claude').map(m => m.id) },
        },
      },
      defaultModelSelection: { instanceId: 'quotient', model: config.orchestrator.model },
      textGenerationModelSelection: { instanceId: 'codex', model: 'default' },
      textGenerators: {}, mcpGatewayEnabled: false,
    }, null, 2), { flag: 'wx', mode: 0o600 });
  }
  return home;
}
export function readBridgeConnection(path: string): z.infer<typeof bridgeConnectionSchema> { return bridgeConnectionSchema.parse(JSON.parse(readFileSync(path, 'utf8'))); }
export function forkEnvironment(home: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(QUOTIENT_TOKEN|QUOTIENT_SPAWNER_TOKEN|T3CODE_|VITE_|EXPO_PUBLIC_|OTEL_)/.test(key)) delete env[key];
  return { ...env, T3CODE_HOME: home, T3CODE_TELEMETRY_ENABLED: 'false', DO_NOT_TRACK: '1' };
}
export async function launchFork(home: string, args: string[], development: boolean, workspace: string): Promise<void> {
  const node = join(projectRoot, '.quotient/toolchain/node_modules/node/bin/node');
  const executable = existsSync(node) ? node : process.execPath;
  const entry = join(projectRoot, 't3', development ? 'scripts/dev-runner.ts' : 'apps/server/dist/bin.mjs');
  if (!existsSync(entry)) throw new Error('Build the fork first with npm run fork:build');
  const child = spawn(executable, [entry, ...(development ? ['dev', '--home-dir', home, '--no-seed'] : ['--base-dir', home]), ...args.filter(arg => !development || arg !== '--no-browser')], {
    cwd: development ? join(projectRoot, 't3') : workspace, stdio: 'inherit', env: { ...forkEnvironment(home), PATH: `${dirname(executable)}:${process.env.PATH ?? ''}` },
  });
  const stop = () => child.kill('SIGTERM'); process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    await new Promise<void>((resolve, reject) => { child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Fork exited ${code}`))); });
  } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
}
