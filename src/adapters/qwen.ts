import fs from 'node:fs';
import type { Contribution, Prompt, Session } from '../types.ts';
import { validSessionId } from '../resume.ts';
import { HOME, addDaily, clean, dict, eachJsonl, join, num, oneLine, readdir, redact, safeKey, str, text, toMs, Activity, Turns } from '../util.ts';

const ROOT = process.env.QWEN_HOME || join(HOME, '.qwen');

/**
 * Qwen Code (QwenLM/qwen-code). Format taken from its source,
 * packages/core/src/services/chatRecordingService.ts and config/storage.ts:
 *   ~/.qwen/projects/<cwd with non-alphanumerics as '-'>/chats/<sessionId>.jsonl
 *   one ChatRecord per line: { uuid, parentUuid, sessionId, timestamp, type: 'user'|'assistant'|'tool_result'|'system',
 *     subtype?, cwd, message?: { role, parts: [{ text }] }, usageMetadata?, model?, systemPayload? }
 *   title: system record subtype 'custom_title' → systemPayload.customTitle
 * Every record carries `cwd`, so the folder name (lossy) is never decoded. Resume: `qwen --resume <id>`.
 */
export async function scanQwen(): Promise<Contribution[]> {
  const byPath = new Map<string, Contribution>();
  const projects = join(ROOT, 'projects');
  for (const proj of readdir(projects)) {
    const chats = join(projects, proj, 'chats');
    for (const name of readdir(chats)) {
      if (!name.endsWith('.jsonl') || name.endsWith('.runtime.jsonl')) continue;
      const file = join(chats, name);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      const r = await parse(file, name.slice(0, -6));
      if (!r) continue;
      const c = byPath.get(r.cwd) ?? byPath.set(r.cwd, { path: r.cwd, tools: ['qwen'], sessions: [], prompts: [], promptCount: 0 }).get(r.cwd)!;
      c.sessions!.push(r.session);
      for (const x of r.prompts) c.prompts!.push(x);
      c.promptCount! += r.prompts.length;
    }
  }
  return [...byPath.values()];
}

const partsText = (m: any): string =>
  Array.isArray(m?.parts) ? m.parts.map((p: any) => (typeof p?.text === 'string' && !p.thought ? p.text : '')).join('') : '';

async function parse(file: string, fileId: string): Promise<{ cwd: string; session: Session; prompts: Prompt[] } | undefined> {
  const s: Session = {
    tool: 'qwen',
    id: fileId,
    file,
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    topTools: dict(),
    usageDaily: dict(),
  };
  let cwd = '';
  const models = new Set<string>();
  const turns = new Turns();
  const activity = new Activity();
  await eachJsonl(file, (o) => {
    if (!o || typeof o !== 'object') return;
    const ts = toMs(o.timestamp);
    activity.tick(ts);
    if (ts) {
      s.start = Math.min(s.start ?? ts, ts);
      s.end = Math.max(s.end ?? ts, ts);
    }
    if (!cwd) cwd = str(o.cwd) ?? '';
    if (typeof o.sessionId === 'string' && validSessionId(o.sessionId)) s.id = o.sessionId;
    if (o.type === 'system' && o.subtype === 'custom_title') s.title = text(o.systemPayload?.customTitle) ?? s.title;
    if (o.type === 'user' && !o.subtype) {
      const t = partsText(o.message);
      if (t.trim()) {
        s.userMessages!++;
        turns.onPrompt(t, ts);
        if (!s.firstPrompt) s.firstPrompt = oneLine(redact(t), 200);
      }
    } else if (o.type === 'assistant') {
      s.assistantMessages!++;
      turns.onReply(partsText(o.message), ts);
      for (const p of Array.isArray(o.message?.parts) ? o.message.parts : []) {
        const name = safeKey(p?.functionCall?.name);
        if (name) {
          s.toolCalls!++;
          s.topTools![name] = (s.topTools![name] ?? 0) + 1;
        }
      }
      const model = safeKey(o.model);
      if (model) models.add(model);
      const u = o.usageMetadata;
      if (u && typeof u === 'object') {
        // prompt count includes cached tokens; thinking tokens bill as output
        const cached = num(u.cachedContentTokenCount);
        const usage = { input: Math.max(0, num(u.promptTokenCount) - cached), output: num(u.candidatesTokenCount) + num(u.thoughtsTokenCount), cacheRead: cached, cacheWrite: 0 };
        s.tokens!.input += usage.input;
        s.tokens!.output += usage.output;
        s.tokens!.cacheRead += usage.cacheRead;
        addDaily(s.usageDaily!, ts, model ?? 'unknown', usage);
      }
    }
  });
  if (!cwd || !validSessionId(s.id) || (!s.userMessages && !s.assistantMessages)) return undefined;
  s.models = [...models];
  Object.assign(s, turns.result(), { activeDaily: activity.result() });
  s.title ??= s.firstPrompt ? oneLine(clean(s.firstPrompt), 80) : undefined;
  return { cwd, session: s, prompts: turns.prompts('qwen') };
}
