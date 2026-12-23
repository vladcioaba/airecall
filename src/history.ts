/**
 * Date-range history: what happened in each project between two local days, built from what the
 * scan already read (no model call). Written for people and for AI agents, which read it through
 * the CLI: `airecall history --from 2026-11-24 --to 2026-11-30` prints markdown, `--json` the data.
 * `airecall summarize` starts an agent with a fixed prompt telling it to use those commands.
 */
import { totalTokens } from './pricing.ts';
import type { Doc } from './search.ts';
import { bestCost, sessionCost, sessionUsage } from './stats.ts';
import { TOOLS } from './tools.ts';
import type { Commit, Project, Prompt, Session } from './types.ts';
import { dayKey, oneLine, tildify } from './util.ts';

/** Inclusive range of local calendar days. */
export interface Range {
  from: string;
  to: string;
  fromMs: number;
  toMs: number;
  /** Set when the range came from a named period: "2026-Q3", "last 3 months", "this week". */
  label?: string;
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const midnight = (day: string) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y!, m! - 1, d!).getTime();
};
const addDays = (day: string, n: number) => {
  const [y, m, d] = day.split('-').map(Number);
  return dayKey(new Date(y!, m! - 1, d! + n).getTime());
};

/** YYYY-MM-DD, `today` or `yesterday` → YYYY-MM-DD; undefined for anything else (or 2026-02-30). */
export function parseDay(s: string, now = Date.now()): string | undefined {
  const v = s.trim().toLowerCase();
  if (v === 'today') return dayKey(now);
  if (v === 'yesterday') return addDays(dayKey(now), -1);
  if (!DAY.test(v)) return undefined;
  return dayKey(midnight(v)) === v ? v : undefined;
}

const addMonths = (day: string, n: number) => {
  const [y, m, d] = day.split('-').map(Number);
  const last = new Date(y!, m! - 1 + n + 1, 0).getDate(); // Mar 31 minus 1 month = Feb 28, not Mar 3
  return dayKey(new Date(y!, m! - 1 + n, Math.min(d!, last)).getTime());
};
/** Calendar days in a range, both ends included (DST-safe: a 23h or 25h day still counts once). */
export const dayCount = (r: { from: string; to: string }) => Math.round((midnight(r.to) - midnight(r.from)) / 864e5) + 1;
const UNIT: Record<string, string> = { d: 'day', w: 'week', m: 'month', y: 'year' };

export const PERIODS_HELP = 'today, yesterday, 7d, 2w, 3m, 1y, past-3-months, this-week, last-week, this-month, last-month, this-quarter, last-quarter, q1..q4, 2026-q3, this-year, last-year, 2026, 2026-11';

/** Named periods → inclusive local days. Rolling ones (3m) end today; q1..q4 alone is the latest
 *  such quarter that has started (q4 in February = last year's). undefined if not recognized. */
export function parsePeriod(raw: string, now = Date.now()): { from: string; to: string; label: string } | undefined {
  const v = raw.trim().toLowerCase().replace(/[\s_]+/g, '-');
  const today = dayKey(now);
  const [Y, M, D] = today.split('-').map(Number) as [number, number, number];
  const ymd = (y: number, m: number, d: number) => dayKey(new Date(y, m - 1, d).getTime()); // rolls over: (y, m, 0) = last day of m-1
  const mon = (new Date(now).getDay() + 6) % 7; // weeks start on Monday
  const cq = Math.floor((M - 1) / 3) + 1;
  const quarter = (y: number, q: number) => ({ from: ymd(y, 3 * q - 2, 1), to: ymd(y, 3 * q + 1, 0), label: `${y}-Q${q}` });
  switch (v) {
    case 'today': return { from: today, to: today, label: 'today' };
    case 'yesterday': return { from: ymd(Y, M, D - 1), to: ymd(Y, M, D - 1), label: 'yesterday' };
    case 'week': case 'this-week': return { from: ymd(Y, M, D - mon), to: today, label: 'this week' };
    case 'last-week': return { from: ymd(Y, M, D - mon - 7), to: ymd(Y, M, D - mon - 1), label: 'last week' };
    case 'month': case 'this-month': return { from: ymd(Y, M, 1), to: today, label: 'this month' };
    case 'last-month': return { from: ymd(Y, M - 1, 1), to: ymd(Y, M, 0), label: 'last month' };
    case 'quarter': case 'this-quarter': return quarter(Y, cq);
    case 'last-quarter': return cq === 1 ? quarter(Y - 1, 4) : quarter(Y, cq - 1);
    case 'year': case 'this-year': return { from: ymd(Y, 1, 1), to: today, label: String(Y) };
    case 'last-year': return { from: ymd(Y - 1, 1, 1), to: ymd(Y - 1, 12, 31), label: String(Y - 1) };
  }
  let m = /^(?:(?:last|past)-?)?(\d{1,4})-?(d|days?|w|wks?|weeks?|m|mos?|months?|y|yrs?|years?)$/.exec(v);
  if (m) {
    const n = Number(m[1]), u = m[2]![0]!;
    if (n < 1) return undefined;
    const from = u === 'd' ? addDays(today, -(n - 1)) : u === 'w' ? addDays(today, -(7 * n - 1)) : addDays(addMonths(today, -(u === 'y' ? 12 * n : n)), 1);
    return { from, to: today, label: `last ${n} ${UNIT[u]}${n === 1 ? '' : 's'}` };
  }
  m = /^(?:(\d{4})-?)?q([1-4])(?:-?(\d{4}))?$/.exec(v);
  if (m && !(m[1] && m[3])) {
    const q = Number(m[2]);
    const y = m[1] || m[3] ? Number(m[1] ?? m[3]) : q > cq ? Y - 1 : Y;
    return quarter(y, q);
  }
  if (/^\d{4}$/.test(v)) return { from: `${v}-01-01`, to: `${v}-12-31`, label: v };
  m = /^(\d{4})-(\d{2})$/.exec(v);
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) return { from: ymd(+m[1]!, +m[2]!, 1), to: ymd(+m[1]!, +m[2]! + 1, 0), label: v };
  return undefined;
}

/** From CLI/API options. Defaults: the last 7 days; `to` alone = that one day; `from` alone = until today.
 *  A period that is still running ends today. */
export function makeRange(o: { from?: string; to?: string; days?: number; period?: string }, now = Date.now()): Range | string {
  let from: string | undefined, to: string | undefined, label: string | undefined;
  if (o.period !== undefined) {
    if (o.from !== undefined || o.to !== undefined || o.days !== undefined) return 'use a period or --from/--to/--days, not both';
    const p = parsePeriod(o.period, now);
    if (!p) return `unknown period "${oneLine(String(o.period), 40)}" (try: ${PERIODS_HELP})`;
    const today = dayKey(now);
    if (p.from > today) return `${p.label} has not started yet`;
    ({ from, label } = p);
    to = p.to > today ? today : p.to;
  } else if (o.days !== undefined) {
    if (o.from !== undefined || o.to !== undefined) return 'use --days or --from/--to, not both';
    if (!Number.isInteger(o.days) || o.days < 1 || o.days > 3650) return '--days must be 1..3650';
    to = dayKey(now);
    from = addDays(to, -(o.days - 1));
  } else {
    to = o.to === undefined ? dayKey(now) : parseDay(o.to, now);
    if (!to) return `bad --to "${oneLine(String(o.to), 40)}" (use YYYY-MM-DD, today or yesterday)`;
    from = o.from === undefined ? (o.to === undefined ? addDays(to, -6) : to) : parseDay(o.from, now);
    if (!from) return `bad --from "${oneLine(String(o.from), 40)}" (use YYYY-MM-DD, today or yesterday)`;
  }
  if (from > to) return `--from ${from} is after --to ${to}`;
  const fromMs = midnight(from), toMs = midnight(addDays(to, 1)) - 1;
  if (dayCount({ from, to }) > 3660) return 'ranges are limited to 10 years';
  return { from, to, fromMs, toMs, label };
}

export interface HistoryRequest {
  ts: number;
  tool: string;
  text: string;
}

export interface HistorySession {
  tool: string;
  id: string;
  title?: string;
  start?: number;
  end?: number;
  branch?: string;
  messages?: number;
  /** Cost inside the range: what the agent recorded if the whole session is inside, else an estimate. */
  costUSD: number;
  tokens: number;
  linesAdded?: number;
  linesRemoved?: number;
  running?: boolean;
  /** false: the session went on after the range, so its last reply is not shown. */
  endedInRange: boolean;
  lastPrompt?: string;
  lastReply?: string;
  transcript?: string;
  /** commits the agent made inside the range */
  commits?: Commit[];
  toolErrors?: number;
  activeMs: number;
}

export interface HistoryProject {
  id: string;
  name: string;
  path: string;
  exists: boolean;
  branch?: string;
  tools: string[];
  days: string[];
  sessions: HistorySession[];
  /** What you typed, oldest first (slash commands and one-word replies left out). */
  requests: HistoryRequest[];
  costUSD: number;
  tokens: number;
  /** active time in the range (see Activity in util.ts) */
  activeMs: number;
}

export interface History {
  from: string;
  to: string;
  label?: string;
  timeZone: string;
  generatedAt: number;
  totals: { projects: number; sessions: number; requests: number; days: number; costUSD: number; tokens: number; activeMs: number };
  byDay: { day: string; activeMs: number; projects: { id: string; name: string; requests: number; sessions: number; activeMs: number }[] }[];
  projects: HistoryProject[];
}

const noise = (t: string) => {
  const s = t.trim();
  return s.length <= 3 || /^[/!]/.test(s) || /^\[Request interrupted/.test(s);
};
const label = (t: string) => TOOLS[t]?.label ?? t;

export function buildHistory(projects: Project[], prompts: Map<string, Prompt[]>, r: Range): History {
  const inRange = (t: unknown): t is number => typeof t === 'number' && t >= r.fromMs && t <= r.toMs;
  const perDay = new Map<string, Map<string, { id: string; name: string; requests: number; sessions: Set<string>; activeMs: number }>>();
  const touch = (day: string, p: Project) => {
    const m = perDay.get(day) ?? perDay.set(day, new Map()).get(day)!;
    return m.get(p.id) ?? m.set(p.id, { id: p.id, name: p.name, requests: 0, sessions: new Set(), activeMs: 0 }).get(p.id)!;
  };
  const out: HistoryProject[] = [];

  for (const p of projects) {
    const requests = (prompts.get(p.id) ?? p.prompts)
      .filter((x) => inRange(x.ts) && !noise(x.text))
      .map((x) => ({ ts: x.ts, tool: x.tool, text: x.text }))
      .sort((a, b) => a.ts - b.ts);
    const days = new Set<string>();
    for (const x of requests) {
      days.add(dayKey(x.ts));
      touch(dayKey(x.ts), p).requests++;
    }

    const sessions: HistorySession[] = [];
    let cost = 0, tokens = 0, activeMs = 0;
    for (const s of p.sessions) {
      const a = s.start ?? s.end, b = s.end ?? s.start;
      if (a === undefined || b === undefined || a > r.toMs || b < r.fromMs) continue;
      // a long session idle in this range: per-day usage shows nothing happened here
      const active = sessionDays(s, r, inRange);
      if (!active.length && s.usageDaily && Object.keys(s.usageDaily).length) continue;
      const inside = a >= r.fromMs && b <= r.toMs;
      let t = 0;
      for (const u of sessionUsage(s, r.from, r.to).values()) t += totalTokens(u);
      const c = inside ? bestCost(sessionCost(s)) : (sessionCost(s, r.from, r.to).estimated ?? 0);
      cost += c;
      tokens += t;
      const ended = b <= r.toMs && !s.running;
      let sActive = 0;
      for (const [d, ms] of Object.entries(s.activeDaily ?? {}))
        if (d >= r.from && d <= r.to && Number.isFinite(ms)) {
          sActive += ms;
          touch(d, p).activeMs += ms;
          days.add(d);
        }
      activeMs += sActive;
      const commits = s.commits?.filter((c) => c.ts === undefined || inRange(c.ts));
      const toolErrors = Object.values(s.toolStats ?? {}).reduce((n, x) => n + (Number(x?.errors) || 0), 0);
      sessions.push({
        tool: s.tool,
        id: s.id,
        title: s.title ?? (s.firstPrompt ? oneLine(s.firstPrompt, 100) : undefined),
        start: s.start,
        end: s.end,
        branch: s.branch,
        messages: s.userMessages,
        costUSD: c,
        tokens: t,
        linesAdded: inside ? s.linesAdded : undefined,
        linesRemoved: inside ? s.linesRemoved : undefined,
        running: s.running || undefined,
        endedInRange: ended,
        lastPrompt: ended ? s.lastPrompt : undefined,
        lastReply: ended ? s.lastReply : undefined,
        transcript: s.file ? tildify(s.file) : undefined,
        commits: commits?.length ? commits : undefined,
        toolErrors: toolErrors || undefined,
        activeMs: sActive,
      });
      for (const d of active) {
        days.add(d);
        touch(d, p).sessions.add(s.id);
      }
    }
    if (!requests.length && !sessions.length) continue;
    sessions.sort((x, y) => (x.start ?? x.end ?? 0) - (y.start ?? y.end ?? 0));
    out.push({
      id: p.id,
      name: p.name,
      path: p.path,
      exists: p.exists,
      branch: p.git?.branch,
      tools: [...new Set(sessions.map((s) => s.tool).concat(requests.map((x) => x.tool)))],
      days: [...days].sort(),
      sessions,
      requests,
      costUSD: cost,
      tokens,
      activeMs,
    });
  }
  out.sort((x, y) => y.requests.length - x.requests.length || y.sessions.length - x.sessions.length || y.costUSD - x.costUSD);

  const byDay = [...perDay.entries()]
    .sort(([x], [y]) => (x < y ? -1 : 1))
    .map(([day, m]) => ({
      day,
      activeMs: [...m.values()].reduce((n, v) => n + v.activeMs, 0),
      projects: [...m.values()]
        .map((v) => ({ id: v.id, name: v.name, requests: v.requests, sessions: v.sessions.size, activeMs: v.activeMs }))
        .sort((x, y) => y.requests - x.requests || y.sessions - x.sessions),
    }));
  return {
    from: r.from,
    to: r.to,
    label: r.label,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    generatedAt: Date.now(),
    totals: {
      projects: out.length,
      sessions: out.reduce((n, p) => n + p.sessions.length, 0),
      requests: out.reduce((n, p) => n + p.requests.length, 0),
      days: byDay.length,
      costUSD: out.reduce((n, p) => n + p.costUSD, 0),
      tokens: out.reduce((n, p) => n + p.tokens, 0),
      activeMs: out.reduce((n, p) => n + p.activeMs, 0),
    },
    byDay,
    projects: out,
  };
}

/** Days inside the range on which a session did something we can date. */
function sessionDays(s: Session, r: Range, inRange: (t: unknown) => t is number): string[] {
  const days = new Set<string>();
  for (const d of Object.keys(s.usageDaily ?? {})) if (d >= r.from && d <= r.to) days.add(d);
  if (inRange(s.start)) days.add(dayKey(s.start));
  if (inRange(s.end)) days.add(dayKey(s.end));
  return [...days];
}

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const wd = (day: string) => WEEKDAY[new Date(midnight(day)).getDay()];
const hhmm = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const when = (ms?: number) => (ms ? `${dayKey(ms)} ${hhmm(ms)}` : '?');
const usd = (n: number) => (n >= 100 ? `$${n.toFixed(0)}` : n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(3)}`);
const big = (n: number) => (n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
/** 2h05m, 45m, 0m */
export const hm = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m` : `${m}m`;
};

/** Markdown for people and LLMs. `limit` caps the requests listed per project (first and last half);
 *  `brief` leaves out request texts and replies (an overview of a long range). */
export function historyMarkdown(h: History, o: { limit?: number; brief?: boolean } = {}): string {
  const limit = Math.max(2, o.limit ?? 60);
  const dayspan = h.from === h.to ? h.from : `${h.from} to ${h.to}`;
  const span = h.label && h.label !== h.from ? `${h.label} (${dayspan})` : dayspan;
  const dates = `--from ${h.from} --to ${h.to}`;
  const t = h.totals;
  const w: string[] = [`# AI coding history: ${span}`, ''];
  if (!h.projects.length) {
    w.push('No sessions or requests found in this range.', '');
    return w.join('\n');
  }
  w.push(
    [plural(t.projects, 'project'), plural(t.sessions, 'session'), t.requests ? plural(t.requests, 'request') : '', `active on ${plural(t.days, 'day')}`, t.activeMs >= 60_000 ? `~${hm(t.activeMs)} active` : '', t.costUSD > 0 ? `≈ ${usd(t.costUSD)}` : '', t.tokens ? `${big(t.tokens)} tokens` : '']
      .filter(Boolean)
      .join(' · '),
    '',
    `Read from local AI coding tool session files by AI Recall. Times are local (${h.timeZone}). Active time counts transcript activity up to 15 minutes apart.${o.brief ? '' : ` Requests are what the user typed; "Last reply" is the end of the agent's final message, shortened. Secrets are redacted.`} Cost ≈ recorded by the agent when available, else API list price.`,
    '',
    o.brief
      ? `Overview only (no request texts). Per project: \`airecall history <project> ${dates}\`; search: \`airecall search <words> ${dates}\`.`
      : `More detail: \`airecall history <project> ${dates} --limit 500\`, \`airecall search <words> ${dates}\`, or the transcript files listed below.`,
    '',
    '## By day',
    '',
  );
  for (const d of h.byDay)
    w.push(`- ${wd(d.day)} ${d.day}${d.activeMs >= 60_000 ? ` (~${hm(d.activeMs)})` : ''}: ${d.projects.map((p) => `${p.name} (${[p.requests && plural(p.requests, 'request'), p.sessions && plural(p.sessions, 'session'), p.activeMs >= 60_000 && `~${hm(p.activeMs)}`].filter(Boolean).join(', ')})`).join('; ')}`);
  w.push('');

  for (const p of h.projects) {
    w.push(`## ${p.name}`, '');
    w.push(
      [`\`${tildify(p.path)}\``, p.exists ? '' : 'folder missing', p.branch ? `branch \`${p.branch}\`` : '', p.tools.map(label).join(', '), plural(p.sessions.length, 'session'), p.requests.length ? plural(p.requests.length, 'request') : '', plural(p.days.length, 'active day'), p.activeMs >= 60_000 ? `~${hm(p.activeMs)} active` : '', p.costUSD > 0 ? `≈ ${usd(p.costUSD)}` : '']
        .filter(Boolean)
        .join(' · '),
      '',
    );
    if (p.sessions.length) {
      w.push('### Sessions', '');
      for (const s of p.sessions) {
        const bits = [
          label(s.tool),
          `\`${s.id}\``,
          `${when(s.start)} → ${s.running ? 'running now' : when(s.end)}`,
          s.messages ? plural(s.messages, 'message') : '',
          s.linesAdded || s.linesRemoved ? `+${s.linesAdded ?? 0}/−${s.linesRemoved ?? 0} lines` : '',
          s.toolErrors ? plural(s.toolErrors, 'failed tool call') : '',
          s.costUSD > 0 ? `≈ ${usd(s.costUSD)}` : '',
          s.branch && s.branch !== p.branch ? `branch \`${s.branch}\`` : '',
        ].filter(Boolean);
        w.push(`- **${oneLine(s.title ?? '(untitled)', 120)}** · ${bits.join(' · ')}`);
        if (s.commits?.length) w.push(`  - Commits: ${s.commits.slice(0, o.brief ? 5 : 30).map((c) => [c.hash ? `\`${c.hash.slice(0, 9)}\`` : '', c.subject ?? ''].filter(Boolean).join(' ')).join('; ')}${s.commits.length > (o.brief ? 5 : 30) ? ' …' : ''}`);
        if (o.brief) continue;
        if (s.lastPrompt) w.push(`  - Last request: ${oneLine(s.lastPrompt, 300)}`);
        if (s.lastReply) w.push(`  - Last reply: ${oneLine(s.lastReply, 500)}`);
        if (!s.endedInRange) w.push(`  - Continued after ${h.to}${s.running ? ' (still running)' : ''}`);
        if (s.transcript) w.push(`  - Transcript: \`${s.transcript}\``);
      }
      w.push('');
    }
    if (p.requests.length && o.brief) {
      w.push(`${plural(p.requests.length, 'request')} on ${plural(new Set(p.requests.map((x) => dayKey(x.ts))).size, 'day')}`, '');
    } else if (p.requests.length) {
      w.push(`### Requests (oldest first)`, '');
      const n = p.requests.length;
      const head = n > limit ? p.requests.slice(0, Math.ceil(limit / 2)) : p.requests;
      const tail = n > limit ? p.requests.slice(n - Math.floor(limit / 2)) : [];
      let lastDay = '';
      const line = (x: HistoryRequest) => {
        const d = dayKey(x.ts);
        if (d !== lastDay) w.push(`${lastDay ? '\n' : ''}**${wd(d)} ${d}**`, '');
        lastDay = d;
        w.push(`- ${hhmm(x.ts)} ${label(x.tool)}: ${oneLine(x.text, 400)}`);
      };
      head.forEach(line);
      if (tail.length) {
        w.push('', `… ${n - head.length - tail.length} more requests (add \`--limit ${n}\` to see all) …`);
        lastDay = '';
        tail.forEach(line);
      }
      w.push('');
    }
  }
  return w.join('\n');
}

/** Search only what happened inside the range (path/branch docs stay so a project name still matches). */
export function corpusInRange(corpus: Map<string, Doc[]>, r: Range): Map<string, Doc[]> {
  const out = new Map<string, Doc[]>();
  for (const [id, docs] of corpus) {
    const timed = docs.filter((d) => typeof d.ts === 'number' && d.ts >= r.fromMs && d.ts <= r.toMs);
    if (timed.length) out.set(id, [...docs.filter((d) => d.kind === 'path' || d.kind === 'branch'), ...timed]);
  }
  return out;
}

export const summaryFile = (r: Range) => `summary-${r.from}${r.from === r.to ? '' : `-to-${r.to}`}.md`;

/** The fixed prompt `airecall summarize` and the UI give an agent. Plain words only (no quotes,
 *  commas or shell characters), so it is safe on every command line we build. */
export function summaryPrompt(r: Range): string {
  const dates = `--from ${r.from} --to ${r.to}`;
  const span = r.from === r.to ? `on ${r.from}` : `from ${r.from} to ${r.to}`;
  if (dayCount(r) > 31)
    // long range: the full history would flood the agent's shell output, so overview first
    return (
      `Summarize my AI coding work ${span}. ` +
      `Start with the overview: airecall history ${dates} --brief. ` +
      `Then read each project with: airecall history PROJECT ${dates}. ` +
      `For details run airecall search WORDS ${dates}. ` +
      `Then write a short report per project: what was done and what is still open. ` +
      `Save it as ${summaryFile(r)} in this folder.`
    );
  return (
    `Summarize my AI coding work ${span}. ` +
    `Read it with: airecall history ${dates}. ` +
    `For details run airecall search WORDS ${dates} or airecall history PROJECT ${dates} --limit 500. ` +
    `Then write a short report per project: what was done and what is still open. ` +
    `Save it as ${summaryFile(r)} in this folder.`
  );
}

/** Hours per project per day (week or month for long ranges), from active time. */
export function timesheetText(h: History): string {
  const days = dayCount(h);
  const unit = days <= 14 ? 'day' : days <= 7 * 20 ? 'week' : 'month';
  const bucket = (day: string) => {
    if (unit === 'day') return day;
    if (unit === 'month') return day.slice(0, 7);
    const d = new Date(midnight(day));
    return dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime());
  };
  const cols: string[] = [];
  for (let d = h.from; d <= h.to; d = addDays(d, 1)) if (!cols.includes(bucket(d))) cols.push(bucket(d));
  const head = (c: string) => (unit === 'day' ? `${wd(c)} ${c.slice(8)}` : unit === 'week' ? `wk ${c.slice(5)}` : c);
  const cell = (ms: number) => (ms >= 60_000 ? (() => { const m = Math.round(ms / 60_000); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; })() : '·');
  const rows = new Map<string, { name: string; by: Map<string, number>; total: number }>();
  const colTotal = new Map<string, number>();
  for (const d of h.byDay)
    for (const p of d.projects) {
      if (!p.activeMs) continue;
      const r = rows.get(p.id) ?? rows.set(p.id, { name: p.name, by: new Map(), total: 0 }).get(p.id)!;
      const b = bucket(d.day);
      r.by.set(b, (r.by.get(b) ?? 0) + p.activeMs);
      r.total += p.activeMs;
      colTotal.set(b, (colTotal.get(b) ?? 0) + p.activeMs);
    }
  const list = [...rows.values()].sort((a, b) => b.total - a.total);
  const span = h.label && h.label !== h.from ? `${h.label} (${h.from} to ${h.to})` : h.from === h.to ? h.from : `${h.from} to ${h.to}`;
  const out = [`Timesheet · ${span} · active time = agent transcript activity up to 15 minutes apart`, ''];
  if (!list.length) return out.concat('No active time in this range.', '').join('\n');
  const nameW = Math.min(30, Math.max(7, ...list.map((r) => r.name.length)));
  const w = Math.max(7, ...cols.map((c) => head(c).length));
  const line = (name: string, vals: string[], total: string) => `${name.length > nameW ? name.slice(0, nameW - 1) + '…' : name.padEnd(nameW)}  ${vals.map((v) => v.padStart(w)).join(' ')}  ${total.padStart(7)}`;
  out.push(line('project', cols.map(head), 'total'));
  for (const r of list) out.push(line(r.name, cols.map((c) => cell(r.by.get(c) ?? 0)), cell(r.total)));
  out.push(line('total', cols.map((c) => cell(colTotal.get(c) ?? 0)), cell(h.totals.activeMs)));
  return out.join('\n') + '\n';
}

/** `airecall ask`: the question goes in a file; the agent gets this fixed, plain-word prompt. */
export const ASK_PROMPT =
  'Read QUESTION.md in this folder and answer it. To look at my AI coding history run these read-only commands: ' +
  'airecall history --period PERIOD or --from DATE --to DATE / airecall search WORDS --period PERIOD / airecall health --period PERIOD / ' +
  'airecall timesheet --period PERIOD / airecall trace SESSION / airecall memory. Periods look like last-week or 3m or q3. Save your answer as ANSWER.md in this folder.';

export function questionFile(question: string, now = Date.now()): string {
  const d = new Date(now);
  return `# Question\n\n${question.trim()}\n\n---\n\nAsked ${dayKey(now)} (${WEEKDAY[d.getDay()]}) at ${hhmm(now)}, time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}. Answer from the airecall commands listed in your instructions; say which commands you ran.\n`;
}
