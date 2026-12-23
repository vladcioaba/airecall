import fs from 'node:fs';
import type { Contribution, Session } from '../types.ts';
import { validSessionId } from '../resume.ts';
import { HOME, addDaily, dict, join, num, oneLine, readdir, redact, safeKey, str, text, toMs, Turns } from '../util.ts';

const DATA = join(process.env.XDG_DATA_HOME || join(HOME, '.local', 'share'), 'opencode');

/**
 * OpenCode (anomalyco/opencode, formerly sst/opencode). Schema taken from its source,
 * packages/core/src/{session,project}/sql.ts:
 *   ~/.local/share/opencode/opencode.db (or opencode-<channel>.db), SQLite
 *   session_v2 (older builds: session): id, directory, title, parent_id, time_created/updated,
 *     time_archived, tokens_input/output/reasoning/cache_read/cache_write, cost, model (JSON)
 *   session_message: session_id, type ('user' | 'assistant' | …), seq, data (JSON)
 * Child sessions (parent_id set) are subagents and are skipped. Resume: `opencode --session <id>`.
 * Opened read-only with query_only; every column is checked before use.
 */
export async function scanOpencode(): Promise<Contribution[]> {
  const out: Contribution[] = [];
  for (const name of readdir(DATA)) {
    if (!/^opencode(-[A-Za-z0-9._-]+)?\.db$/.test(name)) continue;
    const file = join(DATA, name);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile()) continue; // never follow a symlink
    try {
      out.push(...(await readDb(file)));
    } catch {
      /* locked, corrupt or a schema we don't know: skip this database */
    }
  }
  return out;
}

async function readDb(file: string): Promise<Contribution[]> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
    const table = tables.has('session_v2') ? 'session_v2' : tables.has('session') ? 'session' : undefined;
    if (!table) return [];
    const cols = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name));
    if (!cols.has('id') || !cols.has('directory')) return [];
    const pick = ['id', 'directory', 'title', 'parent_id', 'time_created', 'time_updated', 'time_archived', 'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write', 'cost', 'model'].filter((c) => cols.has(c));
    const rows = db.prepare(`SELECT ${pick.join(', ')} FROM ${table} ORDER BY ${cols.has('time_updated') ? 'time_updated' : 'id'} DESC LIMIT 5000`).all() as any[];

    const msgs = tables.has('session_message') ? db.prepare('SELECT type, data, time_created FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT 60') : undefined;
    const counts = tables.has('session_message') ? db.prepare("SELECT type, count(*) AS n FROM session_message WHERE session_id = ? GROUP BY type") : undefined;

    const byPath = new Map<string, Contribution>();
    for (const r of rows) {
      if (r.parent_id) continue; // subagent session
      const dir = str(r.directory);
      if (!dir || !validSessionId(r.id)) continue;
      const s: Session = { tool: 'opencode', id: r.id, file, userMessages: 0, assistantMessages: 0, toolCalls: 0, topTools: dict(), usageDaily: dict() };
      s.start = toMs(num(r.time_created) || undefined);
      s.end = toMs(num(r.time_updated) || undefined) ?? s.start;
      s.title = text(r.title);
      let model: string | undefined;
      try {
        model = safeKey(typeof r.model === 'string' ? JSON.parse(r.model)?.id : undefined);
      } catch {}
      if (model) s.models = [model];
      s.tokens = {
        input: num(r.tokens_input),
        output: num(r.tokens_output) + num(r.tokens_reasoning),
        cacheRead: num(r.tokens_cache_read),
        cacheWrite: num(r.tokens_cache_write),
      };
      if (num(r.cost) > 0) s.costUSD = num(r.cost);
      // whole-session usage on its last day (no per-message usage needed)
      if (s.end) addDaily(s.usageDaily!, s.end, model ?? 'unknown', s.tokens);

      if (counts) for (const c of counts.all(r.id) as { type: string; n: number }[]) {
        if (c.type === 'user') s.userMessages = num(c.n);
        else if (c.type === 'assistant') s.assistantMessages = num(c.n);
      }
      if (msgs) {
        // newest first: find the last prompt and the last reply that has text
        const turns = new Turns();
        let prompt: string | undefined, reply: { t: string; ts?: number } | undefined;
        for (const m of msgs.all(r.id) as { type: string; data: string; time_created: number }[]) {
          if (prompt && reply) break;
          let d: unknown;
          try { d = JSON.parse(m.data); } catch { continue; }
          const t = deepText(d);
          if (!t.trim()) continue;
          if (m.type === 'user' && !prompt) prompt = t;
          else if (m.type === 'assistant' && !reply && !prompt) reply = { t, ts: num(m.time_created) || undefined };
        }
        if (prompt) turns.onPrompt(prompt);
        if (reply) turns.onReply(reply.t, reply.ts);
        Object.assign(s, turns.result());
        if (prompt && !s.title) {
          s.title = oneLine(redact(prompt), 80);
          s.titleFromPrompt = true;
        }
      }
      const c = byPath.get(dir) ?? byPath.set(dir, { path: dir, tools: ['opencode'], sessions: [] }).get(dir)!;
      c.sessions!.push(s);
    }
    return [...byPath.values()];
  } finally {
    db.close();
  }
}

/** Visible text inside a message's JSON: `text` fields, skipping reasoning/thinking parts. Bounded. */
function deepText(v: unknown, depth = 0, out: string[] = []): string {
  if (depth > 6 || out.join('').length > 20_000) return out.join('\n');
  if (Array.isArray(v)) for (const x of v) deepText(x, depth + 1, out);
  else if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (o.type === 'reasoning' || o.type === 'thinking' || o.type === 'tool' || o.synthetic === true) return out.join('\n');
    if (typeof o.text === 'string') out.push(o.text);
    for (const k of ['content', 'parts', 'message']) if (k in o) deepText(o[k], depth + 1, out);
  }
  return out.join('\n');
}
