// Move to…: a project's Claude Code sessions (transcript + folder, cwd rewritten), its memory with the
// MEMORY.md lines, the ~/.claude.json entry and the folder itself; backed up first, undone from the backup.
// HOME must be set before importing the scanner (util.ts reads os.homedir() at load).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-move-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');
process.env.PATH = path.join(home, 'bin');

const w = (rel: string, body: string) => {
  const f = path.isAbsolute(rel) ? rel : path.join(home, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
  return f;
};
const enc = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-');
const jsonl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const T0 = Date.parse('2026-11-20T10:00:00Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const old = (f: string) => fs.utimesSync(f, new Date(T0), new Date(T0)); // not "just written"

const work = path.join(home, 'Work');
const app = path.join(work, 'App');
fs.mkdirSync(app, { recursive: true });
w(path.join(app, 'main.txt'), 'hello');

/** a session started in ~/Work that was really about ~/Work/App */
function session(dir: string, id: string, cwd: string, title: string) {
  const f = w(
    `.claude/projects/${enc(dir)}/${id}.jsonl`,
    jsonl([
      { type: 'user', cwd, sessionId: id, timestamp: at(0), message: { role: 'user', content: `work on ${title}` } },
      { type: 'user', cwd: path.join(cwd, 'sub'), sessionId: id, timestamp: at(5), message: { role: 'user', content: 'and the sub folder' } },
      { type: 'ai-title', aiTitle: title },
    ]),
  );
  old(f);
  return f;
}
const s1 = session(work, '11111111-aaaa-4aaa-8aaa-111111111111', work, 'Paper videos');
const s2 = session(work, '22222222-bbbb-4bbb-8bbb-222222222222', work, 'Something else');
w(`.claude/projects/${enc(work)}/11111111-aaaa-4aaa-8aaa-111111111111/subagents/a.jsonl`, '{}\n');
w(`.claude/projects/${enc(work)}/memory/MEMORY.md`, '- [Paper style](paper_style.md) — how videos look\n- [Other](other.md) — unrelated\n');
w(`.claude/projects/${enc(work)}/memory/paper_style.md`, '---\nname: paper-style\n---\nBlue.\n');
w(`.claude/projects/${enc(work)}/memory/other.md`, '---\nname: other\n---\nX.\n');
w('.claude.json', JSON.stringify({ numStartups: 3, projects: { [work]: { hasTrustDialogAccepted: true, allowedTools: ['Bash(ls)'] } } }, null, 2));

const { scanAll } = await import('../src/scan.ts');
const mv = await import('../src/move.ts');
const find = async (p: string) => {
  const scan = await scanAll();
  return { scan, p: scan.projects.find((x) => x.path === p)! };
};

test('cwd rewrite: the exact folder always, paths inside it only when the project itself moved', () => {
  const t = jsonl([{ cwd: '/a/b' }, { cwd: '/a/b/c' }, { cwd: '/a/bc' }, { x: '/a/b' }]);
  assert.equal(mv.rewriteCwd(t, '/a/b', '/z', false), jsonl([{ cwd: '/z' }, { cwd: '/a/b/c' }, { cwd: '/a/bc' }, { x: '/a/b' }]));
  assert.equal(mv.rewriteCwd(t, '/a/b', '/z', true), jsonl([{ cwd: '/z' }, { cwd: '/z/c' }, { cwd: '/a/bc' }, { x: '/a/b' }]));
});

test('re-home: chosen sessions and memory move into a subfolder; files stay; undo puts them back', async () => {
  const { scan, p } = await find(work);
  const plan = mv.planMove(scan.projects, p, app);
  assert.equal(plan.canMoveFolder, false, 'the new place is inside this folder');
  assert.equal(plan.sessions.length, 2);
  assert.deepEqual(plan.memory.map((m) => m.name), ['other.md', 'paper_style.md']);
  assert.ok(plan.memory.find((m) => m.name === 'paper_style.md')!.pointer?.includes('Paper style'));

  const r = mv.runMove(scan.projects, p, app, { sessions: ['11111111-aaaa-4aaa-8aaa-111111111111'], memory: ['paper_style.md'], folder: false });
  assert.equal(r.sessions, 1);
  const moved = path.join(home, '.claude', 'projects', enc(app), '11111111-aaaa-4aaa-8aaa-111111111111.jsonl');
  const text = fs.readFileSync(moved, 'utf8');
  assert.ok(text.includes(`"cwd":${JSON.stringify(app)}`), 'cwd now the new folder');
  assert.ok(text.includes(`"cwd":${JSON.stringify(path.join(work, 'sub'))}`), 'a real subfolder of the old one stays as it was');
  assert.ok(!fs.existsSync(s1), 'gone from the old folder');
  assert.ok(fs.existsSync(s2), 'the other session stayed');
  assert.ok(fs.existsSync(path.join(home, '.claude', 'projects', enc(app), '11111111-aaaa-4aaa-8aaa-111111111111', 'subagents', 'a.jsonl')));
  assert.ok(fs.existsSync(path.join(home, '.claude', 'projects', enc(app), 'memory', 'paper_style.md')));
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'projects', enc(app), 'memory', 'MEMORY.md'), 'utf8'), '- [Paper style](paper_style.md) — how videos look\n');
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'projects', enc(work), 'memory', 'MEMORY.md'), 'utf8'), '- [Other](other.md) — unrelated\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).projects[app], undefined, 'a re-home leaves ~/.claude.json alone');
  assert.ok(fs.existsSync(path.join(app, 'main.txt')), 'files on disk untouched');
  // AI Recall now lists it under the new folder
  const after = await find(app);
  assert.ok(after.p.sessions.some((s) => s.id === '11111111-aaaa-4aaa-8aaa-111111111111'));
  assert.equal(mv.listMoves()[0]!.id, r.id);

  const u = mv.undoMove(r.id);
  assert.deepEqual(u.skipped, []);
  assert.ok(fs.existsSync(s1) && !fs.existsSync(moved));
  assert.equal(fs.readFileSync(s1, 'utf8').includes(`"cwd":${JSON.stringify(work)}`), true, 'the original, unchanged');
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'projects', enc(work), 'memory', 'MEMORY.md'), 'utf8'), '- [Paper style](paper_style.md) — how videos look\n- [Other](other.md) — unrelated\n');
  assert.ok(fs.existsSync(path.join(home, '.claude', 'projects', enc(work), 'memory', 'paper_style.md')));
  assert.throws(() => mv.undoMove(r.id), /already undone/);
});

test('whole move: the folder, every session (paths inside follow), memory and ~/.claude.json settings; undo', async () => {
  const dest = path.join(home, 'Code', 'Work2');
  fs.mkdirSync(path.dirname(dest));
  // ~/Work holds ~/Work/App, a project of its own once it has a session there
  session(app, '33333333-cccc-4ccc-8ccc-333333333333', app, 'App work');
  let { scan, p } = await find(work);
  let plan = mv.planMove(scan.projects, p, dest);
  assert.equal(plan.canMoveFolder, false);
  assert.match(plan.folderNote, /other project lives inside it/);
  fs.rmSync(path.join(home, '.claude', 'projects', enc(app)), { recursive: true });
  fs.rmSync(path.join(home, '.airecall', 'sessions.json')); // AI Recall's own record of it, too

  ({ scan, p } = await find(work));
  plan = mv.planMove(scan.projects, p, dest);
  assert.equal(plan.canMoveFolder, true, plan.folderNote);
  assert.equal(plan.claudeConfig, true);
  const r = mv.runMove(scan.projects, p, dest, { sessions: plan.sessions.map((s) => s.id), memory: plan.memory.map((m) => m.name), folder: true });
  assert.ok(r.folder && r.sessions === 2 && r.memory === 2);
  assert.ok(fs.existsSync(path.join(dest, 'App', 'main.txt')) && !fs.existsSync(work));
  const text = fs.readFileSync(path.join(home, '.claude', 'projects', enc(dest), '22222222-bbbb-4bbb-8bbb-222222222222.jsonl'), 'utf8');
  assert.ok(text.includes(`"cwd":${JSON.stringify(path.join(dest, 'sub'))}`), 'paths inside the project follow it');
  const cfg = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
  assert.deepEqual(cfg.projects[dest], cfg.projects[work], 'trust and tools copied; the old entry stays');
  assert.equal(cfg.numStartups, 3);

  const u = mv.undoMove(r.id);
  assert.deepEqual(u.skipped, []);
  assert.ok(fs.existsSync(path.join(app, 'main.txt')) && !fs.existsSync(dest));
  assert.ok(fs.existsSync(s1) && fs.existsSync(s2));
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).projects[dest], undefined);
});

test('safety: an open session is refused; a session used after the move is not undone', async () => {
  fs.utimesSync(s2, new Date(), new Date()); // written just now: maybe still open
  let { scan, p } = await find(work);
  const plan = mv.planMove(scan.projects, p, app);
  assert.equal(plan.sessions.find((s) => s.id === '22222222-bbbb-4bbb-8bbb-222222222222')!.live, true);
  assert.throws(() => mv.runMove(scan.projects, p, app, { sessions: ['22222222-bbbb-4bbb-8bbb-222222222222'], memory: [], folder: false }), /close that session first/);
  assert.throws(() => mv.runMove(scan.projects, p, path.join(home, 'nowhere'), { sessions: ['11111111-aaaa-4aaa-8aaa-111111111111'], memory: [], folder: false }), /does not exist/);
  assert.throws(() => mv.runMove(scan.projects, p, path.join(home, '.claude', 'x'), { sessions: [], memory: [], folder: false }), /belongs to Claude Code/);

  ({ scan, p } = await find(work));
  const r = mv.runMove(scan.projects, p, app, { sessions: ['11111111-aaaa-4aaa-8aaa-111111111111'], memory: [], folder: false });
  const moved = path.join(home, '.claude', 'projects', enc(app), '11111111-aaaa-4aaa-8aaa-111111111111.jsonl');
  fs.appendFileSync(moved, JSON.stringify({ type: 'user', cwd: app, message: { role: 'user', content: 'resumed' } }) + '\n');
  const u = mv.undoMove(r.id);
  assert.match(u.skipped.join(' '), /changed after the move/);
  assert.ok(fs.existsSync(moved) && !fs.existsSync(s1), 'kept where it was used');
  assert.ok(fs.existsSync(path.join(home, '.airecall', 'moved', r.id, 'sessions', '11111111-aaaa-4aaa-8aaa-111111111111.jsonl')), 'the original is still in the backup');
});

test('target path: ~ expands, quotes from "Copy as path" go, relative paths are refused', () => {
  assert.equal(mv.resolveTarget('~/x/'), path.join(home, 'x'));
  assert.equal(mv.resolveTarget(`"${home}/y"`), path.join(home, 'y'));
  assert.equal(mv.resolveTarget('rel/path'), undefined);
  assert.equal(mv.resolveTarget(''), undefined);
});

test('CLI move --dry-run marks moving (■) vs staying (□) and rejects unknown or live selections', () => {
  const cli = new URL('../bin/airecall.js', import.meta.url).pathname;
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home, AIRECALL_DATA: path.join(home, '.airecall'), NO_COLOR: '1' },
      encoding: 'utf8',
    });
  old(s2);
  const ok = run('move', work, app, '--sessions', '22222222-bbbb-4bbb-8bbb-222222222222', '--dry-run');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /■ session 22222222-bbbb-4bbb-8bbb-222222222222/);
  assert.match(ok.stdout, /□ memory\s+other\.md/);
  assert.match(ok.stdout, /■ moves, □ stays/);
  assert.match(ok.stdout, /dry run: would move 1 sessions, 0 memory files/);

  const badId = run('move', work, app, '--sessions', 'nope-id', '--dry-run');
  assert.notEqual(badId.status, 0);
  assert.match(badId.stderr, /unknown session: nope-id/);

  fs.utimesSync(s2, new Date(), new Date());
  const live = run('move', work, app, '--sessions', '22222222-bbbb-4bbb-8bbb-222222222222', '--dry-run');
  assert.notEqual(live.status, 0);
  assert.match(live.stderr, /close that session first/);
});
