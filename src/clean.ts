// Clean up a project: delete its AI sessions (all or some), the agent folders inside it (.claude, .codex …)
// and what the tools keep about the folder in your home folder (~/.claude.json entry, prompt history, memory).
// Nothing is deleted outright: everything goes to ~/.airecall/cleaned/<id>/ first, and Undo puts it back
// until you delete that backup.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Project, Session } from './types.ts';
import { HOME, encodeClaudePath, readJson, readText, tildify } from './util.ts';
import { putEntries, summariesDir, takeEntries } from './store.ts';
import { validSessionId } from './resume.ts';
import { TOOLS } from './tools.ts';
import { LIVE_MS } from './move.ts';

const CLEAN_ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/;

// where each tool keeps things (functions: tests and env vars change HOME-based roots)
const R = {
  claude: () => path.join(HOME, '.claude'),
  claudeProjects: () => path.join(HOME, '.claude', 'projects'),
  claudeJson: () => path.join(HOME, '.claude.json'),
  codex: () => process.env.CODEX_HOME ?? path.join(HOME, '.codex'),
  copilot: () => path.join(HOME, '.copilot'),
  gemini: () => [path.join(process.env.GEMINI_CLI_HOME || HOME, '.gemini'), path.join(process.env.GEMINI_CLI_HOME || HOME, '.cache', '.gemini')],
  qwen: () => process.env.QWEN_HOME || path.join(HOME, '.qwen'),
  kimi: () => process.env.KIMI_CODE_HOME || path.join(HOME, '.kimi-code'),
};

/** Agent folders and files a project can hold. Folders are ticked by default, files (usually part of the project) are not. */
const AGENT_DIRS = ['.claude', '.codex', '.gemini', '.qwen', '.kimi-code', '.kimi', '.opencode', '.cline', '.clinerules', '.roo', '.kilocode', '.goose', '.agents', '.copilot', '.crush', '.vibe', '.cursor', '.windsurf', '.continue', '.aider.tags.cache.v4'];
const AGENT_FILES = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'GEMINI.md', 'QWEN.md', '.mcp.json', '.github/copilot-instructions.md', '.cursorrules', '.windsurfrules', '.aider.conf.yml', '.aider.chat.history.md', '.aider.input.history'];

export interface CleanItem {
  /** s:<tool>:<id> | p:<relative path> | h:<what> */
  key: string;
  group: 'session' | 'project' | 'home';
  tool?: string;
  label: string;
  sub?: string;
  /** what goes, as ~/… */
  shown: string[];
  bytes: number;
  /** ticked to start with */
  on: boolean;
  /** can't be picked (running, shared…) and why */
  blocked?: string;
  /** a home item that holds this tool's sessions: only with all of them */
  needs?: string;
  start?: number;
  end?: number;
}

export interface CleanPlan {
  path: string;
  shown: string;
  exists: boolean;
  items: CleanItem[];
  /** what stays, and why */
  notCleaned: string[];
}

type Op =
  | { kind: 'file'; from: string; backup: string }
  | { kind: 'lines'; file: string; backup: string; count: number }
  | { kind: 'json-key'; file: string; keys: string[]; value: string }
  | { kind: 'json-list'; file: string; key: string; value: string }
  | { kind: 'toml'; file: string; header: string; block: string }
  | { kind: 'store'; entries: Record<string, unknown> };

interface Manifest {
  version: 1;
  id: string;
  path: string;
  at: number;
  items: { key: string; label: string; group: string }[];
  bytes: number;
  ops: Op[];
  undone?: number;
}

export interface CleanRecord {
  id: string;
  path: string;
  shown: string;
  at: number;
  undone?: number;
  sessions: number;
  project: number;
  home: number;
  bytes: number;
  backup: string;
}

const isDir = (p: string) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory();
const exists = (p: string) => !!fs.lstatSync(p, { throwIfNoEntry: false });
const inside = (child: string, parent: string) => child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

function safeList(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** bytes on disk, links not followed, capped so a huge folder can't stall the preview */
function size(p: string, budget = { n: 20_000 }): number {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st) return 0;
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const name of safeList(p)) {
    if (--budget.n < 0) break;
    total += size(path.join(p, name), budget);
  }
  return total;
}

/** Each line of a JSONL file, parsed (or undefined). */
function jsonLines(file: string): { line: string; o: any }[] {
  const raw = readText(file, 256 * 1024 * 1024);
  if (!raw) return [];
  return raw.split('\n').filter(Boolean).map((line) => {
    try {
      return { line, o: JSON.parse(line) };
    } catch {
      return { line, o: undefined };
    }
  });
}

/** Paths that are files of tools in your home folder and must never be offered as a project's own agent folder. */
function homeToolRoots(): string[] {
  return [R.claude(), R.codex(), R.copilot(), ...R.gemini(), R.qwen(), R.kimi(), path.join(HOME, '.airecall'), path.join(HOME, '.agents')].map((x) => path.resolve(x));
}

function realOr(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/** Which of these paths (relative to root) git tracks. Empty when there is no git or it fails. */
function gitTracked(root: string, rel: string[]): Set<string> {
  const out = new Set<string>();
  if (!rel.length || !exists(path.join(root, '.git'))) return out;
  try {
    const list = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', ...rel], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
    for (const f of list.split('\0').filter(Boolean)) for (const r of rel) if (f === r || f.startsWith(r + '/')) out.add(r);
  } catch {
    /* not a repo, or git missing */
  }
  return out;
}

/** Files a session owns, by tool. Only files under that tool's own folder, named after the session. */
function sessionFiles(s: Session): { files: string[]; lines: { file: string; field: string }[] } {
  const files: string[] = [];
  const lines: { file: string; field: string }[] = [];
  const add = (f: string, root: string) => {
    const r = path.resolve(f);
    if (inside(r, path.resolve(root)) && exists(r)) files.push(r);
  };
  const id = s.id;
  if (!validSessionId(id)) return { files, lines };
  switch (s.tool) {
    case 'claude': {
      const root = R.claudeProjects();
      if (s.file && !s.archived) {
        add(s.file, root);
        add(s.file.replace(/\.jsonl$/, ''), root);
      }
      const c = R.claude();
      for (const d of ['file-history', 'session-env', 'tasks']) add(path.join(c, d, id), c);
      add(path.join(c, 'debug', id + '.txt'), c);
      for (const f of safeList(path.join(c, 'todos'))) if (f.startsWith(id + '-') && f.endsWith('.json')) add(path.join(c, 'todos', f), c);
      break;
    }
    case 'codex':
      if (s.file && !s.archived && path.basename(s.file).includes(id)) add(s.file, path.join(R.codex(), 'sessions'));
      lines.push({ file: path.join(R.codex(), 'history.jsonl'), field: 'session_id' });
      break;
    case 'copilot-cli':
      if (s.file && !s.archived && path.basename(path.dirname(s.file)) === id) add(path.dirname(s.file), path.join(R.copilot(), 'session-state'));
      break;
    case 'gemini':
      if (s.file && !s.archived) for (const root of R.gemini()) add(s.file, path.join(root, 'tmp'));
      break;
    case 'qwen':
      if (s.file && !s.archived && path.basename(s.file) === id + '.jsonl') {
        add(s.file, path.join(R.qwen(), 'projects'));
        add(s.file.replace(/\.jsonl$/, '.runtime.jsonl'), path.join(R.qwen(), 'projects'));
      }
      break;
    case 'kimi':
      if (s.file && !s.archived) add(s.file, path.join(R.kimi(), 'sessions'));
      lines.push({ file: path.join(R.kimi(), 'session_index.jsonl'), field: 'sessionId' });
      break;
  }
  return { files, lines };
}

/** Tools whose sessions sit in a shared database or list that AI Recall does not edit. */
const OWN_FILES = new Set(['claude', 'codex', 'copilot-cli', 'gemini', 'qwen', 'kimi']);

/** The Gemini CLI folder for a project: ~/.gemini/tmp/<slug>, found by its registry or .project_root marker. */
function geminiDirs(p: string): { dir: string; registry: string; slug: string }[] {
  const out: { dir: string; registry: string; slug: string }[] = [];
  for (const root of R.gemini()) {
    const registry = path.join(root, 'projects.json');
    const reg = readJson<any>(registry)?.projects;
    const slugs = new Set<string>();
    if (reg && typeof reg[p] === 'string') slugs.add(reg[p]);
    for (const slug of safeList(path.join(root, 'tmp'))) if (readText(path.join(root, 'tmp', slug, '.project_root'))?.trim() === p) slugs.add(slug);
    for (const slug of slugs) if (/^[a-z0-9-]{1,120}$/.test(slug) && isDir(path.join(root, 'tmp', slug))) out.push({ dir: path.join(root, 'tmp', slug), registry, slug });
  }
  return out;
}

/** Qwen Code's per-folder directories (~/.qwen/projects/<name>) holding this project's chats. */
function qwenDirsOf(p: Project): string[] {
  return [...new Set(p.sessions.filter((s) => s.tool === 'qwen' && s.file).map((s) => path.dirname(path.dirname(s.file!))))].filter((d) => inside(d, path.join(R.qwen(), 'projects')) && isDir(d));
}

/** `[projects."<path>"]` in Codex's config.toml: the header line as written, and the block under it. */
function codexBlock(raw: string, p: string): { header: string; block: string } | undefined {
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*\[\s*projects\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/.exec(lines[i]!);
    if (!m) continue;
    let key: string;
    try {
      key = m[1]!.startsWith('"') ? JSON.parse(m[1]!) : m[1]!.slice(1, -1);
    } catch {
      continue;
    }
    if (key !== p) continue;
    let j = i + 1;
    while (j < lines.length && !/^\s*\[/.test(lines[j]!)) j++;
    return { header: lines[i]!, block: lines.slice(i, j).join('\n') };
  }
  return undefined;
}

/** What cleaning up `p` could remove. Writes nothing. */
export function planClean(projects: Project[], p: Project): CleanPlan {
  const items: CleanItem[] = [];
  const notCleaned: string[] = [];
  const now = Date.now();
  const label = (t: string) => TOOLS[t]?.label ?? t;

  // 1) sessions
  const live = new Set<string>();
  const shared = new Map<string, number>();
  for (const s of p.sessions) {
    if (!validSessionId(s.id)) continue;
    if (!OWN_FILES.has(s.tool) && !s.archived) {
      shared.set(s.tool, (shared.get(s.tool) ?? 0) + 1);
      continue;
    }
    const { files } = sessionFiles(s);
    // the transcript itself, not its folders (those change whenever anything inside is touched)
    const mtime = s.file && !s.archived ? (fs.statSync(s.file, { throwIfNoEntry: false })?.mtimeMs ?? 0) : 0;
    const isLive = !!s.running || (!s.archived && now - mtime < LIVE_MS);
    if (isLive) live.add(s.tool);
    items.push({
      key: `s:${s.tool}:${s.id}`,
      group: 'session',
      tool: s.tool,
      label: s.title ?? s.id,
      sub: s.archived || !files.length ? `${label(s.tool)} already deleted this transcript: removes AI Recall's record of it` : s.lastPrompt ?? s.firstPrompt,
      shown: files.map(tildify),
      bytes: files.reduce((n, f) => n + size(f), 0),
      on: !isLive,
      blocked: isLive ? 'Running, or used in the last two minutes: close it first' : undefined,
      start: s.start,
      end: s.end,
    });
  }
  for (const [t, n] of shared) notCleaned.push(`${label(t)}: ${n} session${n === 1 ? '' : 's'} kept in ${label(t)}'s own database. Delete ${n === 1 ? 'it' : 'them'} in ${label(t)}.`);

  // 2) agent folders and files inside the project
  const root = p.path;
  const homeRoots = homeToolRoots();
  const rootReal = realOr(root);
  if (isDir(root) && root !== HOME && !inside(HOME, root) && root !== path.parse(root).root) {
    const found = [...AGENT_DIRS, ...AGENT_FILES].filter((rel) => exists(path.join(root, rel)));
    const tracked = gitTracked(root, found);
    for (const rel of found) {
      const full = path.join(root, rel);
      const real = realOr(full);
      // never a tool's home folder (a project at ~ would offer ~/.claude) or anything outside the project
      if (homeRoots.some((h) => real === h || inside(h, real) || inside(real, h))) continue;
      if (!fs.lstatSync(full).isSymbolicLink() && !inside(real, rootReal)) continue;
      const dir = isDir(full) && !fs.lstatSync(full).isSymbolicLink();
      const isFile = AGENT_FILES.includes(rel);
      items.push({
        key: `p:${rel}`,
        group: 'project',
        label: rel + (dir ? '/' : ''),
        sub: [tracked.has(rel) && 'tracked in git: deleting it shows up as a change', isFile && !tracked.has(rel) && 'often part of the project itself'].filter(Boolean).join('; ') || undefined,
        shown: [tildify(full)],
        bytes: size(full),
        on: !isFile && !tracked.has(rel),
      });
    }
  }

  // 3) what the tools keep about this folder in your home folder
  const claudeDir = path.join(R.claudeProjects(), encodeClaudePath(root));
  if (isDir(claudeDir)) {
    const twins = projects.filter((q) => q.path !== root && encodeClaudePath(q.path) === encodeClaudePath(root));
    const mem = safeList(path.join(claudeDir, 'memory')).filter((f) => f.endsWith('.md'));
    items.push({
      key: 'h:claude-folder',
      group: 'home',
      tool: 'claude',
      needs: 'claude',
      label: "Claude Code's folder for this project",
      sub: [mem.length && `memory: ${mem.length} file${mem.length === 1 ? '' : 's'}`, 'and any session left in it'].filter(Boolean).join(', '),
      shown: [tildify(claudeDir)],
      bytes: size(claudeDir),
      on: !twins.length && !live.has('claude'),
      blocked: twins.length ? `Claude Code files ${twins.map((q) => tildify(q.path)).join(', ')} in the same folder` : live.has('claude') ? 'A Claude Code session is open here' : undefined,
    });
  }
  const cfgRaw = readText(R.claudeJson(), 64 * 1024 * 1024);
  let cfg: any;
  try {
    cfg = cfgRaw ? JSON.parse(cfgRaw) : undefined;
  } catch {
    cfg = undefined;
  }
  if (cfg?.projects && Object.prototype.hasOwnProperty.call(cfg.projects, root)) {
    items.push({ key: 'h:claude-json', group: 'home', tool: 'claude', label: 'Claude Code settings for this folder', sub: 'its entry in ~/.claude.json: trust, allowed tools, MCP servers, last cost', shown: ['~/.claude.json'], bytes: JSON.stringify(cfg.projects[root]).length, on: true });
  }
  const hist = path.join(R.claude(), 'history.jsonl');
  const prompts = jsonLines(hist).filter((x) => x.o?.project === root);
  if (prompts.length) {
    items.push({ key: 'h:claude-history', group: 'home', tool: 'claude', label: `${prompts.length} prompt${prompts.length === 1 ? '' : 's'} in Claude Code's prompt history`, sub: 'the ↑ list Claude Code shows in this folder (~/.claude/history.jsonl)', shown: ['~/.claude/history.jsonl'], bytes: prompts.reduce((n, x) => n + x.line.length + 1, 0), on: true });
  }
  const toml = path.join(R.codex(), 'config.toml');
  const block = codexBlock(readText(toml) ?? '', root);
  if (block) items.push({ key: 'h:codex-config', group: 'home', tool: 'codex', label: 'Codex settings for this folder', sub: `its [projects] entry in ${tildify(toml)} (trust level)`, shown: [tildify(toml)], bytes: block.block.length, on: true });
  const gem = geminiDirs(root);
  if (gem.length) {
    items.push({ key: 'h:gemini', group: 'home', tool: 'gemini', needs: 'gemini', label: "Gemini CLI's folder for this project", sub: 'chats, checkpoints and its projects.json entry', shown: gem.map((g) => tildify(g.dir)), bytes: gem.reduce((n, g) => n + size(g.dir), 0), on: !live.has('gemini'), blocked: live.has('gemini') ? 'A Gemini CLI session is open here' : undefined });
  }
  for (const root2 of R.gemini()) {
    const tf = path.join(root2, 'trustedFolders.json');
    if (readJson<any>(tf)?.[root] !== undefined) {
      items.push({ key: 'h:gemini-trust', group: 'home', tool: 'gemini', label: 'Gemini CLI trust for this folder', sub: tildify(tf), shown: [tildify(tf)], bytes: 0, on: true });
      break;
    }
  }
  const qwenDirs = qwenDirsOf(p);
  if (qwenDirs.length) {
    const others = projects.some((q) => q !== p && q.sessions.some((s) => s.tool === 'qwen' && s.file && qwenDirs.includes(path.dirname(path.dirname(s.file)))));
    items.push({ key: 'h:qwen', group: 'home', tool: 'qwen', needs: 'qwen', label: "Qwen Code's folder for this project", shown: qwenDirs.map(tildify), bytes: qwenDirs.reduce((n, d) => n + size(d), 0), on: !others && !live.has('qwen'), blocked: others ? 'Shared with another folder' : live.has('qwen') ? 'A Qwen Code session is open here' : undefined });
  }
  const copilotCfg = path.join(R.copilot(), 'config.json');
  const cc = readJson<any>(copilotCfg);
  const trustKey = Array.isArray(cc?.trusted_folders) ? 'trusted_folders' : Array.isArray(cc?.trustedFolders) ? 'trustedFolders' : undefined;
  if (trustKey && cc[trustKey].includes(root)) items.push({ key: 'h:copilot-trust', group: 'home', tool: 'copilot-cli', label: 'Copilot CLI trust for this folder', sub: tildify(copilotCfg), shown: [tildify(copilotCfg)], bytes: 0, on: true });

  if (!items.length && !notCleaned.length) notCleaned.push('Nothing left to clean here.');
  if (isDir(root)) notCleaned.push('Nothing else in the project folder is touched.');
  return { path: root, shown: tildify(root), exists: isDir(root), items, notCleaned };
}

function cleanedDir(): string {
  const d = summariesDir('cleaned');
  if (!d) throw new Error('cannot create ~/.airecall/cleaned (is ~/.airecall yours, and not a link?)');
  return d;
}

/** rename; across disks, copy then remove the original */
function moveFile(a: string, b: string): void {
  try {
    fs.renameSync(a, b);
  } catch (e: any) {
    if (e?.code !== 'EXDEV') throw e;
    fs.cpSync(a, b, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
    fs.rmSync(a, { recursive: true });
  }
}

function writeManifest(dir: string, m: Manifest): void {
  const f = path.join(dir, 'manifest.json');
  fs.writeFileSync(f + '.tmp', JSON.stringify(m, null, 2), { mode: 0o600 });
  fs.renameSync(f + '.tmp', f);
}

/** Replace a file's text all at once, keeping its mode. */
function replaceText(file: string, text: string): void {
  const tmp = `${file}.airecall-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, text, { mode: fs.statSync(file).mode & 0o777, flag: 'wx' });
  fs.renameSync(tmp, file);
}

/** Edit a JSON file in place, keeping its indent and trailing newline. `edit` returns false to leave it. */
function editJson(file: string, edit: (o: any) => boolean): boolean {
  const raw = fs.readFileSync(file, 'utf8');
  const o = JSON.parse(raw);
  if (!edit(o)) return false;
  const indent = /^\{\n( +|\t)/.exec(raw)?.[1] ?? 2;
  replaceText(file, JSON.stringify(o, null, indent) + (raw.endsWith('\n') ? '\n' : ''));
  return true;
}

/**
 * Rewrite an append-only JSONL log (prompt history) without the lines `drop` picks.
 * The tools keep appending to these files, so lines added while we work are carried over before the swap.
 * Returns the removed lines.
 */
function dropLines(file: string, drop: (o: any) => boolean): string[] {
  const fd = fs.openSync(file, 'r');
  try {
    let pos = 0;
    let carry = '';
    const keep: string[] = [];
    const gone: string[] = [];
    const take = () => {
      const st = fs.fstatSync(fd);
      if (st.size < pos) throw new Error(`${tildify(file)} was rewritten while cleaning; try again`);
      if (st.size === pos) return false;
      const buf = Buffer.alloc(st.size - pos);
      fs.readSync(fd, buf, 0, buf.length, pos);
      pos = st.size;
      const parts = (carry + buf.toString('utf8')).split('\n');
      carry = parts.pop() ?? '';
      for (const line of parts) {
        if (!line) continue;
        let o: any;
        try {
          o = JSON.parse(line);
        } catch {
          o = undefined;
        }
        (o !== undefined && drop(o) ? gone : keep).push(line);
      }
      return true;
    };
    take();
    if (!gone.length) return [];
    const mode = fs.statSync(file).mode & 0o777;
    const tmp = `${file}.airecall-${crypto.randomBytes(3).toString('hex')}`;
    for (let i = 0; ; i++) {
      fs.writeFileSync(tmp, keep.join('\n') + (keep.length ? '\n' : '') + carry, { mode });
      if (!take()) break; // nothing appended since: swap now
      if (i >= 20) {
        fs.rmSync(tmp, { force: true });
        throw new Error(`${tildify(file)} keeps changing; try again in a moment`);
      }
    }
    // same file still? (another program may have replaced it)
    if (fs.statSync(file).ino !== fs.fstatSync(fd).ino) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`${tildify(file)} was replaced while cleaning; try again`);
    }
    fs.renameSync(tmp, file);
    return gone;
  } finally {
    fs.closeSync(fd);
  }
}

/** Put lines back into a JSONL log, in time order among the lines there now. */
function restoreLines(file: string, lines: string[]): void {
  const ts = (line: string) => {
    try {
      const o = JSON.parse(line);
      const t = Number(o?.timestamp ?? o?.ts);
      return Number.isFinite(t) ? t : undefined;
    } catch {
      return undefined;
    }
  };
  const cur = exists(file) ? (fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) : [];
  const have = new Set(cur);
  const add = lines.filter((l) => !have.has(l));
  if (!add.length) return;
  const out: string[] = [];
  let i = 0, j = 0, last = -Infinity;
  while (i < cur.length || j < add.length) {
    const a = cur[i], b = add[j];
    const ta = a !== undefined ? ts(a) ?? last : Infinity;
    const tb = b !== undefined ? ts(b) ?? last : Infinity;
    if (a !== undefined && (b === undefined || ta <= tb)) {
      out.push(a);
      i++;
      last = ta;
    } else {
      out.push(b!);
      j++;
      last = tb;
    }
  }
  if (!exists(file)) fs.writeFileSync(file, '', { mode: 0o600 });
  replaceText(file, out.join('\n') + '\n');
}

/** Clean up. Re-checks the plan first; on any failure, puts back what it did. */
export function runClean(projects: Project[], p: Project, keys: string[]): CleanRecord {
  const plan = planClean(projects, p);
  const byKey = new Map(plan.items.map((x) => [x.key, x]));
  const picked = [...new Set(keys)].map((k) => byKey.get(k));
  if (!picked.length) throw new Error('Nothing selected.');
  if (picked.some((x) => !x)) throw new Error('Some of those are already gone. Look again.');
  const items = picked as CleanItem[];
  const blocked = items.find((x) => x.blocked);
  if (blocked) throw new Error(`${blocked.label}: ${blocked.blocked}`);
  for (const h of items.filter((x) => x.needs)) {
    const left = plan.items.find((x) => x.group === 'session' && x.tool === h.needs && !keys.includes(x.key) && x.shown.some((f) => h.shown.some((d) => f.startsWith(d + '/') || f.startsWith(d + path.sep))));
    if (left) throw new Error(`${h.label} still holds the session "${left.label}": pick it too, or keep the folder.`);
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const id = `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = path.join(cleanedDir(), id);
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
  const m: Manifest = { version: 1, id, path: p.path, at: Date.now(), items: items.map((x) => ({ key: x.key, label: x.label, group: x.group })), bytes: items.reduce((n, x) => n + x.bytes, 0), ops: [] };
  const done = (op: Op) => {
    m.ops.push(op);
    writeManifest(dir, m);
  };
  writeManifest(dir, m);
  let n = 0;
  const park = (f: string) => {
    if (!exists(f)) return;
    const backup = path.join(dir, 'files', `${String(++n).padStart(4, '0')}-${path.basename(f)}`);
    moveFile(f, backup);
    done({ kind: 'file', from: f, backup });
  };
  const lineFile = (file: string, drop: (o: any) => boolean) => {
    if (!exists(file)) return;
    const gone = dropLines(file, drop);
    if (!gone.length) return;
    const backup = path.join(dir, `lines-${++n}.jsonl`);
    fs.writeFileSync(backup, gone.join('\n') + '\n', { mode: 0o600 });
    done({ kind: 'lines', file, backup, count: gone.length });
  };

  try {
    // sessions: their files, their lines in shared logs, AI Recall's record
    const lineDrops = new Map<string, { field: string; ids: Set<string> }>();
    const storeKeys: string[] = [];
    for (const it of items.filter((x) => x.group === 'session')) {
      const [, tool, sid] = it.key.split(':') as [string, string, string];
      const s = p.sessions.find((x) => x.tool === tool && x.id === sid);
      if (!s) continue;
      const { files, lines } = sessionFiles(s);
      for (const f of files) park(f);
      for (const l of lines) {
        const e = lineDrops.get(l.file) ?? lineDrops.set(l.file, { field: l.field, ids: new Set() }).get(l.file)!;
        e.ids.add(sid);
      }
      storeKeys.push(`${tool}:${sid}`);
    }
    for (const [file, { field, ids }] of lineDrops) lineFile(file, (o) => ids.has(o?.[field]));
    if (storeKeys.length) {
      const entries = takeEntries(storeKeys);
      if (Object.keys(entries).length) done({ kind: 'store', entries });
    }

    // agent folders and files in the project
    for (const it of items.filter((x) => x.group === 'project')) {
      const rel = it.key.slice(2);
      const full = path.join(p.path, rel);
      if (!inside(path.resolve(full), p.path)) continue;
      park(full);
    }

    // home folder
    for (const it of items.filter((x) => x.group === 'home')) {
      switch (it.key) {
        case 'h:claude-folder':
          park(path.join(R.claudeProjects(), encodeClaudePath(p.path)));
          break;
        case 'h:claude-json': {
          let value = '';
          if (editJson(R.claudeJson(), (o) => {
            if (!o?.projects || !Object.prototype.hasOwnProperty.call(o.projects, p.path)) return false;
            value = JSON.stringify(o.projects[p.path]);
            delete o.projects[p.path];
            return true;
          })) done({ kind: 'json-key', file: R.claudeJson(), keys: ['projects', p.path], value });
          break;
        }
        case 'h:claude-history':
          lineFile(path.join(R.claude(), 'history.jsonl'), (o) => o?.project === p.path);
          break;
        case 'h:codex-config': {
          const file = path.join(R.codex(), 'config.toml');
          const raw = fs.readFileSync(file, 'utf8');
          const b = codexBlock(raw, p.path);
          if (!b) break;
          const at = raw.indexOf(b.block);
          replaceText(file, (raw.slice(0, at) + raw.slice(at + b.block.length)).replace(/\n{3,}/g, '\n\n'));
          done({ kind: 'toml', file, header: b.header, block: b.block });
          break;
        }
        case 'h:gemini':
          for (const g of geminiDirs(p.path)) {
            park(g.dir);
            let value = '';
            if (exists(g.registry) && editJson(g.registry, (o) => {
              if (o?.projects?.[p.path] === undefined) return false;
              value = JSON.stringify(o.projects[p.path]);
              delete o.projects[p.path];
              return true;
            })) done({ kind: 'json-key', file: g.registry, keys: ['projects', p.path], value });
          }
          break;
        case 'h:gemini-trust':
          for (const root of R.gemini()) {
            const tf = path.join(root, 'trustedFolders.json');
            let value = '';
            if (exists(tf) && editJson(tf, (o) => {
              if (o?.[p.path] === undefined) return false;
              value = JSON.stringify(o[p.path]);
              delete o[p.path];
              return true;
            })) done({ kind: 'json-key', file: tf, keys: [p.path], value });
          }
          break;
        case 'h:qwen':
          for (const d of qwenDirsOf(p)) park(d);
          break;
        case 'h:copilot-trust': {
          const file = path.join(R.copilot(), 'config.json');
          let key = '';
          if (editJson(file, (o) => {
            key = Array.isArray(o?.trusted_folders) ? 'trusted_folders' : Array.isArray(o?.trustedFolders) ? 'trustedFolders' : '';
            if (!key || !o[key].includes(p.path)) return false;
            o[key] = o[key].filter((x: unknown) => x !== p.path);
            return true;
          })) done({ kind: 'json-list', file, key, value: p.path });
          break;
        }
      }
    }
  } catch (e) {
    undoOps(m);
    m.undone = Date.now();
    writeManifest(dir, m);
    throw new Error(`Clean up stopped and everything was put back: ${(e as Error).message}`);
  }
  return record(m, dir);
}

function record(m: Manifest, dir: string): CleanRecord {
  const count = (g: string) => m.items.filter((x) => x.group === g).length;
  return { id: m.id, path: m.path, shown: tildify(m.path), at: m.at, undone: m.undone, sessions: count('session'), project: count('project'), home: count('home'), bytes: m.bytes, backup: tildify(dir) };
}

/** Put things back, newest first. Something that is back already (or was recreated) is left as it is. */
function undoOps(m: Manifest): string[] {
  const skipped: string[] = [];
  for (const op of [...m.ops].reverse()) {
    try {
      switch (op.kind) {
        case 'file':
          if (exists(op.from)) skipped.push(`${tildify(op.from)}: something is there again`);
          else if (!exists(op.backup)) skipped.push(`${tildify(op.from)}: its backup is gone`);
          else {
            fs.mkdirSync(path.dirname(op.from), { recursive: true, mode: 0o700 });
            moveFile(op.backup, op.from);
          }
          break;
        case 'lines':
          restoreLines(op.file, fs.readFileSync(op.backup, 'utf8').split('\n').filter(Boolean));
          break;
        case 'json-key':
          if (!exists(op.file)) skipped.push(`${tildify(op.file)}: gone`);
          else if (!editJson(op.file, (o) => {
            let t = o;
            for (const k of op.keys.slice(0, -1)) t = t[k] ??= {};
            const last = op.keys[op.keys.length - 1]!;
            if (Object.prototype.hasOwnProperty.call(t, last)) return false;
            t[last] = JSON.parse(op.value);
            return true;
          })) skipped.push(`${tildify(op.file)}: has an entry for this folder again`);
          break;
        case 'json-list':
          if (exists(op.file)) editJson(op.file, (o) => {
            if (!Array.isArray(o[op.key]) || o[op.key].includes(op.value)) return false;
            o[op.key].push(op.value);
            return true;
          });
          break;
        case 'toml': {
          const raw = exists(op.file) ? fs.readFileSync(op.file, 'utf8') : '';
          if (raw.split('\n').includes(op.header)) skipped.push(`${tildify(op.file)}: has this folder again`);
          else if (!exists(op.file)) fs.writeFileSync(op.file, op.block + '\n', { mode: 0o600 });
          else replaceText(op.file, raw + (raw.endsWith('\n') || !raw ? '' : '\n') + (raw ? '\n' : '') + op.block.replace(/\n+$/, '') + '\n');
          break;
        }
        case 'store':
          putEntries(op.entries);
          break;
      }
    } catch (e) {
      skipped.push(`${op.kind}: ${(e as Error).message}`);
    }
  }
  return skipped;
}

function load(id: string): { dir: string; m: Manifest } {
  if (!CLEAN_ID.test(id)) throw new Error('unknown clean up');
  const dir = path.join(cleanedDir(), id);
  const m = readJson<Manifest>(path.join(dir, 'manifest.json'));
  if (!m || m.id !== id || !Array.isArray(m.ops)) throw new Error('unknown clean up (its backup may have been deleted)');
  return { dir, m };
}

/** Put a clean up back from its backup. */
export function undoClean(id: string): { record: CleanRecord; skipped: string[] } {
  const { dir, m } = load(id);
  if (m.undone) throw new Error('That clean up was already undone.');
  const skipped = undoOps(m);
  m.undone = Date.now();
  writeManifest(dir, m);
  return { record: record(m, dir), skipped };
}

/** Delete a clean up's backup for good. After this it cannot be undone. */
export function purgeClean(id: string): CleanRecord {
  const { dir, m } = load(id);
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('unknown clean up');
  const r = record(m, dir);
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
}

/** Recent clean ups with their backups still there, newest first. */
export function listCleans(limit = 20): CleanRecord[] {
  const root = summariesDir('cleaned');
  if (!root) return [];
  const out: CleanRecord[] = [];
  for (const id of safeList(root).filter((x) => CLEAN_ID.test(x)).reverse()) {
    const m = readJson<Manifest>(path.join(root, id, 'manifest.json'));
    if (m?.id === id && Array.isArray(m.ops) && m.ops.length) out.push(record(m, path.join(root, id)));
    if (out.length >= limit) break;
  }
  return out;
}
