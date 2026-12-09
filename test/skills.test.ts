// Skills: session usage (Claude listing, Skill tool, typed /commands; SKILL.md reads for any tool),
// the cross-tool inventory, each tool's on/off setting, and remove (moved, never deleted).
// HOME must be set before importing the scanner (util.ts reads os.homedir() at load).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-skills-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');
// fake CLIs on PATH, so their tools count as installed
const bin = path.join(home, 'bin');
fs.mkdirSync(bin);
for (const b of ['claude', 'codex', 'gemini', 'opencode', 'copilot']) fs.writeFileSync(path.join(bin, b), '#!/bin/sh\n', { mode: 0o755 });
process.env.PATH = bin;

const w = (rel: string, body: string) => {
  const f = path.isAbsolute(rel) ? rel : path.join(home, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
};
const jsonl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const T0 = Date.parse('2026-11-20T10:00:00Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

const proj = path.join(home, 'Work', 'app');
fs.mkdirSync(proj, { recursive: true });
const skill = (dir: string, name: string, desc: string) => w(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n# ${name}\n`);
skill(path.join(home, '.claude', 'skills'), 'alpha', 'Alpha helps');
skill(path.join(home, '.agents', 'skills'), 'lint', 'Lints things');
skill(path.join(proj, '.claude', 'skills'), 'deploy', 'Deploys the app');

w(
  `.claude/projects/${proj.replace(/[^a-zA-Z0-9]/g, '-')}/s1.jsonl`,
  jsonl([
    { type: 'attachment', cwd: proj, timestamp: at(0), attachment: { type: 'skill_listing', isInitial: true, skillCount: 4, names: ['alpha', 'plug:beta', 'review', 'deploy'], content: '- alpha: Alpha helps\n- plug:beta: Beta from a plugin\n- review: Reviews code\n- deploy: Deploys the app' } },
    { type: 'attachment', cwd: proj, timestamp: at(1), attachment: { type: 'skill_listing', isInitial: false, skillCount: 1, names: ['gamma'], content: '- gamma: Added later' } },
    { type: 'user', cwd: proj, timestamp: at(2), message: { role: 'user', content: '<command-name>/review</command-name>\n<command-message>review</command-message>\n<command-args></command-args>' } },
    { type: 'user', cwd: proj, timestamp: at(3), message: { role: 'user', content: '<command-name>/model</command-name>' } },
    { type: 'user', cwd: proj, timestamp: at(4), message: { role: 'user', content: '<command-name>/beta</command-name>' } },
    { type: 'assistant', cwd: proj, timestamp: at(5), message: { id: 'm1', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'alpha' } }], usage: { input_tokens: 10, output_tokens: 5 } } },
    { type: 'assistant', cwd: proj, timestamp: at(6), message: { id: 'm2', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 't2', name: 'Skill', input: { skill: 'alpha' } }], usage: { input_tokens: 10, output_tokens: 5 } } },
  ]),
);

const { scanAll } = await import('../src/scan.ts');
const { ToolTracker } = await import('../src/util.ts');
const sk = await import('../src/skills.ts');

/** Enough sessions on disk for "never used" to mean something (the fixture alone has too few). */
const withHistory = <P extends { sessions: object[] }>(projects: P[]): P[] => {
  for (let i = 0; i < sk.MIN_SESSIONS; i++) projects[0]!.sessions.push({ tool: 'codex', id: `filler-${i}`, start: T0 });
  return projects;
};

test('Claude session: offered skills, agent calls, /commands you typed', async () => {
  const scan = await scanAll();
  const p = scan.projects.find((x) => x.path === proj)!;
  const s = p.sessions.find((x) => x.id === 's1')!;
  assert.equal(s.skills?.offered, 5); // initial list + one added later
  assert.ok((s.skills?.listTokens ?? 0) > 10);
  assert.deepEqual(s.skills?.used.alpha, { agent: 2, you: 0, last: T0 + 6000 });
  assert.equal(s.skills?.used.review?.you, 1);
  assert.equal(s.skills?.used['plug:beta']?.you, 1, '/beta matches the plugin skill plug:beta');
  assert.equal(s.skills?.used.model, undefined, '/model is a built-in command, not a skill');
});

test('any tool: a skill tool call or a SKILL.md read counts as use (POSIX and Windows paths)', () => {
  const t = new ToolTracker();
  t.start('1', 'exec_command', T0, { cmd: 'cat ~/.agents/skills/lint/SKILL.md' });
  t.start('2', 'read_file', T0, { path: 'C:\\Users\\me\\.gemini\\skills\\lint\\SKILL.md' });
  t.start('3', 'activate_skill', T0, { name: 'pdf' });
  t.start('4', 'read_file', T0, { path: '/x/skills/../SKILL.md' });
  // writing, editing or a script that only names a SKILL.md is not using the skill
  t.start('5', 'Write', T0, { file_path: '/h/.claude/skills/made/SKILL.md', content: '---' });
  t.start('6', 'Edit', T0, { file_path: '/h/.claude/skills/made/SKILL.md', old_string: 'a', new_string: 'b' });
  t.start('7', 'Bash', T0, { command: "python3 - <<'EOF'\nopen('/h/.claude/skills/made/SKILL.md','w')\nEOF" });
  t.start('8', 'Bash', T0, { command: 'cat > /h/.claude/skills/made/SKILL.md <<EOF\nx\nEOF' });
  t.start('9', 'Read', T0, { file_path: '/h/notes.md', note: 'see skills/made/SKILL.md' });
  t.start('10', 'shell', T0, { command: ['bash', '-lc', "sed -n '1,80p' /h/.codex/skills/pdf/SKILL.md"] });
  const r = t.result().skills!;
  assert.equal(r.used.lint?.agent, 2);
  assert.equal(r.used.pdf?.agent, 2, 'activate_skill, then a sed of its SKILL.md');
  assert.deepEqual(Object.keys(r.used).sort(), ['lint', 'pdf']);
});

test('saved index keeps skill counts, not the offered names', async () => {
  await scanAll();
  const stored = JSON.parse(fs.readFileSync(path.join(home, '.airecall', 'sessions.json'), 'utf8'));
  const e = Object.values<any>(stored.sessions).find((x) => x.session.id === 's1');
  assert.equal(e.session.skills.used.alpha.agent, 2);
  assert.equal(e.session.skills.offered, 5);
  assert.equal(e.session.skills.names, undefined);
});

test('inventory: shared folders list every tool that reads them; built-ins come from the listing', async () => {
  const scan = await scanAll();
  const inv = sk.skillInventory(scan.projects);
  const alpha = inv.skills.find((r) => r.name === 'alpha')!;
  assert.equal(alpha.origin, 'user');
  assert.deepEqual(alpha.tools.map((t) => t.tool).sort(), ['claude', 'copilot-cli', 'opencode']); // ~/.claude/skills; kimi/vscode not installed
  assert.equal(alpha.agent, 2);
  const lint = inv.skills.find((r) => r.name === 'lint')!;
  assert.deepEqual(lint.tools.map((t) => t.tool).sort(), ['codex', 'copilot-cli', 'gemini', 'opencode']);
  const review = inv.skills.find((r) => r.name === 'review')!;
  assert.equal(review.origin, 'built-in');
  assert.equal(review.description, 'Reviews code');
  assert.equal(review.removable, false);
  const deploy = inv.skills.find((r) => r.name === 'deploy')!;
  assert.equal(deploy.origin, 'project');
  assert.equal(deploy.offeredIn, 1);
});

test('turn skills off and on, per tool, in the documented setting', async () => {
  const scan = await scanAll();
  w('.claude/settings.json', JSON.stringify({ model: 'opus', enabledPlugins: { 'x@y': true } }, null, 2));
  w('.codex/config.toml', 'model = "gpt-5"\n\n[tools]\nweb = true\n');
  let inv = sk.skillInventory(scan.projects);
  const id = (n: string) => inv.skills.find((r) => r.name === n)!.id;
  const mode = (n: string, tool: string) => inv.skills.find((r) => r.name === n)!.tools.find((t) => t.tool === tool)!.mode;

  // Claude Code: skillOverrides in ~/.claude/settings.json, other keys kept
  sk.setSkillMode(inv, id('alpha'), 'claude', 'name-only');
  let cs = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(cs, { model: 'opus', enabledPlugins: { 'x@y': true }, skillOverrides: { alpha: 'name-only' } });
  inv = sk.skillInventory(scan.projects);
  assert.equal(mode('alpha', 'claude'), 'name-only');
  sk.setSkillMode(inv, id('alpha'), 'claude', 'on');
  cs = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(cs.skillOverrides, {});

  // Codex: a [[skills.config]] entry with the SKILL.md path; on removes it, the rest of the file stays
  inv = sk.skillInventory(scan.projects);
  sk.setSkillMode(inv, id('lint'), 'codex', 'off');
  const toml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
  assert.match(toml, /\[\[skills\.config\]\]\npath = ".*lint[\\/]+SKILL\.md"\nenabled = false\n$/);
  assert.match(toml, /^model = "gpt-5"\n\n\[tools\]\nweb = true\n/);
  inv = sk.skillInventory(scan.projects);
  assert.equal(mode('lint', 'codex'), 'off');
  sk.setSkillMode(inv, id('lint'), 'codex', 'on');
  assert.equal(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), 'model = "gpt-5"\n\n[tools]\nweb = true\n');

  // Gemini: name in skills.disabled; OpenCode: permission.skill.<name> = deny
  inv = sk.skillInventory(scan.projects);
  sk.setSkillMode(inv, id('lint'), 'gemini', 'off');
  sk.setSkillMode(inv, id('lint'), 'opencode', 'off');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8')), { skills: { disabled: ['lint'] } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), 'utf8')), { permission: { skill: { lint: 'deny' } } });
  inv = sk.skillInventory(scan.projects);
  assert.equal(mode('lint', 'gemini'), 'off');
  assert.equal(mode('lint', 'opencode'), 'off');
  sk.setSkillMode(inv, id('lint'), 'gemini', 'on');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8')), { skills: { disabled: [] } });

  // only Claude Code has the in-between modes
  assert.throws(() => sk.setSkillMode(inv, id('lint'), 'gemini', 'name-only'), /bad mode/);
});

test('a project view writes the project settings (Claude Code: .claude/settings.local.json)', async () => {
  const scan = await scanAll();
  const p = scan.projects.find((x) => x.path === proj)!;
  const inv = sk.skillInventory(scan.projects, p);
  const alpha = inv.skills.find((r) => r.name === 'alpha')!;
  assert.equal(alpha.tools.find((t) => t.tool === 'claude')!.writes, 'project');
  sk.setSkillMode(inv, alpha.id, 'claude', 'off', p);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(proj, '.claude', 'settings.local.json'), 'utf8')), { skillOverrides: { alpha: 'off' } });
  assert.equal(sk.skillInventory(scan.projects, p).skills.find((r) => r.name === 'alpha')!.tools.find((t) => t.tool === 'claude')!.from, 'project');
});

test('refuses to rewrite a settings file with comments', async () => {
  const scan = await scanAll();
  w('.copilot/settings.json', '{\n  // my settings\n  "theme": "dark"\n}\n');
  const inv = sk.skillInventory(scan.projects);
  const lint = inv.skills.find((r) => r.name === 'lint')!;
  assert.throws(() => sk.setSkillMode(inv, lint.id, 'copilot-cli', 'off'), /not plain JSON/);
  assert.equal(fs.readFileSync(path.join(home, '.copilot', 'settings.json'), 'utf8'), '{\n  // my settings\n  "theme": "dark"\n}\n');
});

test('remove moves the folder to ~/.airecall/removed-skills and refuses built-ins', async () => {
  const scan = await scanAll();
  const inv = sk.skillInventory(scan.projects);
  assert.throws(() => sk.removeSkill(inv, inv.skills.find((r) => r.name === 'review')!.id), /cannot be removed/);
  const lint = inv.skills.find((r) => r.name === 'lint')!;
  const res = sk.removeSkill(inv, lint.id);
  assert.match(res.message, /read by .*Codex/);
  assert.equal(fs.existsSync(path.join(home, '.agents', 'skills', 'lint')), false);
  const bin = path.join(home, '.airecall', 'removed-skills');
  const [moved] = fs.readdirSync(bin);
  assert.ok(fs.existsSync(path.join(bin, moved!, 'lint', 'SKILL.md')));
  assert.match(fs.readFileSync(path.join(bin, moved!, 'RESTORE.txt'), 'utf8'), /\.agents[\\/]skills/);
});

test('tools.json skill specs are strictly checked', async () => {
  const { TOOLS } = await import('../src/tools.ts');
  for (const [id, t] of Object.entries(TOOLS)) {
    if (!t.skills) continue;
    for (const u of t.skills.user) assert.match(u, /^~\//, id);
    for (const p of t.skills.project) assert.doesNotMatch(p, /^[~/]|\.\./, id);
  }
  assert.equal(TOOLS.claude!.skills!.off!.key, 'skillOverrides');
});

test('flags: plugin updates and deprecation from the local marketplace copy, legacy commands, author notes', async () => {
  const plugins = path.join(home, '.claude', 'plugins');
  const inst = (id: string, version: string) => {
    const [name, mkt] = id.split('@') as [string, string];
    const dir = path.join(plugins, 'cache', mkt, name, version);
    skill(path.join(dir, 'skills'), `${name}-s`, `From ${name}`);
    return { scope: 'user', installPath: dir, version, installedAt: '2026-01-01T00:00:00.000Z' };
  };
  const pk = inst('pk@mk', '1.0.0');
  w(path.join(pk.installPath, 'hooks', 'hooks.json'), '{}');
  w(
    '.claude/plugins/installed_plugins.json',
    JSON.stringify({ version: 2, plugins: { 'pk@mk': [pk], 'gone@mk': [inst('gone@mk', '2.0.0')], 'orphan@nomk': [inst('orphan@nomk', '1.0.0')], 'bad@mk': [inst('bad@mk', '1.0.0')] } }),
  );
  const mk = path.join(plugins, 'marketplaces', 'mk');
  w('.claude/plugins/known_marketplaces.json', JSON.stringify({ mk: { source: { source: 'github', repo: 'x/mk' }, installLocation: mk, lastUpdated: '2026-11-30T00:00:00.000Z' } }));
  w(path.join(mk, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'mk', plugins: [{ name: 'pk', source: './plugins/pk' }, { name: 'bad', version: '1.0.0', source: './plugins/bad' }] }));
  w(path.join(mk, 'plugins', 'pk', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'pk', version: '1.2.0' }));
  w('.claude/plugins/blocklist.json', JSON.stringify({ plugins: [{ plugin: 'bad@mk', reason: 'security', text: 'leaks tokens' }] }));
  w('.claude/commands/old.md', '---\ndescription: An old command\n---\nDo it.\n');
  w('.claude/skills/legacy/SKILL.md', '---\nname: legacy\ndescription: Old helper\ndeprecated: use alpha instead\n---\n');

  const scan = await scanAll();
  const inv = sk.skillInventory(withHistory(scan.projects));
  const row = (n: string) => inv.skills.find((r) => r.name === n)!;
  const kinds = (n: string, k: string) => row(n).flags.filter((f) => f.kind === k);

  const up = kinds('pk:pk-s', 'update');
  assert.equal(up.length, 1);
  assert.match(up[0]!.text, /1\.0\.0 → 1\.2\.0 \(marketplace copy from 2026-11-30\)/);
  assert.equal(up[0]!.cmd, 'claude plugin update pk@mk --scope user');
  // its plugin has hooks: they run in every session, so the skill is in use even if never loaded
  assert.match(row('pk:pk-s').active ?? '', /hooks run in every Claude Code session/);
  assert.equal(kinds('pk:pk-s', 'remove').length, 0, 'always on: not a removal candidate');
  assert.match(kinds('gone:gone-s', 'remove')[0]?.text ?? '', /Never used/, 'a plugin without hooks is judged by its skill use');
  assert.match(kinds('gone:gone-s', 'deprecated')[0]!.text, /No longer listed in the mk marketplace/);
  assert.match(kinds('orphan:orphan-s', 'deprecated')[0]!.text, /marketplace "nomk" is no longer added/);
  assert.match(kinds('bad:bad-s', 'deprecated')[0]!.text, /blocklist: security: leaks tokens/);
  assert.equal(kinds('bad:bad-s', 'update').length, 0, 'same version: nothing to update');
  assert.match(kinds('old', 'deprecated')[0]!.text, /legacy command/);
  assert.match(kinds('legacy', 'deprecated')[0]!.text, /Marked deprecated by its author: use alpha instead/);
  assert.equal(kinds('alpha', 'deprecated').length, 0);
  assert.ok(inv.sessions >= 1 && inv.since, 'says which sessions usage covers');
});

test('flags: removal candidates (unused for a while, duplicates, broken links), never fresh or used skills', async () => {
  skill(path.join(home, '.claude', 'skills'), 'stale', 'Not touched for ages');
  const old = new Date(Date.now() - 60 * 86_400_000);
  fs.utimesSync(path.join(home, '.claude', 'skills', 'stale', 'SKILL.md'), old, old);
  skill(path.join(home, '.claude', 'skills'), 'fresh', 'Added today');
  skill(path.join(home, '.copilot', 'skills'), 'twin', 'Two copies'); // Copilot CLI reads both folders
  skill(path.join(home, '.agents', 'skills'), 'twin', 'Two copies');
  let linked = true;
  try {
    fs.symlinkSync(path.join(home, 'nowhere', 'ghost'), path.join(home, '.claude', 'skills', 'ghost'));
  } catch {
    linked = false; // no symlink rights (Windows without developer mode)
  }
  const removeText = (r: { flags: { kind: string; text: string }[] }) => r.flags.filter((f) => f.kind === 'remove').map((f) => f.text).join(' | ');
  // a few sessions on disk prove nothing: no "never used" suggestions, and the inventory says why
  const thin = sk.skillInventory((await scanAll()).projects);
  assert.equal(thin.thin, true);
  assert.equal(removeText(thin.skills.find((r) => r.name === 'stale')!), '', 'too little history to call it unused');

  const scan = await scanAll();
  const inv = sk.skillInventory(withHistory(scan.projects));
  assert.equal(inv.thin, false);
  const row = (n: string, p?: string) => inv.skills.find((r) => r.name === n && (!p || r.path?.includes(p)))!;

  assert.match(removeText(row('stale')), /^Never used/);
  assert.equal(removeText(row('fresh')), '', 'too new to judge');
  assert.doesNotMatch(removeText(row('alpha')), /Never used/);
  // only the copy no tool needs: Copilot CLI reads both, but other tools read only ~/.agents/skills
  assert.match(removeText(row('twin', '.copilot')), /^Duplicate of ~\/\.agents\/skills\/twin: Copilot CLI reads both copies/);
  assert.equal(removeText(row('twin', '.agents')), '', 'some tool reads only this copy: keep it');
  if (linked) {
    const g = row('ghost');
    assert.ok(g.broken && g.removable);
    assert.equal(g.listTokens, 0);
    assert.match(removeText(g), /Broken link .*nowhere.*ghost/);
    const res = sk.removeSkill(inv, g.id);
    assert.match(res.message, /Moved to/);
    assert.equal(fs.lstatSync(path.join(home, '.claude', 'skills', 'ghost'), { throwIfNoEntry: false }), undefined);
  }
});

test('version compare and reading a git HEAD without git', () => {
  assert.equal(sk.newerVersion('1.10.0', '1.9.9'), true);
  assert.equal(sk.newerVersion('1.0.0', '1.0.0'), false);
  assert.equal(sk.newerVersion('1.0.0', '2.0.0'), false);
  assert.equal(sk.newerVersion('abc1234', 'def5678'), true);
  const repo = path.join(home, 'repo');
  const sha = 'a'.repeat(40);
  w(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  w(path.join(repo, '.git', 'packed-refs'), `# pack-refs\n${sha} refs/heads/main\n`);
  assert.equal(sk.gitHeadSha(repo), sha);
  w(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/../../../etc\n');
  assert.equal(sk.gitHeadSha(repo), undefined);
});

test("typed /commands from Claude's prompt history count, once, after the transcript is gone", async () => {
  const day = 86_400_000;
  w(
    '.claude/history.jsonl',
    jsonl([
      { display: '/review', timestamp: T0 + 2000, project: proj, sessionId: 's1' }, // its transcript is on disk: counted there
      { display: '/alpha', timestamp: T0 - 40 * day, project: proj, sessionId: 'gone-1' },
      { display: '/alpha fix the build', timestamp: T0 - 39 * day, project: proj, sessionId: 'gone-2' },
      { display: '/beta', timestamp: T0 - 38 * day, project: proj, sessionId: 'gone-2' }, // plug:beta, by its short name
      { display: '/model', timestamp: T0 - 38 * day, project: proj, sessionId: 'gone-2' }, // built-in, not a skill
      { display: 'plain prompt', timestamp: T0 - 41 * day, project: proj, sessionId: 'gone-1' },
    ]),
  );
  const scan = await scanAll();
  const inv = sk.skillInventory(scan.projects);
  const row = (n: string) => inv.skills.find((r) => r.name === n)!;
  assert.equal(row('review').you, 1, 'the transcript already counted it');
  assert.equal(row('alpha').you, 2);
  assert.equal(row('alpha').agent, 2);
  assert.equal(row('alpha').sessions, 3, 's1 plus two sessions known only from history');
  assert.equal(row('plug:beta').you, 2);
  assert.equal(inv.skills.find((r) => r.name === 'model'), undefined);
  assert.equal(inv.typedSince, T0 - 41 * day);
  fs.rmSync(path.join(home, '.claude', 'history.jsonl'));
});

test('always on: your status line runs a skill folder; skills Claude Code says were loaded count once', async () => {
  skill(path.join(home, '.claude', 'skills'), 'badge', 'Status line badge');
  w('.claude/settings.json', JSON.stringify({ statusLine: { type: 'command', command: 'bash "$HOME/.claude/skills/badge/hooks/line.sh"' }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node ~/.claude/skills/stale/stop.js' }] }] } }));
  assert.deepEqual(sk.settingsCommands({ statusLine: { command: 'sh ~/x/a.sh' } }), [{ kind: 'statusLine', cmd: `sh ${home}/x/a.sh` }]);
  w(
    `.claude/projects/${proj.replace(/[^a-zA-Z0-9]/g, '-')}/s2.jsonl`,
    jsonl([
      { type: 'user', cwd: proj, timestamp: at(100), message: { role: 'user', content: 'hi' } },
      { type: 'attachment', cwd: proj, timestamp: at(101), attachment: { type: 'invoked_skills', skills: [{ name: 'lint', path: 'userSettings:lint', content: '…' }, { name: 'lint', path: 'x', content: '…' }] } },
    ]),
  );
  const scan = await scanAll();
  const s2 = scan.projects.find((x) => x.path === proj)!.sessions.find((x) => x.id === 's2')!;
  assert.equal(s2.skills?.used.lint?.agent, 1, 'listed as loaded: one use');
  const inv = sk.skillInventory(withHistory(scan.projects));
  const row = (n: string) => inv.skills.find((r) => r.name === n && !r.projectPath)!;
  assert.match(row('badge').active ?? '', /status line/);
  assert.equal(row('badge').flags.filter((f) => f.kind === 'remove').length, 0);
  assert.match(row('stale').active ?? '', /Stop hook/);
  fs.rmSync(path.join(home, '.claude', 'settings.json'));
  fs.rmSync(path.join(home, '.claude', 'projects', proj.replace(/[^a-zA-Z0-9]/g, '-'), 's2.jsonl'));
});

test('always on: a status line wrapper script that runs a skill folder counts too (one level, no links)', async () => {
  skill(path.join(home, '.claude', 'skills'), 'badge', 'Status line badge');
  w('.claude/statusline.sh', '#!/bin/bash\ninput=$(cat)\nbadges=$(bash "$HOME/.claude/skills/badge/hooks/line.sh")\nprintf "%s" "$badges"\n');
  w('.claude/settings.json', JSON.stringify({ statusLine: { type: 'command', command: 'bash "$HOME/.claude/statusline.sh"', refreshInterval: 30 } }));
  const cmds = sk.settingsCommands(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')));
  assert.equal(cmds.length, 2);
  assert.equal(cmds[1]!.via, path.join(home, '.claude', 'statusline.sh'));
  let inv = sk.skillInventory(withHistory((await scanAll()).projects));
  const row = () => inv.skills.find((r) => r.name === 'badge' && !r.projectPath)!;
  assert.match(row().active ?? '', /status line \(through ~\/\.claude\/statusline\.sh\)/);
  // a link is not followed
  fs.renameSync(path.join(home, '.claude', 'statusline.sh'), path.join(home, 'real.sh'));
  fs.symlinkSync(path.join(home, 'real.sh'), path.join(home, '.claude', 'statusline.sh'));
  inv = sk.skillInventory(withHistory((await scanAll()).projects));
  assert.equal(row().active, undefined);
  for (const f of ['.claude/settings.json', '.claude/statusline.sh', 'real.sh']) fs.rmSync(path.join(home, f));
});
