// Clean up / Delete: a project's sessions (Claude Code, Codex), its agent folders, and what the tools keep
// about the folder in the home folder (~/.claude.json, prompt history, Codex trust); backed up, undone, purged.
// Also Recover: a folder renamed by hand, its leftovers listed under the new name.
// HOME must be set before importing the scanner (util.ts reads os.homedir() at load).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-clean-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');
process.env.PATH = path.join(home, 'bin');
delete process.env.CODEX_HOME;

const w = (rel: string, body: string) => {
  const f = path.isAbsolute(rel) ? rel : path.join(home, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
  return f;
};
const r = (rel: string) => fs.readFileSync(path.isAbsolute(rel) ? rel : path.join(home, rel), 'utf8');
const has = (rel: string) => fs.existsSync(path.isAbsolute(rel) ? rel : path.join(home, rel));
const enc = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-');
const jsonl = (rows: object[]) => rows.map((x) => JSON.stringify(x)).join('\n') + '\n';
const T0 = Date.parse('2026-11-20T10:00:00Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const old = (f: string) => fs.utimesSync(f, new Date(T0), new Date(T0));

const app = path.join(home, 'Work', 'App');
const other = path.join(home, 'Work', 'Other');
fs.mkdirSync(app, { recursive: true });
fs.mkdirSync(other, { recursive: true });
w(path.join(app, 'main.txt'), 'hello');
w(path.join(app, '.claude', 'settings.local.json'), '{}');
w(path.join(app, 'CLAUDE.md'), '# App');

const A = '11111111-aaaa-4aaa-8aaa-111111111111';
const B = '22222222-bbbb-4bbb-8bbb-222222222222';
const C = '33333333-cccc-4ccc-8ccc-333333333333';
function claudeSession(id: string, cwd: string, title: string) {
  const f = w(`.claude/projects/${enc(cwd)}/${id}.jsonl`, jsonl([
    { type: 'user', cwd, sessionId: id, timestamp: at(0), message: { role: 'user', content: `work on ${title}` } },
    { type: 'ai-title', aiTitle: title },
  ]));
  old(f);
  return f;
}
const sA = claudeSession(A, app, 'First');
const sB = claudeSession(B, app, 'Second');
claudeSession(C, other, 'Elsewhere');
w(`.claude/projects/${enc(app)}/${A}/subagents/x.jsonl`, '{}\n');
w(`.claude/file-history/${A}/f1`, 'v1');
w(`.claude/projects/${enc(app)}/memory/MEMORY.md`, '- [Note](note.md) — x\n');
w(`.claude/projects/${enc(app)}/memory/note.md`, '---\nname: note\n---\nN.\n');
w('.claude.json', JSON.stringify({ numStartups: 3, projects: { [app]: { hasTrustDialogAccepted: true }, [other]: { hasTrustDialogAccepted: true } } }, null, 2) + '\n');
const histRows = [
  { display: 'old one', timestamp: T0 - 5000, project: app, sessionId: A },
  { display: 'elsewhere', timestamp: T0 - 4000, project: other, sessionId: C },
  { display: 'second', timestamp: T0 - 3000, project: app, sessionId: B },
  { display: 'later elsewhere', timestamp: T0 - 1000, project: other },
];
w('.claude/history.jsonl', jsonl(histRows));
// Codex: a rollout in App, its history line, and a trust entry
const X = '44444444-dddd-4ddd-8ddd-444444444444';
const rollout = w(`.codex/sessions/2026/11/20/rollout-2026-11-20T10-00-00-${X}.jsonl`, jsonl([
  { timestamp: at(0), type: 'session_meta', payload: { id: X, cwd: app, timestamp: at(0) } },
  { timestamp: at(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'codex task' }] } },
]));
old(rollout);
w('.codex/history.jsonl', jsonl([{ session_id: X, ts: 1, text: 'codex task' }, { session_id: 'zzzz', ts: 2, text: 'keep' }]));
const toml = `model = "o3"\n\n[projects."${app}"]\ntrust_level = "trusted"\n\n[projects."${other}"]\ntrust_level = "trusted"\n`;
w('.codex/config.toml', toml);

const { scanAll } = await import('../src/scan.ts');
const cl = await import('../src/clean.ts');
const mv = await import('../src/move.ts');
const find = async (p: string) => {
  const scan = await scanAll();
  return { scan, p: scan.projects.find((x) => x.path === p) };
};

test('plan lists sessions, agent folders and home references; touches nothing', async () => {
  const { scan, p } = await find(app);
  assert.ok(p);
  const plan = cl.planClean(scan.projects, p!);
  const keys = plan.items.map((x) => x.key).sort();
  assert.deepEqual(keys, [
    'h:claude-folder', 'h:claude-history', 'h:claude-json', 'h:codex-config',
    'm:note.md',
    'p:.claude', 'p:CLAUDE.md',
    `s:claude:${A}`, `s:claude:${B}`, `s:codex:${X}`,
  ].sort());
  const item = (k: string) => plan.items.find((x) => x.key === k)!;
  assert.equal(item('p:CLAUDE.md').on, false, 'instruction files are not ticked by default');
  assert.equal(item('m:note.md').on, false, 'memory notes one by one: unticked (the Claude Code folder takes them)');
  assert.equal(item('p:.claude').on, true);
  assert.equal(item('h:claude-folder').needs, 'claude');
  assert.match(item('h:claude-history').label, /^2 prompts/);
  assert.ok(item(`s:claude:${A}`).shown.some((f) => f.endsWith(`file-history/${A}`)), 'session extras go with it');
  assert.ok(has(sA) && has(path.join(app, '.claude')));
});

test('the home folder of a project is never offered as its agent folder', async () => {
  w('.claude/projects/' + enc(home) + '/' + '55555555-eeee-4eee-8eee-555555555555.jsonl', jsonl([{ type: 'user', cwd: home, sessionId: '55555555-eeee-4eee-8eee-555555555555', timestamp: at(0), message: { role: 'user', content: 'hi' } }]));
  const { scan, p } = await find(home);
  assert.ok(p);
  const plan = cl.planClean(scan.projects, p!);
  assert.equal(plan.items.filter((x) => x.group === 'project').length, 0);
  fs.rmSync(path.join(home, '.claude/projects', enc(home)), { recursive: true });
});

test('a home folder holding sessions goes only with all of them', async () => {
  const { scan, p } = await find(app);
  assert.throws(() => cl.runClean(scan.projects, p!, ['h:claude-folder', `s:claude:${A}`]), /still holds the session "Second"/);
  assert.ok(has(sA) && has(sB), 'refused before anything moved');
});

test('clean up some, then everything; undo puts it all back; purge deletes the backup', async () => {
  // just one session and the Codex trust entry
  let { scan, p } = await find(app);
  const r1 = cl.runClean(scan.projects, p!, [`s:claude:${A}`, 'h:codex-config']);
  assert.ok(!has(sA) && !has(`.claude/projects/${enc(app)}/${A}`) && !has(`.claude/file-history/${A}`));
  assert.ok(has(sB));
  assert.ok(!r('.codex/config.toml').includes(`[projects."${app}"]`));
  assert.ok(r('.codex/config.toml').includes(`[projects."${other}"]`), 'other folders keep their trust');
  assert.equal(r1.sessions, 1);
  assert.equal(r1.home, 1);

  // everything else that is ticked by default, plus CLAUDE.md
  ({ scan, p } = await find(app));
  const plan = cl.planClean(scan.projects, p!);
  const keys = plan.items.filter((x) => x.on || x.key === 'p:CLAUDE.md').map((x) => x.key);
  const r2 = cl.runClean(scan.projects, p!, keys);
  assert.ok(!has(sB) && !has(`.claude/projects/${enc(app)}`), 'claude folder (memory) gone');
  assert.ok(!has(path.join(app, '.claude')) && !has(path.join(app, 'CLAUDE.md')));
  assert.ok(has(path.join(app, 'main.txt')), 'project files untouched');
  assert.ok(!has(rollout));
  assert.deepEqual(r('.codex/history.jsonl').trim().split('\n').map((l) => JSON.parse(l).text), ['keep']);
  const cfg = JSON.parse(r('.claude.json'));
  assert.equal(cfg.projects[app], undefined);
  assert.ok(cfg.projects[other] && cfg.numStartups === 3);
  assert.ok(r('.claude.json').startsWith('{\n  "numStartups"'), 'indent kept');
  assert.deepEqual(r('.claude/history.jsonl').trim().split('\n').map((l) => JSON.parse(l).display), ['elsewhere', 'later elsewhere']);
  assert.ok(has(`.claude/projects/${enc(other)}/${C}.jsonl`), 'other projects untouched');
  ({ scan } = await find(app));
  assert.equal(scan.projects.find((x) => x.path === app && (x.sessions.length || x.promptCount || x.memory.length)), undefined, 'nothing left to list');

  // a prompt typed elsewhere while it was cleaned stays when undone, in time order
  fs.appendFileSync(path.join(home, '.claude/history.jsonl'), JSON.stringify({ display: 'newest', timestamp: T0, project: other }) + '\n');
  const u2 = cl.undoClean(r2.id);
  assert.deepEqual(u2.skipped, []);
  const u1 = cl.undoClean(r1.id);
  assert.deepEqual(u1.skipped, []);
  assert.ok(has(sA) && has(sB) && has(`.claude/file-history/${A}/f1`) && has(`.claude/projects/${enc(app)}/memory/note.md`));
  assert.ok(has(path.join(app, '.claude/settings.local.json')) && has(path.join(app, 'CLAUDE.md')) && has(rollout));
  assert.deepEqual(r('.claude/history.jsonl').trim().split('\n').map((l) => JSON.parse(l).display), ['old one', 'elsewhere', 'second', 'later elsewhere', 'newest']);
  assert.ok(JSON.parse(r('.claude.json')).projects[app].hasTrustDialogAccepted);
  assert.ok(r('.codex/config.toml').includes(`[projects."${app}"]\ntrust_level = "trusted"`));
  assert.equal(r('.codex/history.jsonl').trim().split('\n').length, 2);
  assert.throws(() => cl.undoClean(r1.id), /already undone/);

  // purge
  const list = cl.listCleans();
  assert.equal(list.length, 2);
  await cl.purgeClean(r1.id);
  assert.ok(!has(`.airecall/cleaned/${r1.id}`));
  assert.throws(() => cl.undoClean(r1.id), /unknown clean up/);
  await assert.rejects(() => cl.purgeClean('../../etc'), /unknown clean up/);
});

test('a running session is refused, and so is its folder', async () => {
  fs.utimesSync(sB, new Date(), new Date()); // just written
  const { scan, p } = await find(app);
  const plan = cl.planClean(scan.projects, p!);
  assert.ok(plan.items.find((x) => x.key === `s:claude:${B}`)!.blocked);
  assert.ok(plan.items.find((x) => x.key === 'h:claude-folder')!.blocked);
  assert.throws(() => cl.runClean(scan.projects, p!, [`s:claude:${B}`]), /close it first/);
  old(sB);
});

test('Recover: a folder renamed by hand; memory, settings and old prompts follow it; undo', async () => {
  const gone = path.join(home, 'Work', 'Other');
  const now = path.join(home, 'Work', 'Other-renamed');
  fs.renameSync(gone, now);
  let { scan, p } = await find(gone);
  assert.ok(p && !p.exists);
  assert.deepEqual(mv.suggestNewHome(scan.projects, p!), [now]);
  const plan = mv.planMove(scan.projects, p!, now);
  assert.ok(plan.alreadyMoved);
  // nothing ticked: still allowed, the history follows
  const rec = mv.runMove(scan.projects, p!, now, { sessions: [], memory: [], folder: false });
  ({ scan } = await find(now));
  assert.equal(scan.projects.find((x) => x.path === gone), undefined, 'old entry gone from the list');
  const q = scan.projects.find((x) => x.path === now)!;
  assert.ok(q.exists, 'new folder');
  assert.equal(q.promptCount, 3, 'old prompts (incl. the one added during the clean up test) listed under the new folder');
  assert.ok(q.sessions.some((s) => s.id === C), 'old session listed under the new folder');
  assert.ok(JSON.parse(r('.claude.json')).projects[now], 'settings copied');
  mv.undoMove(rec.id);
  ({ scan } = await find(gone));
  assert.ok(scan.projects.find((x) => x.path === gone), 'back under the old name after undo');
  // the old folder coming back makes it its own project again
  fs.renameSync(now, gone);
});

test('Delete takes every spelling of the folder that the list shows under it (Windows D:/x vs D:\\x, slash, link)', async () => {
  // the list groups D:/x, d:\x, x/ and a linked path under one project; Delete must remove all of them,
  // or the leftovers bring the project straight back on the next scan
  const dir = path.join(home, 'Work', 'Spelled');
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.join(home, 'Work'), path.join(home, 'WorkLink'));
  const viaLink = path.join(home, 'WorkLink', 'Spelled');
  const S = '66666666-ffff-4fff-8fff-666666666666';
  claudeSession(S, dir, 'Spelled');
  const cfg = JSON.parse(r('.claude.json'));
  cfg.projects[dir + '/'] = { hasTrustDialogAccepted: true };
  cfg.projects[viaLink] = { allowedTools: [] };
  w('.claude.json', JSON.stringify(cfg, null, 2) + '\n');
  fs.appendFileSync(path.join(home, '.claude/history.jsonl'), jsonl([
    { display: 'slash', timestamp: T0 - 900, project: dir + '/', sessionId: S },
    { display: 'link', timestamp: T0 - 800, project: viaLink },
  ]));
  fs.appendFileSync(path.join(home, '.codex/config.toml'), `\n[projects."${dir}/"]\ntrust_level = "trusted"\n`);
  w('.copilot/config.json', JSON.stringify({ trusted_folders: [viaLink, other] }));
  w('.gemini/antigravity-cli/settings.json', JSON.stringify({ trustedWorkspaces: [dir + '/'] }));

  let { scan, p } = await find(dir);
  assert.ok(p, 'listed once, under the real path');
  assert.equal(scan.projects.filter((x) => x.name === 'Spelled').length, 1);
  const plan = cl.planClean(scan.projects, p!);
  const keys = plan.items.map((x) => x.key);
  for (const k of ['h:claude-json', 'h:claude-history', 'h:codex-config', 'h:copilot-trust', 'h:agy-trust']) assert.ok(keys.includes(k), k);
  assert.match(plan.items.find((x) => x.key === 'h:claude-history')!.label, /^2 prompts/);

  const rec = cl.runClean(scan.projects, p!, keys);
  ({ scan, p } = await find(dir));
  assert.equal(p, undefined, 'gone from the list after Delete');
  const after = JSON.parse(r('.claude.json')).projects;
  assert.ok(!(dir + '/' in after) && !(viaLink in after) && after[other], 'both spellings gone, the other project kept');
  assert.doesNotMatch(r('.claude/history.jsonl'), /"(slash|link)"/);
  assert.ok(!r('.codex/config.toml').includes(`[projects."${dir}/"]`) && r('.codex/config.toml').includes(`[projects."${other}"]`));
  assert.deepEqual(JSON.parse(r('.copilot/config.json')).trusted_folders, [other]);
  assert.deepEqual(JSON.parse(r('.gemini/antigravity-cli/settings.json')).trustedWorkspaces, []);

  // Restore puts each one back as it was spelled
  cl.undoClean(rec.id);
  const back = JSON.parse(r('.claude.json')).projects;
  assert.ok(back[dir + '/'] && back[viaLink]);
  assert.match(r('.claude/history.jsonl'), /"slash"[\s\S]*"link"/);
  assert.ok(r('.codex/config.toml').includes(`[projects."${dir}/"]`));
  assert.ok(JSON.parse(r('.copilot/config.json')).trusted_folders.includes(viaLink));
  assert.deepEqual(JSON.parse(r('.gemini/antigravity-cli/settings.json')).trustedWorkspaces, [dir + '/']);
  ({ p } = await find(dir));
  assert.ok(p, 'listed again after Restore');
});

test('Delete removes a deleted folder via symlinked parent and alternate-spelling Claude memory folder', async () => {
  const dir = path.join(home, 'Work', 'GoneSpell');
  const viaLink = path.join(home, 'WorkLink', 'GoneSpell');
  const S = '77777777-aaaa-4aaa-8aaa-777777777777';
  claudeSession(S, dir, 'GoneSpell');
  w(`.claude/projects/${enc(viaLink)}/memory/MEMORY.md`, '- [Old](old.md) — alt spelling\n');
  const cfg = JSON.parse(r('.claude.json'));
  cfg.projects[dir] = { hasTrustDialogAccepted: true };
  cfg.projects[viaLink] = { allowedTools: ['Read'] };
  w('.claude.json', JSON.stringify(cfg, null, 2) + '\n');
  fs.appendFileSync(path.join(home, '.codex/config.toml'), `\n[projects."${dir}"]\ntrust_level = "trusted"\n\n[projects."${viaLink}"]\ntrust_level = "trusted"\n`);

  // Folder itself does not exist on disk: ancestor realpath must still collapse viaLink -> dir
  assert.ok(!fs.existsSync(dir));
  let { scan, p } = await find(dir);
  assert.ok(p && !p.exists, 'listed once under the real ancestor path');
  assert.equal(scan.projects.filter((x) => x.name === 'GoneSpell').length, 1);
  assert.equal(p.memory.length, 1, 'memory from alternate-spelling folder attached');

  const plan = cl.planClean(scan.projects, p);
  const folderItem = plan.items.find((x) => x.key === 'h:claude-folder')!;
  assert.ok(folderItem && folderItem.shown.length === 2, 'both Claude project folders offered');
  const codexItem = plan.items.find((x) => x.key === 'h:codex-config')!;
  assert.ok(codexItem.bytes > `[projects."${dir}"]\ntrust_level = "trusted"`.length, 'bytes summed across both blocks');

  const rec = cl.runClean(scan.projects, p, plan.items.map((x) => x.key));
  ({ scan, p } = await find(dir));
  assert.equal(p, undefined, 'gone from the list after Delete');
  assert.ok(!has(`.claude/projects/${enc(dir)}`) && !has(`.claude/projects/${enc(viaLink)}`), 'both Claude folders parked');
  assert.ok(!r('.codex/config.toml').includes('GoneSpell'));

  cl.undoClean(rec.id);
  assert.ok(has(`.claude/projects/${enc(dir)}`) && has(`.claude/projects/${enc(viaLink)}/memory/MEMORY.md`), 'both Claude folders restored');
  assert.ok(r('.codex/config.toml').includes(`[projects."${dir}"]`) && r('.codex/config.toml').includes(`[projects."${viaLink}"]`));
  ({ p } = await find(dir));
  assert.ok(p && p.memory.length === 1, 'listed again with memory after Restore');
});

test('archived Codex sessions in archived_sessions/ are cleaned and do not return after Delete for good', async () => {
  const arcProj = path.join(home, 'Work', 'CodexArchived');
  fs.mkdirSync(arcProj, { recursive: true });
  const Y = '88888888-eeee-4eee-8eee-888888888888';
  const file = w(`.codex/archived_sessions/rollout-2026-11-20T10-00-00-${Y}.jsonl`, jsonl([
    { timestamp: at(0), type: 'session_meta', payload: { id: Y, cwd: arcProj, timestamp: at(0) } },
    { timestamp: at(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'archived codex task' }] } },
  ]));
  old(file);

  let { scan, p } = await find(arcProj);
  assert.ok(p && p.sessions.some((s) => s.id === Y), 'archived Codex session scanned');
  const plan = cl.planClean(scan.projects, p);
  const item = plan.items.find((x) => x.key === `s:codex:${Y}`)!;
  assert.ok(item && item.shown.length === 1, 'archived rollout file included in plan');

  const rec = cl.runClean(scan.projects, p, [`s:codex:${Y}`]);
  assert.ok(!has(file), 'archived rollout moved into recycle bin');
  await cl.purgeClean(rec.id);
  ({ p } = await find(arcProj));
  assert.equal(p, undefined, 'stays gone after Delete for good');
});

test('Copilot session without events.jsonl is still deleted and stays gone', async () => {
  const copProj = path.join(home, 'Work', 'CopilotNoEvents');
  fs.mkdirSync(copProj, { recursive: true });
  const Z = '99999999-1111-4111-8111-999999999999';
  const dir = path.join(home, '.copilot', 'session-state', Z);
  const ws = w(path.join(dir, 'workspace.yaml'), `id: ${Z}\ncwd: ${copProj}\nsummary: Empty chat\ncreated_at: ${at(0)}\nupdated_at: ${at(1)}\n`);
  old(ws);

  let { scan, p } = await find(copProj);
  assert.ok(p && p.sessions.some((s) => s.id === Z && !s.file), 'Copilot session without events.jsonl scanned');
  const plan = cl.planClean(scan.projects, p);
  const item = plan.items.find((x) => x.key === `s:copilot-cli:${Z}`)!;
  assert.ok(item && item.shown.length === 1, 'session-state/<id> folder included in plan');

  const rec = cl.runClean(scan.projects, p, [`s:copilot-cli:${Z}`]);
  assert.ok(!has(dir), 'session-state/<id> folder moved to recycle bin');
  ({ p } = await find(copProj));
  assert.equal(p, undefined, 'project leaves the list after Delete');

  cl.undoClean(rec.id);
  assert.ok(has(ws), 'session-state/<id> folder restored');
  ({ scan, p } = await find(copProj));
  assert.ok(p && p.sessions.some((s) => s.id === Z), 'restored session listed again');
  const rec2 = cl.runClean(scan.projects, p, [`s:copilot-cli:${Z}`]);
  await cl.purgeClean(rec2.id);
  ({ p } = await find(copProj));
  assert.equal(p, undefined, 'stays gone after Delete for good');
});

test('symlinked Claude project folder: Delete moves the link itself, leaving synced target untouched even on Delete for good', async () => {
  const linkProj = path.join(home, 'Work', 'SyncedClaude');
  fs.mkdirSync(linkProj, { recursive: true });
  const target = path.join(home, 'SyncedTarget');
  const mem = w(path.join(target, 'memory', 'MEMORY.md'), '- [Synced](s.md) — kept\n');
  const S = 'aaaaaaaa-2222-4222-8222-aaaaaaaaaaaa';
  const sess = w(path.join(target, `${S}.jsonl`), jsonl([
    { type: 'user', cwd: linkProj, sessionId: S, timestamp: at(0), message: { role: 'user', content: 'synced task' } },
    { type: 'ai-title', aiTitle: 'Synced' },
  ]));
  old(sess);
  const link = path.join(home, '.claude', 'projects', enc(linkProj));
  fs.symlinkSync(target, link);

  let { scan, p } = await find(linkProj);
  assert.ok(p && p.memory.length === 1 && p.sessions.some((s) => s.id === S));
  const plan = cl.planClean(scan.projects, p);
  assert.ok(plan.items.some((x) => x.key === 'h:claude-folder'), 'symlinked Claude folder offered in plan');

  const rec = cl.runClean(scan.projects, p, plan.items.map((x) => x.key));
  assert.ok(!fs.lstatSync(link, { throwIfNoEntry: false }), 'symlink removed from ~/.claude/projects');
  assert.ok(has(mem), 'synced memory target untouched');
  ({ p } = await find(linkProj));
  assert.equal(p, undefined, 'project leaves the list after Delete');

  cl.undoClean(rec.id);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'symlink restored');
  ({ scan, p } = await find(linkProj));
  assert.ok(p && p.memory.length === 1);

  const rec2 = cl.runClean(scan.projects, p, cl.planClean(scan.projects, p).items.map((x) => x.key));
  await cl.purgeClean(rec2.id);
  assert.ok(has(mem), 'synced memory target stays untouched after Delete for good');
  ({ p } = await find(linkProj));
  assert.equal(p, undefined, 'stays gone after Delete for good');
});

test('dropLines closes its read fd before renaming (Windows refuses renaming over an open handle)', async () => {
  const winProj = path.join(home, 'Work', 'WinDrop');
  fs.mkdirSync(winProj, { recursive: true });
  const hist = path.join(home, '.claude', 'history.jsonl');
  fs.appendFileSync(hist, JSON.stringify({ display: 'hello win', timestamp: T0, project: winProj }) + '\n');
  const { scan, p } = await find(winProj);
  assert.ok(p);

  const openByPath = new Map<string, Set<number>>();
  const pathByFd = new Map<number, string>();
  const origOpen = fs.openSync;
  const origClose = fs.closeSync;
  const origRename = fs.renameSync;
  let checkedRename = false;
  (fs as any).openSync = (file: fs.PathLike, ...rest: any[]) => {
    const fd = (origOpen as any)(file, ...rest);
    if (typeof file === 'string') {
      const k = path.resolve(file);
      pathByFd.set(fd, k);
      (openByPath.get(k) ?? openByPath.set(k, new Set()).get(k)!).add(fd);
    }
    return fd;
  };
  (fs as any).closeSync = (fd: number) => {
    const k = pathByFd.get(fd);
    if (k) {
      openByPath.get(k)?.delete(fd);
      pathByFd.delete(fd);
    }
    return origClose(fd);
  };
  (fs as any).renameSync = (from: fs.PathLike, to: fs.PathLike) => {
    if (typeof to === 'string' && path.resolve(to) === path.resolve(hist)) {
      checkedRename = true;
      const held = openByPath.get(path.resolve(to));
      if (held && held.size > 0) throw Object.assign(new Error('EPERM: target file still has open fd'), { code: 'EPERM' });
    }
    return origRename(from, to);
  };
  try {
    const rec = cl.runClean(scan.projects, p, ['h:claude-history']);
    assert.ok(checkedRename, 'history.jsonl was atomically swapped via renameSync');
    assert.ok(!r('.claude/history.jsonl').includes('hello win'));
    cl.undoClean(rec.id);
    assert.ok(r('.claude/history.jsonl').includes('hello win'));
  } finally {
    (fs as any).openSync = origOpen;
    (fs as any).closeSync = origClose;
    (fs as any).renameSync = origRename;
  }
});

test('Windows: case-different folder paths still block shared Claude folder (twins) and unpicked sessions (needs)', () => {
  const upperDir = path.join(home, '.claude', 'projects', 'C--Work-WinCase');
  const lowerDir = path.join(home, '.claude', 'projects', 'c--work-wincase');
  const s1Id = '11111111-aaaa-4aaa-8aaa-111111111111';
  const s2Id = '22222222-bbbb-4bbb-8bbb-222222222222';
  const f1 = w(path.join(upperDir, `${s1Id}.jsonl`), jsonl([{ type: 'user', cwd: '/w/app', sessionId: s1Id, timestamp: at(0), message: { role: 'user', content: 'one' } }]));
  const f2 = w(path.join(upperDir, `${s2Id}.jsonl`), jsonl([{ type: 'user', cwd: '/w/app', sessionId: s2Id, timestamp: at(1), message: { role: 'user', content: 'two' } }]));
  old(f1);
  old(f2);
  // On case-sensitive filesystems (Linux), ensure lowerDir also resolves as a directory for claudeDirsOf(q)
  let createdLower = false;
  if (!fs.existsSync(lowerDir)) {
    fs.symlinkSync(upperDir, lowerDir);
    createdLower = true;
  }

  const mkProj = (id: string, pth: string, sessions: any[]): any => ({
    id,
    path: pth,
    name: path.basename(pth),
    exists: true,
    tools: ['claude'],
    sessions,
    memory: [],
    instructions: [],
    plans: [],
    mcp: [],
  });

  const origPlat = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    // 1) twins check: two projects whose Claude folders differ only in letter case must block h:claude-folder
    const pA = mkProj('pA', path.join(home, 'Work', 'WinCaseA'), [{ tool: 'claude', id: s1Id, file: f1, title: 'One', userMessages: 1, assistantMessages: 0, toolCalls: 0, start: T0, end: T0 }]);
    const pB = mkProj('pB', path.join(home, 'Work', 'WinCaseB'), [{ tool: 'claude', id: s2Id, file: path.join(lowerDir, `${s2Id}.jsonl`), title: 'Two', userMessages: 1, assistantMessages: 0, toolCalls: 0, start: T0, end: T0 }]);
    const planTwins = cl.planClean([pA, pB], pA);
    const cf = planTwins.items.find((x) => x.key === 'h:claude-folder')!;
    assert.ok(cf && cf.blocked && /same folder/.test(cf.blocked), 'h:claude-folder is blocked across case-different paths on Windows');

    // 2) needs check: picking h:claude-folder while leaving an unpicked session whose file differs in case/slashes must throw
    const pSolo = mkProj('pSolo', path.join(home, 'Work', 'WinCaseSolo'), [
      { tool: 'claude', id: s1Id, file: f1, title: 'Picked', userMessages: 1, assistantMessages: 0, toolCalls: 0, start: T0, end: T0 },
      { tool: 'claude', id: s2Id, file: path.join(lowerDir, `${s2Id}.jsonl`).replaceAll('\\', '/'), title: 'Unpicked', userMessages: 1, assistantMessages: 0, toolCalls: 0, start: T0, end: T0 },
    ]);
    assert.throws(() => cl.runClean([pSolo], pSolo, [`s:claude:${s1Id}`, 'h:claude-folder']), /still holds the session "Unpicked"/);
  } finally {
    Object.defineProperty(process, 'platform', origPlat);
    if (createdLower) fs.rmSync(lowerDir, { force: true });
  }
});

test('failed clean-up rollback removes aborted backup dir and warns honestly if it cannot be cleared', async () => {
  const rbProj = path.join(home, 'Work', 'RollbackApp');
  fs.mkdirSync(rbProj, { recursive: true });
  const R1 = '33333333-cccc-4ccc-8ccc-333333333333';
  const R2 = '44444444-dddd-4ddd-8ddd-444444444444';
  const f1 = w(path.join(home, '.claude', 'projects', enc(rbProj), `${R1}.jsonl`), jsonl([{ type: 'user', cwd: rbProj, sessionId: R1, timestamp: at(0), message: { role: 'user', content: 'first' } }]));
  const f2 = w(path.join(home, '.claude', 'projects', enc(rbProj), `${R2}.jsonl`), jsonl([{ type: 'user', cwd: rbProj, sessionId: R2, timestamp: at(1), message: { role: 'user', content: 'second' } }]));
  old(f1);
  old(f2);

  const { scan, p } = await find(rbProj);
  assert.ok(p);
  const cleanedRoot = path.join(home, '.airecall', 'cleaned');
  const beforeIds = new Set(fs.existsSync(cleanedRoot) ? fs.readdirSync(cleanedRoot) : []);

  // Case A: 2nd file move fails -> rollback puts 1st file back AND removes the aborted backup dir
  const origRename = fs.renameSync;
  let f2Failed = false;
  (fs as any).renameSync = (from: fs.PathLike, to: fs.PathLike) => {
    if (typeof from === 'string' && path.resolve(from) === path.resolve(f2)) {
      f2Failed = true;
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    }
    return origRename(from, to);
  };
  try {
    assert.throws(() => cl.runClean(scan.projects, p, [`s:claude:${R1}`, `s:claude:${R2}`]), /Clean up stopped and everything was put back:.*ENOSPC/);
  } finally {
    (fs as any).renameSync = origRename;
  }
  assert.ok(f2Failed);
  assert.ok(has(f1) && has(f2), 'both session files are back in place');
  const afterA = fs.existsSync(cleanedRoot) ? fs.readdirSync(cleanedRoot) : [];
  assert.deepEqual(afterA.filter((x) => !beforeIds.has(x)), [], 'aborted backup dir was deleted');
  assert.ok(!cl.binnedSessions().has(`claude:${R1}`), 'aborted session is not left hidden');

  // Case B: 2nd file move fails AND neither removing the backup dir nor updating manifest.json succeeds
  const origRm = fs.rmSync;
  let blockedManifest = false;
  (fs as any).renameSync = (from: fs.PathLike, to: fs.PathLike) => {
    if (typeof from === 'string' && path.resolve(from) === path.resolve(f2)) {
      blockedManifest = true;
      throw Object.assign(new Error('EACCES: locked'), { code: 'EACCES' });
    }
    if (blockedManifest && typeof to === 'string' && path.basename(to) === 'manifest.json') {
      throw Object.assign(new Error('ENOSPC: cannot update manifest'), { code: 'ENOSPC' });
    }
    return origRename(from, to);
  };
  (fs as any).rmSync = (target: fs.PathLike, opts?: any) => {
    if (blockedManifest && typeof target === 'string' && target.startsWith(cleanedRoot + path.sep)) {
      throw Object.assign(new Error('EBUSY: dir locked'), { code: 'EBUSY' });
    }
    return origRm(target, opts);
  };
  try {
    assert.throws(
      () => cl.runClean(scan.projects, p, [`s:claude:${R1}`, `s:claude:${R2}`]),
      (e: any) => /could not be cleared \(Restore it in the recycle bin\)/.test(e.message) && !/everything was put back/.test(e.message),
    );
  } finally {
    (fs as any).renameSync = origRename;
    (fs as any).rmSync = origRm;
    // Clean up the intentionally stuck test backup dir
    for (const d of fs.existsSync(cleanedRoot) ? fs.readdirSync(cleanedRoot) : []) {
      if (!beforeIds.has(d)) fs.rmSync(path.join(cleanedRoot, d), { recursive: true, force: true });
    }
  }
});
