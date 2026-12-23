import fs from 'node:fs';
import type { Contribution, Session } from '../types.ts';
import { validSessionId } from '../resume.ts';
import { HOME, addDaily, dict, join, num, oneLine, redact, str, text, toMs, Turns } from '../util.ts';

/**
 * Goose (aaif-goose/goose, formerly block/goose). Schema from crates/goose/src/session/session_manager.rs:
 *   <data dir>/sessions/sessions.db, SQLite
 *     sessions(id, name, description, session_type, working_dir, created_at, updated_at,
 *              [accumulated_]input/output/cache_read/cache_write_tokens, accumulated_cost)
 *     messages(session_id, role, content_json, created_timestamp)
 *   data dir: ~/.local/share/goose (macOS, Linux), %APPDATA%\Block\goose\data (Windows)
 * Resume: `goose session --resume --session-id <id>`. Read-only, query_only, columns checked first.
 */
const DB =
  process.platform === 'win32'
    ? join(process.env.APPDATA || join(HOME, 'AppData', 'Roaming'), 'Block', 'goose', 'data', 'sessions', 'sessions.db')
    : join(process.env.XDG_DATA_HOME || join(HOME, '.local', 'share'), 'goose', 'sessions', 'sessions.db');

/** SQLite CURRENT_TIMESTAMP text is UTC without a zone ("2026-11-20 10:00:00"). */
const sqlTime = (v: unknown): number | undefined =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(v) ? toMs(v.replace(' ', 'T') + 'Z') : toMs(v);

export async function scanGoose(): Promise<Contribution[]> {
  if (!fs.lstatSync(DB, { throwIfNoEntry: false })?.isFile()) return [];
  try {
    return await readDb();
  } catch {
    return []; // locked, corrupt or unknown schema
  }
}

async function readDb(): Promise<Contribution[]> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(DB, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    // a real table only: a view (say, a recursive one in a crafted file) could hang the scan
    if (!(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get() as { n: number }).n) return [];
    const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map((r) => r.name));
    if (!cols.has('id') || !cols.has('working_dir')) return [];
    const want = ['id', 'name', 'description', 'session_type', 'working_dir', 'created_at', 'updated_at', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'accumulated_input_tokens', 'accumulated_output_tokens', 'accumulated_cache_read_tokens', 'accumulated_cache_write_tokens', 'accumulated_cost'].filter((c) => cols.has(c));
    const rows = db.prepare(`SELECT ${want.join(', ')} FROM sessions ORDER BY ${cols.has('updated_at') ? 'updated_at' : 'id'} DESC LIMIT 5000`).all() as any[];
    const hasMsgs = (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get() as { n: number }).n > 0;
    const recent = hasMsgs ? db.prepare('SELECT role, content_json, created_timestamp FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT 60') : undefined;
    const counts = hasMsgs ? db.prepare('SELECT role, count(*) AS n FROM messages WHERE session_id = ? GROUP BY role') : undefined;

    const byPath = new Map<string, Contribution>();
    for (const r of rows) {
      if (r.session_type && r.session_type !== 'user') continue; // sub-agents, scheduled jobs
      const cwd = str(r.working_dir);
      if (!cwd || !validSessionId(r.id)) continue;
      const s: Session = { tool: 'goose', id: r.id, file: DB, userMessages: 0, assistantMessages: 0, toolCalls: 0, topTools: dict(), usageDaily: dict() };
      s.title = text(r.name) || text(r.description);
      s.start = sqlTime(r.created_at);
      s.end = sqlTime(r.updated_at) ?? s.start;
      const acc = r.accumulated_input_tokens != null;
      s.tokens = {
        input: num(acc ? r.accumulated_input_tokens : r.input_tokens),
        output: num(acc ? r.accumulated_output_tokens : r.output_tokens),
        cacheRead: num(acc ? r.accumulated_cache_read_tokens : r.cache_read_tokens),
        cacheWrite: num(acc ? r.accumulated_cache_write_tokens : r.cache_write_tokens),
      };
      if (num(r.accumulated_cost) > 0) s.costUSD = num(r.accumulated_cost);
      if (s.end) addDaily(s.usageDaily!, s.end, 'unknown', s.tokens);
      if (counts) for (const c of counts.all(r.id) as { role: string; n: number }[]) {
        if (c.role === 'user') s.userMessages = num(c.n);
        else if (c.role === 'assistant') s.assistantMessages = num(c.n);
      }
      if (recent) {
        let prompt: string | undefined, reply: { t: string; ts?: number } | undefined;
        for (const m of recent.all(r.id) as { role: string; content_json: string; created_timestamp: number }[]) {
          if (prompt) break;
          let content: unknown;
          try { content = JSON.parse(m.content_json); } catch { continue; }
          const t = Array.isArray(content) ? content.map((c: any) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('') : '';
          if (!t.trim()) continue;
          if (m.role === 'user') prompt = t;
          else if (m.role === 'assistant' && !reply) reply = { t, ts: num(m.created_timestamp) ? num(m.created_timestamp) * (num(m.created_timestamp) < 1e12 ? 1000 : 1) : undefined };
        }
        const turns = new Turns();
        if (prompt) turns.onPrompt(prompt);
        if (reply) turns.onReply(reply.t, reply.ts);
        Object.assign(s, turns.result());
        if (!s.title && prompt) {
          s.title = oneLine(redact(prompt), 80);
          s.titleFromPrompt = true;
        }
      }
      const c = byPath.get(cwd) ?? byPath.set(cwd, { path: cwd, tools: ['goose'], sessions: [] }).get(cwd)!;
      c.sessions!.push(s);
    }
    return [...byPath.values()];
  } finally {
    db.close();
  }
}
