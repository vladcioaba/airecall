import fs from 'node:fs';
import type { Contribution, Prompt, Session } from '../types.ts';
import { validSessionId } from '../resume.ts';
import { HOME, addDaily, dict, eachJsonl, join, num, oneLine, readJson, readText, readdir, redact, safeKey, stat, str, text, toMs, Activity, ToolTracker, Turns } from '../util.ts';

const GHOME = process.env.GEMINI_CLI_HOME || HOME;
// runtime state lives in ~/.gemini, or ~/.cache/.gemini when the CLI runs under macOS sandbox-exec
const ROOTS = [join(GHOME, '.gemini'), join(GHOME, '.cache', '.gemini')];

/**
 * Google Gemini CLI (format read from its source, google-gemini/gemini-cli, packages/core):
 *   ~/.gemini/projects.json                  { projects: { "<abs project path>": "<slug>" } }
 *   ~/.gemini/tmp/<slug>/.project_root       the project path (same mapping, per folder)
 *   ~/.gemini/tmp/<slug>/chats/session-*.jsonl
 *       line 1: { sessionId, projectHash, startTime, lastUpdated, kind }
 *       then message records { id, timestamp, type: 'user'|'gemini'|..., content, toolCalls?, tokens?, model? }
 *       plus edits: { $set: {...} }, { $patch: {...} }, { $rewindTo: id }
 *   older versions: chats/session-*.json holding one full ConversationRecord.
 * Subagent chats (chats/<parent-id>/*.jsonl) are not counted yet.
 * Resume: `gemini --resume <sessionId>` from the project folder.
 */
export async function scanGemini(): Promise<Contribution[]> {
  const byPath = new Map<string, Contribution>();
  for (const root of ROOTS) await scanRoot(root, byPath);
  return [...byPath.values()];
}

async function scanRoot(ROOT: string, byPath: Map<string, Contribution>): Promise<void> {
  const tmp = join(ROOT, 'tmp');
  if (!stat(tmp)?.isDirectory()) return;

  // slug -> project path: the registry first, then each folder's .project_root marker
  const slugToPath = new Map<string, string>();
  const reg = readJson<any>(join(ROOT, 'projects.json'));
  if (reg?.projects && typeof reg.projects === 'object') {
    for (const [p, slug] of Object.entries<unknown>(reg.projects)) if (typeof slug === 'string' && /^[a-z0-9-]{1,120}$/.test(slug)) slugToPath.set(slug, p);
  }

  for (const slug of readdir(tmp)) {
    if (!/^[a-z0-9-]{1,120}$/.test(slug)) continue; // also skips legacy sha256 dirs we can't map back
    const dir = join(tmp, slug);
    const root = slugToPath.get(slug) ?? readText(join(dir, '.project_root'))?.trim();
    if (!root) continue;
    const chats = join(dir, 'chats');
    for (const name of readdir(chats)) {
      if (!name.startsWith('session-') || !/\.jsonl?$/.test(name)) continue;
      const file = join(chats, name);
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st?.isFile()) continue; // no symlinks, no dirs
      const r = await parseSession(file);
      if (!r) continue;
      const c = byPath.get(root) ?? byPath.set(root, { path: root, tools: ['gemini'], sessions: [], prompts: [], promptCount: 0 }).get(root)!;
      c.sessions!.push(r.s);
      for (const x of r.prompts) c.prompts!.push(x);
      c.promptCount! += r.prompts.length;
    }
  }
}

type Msg = { id: string; ts?: number; type: string; content: unknown; toolCalls?: unknown[]; tokens?: any; model?: string };

/** Text of a Gemini PartListUnion: a string, a part, or a list of parts with `text`. */
function partsText(c: unknown): string {
  if (typeof c === 'string') return c;
  const list = Array.isArray(c) ? c : c && typeof c === 'object' ? [c] : [];
  return list.map((p: any) => (typeof p === 'string' ? p : typeof p?.text === 'string' && !p.thought ? p.text : '')).join('');
}

async function parseSession(file: string): Promise<{ s: Session; prompts: Prompt[] } | undefined> {
  let meta: any = {};
  const msgs = new Map<string, Msg>(); // insertion order = conversation order; re-appended ids replace in place
  const add = (o: any) => {
    if (typeof o?.id !== 'string' || typeof o.type !== 'string') return;
    msgs.set(o.id, { id: o.id, ts: toMs(o.timestamp), type: o.type, content: o.content, toolCalls: Array.isArray(o.toolCalls) ? o.toolCalls : undefined, tokens: o.tokens, model: str(o.model) });
  };
  const rewind = (id: unknown) => {
    let hit = false;
    for (const k of [...msgs.keys()]) if ((hit ||= k === id)) msgs.delete(k);
    if (!hit) msgs.clear(); // unknown target: the CLI clears everything too
  };
  const patch = (p: any) => {
    const one = (u: any) => {
      const m = typeof u?.id === 'string' ? msgs.get(u.id) : undefined;
      if (m && u.content !== undefined) m.content = u.content;
    };
    one(p);
    if (Array.isArray(p?.updates)) p.updates.forEach(one);
    if (Array.isArray(p?.removeIds)) for (const id of p.removeIds) if (typeof id === 'string') msgs.delete(id);
  };

  if (file.endsWith('.json')) {
    const rec = readJson<any>(file); // legacy: one full record
    if (!rec || typeof rec !== 'object') return undefined;
    meta = rec;
    for (const m of Array.isArray(rec.messages) ? rec.messages : []) add(m);
  } else {
    let first = true;
    await eachJsonl(file, (o) => {
      if (!o || typeof o !== 'object') return;
      if (first) {
        first = false;
        if (typeof o.sessionId === 'string') return void (meta = { ...o });
      }
      if ('$rewindTo' in o) rewind(o.$rewindTo);
      else if (o.$patch && typeof o.$patch === 'object') patch(o.$patch);
      else if (o.$set && typeof o.$set === 'object') {
        const { messages, ...rest } = o.$set;
        Object.assign(meta, rest);
        if (Array.isArray(messages)) { msgs.clear(); messages.forEach(add); } // legacy full checkpoint
      } else add(o);
    });
  }
  if (meta.kind === 'subagent' || !validSessionId(meta.sessionId)) return undefined;

  const s: Session = {
    tool: 'gemini',
    id: meta.sessionId,
    file,
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    topTools: dict(),
    usageDaily: dict(),
  };
  const models = new Set<string>();
  const turns = new Turns();
  const tracker = new ToolTracker();
  const activity = new Activity();
  for (const ms of [toMs(meta.startTime), toMs(meta.lastUpdated)]) if (ms) { s.start = Math.min(s.start ?? ms, ms); s.end = Math.max(s.end ?? ms, ms); }
  for (const m of msgs.values()) {
    if (m.ts) { s.start = Math.min(s.start ?? m.ts, m.ts); s.end = Math.max(s.end ?? m.ts, m.ts); }
    activity.tick(m.ts);
    if (m.type === 'user') {
      const t = partsText(m.content);
      if (!t.trim() || t.startsWith('/')) continue; // slash commands aren't prompts
      s.userMessages!++;
      turns.onPrompt(t, m.ts);
      if (!s.firstPrompt) s.firstPrompt = oneLine(redact(t), 200);
    } else if (m.type === 'gemini') {
      s.assistantMessages!++;
      turns.onReply(partsText(m.content), m.ts);
      for (const tc of (m.toolCalls ?? []) as any[]) {
        s.toolCalls!++;
        const n = safeKey(tc?.name);
        if (n) s.topTools![n] = (s.topTools![n] ?? 0) + 1;
        // ToolCallRecord: status 'success' | 'error' | 'cancelled' (you declined it)
        const id = str(tc?.id) ?? `${m.id}:${s.toolCalls}`;
        tracker.start(id, tc?.name, m.ts, tc?.args);
        const done = toMs(tc?.timestamp) ?? m.ts;
        if (tc?.status === 'cancelled') tracker.end(id, done, true, 'denied by user');
        else tracker.end(id, done, tc?.status === 'error', tc?.resultDisplay ?? tc?.result);
      }
      const model = safeKey(m.model);
      if (model) models.add(model);
      const t = m.tokens;
      if (t && typeof t === 'object') {
        // Gemini's prompt count includes cached tokens; thinking tokens bill as output
        const cached = num(t.cached);
        const usage = { input: Math.max(0, num(t.input) - cached), output: num(t.output) + num(t.thoughts), cacheRead: cached, cacheWrite: 0 };
        s.tokens!.input += usage.input;
        s.tokens!.output += usage.output;
        s.tokens!.cacheRead += usage.cacheRead;
        addDaily(s.usageDaily!, m.ts, model ?? 'unknown', usage);
      }
    }
  }
  if (!s.userMessages && !s.assistantMessages) return undefined; // empty session file
  s.models = [...models];
  Object.assign(s, turns.result(), tracker.result(), { activeDaily: activity.result() });
  s.title = text(meta.summary) ?? (s.firstPrompt ? oneLine(s.firstPrompt, 80) : undefined);
  return { s, prompts: turns.prompts('gemini') };
}
