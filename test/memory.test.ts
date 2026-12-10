// Delete one memory note at a time (a folder like ~/Work can hold notes of several projects): the note and its
// line in MEMORY.md go to the recycle bin, the rest stays; Restore puts both back.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-memory-')));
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
const work = path.join(home, 'Work');
fs.mkdirSync(work, { recursive: true });
const S = '66666666-ffff-4fff-8fff-666666666666';
const T0 = Date.parse('2026-11-20T10:00:00Z');
const sf = w(`.claude/projects/${enc(work)}/${S}.jsonl`, JSON.stringify({ type: 'user', cwd: work, sessionId: S, timestamp: new Date(T0).toISOString(), message: { role: 'user', content: 'hello' } }) + '\n');
fs.utimesSync(sf, new Date(T0), new Date(T0));
const mem = path.join(home, '.claude', 'projects', enc(work), 'memory');
const INDEX = '- [Paper video](project_paper2video.md) — paper to video tool\n- [C++ dojo](project_cpp_dojo.md) — cpp learning\n';
w(path.join(mem, 'MEMORY.md'), INDEX);
w(path.join(mem, 'project_paper2video.md'), '---\nname: paper2video\ntype: project\ndescription: paper to video tool\n---\nP2V.\n');
w(path.join(mem, 'project_cpp_dojo.md'), '---\nname: cpp\ntype: project\ndescription: cpp learning\n---\nCPP.\n');
const elsewhere = w('elsewhere.md', '---\nname: x\n---\nX\n');
fs.symlinkSync(elsewhere, path.join(mem, 'linked.md'));

const { scanAll } = await import('../src/scan.ts');
const cl = await import('../src/clean.ts');
const find = async () => (await scanAll()).projects.find((x) => x.path === work);

test('memory notes are offered one by one, unticked; never MEMORY.md or a linked note', async () => {
  const scan = await scanAll();
  const p = scan.projects.find((x) => x.path === work)!;
  const notes = cl.planClean(scan.projects, p).items.filter((x) => x.group === 'memory');
  assert.deepEqual(notes.map((x) => x.key), ['m:project_cpp_dojo.md', 'm:project_paper2video.md']);
  assert.ok(notes.every((x) => !x.on), 'Claude Code\'s folder takes them all by default; one by one is opt-in');
  assert.match(notes[1]!.sub ?? '', /paper to video tool/);
});

test('Delete one note: it and its MEMORY.md line go, the rest stays; Restore puts both back', async () => {
  const scan = await scanAll();
  const p = scan.projects.find((x) => x.path === work)!;
  const rec = cl.runClean(scan.projects, p, ['m:project_paper2video.md']);
  assert.equal(rec.memory, 1);
  assert.ok(!fs.existsSync(path.join(mem, 'project_paper2video.md')));
  assert.ok(fs.existsSync(path.join(mem, 'project_cpp_dojo.md')), 'the other note stays');
  assert.equal(fs.readFileSync(path.join(mem, 'MEMORY.md'), 'utf8'), '- [C++ dojo](project_cpp_dojo.md) — cpp learning\n');
  assert.ok(fs.existsSync(sf), 'the session stays');
  const q = await find();
  assert.ok(q && q.sessions.some((s) => s.id === S), 'project still listed');
  assert.ok(!q!.memory.some((m) => m.name === 'project_paper2video.md'));
  assert.ok(q!.memory.some((m) => m.name === 'project_cpp_dojo.md'));

  const undo = cl.undoClean(rec.id);
  assert.deepEqual(undo.skipped, []);
  assert.ok(fs.existsSync(path.join(mem, 'project_paper2video.md')));
  const idx = fs.readFileSync(path.join(mem, 'MEMORY.md'), 'utf8');
  assert.match(idx, /\(project_paper2video\.md\)/, 'its line is back');
  assert.match(idx, /\(project_cpp_dojo\.md\)/);
  assert.ok(fs.lstatSync(path.join(mem, 'linked.md')).isSymbolicLink(), 'a linked note is never touched');
});

test('a note picked with Claude Code\'s whole folder: the folder takes it, no double work', async () => {
  const scan = await scanAll();
  const p = scan.projects.find((x) => x.path === work)!;
  const rec = cl.runClean(scan.projects, p, [`s:claude:${S}`, 'h:claude-folder', 'm:project_cpp_dojo.md']);
  assert.ok(!fs.existsSync(path.join(home, '.claude', 'projects', enc(work))));
  cl.undoClean(rec.id);
  assert.equal(fs.readFileSync(path.join(mem, 'MEMORY.md'), 'utf8').match(/project_cpp_dojo/g)?.length, 1, 'no duplicate line after Restore');
  assert.ok(fs.existsSync(path.join(mem, 'project_cpp_dojo.md')));
});
