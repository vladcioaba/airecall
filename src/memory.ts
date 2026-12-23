/**
 * Memory report: what your AI tools know in every project (global instruction files, agent memory, MCP
 * servers, hooks, plugins), which memory notes reach the agent, and whether they seem to help.
 *
 * "Seem to": transcripts show when Claude Code put the memory index in context, which notes were opened,
 * and what happened next. They don't show why the agent did something. So this reports evidence:
 *  - outcomes of requests made with the memory index in context, against requests without it, same projects
 *  - for feedback and user notes: how often your prompts brought the same thing up before and after saving
 * and says when there is too little of it. Nothing is sent anywhere and nothing is written.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ScanResult } from './scan.ts';
import { skillInventory } from './skills.ts';
import { TOOLS } from './tools.ts';
import type { MemoryFile, Outcome, Project, Prompt } from './types.ts';
import { HOME, clean, oneLine, readJson, readText, readdir, redact, tildify, tomlTopLevel } from './util.ts';

/** fewer requests than this on either side: no conclusion */
export const MIN_REQUESTS = 30;
/** Claude Code puts only the first 200 lines of MEMORY.md in context */
const INDEX_LINES = 200;

export interface GlobalFile {
  tool: string;
  name: string;
  path: string;
  shown: string;
  size: number;
  mtime: number;
  /** a link: listed, not read */
  link?: boolean;
  content?: string;
}

export interface NoteRow {
  project: string;
  projectId: string;
  projectExists: boolean;
  name: string;
  type?: string;
  description?: string;
  saved: number;
  mtime: number;
  /** rough size in tokens when opened */
  tokens: number;
  /** listed in MEMORY.md, so the agent can know it exists */
  indexed: boolean;
  /** sessions that had this note's index in context since it was saved */
  reached: number;
  opened: number;
  edited: number;
  lastOpened?: number;
  again?: Again;
}

/** Prompts that bring up what a note says, before and after it was saved. */
export interface Again {
  before: number;
  beforeOf: number;
  after: number;
  afterOf: number;
  verdict: 'holding' | 'less' | 'repeated' | 'silent' | 'early';
  /** the matching prompts after saving, newest first, so you can judge the match */
  examples: { ts: number; text: string }[];
}

export interface Side extends Outcome {
  sessions: number;
}
export interface Compare {
  with: Side;
  without: Side;
  /** too few requests on one side */
  thin: boolean;
}

export interface MemoryReport {
  totals: { notes: number; projects: number; unindexed: number; opened: number; indexTokens: number; sessions: number; sessionsWithMemory: number; since?: number };
  effect: Compare & { projects: (Compare & { id: string; name: string })[] };
  notes: NoteRow[];
  /** index lines that point at a note that is gone, and indexes too long to load whole */
  problems: { project: string; text: string }[];
  global: {
    files: GlobalFile[];
    agents: { tool: string; name: string; description?: string }[];
    mcp: { tool: string; name: string; calls: number; sessions: number }[];
    hooks: { event: string; command: string }[];
    plugins: { id: string; enabled: boolean }[];
  };
  skills: { total: number; used: number; idle: number; thin: boolean; listTokens: number; top: { name: string; uses: number; sessions: number; lastUsed?: number }[] };
}

const label = (t: string) => TOOLS[t]?.label ?? t;
const tokens = (chars: number) => Math.round(chars / 4);
const emptySide = (): Side => ({ sessions: 0, requests: 0, corrections: 0, interrupts: 0, denied: 0, calls: 0, errors: 0, output: 0 });

function addTo(a: Side, b: Outcome): void {
  if (!b.requests && !b.calls) return;
  a.sessions++;
  for (const k of ['requests', 'corrections', 'interrupts', 'denied', 'calls', 'errors', 'output'] as const) a[k] += b[k];
}
const thinSides = (a: Side, b: Side) => a.requests < MIN_REQUESTS || b.requests < MIN_REQUESTS;

// ---------- "did you have to say it again?" ----------

const STOP = new Set(
  'about after again also always and any are because been before being but can could did does doing done each for from had has have how into its just like make more most must need never not now off one only other our out over own per project same should some such than that the their them then there these they this those through too under until use used user using very was were what when where which while who why will with without would yes you your file files memory note feedback claude agent work want wants said'.split(' '),
);
/** longer prompts are mostly pasted output, which matches anything */
const MAX_PROMPT = 400;
const stem = (w: string) => (w.length > 5 ? w.replace(/(ing|ed|es|s)$/, '') : w.length > 3 ? w.replace(/s$/, '') : w);
const words = (s: string) => new Set((s.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []).filter((w) => !STOP.has(w)).map(stem));

/** How often prompts bring up a note's subject, before and after `saved`. Undefined: too few words to match on. */
export function saidAgain(note: { name: string; description?: string; saved: number }, prompts: Prompt[]): Again | undefined {
  const keys = words(`${note.name.replace(/\.md$/, '').replace(/[_-]/g, ' ')} ${note.description ?? ''}`);
  const usable = prompts.filter((p) => p.ts && p.text.length <= MAX_PROMPT && !p.text.startsWith('/')).map((p) => ({ p, words: words(p.text) }));
  // words the project uses all the time (its name, "deploy") say nothing about this note
  if (usable.length >= 40)
    for (const k of [...keys]) if (usable.filter((x) => x.words.has(k)).length > usable.length * 0.04) keys.delete(k);
  if (keys.size < 3) return undefined;
  const need = keys.size <= 5 ? 2 : 3;
  const out: Again = { before: 0, beforeOf: 0, after: 0, afterOf: 0, verdict: 'early', examples: [] };
  for (const { p, words: said } of usable) {
    // the conversation the note was saved in is not a repeat
    if (Math.abs(p.ts - note.saved) < 30 * 60_000) continue;
    const after = p.ts > note.saved;
    if (after) out.afterOf++;
    else out.beforeOf++;
    let n = 0;
    for (const w of said) if (keys.has(w)) n++;
    if (n < need) continue;
    if (!after) out.before++;
    else {
      out.after++;
      out.examples.push({ ts: p.ts, text: oneLine(p.text, 200) });
    }
  }
  out.examples = out.examples.sort((a, b) => b.ts - a.ts).slice(0, 5);
  if (out.afterOf >= 20) {
    const was = out.beforeOf >= 20 ? out.before / out.beforeOf : undefined;
    out.verdict = !out.after ? (out.before ? 'holding' : 'silent') : was && out.after / out.afterOf <= was / 2 ? 'less' : 'repeated';
  }
  return out;
}

// ---------- global setup ----------

const GLOBAL_FILES: [tool: string, rel: string][] = [
  ['claude', '.claude/CLAUDE.md'],
  ['codex', '.codex/AGENTS.md'],
  ['codex', '.codex/AGENTS.override.md'],
  ['gemini', '.gemini/GEMINI.md'],
  ['copilot-cli', '.copilot/copilot-instructions.md'],
  ['opencode', '.config/opencode/AGENTS.md'],
  ['qwen', '.qwen/QWEN.md'],
];

function globalFile(tool: string, file: string, name: string): GlobalFile | undefined {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st || !(st.isFile() || st.isSymbolicLink())) return undefined;
  const base = { tool, name: clean(name), path: file, shown: tildify(file), size: st.size, mtime: st.mtimeMs };
  if (st.isSymbolicLink()) return { ...base, link: true };
  const raw = readText(file, 64 * 1024);
  return { ...base, content: raw === undefined ? undefined : clean(redact(raw)) };
}

function globalFiles(): GlobalFile[] {
  const out: (GlobalFile | undefined)[] = GLOBAL_FILES.map(([tool, rel]) => globalFile(tool, path.join(HOME, ...rel.split('/')), path.basename(rel)));
  const rules = path.join(HOME, '.claude', 'rules');
  for (const f of readdir(rules).slice(0, 200)) if (f.endsWith('.md')) out.push(globalFile('claude', path.join(rules, f), `rules/${f}`));
  // memory Claude Code subagents keep for themselves, in every project
  const agents = path.join(HOME, '.claude', 'agent-memory');
  for (const a of readdir(agents).slice(0, 100))
    for (const f of readdir(path.join(agents, a)).slice(0, 100)) if (f.endsWith('.md')) out.push(globalFile('claude', path.join(agents, a, f), `${a}/${f}`));
  return out.filter((x): x is GlobalFile => !!x);
}

function globalSetup(projects: Project[]): MemoryReport['global'] {
  const agents: MemoryReport['global']['agents'] = [];
  for (const [tool, rel] of [['claude', '.claude/agents'], ['copilot-cli', '.copilot/agents'], ['opencode', '.config/opencode/agents']] as const) {
    const dir = path.join(HOME, ...rel.split('/'));
    for (const f of readdir(dir).slice(0, 200)) {
      if (!f.endsWith('.md')) continue;
      const d = /^description:\s*(.+)$/m.exec(readText(path.join(dir, f), 16 * 1024) ?? '')?.[1];
      agents.push({ tool, name: clean(f.replace(/(\.agent)?\.md$/, '')), description: d && oneLine(redact(d), 200) });
    }
  }

  const servers: [string, string][] = [];
  const named = (tool: string, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) for (const n of Object.keys(v).slice(0, 100)) servers.push([tool, clean(n)]);
  };
  named('claude', readJson<any>(path.join(HOME, '.claude.json'))?.mcpServers);
  named('gemini', readJson<any>(path.join(HOME, '.gemini', 'settings.json'))?.mcpServers);
  named('copilot-cli', readJson<any>(path.join(HOME, '.copilot', 'mcp-config.json'))?.mcpServers);
  const toml = (readText(path.join(HOME, '.codex', 'config.toml')) ?? '').split('\n');
  const top = tomlTopLevel(toml);
  toml.forEach((l, i) => {
    const m = top[i] ? /^\s*\[\s*mcp_servers\.(?:"([^"]+)"|([\w-]+))\s*\]/.exec(l) : null;
    if (m) servers.push(['codex', clean(m[1] ?? m[2]!)]);
  });
  const mcp = servers.map(([tool, name]) => {
    const prefix = `mcp__${name.replace(/[^A-Za-z0-9_-]/g, '_')}__`;
    let calls = 0, sessions = 0;
    for (const p of projects)
      for (const s of p.sessions) {
        if (s.tool !== tool) continue;
        const n = Object.entries(s.topTools ?? {}).reduce((sum, [t, c]) => sum + (t.startsWith(prefix) ? c : 0), 0);
        calls += n;
        if (n) sessions++;
      }
    return { tool, name, calls, sessions };
  });

  const settings = readJson<any>(path.join(HOME, '.claude', 'settings.json'));
  const hooks: MemoryReport['global']['hooks'] = [];
  for (const [event, groups] of Object.entries<any>(settings?.hooks && typeof settings.hooks === 'object' ? settings.hooks : {}))
    for (const g of Array.isArray(groups) ? groups.slice(0, 50) : [])
      for (const h of Array.isArray(g?.hooks) ? g.hooks.slice(0, 50) : [])
        if (typeof h?.command === 'string') hooks.push({ event: clean(event), command: oneLine(redact(h.command), 200) });
  const plugins = Object.entries<unknown>(settings?.enabledPlugins && typeof settings.enabledPlugins === 'object' ? settings.enabledPlugins : {}).map(([id, on]) => ({ id: clean(id), enabled: on !== false }));
  return { files: globalFiles(), agents, mcp, hooks, plugins };
}

// ---------- the report ----------

/** When a note was first written: its file's age, or an earlier write seen in a transcript. */
function savedAt(m: MemoryFile, firstWrite?: number): number {
  const birth = fs.statSync(m.path, { throwIfNoEntry: false })?.birthtimeMs || m.mtime;
  return Math.min(birth, m.mtime || birth, firstWrite ?? Infinity);
}

export function memoryReport(scan: Pick<ScanResult, 'projects' | 'history'>, projects = scan.projects): MemoryReport {
  // use per file, over every session: a note can be opened from another project
  const use = new Map<string, { loadedAt: number[]; reads: number; writes: number; first?: number; lastRead?: number }>();
  let sessions = 0, sessionsWithMemory = 0, since: number | undefined;
  for (const p of scan.projects)
    for (const s of p.sessions)
      for (const [file, u] of Object.entries(s.memoryUse ?? {})) {
        const x = use.get(file) ?? use.set(file, { loadedAt: [], reads: 0, writes: 0 }).get(file)!;
        if (u.loads) x.loadedAt.push(u.lastLoad ?? 0);
        x.reads += u.reads;
        x.writes += u.writes;
        if (u.firstWrite && u.firstWrite < (x.first ?? Infinity)) x.first = u.firstWrite;
        if (u.lastRead && u.lastRead > (x.lastRead ?? 0)) x.lastRead = u.lastRead;
      }

  const notes: NoteRow[] = [];
  const problems: MemoryReport['problems'] = [];
  const perProject: MemoryReport['effect']['projects'] = [];
  const all = { with: emptySide(), without: emptySide() };
  let indexTokens = 0, withNotes = 0;
  for (const p of projects) {
    const sides = { with: emptySide(), without: emptySide() };
    for (const s of p.sessions) {
      if (!s.outcome) continue;
      // an index was there, yet no load was logged (an older Claude Code): it can't count as "without"
      const unknown = !s.outcome.with.requests && !!s.start && p.memory.some((m) => m.name === 'MEMORY.md' && savedAt(m) < s.start!);
      if (unknown) continue;
      sessions++;
      if (s.outcome.with.requests) sessionsWithMemory++;
      if (s.start && s.start < (since ?? Infinity)) since = s.start;
      addTo(sides.with, s.outcome.with);
      addTo(sides.without, s.outcome.without);
    }
    if (sides.with.requests) perProject.push({ id: p.id, name: p.name, ...sides, thin: thinSides(sides.with, sides.without) });
    // pooled only over projects that have both: otherwise it compares projects, not memory
    if (sides.with.requests && sides.without.requests)
      for (const k of ['with', 'without'] as const) {
        const n = all[k].sessions + sides[k].sessions;
        addTo(all[k], sides[k]);
        all[k].sessions = n;
      }

    const own = p.memory.filter((m) => m.tool === 'claude');
    if (!own.length) continue;
    withNotes++;
    // two folders can land on one project (a moved folder): each note goes with the index beside it
    const index = new Map(own.filter((m) => m.name === 'MEMORY.md').map((m) => [path.dirname(m.path), m]));
    for (const [dir, m] of index) {
      indexTokens += tokens(m.content.length);
      const lines = m.content.trimEnd().split('\n').length;
      if (lines > INDEX_LINES) problems.push({ project: p.name, text: `MEMORY.md has ${lines} lines: Claude Code loads only the first ${INDEX_LINES}` });
      const gone = [...m.content.matchAll(/\]\(([A-Za-z0-9][\w. -]*\.md)\)/g)].map((x) => x[1]!).filter((n) => !own.some((o) => o.name === n && path.dirname(o.path) === dir));
      if (gone.length) problems.push({ project: p.name, text: `MEMORY.md points at ${gone.length === 1 ? 'a note that is' : `${gone.length} notes that are`} gone: ${gone.slice(0, 5).join(', ')}` });
    }
    const prompts = scan.history.get(p.id) ?? [];
    for (const m of own) {
      if (m.name === 'MEMORY.md') continue;
      const idx = index.get(path.dirname(m.path));
      const u = use.get(m.path);
      const saved = savedAt(m, u?.first);
      const indexed = !!idx?.content.includes(`](${m.name})`);
      notes.push({
        project: p.name, projectId: p.id, projectExists: p.exists, name: m.name, type: m.type, description: m.description, saved, mtime: m.mtime,
        tokens: tokens(m.content.length), indexed,
        reached: indexed ? (use.get(idx!.path)?.loadedAt.filter((t) => t >= saved).length ?? 0) : 0,
        opened: u?.reads ?? 0, edited: u?.writes ?? 0, lastOpened: u?.lastRead,
        again: m.type === 'feedback' || m.type === 'user' ? saidAgain({ name: m.name, description: m.description, saved }, prompts) : undefined,
      });
    }
  }
  notes.sort((a, b) => b.opened - a.opened || b.reached - a.reached || b.mtime - a.mtime);
  perProject.sort((a, b) => b.with.requests - a.with.requests);

  const inv = skillInventory(projects);
  const mine = inv.skills.filter((r) => !r.projectPath);
  return {
    totals: { notes: notes.length, projects: withNotes, unindexed: notes.filter((n) => !n.indexed).length, opened: notes.filter((n) => n.opened).length, indexTokens, sessions, sessionsWithMemory, since },
    effect: { ...all, thin: thinSides(all.with, all.without), projects: perProject },
    notes,
    problems,
    global: globalSetup(projects),
    skills: {
      total: mine.length,
      used: mine.filter((r) => r.sessions).length,
      idle: mine.filter((r) => !r.sessions && !r.active && r.listTokens).length,
      thin: inv.thin,
      listTokens: mine.reduce((n, r) => n + r.listTokens, 0),
      top: inv.skills
        .filter((r) => r.sessions)
        .sort((a, b) => b.agent + b.you - (a.agent + a.you) || b.sessions - a.sessions)
        .slice(0, 10)
        .map((r) => ({ name: r.name, uses: r.agent + r.you, sessions: r.sessions, lastUsed: r.lastUsed })),
    },
  };
}

export interface EffectRow {
  name: string;
  with?: number;
  without?: number;
  unit: '%' | 'tokens';
  /** the counts behind a rate */
  withN?: number;
  withOf?: number;
  withoutN?: number;
  withoutOf?: number;
}

/** The compared rates, as rows: name, with memory, without. */
export function effectRows(c: Compare): EffectRow[] {
  const per = (n: number, d: number) => (d ? n / d : undefined);
  const rate = (name: string, k: 'corrections' | 'interrupts' | 'denied' | 'errors', of: 'requests' | 'calls'): EffectRow => ({
    name, unit: '%', with: per(c.with[k], c.with[of]), without: per(c.without[k], c.without[of]),
    withN: c.with[k], withOf: c.with[of], withoutN: c.without[k], withoutOf: c.without[of],
  });
  return [
    rate('Requests where you corrected it', 'corrections', 'requests'),
    rate('Requests you interrupted', 'interrupts', 'requests'),
    rate('Tool calls denied', 'denied', 'calls'),
    rate('Tool calls that failed', 'errors', 'calls'),
    { name: 'Output tokens per request', unit: 'tokens', with: per(c.with.output, c.with.requests), without: per(c.without.output, c.without.requests) },
  ];
}

export const VERDICT: Record<Again['verdict'], string> = {
  holding: 'has not come up again',
  less: 'comes up less often',
  repeated: 'may still come up',
  silent: 'never came up, so no evidence',
  early: 'too early to tell',
};

/** Chance of a split at least this uneven if memory made no difference (Fisher's exact test, two-sided). */
export function chance(a: number, aOf: number, b: number, bOf: number): number {
  const lf = [0];
  for (let i = 1; i <= aOf + bOf; i++) lf.push(lf[i - 1]! + Math.log(i));
  const pick = (n: number, k: number) => lf[n]! - lf[k]! - lf[n - k]!;
  const hits = a + b;
  const p = (x: number) => Math.exp(pick(aOf, x) + pick(bOf, hits - x) - pick(aOf + bOf, hits));
  const seen = p(a) * (1 + 1e-7);
  let sum = 0;
  for (let x = Math.max(0, hits - bOf); x <= Math.min(aOf, hits); x++) if (p(x) <= seen) sum += p(x);
  return Math.min(1, sum);
}

/** What the comparison supports, in words. Strict (1%): four rates are tested, and requests of one session are alike. */
export function effectVerdict(c: Compare): { title: string; text: string } {
  if (c.thin) return { title: 'Too little data', text: `${c.with.requests} requests with memory in context and ${c.without.requests} without. It takes ${MIN_REQUESTS} on each side.` };
  const clear = effectRows(c).filter((r) => r.unit === '%' && r.withOf && r.withoutOf && chance(r.withN!, r.withOf, r.withoutN!, r.withoutOf) < 0.01);
  if (!clear.length) return { title: 'No clear difference', text: 'The gaps in these rates are small enough to be chance: they say neither that memory helps nor that it hurts.' };
  const list = clear.map((r) => `${r.name.toLowerCase()} (${r.with! > r.without! ? 'higher' : 'lower'} with memory)`).join(', ');
  return { title: 'There is a difference', text: `More than chance would explain: ${list}. It can still come from the kind of work, not from memory.` };
}

/** Markdown for the terminal, and for an agent asked to judge the notes. */
export function memoryText(r: MemoryReport): string {
  const day = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : '-');
  const val = (v: number | undefined, unit: string) => (v === undefined ? '-' : unit === '%' ? `${(v * 100).toFixed(1)}%` : String(Math.round(v)));
  const of = (n?: number, d?: number) => (d ? ` (${n} of ${d})` : '');
  const verdict = effectVerdict(r.effect);
  const t = r.totals;
  const w = [
    '# Memory report', '',
    `${t.notes} notes in ${t.projects} projects. The index was in context in ${t.sessionsWithMemory} of ${t.sessions} Claude Code sessions on disk${t.since ? ` (since ${day(t.since)})` : ''}.`, '',
    '## With and without memory in context', '',
    `**${verdict.title}.** ${verdict.text}`, '',
    `Same projects only: ${r.effect.with.requests} requests with, ${r.effect.without.requests} without. "Without" is mostly the start of a project, before its first note, so a difference is not proof that memory caused it.`, '',
    '| | with | without |', '|---|---|---|',
    ...effectRows(r.effect).map((x) => `| ${x.name} | ${val(x.with, x.unit)}${of(x.withN, x.withOf)} | ${val(x.without, x.unit)}${of(x.withoutN, x.withoutOf)} |`), '',
    '## Notes', '',
  ];
  for (const n of r.notes) {
    w.push(`- **${n.name}** (${n.type ?? 'other'}, ${n.project}, saved ${day(n.saved)}): ${n.indexed ? `reached ${n.reached} sessions` : 'NOT in MEMORY.md, so agents are not told about it'}, opened ${n.opened}x, edited ${n.edited}x${n.description ? `. ${n.description}` : ''}`);
    if (n.again) w.push(`  - ${VERDICT[n.again.verdict]}: prompts on this ${n.again.before} of ${n.again.beforeOf} before, ${n.again.after} of ${n.again.afterOf} after`, ...n.again.examples.map((e) => `    - ${day(e.ts)}: ${e.text}`));
  }
  if (r.problems.length) w.push('', '## Problems', '', ...r.problems.map((p) => `- ${p.project}: ${p.text}`));
  const g = r.global;
  w.push('', '## Global', '',
    ...g.files.map((f) => `- ${label(f.tool)}: ${f.shown}${f.link ? ' (link, not read)' : ` (~${tokens(f.size)} tokens)`}`),
    ...g.mcp.map((m) => `- MCP server ${m.name} (${label(m.tool)}): ${m.calls} calls in ${m.sessions} sessions`),
    ...g.agents.map((a) => `- Agent ${a.name} (${label(a.tool)})`),
    ...g.plugins.map((p) => `- Plugin ${p.id}${p.enabled ? '' : ' (off)'}`),
    ...g.hooks.map((h) => `- Hook ${h.event}: ${h.command}`),
    '', '## Skills', '', `${r.skills.total} skills, ${r.skills.used} used, ~${r.skills.listTokens} tokens in every Claude Code session.`, '',
    ...r.skills.top.map((s) => `- ${s.name}: ${s.uses}x in ${s.sessions} sessions, last ${day(s.lastUsed)}`));
  return w.join('\n') + '\n';
}
