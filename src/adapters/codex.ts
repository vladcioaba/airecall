import fs from 'node:fs';
import path from 'node:path';
import type { Contribution, Session } from '../types.ts';
import { validSessionId } from '../resume.ts';
import { HOME, addDaily, clean, dict, eachJsonl, join, num, oneLine, readdir, redact, safeKey, str, toMs, Activity, ToolTracker, Turns } from '../util.ts';

const ROOT = process.env.CODEX_HOME ?? join(HOME, '.codex');

function originalTime(value: unknown): number | undefined {
  const ms = toMs(value);
  return ms && ms > 0 && ms <= 8.64e15 ? ms : undefined;
}

/**
 * OpenAI Codex CLI: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (and archived_sessions/, where
 * archived ones go). First record is `session_meta` with payload.cwd; `turn_context` names the model;
 * `response_item`s are messages and tool calls (function_call, local_shell_call, custom_tool_call such
 * as apply_patch); `event_msg` token_count carries the running total_token_usage. Codex puts its
 * environment and AGENTS.md text in as user messages: those aren't counted as prompts.
 * Desktop imports stamp the entire rollout with the import date. Only the task boundaries
 * keep the original times. A later native turn in that file has normal timestamps again.
 */
export async function scanCodex(): Promise<Contribution[]> {
  const out: Contribution[] = [];
  for (const file of [...walkRollouts(join(ROOT, 'sessions')), ...walkRollouts(join(ROOT, 'archived_sessions'))]) {
    let cwd = '';
    const s: Session = {
      tool: 'codex', id: path.basename(file, '.jsonl'), file, userMessages: 0, assistantMessages: 0, toolCalls: 0, topTools: dict(),
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usageDaily: dict(),
    };
    let model: string | undefined;
    let total = { input: 0, cached: 0, output: 0 }; // the last running total seen
    const models = new Set<string>();
    const turns = new Turns();
    const tracker = new ToolTracker();
    const activity = new Activity();
    let headerTime: number | undefined;
    let named = false; // this file's own header was read
    let importedStart: number | undefined;
    function recordTime(ts?: number) {
      activity.tick(ts);
      if (ts) {
        s.start = Math.min(s.start ?? ts, ts);
        s.end = Math.max(s.end ?? ts, ts);
      }
    }
    await eachJsonl(file, (o) => {
      const p = o.payload && typeof o.payload === 'object' ? o.payload : o;
      if (o.type === 'session_meta' || p.type === 'session_meta') {
        // a fork copies its parent's records, header included: only the first header is this session's own
        if (named) {
          cwd ||= str(p.cwd) ?? '';
          return;
        }
        named = true;
        // Defer the header until we know whether this is an imported session.
        headerTime = toMs(o.timestamp);
        cwd ||= str(p.cwd) ?? '';
        if (validSessionId(p.id)) s.id = p.id; // becomes `codex resume <id>`
        const v = str(p.cli_version);
        if (v && /^[\w.+-]{1,40}$/.test(v)) s.cliVersion = v;
        const br = str(p.git?.branch);
        if (br) s.branch = clean(br).slice(0, 200);
        return;
      }
      const imported = typeof p.turn_id === 'string' && p.turn_id.startsWith('external-import-turn-');
      if (p.type === 'task_started') importedStart = imported ? originalTime(p.started_at) : undefined;
      if (headerTime && !importedStart) recordTime(headerTime);
      headerTime = undefined;
      let ts = importedStart ?? toMs(o.timestamp);
      if (p.type === 'task_complete') {
        if (imported) ts = originalTime(p.completed_at) ?? importedStart ?? originalTime(p.started_at) ?? ts;
        importedStart = undefined;
      }
      recordTime(ts);
      if (o.type === 'turn_context') {
        const m = safeKey(p.model);
        if (m) models.add(m);
        if (m) model = m;
      }
      if (o.type === 'event_msg' && p.type === 'token_count' && p.info?.total_token_usage) {
        // a running total (OpenAI counting: input includes cached, output includes reasoning). Count what
        // it grew by, so a repeated event adds nothing; a smaller total starts a new count.
        const t = p.info.total_token_usage;
        const now = { input: num(t.input_tokens), cached: num(t.cached_input_tokens), output: num(t.output_tokens) };
        const fresh = now.input < total.input || now.output < total.output;
        const d = fresh ? now : { input: now.input - total.input, cached: Math.max(0, now.cached - total.cached), output: now.output - total.output };
        total = now;
        const usage = { input: Math.max(0, d.input - d.cached), output: d.output, cacheRead: d.cached, cacheWrite: 0 };
        if (usage.input || usage.output || usage.cacheRead) {
          s.tokens!.input += usage.input;
          s.tokens!.output += usage.output;
          s.tokens!.cacheRead += usage.cacheRead;
          addDaily(s.usageDaily!, ts, model ?? 'unknown', usage);
        }
      }
      if (p.type === 'message' && p.role === 'user') {
        const text = Array.isArray(p.content) ? p.content.map((c: any) => c?.text ?? '').join(' ') : '';
        // Codex's own context (<environment_context>, <user_instructions>, <permissions instructions>, AGENTS.md text) is not a prompt
        if (text && !/^\s*(<[\w-]+(?:\s+[\w-]+)?>|# AGENTS\.md instructions for )/.test(text)) {
          s.userMessages!++;
          turns.onPrompt(text, ts);
          if (!s.firstPrompt) s.firstPrompt = oneLine(redact(text), 200);
        }
      }
      if (p.type === 'message' && p.role === 'assistant') {
        s.assistantMessages!++;
        turns.onReply(Array.isArray(p.content) ? p.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('\n') : '', ts);
      }
      if (p.type === 'function_call' || p.type === 'local_shell_call' || p.type === 'custom_tool_call') {
        s.toolCalls!++;
        const n = safeKey(p.name) ?? safeKey(p.type);
        if (n) s.topTools![n] = (s.topTools![n] ?? 0) + 1;
        let args: unknown = p.action ?? p.arguments ?? (typeof p.input === 'string' ? { input: p.input } : undefined);
        if (typeof args === 'string') try { args = JSON.parse(args); } catch {}
        tracker.start(p.call_id, n, ts, args);
        turns.touch(ts);
      }
      if (p.type === 'function_call_output' || p.type === 'local_shell_call_output' || p.type === 'custom_tool_call_output') {
        // output: JSON {output, metadata:{exit_code}} (older) or text starting "Exit code: N"
        const raw = typeof p.output === 'string' ? p.output : typeof p.output?.content === 'string' ? p.output.content : '';
        let out = raw, code: number | undefined;
        try {
          const j = JSON.parse(raw);
          if (typeof j?.metadata?.exit_code === 'number') code = j.metadata.exit_code;
          if (typeof j?.output === 'string') out = j.output;
        } catch {
          const m = /^Exit code:\s*(\d+)/m.exec(raw);
          if (m) code = Number(m[1]);
        }
        tracker.end(p.call_id, ts, code !== undefined && code !== 0 || p.output?.success === false, out.replace(/^(Exit code:.*|Wall time:.*|Output:)\n?/gm, ''));
        turns.touch(ts);
      }
    });
    if (headerTime) recordTime(headerTime);
    if (!cwd || !validSessionId(s.id)) continue;
    s.models = [...models];
    Object.assign(s, turns.result(), tracker.result(), { activeDaily: activity.result() });
    s.title = s.firstPrompt ? oneLine(s.firstPrompt, 80) : undefined;
    const prompts = turns.prompts('codex');
    out.push({ path: cwd, tools: ['codex'], sessions: [s], prompts, promptCount: prompts.length });
  }
  return out;
}

/** Rollout files under `dir`; links (to files or folders) are not followed. */
function* walkRollouts(dir: string, depth = 0): Generator<string> {
  for (const name of readdir(dir)) {
    const p = join(dir, name);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (name.endsWith('.jsonl') && st?.isFile()) yield p;
    else if (depth < 4 && st?.isDirectory()) yield* walkRollouts(p, depth + 1);
  }
}
