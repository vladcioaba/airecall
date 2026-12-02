/**
 * Agent health, Sentry-style, from what the scan already read (nothing is sent anywhere):
 *  - tools and MCP servers: calls, failures, calls you denied, time to result
 *  - issues: failures grouped across sessions (same tool + same normalized message)
 *  - models and CLI versions compared: cost and output per request, tool failure rate, request time
 *  - alerts: budgets, cost spikes, agents stuck in a loop, failing tools, API error bursts
 */
import crypto from 'node:crypto';
import type { Range } from './history.ts';
import { totalTokens } from './pricing.ts';
import { estimateCost } from './pricing.ts';
import { bestCost, sessionCost, sessionUsage } from './stats.ts';
import { TOOLS } from './tools.ts';
import type { AgentEvent, Project, Session } from './types.ts';
import { dayKey, dict, num, oneLine, safeKey } from './util.ts';

export interface ToolRow {
  name: string;
  /** MCP server for mcp__server__tool names */
  server?: string;
  calls: number;
  errors: number;
  denied: number;
  errorRate: number;
  avgMs?: number;
  sessions: number;
  projects: number;
}

export interface McpRow {
  server: string;
  calls: number;
  errors: number;
  denied: number;
  errorRate: number;
  avgMs?: number;
  tools: string[];
  projects: string[];
  /** projects whose Claude config lists this server (used or not) */
  configuredIn: number;
}

export interface IssueGroup {
  id: string;
  kind: AgentEvent['kind'];
  tool?: string;
  title: string;
  detail?: string;
  count: number;
  sessions: number;
  projects: string[];
  agents: string[];
  firstSeen?: number;
  lastSeen?: number;
}

export interface CompareRow {
  key: string;
  sessions: number;
  requests: number;
  costPerRequest?: number;
  outputPerRequest?: number;
  toolErrorRate?: number;
  medianRequestMs?: number;
  lastSeen?: number;
}

export interface Alert {
  level: 'warn' | 'over';
  kind: 'budget' | 'spike' | 'loop' | 'tool' | 'api';
  text: string;
  project?: string;
}

export interface Health {
  from?: string;
  to?: string;
  label?: string;
  totals: { sessions: number; toolCalls: number; toolErrors: number; denied: number; apiErrors: number; interrupts: number };
  tools: ToolRow[];
  mcp: McpRow[];
  issues: IssueGroup[];
  models: CompareRow[];
  versions: CompareRow[];
  alerts: Alert[];
}

export interface Budgets {
  day?: number;
  week?: number;
  month?: number;
}

const mcpServer = (name: string) => /^mcp__(.+?)__/.exec(name)?.[1];
const label = (t: string) => TOOLS[t]?.label ?? t;

/** Same failure, different numbers/paths/ids: one issue. */
export function fingerprint(text: string): string {
  return text
    .toLowerCase()
    .replace(/(["'`]).{0,200}?\1/g, '"…"')
    .replace(/(?:~|\.{1,2})?(?:\/[\w.@+-]+)+\/?/g, '<path>')
    .replace(/\b[0-9a-f]{7,}\b/g, '<id>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function inRange(s: Session, r?: Range): boolean {
  if (!r) return true;
  const a = s.start ?? s.end, b = s.end ?? s.start;
  return a !== undefined && b !== undefined && a <= r.toMs && b >= r.fromMs;
}

/** Model that produced most output in the session. */
function primaryModel(s: Session): string | undefined {
  let best: string | undefined, max = -1;
  for (const [m, u] of sessionUsage(s)) if (u.output > max) (best = m), (max = u.output);
  return best ?? s.models?.[0];
}

const median = (xs: number[]) => {
  if (!xs.length) return undefined;
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
};

export function computeHealth(projects: Project[], r?: Range, budgets: Budgets = {}, now = Date.now()): Health {
  const totals = { sessions: 0, toolCalls: 0, toolErrors: 0, denied: 0, apiErrors: 0, interrupts: 0 };
  const tools = new Map<string, ToolRow & { ms: number; timed: number; proj: Set<string> }>();
  const mcp = new Map<string, McpRow & { ms: number; timed: number; toolSet: Set<string>; proj: Set<string> }>();
  const issues = new Map<string, IssueGroup & { sess: Set<string>; proj: Set<string>; agentSet: Set<string> }>();
  const cmp = (m: Map<string, CompareRow & { cost: number; out: number; calls: number; errs: number; turns: number[] }>, key: string) =>
    m.get(key) ?? m.set(key, { key, sessions: 0, requests: 0, cost: 0, out: 0, calls: 0, errs: 0, turns: [] }).get(key)!;
  const models = new Map<string, CompareRow & { cost: number; out: number; calls: number; errs: number; turns: number[] }>();
  const versions = new Map<string, CompareRow & { cost: number; out: number; calls: number; errs: number; turns: number[] }>();

  for (const p of projects) {
    for (const s of p.sessions) {
      if (!inRange(s, r)) continue;
      totals.sessions++;
      let calls = 0, errs = 0;
      for (const [name, st] of Object.entries(s.toolStats ?? {})) {
        const c = num(st?.calls), e = num(st?.errors), d = num(st?.denied), ms = num(st?.ms), timed = num(st?.timed);
        calls += c;
        errs += e;
        totals.toolCalls += c;
        totals.toolErrors += e;
        totals.denied += d;
        const server = mcpServer(name);
        const t = tools.get(name) ?? tools.set(name, { name, server, calls: 0, errors: 0, denied: 0, errorRate: 0, sessions: 0, projects: 0, ms: 0, timed: 0, proj: new Set() }).get(name)!;
        t.calls += c;
        t.errors += e;
        t.denied += d;
        t.ms += ms;
        t.timed += timed;
        t.sessions++;
        t.proj.add(p.id);
        if (server) {
          const m = mcp.get(server) ?? mcp.set(server, { server, calls: 0, errors: 0, denied: 0, errorRate: 0, tools: [], projects: [], configuredIn: 0, ms: 0, timed: 0, toolSet: new Set(), proj: new Set() }).get(server)!;
          m.calls += c;
          m.errors += e;
          m.denied += d;
          m.ms += ms;
          m.timed += timed;
          m.toolSet.add(name.slice(`mcp__${server}__`.length));
          m.proj.add(p.name);
        }
      }
      for (const e of s.events ?? []) {
        if (r && e.ts !== undefined && (e.ts < r.fromMs || e.ts > r.toMs)) continue;
        if (e.kind === 'api') totals.apiErrors++;
        if (e.kind === 'interrupted') totals.interrupts++;
        const key = e.kind === 'tool' ? `tool|${e.tool}|${fingerprint(e.text)}` : e.kind === 'api' ? `api|${fingerprint(e.text)}` : `${e.kind}|${e.tool ?? ''}`;
        const g =
          issues.get(key) ??
          issues
            .set(key, {
              id: crypto.createHash('sha1').update(key).digest('hex').slice(0, 10),
              kind: e.kind,
              tool: e.tool,
              title: e.kind === 'denied' ? `${e.tool ?? 'A tool'} denied (by you or a permission rule)` : e.kind === 'interrupted' ? `You interrupted ${e.tool ?? 'the agent'}` : e.text,
              count: 0,
              sessions: 0,
              projects: [],
              agents: [],
              sess: new Set(),
              proj: new Set(),
              agentSet: new Set(),
            })
            .get(key)!;
        g.count++;
        g.sess.add(`${s.tool}:${s.id}`);
        g.proj.add(p.name);
        g.agentSet.add(label(s.tool));
        if (e.ts && (!g.lastSeen || e.ts >= g.lastSeen)) {
          g.lastSeen = e.ts;
          if (e.kind === 'tool' || e.kind === 'api') g.title = e.text; // newest wording
          g.detail = e.detail;
        }
        if (e.ts && (!g.firstSeen || e.ts < g.firstSeen)) g.firstSeen = e.ts;
        if (!g.detail) g.detail = e.detail;
      }

      // model / version comparison (whole-session numbers)
      const requests = s.userMessages || s.turnMs?.length || 0;
      let out = 0;
      for (const u of sessionUsage(s).values()) out += u.output;
      const cost = bestCost(sessionCost(s));
      for (const [m, key] of [[models, primaryModel(s)], [versions, s.cliVersion ? `${label(s.tool)} ${s.cliVersion}` : undefined]] as const) {
        if (!key) continue;
        const row = cmp(m, key);
        row.sessions++;
        row.requests += requests;
        row.cost += cost;
        row.out += out;
        row.calls += calls;
        row.errs += errs;
        for (const t of s.turnMs ?? []) if (row.turns.length < 20_000) row.turns.push(t);
        const when = s.end ?? s.start;
        if (when && (!row.lastSeen || when > row.lastSeen)) row.lastSeen = when;
      }
    }
  }

  // configured MCP servers (Claude), even when never called
  for (const p of projects)
    for (const server of p.claudeConfig?.mcpServers ?? []) {
      const m = mcp.get(server) ?? mcp.set(server, { server, calls: 0, errors: 0, denied: 0, errorRate: 0, tools: [], projects: [], configuredIn: 0, ms: 0, timed: 0, toolSet: new Set(), proj: new Set() }).get(server)!;
      m.configuredIn++;
    }

  const rate = (e: number, c: number) => (c ? e / c : 0);
  const finishCmp = (m: typeof models) =>
    [...m.values()]
      .map(({ cost, out, calls, errs, turns, ...row }) => ({
        ...row,
        costPerRequest: row.requests && cost ? cost / row.requests : undefined,
        outputPerRequest: row.requests && out ? out / row.requests : undefined,
        toolErrorRate: calls ? errs / calls : undefined,
        medianRequestMs: median(turns),
      }))
      .sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0));

  return {
    from: r?.from,
    to: r?.to,
    label: r?.label,
    totals,
    tools: [...tools.values()]
      .map(({ ms, timed, proj, ...t }) => ({ ...t, errorRate: rate(t.errors, t.calls), avgMs: timed ? ms / timed : undefined, projects: proj.size }))
      .sort((a, b) => b.errors - a.errors || b.calls - a.calls),
    mcp: [...mcp.values()]
      .map(({ ms, timed, toolSet, proj, ...m }) => ({ ...m, errorRate: rate(m.errors, m.calls), avgMs: timed ? ms / timed : undefined, tools: [...toolSet].sort(), projects: [...proj].sort() }))
      .sort((a, b) => b.calls - a.calls || b.configuredIn - a.configuredIn),
    issues: [...issues.values()]
      .map(({ sess, proj, agentSet, ...g }) => ({ ...g, sessions: sess.size, projects: [...proj].sort(), agents: [...agentSet] }))
      .sort((a, b) => b.count - a.count || (b.lastSeen ?? 0) - (a.lastSeen ?? 0))
      .slice(0, 300),
    models: finishCmp(models),
    versions: finishCmp(versions).slice(0, 15),
    alerts: computeAlerts(projects, budgets, now),
  };
}

/** AIRECALL_BUDGET="day=20,week=100,month=300" (US dollars, API-price estimate). */
export function parseBudgets(v: string | undefined): Budgets {
  const out: Budgets = {};
  for (const part of (v ?? '').split(/[,;\s]+/)) {
    const m = /^(day|week|month)=(\d+(?:\.\d+)?)$/i.exec(part.trim());
    if (m) out[m[1]!.toLowerCase() as keyof Budgets] = Number(m[2]);
  }
  return out;
}

const usd = (n: number) => (n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`);

export function computeAlerts(projects: Project[], budgets: Budgets = {}, now = Date.now()): Alert[] {
  const alerts: Alert[] = [];
  // estimated cost per local day (recorded cost has no per-day split)
  const byDay = new Map<string, number>();
  for (const p of projects)
    for (const s of p.sessions)
      for (const [day, models] of Object.entries(s.usageDaily ?? {}))
        for (const [raw, u] of Object.entries(models ?? {})) {
          const model = safeKey(raw);
          if (model) byDay.set(day, (byDay.get(day) ?? 0) + (estimateCost(model, u) ?? 0));
        }
  const d = new Date(now);
  const dayAt = (back: number) => dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime());
  const daily = Array.from({ length: 31 }, (_, i) => ({ day: dayAt(30 - i), cost: byDay.get(dayAt(30 - i)) ?? 0 })); // oldest first, ends today
  const today = dayKey(now);
  const weekStart = dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime());
  const monthStart = dayKey(new Date(d.getFullYear(), d.getMonth(), 1).getTime());
  const spent = (since: string) => daily.filter((x) => x.day >= since && x.day <= today).reduce((n, x) => n + x.cost, 0);

  for (const [period, since] of [['day', today], ['week', weekStart], ['month', monthStart]] as const) {
    const b = budgets[period];
    if (!b) continue;
    const s = spent(since);
    if (s >= b) alerts.push({ level: 'over', kind: 'budget', text: `Over your ${period} budget: ${usd(s)} of ${usd(b)}` });
    else if (s >= 0.8 * b) alerts.push({ level: 'warn', kind: 'budget', text: `${Math.round((s / b) * 100)}% of your ${period} budget used: ${usd(s)} of ${usd(b)}` });
  }

  const todayCost = daily.at(-1)?.cost ?? 0;
  const prev = daily.slice(-8, -1);
  const avg = prev.length ? prev.reduce((n, x) => n + x.cost, 0) / prev.length : 0;
  if (todayCost >= 5 && todayCost > Math.max(2 * avg, avg + 5))
    alerts.push({ level: 'warn', kind: 'spike', text: `Today's cost ${usd(todayCost)} is ${avg ? `${(todayCost / avg).toFixed(1)}× your 7-day average (${usd(avg)})` : 'far above the last 7 days'}` });

  const weekAgo = now - 7 * 864e5, dayAgo = now - 864e5;
  const recentTools = new Map<string, { calls: number; errors: number }>();
  const api: string[] = [];
  for (const p of projects)
    for (const s of p.sessions) {
      if ((s.end ?? s.start ?? 0) < weekAgo) continue;
      if (s.maxRepeat && s.maxRepeat.count >= 5)
        alerts.push({
          level: 'warn',
          kind: 'loop',
          project: p.name,
          text: `${label(s.tool)} made the same ${s.maxRepeat.tool} call ${s.maxRepeat.count}× in a row in “${oneLine(s.title ?? s.id, 60)}” (${p.name})${s.maxRepeat.detail ? `: ${oneLine(s.maxRepeat.detail, 80)}` : ''}`,
        });
      for (const [name, st] of Object.entries(s.toolStats ?? {})) {
        const t = recentTools.get(name) ?? recentTools.set(name, { calls: 0, errors: 0 }).get(name)!;
        t.calls += num(st?.calls);
        t.errors += num(st?.errors);
      }
      for (const e of s.events ?? []) if (e.kind === 'api' && (e.ts ?? 0) >= dayAgo) api.push(e.text);
    }
  for (const [name, t] of recentTools)
    if (t.calls >= 10 && t.errors / t.calls >= 0.3)
      alerts.push({ level: 'warn', kind: 'tool', text: `${name} failed ${t.errors} of ${t.calls} calls in the last 7 days (${Math.round((t.errors / t.calls) * 100)}%)` });
  if (api.length >= 5) {
    const top = Object.entries(api.reduce<Record<string, number>>((a, x) => ((a[x] = (a[x] ?? 0) + 1), a), dict())).sort((a, b) => b[1] - a[1])[0]!;
    alerts.push({ level: 'warn', kind: 'api', text: `${api.length} API errors in the last 24 hours (mostly ${top[0]})` });
  }
  return alerts;
}

