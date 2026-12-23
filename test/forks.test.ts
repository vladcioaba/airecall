// Forked sessions hold a copy of their parent's records: counted once, under the right id. And titles made
// from a prompt never reach the index.
// HOME must be set before importing the scanner (util.ts reads os.homedir() at load).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-forks-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');
process.env.XDG_DATA_HOME = path.join(home, '.local', 'share');
process.env.APPDATA = path.join(home, 'AppData');
delete process.env.CODEX_HOME;

const proj = path.join(home, 'Work', 'app');
fs.mkdirSync(proj, { recursive: true });
const w = (file: string, rows: object[]) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
};
const { DatabaseSync } = await import('node:sqlite');
const { scanAll } = await import('../src/scan.ts');
const sessions = async () => (await scanAll()).projects.flatMap((p) => p.sessions);

test('Claude fork: copied messages, tool failures and cost count once', async () => {
  const dir = path.join(home, '.claude', 'projects', proj.replace(/[^a-zA-Z0-9]/g, '-'));
  const base = { cwd: proj, timestamp: '2026-12-01T10:00:00Z' };
  const reply = (id: string, output: number) => ({ ...base, type: 'assistant', uuid: 'u' + id, message: { id, model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 't' + id, name: 'Bash', input: {} }], usage: { input_tokens: 0, output_tokens: output } } });
  const failed = (id: string) => ({ ...base, type: 'user', uuid: 'r' + id, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't' + id, is_error: true, content: 'Exit code 1' }] } });
  const shared = [{ ...base, type: 'user', uuid: 'p1', message: { role: 'user', content: 'start' } }, reply('m1', 1000), failed('m1')];
  // the parent sorts after its fork by name: age decides, not the name
  w(path.join(dir, 'zz-parent.jsonl'), [...shared, { type: 'cost-state', totalCostUSD: 50 }]);
  await new Promise((r) => setTimeout(r, 30));
  w(path.join(dir, 'aa-fork.jsonl'), [...shared, reply('m2', 10), { type: 'cost-state', totalCostUSD: 51 }]);
  const all = await sessions();
  const parent = all.find((s) => s.id === 'zz-parent')!;
  const fork = all.find((s) => s.id === 'aa-fork')!;
  assert.deepEqual([parent.tokens!.output, fork.tokens!.output], [1000, 10]);
  assert.deepEqual([parent.costUSD, fork.costUSD], [50, undefined], "the fork's snapshot holds its parent's cost");
  assert.deepEqual([parent.toolCalls, fork.toolCalls], [1, 1]);
  assert.equal(fork.toolStats?.Bash?.errors ?? 0, 0);
  assert.equal(fork.firstPrompt, 'start', 'the conversation itself is still shown');
});

test('Codex fork keeps its own id when it holds the parent header', async () => {
  const at = '2026-12-01T10:00:00Z';
  w(path.join(home, '.codex', 'sessions', '2026', '12', '01', 'rollout-1.jsonl'), [
    { timestamp: at, type: 'session_meta', payload: { id: 'child-1111', cwd: proj } },
    { timestamp: at, type: 'session_meta', payload: { id: 'parent-2222', cwd: proj } },
    { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'hello' }] } },
  ]);
  assert.deepEqual((await sessions()).filter((s) => s.tool === 'codex').map((s) => s.id), ['child-1111']);
});

test('Goose and OpenCode: a title made from the prompt is shown but not stored', async () => {
  const at = Date.now();
  const goose = process.platform === 'win32' ? path.join(home, 'AppData', 'Block', 'goose', 'data', 'sessions') : path.join(home, '.local', 'share', 'goose', 'sessions');
  fs.mkdirSync(goose, { recursive: true });
  const g = new DatabaseSync(path.join(goose, 'sessions.db'));
  g.exec('CREATE TABLE sessions(id TEXT, name TEXT, working_dir TEXT, created_at TEXT, updated_at TEXT); CREATE TABLE messages(id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content_json TEXT, created_timestamp INT)');
  const when = new Date(at).toISOString().slice(0, 19).replace('T', ' ');
  g.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run('goose-1', '', proj, when, when);
  g.prepare('INSERT INTO messages VALUES (1, ?, ?, ?, ?)').run('goose-1', 'user', JSON.stringify([{ type: 'text', text: 'private goose words' }]), at / 1000);
  g.close();
  const oc = path.join(home, '.local', 'share', 'opencode');
  fs.mkdirSync(oc, { recursive: true });
  const o = new DatabaseSync(path.join(oc, 'opencode.db'));
  o.exec('CREATE TABLE session(id TEXT, directory TEXT, title TEXT, time_created INT, time_updated INT); CREATE TABLE session_message(session_id TEXT, type TEXT, seq INT, data TEXT, time_created INT)');
  o.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?)').run('ses_1', proj, '', at, at);
  o.prepare('INSERT INTO session_message VALUES (?, ?, 1, ?, ?)').run('ses_1', 'user', JSON.stringify({ text: 'private opencode words' }), at);
  o.close();
  const all = await sessions();
  assert.equal(all.find((s) => s.tool === 'goose')!.title, 'private goose words');
  assert.equal(all.find((s) => s.tool === 'opencode')!.title, 'private opencode words');
  const index = fs.readFileSync(path.join(home, '.airecall', 'sessions.json'), 'utf8');
  assert.match(index, /goose-1/);
  assert.match(index, /ses_1/);
  assert.ok(!/private (goose|opencode) words/.test(index));
});
