// tools.json catalog validation and the handoff writer (airecall's only write into a project).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const { TOOLS, TOOL_IDS, startArgv, windowsLine, HANDOFF_PROMPT } = await import('../src/tools.ts');
const { writeHandoff } = await import('../src/handoff.ts');
const { resumeArgv } = await import('../src/resume.ts');

test('catalog: every shipped entry loaded, commands are plain words', () => {
  const raw = JSON.parse(fs.readFileSync(new URL('../tools.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(TOOLS).sort(), Object.keys(raw.tools).sort(), 'no entry was rejected');
  for (const t of Object.values(TOOLS)) {
    assert.match(t.home, /^https:\/\//);
    for (const argv of [t.start, t.resume?.('abc-1'), t.resume?.(), t.prompt?.('x')].filter(Boolean) as string[][])
      for (const w of argv) assert.match(w, /^[A-Za-z0-9._/:@ -]+$/, `${t.id}: ${w}`);
  }
  assert.ok(TOOL_IDS.includes('claude') && !TOOL_IDS.includes('crush'), 'discover-only tools are not "read" tools');
  assert.deepEqual(resumeArgv('gemini', 'abc'), ['gemini', '--resume', 'abc']);
  assert.deepEqual(startArgv('gemini', HANDOFF_PROMPT), ['gemini', '-i', HANDOFF_PROMPT]);
  assert.deepEqual(startArgv('kimi', HANDOFF_PROMPT), ['kimi'], 'no prompt flag: plain start');
  assert.equal(startArgv('cline'), undefined, 'editor extensions have no terminal start');
  assert.equal(startArgv('claude', 'say "hi"; rm -rf ~'), undefined, 'prompts must be plain words');
});

test('windowsLine: only plain words reach cmd.exe/PowerShell', () => {
  assert.equal(windowsLine(['claude', HANDOFF_PROMPT]), `claude "${HANDOFF_PROMPT}"`);
  for (const bad of ['a&b', 'a|b', '%PATH%', 'a^b', 'a"b', "a'b", 'a;b', 'a<b', '$(x)']) assert.equal(windowsLine(['claude', bad]), undefined, bad);
});

test('handoff: writes .airecall/HANDOFF.md + .gitignore, refuses a symlinked .airecall', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-ho-')));
  assert.equal(writeHandoff(dir, '# hi\n'), '.airecall/HANDOFF.md');
  assert.equal(fs.readFileSync(path.join(dir, '.airecall', 'HANDOFF.md'), 'utf8'), '# hi\n');
  assert.equal(fs.readFileSync(path.join(dir, '.airecall', '.gitignore'), 'utf8'), '*\n');
  writeHandoff(dir, '# again\n'); // rewrites in place
  assert.equal(fs.readFileSync(path.join(dir, '.airecall', 'HANDOFF.md'), 'utf8'), '# again\n');

  // a planted HANDOFF.md symlink is replaced, its target untouched
  const victim = path.join(dir, 'victim.txt');
  fs.writeFileSync(victim, 'keep');
  fs.rmSync(path.join(dir, '.airecall', 'HANDOFF.md'));
  fs.symlinkSync(victim, path.join(dir, '.airecall', 'HANDOFF.md'));
  writeHandoff(dir, '# safe\n');
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
  assert.ok(!fs.lstatSync(path.join(dir, '.airecall', 'HANDOFF.md')).isSymbolicLink());

  // .airecall itself a symlink: refuse
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-ho2-')));
  const target = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-ho3-')));
  fs.symlinkSync(target, path.join(other, '.airecall'));
  assert.throws(() => writeHandoff(other, 'x'), /not a plain folder/);
  assert.deepEqual(fs.readdirSync(target), []);
});
