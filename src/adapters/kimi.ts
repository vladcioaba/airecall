import fs from 'node:fs';
import path from 'node:path';
import type { Contribution, Session } from '../types.ts';
import { validSessionId } from '../resume.ts';
import { HOME, dict, eachJsonl, join, oneLine, readJson, readText, redact, str, text, toMs, Activity, Turns } from '../util.ts';

const ROOT = process.env.KIMI_CODE_HOME || join(HOME, '.kimi-code');

/**
 * Kimi Code CLI (MoonshotAI/kimi-code). Layout from its docs (guides/sessions.md) and its own
 * importer (packages/minidb/bench/import-kimi-code.ts):
 *   ~/.kimi-code/session_index.jsonl            one { sessionId, sessionDir, workDir } per line
 *   <sessionDir>/state.json                     { title, createdAt, updatedAt }
 *   <sessionDir>/agents/main/wire.jsonl         events; { type: 'context.append_message', message: { role, content: [{ type: 'text', text }] } }
 * Token usage isn't read yet. Resume: `kimi --session <id>` (or `kimi --continue`).
 */
export async function scanKimi(): Promise<Contribution[]> {
  const index = readText(join(ROOT, 'session_index.jsonl'), 16 * 1024 * 1024);
  if (!index) return [];
  const sessionsRoot = path.resolve(ROOT, 'sessions');
  const byPath = new Map<string, Contribution>();
  const seen = new Set<string>();
  for (const line of index.split('\n')) {
    let meta: any;
    try { meta = JSON.parse(line); } catch { continue; }
    const id = meta?.sessionId, dir = str(meta?.sessionDir), cwd = str(meta?.workDir);
    if (!validSessionId(id) || !dir || !cwd || seen.has(id)) continue;
    // the index is just data: only follow session dirs that really are under ~/.kimi-code/sessions
    const real = path.resolve(dir);
    if (!real.startsWith(sessionsRoot + path.sep) || !fs.lstatSync(real, { throwIfNoEntry: false })?.isDirectory()) continue;
    seen.add(id);
    const state = readJson<any>(join(real, 'state.json')) ?? {};
    const s: Session = { tool: 'kimi', id, file: real, userMessages: 0, assistantMessages: 0, toolCalls: 0, topTools: dict() };
    s.title = text(state.title);
    s.start = toMs(state.createdAt);
    s.end = toMs(state.updatedAt) ?? s.start;
    const turns = new Turns();
    const activity = new Activity();
    const wire = join(real, 'agents', 'main', 'wire.jsonl');
    if (fs.lstatSync(wire, { throwIfNoEntry: false })?.isFile()) {
      await eachJsonl(wire, (o) => {
        if (o?.type === 'context.append_message' && o.message && Array.isArray(o.message.content)) {
          const t = o.message.content.map((c: any) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : '')).join('');
          if (!t.trim()) return;
          const ts = toMs(o.timestamp ?? o.ts);
          activity.tick(ts);
          if (o.message.role === 'user') {
            s.userMessages!++;
            turns.onPrompt(t, ts);
            if (!s.firstPrompt) s.firstPrompt = oneLine(redact(t), 200);
          } else if (o.message.role === 'assistant') {
            s.assistantMessages!++;
            turns.onReply(t, ts);
          }
        } else if (o?.type === 'context.append_loop_event' && o.event?.type === 'tool.call') s.toolCalls!++;
      });
    }
    Object.assign(s, turns.result(), { activeDaily: activity.result() });
    s.title ??= s.firstPrompt ? oneLine(s.firstPrompt, 80) : undefined;
    const c = byPath.get(cwd) ?? byPath.set(cwd, { path: cwd, tools: ['kimi'], sessions: [], prompts: [], promptCount: 0 }).get(cwd)!;
    c.sessions!.push(s);
    for (const x of turns.prompts('kimi')) (c.prompts!.push(x), c.promptCount!++);
  }
  return [...byPath.values()];
}
