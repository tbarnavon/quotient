/**
 * List prices of each token kind relative to fresh input, so that tokens of different kinds can be added up.
 * Prices as of December 2026. Claude: platform.claude.com/docs/en/about-claude/pricing. GPT:
 * developers.openai.com/api/docs/pricing. Models without an official price found keep the values used before;
 * that includes Kimi (Moonshot’s price tables could not be read) and Qoder (billed in credits).
 */
export type CacheTtl = '5m' | '1h';
export type TokenWeights = { input: number; output: number; cacheRead: number; cacheWrite: number };

const unknown: TokenWeights = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
// The first match wins. Bare names are the Claude CLI’s aliases, taken to mean the newest version of each.
const claude: [RegExp, number][] = [
  [/^(fable($|\[)|claude-(fable|mythos)-5-[12](?!\d))/, 0.025],
  [/^((opus|sonnet)($|\[)|claude-(opus|sonnet)-5-[56](?!\d))/, 0.05],
  // Haiku 5.5 and, by Anthropic’s price list, every other Claude model.
  [/^(haiku($|\[)|claude-)/, 0.1],
];
// GPT cache writes are the 30-minute price; 5.5 and older list none and keep 1.25.
const gpt: [RegExp, Partial<TokenWeights>][] = [
  [/^gpt-6\.[23]-astra/, { cacheRead: 0.05 }],
  [/^gpt-6\.[12]-sol/, { cacheRead: 0.05 }],
  [/^gpt-6\.1-terra/, { cacheRead: 0.05 }],
  [/^gpt-5\.6-/, { output: 6 }],
  [/^gpt-5\.[45](?!-pro)/, { output: 6 }],
  [/^gpt-5\.[12](?!-pro)/, { output: 8 }],
];

/** `ttl` is the lifetime of the prompt cache written to. It only changes Claude’s price; Claude runs use an hour. */
export function tokenWeights(model = '', ttl: CacheTtl = '1h'): TokenWeights {
  const read = claude.find(([name]) => name.test(model))?.[1];
  if (read !== undefined) return { input: 1, output: 5, cacheRead: read, cacheWrite: ttl === '5m' ? 1.25 : 2 };
  return { ...unknown, ...gpt.find(([name]) => name.test(model))?.[1] };
}
