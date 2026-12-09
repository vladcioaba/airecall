// Antigravity CLI (agy): conversations from conversation_summaries.db, prompts from history.jsonl.
// HOME must be set before importing the scanner (util.ts reads os.homedir() at load).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-agy-')));
process.env.HOME = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');
const root = path.join(home, '.gemini', 'antigravity-cli');
const app = path.join(home, 'Work', 'App');
fs.mkdirSync(path.join(root, 'conversations'), { recursive: true });
fs.mkdirSync(app, { recursive: true });

const A = 'bd61780d-97cb-4958-a680-9d18088c723f';
const SUB = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const db = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
db.exec(`CREATE TABLE conversation_summaries (conversation_id text, title text NOT NULL DEFAULT "", preview text NOT NULL DEFAULT "",
  step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
  parent_conversation_id text NOT NULL DEFAULT "", nesting_depth integer NOT NULL DEFAULT 0, last_user_input_time datetime NOT NULL,
  PRIMARY KEY (conversation_id))`);
const ins = db.prepare('INSERT INTO conversation_summaries (conversation_id, title, step_count, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, last_user_input_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
ins.run(A, 'Code review', 64, '2026-12-09 13:42:57.662137+00:00', JSON.stringify([`file://${app}`]), '', 0, '2026-12-09 13:38:01.117004+00:00');
ins.run(SUB, 'a subagent', 3, '2026-12-09 13:40:00+00:00', JSON.stringify([`file://${app}`]), A, 1, '2026-12-09 13:40:00+00:00');
db.close();
fs.writeFileSync(path.join(root, 'conversations', `${A}.db`), '');
const T = Date.parse('2026-12-09T13:38:01.103Z');
fs.writeFileSync(
  path.join(root, 'history.jsonl'),
  [
    { display: 'review the code', timestamp: T, workspace: app },
    { display: 'review the code', timestamp: T, workspace: app, conversationId: A }, // logged again once the conversation exists
    { display: 'and fix it', timestamp: T + 60_000, workspace: app, conversationId: A },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n',
);

const { scanAntigravity } = await import('../src/adapters/antigravity.ts');
const { resumeArgv } = await import('../src/resume.ts');

test('agy: conversations per folder, subagents skipped, prompts deduped and tied to their conversation', async () => {
  const out = await scanAntigravity();
  assert.equal(out.length, 1);
  const c = out[0]!;
  assert.equal(c.path, app);
  assert.deepEqual(c.sessions!.map((s) => s.id), [A]);
  const s = c.sessions![0]!;
  assert.equal(s.title, 'Code review');
  assert.equal(s.end, Date.parse('2026-12-09T13:42:57.662Z'));
  assert.equal(s.start, T);
  assert.equal(s.userMessages, 2);
  assert.equal(s.firstPrompt, 'review the code');
  assert.equal(s.lastPrompt, 'and fix it');
  assert.ok(s.file?.endsWith(`${A}.db`));
  assert.equal(c.promptCount, 2);
  assert.ok(c.prompts!.every((p) => p.sid === A));
  assert.deepEqual(resumeArgv('antigravity', A), ['agy', '--conversation', A]);
});

test('agy: no data folder, nothing found', async () => {
  fs.rmSync(root, { recursive: true });
  assert.deepEqual(await scanAntigravity(), []);
});
