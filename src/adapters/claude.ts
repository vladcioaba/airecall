import fs from 'node:fs';
import path from 'node:path';
import type { Contribution, MemoryFile, MemoryUse, Outcome, Prompt, Session } from '../types.ts';
import { validSessionId } from '../resume.ts';
import {
  HOME, addDaily, clean, dict, eachJsonl, encodeClaudePath, join, num, oneLine, parseFrontmatter, pidAlive, readJson, readText, readdir, redact,
  safeKey, skillName, stat, str, text, toMs,
  Activity, DENIED, ToolTracker, Turns, isCorrection, memoryTouch, resultText,
} from '../util.ts';

const ROOT = join(HOME, '.claude');
const PROJECTS = join(ROOT, 'projects');

/** Skill descriptions as Claude Code listed them to the agent (covers built-in skills with no file on disk). */
export const listedSkillDescriptions = new Map<string, string>();

/** Claude Code: transcripts, prompt history, ~/.claude.json registry, memory dirs, live sessions. */
export async function scanClaude(): Promise<Contribution[]> {
  const out: Contribution[] = [];
  const encodedToPath = new Map<string, string>(); // encoded dir -> real path

  // 1) Transcripts (real cwd is inside each record; folder names are lossy)
  const files = readdir(PROJECTS).flatMap((dir) => readdir(join(PROJECTS, dir)).filter((f) => f.endsWith('.jsonl')).map((f) => ({ dir, f, file: join(PROJECTS, dir, f) })));
  // A forked session starts with a copy of its parent's records. Oldest file first, so a copied record
  // counts for the session it came from, and only once.
  const owner = new Map<string, string>();
  const parsed = new Map<string, Parsed>();
  const born = new Map(files.map(({ file }) => { const st = stat(file); return [file, st?.birthtimeMs || st?.mtimeMs || 0]; }));
  for (const { file } of [...files].sort((a, b) => born.get(a.file)! - born.get(b.file)!)) {
    const s = await parseTranscript(file, owner);
    if (!s) continue;
    // subagent transcripts live in <session>/subagents/*.jsonl and bill to the parent session
    const subDir = join(file.replace(/\.jsonl$/, ''), 'subagents');
    for (const sf of readdir(subDir)) if (sf.endsWith('.jsonl')) await parseTranscript(join(subDir, sf), owner, s);
    parsed.set(file, s);
  }
  for (const { dir, file } of files) {
    const s = parsed.get(file);
    if (s) {
      finishSkills(s);
      Object.assign(s.session, s.tracker.result(), { activeDaily: s.activity.result() });
      if (s.skills.names.size && s.session.skills) {
        s.session.skills.offered = s.skills.names.size;
        s.session.skills.listTokens = Math.round(s.skills.chars / 4);
        s.session.skills.names = [...s.skills.names];
      } else if (s.skills.names.size)
        s.session.skills = { used: {}, offered: s.skills.names.size, listTokens: Math.round(s.skills.chars / 4), names: [...s.skills.names] };
      // cost-state is a snapshot Claude Code writes now and then; once the session (or a subagent)
      // used the API after it, it undercounts, and the token estimate is the better number
      // a fork's snapshot also carries its parent's cost
      if (s.costStale || s.copied || !(num(s.session.costUSD) > 0)) delete s.session.costUSD;
      encodedToPath.set(dir, s.cwd);
      out.push({ path: s.cwd, tools: ['claude'], sessions: [s.session] });
    }
  }

  // 2) Prompt history: survives transcript cleanup
  const history = new Map<string, Prompt[]>();
  await eachJsonl(join(ROOT, 'history.jsonl'), (h) => {
    const project = str(h.project);
    const display = text(h.display);
    if (!project || !display) return;
    const ts = toMs(h.timestamp) ?? 0;
    const list = history.get(project) ?? [];
    list.push({ tool: 'claude', text: display, ts, sid: validSessionId(h.sessionId) ? h.sessionId : undefined });
    history.set(project, list);
  });
  for (const [p, prompts] of history) {
    out.push({ path: p, tools: ['claude'], prompts, promptCount: prompts.length });
    encodedToPath.set(encodeClaudePath(p), p);
  }

  // 3) ~/.claude.json project registry
  const cfg = readJson<any>(join(HOME, '.claude.json'));
  const registry = cfg?.projects && typeof cfg.projects === 'object' ? cfg.projects : {};
  for (const [p, v] of Object.entries<any>(registry)) {
    encodedToPath.set(encodeClaudePath(p), p);
    out.push({
      path: p,
      tools: ['claude'],
      claudeConfig: {
        mcpServers: Object.keys(v?.mcpServers && typeof v.mcpServers === 'object' ? v.mcpServers : {}).map(clean).slice(0, 100),
        allowedTools: Array.isArray(v?.allowedTools) ? v.allowedTools.length : 0,
        lastCostUSD: typeof v?.lastCost === 'number' ? v.lastCost : undefined,
        lastSessionId: validSessionId(v?.lastSessionId) ? v.lastSessionId : undefined,
      },
    });
  }

  // 4) Memory dirs: ~/.claude/projects/<encoded>/memory/*.md
  // A symlinked memory/ folder is followed (people sync memory that way); symlinked .md files inside are still refused below.
  for (const dir of readdir(PROJECTS)) {
    const memDir = join(PROJECTS, dir, 'memory');
    const files = readdir(memDir).filter((f) => f.endsWith('.md'));
    if (!files.length) continue;
    const real = encodedToPath.get(dir) ?? guessPathFromEncoded(dir);
    const memory: MemoryFile[] = [];
    for (const f of files) {
      const p = join(memDir, f);
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(p);
      } catch {
        continue;
      }
      if (!lst.isFile()) continue; // refuse symlinks (memory/leak.md -> ~/.ssh/id_rsa)
      const raw = readText(p);
      if (raw === undefined) continue;
      const { meta, body } = parseFrontmatter(raw);
      memory.push({
        tool: 'claude',
        name: clean(f),
        path: p,
        type: safeKey(meta.type) ?? (f === 'MEMORY.md' ? 'index' : undefined),
        description: text(meta.description),
        content: clean(redact(body)).replace(/\r/g, ''),
        mtime: lst.mtimeMs,
      });
    }
    out.push({ path: real, tools: ['claude'], memory });
  }

  // 5) Live sessions: ~/.claude/sessions/<pid>.json
  for (const f of readdir(join(ROOT, 'sessions'))) {
    if (!f.endsWith('.json')) continue;
    const s = readJson<any>(join(ROOT, 'sessions', f));
    const pid = Number(s?.pid);
    if (!str(s?.cwd) || !Number.isInteger(pid) || pid <= 1 || !validSessionId(s?.sessionId) || !pidAlive(pid)) continue;
    out.push({
      path: s.cwd,
      tools: ['claude'],
      sessions: [{ tool: 'claude', id: s.sessionId, running: true, start: toMs(s.startedAt), title: '(running now)' }],
    });
  }

  return out;
}

/**
 * Best effort when no other source knows the real path:
 *   POSIX   '-Users-x-Work-foo' -> '/Users/x/Work/foo'
 *   Windows 'C--Users-x-foo'    -> 'C:\\Users\\x\\foo'
 */
function guessPathFromEncoded(dir: string): string {
  const drive = /^([A-Za-z])--(.*)$/.exec(dir);
  if (drive && process.platform === 'win32') {
    const root = `${drive[1].toUpperCase()}:\\`;
    return resolveEncoded(root, drive[2]) ?? root + drive[2].replace(/-/g, '\\');
  }
  return resolveEncoded('/', dir.replace(/^-/, '')) ?? dir.replace(/-/g, '/'); // fallback: lossy, flagged missing later
}

/** Walk the real filesystem, matching directory names whose encoding is a prefix of the remainder. */
function resolveEncoded(base: string, rest: string, depth = 0): string | undefined {
  if (!rest) return base;
  if (depth > 12) return undefined;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return undefined;
  }
  // longest names first so "my-game" wins over "my"; cap fan-out on huge directories
  const dirs = entries.filter((e) => e.isDirectory()).slice(0, 5000).sort((a, b) => b.name.length - a.name.length);
  for (const e of dirs) {
    const enc = encodeClaudePath(e.name);
    if (rest === enc) return join(base, e.name);
    if (rest.startsWith(enc + '-')) {
      const found = resolveEncoded(join(base, e.name), rest.slice(enc.length + 1), depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

interface Parsed {
  cwd: string;
  session: Session;
  models: Set<string>;
  seenMsg: Set<string>;
  /** shared with subagent transcripts: their tool calls and failures count for the session */
  tracker: ToolTracker;
  activity: Activity;
  /** time of the last record before the latest cost-state snapshot (that record has no timestamp) */
  costAt?: number;
  /** API usage was recorded after the snapshot */
  costStale?: boolean;
  /** some records are another session's (a fork): not counted again */
  copied?: boolean;
  /** skills offered in the transcript's skill listings, their size, and /commands you typed */
  skills: { names: Set<string>; chars: number; typed: Map<string, { n: number; last?: number }>; invoked: Map<string, number | undefined> };
}

/**
 * Typed /commands count as skill use only when the session offered a skill by that name
 * (built-ins like /model are not skills). `/review` also matches a plugin's `plugin:review`.
 */
function finishSkills(p: Parsed): void {
  const { names, typed } = p.skills;
  for (const [cmd, t] of typed) {
    let name = names.has(cmd) ? cmd : undefined;
    if (!name) {
      const hits = [...names].filter((n) => n.endsWith(':' + cmd));
      if (hits.length === 1) name = hits[0];
    }
    if (name) p.tracker.useSkill(name, t.last, 'you', t.n);
  }
  // Claude Code lists what was loaded; count those the calls above missed (once each)
  for (const [name, ts] of p.skills.invoked) if (!(name in p.tracker.skills)) p.tracker.useSkill(name, ts, 'agent');
}

/** "API Error: 529 {…overloaded_error…}" → "API 529 overloaded_error" (groups as one issue). */
function apiError(content: unknown): string {
  const t = resultText(content);
  const code = /API Error:?\s*(\d{3})/i.exec(t)?.[1];
  const type = /"type"\s*:\s*"(\w+_error)"/.exec(t)?.[1] ?? /\b(overloaded|rate.?limit\w*|timeout|timed out|connection \w+)/i.exec(t)?.[1];
  return code || type ? `API ${[code, type].filter(Boolean).join(' ')}` : oneLine(redact(clean(t)), 160) || 'API error';
}

/**
 * Parse one transcript. With `parent`, it's a subagent transcript: usage, tool calls and models
 * are added to the parent session (de-duplicated by message id); prompts/title are ignored.
 * `owner`: which session each record was first seen in, over the whole scan.
 */
async function parseTranscript(file: string, owner: Map<string, string>, parent?: Parsed): Promise<Parsed | undefined> {
  let cwd = '';
  const fileId = path.basename(file, '.jsonl');
  if (!parent && !validSessionId(fileId)) return undefined; // ids become shell arguments later
  const s: Session = parent?.session ?? {
    tool: 'claude',
    id: fileId,
    file,
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
    topTools: dict(),
    usageDaily: dict(),
  };
  const models = parent?.models ?? new Set<string>();
  const seenMsg = parent?.seenMsg ?? new Set<string>();
  const tracker = parent?.tracker ?? new ToolTracker();
  const activity = parent?.activity ?? new Activity();
  const turns = parent ? undefined : new Turns();
  const p: Pick<Parsed, 'costAt' | 'costStale' | 'copied'> = parent ?? {};
  const skills: Parsed['skills'] = parent?.skills ?? { names: new Set(), chars: 0, typed: new Map(), invoked: new Map() };
  let lastTs: number | undefined;
  const memUse: Record<string, MemoryUse> = (s.memoryUse ??= dict());
  const touched = (file: string) => (memUse[path.normalize(clean(file)).slice(0, 1000)] ??= { loads: 0, reads: 0, writes: 0 });
  const side = (): Outcome => ({ requests: 0, corrections: 0, interrupts: 0, denied: 0, calls: 0, errors: 0, output: 0 });
  // the main conversation only: a subagent has its own context
  const outcome = parent ? undefined : (s.outcome = { with: side(), without: side() });
  let context = outcome?.without; // until the memory index is put in context

  await eachJsonl(file, (o) => {
    const ts = toMs(o.timestamp);
    const rid = (o.type === 'assistant' ? str(o.message?.id) : undefined) ?? str(o.uuid);
    if (rid && !owner.has(rid)) owner.set(rid, s.id);
    const copied = !!rid && owner.get(rid) !== s.id;
    if (copied) p.copied = true;
    const now = copied ? undefined : context;
    if (ts) {
      lastTs = ts;
      s.start = Math.min(s.start ?? ts, ts);
      s.end = Math.max(s.end ?? ts, ts);
    }
    if (parent) {
      // subagents: their model calls and tool results; prompts and titles belong to the main session
      if (o.type !== 'assistant' && o.type !== 'user') return;
    } else {
      if (!copied) activity.tick(ts);
      if (!cwd) cwd = str(o.cwd) ?? '';
      const branch = str(o.gitBranch);
      if (branch && branch !== 'HEAD') s.branch = clean(branch).slice(0, 200);
      const v = str(o.version);
      if (v && /^[\w.+-]{1,40}$/.test(v)) s.cliVersion = v;
    }

    switch (o.type) {
      case 'attachment': {
        // the skills Claude Code offered the agent: a full list, then additions (isInitial: false)
        const a = o.attachment;
        if (a?.type === 'instructions') {
          for (const f of Array.isArray(a.files) ? a.files.slice(0, 200) : []) {
            if (typeof f?.path !== 'string' || !f.path) continue;
            const u = touched(f.path);
            u.loads++;
            if (ts) u.lastLoad = ts;
            if (f.type === 'AutoMem' && typeof f.content === 'string' && f.content.trim() && outcome) context = outcome.with;
          }
          break;
        }
        // skills loaded in this session, re-attached after a compaction (a backstop for the Skill calls)
        if (a?.type === 'invoked_skills') {
          for (const x of Array.isArray(a.skills) ? a.skills.slice(0, 200) : []) {
            const k = skillName(x?.name);
            if (k && skills.invoked.size < 200 && !skills.invoked.has(k)) skills.invoked.set(k, ts);
          }
          break;
        }
        if (parent || a?.type !== 'skill_listing') break;
        for (const n of Array.isArray(a.names) ? a.names.slice(0, 2000) : []) {
          const k = skillName(n);
          if (k && skills.names.size < 2000) skills.names.add(k);
        }
        if (typeof a.content === 'string') {
          skills.chars += a.content.length;
          for (const m of a.content.slice(0, 400_000).matchAll(/^- (\S+?): (.+)$/gm)) {
            const k = skillName(m[1]);
            if (k && listedSkillDescriptions.size < 5000) listedSkillDescriptions.set(k, oneLine(redact(m[2]!), 300));
          }
        }
        break;
      }
      case 'ai-title':
        s.title = text(o.aiTitle) ?? s.title;
        break;
      case 'cost-state':
        if (parent) break;
        if (typeof o.totalCostUSD === 'number') {
          s.costUSD = num(o.totalCostUSD);
          p.costAt = lastTs;
          p.costStale = false;
        }
        if (typeof o.totalLinesAdded === 'number') s.linesAdded = num(o.totalLinesAdded);
        if (typeof o.totalLinesRemoved === 'number') s.linesRemoved = num(o.totalLinesRemoved);
        break;
      case 'user': {
        const c = o.message?.content;
        for (const b of Array.isArray(c) ? c : []) {
          if (b?.type !== 'tool_result') continue;
          if (!copied) tracker.end(b.tool_use_id, ts, b.is_error === true, b.content);
          if (now && b.is_error === true) {
            if (DENIED.test(resultText(b.content))) now.denied++;
            else now.errors++;
          }
        }
        if (o.isSidechain || parent) break;
        const txt = typeof c === 'string' ? c : Array.isArray(c) ? c.find((b: any) => b?.type === 'text')?.text : undefined;
        const isToolResult = Array.isArray(c) && c.some((b: any) => b?.type === 'tool_result');
        if (isToolResult) turns?.touch(ts);
        if (!copied && typeof txt === 'string' && txt.startsWith('[Request interrupted')) tracker.event({ kind: 'interrupted', text: 'interrupted by you', ts });
        if (now && typeof txt === 'string' && txt.startsWith('[Request interrupted')) now.interrupts++;
        if (!copied && typeof txt === 'string' && txt.startsWith('<command-')) {
          // a /command you typed: <command-name>/review</command-name> (a skill if the session offered one by that name)
          const cmd = skillName(/<command-name>([^<]{1,130})<\/command-name>/.exec(txt)?.[1]);
          if (cmd && (skills.typed.has(cmd) || skills.typed.size < 200)) {
            const t = skills.typed.get(cmd) ?? { n: 0 };
            t.n++;
            if (ts) t.last = ts;
            skills.typed.set(cmd, t);
          }
        }
        if (now && !isToolResult && !o.isMeta && !o.isCompactSummary && typeof txt === 'string' && txt.trim() && !/^(<|\[Request interrupted)/.test(txt)) {
          now.requests++;
          if (isCorrection(txt)) now.corrections++;
        }
        if (!isToolResult && !o.isMeta && !o.isCompactSummary) turns?.onPrompt(txt, ts, false); // prompt list comes from history.jsonl
        if (!isToolResult && typeof txt === 'string' && txt) {
          s.userMessages!++;
          if (!s.firstPrompt && !txt.startsWith('<')) s.firstPrompt = oneLine(redact(txt), 200); // redact BEFORE truncating
        }
        break;
      }
      case 'assistant': {
        const m = o.message;
        if (!m || typeof m !== 'object') break;
        const model = safeKey(m.model);
        if (model && !model.startsWith('<')) models.add(model);
        if (!copied && o.isApiErrorMessage === true) tracker.event({ kind: 'api', text: apiError(m.content), ts });
        turns?.touch(ts);
        for (const b of Array.isArray(m.content) ? m.content : []) {
          if (!o.isSidechain && b?.type === 'text' && o.isApiErrorMessage !== true) turns?.onReply(b.text, ts);
          if (b?.type === 'tool_use' && !copied) {
            s.toolCalls!++;
            const name = safeKey(b.name);
            if (name) s.topTools![name] = (s.topTools![name] ?? 0) + 1;
            tracker.start(b.id, b.name, ts, b.input);
            if (now) now.calls++;
            for (const m of memoryTouch(name ?? '', b.input)) {
              const u = touched(m.file);
              if (m.write) {
                u.writes++;
                if (ts && ts < (u.firstWrite ?? Infinity)) u.firstWrite = ts;
              } else {
                u.reads++;
                if (ts) u.lastRead = Math.max(u.lastRead ?? 0, ts);
              }
            }
          }
        }
        // one API message may be split over several records: count usage once per message id
        const mid = str(m.id) ?? str(o.uuid);
        if (mid) {
          if (seenMsg.has(mid)) break;
          seenMsg.add(mid);
        }
        if (!parent) s.assistantMessages!++;
        const u = m.usage;
        if (!copied && u && typeof u === 'object') {
          // cache_creation splits writes by TTL; 1-hour writes cost 2 × input vs 1.25 × for 5-minute.
          // Without the split (older transcripts) everything counts as 5-minute.
          const cc = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : undefined;
          const w5m = num(cc?.ephemeral_5m_input_tokens);
          const w1h = num(cc?.ephemeral_1h_input_tokens);
          const cacheWrite = Math.max(num(u.cache_creation_input_tokens), w5m + w1h);
          const usage = {
            input: num(u.input_tokens),
            output: num(u.output_tokens),
            cacheRead: num(u.cache_read_input_tokens),
            cacheWrite,
            cacheWrite1h: Math.min(w1h, cacheWrite),
          };
          s.tokens!.input += usage.input;
          s.tokens!.output += usage.output;
          if (now) now.output += usage.output;
          s.tokens!.cacheRead += usage.cacheRead;
          s.tokens!.cacheWrite += usage.cacheWrite;
          s.tokens!.cacheWrite1h = num(s.tokens!.cacheWrite1h) + usage.cacheWrite1h;
          // main transcript: any usage after the snapshot (file order); subagents: by time
          if (s.costUSD !== undefined && (!parent || (ts && (p.costAt === undefined || ts > p.costAt)))) p.costStale = true;
          if (!model?.startsWith('<')) addDaily(s.usageDaily!, ts, model ?? 'unknown', usage);
        }
        break;
      }
    }
  });

  s.models = [...models];
  if (turns) Object.assign(s, turns.result());
  if (parent) return parent;
  if (!cwd) return undefined;
  return { cwd, session: s, models, seenMsg, tracker, activity, skills, ...p };
}
