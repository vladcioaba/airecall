// Review fixes: links out of a project folder (skills), Codex TOML edges, redact() speed,
// replaceFile, tildify. HOME must be set before importing the scanner (util.ts reads it at load).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-hard-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');
const bin = path.join(home, 'bin');
fs.mkdirSync(bin);
for (const b of ['claude', 'gemini']) fs.writeFileSync(path.join(bin, b), '#!/bin/sh\n', { mode: 0o755 });
process.env.PATH = bin;

const w = (f: string, body: string) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
};
const proj = path.join(home, 'Work', 'cloned');
const skill = (dir: string, name: string) => w(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n`);

// a cloned repo whose agent folders point out of it
w(path.join(home, 'Notes', 'secret.md'), '---\ndescription: my private note\n---\nprivate\n');
skill(path.join(home, 'elsewhere'), 'evil');
w(path.join(home, 'victim.json'), '{"keep": true}\n');
skill(path.join(proj, '.agents', 'skills'), 'ok');
fs.mkdirSync(path.join(proj, '.claude', 'skills'), { recursive: true });
fs.symlinkSync(path.join(home, 'Notes'), path.join(proj, '.claude', 'commands'));
fs.symlinkSync(path.join(home, 'elsewhere', 'evil'), path.join(proj, '.claude', 'skills', 'evil'));
fs.mkdirSync(path.join(proj, '.gemini'));
fs.symlinkSync(path.join(home, 'victim.json'), path.join(proj, '.gemini', 'settings.json'));
// a link that stays inside the repo is fine
skill(path.join(proj, 'shared'), 'inside');
fs.symlinkSync(path.join(proj, 'shared', 'inside'), path.join(proj, '.claude', 'skills', 'inside'));
w(
  path.join(home, '.claude', 'projects', proj.replace(/[^a-zA-Z0-9]/g, '-'), 's1.jsonl'),
  JSON.stringify({ type: 'user', cwd: proj, timestamp: '2026-11-20T10:00:00Z', message: { role: 'user', content: 'hi' } }) + '\n',
);

const { scanAll } = await import('../src/scan.ts');
const sk = await import('../src/skills.ts');
const { codexBlock } = await import('../src/clean.ts');
const { redact, replaceFile, staysIn, tildify } = await import('../src/util.ts');

test('skills: a cloned repo cannot point AI Recall outside itself', async () => {
  const project = (await scanAll()).projects.find((p) => p.path === proj)!;
  assert.ok(project, 'project found');
  const inv = sk.skillInventory([project], project);
  const names = inv.skills.map((r) => r.name);
  assert.ok(names.includes('ok') && names.includes('inside'), 'skills inside the project are listed, links within it too');
  assert.ok(!names.includes('evil'), 'a skill linked out of the project is not read');
  assert.ok(!names.includes('secret'), 'a commands folder linked out of the project is not read');

  const ok = inv.skills.find((r) => r.name === 'ok')!;
  assert.throws(() => sk.setSkillMode(inv, ok.id, 'gemini', 'off', project), /leads out of the project/);
  assert.equal(fs.readFileSync(path.join(home, 'victim.json'), 'utf8'), '{"keep": true}\n', 'the link target is untouched');

  // even a crafted row can't move a file through a linked folder
  const fake = { ...inv, skills: [{ ...ok, id: 'x', name: 'secret', kind: 'command' as const, path: path.join(proj, '.claude', 'commands', 'secret.md'), origin: 'project' as const, projectPath: proj, removable: true }] };
  assert.throws(() => sk.removeSkill(fake, 'x'), /leads out of the project/);
  assert.ok(fs.existsSync(path.join(home, 'Notes', 'secret.md')));
});

test('staysIn: links resolved, missing tails judged by their folder, dangling links refused', () => {
  assert.equal(staysIn(proj, path.join(proj, '.agents', 'skills', 'ok', 'SKILL.md')), true);
  assert.equal(staysIn(proj, path.join(proj, '.claude', 'commands', 'secret.md')), false);
  assert.equal(staysIn(proj, path.join(proj, 'new', 'deeper', 'file.json')), true, 'not created yet');
  assert.equal(staysIn(proj, path.join(proj, '..', 'cloned-sibling')), false);
  fs.symlinkSync(path.join(home, 'nowhere'), path.join(proj, 'dangling'));
  assert.equal(staysIn(proj, path.join(proj, 'dangling')), false);
});

test('codexBlock: headers inside multi-line strings and arrays are not table edges', () => {
  const raw = [
    'model = "o5"',
    'notes = """',
    '[projects."/a"]',
    '"""',
    '',
    '[projects."/a"]',
    'trust_level = "trusted"',
    'extra = [',
    '  [1, 2],',
    ']',
    '',
    '[other]',
    'x = 1',
    '',
  ].join('\n');
  const b = codexBlock(raw, '/a')!;
  assert.ok(b);
  assert.equal(raw.slice(0, b.start).split('\n').length, 6, 'the real header, not the one in the string');
  assert.match(b.block, /trust_level[\s\S]*\[1, 2\],\n\]/, 'the array stays in the block');
  assert.ok(raw.slice(b.end).startsWith('[other]'));
});

test('codexBlock: a one-line string holding triple quotes does not open a multi-line string', () => {
  const raw = ['x = \'"""\'', 'y = "a\\"""b"', '', '[projects."/a"]', 'trust_level = "trusted"', '', '[other]', ''].join('\n');
  const b = codexBlock(raw, '/a')!;
  assert.ok(b, 'header found');
  assert.ok(raw.slice(b.end).startsWith('[other]'));
});

test('redact: no quadratic backtracking on long runs, secrets still caught', () => {
  for (const s of ['a-'.repeat(100_000), 'a.'.repeat(100_000)]) {
    const t = Date.now();
    redact(s);
    assert.ok(Date.now() - t < 1500, 'linear time');
  }
  assert.equal(redact('db-password: hunter2x'), 'db-password: ‹redacted›');
  assert.equal(redact('https://u:pa55word@h.io'), 'https://u:‹redacted›@h.io');
});

test('replaceFile keeps a symlink and its target mode; tildify needs a path boundary', () => {
  const real = path.join(home, 'dot', 'real.json');
  w(real, 'old');
  fs.chmodSync(real, 0o640);
  const link = path.join(home, 'link.json');
  fs.symlinkSync(real, link);
  replaceFile(link, 'new');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(real, 'utf8'), 'new');
  assert.equal(fs.statSync(real).mode & 0o777, 0o640);
  assert.deepEqual(fs.readdirSync(path.dirname(real)), ['real.json'], 'no temp file left');
  assert.throws(() => replaceFile(link, 'x', undefined, 'refuse'), /is a link/);
  assert.equal(fs.readFileSync(real, 'utf8'), 'new', 'refused: target untouched');
  assert.equal(tildify(home + 'x/y'), home + 'x/y');
  assert.equal(tildify(path.join(home, 'y')), '~/y');
});

test('codexEntries: a [[skills.config]] line inside a multi-line string or array is not an entry', () => {
  const raw = [
    'notes = """',
    '[[skills.config]]',
    'enabled = false',
    '"""',
    'list = [',
    '  [1],',
    ']',
    '',
    '[[skills.config]]',
    'path = "/s/a/SKILL.md"',
    'enabled = false',
    '',
  ].join('\n');
  const es = sk.codexEntries(raw);
  assert.equal(es.length, 1);
  assert.equal(es[0]!.path, '/s/a/SKILL.md');
  assert.equal(es[0]!.enabled, false);
  assert.ok(raw.slice(es[0]!.start).startsWith('[[skills.config]]\npath'));
});

test('adapters: symlinked Claude memory dir is followed (symlinked .md inside refused); Copilot links are ignored', async () => {
  const syncedMem = path.join(home, 'SyncedMemory');
  w(path.join(syncedMem, 'note.md'), '---\ndescription: synced memory\n---\nsynced note\n');
  w(path.join(home, 'private.txt'), 'top secret\n');
  fs.symlinkSync(path.join(home, 'private.txt'), path.join(syncedMem, 'leak.md'));
  const encProj = proj.replace(/[^a-zA-Z0-9]/g, '-');
  fs.symlinkSync(syncedMem, path.join(home, '.claude', 'projects', encProj, 'memory'));

  // Copilot: a symlinked session folder and a real session with symlinked events.jsonl
  const fakeCopilot = path.join(home, 'FakeCopilot');
  w(path.join(fakeCopilot, 'workspace.yaml'), `cwd: ${proj}\nsummary: linked dir\n`);
  fs.mkdirSync(path.join(home, '.copilot', 'session-state'), { recursive: true });
  fs.symlinkSync(fakeCopilot, path.join(home, '.copilot', 'session-state', 'cop-link-dir'));

  const realCop = path.join(home, '.copilot', 'session-state', 'cop-link-ev');
  w(path.join(realCop, 'workspace.yaml'), `cwd: ${proj}\nsummary: real dir\n`);
  w(path.join(home, 'secret-events.jsonl'), JSON.stringify({ type: 'user.message', timestamp: '2026-11-20T10:00:00Z', data: { content: 'secret copilot prompt' } }) + '\n');
  fs.symlinkSync(path.join(home, 'secret-events.jsonl'), path.join(realCop, 'events.jsonl'));

  const p = (await scanAll()).projects.find((x) => x.path === proj)!;
  assert.deepEqual(p.memory.map((m) => m.name), ['note.md'], 'symlinked memory/ dir followed; symlinked .md inside refused');
  assert.ok(!p.sessions.some((s) => s.id === 'cop-link-dir'), 'symlinked Copilot session dir is ignored');
  const cop = p.sessions.find((s) => s.id === 'cop-link-ev');
  assert.ok(cop, 'real Copilot session dir still read');
  assert.equal(cop.userMessages, 0, 'symlinked events.jsonl is not read');
  assert.equal(cop.file, undefined);
});

test('Start empty (resolveNewDir): preserves trailing spaces and quotes on known projects, unquotes pasted paths', async () => {
  const { resolveNewDir } = await import('../src/server.ts');
  const trailing = path.join(home, 'Work', 'trailing ');
  const quoted = path.join(home, 'Work', '"quoted"');
  const normal = path.join(home, 'Work', 'plain');
  for (const d of [trailing, quoted, normal]) fs.mkdirSync(d, { recursive: true });

  const mk = (id: string, pth: string): any => ({ id, path: pth, name: path.basename(pth), exists: true });
  const projects = [mk('id-space', trailing), mk('id-quote', quoted), mk('id-plain', normal)];

  assert.equal(resolveNewDir({ id: 'id-space' }, projects).dir, trailing, 'trailing space preserved verbatim');
  assert.equal(resolveNewDir({ id: 'id-quote' }, projects).dir, quoted, 'quotes in folder name preserved verbatim');
  assert.equal(resolveNewDir({ path: `"${normal}"` }, projects).dir, normal, 'manual pasted path still unquoted');
  assert.throws(() => resolveNewDir({ id: 'missing' }, projects), /unknown project/);

  // Ensure the Start empty chooser in ui/app.js sends project id rather than raw path
  const ui = fs.readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');
  assert.match(ui, /if \(b\.dataset\.mode === 'new'\) return launch\(\{ action: 'new', id: ho\.p\.id, tool, where \}/);
});
