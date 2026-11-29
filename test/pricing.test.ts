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

const { estimateCost } = await import('../src/pricing.ts');
const { scanAll } = await import('../src/scan.ts');
const { sessionCost } = await import('../src/stats.ts');

test('estimateCost: 1-hour writes at 2 × input, 5-minute at 1.25 ×', () => {
  // claude-opus-5-5 input is $4/M
  assert.equal(estimateCost('claude-opus-5-5', { input: 0, output: 0, cacheRead: 0, cacheWrite: M, cacheWrite1h: M }), 8);
  assert.equal(estimateCost('claude-opus-5-5', { input: 0, output: 0, cacheRead: 0, cacheWrite: M }), 5);
  // a bogus 1h figure larger than the total is capped
  assert.equal(estimateCost('claude-opus-5-5', { input: 0, output: 0, cacheRead: 0, cacheWrite: M, cacheWrite1h: 5 * M }), 8);
});

test('claude adapter keeps the TTL split from usage.cache_creation', async () => {
  const { projects } = await scanAll();
  const s = projects.find((p) => p.path === proj)!.sessions[0];
  assert.equal(s.tokens!.cacheWrite, 3 * M);
  assert.equal(s.tokens!.cacheWrite1h, M);
  // 1M × $8 (1h) + 2M × $5 (5m)
  assert.equal(sessionCost(s).estimated, 18);
});
