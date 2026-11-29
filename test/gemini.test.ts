// Gemini CLI adapter: projects.json mapping, append-only JSONL with $set/$rewindTo, legacy .json, tokens.
// HOME must be set before importing the scanner (util.ts reads os.homedir() at load).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-gemini-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');
process.env.AIRECALL_NO_INDEX = '1';
delete process.env.GEMINI_CLI_HOME;

const proj = path.join(home, 'Work', 'mono', 'services', 'billing'); // deep monorepo subpath
const legacyProj = path.join(home, 'Work', 'old-app');
fs.mkdirSync(proj, { recursive: true });
fs.mkdirSync(legacyProj, { recursive: true });
const g = path.join(home, '.gemini');
const w = (rel: string, body: string) => {
  const f = path.join(g, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
};
const jsonl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const SID = '0f3c9a1e-1111-4222-8333-444455556666';

w('projects.json', JSON.stringify({ projects: { [proj]: 'billing' } }));
w('tmp/billing/.project_root', proj);
w(
  'tmp/billing/chats/session-2026-11-20T10-00-0f3c9a1e.jsonl',
  jsonl([
    { sessionId: SID, projectHash: 'x', startTime: '2026-11-20T10:00:00Z', lastUpdated: '2026-11-20T10:00:00Z', kind: 'main' },
    { id: 'u1', timestamp: '2026-11-20T10:00:01Z', type: 'user', content: [{ text: 'add invoice export to CSV' }] },
    { id: 'g1', timestamp: '2026-11-20T10:01:00Z', type: 'gemini', model: 'gemini-3-pro', content: 'Draft one', toolCalls: [{ id: 't1', name: 'write_file' }], tokens: { input: 1000, output: 200, cached: 600, thoughts: 50, total: 1850 } },
    { id: 'u2', timestamp: '2026-11-20T10:02:00Z', type: 'user', content: 'actually use semicolons' },
    { id: 'g2', timestamp: '2026-11-20T10:03:00Z', type: 'gemini', model: 'gemini-3-pro', content: 'Rewound reply', tokens: { input: 10, output: 10, cached: 0, total: 20 } },
    { $rewindTo: 'u2' }, // user rewound: u2 and g2 are gone
    { id: 'u3', timestamp: '2026-11-20T10:05:00Z', type: 'user', content: '/stats' }, // slash command, not a prompt
    { id: 'g3', timestamp: '2026-11-20T10:06:00Z', type: 'gemini', model: 'gemini-3-pro', content: [{ text: 'thinking…', thought: true }, { text: 'CSV export is done.\n\nShould it include refunds?' }] },
    { $set: { summary: 'Invoice CSV export', lastUpdated: '2026-11-20T10:06:30Z' } },
  ]),
);
// subagent chat in a nested folder: ignored
w('tmp/billing/chats/' + SID + '/abc.jsonl', jsonl([{ sessionId: 'sub-1', kind: 'subagent' }]));
// legacy full-record .json, mapped through the .project_root marker only
w('tmp/old-app/.project_root', legacyProj);
w(
  'tmp/old-app/chats/session-2026-10-01T09-00-aaaa1111.json',
  JSON.stringify({ sessionId: 'aaaa1111-2222-4333-8444-555566667777', projectHash: 'y', startTime: '2026-10-01T09:00:00Z', lastUpdated: '2026-10-01T09:30:00Z', messages: [
    { id: 'a', timestamp: '2026-10-01T09:00:00Z', type: 'user', content: 'fix the login bug' },
    { id: 'b', timestamp: '2026-10-01T09:10:00Z', type: 'gemini', content: 'Fixed.' },
  ] }),
);
// unmappable legacy sha256 dir: skipped
w('tmp/' + 'a'.repeat(64) + '/chats/session-x.json', JSON.stringify({ sessionId: 'zzz', messages: [] }));

const { scanAll } = await import('../src/scan.ts');
const { resumeCommand } = await import('../src/resume.ts');

test('gemini: sessions mapped to project paths, rewinds and $set applied, tokens split', async () => {
  const { projects } = await scanAll();
  const p = projects.find((x) => x.path === proj);
  assert.ok(p, 'monorepo subpath found');
  assert.deepEqual(p.tools, ['gemini']);
  assert.equal(p.sessions.length, 1, 'subagent chat not counted');
  const s = p.sessions[0]!;
  assert.equal(s.id, SID);
  assert.equal(s.title, 'Invoice CSV export');
  assert.equal(s.userMessages, 1, 'rewound prompt and slash command dropped');
  assert.equal(s.assistantMessages, 2);
  assert.equal(s.toolCalls, 1);
  assert.equal(s.lastPrompt, 'add invoice export to CSV');
  assert.match(s.lastReply ?? '', /Should it include refunds\?$/);
  assert.doesNotMatch(s.lastReply ?? '', /thinking/);
  // input excludes cached; thoughts count as output; the rewound reply's tokens are gone
  assert.deepEqual({ ...s.tokens }, { input: 400, output: 250, cacheRead: 600, cacheWrite: 0 });
  assert.equal(resumeCommand(p.path, s.tool, s.id, 'darwin'), `cd '${proj}' && gemini --resume ${SID}`);
});

test('gemini: legacy .json sessions via .project_root; sha256 dirs skipped', async () => {
  const { projects } = await scanAll();
  const p = projects.find((x) => x.path === legacyProj);
  assert.ok(p);
  assert.equal(p.sessions[0]!.title, 'fix the login bug');
  assert.ok(!projects.some((x) => x.sessions.some((s) => s.id === 'zzz')));
});
