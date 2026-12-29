/**
 * Session timeline (agent tracing): each request you made, the model calls and tool calls it
 * caused, with timing, tokens, cost and failures. Read on demand from one Claude Code transcript;
 * nothing is kept in memory between calls. Text is redacted and shortened.
 */
import { estimateCost } from './pricing.ts';
import type { Session } from './types.ts';
import { callDetail, clean, eachJsonl, errorLine, num, oneLine, redact, resultText, safeKey, str, toMs } from './util.ts';

export interface TraceSpan {
  kind: 'llm' | 'tool';
  name: string;
  start: number;
  end?: number;
  model?: string;
  tokens?: { input: number; output: number; cacheRead: number; cacheWrite: number };
  cost?: number;
  error?: boolean;
  denied?: boolean;
  detail?: string;
  result?: string;
  subagent?: boolean;
}

export interface TraceTurn {
  prompt: string;
  start: number;
  end: number;
  spans: TraceSpan[];
  reply?: string;
  interrupted?: boolean;
  cost: number;
  tokens: number;
}

export interface Trace {
  tool: string;
  id: string;
  title?: string;
  start?: number;
  end?: number;
  cost: number;
  turns: TraceTurn[];
  /** turns or spans were dropped to stay small */
  truncated?: boolean;
}

const DENIED = /doesn't want to proceed|tool use was rejected|permission (to use|for this action) .{0,80}denied|was denied by|denied by (the )?user|user (denied|rejected)/i;
const MAX_TURNS = 2000, MAX_SPANS = 500;

export const canTrace = (s: Session) => s.tool === 'claude' && !!s.file && !s.archived;

/** Full prompt/reply text is kept up to `textMax` characters (export wants more than the UI). */
export async function buildTrace(s: Session, textMax = 2000): Promise<Trace | undefined> {
  if (!canTrace(s)) return undefined;
  const t: Trace = { tool: s.tool, id: s.id, title: s.title, start: s.start, end: s.end, cost: 0, turns: [] };
  const llm = new Map<string, TraceSpan>(); // message id -> span
  const tools = new Map<string, TraceSpan>(); // tool_use id -> span
  let turn: TraceTurn | undefined;
  let lastTs: number | undefined;
  const short = (v: string, n = textMax) => {
    const x = redact(clean(v)).trim();
    return x.length > n ? x.slice(0, n - 1) + '…' : x;
  };
  const push = (sp: TraceSpan) => {
    if (!turn) return;
    if (turn.spans.length < MAX_SPANS) turn.spans.push(sp);
    else t.truncated = true;
  };

  await eachJsonl(s.file!, (o) => {
    const ts = toMs(o.timestamp);
    if (!ts) return;
    if (o.type === 'user') {
      const c = o.message?.content;
      for (const b of Array.isArray(c) ? c : []) {
        if (b?.type !== 'tool_result') continue;
        const sp = typeof b.tool_use_id === 'string' ? tools.get(b.tool_use_id) : undefined;
        if (!sp) continue;
        sp.end = ts;
        const txt = resultText(b.content);
        if (/^\[Request interrupted/.test(txt)) {
          if (turn) turn.interrupted = true;
        } else if (b.is_error === true) {
          if (DENIED.test(txt)) sp.denied = true;
          else sp.error = true;
          sp.result = sp.denied ? 'denied' : errorLine(txt);
        }
      }
      const txt = typeof c === 'string' ? c : Array.isArray(c) ? c.find((b: any) => b?.type === 'text')?.text : undefined;
      const isResult = Array.isArray(c) && c.some((b: any) => b?.type === 'tool_result');
      if (!isResult && typeof txt === 'string' && !o.isSidechain && !o.isMeta && !o.isCompactSummary) {
        if (txt.startsWith('[Request interrupted')) {
          if (turn) turn.interrupted = true;
        } else if (!txt.startsWith('<') && txt.trim()) {
          if (t.turns.length >= MAX_TURNS) {
            t.truncated = true;
            t.turns.shift();
          }
          turn = { prompt: short(txt), start: ts, end: ts, spans: [], cost: 0, tokens: 0 };
          t.turns.push(turn);
        }
      }
    } else if (o.type === 'assistant' && o.message && typeof o.message === 'object') {
      if (!turn) {
        turn = { prompt: '(before your first message)', start: ts, end: ts, spans: [], cost: 0, tokens: 0 };
        t.turns.push(turn);
      }
      const m = o.message;
      const id = str(m.id) ?? str(o.uuid) ?? String(ts);
      let sp = llm.get(id);
      if (!sp) {
        const model = safeKey(m.model);
        sp = { kind: 'llm', name: o.isApiErrorMessage ? 'API error' : model ?? 'model', model, start: lastTs && lastTs <= ts ? lastTs : ts, end: ts, subagent: !!o.isSidechain || undefined };
        const u = m.usage;
        if (u && typeof u === 'object') {
          sp.tokens = { input: num(u.input_tokens), output: num(u.output_tokens), cacheRead: num(u.cache_read_input_tokens), cacheWrite: num(u.cache_creation_input_tokens) };
          const w1h = num(u.cache_creation?.ephemeral_1h_input_tokens);
          sp.cost = model ? estimateCost(model, { ...sp.tokens, cacheWrite1h: w1h }) : undefined;
          turn.cost += sp.cost ?? 0;
          turn.tokens += sp.tokens.input + sp.tokens.output + sp.tokens.cacheRead + sp.tokens.cacheWrite;
          t.cost += sp.cost ?? 0;
        }
        if (o.isApiErrorMessage) {
          sp.error = true;
          sp.result = oneLine(redact(clean(resultText(m.content))), 200);
        }
        llm.set(id, sp);
        push(sp);
      }
      sp.end = ts;
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type === 'text' && typeof b.text === 'string' && !o.isSidechain && !o.isApiErrorMessage) turn.reply = short(b.text);
        if (b?.type === 'tool_use') {
          const name = safeKey(b.name) ?? 'tool';
          const tsp: TraceSpan = { kind: 'tool', name, start: ts, detail: callDetail(name, b.input), subagent: !!o.isSidechain || undefined };
          if (typeof b.id === 'string') tools.set(b.id, tsp);
          push(tsp);
        }
      }
    } else return;
    lastTs = ts;
    if (turn && ts > turn.end) turn.end = ts;
  });
  return t;
}

const fmtMs = (ms: number) => (ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s`);
const big = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n));
const hms = (ms: number) => new Date(ms).toTimeString().slice(0, 8);

/** A session by its id or the start of it. A start that fits several sessions gives none, and how many. */
export function findSession(sessions: Session[], id: string): { session?: Session; matches: number } {
  const exact = sessions.find((s) => s.id === id);
  if (exact) return { session: exact, matches: 1 };
  const hits = sessions.filter((s) => s.id.startsWith(id));
  const matches = new Set(hits.map((s) => s.id)).size;
  return { session: matches === 1 ? hits[0] : undefined, matches };
}

/** Plain-text timeline for the terminal (and for agents): the last `limit` requests. */
export function traceText(t: Trace, limit = 30): string {
  const w: string[] = [];
  const turns = t.turns.slice(-limit);
  w.push(`Session ${t.id}${t.title ? ` · ${t.title}` : ''} · ${t.turns.length} requests · ≈ $${t.cost.toFixed(2)}${t.turns.length > turns.length ? ` · showing the last ${turns.length} (--limit N)` : ''}`);
  for (const u of turns) {
    w.push('', `${new Date(u.start).toISOString().slice(0, 10)} ${hms(u.start)} ▶ ${oneLine(u.prompt, 160)}  (${fmtMs(u.end - u.start)}, ≈ $${u.cost.toFixed(2)}, ${big(u.tokens)} tokens${u.interrupted ? ', interrupted' : ''})`);
    for (const sp of u.spans) {
      const dur = sp.end !== undefined ? fmtMs(sp.end - sp.start) : 'no result';
      const mark = sp.error ? ' ✗' : sp.denied ? ' ⊘ denied' : '';
      const what = sp.kind === 'llm' ? `model ${sp.name}${sp.tokens ? `  out ${big(sp.tokens.output)} · in ${big(sp.tokens.input + sp.tokens.cacheRead + sp.tokens.cacheWrite)}` : ''}` : `tool  ${sp.name}${sp.detail ? `  ${oneLine(sp.detail, 100)}` : ''}`;
      w.push(`   ${hms(sp.start)} ${dur.padStart(7)}  ${sp.subagent ? '(subagent) ' : ''}${what}${mark}${sp.result && (sp.error || sp.denied) ? `  ${oneLine(sp.result, 120)}` : ''}`);
    }
    if (u.reply) w.push(`   ◀ ${oneLine(u.reply, 200)}`);
  }
  return w.join('\n') + '\n';
}
