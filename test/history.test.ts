// Date-range history (`airecall history`), date-limited search, and the summarize prompt.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Project, Prompt } from '../src/types.ts';

const { buildHistory, corpusInRange, historyMarkdown, makeRange, parseDay, parsePeriod, summaryPrompt } = await import('../src/history.ts');
const { buildDocs, search } = await import('../src/search.ts');
const { startArgv, windowsLine } = await import('../src/tools.ts');

const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m).getTime(); // November 2026, local time
const NOW = at(30, 18);

function project(name: string, extra: Partial<Project> = {}): Project {
  return {
    id: name + '-id', path: '/w/' + name, name, exists: true, tools: ['claude'], lastActive: 0, firstSeen: 0,
    sessions: [], memory: [], prompts: [], promptCount: 0, todos: [], plans: [], instructions: [],
    totals: { costUSD: 0, inputTokens: 0, outputTokens: 0, sessions: 0 }, ...extra,
  };
}

test('makeRange: defaults, single day, words, bad input', () => {
  const r = makeRange({}, NOW) as any;
  assert.equal(r.from, '2026-11-24');
  assert.equal(r.to, '2026-11-30');
  assert.equal(r.toMs, at(31, 0) - 1, 'inclusive end of the last day');
  assert.deepEqual([(makeRange({ to: '2026-11-03' }, NOW) as any).from, (makeRange({ to: '2026-11-03' }, NOW) as any).to], ['2026-11-03', '2026-11-03']);
  assert.equal((makeRange({ from: 'yesterday' }, NOW) as any).from, '2026-11-29');
  assert.equal((makeRange({ days: 1 }, NOW) as any).from, '2026-11-30');
  assert.equal(parseDay('2026-02-30'), undefined);
  assert.equal(typeof makeRange({ from: '2026-11-10', to: '2026-11-01' }, NOW), 'string');
  assert.equal(typeof makeRange({ from: '$(rm -rf ~)' }, NOW), 'string');
  assert.equal(typeof makeRange({ days: 7, from: '2026-11-01' }, NOW), 'string');
});

test('periods: rolling, calendar, quarters', () => {
  const span = (period: string, now = NOW) => {
    const r = makeRange({ period }, now);
    return typeof r === 'string' ? r : `${r.from}..${r.to} ${r.label}`;
  };
  // NOW = Mon 2026-11-30
  assert.equal(span('q3'), '2026-07-01..2026-09-30 2026-Q3');
  assert.equal(span('last-quarter'), '2026-07-01..2026-09-30 2026-Q3');
  assert.equal(span('last quarter'), '2026-07-01..2026-09-30 2026-Q3');
  assert.equal(span('q4'), '2026-10-01..2026-11-30 2026-Q4', 'a running quarter ends today');
  assert.equal(span('q4', new Date(2027, 1, 10).getTime()), '2026-10-01..2026-12-31 2026-Q4', 'q4 in February = last year');
  assert.equal(span('last-quarter', new Date(2027, 1, 10).getTime()), '2026-10-01..2026-12-31 2026-Q4');
  assert.equal(span('2025-q1'), '2025-01-01..2025-03-31 2025-Q1');
  assert.equal(span('Q2-2025'), '2025-04-01..2025-06-30 2025-Q2');
  assert.equal(span('3m'), '2026-08-31..2026-11-30 last 3 months');
  assert.equal(span('past 3 months'), '2026-08-31..2026-11-30 last 3 months');
  assert.equal(span('3m', new Date(2026, 4, 31).getTime()), '2026-03-01..2026-05-31 last 3 months', 'Feb 28, not Mar 3');
  assert.equal(span('2w'), '2026-11-17..2026-11-30 last 2 weeks');
  assert.equal(span('last-week'), '2026-11-23..2026-11-29 last week');
  assert.equal(span('this-week'), '2026-11-30..2026-11-30 this week');
  assert.equal(span('last-month'), '2026-10-01..2026-10-31 last month');
  assert.equal(span('2026-02'), '2026-02-01..2026-02-28 2026-02');
  assert.equal(span('this-year'), '2026-01-01..2026-11-30 2026');
  assert.equal(span('last-year'), '2025-01-01..2025-12-31 2025');
  for (const bad of ['q5', '0m', 'soon', '2026-13', '2026q1-2027', '$(id)']) assert.match(span(bad), /unknown period/, bad);
  assert.match(span('2027'), /not started/);
  assert.match(String(makeRange({ period: 'q3', from: '2026-01-01' }, NOW)), /not both/);
  assert.equal(parsePeriod('nope'), undefined);
});

test('long ranges: summarize reads a brief overview first', () => {
  const long = makeRange({ period: 'q3' }, NOW) as any;
  const prompt = summaryPrompt(long);
  assert.match(prompt, /airecall history --from 2026-07-01 --to 2026-09-30 --brief/);
  assert.ok(windowsLine(['claude', prompt]), 'still plain words');
  assert.doesNotMatch(summaryPrompt(makeRange({ period: 'last-month' }, NOW) as any), /--brief/);
  const p = project('app', { sessions: [{ tool: 'claude', id: 'a', title: 'Ship it', start: at(1, 9) - 60 * 864e5, end: at(1, 10) - 60 * 864e5, lastReply: 'shipped' }] });
  const h = buildHistory([p], new Map([[p.id, [{ tool: 'claude', text: 'secret plan details', ts: at(1, 9, 5) - 60 * 864e5 }]]]), long);
  const brief = historyMarkdown(h, { brief: true });
  assert.match(brief, /^# AI coding history: 2026-Q3 \(2026-07-01 to 2026-09-30\)/);
  assert.match(brief, /\*\*Ship it\*\*/);
  assert.doesNotMatch(brief, /Last reply|### Requests|secret plan/);
  assert.match(brief, /1 request on 1 day/);
});

test('buildHistory: sessions overlapping the range, requests inside it, last reply only if ended', () => {
  const shop = project('shop-api', {
    git: { branch: 'main' },
    sessions: [
      { tool: 'claude', id: 's-inside', title: 'Rate limiting', start: at(24, 10), end: at(25, 17), userMessages: 4, costUSD: 1.5, lastPrompt: 'exempt admin keys?', lastReply: 'Done: admin keys exempt.', file: '/w/t.jsonl' },
      { tool: 'codex', id: 's-spans', title: 'Search', start: at(29, 9), end: at(30, 0) + 2 * 864e5, lastReply: 'later reply', usageDaily: { '2026-11-29': { 'claude-opus-5-5': { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 } }, '2026-12-01': { 'claude-opus-5-5': { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 } } } },
      { tool: 'claude', id: 's-old', title: 'Old', start: at(2, 10), end: at(3, 10) },
    ],
  });
  const quiet = project('quiet', { sessions: [{ tool: 'claude', id: 'q', start: at(1, 9), end: at(1, 10) }] });
  const prompts = new Map<string, Prompt[]>([
    [shop.id, [
      { tool: 'claude', text: 'add rate limiting to checkout', ts: at(24, 10, 5) },
      { tool: 'claude', text: '/clear', ts: at(24, 11) },
      { tool: 'claude', text: 'ok', ts: at(24, 12) },
      { tool: 'codex', text: 'add product search', ts: at(29, 9, 1) },
      { tool: 'claude', text: 'before the range', ts: at(20, 9) },
    ]],
  ]);
  const r = makeRange({ from: '2026-11-24', to: '2026-11-30' }, NOW) as any;
  const h = buildHistory([shop, quiet], prompts, r);

  assert.equal(h.projects.length, 1, 'projects with nothing in range are left out');
  const p = h.projects[0]!;
  assert.deepEqual(p.sessions.map((s) => s.id), ['s-inside', 's-spans']);
  assert.deepEqual(p.requests.map((x) => x.text), ['add rate limiting to checkout', 'add product search'], 'noise and out-of-range requests dropped');
  assert.deepEqual(p.days, ['2026-11-24', '2026-11-25', '2026-11-29']);
  const [inside, spans] = p.sessions;
  assert.equal(inside!.costUSD, 1.5, 'whole session inside: recorded cost');
  assert.equal(inside!.lastReply, 'Done: admin keys exempt.');
  assert.equal(spans!.endedInRange, false);
  assert.equal(spans!.lastReply, undefined, 'a reply written after the range is not shown');
  assert.equal(spans!.tokens, 1e6, 'only the usage days inside the range');
  assert.equal(h.totals.requests, 2);
  const idle = buildHistory([shop], new Map(), makeRange({ from: '2026-11-30', to: '2026-11-30' }, NOW) as any);
  assert.equal(idle.projects.length, 0, 'a session spanning the day but with no usage on it is left out');
  assert.deepEqual(h.byDay.map((d) => d.day), ['2026-11-24', '2026-11-25', '2026-11-29']);

  const md = historyMarkdown(h);
  assert.match(md, /^# AI coding history: 2026-11-24 to 2026-11-30/);
  assert.match(md, /- Tue 2026-11-24: shop-api \(1 request, 1 session\)/);
  assert.match(md, /Last reply: Done: admin keys exempt\./);
  assert.match(md, /Continued after 2026-11-30/);
  assert.match(md, /- 10:05 Claude Code: add rate limiting to checkout/);
  assert.doesNotMatch(md, /before the range|\/clear/);
  assert.match(historyMarkdown(buildHistory([], new Map(), r)), /No sessions or requests found/);

  // --limit keeps the first and last requests
  const many = new Map([[shop.id, Array.from({ length: 30 }, (_, i) => ({ tool: 'claude', text: `request number ${i}`, ts: at(26, 8, i) }))]]);
  const cut = historyMarkdown(buildHistory([shop], many, r), { limit: 10 });
  assert.match(cut, /request number 0\b/);
  assert.match(cut, /request number 29\b/);
  assert.doesNotMatch(cut, /request number 15\b/);
  assert.match(cut, /20 more requests \(add `--limit 30`/);
});

test('search --from/--to only sees what happened in the range', () => {
  const p = project('infra');
  const corpus = new Map([[p.id, buildDocs(p, [{ text: 'migrate postgres', ts: at(5, 10) }, { text: 'tune redis', ts: at(26, 10) }])]]);
  const r = makeRange({ from: '2026-11-24', to: '2026-11-30' }, NOW) as any;
  assert.equal(search([p], corpusInRange(corpus, r), 'postgres').length, 0);
  assert.equal(search([p], corpusInRange(corpus, r), 'redis').length, 1);
  assert.equal(search([p], corpusInRange(corpus, r), 'infra').length, 1, 'project name still matches when active in range');
  assert.equal(search([p], corpus, 'postgres').length, 1);
});

test('summarize prompt: plain words on every command line', () => {
  const prompt = summaryPrompt(makeRange({ from: '2026-11-24', to: '2026-11-30' }, NOW) as any);
  assert.match(prompt, /airecall history --from 2026-11-24 --to 2026-11-30/);
  assert.match(prompt, /summary-2026-11-24-to-2026-11-30\.md/);
  assert.deepEqual(startArgv('claude', prompt), ['claude', prompt]);
  assert.deepEqual(startArgv('gemini', prompt), ['gemini', '-i', prompt]);
  assert.equal(windowsLine(['claude', prompt]), `claude "${prompt}"`);
});
