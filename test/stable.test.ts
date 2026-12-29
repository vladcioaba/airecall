// Fresh scans after a change, the picker across a sleep, ambiguous session ids, days around a clock change.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-stable-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');
process.env.TZ = 'Europe/Berlin';

const { scanQueue } = await import('../src/scan.ts');
const { tabWatch } = await import('../src/server.ts');
const { findSession } = await import('../src/trace.ts');
const { computeStats } = await import('../src/stats.ts');
const { createMcpHandler } = await import('../src/mcp.ts');

/** Scans that end when told to. Each reads `disk.value` at its start, like a real one that has passed a file. */
function fakeScans() {
  const disk = { value: 'old' };
  const running: { end: () => void; fail: () => void }[] = [];
  let most = 0, open = 0;
  const run = () =>
    new Promise<any>((resolve, reject) => {
      const seen = disk.value;
      most = Math.max(most, ++open);
      const close = () => void open--;
      running.push({
        end: () => (close(), resolve({ seen, projects: [], errors: [], scannedAt: Date.now() })),
        fail: () => (close(), reject(new Error('scan failed'))),
      });
    });
  return { disk, running, run, most: () => most };
}
const settle = () => new Promise((r) => setImmediate(r));

test('a fresh scan never reuses one that started before the change', async () => {
  const f = fakeScans();
  const scan = scanQueue(f.run);
  const first = scan();
  f.disk.value = 'new';
  const fresh = [scan(true), scan(true)];
  const joined = scan();
  assert.equal(f.running.length, 1, 'waits for the running scan');
  f.running[0].end();
  await settle();
  assert.equal(f.running.length, 2, 'fresh calls share one new scan');
  f.running[1].end();
  assert.equal(((await first) as any).seen, 'old');
  assert.equal(((await joined) as any).seen, 'old');
  for (const p of fresh) assert.equal(((await p) as any).seen, 'new');
  assert.equal(f.most(), 1, 'never two scans at once');
});

test('a failed scan does not block the fresh one behind it', async () => {
  const f = fakeScans();
  const scan = scanQueue(f.run);
  const first = scan();
  const fresh = scan(true);
  f.running[0].fail();
  await assert.rejects(first, /scan failed/);
  await settle();
  f.running[1].end();
  assert.ok(await fresh);
});

test('MCP refresh starts a new scan while another runs', async () => {
  const f = fakeScans();
  const handle = createMcpHandler({ scan: f.run });
  const call = (args: object) => handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_projects', arguments: args } });
  const a = call({});
  const b = call({ refresh: true });
  await settle();
  f.running[0].end();
  await a;
  await settle();
  assert.equal(f.running.length, 2);
  f.running[1].end();
  assert.ok((await b)!.result);
});

test('the picker survives a sleep, and still ends when its tab is closed', () => {
  const tab = tabWatch(150_000, 5_000);
  let t = 1_000_000;
  assert.equal(tab.gone(t), false, 'no tab yet');
  tab.ping(t);
  for (let i = 0; i < 4; i++) assert.equal(tab.gone((t += 5_000)), false);
  t += 8 * 3600_000; // asleep
  assert.equal(tab.gone(t), false);
  let checks = 0;
  while (!tab.gone((t += 5_000))) assert.ok(++checks < 40, 'a closed tab must be noticed');
  assert.ok(checks > 20, 'only after the full grace period');
});

test('the start of an id must fit one session', () => {
  const s = (id: string) => ({ id, tool: 'claude' }) as any;
  const all = [s('abcdef-1'), s('abcdef-12'), s('fedcba-1')];
  assert.deepEqual(findSession(all, 'abcdef'), { session: undefined, matches: 2 });
  assert.equal(findSession(all, 'abcdef-1').session?.id, 'abcdef-1', 'a whole id wins');
  assert.equal(findSession(all, 'fedcba').session?.id, 'fedcba-1');
  assert.equal(findSession(all, 'zzzzzz').matches, 0);
});

test('the daily chart has every day once when clocks change', () => {
  for (const [now, days] of [
    [new Date(2026, 9, 25, 23, 30), ['2026-10-23', '2026-10-24', '2026-10-25']], // 25 h day
    [new Date(2026, 2, 30, 0, 30), ['2026-03-28', '2026-03-29', '2026-03-30']], // after a 23 h day
  ] as const) {
    const r = computeStats([], { days: 3, now: now.getTime() });
    assert.deepEqual(r.daily.map((d) => d.day), days);
    assert.equal(r.window.sinceDay, days[0]);
  }
});
