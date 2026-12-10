// Agent health (tools, MCP, issues, models/versions, alerts), timelines, export, timesheet, ask.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Project, Session } from '../src/types.ts';

const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-health-')));
process.env.AIRECALL_DATA = path.join(data, '.airecall');

const { Activity, ToolTracker, Turns, commitFrom } = await import('../src/util.ts');
const { computeAlerts, computeHealth, fingerprint, parseBudgets } = await import('../src/health.ts');
const { buildTrace, traceText } = await import('../src/trace.ts');
const { exportEvals, exportOtel } = await import('../src/export.ts');
const { ASK_PROMPT, buildHistory, makeRange, questionFile, timesheetText } = await import('../src/history.ts');
const { startArgv, windowsLine } = await import('../src/tools.ts');
const { syncStore } = await import('../src/store.ts');

const NOW = new Date(2026, 10, 30, 18).getTime(); // Mon 30 Nov 2026, local
const at = (d: number, h: number, m = 0, s = 0) => new Date(2026, 10, d, h, m, s).getTime();

function project(name: string, sessions: Session[], extra: Partial<Project> = {}): Project {
  return {
    id: name + '-id', path: '/w/' + name, name, exists: true, tools: ['claude'], lastActive: 0, firstSeen: 0,
    sessions, memory: [], prompts: [], promptCount: 0, todos: [], plans: [], instructions: [],
    totals: { costUSD: 0, inputTokens: 0, outputTokens: 0, sessions: 0 }, ...extra,
  };
}

test('ToolTracker: failures, denials, interruptions, loops, commits', () => {
  const t = new ToolTracker();
  t.start('a', 'Bash', at(1, 10), { command: 'npm test' });
  t.end('a', at(1, 10, 0, 5), true, 'Exit code 1\nFAIL checkout.test.ts: expected 429');
  t.start('b', 'Bash', at(1, 10, 1), { command: 'git push --force' });
  t.end('b', at(1, 10, 2), true, "The user doesn't want to proceed with this tool use.");
  t.start('c', 'Read', at(1, 10, 3), { file_path: '/x' });
  t.end('c', at(1, 10, 4), true, [{ type: 'text', text: '[Request interrupted by user for tool use]' }]);
  for (let i = 0; i < 6; i++) t.start('d' + i, 'Bash', at(1, 11, i), { command: 'npm test' });
  t.start('e', 'Bash', at(1, 12), { command: "git commit -am 'Fix it'" });
  t.end('e', at(1, 12, 0, 1), false, '[main 4f2c9a1] Fix it\n 1 file changed');
  t.end('nope', at(1, 12), true, 'unknown id is ignored');
  const r = t.result();
  assert.deepEqual({ ...r.toolStats!.Bash, ms: undefined, timed: undefined }, { calls: 9, errors: 1, denied: 1, ms: undefined, timed: undefined });
  assert.equal(r.toolStats!.Bash!.ms, 5000 + 60000 + 1000);
  assert.deepEqual(r.events!.map((e) => e.kind), ['tool', 'denied', 'interrupted']);
  assert.equal(r.events![0]!.text, 'exit 1: FAIL checkout.test.ts: expected 429');
  assert.equal(r.events![0]!.detail, 'npm test');
  assert.equal(r.maxRepeat?.count, 6, 'six identical calls in a row');
  assert.deepEqual(r.commits?.map((c) => [c.hash, c.branch, c.subject]), [['4f2c9a1', 'main', 'Fix it']]);
  // quiet commits: hash from git log, else the message
  assert.deepEqual(commitFrom('git commit -q -m "Ship" && git log --oneline -1', '2aae45c Ship\n'), { hash: '2aae45c', subject: 'Ship' });
  assert.deepEqual(commitFrom("git commit -q -F - <<'EOF'\nHistory by date range\n\nbody\nEOF", ''), { subject: 'History by date range' });
  assert.equal(commitFrom('git status', 'nothing'), undefined);
});

test('Activity and request timing', () => {
  const a = new Activity();
  for (const ts of [at(1, 9), at(1, 9, 10), at(1, 9, 20), at(1, 11), at(1, 11, 5)]) a.tick(ts);
  assert.deepEqual({ ...a.result() }, { '2026-11-01': 25 * 60_000 }, 'gaps over 15 minutes are not work time');
  const t = new Turns();
  t.onPrompt('first', at(1, 9), false);
  t.touch(at(1, 9, 2));
  t.onReply('done', at(1, 9, 3));
  t.onPrompt('second', at(1, 10), false);
  t.touch(at(1, 10, 0, 30));
  assert.deepEqual(t.result().turnMs, [3 * 60_000, 30_000]);
});

test('fingerprint: same failure with different numbers, paths and ids groups together', () => {
  assert.equal(fingerprint('exit 1: ENOENT /Users/a/x.ts line 12'), fingerprint('exit 2: ENOENT /Users/b/y.ts line 99'));
  assert.equal(fingerprint('commit 4f2c9a1b not found'), fingerprint('commit 99aa00bbcc not found'));
  assert.notEqual(fingerprint('connection refused'), fingerprint('permission denied'));
});

test('computeHealth: tools, MCP servers, issues, models, versions', () => {
  const s1: Session = {
    tool: 'claude', id: 's1', title: 'Rate limits', start: at(27, 10), end: at(27, 11), userMessages: 4, cliVersion: '2.1.333', models: ['claude-opus-5-5'],
    usageDaily: { '2026-11-27': { 'claude-opus-5-5': { input: 1e5, output: 8000, cacheRead: 0, cacheWrite: 0 } } },
    toolStats: { Bash: { calls: 10, errors: 4, denied: 1, ms: 20_000, timed: 10 }, mcp__redis__get: { calls: 2, errors: 2, denied: 0, ms: 4000, timed: 2 } },
    events: [
      { kind: 'tool', tool: 'Bash', text: 'exit 1: FAIL checkout.test.ts: expected 429, got 200', ts: at(27, 10, 5) },
      { kind: 'tool', tool: 'Bash', text: 'exit 1: FAIL checkout.test.ts: expected 430, got 201', ts: at(27, 10, 9) },
      { kind: 'tool', tool: 'mcp__redis__get', text: 'connection refused', ts: at(27, 10, 6) },
      { kind: 'api', text: 'API 529 overloaded_error', ts: at(27, 10, 7) },
    ],
    turnMs: [60_000, 120_000, 180_000],
  };
  const s2: Session = { tool: 'claude', id: 's2', start: at(5, 10), end: at(5, 11), userMessages: 2, cliVersion: '2.1.300', toolStats: { Bash: { calls: 5, errors: 0, denied: 0, ms: 0, timed: 0 } } };
  const p = project('shop', [s1, s2], { claudeConfig: { mcpServers: ['redis', 'github'], allowedTools: 0 } });
  const h = computeHealth([p], makeRange({ from: '2026-11-24', to: '2026-11-30' }, NOW) as any, {}, NOW);
  assert.equal(h.totals.sessions, 1, 'only sessions in the range');
  assert.equal(h.totals.toolErrors, 6);
  const bash = h.tools.find((x) => x.name === 'Bash')!;
  assert.equal(bash.errorRate, 0.4);
  assert.equal(bash.avgMs, 2000);
  assert.deepEqual(h.mcp.map((m) => [m.server, m.calls, m.errors, m.configuredIn]), [['redis', 2, 2, 1], ['github', 0, 0, 1]]);
  const top = h.issues[0]!;
  assert.equal(top.count, 2, 'two test failures with different numbers are one issue');
  assert.equal(top.title, 'exit 1: FAIL checkout.test.ts: expected 430, got 201', 'newest wording');
  assert.ok(h.issues.some((g) => g.kind === 'api' && g.title === 'API 529 overloaded_error'));
  assert.deepEqual(h.models.map((m) => m.key), ['claude-opus-5-5']);
  assert.equal(h.models[0]!.medianRequestMs, 120_000);
  assert.equal(h.versions[0]!.key, 'Claude Code 2.1.333');
  const all = computeHealth([p], undefined, {}, NOW);
  assert.deepEqual(all.versions.map((v) => v.key), ['Claude Code 2.1.333', 'Claude Code 2.1.300']);
});

test('alerts: budgets, spikes, loops, failing tools, API bursts', () => {
  assert.deepEqual(parseBudgets('day=20, week=100;month=300 junk=1'), { day: 20, week: 100, month: 300 });
  const day = (d: number, input: number) => ({ [`2026-11-${String(d).padStart(2, '0')}`]: { 'claude-opus-5-5': { input, output: 0, cacheRead: 0, cacheWrite: 0 } } });
  // claude-opus-5-5: $4 per million input tokens
  const quiet: Session = { tool: 'claude', id: 'q', start: at(23, 9), end: at(29, 9), usageDaily: Object.assign({}, ...[23, 24, 25, 26, 27, 28, 29].map((d) => day(d, 250_000))) };
  const busy: Session = {
    tool: 'claude', id: 'b', title: 'Loop', start: at(30, 9), end: at(30, 17), usageDaily: day(30, 5_000_000),
    maxRepeat: { tool: 'Bash', count: 7, detail: 'npm test' },
    toolStats: { WebFetch: { calls: 10, errors: 5, denied: 0, ms: 0, timed: 0 } },
    events: Array.from({ length: 5 }, (_, i) => ({ kind: 'api' as const, text: 'API 529 overloaded_error', ts: at(30, 12, i) })),
  };
  const alerts = computeAlerts([project('x', [quiet, busy])], { day: 15, week: 100 }, NOW);
  const kinds = alerts.map((a) => `${a.kind}:${a.level}`);
  assert.ok(kinds.includes('budget:over'), 'today $20 > $15');
  assert.ok(kinds.includes('spike:warn'), 'today 20× the 7-day average');
  assert.ok(kinds.includes('loop:warn'));
  assert.ok(kinds.includes('tool:warn'), 'WebFetch failed 50%');
  assert.ok(kinds.includes('api:warn'));
  assert.equal(computeAlerts([project('x', [quiet])], {}, NOW).length, 0, 'a quiet week has no alerts');
});

test('timeline: requests, model and tool spans, failures, denials, cost', async () => {
  const file = path.join(data, 't.jsonl');
  const iso = (ms: number) => new Date(ms).toISOString();
  const rows = [
    { type: 'user', timestamp: iso(at(27, 10)), message: { role: 'user', content: 'add rate limiting' } },
    { type: 'assistant', timestamp: iso(at(27, 10, 0, 4)), message: { id: 'm1', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }], usage: { input_tokens: 1e6, output_tokens: 0 } } },
    { type: 'user', timestamp: iso(at(27, 10, 0, 9)), message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'Exit code 1\nFAIL x' }] } },
    { type: 'assistant', timestamp: iso(at(27, 10, 0, 12)), message: { id: 'm2', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'git push -f' } }] } },
    { type: 'user', timestamp: iso(at(27, 10, 0, 13)), message: { content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: "The user doesn't want to proceed with this tool use." }] } },
    { type: 'assistant', timestamp: iso(at(27, 10, 0, 20)), message: { id: 'm3', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Done, tests pass. sk-ant-abcdefghijklmnopqrstuv' }] } },
    { type: 'user', timestamp: iso(at(27, 11)), message: { role: 'user', content: 'thanks' } },
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const s: Session = { tool: 'claude', id: 'sess-1', file, title: 'Rate limits' };
  const t = (await buildTrace(s))!;
  assert.equal(t.turns.length, 2);
  const [u] = t.turns;
  assert.equal(u!.prompt, 'add rate limiting');
  assert.deepEqual(u!.spans.map((x) => `${x.kind}:${x.name}:${x.error ? 'err' : x.denied ? 'den' : 'ok'}`), ['llm:claude-opus-5-5:ok', 'tool:Bash:err', 'llm:claude-opus-5-5:ok', 'tool:Bash:den', 'llm:claude-opus-5-5:ok']);
  assert.equal(u!.spans[1]!.end! - u!.spans[1]!.start, 5000);
  assert.equal(u!.spans[0]!.end! - u!.spans[0]!.start, 4000, 'model call: from the previous event to the reply');
  assert.equal(Math.round(u!.cost * 100) / 100, 4, '1M input tokens on opus 5.5');
  assert.doesNotMatch(u!.reply!, /sk-ant-abc/, 'secrets redacted');
  assert.match(traceText(t), /tool {2}Bash {2}npm test ✗ {2}exit 1: FAIL x/);
  assert.equal(await buildTrace({ tool: 'codex', id: 'x', file }), undefined, 'Claude Code only for now');

  // export: evals line + OTLP spans, prompt text only with --content
  const p = project('shop', [{ ...s, start: at(27, 10), end: at(27, 11), toolStats: { Bash: { calls: 2, errors: 1, denied: 1, ms: 0, timed: 0 } } }]);
  const lines: string[] = [];
  for await (const l of exportEvals([p])) lines.push(l);
  const bare = JSON.parse(lines[0]!);
  assert.equal(bare.input, undefined, 'no prompt or reply text by default');
  assert.equal(bare.output, undefined);
  lines.length = 0;
  for await (const l of exportEvals([p], undefined, true)) lines.push(l);
  const ev = JSON.parse(lines[0]!);
  assert.equal(ev.input, 'add rate limiting');
  assert.match(ev.output, /Done, tests pass/);
  assert.equal(ev.tool_errors, 1);
  const otel: any = await exportOtel([p]);
  const spans = otel.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length, 1 + 2 + 5, 'session + 2 requests + 5 spans');
  assert.ok(spans.every((x: any) => /^[0-9a-f]{32}$/.test(x.traceId) && /^[0-9a-f]{16}$/.test(x.spanId)));
  assert.equal(spans.filter((x: any) => x.status.code === 2).length, 1);
  assert.ok(spans.some((x: any) => x.attributes.some((a: any) => a.key === 'gen_ai.tool.name' && a.value.stringValue === 'Bash')));
  assert.doesNotMatch(JSON.stringify(otel), /add rate limiting|npm test/, 'no prompt or command text by default');
  assert.match(JSON.stringify(await exportOtel([p], undefined, true)), /add rate limiting/);
});

test('timesheet and ask', () => {
  const s: Session = { tool: 'claude', id: 's', start: at(24, 9), end: at(25, 18), activeDaily: { '2026-11-24': 90 * 60_000, '2026-11-25': 30 * 60_000, '2026-11-01': 999 } };
  const h = buildHistory([project('shop', [s])], new Map(), makeRange({ period: 'last-week' }, NOW) as any);
  assert.equal(h.totals.activeMs, 120 * 60_000, 'days outside the range are left out');
  const sheet = timesheetText(h);
  assert.match(sheet, /shop\s+·\s+1:30\s+0:30\s+·/);
  assert.match(sheet, /total .*2:00$/m);
  assert.ok(windowsLine(['claude', ASK_PROMPT]) && startArgv('claude', ASK_PROMPT), 'the ask prompt is plain words');
  assert.match(questionFile('Which project took most time?', NOW), /^# Question\n\nWhich project took most time\?\n[\s\S]*2026-11-30 \(Mon\)/);
});

test('index keeps numbers only: no failure texts, commit subjects or loop commands', () => {
  const session: Session = {
    tool: 'claude', id: 'keep-1', file: '/x.jsonl', start: at(27, 10), end: at(27, 11),
    toolStats: { Bash: { calls: 3, errors: 1, denied: 0, ms: 10, timed: 1 } },
    events: [{ kind: 'tool', tool: 'Bash', text: 'secret-ish error text', ts: at(27, 10) }],
    commits: [{ hash: '4f2c9a1', subject: 'Private commit message', ts: at(27, 10) }, { subject: 'no hash' }],
    maxRepeat: { tool: 'Bash', count: 6, detail: 'curl https://internal' },
    turnMs: [1000],
  };
  syncStore([{ path: '/w/shop', session }]);
  const raw = fs.readFileSync(path.join(process.env.AIRECALL_DATA!, 'sessions.json'), 'utf8');
  assert.match(raw, /"errors":1/);
  assert.match(raw, /4f2c9a1/);
  for (const leak of ['secret-ish', 'Private commit', 'no hash', 'internal', 'turnMs', 'events']) assert.ok(!raw.includes(leak), leak);
});
