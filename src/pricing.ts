/**
 * Anthropic first-party API list prices, USD per 1M tokens (snapshot 2026-12-23).
 * Used only to ESTIMATE an API-equivalent cost from token counts. Subscription users
 * (Claude Pro/Max) don't pay per token, so treat these as "what this would cost on the API".
 * Cache write = 1.25 × input for the 5-minute TTL, 2 × input for the 1-hour TTL;
 * cache read = 0.1 × input unless listed. Haiku 5.5 costs more for prompts over 100k tokens; usage is
 * kept per day, not per request, so its estimate uses the lower price.
 */
interface Rate {
  input: number;
  output: number;
  cacheRead?: number;
}

const RATES: [prefix: string, rate: Rate][] = [
  // longest/most specific prefixes first
  ['claude-fable-5-2', { input: 8, output: 40, cacheRead: 0.2 }],
  ['claude-mythos-5-2', { input: 8, output: 40, cacheRead: 0.2 }],
  ['claude-fable-5-1', { input: 10, output: 50, cacheRead: 0.25 }],
  ['claude-mythos-5-1', { input: 10, output: 50, cacheRead: 0.25 }],
  ['claude-fable-5', { input: 10, output: 50 }],
  ['claude-mythos-5', { input: 10, output: 50 }],
  ['claude-opus-5-6', { input: 4, output: 20, cacheRead: 0.2 }],
  ['claude-opus-5-5', { input: 4, output: 20, cacheRead: 0.2 }],
  ['claude-opus-5', { input: 5, output: 25 }],
  ['claude-opus-4-8', { input: 5, output: 25 }],
  ['claude-opus-4-7', { input: 5, output: 25 }],
  ['claude-opus-4-6', { input: 5, output: 25 }],
  ['claude-opus-4-5', { input: 5, output: 25 }],
  ['claude-opus-4-1', { input: 15, output: 75 }],
  ['claude-opus-4-0', { input: 15, output: 75 }],
  ['claude-opus-4', { input: 15, output: 75 }],
  ['claude-sonnet-5-6', { input: 2, output: 10, cacheRead: 0.1 }],
  ['claude-sonnet-5-5', { input: 2, output: 10, cacheRead: 0.1 }],
  ['claude-sonnet-5', { input: 2, output: 10 }],
  ['claude-sonnet-4-6', { input: 3, output: 15 }],
  ['claude-sonnet-4-5', { input: 3, output: 15 }],
  ['claude-sonnet-4-0', { input: 3, output: 15 }],
  ['claude-sonnet-4', { input: 3, output: 15 }],
  ['claude-3-7-sonnet', { input: 3, output: 15 }],
  ['claude-haiku-5-5', { input: 0.1, output: 0.5 }],
  ['claude-haiku-4-5', { input: 1, output: 5 }],
  ['claude-3-5-haiku', { input: 0.8, output: 4 }],
];

export const PRICING_AS_OF = '2026-12-23';

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  /** All cache-write tokens, both TTLs. */
  cacheWrite: number;
  /** The part of cacheWrite written with the 1-hour TTL (billed at 2 × input). Absent = all 5-minute. */
  cacheWrite1h?: number;
}

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
}

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

export function addUsage(a: Usage, b: Partial<Usage> | undefined): Usage {
  a.input += n(b?.input);
  a.output += n(b?.output);
  a.cacheRead += n(b?.cacheRead);
  a.cacheWrite += n(b?.cacheWrite);
  a.cacheWrite1h = n(a.cacheWrite1h) + n(b?.cacheWrite1h);
  return a;
}

export function totalTokens(u: Usage): number {
  return u.input + u.output + u.cacheRead + u.cacheWrite;
}

/**
 * Model ids differ by where Claude runs: Copilot writes `claude-sonnet-4.5`, gateways
 * `anthropic/claude-…`, Bedrock `us.anthropic.claude-…`, some UIs `Claude Sonnet 4.5`.
 * All become the API form `claude-sonnet-4-5…` before the price lookup.
 */
export function canonicalModel(model: string): string {
  const m = model.trim().toLowerCase().replace(/\s+/g, '-').replace(/(\d)\.(?=\d)/g, '$1-');
  const i = m.indexOf('claude-');
  return i > 0 ? m.slice(i) : m;
}

/** What may follow a known model's name: a date, `-v1:0`, `-latest`, `@…`, `[1m]`. Not `-7`: that is a newer model, price unknown. */
export function rateFor(model: string): Rate | undefined {
  const m = canonicalModel(model);
  return RATES.find(([prefix]) => m.startsWith(prefix) && /^(?:$|[@[]|-(?!\d{1,2}(?!\d)))/.test(m.slice(prefix.length)))?.[1];
}

/** Estimated USD, or undefined when the model has no known price (e.g. non-Anthropic models). */
export function estimateCost(model: string, u: Usage): number | undefined {
  const r = rateFor(model);
  if (!r) return undefined;
  const cacheRead = r.cacheRead ?? r.input * 0.1;
  const write1h = Math.min(n(u.cacheWrite1h), n(u.cacheWrite)); // can't exceed the total
  const write5m = n(u.cacheWrite) - write1h;
  return (n(u.input) * r.input + n(u.output) * r.output + write5m * r.input * 1.25 + write1h * r.input * 2 + n(u.cacheRead) * cacheRead) / 1e6;
}
