import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Contribution, Prompt, Session } from '../types.ts';
import { validSessionId } from '../resume.ts';
import { HOME, dict, eachJsonl, join, oneLine, str, text } from '../util.ts';

const ROOT = () => join(HOME, '.gemini', 'antigravity-cli');

/**
 * Google Antigravity CLI (`agy`). Layout read from its data folder (no published format):
 *   ~/.gemini/antigravity-cli/conversation_summaries.db   SQLite, table conversation_summaries:
 *     conversation_id, title, preview, step_count, last_modified_time, last_user_input_time
 *     ('2026-12-09 13:42:57.662137+00:00'), workspace_uris (JSON list of file:// URIs),
 *     parent_conversation_id / nesting_depth (subagents), killed
 *   ~/.gemini/antigravity-cli/history.jsonl               { display, timestamp, workspace, conversationId? }
 *   ~/.gemini/antigravity-cli/conversations/<id>.db       the conversation itself (protobuf steps: not read)
 *   ~/.gemini/antigravity-cli/presence/<id>.lock          there while the conversation is open in agy
 * Opened read-only with query_only; the table and its columns are checked before use; links are not
 * followed. Resume: `agy --conversation <id>`.
 * The Antigravity app (~/.gemini/antigravity) keeps its own conversations; those aren't read yet.
 */
export async function scanAntigravity(): Promise<Contribution[]> {
  const root = ROOT();
  const byPath = new Map<string, Contribution>();
  const at = (p: string) => byPath.get(p) ?? byPath.set(p, { path: p, tools: ['antigravity'], sessions: [], prompts: [], promptCount: 0 }).get(p)!;

  // prompts you typed, per folder (and per conversation when the line says)
  const prompts = new Map<string, Prompt[]>();
  const seen = new Set<string>();
  const hist = join(root, 'history.jsonl');
  if (fs.lstatSync(hist, { throwIfNoEntry: false })?.isFile()) await eachJsonl(hist, (h) => {
    const ws = folder(str(h.workspace));
    const display = text(h.display);
    // epoch ms; anything else (missing, seconds, garbage) is kept as "no time" rather than 1970
    const ts = typeof h.timestamp === 'number' && Number.isFinite(h.timestamp) && h.timestamp > 1e12 ? h.timestamp : 0;
    if (!ws || !display) return;
    const sid = validSessionId(h.conversationId) ? h.conversationId : undefined;
    const key = `${ws}\0${ts}\0${display}`;
    if (seen.has(key)) {
      // the same prompt is logged again once its conversation exists: keep the one that names it
      if (sid) for (const p of prompts.get(ws) ?? []) if (p.ts === ts && p.text === display) p.sid ??= sid;
      return;
    }
    seen.add(key);
    (prompts.get(ws) ?? prompts.set(ws, []).get(ws)!).push({ tool: 'antigravity', text: display, ts, sid });
  });

  const file = join(root, 'conversation_summaries.db');
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    try {
      for (const { path: p, session } of await readSummaries(file, root)) at(p).sessions!.push(session);
    } catch {
      /* locked, corrupt or a schema we don't know */
    }
  }

  for (const [ws, list] of prompts) {
    const c = at(ws);
    list.sort((a, b) => b.ts - a.ts);
    for (const x of list) c.prompts!.push(x);
    c.promptCount! += list.length;
    for (const s of c.sessions!) {
      const mine = list.filter((x) => x.sid === s.id);
      if (!mine.length) continue;
      s.userMessages = mine.length;
      s.lastPrompt = oneLine(mine[0]!.text, 300);
      s.firstPrompt = oneLine(mine[mine.length - 1]!.text, 200);
      const first = mine.findLast((x) => x.ts > 0)?.ts;
      if (first) s.start = Math.min(s.start ?? Infinity, first);
    }
  }
  return [...byPath.values()];
}

/** An absolute folder path without a trailing separator (a root stays a root), or undefined. */
function folder(p: string | undefined): string | undefined {
  if (!p || !(p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p))) return undefined;
  const root = path.parse(p).root;
  const t = p.replace(/[\\/]+$/, '');
  return t.length < root.length ? root : t; // a root written with extra slashes is still the root
}

/** '2026-12-09 13:42:57.662137+00:00' → epoch ms */
function when(v: unknown): number | undefined {
  if (typeof v !== 'string') return undefined;
  const ms = Date.parse(v.trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1'));
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

async function readSummaries(file: string, root: string): Promise<{ path: string; session: Session }[]> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    // a table, not a view (a view could make this read anything, slowly)
    if (!(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'").get() as { n: number }).n) return [];
    const cols = new Set((db.prepare('PRAGMA table_info(conversation_summaries)').all() as { name: string }[]).map((r) => r.name));
    if (!cols.has('conversation_id') || !cols.has('workspace_uris')) return [];
    const pick = ['conversation_id', 'title', 'last_modified_time', 'last_user_input_time', 'workspace_uris', 'parent_conversation_id', 'nesting_depth'].filter((c) => cols.has(c));
    const order = cols.has('last_modified_time') ? ' ORDER BY last_modified_time DESC' : cols.has('last_user_input_time') ? ' ORDER BY last_user_input_time DESC' : '';
    const rows = db.prepare(`SELECT ${pick.join(', ')} FROM conversation_summaries${order} LIMIT 5000`).all() as any[]; // newest 5000
    const out: { path: string; session: Session }[] = [];
    for (const r of rows) {
      if (!validSessionId(r.conversation_id) || r.parent_conversation_id || Number(r.nesting_depth) > 0) continue; // subagents
      let uris: unknown;
      try {
        uris = JSON.parse(String(r.workspace_uris));
      } catch {
        continue;
      }
      const first = Array.isArray(uris) ? uris.find((u) => typeof u === 'string' && u.startsWith('file://')) : undefined;
      if (!first) continue;
      let dir: string | undefined;
      try {
        dir = folder(fileURLToPath(first));
      } catch {
        continue;
      }
      if (!dir) continue;
      const conv = join(root, 'conversations', `${r.conversation_id}.db`);
      const s: Session = { tool: 'antigravity', id: r.conversation_id, userMessages: 0, toolCalls: 0, topTools: dict() };
      if (fs.lstatSync(conv, { throwIfNoEntry: false })?.isFile()) s.file = conv;
      // agy holds presence/<id>.lock while the conversation is open (and refuses to delete it then)
      if (fs.lstatSync(join(root, 'presence', `${r.conversation_id}.lock`), { throwIfNoEntry: false })?.isFile()) s.running = true;
      s.title = text(r.title);
      s.end = when(r.last_modified_time) ?? when(r.last_user_input_time);
      s.start = when(r.last_user_input_time) ?? s.end;
      out.push({ path: dir, session: s });
    }
    return out;
  } finally {
    db.close();
  }
}
