// Memory report: loads, opens and writes from transcripts, outcomes with/without memory in context,
// "did you have to say it again?", and the files every project loads.
// HOME must be set before importing the scanner (util.ts reads os.homedir() at load).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-memory-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');

const w = (rel: string, body: string) => {
  const f = path.join(home, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
  return f;
};
const T0 = Date.now() - 3600_000;
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const proj = path.join(home, 'Work', 'app');
fs.mkdirSync(proj, { recursive: true });
const enc = `.claude/projects/${proj.replace(/[^a-zA-Z0-9]/g, '-')}`;
const note = w(`${enc}/memory/deploy.md`, '---\nname: deploy\ndescription: Batch deploys together\nmetadata:\n  type: feedback\n---\nBatch them.\n');
w(`${enc}/memory/lost.md`, '---\nname: lost\ndescription: Nobody links here\n---\nx\n');
const index = w(`${enc}/memory/MEMORY.md`, '- [Deploy](deploy.md) — batch\n- [Gone](gone.md) — deleted\n');
w('.claude/CLAUDE.md', 'Use token=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 always\n');
w('secret.txt', 'outside');
fs.symlinkSync(path.join(home, 'secret.txt'), path.join(home, '.claude', 'rules.md'));
fs.mkdirSync(path.join(home, '.claude', 'rules'));
fs.symlinkSync(path.join(home, 'secret.txt'), path.join(home, '.claude', 'rules', 'link.md'));
w('.claude.json', JSON.stringify({ mcpServers: { docs: { command: 'x', env: { KEY: 'hidden-value' } } } }));
const user = (s: number, content: unknown) => ({ type: 'user', cwd: proj, timestamp: at(s), message: { role: 'user', content } });
const call = (s: number, id: string, name: string, input: object) => ({ type: 'assistant', cwd: proj, timestamp: at(s), message: { id: 'm' + id, model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 1, output_tokens: 10 } } });
w(`${enc}/s1.jsonl`, [
  user(0, 'build the page'),
  call(1, 'a', 'Bash', { command: 'false' }),
  user(2, [{ type: 'tool_result', tool_use_id: 'a', is_error: true, content: 'Exit code 1' }]),
  user(3, 'no, use the other layout'),
  { type: 'attachment', cwd: proj, timestamp: at(10), attachment: { type: 'instructions', files: [{ path: index, type: 'AutoMem', content: '- [Deploy](deploy.md)' }] } },
  user(11, 'now ship it'),
  call(12, 'b', 'Read', { file_path: note }),
  call(13, 'c', 'Edit', { file_path: note }),
  call(14, 'd', 'mcp__docs__find', {}),
  user(15, [{ type: 'text', text: '[Request interrupted by user]' }]),
].map((r) => JSON.stringify(r)).join('\n') + '\n');

const { scanAll } = await import('../src/scan.ts');
const { memoryTouch, isCorrection } = await import('../src/util.ts');
const { chance, effectVerdict, memoryReport, memoryText, saidAgain } = await import('../src/memory.ts');

test('requests are split by whether the memory index was in context', async () => {
  const s = (await scanAll()).projects.find((p) => p.path === proj)!.sessions[0]!;
  assert.deepEqual(s.outcome!.without, { requests: 2, corrections: 1, interrupts: 0, denied: 0, calls: 1, errors: 1, output: 10 });
  assert.deepEqual(s.outcome!.with, { requests: 1, corrections: 0, interrupts: 1, denied: 0, calls: 3, errors: 0, output: 30 });
});

test('report: use per note, notes missing from the index, dead links, global files', async () => {
  const r = memoryReport(await scanAll());
  const deploy = r.notes.find((n) => n.name === 'deploy.md')!;
  assert.deepEqual([deploy.indexed, deploy.opened, deploy.edited], [true, 1, 1]);
  assert.equal(r.notes.find((n) => n.name === 'lost.md')!.indexed, false);
  assert.match(r.problems.map((p) => p.text).join(), /gone\.md/);
  assert.equal(r.effect.thin, true, 'three requests prove nothing');
  assert.deepEqual(r.global.mcp, [{ tool: 'claude', name: 'docs', calls: 1, sessions: 1 }]);
  const all = JSON.stringify(r) + memoryText(r);
  assert.ok(!all.includes('sk-ant-api03-abc'), 'secrets are redacted');
  assert.ok(!all.includes('hidden-value'), 'MCP settings are not shown');
  const link = r.global.files.find((f) => f.name === 'rules/link.md')!;
  assert.ok(link.link && link.content === undefined, 'a link is listed, not read');
});

test('nothing about memory use or outcomes is written to the index', async () => {
  await scanAll();
  const saved = fs.readFileSync(path.join(home, '.airecall', 'sessions.json'), 'utf8');
  assert.ok(!/memoryUse|"outcome"/.test(saved));
});

test('memoryTouch: file tools and commands that print a note, not mentions', () => {
  assert.deepEqual(memoryTouch('Read', { file_path: '/h/p/memory/a.md' }), [{ file: '/h/p/memory/a.md', write: false }]);
  assert.deepEqual(memoryTouch('Write', { file_path: '/h/p/memory/a.md' }), [{ file: '/h/p/memory/a.md', write: true }]);
  assert.deepEqual(memoryTouch('Read', { file_path: '/h/p/src/memory.ts' }), []);
  assert.deepEqual(memoryTouch('Bash', { command: 'cat ~/x/memory/a.md | head' }), [{ file: path.join(home, 'x/memory/a.md'), write: false }]);
  assert.deepEqual(memoryTouch('Bash', { command: 'ls /h/p/memory/a.md' }), []);
});

test('isCorrection reads only how a prompt opens', () => {
  for (const s of ['no, the other one', "that's wrong", 'I told you to batch', 'still broken', "don't deploy"]) assert.ok(isCorrection(s), s);
  for (const s of ['no problem, go on', 'notes page please', 'add a stop button', 'undoable actions']) assert.ok(!isCorrection(s), s);
});

test('saidAgain: before and after, and no verdict without evidence', () => {
  const saved = Date.parse('2026-06-01');
  const day = 864e5;
  const n = { name: 'batch-deploys.md', description: 'Batch deploys, ship staging once', saved };
  const filler = (from: number) => Array.from({ length: 30 }, (_, i) => ({ ts: saved + (from + i / 100) * day, text: `change button colour ${i}` }));
  const hit = (d: number) => ({ ts: saved + d * day, text: 'batch the deploys and ship staging' });
  assert.equal(saidAgain(n, [...filler(-9), hit(-3), ...filler(2)] as any)!.verdict, 'holding');
  assert.equal(saidAgain(n, [...filler(-9), ...filler(2)] as any)!.verdict, 'silent');
  const again = saidAgain(n, [...filler(-9), ...filler(2), hit(5)] as any)!;
  assert.deepEqual([again.verdict, again.after, again.examples.length], ['repeated', 1, 1]);
  assert.equal(saidAgain(n, [hit(5)] as any)!.verdict, 'early');
});

test('verdict: raw counts decide, and a small gap is called no clear difference', () => {
  assert.ok(Math.abs(chance(3, 4, 1, 4) - 0.4857) < 0.001, "Fisher's tea-tasting table");
  assert.equal(chance(0, 50, 0, 50), 1);
  const side = (requests: number, corrections: number) => ({ sessions: 5, requests, corrections, interrupts: 0, denied: 0, calls: 100, errors: 2, output: 1000 });
  assert.equal(effectVerdict({ with: side(287, 9), without: side(69, 0), thin: false }).title, 'No clear difference');
  assert.equal(effectVerdict({ with: side(10, 9), without: side(69, 0), thin: true }).title, 'Too little data');
  const v = effectVerdict({ with: side(300, 6), without: side(300, 60), thin: false });
  assert.equal(v.title, 'There is a difference');
  assert.match(v.text, /corrected it \(lower with memory\)/);
});
