// The conversation archive: Archive (out of the tool, still listed), Keep a copy, Save from the recycle bin,
// Put back (resumable again), the readable copy, the folder checks; and Delete's "unlink only" for a Claude
// Code folder that is a link. HOME must be set before importing the scanner (util.ts reads os.homedir() at load).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-archive-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');
delete process.env.CODEX_HOME;

const w = (rel: string, body: string) => {
  const f = path.isAbsolute(rel) ? rel : path.join(home, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
  return f;
};
const enc = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-');
const jsonl = (rows: object[]) => rows.map((x) => JSON.stringify(x)).join('\n') + '\n';
const T0 = Date.parse('2026-11-20T10:00:00Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const old = (f: string) => fs.utimesSync(f, new Date(T0), new Date(T0));
const SECRET = 'sk_' + 'live_' + 'ABCDEFGHIJKLMNOPQRSTUV';

const app = path.join(home, 'Work', 'App');
fs.mkdirSync(app, { recursive: true });
const A = '11111111-aaaa-4aaa-8aaa-111111111111';
const sA = w(`.claude/projects/${enc(app)}/${A}.jsonl`, jsonl([
  { type: 'user', cwd: app, sessionId: A, timestamp: at(0), message: { role: 'user', content: `deploy it with ${SECRET}` } },
  { type: 'assistant', cwd: app, sessionId: A, timestamp: at(5), message: { id: 'm1', model: 'claude-sonnet-4-5', role: 'assistant', content: [{ type: 'text', text: 'Deployed to staging.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm run deploy' } }], usage: { input_tokens: 5, output_tokens: 5 } } },
  { type: 'user', cwd: app, sessionId: A, timestamp: at(6), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
  { type: 'ai-title', aiTitle: 'Deploy' },
]));
old(sA);
w(`.claude/projects/${enc(app)}/memory/note.md`, '---\nname: note\n---\nN.\n');
const X = '44444444-dddd-4ddd-8ddd-444444444444';
const rollout = w(`.codex/sessions/2026/11/20/rollout-2026-11-20T10-00-00-${X}.jsonl`, jsonl([
  { timestamp: at(0), type: 'session_meta', payload: { id: X, cwd: app, timestamp: at(0) } },
  { timestamp: at(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } },
  { timestamp: at(2), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'rename the module' }] } },
  { timestamp: at(3), type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['git', 'mv'] }) } },
  { timestamp: at(4), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Renamed it.' }] } },
]));
old(rollout);

const { scanAll } = await import('../src/scan.ts');
const cl = await import('../src/clean.ts');
const ar = await import('../src/archive.ts');
const find = async (p: string) => {
  const scan = await scanAll();
  return { scan, p: scan.projects.find((x) => x.path === p) };
};
const session = (p: any, id: string) => p?.sessions.find((s: any) => s.id === id);

test('Archive: out of the tool, exact files + readable copy, still listed; Put back makes it resumable again', async () => {
  const before = fs.readFileSync(sA);
  let { scan, p } = await find(app);
  const r = await ar.archiveSessions(scan.projects, p!, [`s:claude:${A}`], { remove: true });
  assert.equal(r.items.length, 1);
  const dir = r.items[0]!.dir;
  assert.ok(!fs.existsSync(sA), 'gone from Claude Code');
  assert.ok(fs.existsSync(path.join(home, `.claude/projects/${enc(app)}/memory/note.md`)), 'memory untouched');
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  assert.equal(meta.how, 'archive');
  const raw = meta.files.find((f: any) => f.from === sA);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'raw', raw.raw)), before, 'raw copy is byte for byte');
  const md = fs.readFileSync(path.join(dir, 'transcript.md'), 'utf8');
  assert.match(md, /deploy it with/);
  assert.match(md, /Deployed to staging\./);
  assert.match(md, /tool: `Bash` npm run deploy/);
  assert.ok(!md.includes(SECRET), 'secret hidden in the readable copy');
  assert.ok(fs.readFileSync(path.join(dir, 'raw', raw.raw), 'utf8').includes(SECRET), 'raw keeps everything');
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);

  ({ scan, p } = await find(app));
  const s = session(p, A);
  assert.ok(s?.archived && s.archive === dir, 'still listed, marked archived, pointing at its archive');
  assert.match(ar.archivedMarkdown(dir), /Deployed to staging/);

  const back = ar.unarchive(dir);
  assert.equal(back.kept, false);
  assert.deepEqual(fs.readFileSync(sA), before, 'put back byte for byte');
  assert.ok(!fs.existsSync(dir), 'archive copy removed once back');
  ({ p } = await find(app));
  assert.ok(session(p, A) && !session(p, A).archived, 'live again: resumable');
});

test('Codex: readable copy skips what Codex injected; Keep a copy leaves the tool alone', async () => {
  const { scan, p } = await find(app);
  const r = await ar.archiveSessions(scan.projects, p!, [`s:codex:${X}`], { remove: false });
  const dir = r.items[0]!.dir;
  assert.ok(fs.existsSync(rollout), 'still in Codex');
  const md = fs.readFileSync(path.join(dir, 'transcript.md'), 'utf8');
  assert.match(md, /rename the module/);
  assert.match(md, /Renamed it\./);
  assert.match(md, /tool: `shell`/);
  assert.doesNotMatch(md, /environment_context/);
  const listed = ar.listArchive().find((x) => x.dir === dir)!;
  assert.equal(listed.how, 'copy');
  assert.equal(listed.inTool, true);
  ar.deleteArchived(dir);
  assert.ok(!fs.existsSync(dir) && fs.existsSync(rollout), 'deleting the copy leaves Codex alone');
});

test('recycle bin: Save conversations, then Delete for good; Put back still works', async () => {
  const before = fs.readFileSync(sA);
  const { scan, p } = await find(app);
  const rec = cl.runClean(scan.projects, p!, [`s:claude:${A}`]);
  assert.equal(cl.listCleans().find((c) => c.id === rec.id)!.saved, 0);
  const r = await ar.archiveFromBin(rec.id);
  assert.equal(r.items.length, 1);
  assert.equal(cl.listCleans().find((c) => c.id === rec.id)!.saved, 1, 'the bin knows it is saved');
  assert.equal((await ar.archiveFromBin(rec.id)).items.length, 0, 'saved once');
  await cl.purgeClean(rec.id);
  const item = ar.listArchive().find((x) => x.id === A && x.how === 'bin')!;
  assert.ok(item && !item.inTool);
  assert.match(fs.readFileSync(path.join(item.dir, 'transcript.md'), 'utf8'), /Deployed to staging/);
  ar.unarchive(item.dir);
  assert.deepEqual(fs.readFileSync(sA), before, 'back where it was after the bin was emptied');
});

test('Put back only writes inside the tools\' folders, only from raw/', async () => {
  const { scan, p } = await find(app);
  const dir = (await ar.archiveSessions(scan.projects, p!, [`s:codex:${X}`], { remove: false })).items[0]!.dir;
  const metaFile = path.join(dir, 'meta.json');
  const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  const evil = path.join(home, 'evil.txt');
  m.files[0].from = evil;
  fs.writeFileSync(metaFile, JSON.stringify(m));
  const r = ar.unarchive(dir);
  assert.ok(r.kept && r.skipped.some((s) => /not inside an AI tool's folder/.test(s)));
  assert.ok(!fs.existsSync(evil));
  assert.throws(() => ar.unarchive(path.join(home, '.claude')), /unknown archived conversation/);
  ar.deleteArchived(dir);
});

test('archive folder: never inside a tool\'s folder; warns inside a git repository that does not ignore it', () => {
  assert.throws(() => ar.setArchiveDir(path.join(home, '.claude', 'old')), /AI tool's own folder/);
  assert.throws(() => ar.setArchiveDir('relative/dir'), /full folder path/);
  assert.throws(() => ar.setArchiveDir(home), /folder of its own/);
  const repo = path.join(home, 'Notes');
  fs.mkdirSync(repo, { recursive: true });
  let git = true;
  try {
    execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' });
  } catch {
    git = false;
  }
  const r = ar.setArchiveDir(path.join(repo, 'ai'));
  assert.equal(r.dir, path.join(repo, 'ai'));
  if (git) {
    assert.match(r.warning ?? '', /not ignored/);
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ai/\n');
    assert.equal(ar.gitWarning(path.join(repo, 'ai')), undefined, 'ignored: fine');
  }
  assert.equal(ar.setArchiveDir(undefined).dir, ar.defaultArchiveDir());
});

test('Delete: a Claude Code folder that is a link goes alone (unlink only); its files stay where it points', async () => {
  const proj = path.join(home, 'Work', 'Synced');
  fs.mkdirSync(proj, { recursive: true });
  const target = path.join(home, 'Dropbox', enc(proj));
  const S = '55555555-eeee-4eee-8eee-555555555555';
  const sf = w(path.join(target, `${S}.jsonl`), jsonl([{ type: 'user', cwd: proj, sessionId: S, timestamp: at(0), message: { role: 'user', content: 'synced work' } }]));
  old(sf);
  w(path.join(target, 'memory', 'm.md'), '---\nname: m\n---\nM\n');
  const link = path.join(home, '.claude', 'projects', enc(proj));
  fs.symlinkSync(target, link);

  let { scan, p } = await find(proj);
  const plan = cl.planClean(scan.projects, p!);
  const folder = plan.items.find((x) => x.key === 'h:claude-folder')!;
  assert.match(folder.label, /a link/);
  assert.equal(folder.needs, undefined, 'the link can go without its sessions');
  assert.equal(plan.items.find((x) => x.key === `s:claude:${S}`)!.on, false, 'sessions behind the link stay unticked');

  const rec = cl.runClean(scan.projects, p!, ['h:claude-folder']);
  assert.ok(!fs.lstatSync(link, { throwIfNoEntry: false }), 'link gone');
  assert.ok(fs.existsSync(sf) && fs.existsSync(path.join(target, 'memory', 'm.md')), 'files stay where it points');
  ({ p } = await find(proj));
  assert.equal(p, undefined, 'gone from the list');

  cl.undoClean(rec.id);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'link back');
  ({ p } = await find(proj));
  assert.ok(session(p, S) && !session(p, S).archived, 'listed again, live');
});

test('Put back while the conversation is still in the recycle bin: listed again; Restore then leaves it alone', async () => {
  const before = fs.readFileSync(sA);
  let { scan, p } = await find(app);
  const kept = await ar.archiveSessions(scan.projects, p!, [`s:claude:${A}`], { remove: false });
  const rec = cl.runClean(scan.projects, p!, [`s:claude:${A}`], [`s:claude:${A}`]);
  assert.equal(cl.listCleans().find((c) => c.id === rec.id)!.saved, 1, 'kept copy counts as saved in the bin');
  ({ p } = await find(app));
  assert.equal(session(p, A), undefined, 'hidden while in the bin');
  ar.unarchive(kept.items[0]!.dir);
  ({ p } = await find(app));
  assert.ok(session(p, A) && !session(p, A).archived, 'back in the list, live');
  ({ scan, p } = await find(app));
  const again = await ar.archiveSessions(scan.projects, p!, [`s:claude:${A}`], { remove: true });
  ({ p } = await find(app));
  assert.equal(session(p, A)?.archive, again.items[0]!.dir, 'archived after it was deleted: listed as archived');
  const later = await ar.archiveFromBin(rec.id);
  ({ p } = await find(app));
  assert.ok(session(p, A)?.archived, 'a newer copy saved from the bin does not hide it again');
  for (const x of later.items) ar.deleteArchived(x.dir);
  ar.unarchive(again.items[0]!.dir);
  const undo = cl.undoClean(rec.id);
  assert.ok(undo.skipped.some((s) => /something is there again/.test(s)), 'Restore keeps the one put back');
  assert.deepEqual(fs.readFileSync(sA), before);
});

test('switching custom archive folders keeps earlier custom archives listed, readable, restorable and deletable', async () => {
  const dirA = path.join(home, 'ArchiveA');
  const dirB = path.join(home, 'ArchiveB');
  try {
    ar.setArchiveDir(dirA);
    const { scan, p } = await find(app);
    const copyA = (await ar.archiveSessions(scan.projects, p!, [`s:claude:${A}`], { remove: false })).items[0]!.dir;
    assert.ok(copyA.startsWith(dirA + path.sep), 'archived in folder A');

    ar.setArchiveDir(dirB);
    const copyB = (await ar.archiveSessions(scan.projects, p!, [`s:codex:${X}`], { remove: false })).items[0]!.dir;
    assert.ok(copyB.startsWith(dirB + path.sep), 'archived in folder B');

    ar.setArchiveDir(undefined);
    const all = ar.listArchive();
    assert.ok(all.some((x) => x.dir === copyA), 'folder A archive still listed after switching to B and default');
    assert.ok(all.some((x) => x.dir === copyB), 'folder B archive still listed after switching to default');
    assert.equal(ar.archivedCopies().get(`claude:${A}`)?.dir, copyA);
    assert.match(ar.archivedMarkdown(copyA), /Deployed to staging/);

    ar.deleteArchived(copyA);
    ar.deleteArchived(copyB);
    assert.ok(!fs.existsSync(copyA) && !fs.existsSync(copyB));
  } finally {
    ar.setArchiveDir(undefined);
  }
});

test('transcriptMarkdown: live export vs archived wording, Codex local_shell_call and injected user text', async () => {
  const Y = '66666666-ffff-4fff-8fff-666666666666';
  const codexFile = w(`.codex/sessions/2026/11/21/rollout-2026-11-21T10-00-00-${Y}.jsonl`, jsonl([
    { timestamp: at(0), type: 'session_meta', payload: { id: Y, cwd: app, timestamp: at(0) } },
    { timestamp: at(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<permissions instructions>sandbox</permissions instructions>' }] } },
    { timestamp: at(2), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /repo\nBe brief.' }] } },
    { timestamp: at(3), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run the test suite' }] } },
    { timestamp: at(4), type: 'response_item', payload: { type: 'local_shell_call', action: { type: 'exec', command: ['npm', 'test'] } } },
    { timestamp: at(5), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'All tests passed.' }] } },
  ]));
  const live = await ar.transcriptMarkdown('codex', Y, codexFile, { project: app, start: T0, end: T0 + 5000 });
  assert.match(live, /- Exported /);
  assert.doesNotMatch(live, /- Archived /);
  assert.doesNotMatch(live, /`raw\/`/);
  assert.match(live, /run the test suite/);
  assert.match(live, /All tests passed\./);
  assert.match(live, /tool: `local_shell_call` npm test/);
  assert.doesNotMatch(live, /permissions instructions/);
  assert.doesNotMatch(live, /AGENTS\.md instructions/);

  const archived = await ar.transcriptMarkdown('codex', Y, codexFile, { project: app, start: T0, end: T0 + 5000, archived: true });
  assert.match(archived, /- Archived /);
  assert.match(archived, /`raw\/`/);

  const fallbackLive = await ar.transcriptMarkdown('gemini', 'g1', undefined, { project: app, prompts: [{ ts: T0, text: 'hello', sid: 'g1', tool: 'gemini' }] });
  assert.match(fallbackLive, /open the tool's own file to read it\./);
  assert.doesNotMatch(fallbackLive, /`raw\/`/);
  fs.rmSync(codexFile, { force: true });
});

test('Put back refuses symlink escapes inside a tool root (and inside a synced Claude folder)', async () => {
  const outside = path.join(home, 'Outside');
  fs.mkdirSync(outside, { recursive: true });
  const escapeLink = path.join(home, '.codex', 'sessions', 'escape');
  fs.symlinkSync(outside, escapeLink);
  const { scan, p } = await find(app);
  const dir = (await ar.archiveSessions(scan.projects, p!, [`s:codex:${X}`], { remove: false })).items[0]!.dir;
  try {
    const metaFile = path.join(dir, 'meta.json');
    const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    m.files[0].from = path.join(escapeLink, 'pwn.jsonl');
    fs.writeFileSync(metaFile, JSON.stringify(m));
    const r = ar.unarchive(dir);
    assert.ok(r.kept && r.restored === 0 && r.skipped.some((s) => /not inside an AI tool's folder/.test(s)));
    assert.ok(!fs.existsSync(path.join(outside, 'pwn.jsonl')));
  } finally {
    ar.deleteArchived(dir);
    fs.rmSync(escapeLink, { force: true });
  }

  // Synced Claude project folder itself is allowed on Put back, while a symlink escaping from inside it is refused
  const proj = path.join(home, 'Work', 'Synced');
  const S = '55555555-eeee-4eee-8eee-555555555555';
  const syncedScan = await find(proj);
  const syncedCopy = (await ar.archiveSessions(syncedScan.scan.projects, syncedScan.p!, [`s:claude:${S}`], { remove: true })).items[0]!.dir;
  const back = ar.unarchive(syncedCopy);
  assert.equal(back.kept, false);
  assert.equal(back.restored, 1);

  const nestedEscape = path.join(home, 'Dropbox', enc(proj), 'out');
  fs.symlinkSync(outside, nestedEscape);
  const syncedScan2 = await find(proj);
  const dir2 = (await ar.archiveSessions(syncedScan2.scan.projects, syncedScan2.p!, [`s:claude:${S}`], { remove: false })).items[0]!.dir;
  try {
    const metaFile = path.join(dir2, 'meta.json');
    const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    m.files[0].from = path.join(home, '.claude', 'projects', enc(proj), 'out', 'pwn.jsonl');
    fs.writeFileSync(metaFile, JSON.stringify(m));
    const r = ar.unarchive(dir2);
    assert.ok(r.kept && r.restored === 0 && r.skipped.some((s) => /not inside an AI tool's folder/.test(s)));
    assert.ok(!fs.existsSync(path.join(outside, 'pwn.jsonl')));
  } finally {
    ar.deleteArchived(dir2);
    fs.rmSync(nestedEscape, { force: true });
  }
});
