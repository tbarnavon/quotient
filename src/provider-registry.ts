import type { Config } from './config.js';
import type { SessionRuntime } from './sessions.js';
import type { Provider } from './types.js';
import { CliProvider } from './providers.js';
import { QoderProvider } from './qoder.js';
import { KimiProvider } from './kimi.js';
import type { UsageLookup } from './usage-lookup.js';
import { discoverNativeLimits, discoverNativeModels } from './model-discovery.js';
import type { Model } from './config.js';

export function configureBundledAdapters(config: Config): void {
  config.sessions.codex_binary ??= '/usr/local/bin/quotient-codex';
  config.sessions.qoder_entry ??= '/usr/local/lib/node_modules/@qoder-ai/qodercli/bundle/qodercli.js';
  config.sessions.kimi_entry ??= '/usr/local/lib/node_modules/@moonshot-ai/kimi-code/dist/main.mjs';
}

export function providers(config: Config, sessions?: SessionRuntime, usage?: UsageLookup): Record<string, Provider> {
  const { accounts } = config;
  const { codex_binary: codex, qoder_entry: qoder, kimi_entry: kimi, credential_home: home } = config.sessions;
  const accountHome = (provider: string) => (id?: string) => {
    if (!id) return home;
    const account = accounts.find(entry => entry.provider === provider && entry.id === id);
    if (!account) throw new Error('Unknown provider account');
    return account.credential_home;
  };
  const registered: Partial<Record<Model['provider'], Provider>> = {
    claude: new CliProvider('claude', 'claude', sessions, accounts, home),
    ...(codex ? { codex: new CliProvider('codex', codex, sessions, accounts, home) } : {}),
    ...(qoder ? { qoder: new QoderProvider(qoder, sessions, accountHome('qoder')) } : {}),
    ...(kimi ? { kimi: new KimiProvider(kimi, sessions, accountHome('kimi'), usage?.kimiReset.bind(usage)) } : {}),
  };
  for (const [provider, adapter] of Object.entries(registered)) {
    adapter.listModels = account => discoverNativeModels(config, provider as Model['provider'], accountHome(provider)(account));
    if (provider === 'claude' || provider === 'codex') {
      adapter.readLimits = async account => (await discoverNativeLimits(config, provider, accountHome(provider)(account)))
        .map(quota => account ? { ...quota, subscription: `${provider}/${account}` } : quota);
    }
  }
  return registered;
}
