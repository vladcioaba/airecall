// Recycle bin: an Antigravity CLI conversation is only hidden when deleted (agy keeps it in indexes only
// it can edit); Restore lists it again; Delete for good runs `agy conversations clean --yes <id>`, and a
// conversation agy keeps (open there) leaves the record in the bin. A fake agy stands in for the real one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-bin-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');
const root = path.join(home, '.gemini', 'antigravity-cli');
const app = path.join(home, 'Work', 'App');
fs.mkdirSync(app, { recursive: true });
for (const d of ['conversations', 'brain', 'annotations', 'presence', 'cache']) fs.mkdirSync(path.join(root, d), { recursive: true });

const A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const db = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
db.exec('CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, title text, last_modified_time datetime, workspace_uris text, parent_conversation_id text DEFAULT "", nesting_depth integer DEFAULT 0, last_user_input_time datetime)');
const old = '2026-11-01 10:00:00+00:00';
for (const [id, title] of [[A, 'First chat'], [B, 'Open chat']]) {
  db.prepare('INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris, last_user_input_time) VALUES (?, ?, ?, ?, ?)').run(id, title, old, JSON.stringify([`file://${app}`]), old);
  fs.writeFileSync(path.join(root, 'conversations', `${id}.db`), 'x');
  fs.mkdirSync(path.join(root, 'brain', id));
  fs.writeFileSync(path.join(root, 'annotations', `${id}.pbtxt`), `title:"${title}"`);
  fs.utimesSync(path.join(root, 'conversations', `${id}.db`), new Date(old), new Date(old));
}
db.close();
fs.writeFileSync(path.join(root, 'presence', `${B}.lock`), ''); // B is open in agy
const history = [{ display: 'hello', timestamp: Date.parse(old), workspace: app, conversationId: A }, { display: 'elsewhere', timestamp: Date.parse(old), workspace: '/tmp/other' }];
fs.writeFileSync(path.join(root, 'history.jsonl'), history.map((x) => JSON.stringify(x)).join('\n') + '\n');
fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ trustedWorkspaces: [app, '/tmp/other'] }, null, 2) + '\n');
fs.writeFileSync(path.join(root, 'cache', 'last_conversations.json'), JSON.stringify({ [app]: A }));

// fake agy: deletes a conversation's files unless it is open (presence lock), like `agy conversations clean`
const bin = path.join(home, 'bin');
fs.mkdirSync(bin);
// fake agy: deletes a conversation's files and row unless it is open (presence lock), like
// `agy conversations clean`; logs how many ids each call got
fs.writeFileSync(
  path.join(bin, 'agy'),
  `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const a = process.argv.slice(2);
if (a.slice(0, 3).join(' ') !== 'conversations clean --yes') process.exit(2);
const R = path.join(process.env.HOME, '.gemini', 'antigravity-cli');
fs.appendFileSync(path.join(process.env.HOME, 'agy-calls.log'), (a.length - 3) + '\\n');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(path.join(R, 'conversation_summaries.db'));
for (const id of a.slice(3)) {
  if (fs.existsSync(path.join(R, 'presence', id + '.lock'))) { console.log('Skipped 1 active conversation(s)'); continue; }
  for (const f of ['conversations/' + id + '.db', 'brain/' + id, 'annotations/' + id + '.pbtxt']) fs.rmSync(path.join(R, f), { recursive: true, force: true });
  db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(id);
}
`,
  { mode: 0o755 },
);
process.env.PATH = `${bin}:/usr/bin:/bin`;

const { scanAll } = await import('../src/scan.ts');
const cl = await import('../src/clean.ts');
const project = async () => (await scanAll()).projects.find((p) => p.path === app)!;
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');

test('agy: delete hides, Restore lists it again, nothing of agy touched until Delete for good', async () => {
  let p = await project();
  assert.deepEqual(p.sessions.map((s) => s.id).sort(), [A, B]);
  const plan = cl.planClean([p], p);
  const byKey = new Map(plan.items.map((x) => [x.key, x]));
  assert.ok(byKey.get(`s:antigravity:${A}`)?.on);
  assert.match(byKey.get(`s:antigravity:${B}`)?.blocked ?? '', /close it first/, 'open in agy');
  assert.ok(byKey.has('h:agy-history') && byKey.has('h:agy-trust'));
  assert.ok(!plan.notCleaned.some((x) => /own database/.test(x)), 'agy is no longer "delete it in the tool"');

  const r = cl.runClean([p], p, [`s:antigravity:${A}`, 'h:agy-history', 'h:agy-trust']);
  assert.equal(r.pending, 1);
  assert.ok(fs.existsSync(path.join(root, 'conversations', `${A}.db`)), 'agy files untouched while in the bin');
  assert.doesNotMatch(read('history.jsonl'), /hello/);
  assert.match(read('history.jsonl'), /elsewhere/, 'other folders keep their prompts');
  assert.deepEqual(JSON.parse(read('settings.json')).trustedWorkspaces, ['/tmp/other']);
  assert.deepEqual(JSON.parse(read('cache/last_conversations.json')), {});

  p = await project();
  assert.deepEqual(p.sessions.map((s) => s.id), [B], 'hidden while in the bin');

  cl.undoClean(r.id);
  p = await project();
  assert.deepEqual(p.sessions.map((s) => s.id).sort(), [A, B], 'restored');
  assert.match(read('history.jsonl'), /hello/);
  assert.deepEqual(JSON.parse(read('settings.json')).trustedWorkspaces.sort(), [app, '/tmp/other'].sort());
  await cl.purgeClean(r.id); // a restored record: only its empty backup goes, agy is not called
  assert.ok(fs.existsSync(path.join(root, 'conversations', `${A}.db`)));
});

test('agy: Delete for good runs agy; a conversation agy keeps leaves the record in the bin', async () => {
  const p = await project();
  const r = cl.runClean([p], p, [`s:antigravity:${A}`]);
  fs.writeFileSync(path.join(root, 'presence', `${A}.lock`), ''); // opened in agy meanwhile
  await assert.rejects(() => cl.purgeClean(r.id), /kept 1 conversation \(Skipped 1 active conversation/);
  assert.ok(cl.listCleans(50).some((c) => c.id === r.id && c.pending === 1), 'still in the bin');
  fs.rmSync(path.join(root, 'presence', `${A}.lock`));
  await cl.purgeClean(r.id);
  for (const f of [`conversations/${A}.db`, `brain/${A}`, `annotations/${A}.pbtxt`]) assert.ok(!fs.existsSync(path.join(root, f)), `${f} deleted by agy`);
  assert.ok(!cl.listCleans(50).some((c) => c.id === r.id), 'gone from the bin');
  assert.ok(fs.existsSync(path.join(root, 'conversations', `${B}.db`)), 'the other conversation stays');
});

test('one writer at a time: a live lock refuses, a dead one is taken over, and a stale scan cannot bring a binned session back', async () => {
  const { syncStore } = await import('../src/store.ts');
  const lock = path.join(home, '.airecall', 'write.lock');
  // A again (the previous test had agy delete it)
  const d = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  d.prepare('INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris, last_user_input_time) VALUES (?, ?, ?, ?, ?)').run(A, 'First chat', old, JSON.stringify([`file://${app}`]), old);
  d.close();
  fs.writeFileSync(path.join(root, 'conversations', `${A}.db`), 'x');
  fs.utimesSync(path.join(root, 'conversations', `${A}.db`), new Date(old), new Date(old));
  const p = await project();
  // another AI Recall (a live process: our parent) is busy
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: Date.now(), what: 'moving ~/x' }));
  assert.throws(() => cl.runClean([p], p, ['h:agy-trust']), /Another AI Recall \(process \d+\) is moving ~\/x right now/);
  assert.deepEqual(JSON.parse(read('settings.json')).trustedWorkspaces.sort(), [app, '/tmp/other'].sort(), 'nothing changed');
  // a crashed one: its pid is gone
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now(), what: 'cleaning up' }));
  const r = cl.runClean([p], p, ['h:agy-trust']);
  assert.ok(!fs.existsSync(lock), 'released after');
  cl.undoClean(r.id);

  // window A bins a session; window B's older scan still has it and writes the index afterwards
  const r2 = cl.runClean([p], p, [`s:antigravity:${A}`]);
  const stale = p.sessions.filter((s) => s.id === A).map((session) => ({ path: app, session }));
  syncStore(stale, cl.binnedSessions);
  assert.ok(!syncStore([], cl.binnedSessions).some((a) => a.session.id === A), 'not re-added as archived');
  assert.throws(() => cl.runClean([p], p, [`s:antigravity:${A}`]), /already in the recycle bin/, "a stale page can't bin it twice");
  cl.undoClean(r2.id);
  assert.ok((await project()).sessions.some((s) => s.id === A), 'restored');
});

test('agy: a conversation known only by its row still goes to agy; many go in batches of 50', async () => {
  const log = path.join(home, 'agy-calls.log');
  const d = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  const ids = Array.from({ length: 60 }, (_, i) => `cccccccc-0000-4000-8000-${String(i).padStart(12, '0')}`);
  for (const id of ids)
    d.prepare('INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris, last_user_input_time) VALUES (?, ?, ?, ?, ?)').run(id, 'bulk', old, JSON.stringify([`file://${app}`]), old);
  d.close();
  fs.rmSync(log, { force: true });
  const p = await project();
  const r = cl.runClean([p], p, ids.map((id) => `s:antigravity:${id}`)); // no files at all: rows only
  assert.equal(r.pending, 60);
  await cl.purgeClean(r.id);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['50', '10'], 'two calls: 50 + 10 ids');
  const left = new DatabaseSync(path.join(root, 'conversation_summaries.db'), { readOnly: true });
  assert.equal((left.prepare("SELECT count(*) AS n FROM conversation_summaries WHERE title = 'bulk'").get() as { n: number }).n, 0, 'rows deleted by agy');
  left.close();
});

test('write lock: a lock with our own pid that nobody here holds, or an empty one left by a crash, is taken over', async () => {
  const { withWriteLock } = await import('../src/store.ts');
  const lock = path.join(home, '.airecall', 'write.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: 1, what: 'x' }));
  assert.equal(withWriteLock('t', () => 1), 1);
  fs.writeFileSync(lock, '');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, past, past);
  assert.equal(withWriteLock('t', () => 2), 2);
  assert.ok(!fs.existsSync(lock));
  assert.deepEqual(fs.readdirSync(path.dirname(lock)).filter((f) => f.includes('.stale') || f.includes('.break')), [], 'nothing left aside');
});

test('write lock: async lock reports its actual operation when busy', async () => {
  const { withWriteLock, withWriteLockAsync } = await import('../src/store.ts');
  await withWriteLockAsync('deleting from the recycle bin for good', async () => {
    assert.throws(() => withWriteLock('other', () => 1), /deleting from the recycle bin for good/);
    await assert.rejects(() => withWriteLockAsync('other', async () => 1), /deleting from the recycle bin for good/);
  });
});

test('bin cache: a restore in the same millisecond as the delete is still seen', async () => {
  const p = await project();
  const r = cl.runClean([p], p, [`s:antigravity:${A}`]);
  assert.ok(cl.binnedSessions().has(`antigravity:${A}`));
  const file = path.join(home, '.airecall', 'cleaned', r.id, 'manifest.json');
  const { mtime } = fs.statSync(file);
  cl.undoClean(r.id);
  fs.utimesSync(file, mtime, mtime); // same mtime as before: only the swapped-in file tells them apart
  assert.ok(!cl.binnedSessions().has(`antigravity:${A}`), 'restored, not served from the cache');
  await cl.purgeClean(r.id);
});

test('index: only known, checked fields are stored (a new field with prompt text is not)', async () => {
  const { syncStore } = await import('../src/store.ts');
  const id = 'dddddddd-3333-4333-8333-dddddddddddd';
  syncStore([{ path: app, session: { tool: 'codex', id, file: '/x.jsonl', userMessages: 2, models: ['gpt-5', '__proto__'], tokens: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 }, notes: 'my secret prompt', lastPrompt: 'also secret' } as any }]);
  const raw = fs.readFileSync(path.join(home, '.airecall', 'sessions.json'), 'utf8');
  const e = JSON.parse(raw).sessions[`codex:${id}`];
  assert.equal(e.session.userMessages, 2);
  assert.deepEqual(e.session.models, ['gpt-5']);
  assert.equal(e.session.tokens.input, 5);
  assert.ok(!raw.includes('secret'), 'unknown and prompt fields dropped');
});

test('opencode: delete hides closed sessions (blocking recently active ones), Restore brings them back, Delete for good runs opencode session delete one by one', async () => {
  const ocDir = path.join(home, '.local', 'share', 'opencode');
  fs.mkdirSync(ocDir, { recursive: true });
  const ocDbPath = path.join(ocDir, 'opencode.db');
  const ocDb = new DatabaseSync(ocDbPath);
  ocDb.exec('CREATE TABLE session_v2 (id text PRIMARY KEY, directory text, title text, parent_id text, time_created integer, time_updated integer)');
  const ocOld1 = 'ses_01a79c031ffeoTF781ma9DAYi1';
  const ocOld2 = 'ses_01a79c031ffeoTF781ma9DAYi2';
  const ocLive = 'ses_01a79c031ffeoTF781ma9LIVE0';
  const oldMs = Date.parse(old);
  const nowMs = Date.now();
  const ins = ocDb.prepare('INSERT INTO session_v2 (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?)');
  ins.run(ocOld1, app, 'Old OpenCode 1', oldMs, oldMs);
  ins.run(ocOld2, app, 'Old OpenCode 2', oldMs, oldMs);
  ins.run(ocLive, app, 'Active OpenCode', nowMs, nowMs);
  ocDb.close();

  const ocLog = path.join(home, 'opencode-calls.log');
  fs.writeFileSync(
    path.join(bin, 'opencode'),
    `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const a = process.argv.slice(2);
if (a.length !== 3 || a[0] !== 'session' || a[1] !== 'delete') process.exit(2);
fs.appendFileSync(${JSON.stringify(ocLog)}, a[2] + '\\n');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(${JSON.stringify(ocDbPath)});
db.prepare('DELETE FROM session_v2 WHERE id = ?').run(a[2]);
db.close();
`,
    { mode: 0o755 },
  );

  let p = await project();
  const ocSessions = p.sessions.filter((s) => s.tool === 'opencode').map((s) => s.id).sort();
  assert.deepEqual(ocSessions, [ocOld1, ocOld2, ocLive]);

  const plan = cl.planClean([p], p);
  const byKey = new Map(plan.items.map((x) => [x.key, x]));
  assert.ok(byKey.get(`s:opencode:${ocOld1}`)?.on, 'old OpenCode session is cleanable even though opencode.db was just written');
  assert.match(byKey.get(`s:opencode:${ocOld1}`)?.sub ?? '', /OpenCode deletes it itself/);
  assert.ok(byKey.get(`s:opencode:${ocOld2}`)?.on);
  assert.match(byKey.get(`s:opencode:${ocLive}`)?.blocked ?? '', /close it first/, 'active OpenCode session is blocked');
  assert.ok(!plan.notCleaned.some((x) => /OpenCode:.*own database/.test(x)));

  const ar = await import('../src/archive.ts');
  const skippedArch = await ar.archiveSessions([p], p, [`s:opencode:${ocOld1}`], { remove: false });
  assert.equal(skippedArch.items.length, 0);
  assert.match(skippedArch.skipped[0] ?? '', /OpenCode's own database/);

  const r = cl.runClean([p], p, [`s:opencode:${ocOld1}`, `s:opencode:${ocOld2}`]);
  assert.equal(r.pending, 2);
  p = await project();
  assert.deepEqual(p.sessions.filter((s) => s.tool === 'opencode').map((s) => s.id), [ocLive], 'binned OpenCode sessions hidden');

  cl.undoClean(r.id);
  p = await project();
  assert.equal(p.sessions.filter((s) => s.tool === 'opencode').length, 3, 'restored from recycle bin');
  await cl.purgeClean(r.id); // restored: opencode CLI not called
  assert.ok(!fs.existsSync(ocLog));

  const r2 = cl.runClean([p], p, [`s:opencode:${ocOld1}`, `s:opencode:${ocOld2}`]);
  await cl.purgeClean(r2.id);
  assert.deepEqual(fs.readFileSync(ocLog, 'utf8').trim().split('\n'), [ocOld1, ocOld2], 'deleted one id per call via opencode session delete');
  const checkDb = new DatabaseSync(ocDbPath, { readOnly: true });
  assert.deepEqual((checkDb.prepare('SELECT id FROM session_v2 ORDER BY id').all() as { id: string }[]).map((x) => x.id), [ocLive], 'only active session remains in opencode.db');
  checkDb.close();
});

test('opencode: Delete for good refuses a conversation resumed after binning, and binnedSessions stops hiding it', async () => {
  const ocDir = path.join(home, '.local', 'share', 'opencode');
  const ocDbPath = path.join(ocDir, 'opencode.db');
  const ocLog = path.join(home, 'opencode-calls.log');
  fs.rmSync(ocLog, { force: true });

  const ocResumed = 'ses_01a79c031ffeoTF781ma9RESU1';
  const ocMsgResumed = 'ses_01a79c031ffeoTF781ma9RESU2';
  const ocHot = 'ses_01a79c031ffeoTF781ma9HOT00';
  const oldMs = Date.parse(old);
  const db = new DatabaseSync(ocDbPath);
  db.exec('CREATE TABLE IF NOT EXISTS session_message (session_id text, type text, seq integer, data text, time_created integer)');
  const ins = db.prepare('INSERT OR REPLACE INTO session_v2 (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?)');
  ins.run(ocResumed, app, 'Resumed via session row', oldMs, oldMs);
  ins.run(ocMsgResumed, app, 'Resumed via message row', oldMs, oldMs);
  ins.run(ocHot, app, 'Became active before purge', oldMs, oldMs);
  db.close();

  let p = await project();
  const r = cl.runClean([p], p, [`s:opencode:${ocResumed}`, `s:opencode:${ocMsgResumed}`]);
  assert.ok(cl.binnedSessions().has(`opencode:${ocResumed}`), 'binned session starts hidden');
  assert.ok(cl.binnedSessions().has(`opencode:${ocMsgResumed}`), 'second binned session starts hidden');

  // Backdate manifest.at by 10 minutes so the resumed timestamps (+1 min after binning) are older than LIVE_MS
  // and specifically exercise the `updatedAt > m.at` check rather than only LIVE_MS.
  const mfPath = path.join(home, '.airecall', 'cleaned', r.id, 'manifest.json');
  const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
  mf.at = Date.now() - 10 * 60_000;
  fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2));
  const resumedAt = mf.at + 60_000;

  const db2 = new DatabaseSync(ocDbPath);
  db2.prepare('UPDATE session_v2 SET time_updated = ? WHERE id = ?').run(resumedAt, ocResumed);
  db2.prepare('INSERT INTO session_message (session_id, type, seq, data, time_created) VALUES (?, ?, ?, ?, ?)').run(ocMsgResumed, 'user', 1, JSON.stringify({ text: 'back again' }), resumedAt);
  db2.close();

  const hidden = cl.binnedSessions();
  assert.ok(!hidden.has(`opencode:${ocResumed}`), 'resumed OpenCode session is no longer hidden');
  assert.ok(!hidden.has(`opencode:${ocMsgResumed}`), 'message-resumed OpenCode session is no longer hidden');
  p = await project();
  assert.ok(p.sessions.some((s) => s.tool === 'opencode' && s.id === ocResumed), 'resumed session reappears in scan');
  assert.ok(p.sessions.some((s) => s.tool === 'opencode' && s.id === ocMsgResumed), 'message-resumed session reappears in scan');

  await assert.rejects(() => cl.purgeClean(r.id), /used again after you put it in the recycle bin/);
  assert.ok(!fs.existsSync(ocLog), 'opencode delete was NOT called for resumed conversations');

  // Restore clears the stale recycle-bin entry without touching opencode.db
  cl.undoClean(r.id);
  await cl.purgeClean(r.id);
  assert.ok(!fs.existsSync(ocLog));

  // Also test the LIVE_MS guard independently (updated right now, even if manifest.at is ahead)
  p = await project();
  const rHot = cl.runClean([p], p, [`s:opencode:${ocHot}`]);
  const hotMfPath = path.join(home, '.airecall', 'cleaned', rHot.id, 'manifest.json');
  const hotMf = JSON.parse(fs.readFileSync(hotMfPath, 'utf8'));
  hotMf.at = Date.now() + 60_000;
  fs.writeFileSync(hotMfPath, JSON.stringify(hotMf, null, 2));
  const db3 = new DatabaseSync(ocDbPath);
  db3.prepare('UPDATE session_v2 SET time_updated = ? WHERE id = ?').run(Date.now(), ocHot);
  db3.close();
  await assert.rejects(() => cl.purgeClean(rHot.id), /open or was just used/);
  assert.ok(!fs.existsSync(ocLog), 'opencode delete was NOT called for active conversation');
  cl.undoClean(rHot.id);
  await cl.purgeClean(rHot.id);
});

test('opencode: locked opencode.db refuses Delete for good instead of falsely marking it deleted', async () => {
  const ocDir = path.join(home, '.local', 'share', 'opencode');
  const ocDbPath = path.join(ocDir, 'opencode.db');
  const ocLog = path.join(home, 'opencode-calls.log');
  fs.rmSync(ocLog, { force: true });

  const ocLocked = 'ses_01a79c031ffeoTF781ma9LOCK1';
  const oldMs = Date.parse(old);
  const db = new DatabaseSync(ocDbPath);
  db.prepare('INSERT OR REPLACE INTO session_v2 (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?)').run(ocLocked, app, 'Locked DB session', oldMs, oldMs);
  db.close();

  const p = await project();
  const r = cl.runClean([p], p, [`s:opencode:${ocLocked}`]);

  // Hold an EXCLUSIVE SQLite lock on opencode.db so read-only inspect throws SQLITE_BUSY
  const lockDb = new DatabaseSync(ocDbPath);
  lockDb.exec('BEGIN EXCLUSIVE');
  lockDb.prepare('UPDATE session_v2 SET title = title WHERE id = ?').run(ocLocked);
  try {
    await assert.rejects(() => cl.purgeClean(r.id), /Could not read OpenCode's database/);
    assert.ok(!fs.existsSync(ocLog), 'opencode CLI was not invoked while DB was locked');
    const kept = cl.listCleans().find((c) => c.id === r.id);
    assert.ok(kept && kept.pending === 1, 'bin entry stays intact with pending=1 instead of claiming deleted');
    const mf = JSON.parse(fs.readFileSync(path.join(home, '.airecall', 'cleaned', r.id, 'manifest.json'), 'utf8'));
    assert.equal(mf.ops.find((o: any) => o.kind === 'pending' && o.id === ocLocked)?.gone, undefined, 'pending op not falsely marked gone');
  } finally {
    lockDb.exec('ROLLBACK');
    lockDb.close();
  }

  // Once unlocked, Delete for good succeeds cleanly
  await cl.purgeClean(r.id);
  assert.deepEqual(fs.readFileSync(ocLog, 'utf8').trim().split('\n'), [ocLocked]);
  assert.equal(cl.listCleans().find((c) => c.id === r.id), undefined);
});

test('opencode: sessions in separate channel DBs (opencode-dev.db) are not offered for Delete', async () => {
  const ocDir = path.join(home, '.local', 'share', 'opencode');
  const devDbPath = path.join(ocDir, 'opencode-dev.db');
  const ocDev = 'ses_01a79c031ffeoTF781ma9DEV01';
  const oldMs = Date.parse(old);
  const devDb = new DatabaseSync(devDbPath);
  devDb.exec('CREATE TABLE session_v2 (id text PRIMARY KEY, directory text, title text, parent_id text, time_created integer, time_updated integer)');
  devDb.prepare('INSERT INTO session_v2 (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?)').run(ocDev, app, 'Dev channel session', oldMs, oldMs);
  devDb.close();
  try {
    const p = await project();
    const s = p.sessions.find((x) => x.tool === 'opencode' && x.id === ocDev);
    assert.ok(s, 'dev channel session is still discovered by scan');
    assert.equal(cl.canDeleteSession(s), false, 'separate channel DB session is not deletable via default opencode CLI');
    const plan = cl.planClean([p], p);
    assert.equal(plan.items.find((x) => x.key === `s:opencode:${ocDev}`), undefined, 'not offered in Clean up plan');
    assert.ok(plan.notCleaned.some((x) => x.includes('opencode-dev.db') && /separate channel database/.test(x)), 'explains separate channel database in notCleaned');
    assert.throws(() => cl.runClean([p], p, [`s:opencode:${ocDev}`]), /already gone/);

    // Legacy 0.1.31 bin entry containing a channel-DB session: Delete for good refuses honestly instead of silently dropping it
    const legacyId = '20261101-100000-abcdef';
    const legacyDir = path.join(home, '.airecall', 'cleaned', legacyId);
    fs.mkdirSync(path.join(legacyDir, 'files'), { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, 'manifest.json'),
      JSON.stringify({
        version: 1,
        id: legacyId,
        path: app,
        at: oldMs + 60_000,
        items: [{ key: `s:opencode:${ocDev}`, label: 'Dev channel session', group: 'session' }],
        bytes: 0,
        ops: [{ kind: 'pending', tool: 'opencode', id: ocDev }],
      }, null, 2),
    );
    await assert.rejects(() => cl.purgeClean(legacyId), /lives in opencode-dev\.db.*Restore this recycle-bin entry/);
    assert.ok(cl.listCleans().some((c) => c.id === legacyId), 'legacy bin entry stays until restored');
    cl.undoClean(legacyId);
    await cl.purgeClean(legacyId);
    assert.ok(!cl.listCleans().some((c) => c.id === legacyId), 'undone legacy entry clears cleanly');
  } finally {
    fs.rmSync(devDbPath, { force: true });
  }
});

test('opencode: cwd-scoped delete retries safely in project dir with OPENCODE_DISABLE_PROJECT_CONFIG, unless repo has OpenCode config', async () => {
  const ocDir = path.join(home, '.local', 'share', 'opencode');
  const ocDbPath = path.join(ocDir, 'opencode.db');
  const ocBin = path.join(bin, 'opencode');
  const origBin = fs.readFileSync(ocBin, 'utf8');
  const cwdLog = path.join(home, 'opencode-cwd.log');
  fs.rmSync(cwdLog, { force: true });

  const ocCwd1 = 'ses_01a79c031ffeoTF781ma9CWD01';
  const ocCwd2 = 'ses_01a79c031ffeoTF781ma9CWD02';
  const oldMs = Date.parse(old);
  const db = new DatabaseSync(ocDbPath);
  const ins = db.prepare('INSERT OR REPLACE INTO session_v2 (id, directory, title, time_created, time_updated) VALUES (?, ?, ?, ?, ?)');
  ins.run(ocCwd1, app, 'Needs cwd retry', oldMs, oldMs);
  ins.run(ocCwd2, app, 'Repo with config', oldMs, oldMs);
  db.close();

  // Stand-in opencode that ONLY deletes when cwd === session's directory
  fs.writeFileSync(
    ocBin,
    `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
if (a.length !== 3 || a[0] !== 'session' || a[1] !== 'delete') process.exit(2);
fs.appendFileSync(${JSON.stringify(cwdLog)}, JSON.stringify({ cwd: process.cwd(), pwd: process.env.PWD, noProj: process.env.OPENCODE_DISABLE_PROJECT_CONFIG, id: a[2] }) + '\\n');
if (process.cwd() !== ${JSON.stringify(app)}) {
  console.error('Session not found in current project');
  process.exit(1);
}
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(${JSON.stringify(ocDbPath)});
db.prepare('DELETE FROM session_v2 WHERE id = ?').run(a[2]);
db.close();
`,
    { mode: 0o755 },
  );

  try {
    // 1) Project without .opencode / opencode.json: tries HOME first, then retries in app with OPENCODE_DISABLE_PROJECT_CONFIG=true
    let p = await project();
    const r1 = cl.runClean([p], p, [`s:opencode:${ocCwd1}`]);
    await cl.purgeClean(r1.id);
    const calls = fs.readFileSync(cwdLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls.length, 2, 'tried HOME first then retried in project folder');
    assert.equal(calls[0].cwd, home);
    assert.equal(calls[0].pwd, home);
    assert.equal(calls[0].noProj, 'true');
    assert.equal(calls[1].cwd, app);
    assert.equal(calls[1].pwd, app);
    assert.equal(calls[1].noProj, 'true');

    // 2) Project WITH repo-local opencode.json: refuses to enter project dir and surfaces tool's real error
    fs.rmSync(cwdLog, { force: true });
    fs.writeFileSync(path.join(app, 'opencode.json'), '{}');
    try {
      p = await project();
      const r2 = cl.runClean([p], p, [`s:opencode:${ocCwd2}`]);
      await assert.rejects(() => cl.purgeClean(r2.id), /Session not found in current project/);
      const calls2 = fs.readFileSync(cwdLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(calls2.length, 1, 'never entered repo carrying opencode.json');
      assert.equal(calls2[0].cwd, home);
      cl.undoClean(r2.id);
      await cl.purgeClean(r2.id);
    } finally {
      fs.rmSync(path.join(app, 'opencode.json'), { force: true });
    }
  } finally {
    fs.writeFileSync(ocBin, origBin, { mode: 0o755 });
  }
});
