// Cache-write pricing: 5-minute writes cost 1.25 × input, 1-hour writes 2 × input.
// HOME must be set before importing the scanner (util.ts reads os.homedir() at load).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-pricing-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');
process.env.AIRECALL_NO_INDEX = '1';

const proj = path.join(home, 'Work', 'cache-app');
fs.mkdirSync(proj, { recursive: true });
const dir = path.join(home, '.claude', 'projects', proj.replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const M = 1_000_000;
const row = (id: string, usage: object) => ({
  type: 'assistant',
  cwd: proj,
  timestamp: '2026-11-20T10:00:00Z',
  message: { id, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }], usage },
});
fs.writeFileSync(
  path.join(dir, '11111111-0000-4000-8000-000000000001.jsonl'),
  [
    // 1M tokens written with the 1-hour TTL
    row('m1', { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: M, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: M } }),
    // 1M tokens written with the 5-minute TTL
    row('m2', { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: M, cache_creation: { ephemeral_5m_input_tokens: M, ephemeral_1h_input_tokens: 0 } }),
    // older transcript format: no TTL split -> counted as 5-minute
    row('m3', { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: M }),
  ]
    .map((r) => JSON.stringify(r))
    .join('\n') + '\n',
);

// Claude's cost-state record is a snapshot: kept only when nothing used the API after it
const out = (id: string, ts: string) => ({ type: 'assistant', cwd: proj, timestamp: ts, message: { id, model: 'claude-opus-5-5', content: [], usage: { input_tokens: 0, output_tokens: M } } });
const sid = (n: number) => `11111111-0000-4000-8000-00000000000${n}`;
const put = (n: number, rows: object[]) => fs.writeFileSync(path.join(dir, sid(n) + '.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
put(2, [out('a', '2026-11-21T10:00:00Z'), { type: 'cost-state', totalCostUSD: 20 }]); // current
put(3, [out('b', '2026-11-21T10:00:00Z'), { type: 'cost-state', totalCostUSD: 20 }, out('c', '2026-11-21T11:00:00Z')]); // stale
put(4, [out('d', '2026-11-21T10:00:00Z'), { type: 'cost-state', totalCostUSD: 0 }]); // zero
put(5, [out('e', '2026-11-21T10:00:00Z'), { type: 'cost-state', totalCostUSD: 20 }]); // a subagent ran later
fs.mkdirSync(path.join(dir, sid(5), 'subagents'), { recursive: true });
fs.writeFileSync(path.join(dir, sid(5), 'subagents', 'agent-1.jsonl'), JSON.stringify({ ...out('f', '2026-11-21T12:00:00Z'), isSidechain: true }) + '\n');

const { estimateCost } = await import('../src/pricing.ts');
const { scanAll } = await import('../src/scan.ts');
const { bestCost, computeStats, sessionCost } = await import('../src/stats.ts');

test('estimateCost: 1-hour writes at 2 × input, 5-minute at 1.25 ×', () => {
  // claude-opus-5-5 input is $4/M
  assert.equal(estimateCost('claude-opus-5-5', { input: 0, output: 0, cacheRead: 0, cacheWrite: M, cacheWrite1h: M }), 8);
  assert.equal(estimateCost('claude-opus-5-5', { input: 0, output: 0, cacheRead: 0, cacheWrite: M }), 5);
  // a bogus 1h figure larger than the total is capped
  assert.equal(estimateCost('claude-opus-5-5', { input: 0, output: 0, cacheRead: 0, cacheWrite: M, cacheWrite1h: 5 * M }), 8);
});

test('claude adapter keeps the TTL split from usage.cache_creation', async () => {
  const { projects } = await scanAll();
  const s = projects.find((p) => p.path === proj)!.sessions.find((x) => x.id === sid(1))!;
  assert.equal(s.tokens!.cacheWrite, 3 * M);
  assert.equal(s.tokens!.cacheWrite1h, M);
  // 1M × $8 (1h) + 2M × $5 (5m)
  assert.equal(sessionCost(s).estimated, 18);
});

test('model names from Copilot, gateways, Bedrock and UIs get the API price', () => {
  const u = { input: M, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const m of ['claude-sonnet-4-5', 'claude-sonnet-4.5', 'Claude Sonnet 4.5', 'anthropic/claude-sonnet-4.5', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'global.anthropic.claude-sonnet-4-5'])
    assert.equal(estimateCost(m, u), 3, m);
  assert.equal(estimateCost('claude-opus-4.6', u), 5); // not claude-opus-4 ($15)
  assert.equal(estimateCost('claude-opus-5.5', u), 4);
  assert.equal(estimateCost('gpt-5', u), undefined);
  assert.equal(estimateCost('claude-opus-5-6', u), 4);
  assert.equal(estimateCost('claude-opus-5-6[1m]', u), 4);
  assert.equal(estimateCost('claude-opus-4-1-20250805', u), 15);
  assert.equal(estimateCost('claude-sonnet-4-20250514', u), 3);
  // a version newer than this table has no known price: never the older model's
  for (const m of ['claude-opus-5-9', 'claude-sonnet-5.7', 'claude-haiku-4-8', 'claude-opus-4-10']) assert.equal(estimateCost(m, u), undefined, m);
});

test('a stale or zero cost-state snapshot falls back to the token estimate', async () => {
  const { projects } = await scanAll();
  const p = projects.find((x) => x.path === proj)!;
  const cost = (n: number) => {
    const s = p.sessions.find((x) => x.id === sid(n))!;
    return { recorded: s.costUSD, best: bestCost(sessionCost(s)) };
  };
  assert.deepEqual(cost(2), { recorded: 20, best: 20 });
  assert.deepEqual(cost(3), { recorded: undefined, best: 40 }); // 2M output × $20
  assert.deepEqual(cost(4), { recorded: undefined, best: 20 });
  assert.deepEqual(cost(5), { recorded: undefined, best: 40 });
  assert.equal(bestCost({ recorded: 0, estimated: 7 }), 7);
});

test('stats: unpriced models are counted apart, not shown as a real $0', async () => {
  const { projects } = await scanAll();
  const fake = { ...projects[0], id: 'x', path: '/x', sessions: [{ tool: 'copilot-cli' as const, id: 'c', start: Date.now(), end: Date.now(), models: ['gpt-5'], tokens: { input: 500, output: 500, cacheRead: 0, cacheWrite: 0 } }] };
  const st = computeStats([fake]);
  assert.equal(st.byProject[0].cost, 0);
  assert.equal(st.byProject[0].unpricedTokens, 1000);
  assert.equal(st.byTool['copilot-cli'].unpricedTokens, 1000);
});
