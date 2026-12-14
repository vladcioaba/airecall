// Clean up a project: delete its AI sessions (all or some), the agent folders inside it (.claude, .codex …)
// and what the tools keep about the folder in your home folder (~/.claude.json entry, prompt history, memory).
// Nothing is deleted outright: everything goes to ~/.airecall/cleaned/<id>/ first, and Undo puts it back
// until you delete that backup.
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Project, Session } from './types.ts';
import { HOME, clean, encodeClaudePath, num, readJson, readText, renameSafe, replaceFile, tempBeside, tildify, toMs, tomlTopLevel } from './util.ts';
import { putEntries, summariesDir, takeEntries, withWriteLock, withWriteLockAsync } from './store.ts';
import { validSessionId } from './resume.ts';
import { TOOLS, onPath, windowsLine } from './tools.ts';
import { LIVE_MS } from './move.ts';
import { ofProject } from './paths.ts';

const CLEAN_ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/;

// where each tool keeps things (functions: tests and env vars change HOME-based roots)
export const R = {
  claude: () => path.join(HOME, '.claude'),
  claudeProjects: () => path.join(HOME, '.claude', 'projects'),
  claudeJson: () => path.join(HOME, '.claude.json'),
  codex: () => process.env.CODEX_HOME ?? path.join(HOME, '.codex'),
  copilot: () => path.join(HOME, '.copilot'),
  gemini: () => [path.join(process.env.GEMINI_CLI_HOME || HOME, '.gemini'), path.join(process.env.GEMINI_CLI_HOME || HOME, '.cache', '.gemini')],
  qwen: () => process.env.QWEN_HOME || path.join(HOME, '.qwen'),
  kimi: () => process.env.KIMI_CODE_HOME || path.join(HOME, '.kimi-code'),
  agy: () => path.join(HOME, '.gemini', 'antigravity-cli'),
  opencode: () => path.join(process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share'), 'opencode'),
};

/** Agent folders and files a project can hold. Folders are ticked by default, files (usually part of the project) are not. */
const AGENT_DIRS = ['.claude', '.codex', '.gemini', '.qwen', '.kimi-code', '.kimi', '.opencode', '.cline', '.clinerules', '.roo', '.kilocode', '.goose', '.agents', '.copilot', '.crush', '.vibe', '.cursor', '.windsurf', '.continue', '.aider.tags.cache.v4'];
const AGENT_FILES = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'GEMINI.md', 'QWEN.md', '.mcp.json', '.github/copilot-instructions.md', '.cursorrules', '.windsurfrules', '.aider.conf.yml', '.aider.chat.history.md', '.aider.input.history'];

export interface CleanItem {
  /** s:<tool>:<id> | p:<relative path> | h:<what> | m:<memory file name> */
  key: string;
  group: 'session' | 'project' | 'home' | 'memory';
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
  /** `session`: s:<tool>:<id> when the file belongs to a conversation (to save copies from the bin) */
  | { kind: 'file'; from: string; backup: string; session?: string }
  | { kind: 'lines'; file: string; backup: string; count: number }
  /** lines taken out of a markdown file (a memory note's line in MEMORY.md): put back at the end */
  | { kind: 'md-lines'; file: string; lines: string[] }
  | { kind: 'json-key'; file: string; keys: string[]; value: string }
  | { kind: 'json-list'; file: string; key: string; value: string }
  | { kind: 'toml'; file: string; header: string; block: string }
  | { kind: 'store'; entries: Record<string, unknown> }
  /** a conversation the tool itself deletes, when you delete for good: until then only hidden. `gone`: deleted then */
  | { kind: 'pending'; tool: string; id: string; gone?: number };

interface Manifest {
  version: 1;
  id: string;
  path: string;
  at: number;
  items: { key: string; label: string; group: string }[];
  bytes: number;
  ops: Op[];
  undone?: number;
  /** conversations copied to the archive from here (Save conversations), by key */
  saved?: string[];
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
  /** memory notes deleted one by one */
  memory: number;
  bytes: number;
  backup: string;
  /** conversations still waiting for their tool to delete them (Delete for good) */
  pending: number;
  /** what was cleaned, for the recycle bin list */
  labels: string[];
  /** conversations here already copied to the archive */
  saved: number;
}

const isDir = (p: string) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory();
/** a memory note's file name: no path parts, no control characters */
const MEMORY_NOTE = /^[^/\\\x00-\x1f]{1,200}\.md$/;
const isLink = (p: string) => !!fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink();
const exists = (p: string) => !!fs.lstatSync(p, { throwIfNoEntry: false });
const normPath = (p: string) => (process.platform === 'win32' ? p.replaceAll('/', '\\').toLowerCase() : p);
const expandTilde = (p: string) => (p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? HOME + p.slice(1) : p);
const pathEq = (a: string, b: string) => normPath(a) === normPath(b);
const inside = (child: string, parent: string) => {
  const sep = process.platform === 'win32' ? '\\' : path.sep;
  const c = normPath(child), p = normPath(parent);
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
};

function safeList(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** bytes on disk, links not followed, capped so a huge folder can't stall the preview */
export function size(p: string, budget = { n: 20_000 }): number {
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
export function homeToolRoots(): string[] {
  return [R.claude(), R.codex(), R.copilot(), ...R.gemini(), R.qwen(), R.kimi(), R.opencode(), path.join(HOME, '.airecall'), path.join(HOME, '.agents')].map((x) => path.resolve(x));
}

/** Where the tools keep their sessions: the only places a conversation may be put back to. */
export function sessionRoots(): string[] {
  return [R.claude(), R.codex(), R.copilot(), ...R.gemini(), R.qwen(), R.kimi()].map((x) => path.resolve(x));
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
    // the repo is untrusted: never let its config run a program (fsmonitor, hooks), take no locks
    const list = execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', root, 'ls-files', '-z', '--', ...rel], {
      encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    });
    for (const f of list.split('\0').filter(Boolean)) for (const r of rel) if (f === r || f.startsWith(r + '/')) out.add(r);
  } catch {
    /* not a repo, or git missing */
  }
  return out;
}

/** Files a session owns, by tool. Only files under that tool's own folder, named after the session. */
export function sessionFiles(s: Session): { files: string[]; lines: { file: string; field: string }[] } {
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
      if (s.file && !s.archived && path.basename(s.file).includes(id)) {
        add(s.file, path.join(R.codex(), 'sessions'));
        add(s.file, path.join(R.codex(), 'archived_sessions'));
      }
      lines.push({ file: path.join(R.codex(), 'history.jsonl'), field: 'session_id' });
      break;
    case 'copilot-cli':
      if (!s.archived) {
        const root = path.join(R.copilot(), 'session-state');
        add(s.file && path.basename(path.dirname(s.file)) === id ? path.dirname(s.file) : path.join(root, id), root);
      }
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
export const OWN_FILES = new Set(['claude', 'codex', 'copilot-cli', 'gemini', 'qwen', 'kimi']);

/** Tools whose sessions AI Recall can put in the recycle bin (and delete for good). */
export function cleanableTools(): string[] {
  return [...OWN_FILES, ...Object.keys(BY_TOOL)];
}

/** True when AI Recall can delete this specific session (e.g. excludes OpenCode separate channel DBs like opencode-dev.db). */
export function canDeleteSession(s: Pick<Session, 'tool' | 'file' | 'archived'>): boolean {
  if (s.archived) return true;
  if (OWN_FILES.has(s.tool)) return true;
  const spec = BY_TOOL[s.tool];
  return !!spec && (!spec.owns || spec.owns(s));
}

export interface ByToolSpec {
  cmd: string;
  files: (id: string) => string[];
  argv: (ids: string[]) => string[];
  batch?: number;
  idRe: RegExp;
  sharedDb?: boolean;
  /** extra environment variables for the tool's delete command */
  env?: Record<string, string>;
  /** if running from HOME leaves sessions behind, retry from the project folder when it carries no tool config */
  retryInProject?: boolean;
  /** optional filter when only some sessions of this tool can be deleted by its CLI */
  owns?: (s: Pick<Session, 'file'>) => boolean;
  /**
   * Look up which ids still exist in this tool's files/database and each session's last-updated time (ms).
   * When `strict` is true (Delete for good), throws if an existing DB cannot be read (e.g. locked) instead of pretending rows are gone,
   * and sets `channel` when a session lives in a separate channel DB the default CLI cannot edit.
   */
  inspect: (ids: string[], strict?: boolean) => Map<string, { updatedAt?: number; channel?: string }>;
}

/**
 * Tools that keep conversations in databases/indexes only they should edit (Antigravity CLI, OpenCode).
 * Clean up puts their conversations in the recycle bin without touching them (AI Recall just stops
 * listing them); "Delete for good" asks the tool itself to delete them, and that step can't be undone.
 * `files`: per-session files on disk (empty when every session lives in a shared DB, `sharedDb: true`).
 */
export const BY_TOOL: Record<string, ByToolSpec> = {
  antigravity: {
    cmd: 'agy',
    files: (id) => [path.join(R.agy(), 'conversations', `${id}.db`), path.join(R.agy(), 'brain', id), path.join(R.agy(), 'annotations', `${id}.pbtxt`)],
    argv: (ids) => ['agy', 'conversations', 'clean', '--yes', ...ids],
    batch: 50,
    idRe: /^[0-9a-f-]{8,64}$/i,
    // still known to agy: any of its files, or its row in conversation_summaries.db
    inspect: (ids, strict = false) => {
      const root = R.agy();
      const out = new Map<string, { updatedAt?: number }>();
      for (const id of ids) {
        const fsHere = BY_TOOL.antigravity!.files(id).filter(exists);
        if (fsHere.length) {
          const conv = path.join(root, 'conversations', `${id}.db`);
          const mtime = fs.statSync(conv, { throwIfNoEntry: false })?.mtimeMs;
          out.set(id, { updatedAt: mtime });
        }
      }
      const db = path.join(root, 'conversation_summaries.db');
      if (fs.lstatSync(db, { throwIfNoEntry: false })?.isFile())
        try {
          const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
          const d = new DatabaseSync(db, { readOnly: true });
          try {
            d.exec('PRAGMA query_only = ON');
            if ((d.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'").get() as { n: number }).n) {
              const cols = new Set((d.prepare('PRAGMA table_info(conversation_summaries)').all() as { name: string }[]).map((r) => r.name));
              const q = d.prepare(cols.has('last_modified_time')
                ? 'SELECT last_modified_time AS t FROM conversation_summaries WHERE conversation_id = ? LIMIT 1'
                : 'SELECT 1 AS x FROM conversation_summaries WHERE conversation_id = ? LIMIT 1');
              for (const id of ids) {
                const row = q.get(id) as { t?: unknown } | undefined;
                if (!row) continue;
                const ts = toMs(row.t);
                const prev = out.get(id)?.updatedAt;
                out.set(id, { updatedAt: ts && prev ? Math.max(ts, prev) : ts ?? prev });
              }
            }
          } finally {
            d.close();
          }
        } catch (e) {
          if (strict) throw new Error(`Could not read Antigravity CLI's database (is agy using it?): ${(e as Error).message}. Nothing was deleted.`);
          // Non-strict preview/fallback: never pretend DB-only conversations are gone when the DB is temporarily locked
          for (const id of ids) if (!out.has(id)) out.set(id, {});
        }
      return out;
    },
  },
  opencode: {
    cmd: 'opencode',
    files: () => [],
    argv: ([id]) => ['opencode', 'session', 'delete', id!],
    batch: 1,
    idRe: /^[A-Za-z0-9][A-Za-z0-9_-]{3,80}$/,
    sharedDb: true,
    env: { OPENCODE_DISABLE_PROJECT_CONFIG: 'true' },
    retryInProject: true,
    // `opencode session delete` only edits the default channel DB (opencode.db), not opencode-dev.db etc.
    owns: (s) => !s.file || pathEq(path.basename(s.file), 'opencode.db'),
    inspect: (ids, strict = false) => {
      const out = new Map<string, { updatedAt?: number; channel?: string }>();
      const dir = R.opencode();
      const db = path.join(dir, 'opencode.db');
      if (fs.lstatSync(db, { throwIfNoEntry: false })?.isFile())
        try {
          const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
          const d = new DatabaseSync(db, { readOnly: true });
          try {
            d.exec('PRAGMA query_only = ON');
            const tables = new Set((d.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
            const table = tables.has('session_v2') ? 'session_v2' : tables.has('session') ? 'session' : undefined;
            if (table) {
              const cols = new Set((d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name));
              const sel = [cols.has('time_updated') ? 'time_updated' : 'NULL AS time_updated', cols.has('time_created') ? 'time_created' : 'NULL AS time_created'].join(', ');
              const q = d.prepare(`SELECT ${sel} FROM ${table} WHERE id = ? LIMIT 1`);
              const msgTable = tables.has('session_message') ? 'session_message' : tables.has('message') ? 'message' : undefined;
              let mq: { get: (id: string) => unknown } | undefined;
              if (msgTable) {
                const mcols = new Set((d.prepare(`PRAGMA table_info(${msgTable})`).all() as { name: string }[]).map((r) => r.name));
                const msel = [mcols.has('time_updated') ? 'MAX(time_updated) AS tu' : 'NULL AS tu', mcols.has('time_created') ? 'MAX(time_created) AS tc' : 'NULL AS tc'];
                if (mcols.has('session_id') && (mcols.has('time_updated') || mcols.has('time_created')))
                  mq = d.prepare(`SELECT ${msel.join(', ')} FROM ${msgTable} WHERE session_id = ?`);
              }
              for (const id of ids) {
                const row = q.get(id) as { time_updated?: unknown; time_created?: unknown } | undefined;
                if (!row) continue;
                const mrow = mq?.get(id) as { tu?: unknown; tc?: unknown } | undefined;
                const ts = [toMs(num(row.time_updated) || undefined), toMs(num(row.time_created) || undefined), toMs(num(mrow?.tu) || undefined), toMs(num(mrow?.tc) || undefined)].filter((x): x is number => !!x);
                out.set(id, { updatedAt: ts.length ? Math.max(...ts) : undefined });
              }
            }
          } finally {
            d.close();
          }
        } catch (e) {
          if (strict) throw new Error(`Could not read OpenCode's database (is OpenCode running and locking it?): ${(e as Error).message}. Nothing was deleted.`);
          // Non-strict preview/fallback: never pretend sessions are gone when the DB is temporarily locked
          for (const id of ids) out.set(id, {});
        }
      // On Delete for good: catch legacy 0.1.31 bin entries whose session actually lives in a separate channel DB (opencode-dev.db, etc.)
      if (strict) {
        const missing = ids.filter((id) => !out.has(id));
        if (missing.length) {
          const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
          for (const name of safeList(dir)) {
            if (!/^opencode-[A-Za-z0-9._-]+\.db$/.test(name)) continue;
            const cdb = path.join(dir, name);
            if (!fs.lstatSync(cdb, { throwIfNoEntry: false })?.isFile()) continue;
            try {
              const d = new DatabaseSync(cdb, { readOnly: true });
              try {
                d.exec('PRAGMA query_only = ON');
                const tables = new Set((d.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
                const table = tables.has('session_v2') ? 'session_v2' : tables.has('session') ? 'session' : undefined;
                if (!table) continue;
                const q = d.prepare(`SELECT 1 AS x FROM ${table} WHERE id = ? LIMIT 1`);
                for (const id of missing) if (!out.has(id) && q.get(id)) out.set(id, { channel: name });
              } finally {
                d.close();
              }
            } catch (e) {
              throw new Error(`Could not read OpenCode's channel database ${name} (is OpenCode running and locking it?): ${(e as Error).message}. Nothing was deleted.`);
            }
          }
        }
      }
      return out;
    },
  },
};

/** The Gemini CLI folder for a project: ~/.gemini/tmp/<slug>, found by its registry or .project_root marker. */
function geminiDirs(p: string): { dir: string; registry: string; slug: string }[] {
  const out: { dir: string; registry: string; slug: string }[] = [];
  const mine = ofProject(p);
  for (const root of R.gemini()) {
    const registry = path.join(root, 'projects.json');
    const reg = readJson<any>(registry)?.projects;
    const slugs = new Set<string>();
    if (reg && typeof reg === 'object') for (const k of Object.keys(reg)) if (mine(k) && typeof reg[k] === 'string') slugs.add(reg[k]);
    for (const slug of safeList(path.join(root, 'tmp'))) if (mine(readText(path.join(root, 'tmp', slug, '.project_root'))?.trim())) slugs.add(slug);
    for (const slug of slugs) if (/^[a-z0-9-]{1,120}$/.test(slug) && isDir(path.join(root, 'tmp', slug))) out.push({ dir: path.join(root, 'tmp', slug), registry, slug });
  }
  return out;
}

/** Qwen Code's per-folder directories (~/.qwen/projects/<name>) holding this project's chats. */
function qwenDirsOf(p: Project): string[] {
  return [...new Set(p.sessions.filter((s) => s.tool === 'qwen' && s.file).map((s) => path.dirname(path.dirname(s.file!))))].filter((d) => inside(d, path.join(R.qwen(), 'projects')) && isDir(d));
}

/** Claude Code's per-folder directories (~/.claude/projects/<encoded>) holding this project's sessions or memory, including alternate spellings and links. */
function claudeDirsOf(p: Project): string[] {
  const base = path.resolve(R.claudeProjects());
  const raw = [
    path.join(base, encodeClaudePath(p.path)),
    ...p.sessions.filter((s) => s.tool === 'claude' && s.file && !s.archived).map((s) => path.dirname(s.file!)),
    ...p.memory.filter((m) => m.tool === 'claude' && m.path).map((m) => path.dirname(path.dirname(m.path))),
  ];
  const seen = new Map<string, string>();
  for (const r of raw) {
    const d = path.resolve(r);
    const k = normPath(d);
    if (!seen.has(k) && pathEq(path.dirname(d), base) && isDir(d)) seen.set(k, d);
  }
  return [...seen.values()];
}

/**
 * Every `[projects."<path>"]` in Codex's config.toml matching `p`: the header line as written, the
 * block under it, and where that block starts and ends in `raw`. Lines inside multi-line strings and
 * multi-line arrays are never taken for a table header, so a value that mentions one can't move the
 * block's edges.
 */
function codexBlocks(raw: string, p: string | ((key: string) => boolean)): { header: string; block: string; start: number; end: number }[] {
  const lines = raw.split('\n');
  const offsets: number[] = [];
  let at = 0;
  for (const l of lines) {
    offsets.push(at);
    at += l.length + 1;
  }
  const top = tomlTopLevel(lines);
  const isHeader = (i: number) => top[i] && /^\s*\[/.test(lines[i]!);
  const out: { header: string; block: string; start: number; end: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!isHeader(i)) continue;
    const m = /^\s*\[\s*projects\s*\.\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*\]\s*(?:#.*)?$/.exec(lines[i]!);
    if (!m) continue;
    let key: string;
    try {
      key = m[1]!.startsWith('"') ? JSON.parse(m[1]!) : m[1]!.slice(1, -1);
    } catch {
      continue;
    }
    if (typeof p === 'string' ? key !== p : !p(key)) continue;
    let j = i + 1;
    while (j < lines.length && !isHeader(j)) j++;
    const start = offsets[i]!;
    const end = j < lines.length ? offsets[j]! : raw.length;
    out.push({ header: lines[i]!, block: raw.slice(start, end).replace(/\n$/, ''), start, end });
    i = j - 1;
  }
  return out;
}

/** First matching `[projects."<path>"]` block in Codex's config.toml, or undefined. */
export function codexBlock(raw: string, p: string | ((key: string) => boolean)): { header: string; block: string; start: number; end: number } | undefined {
  return codexBlocks(raw, p)[0];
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
  const channelDbs = new Map<string, { tool: string; count: number }>();
  // a Claude Code folder that is a link (synced elsewhere): removing the link hides it, the files stay where it points
  const claudeDirs = claudeDirsOf(p);
  const linkMode = claudeDirs.length > 0 && claudeDirs.every(isLink);
  const inLink = (s: Session) => linkMode && s.tool === 'claude' && !!s.file && !s.archived && claudeDirs.some((d) => pathEq(d, path.dirname(path.resolve(s.file!))));
  // check once per tool which BY_TOOL sessions are still present in that tool's DB/index
  const byToolInfo = new Map<string, Map<string, { updatedAt?: number }>>();
  for (const tool of Object.keys(BY_TOOL)) {
    const ids = p.sessions.filter((s) => s.tool === tool && !s.archived && canDeleteSession(s) && validSessionId(s.id)).map((s) => s.id);
    if (ids.length) byToolInfo.set(tool, BY_TOOL[tool]!.inspect(ids, false));
  }
  for (const s of p.sessions) {
    if (!validSessionId(s.id)) continue;
    const byTool = BY_TOOL[s.tool];
    if (!canDeleteSession(s)) {
      if (byTool && s.file) {
        const base = path.basename(s.file);
        const cur = channelDbs.get(base) ?? { tool: s.tool, count: 0 };
        cur.count++;
        channelDbs.set(base, cur);
      } else shared.set(s.tool, (shared.get(s.tool) ?? 0) + 1);
      continue;
    }
    const files = byTool ? byTool.files(s.id).filter(exists) : sessionFiles(s).files;
    const info = byTool ? byToolInfo.get(s.tool)?.get(s.id) : undefined;
    const stillThere = byTool ? !!info : files.length > 0;
    // the transcript itself, not its folders (those change whenever anything inside is touched);
    // for shared-DB tools (OpenCode) use the session's own last-updated time, not the shared DB mtime
    const mtime = byTool
      ? (!s.archived && stillThere ? (info?.updatedAt ?? s.end ?? 0) : 0)
      : s.file && !s.archived ? (fs.statSync(s.file, { throwIfNoEntry: false })?.mtimeMs ?? 0) : 0;
    const isLive = !!s.running || (!s.archived && now - mtime < LIVE_MS);
    if (isLive) live.add(s.tool);
    items.push({
      key: `s:${s.tool}:${s.id}`,
      group: 'session',
      tool: s.tool,
      label: s.title ?? s.id,
      sub: s.archived && s.archive ? `Archived (a copy is in ${tildify(s.archive)}, it stays there): removes AI Recall's record of it`
        : s.archived || !stillThere ? `${label(s.tool)} already deleted this transcript: removes AI Recall's record of it`
        : byTool ? `Stays in ${label(s.tool)} until you delete it for good in the recycle bin; then ${label(s.tool)} deletes it itself`
        : inLink(s) ? `In a synced folder (a link to ${tildify(realOr(path.dirname(s.file!)))}): unticked, the file stays there when the link goes; ticked, it goes to the recycle bin`
        : s.lastPrompt ?? s.firstPrompt,
      shown: files.map(tildify),
      bytes: files.reduce((n, f) => n + size(f), 0),
      on: !isLive && !inLink(s),
      blocked: isLive ? 'Running, or used in the last two minutes: close it first' : undefined,
      start: s.start,
      end: s.end,
    });
  }
  for (const [file, { tool, count }] of channelDbs) notCleaned.push(`${label(tool)}: ${count} session${count === 1 ? '' : 's'} kept in ${file} (a separate channel database). Delete ${count === 1 ? 'it' : 'them'} in that ${label(tool)} channel.`);
  for (const [t, n] of shared) notCleaned.push(`${label(t)}: ${n} session${n === 1 ? '' : 's'} kept in ${label(t)}'s own database. Delete ${n === 1 ? 'it' : 'them'} in ${label(t)}.`);

  // 2) agent folders and files inside the project
  const root = p.path;
  const mine = ofProject(root); // every spelling of this folder that the scan lists here (D:/x, d:\x, x/, a link)
  const homeRoots = homeToolRoots();
  const rootReal = realOr(root);
  if (isDir(root) && !pathEq(root, HOME) && !inside(HOME, root) && !pathEq(root, path.parse(root).root)) {
    const found = [...AGENT_DIRS, ...AGENT_FILES].filter((rel) => exists(path.join(root, rel)));
    const tracked = gitTracked(root, found);
    for (const rel of found) {
      const full = path.join(root, rel);
      const real = realOr(full);
      // never a tool's home folder (a project at ~ would offer ~/.claude) or anything outside the project
      if (homeRoots.some((h) => pathEq(real, h) || inside(h, real) || inside(real, h))) continue;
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
  if (claudeDirs.length) {
    const mineDirs = new Set(claudeDirs.map(normPath));
    const twins = projects.filter((q) => q !== p && claudeDirsOf(q).some((d) => mineDirs.has(normPath(d))));
    const mem = claudeDirs.reduce((n, d) => n + safeList(path.join(d, 'memory')).filter((f) => f.endsWith('.md')).length, 0);
    items.push({
      key: 'h:claude-folder',
      group: 'home',
      tool: 'claude',
      needs: linkMode ? undefined : 'claude',
      label: linkMode ? `Claude Code's folder for this project (${claudeDirs.length === 1 ? 'a link' : `${claudeDirs.length} links`})` : claudeDirs.length === 1 ? "Claude Code's folder for this project" : `Claude Code's folders for this project (${claudeDirs.length})`,
      sub: linkMode
        ? `only the link goes: Claude Code stops seeing it, the files stay in ${claudeDirs.map((d) => tildify(realOr(d))).join(', ')}${mem ? ` (memory: ${mem} file${mem === 1 ? '' : 's'})` : ''}`
        : [mem && `memory: ${mem} file${mem === 1 ? '' : 's'}`, 'and any session left in it'].filter(Boolean).join(', '),
      shown: claudeDirs.map(tildify),
      bytes: claudeDirs.reduce((n, d) => n + size(d), 0),
      on: !twins.length && !live.has('claude'),
      blocked: twins.length ? `Claude Code files ${twins.map((q) => tildify(q.path)).join(', ')} in the same folder` : live.has('claude') ? 'A Claude Code session is open here' : undefined,
    });
  }
  // Claude Code's memory notes, one by one (a folder like ~/Work can hold notes of several projects).
  // Unticked to start with: Claude Code's folder above takes them all.
  const notes = new Map<string, { files: string[]; bytes: number }>();
  for (const d of claudeDirs)
    for (const name of safeList(path.join(d, 'memory'))) {
      const f = path.join(d, 'memory', name);
      if (!MEMORY_NOTE.test(name) || name === 'MEMORY.md' || !fs.lstatSync(f, { throwIfNoEntry: false })?.isFile()) continue;
      const n = notes.get(name) ?? notes.set(name, { files: [], bytes: 0 }).get(name)!;
      n.files.push(f);
      n.bytes += size(f);
    }
  for (const [name, n] of [...notes].sort((a, b) => a[0].localeCompare(b[0]))) {
    const m = p.memory.find((x) => x.tool === 'claude' && n.files.some((f) => pathEq(f, x.path)));
    items.push({ key: `m:${name}`, group: 'memory', tool: 'claude', label: name, sub: [m?.type, m?.description].filter(Boolean).join(': ') || undefined, shown: n.files.map(tildify), bytes: n.bytes, on: false, end: m?.mtime });
  }
  const cfgRaw = readText(R.claudeJson(), 64 * 1024 * 1024);
  let cfg: any;
  try {
    cfg = cfgRaw ? JSON.parse(cfgRaw) : undefined;
  } catch {
    cfg = undefined;
  }
  const cfgKeys = cfg?.projects && typeof cfg.projects === 'object' ? Object.keys(cfg.projects).filter(mine) : [];
  if (cfgKeys.length) {
    items.push({ key: 'h:claude-json', group: 'home', tool: 'claude', label: 'Claude Code settings for this folder', sub: 'its entry in ~/.claude.json: trust, allowed tools, MCP servers, last cost', shown: ['~/.claude.json'], bytes: cfgKeys.reduce((n, k) => n + (JSON.stringify(cfg.projects[k]) ?? '').length, 0), on: true });
  }
  const hist = path.join(R.claude(), 'history.jsonl');
  const prompts = jsonLines(hist).filter((x) => mine(x.o?.project));
  if (prompts.length) {
    items.push({ key: 'h:claude-history', group: 'home', tool: 'claude', label: `${prompts.length} prompt${prompts.length === 1 ? '' : 's'} in Claude Code's prompt history`, sub: 'the ↑ list Claude Code shows in this folder (~/.claude/history.jsonl)', shown: ['~/.claude/history.jsonl'], bytes: prompts.reduce((n, x) => n + x.line.length + 1, 0), on: true });
  }
  const toml = path.join(R.codex(), 'config.toml');
  const blocks = codexBlocks(readText(toml) ?? '', mine);
  if (blocks.length) items.push({ key: 'h:codex-config', group: 'home', tool: 'codex', label: 'Codex settings for this folder', sub: `its [projects] entry in ${tildify(toml)} (trust level)`, shown: [tildify(toml)], bytes: blocks.reduce((n, b) => n + b.block.length, 0), on: true });
  const gem = geminiDirs(root);
  if (gem.length) {
    items.push({ key: 'h:gemini', group: 'home', tool: 'gemini', needs: 'gemini', label: "Gemini CLI's folder for this project", sub: 'chats, checkpoints and its projects.json entry', shown: gem.map((g) => tildify(g.dir)), bytes: gem.reduce((n, g) => n + size(g.dir), 0), on: !live.has('gemini'), blocked: live.has('gemini') ? 'A Gemini CLI session is open here' : undefined });
  }
  const gemTrust = R.gemini()
    .map((r) => path.join(r, 'trustedFolders.json'))
    .filter((tf) => {
      const trusted = readJson<any>(tf);
      return !!trusted && typeof trusted === 'object' && Object.keys(trusted).some(mine);
    });
  if (gemTrust.length) {
    items.push({ key: 'h:gemini-trust', group: 'home', tool: 'gemini', label: 'Gemini CLI trust for this folder', sub: gemTrust.map(tildify).join(', '), shown: gemTrust.map(tildify), bytes: 0, on: true });
  }
  const qwenDirs = qwenDirsOf(p);
  if (qwenDirs.length) {
    const qwenSet = new Set(qwenDirs.map(normPath));
    const others = projects.some((q) => q !== p && q.sessions.some((s) => s.tool === 'qwen' && s.file && qwenSet.has(normPath(path.dirname(path.dirname(s.file))))));
    items.push({ key: 'h:qwen', group: 'home', tool: 'qwen', needs: 'qwen', label: "Qwen Code's folder for this project", shown: qwenDirs.map(tildify), bytes: qwenDirs.reduce((n, d) => n + size(d), 0), on: !others && !live.has('qwen'), blocked: others ? 'Shared with another folder' : live.has('qwen') ? 'A Qwen Code session is open here' : undefined });
  }
  const agyHistory = jsonLines(path.join(R.agy(), 'history.jsonl')).filter((x) => mine(x.o?.workspace));
  const agyLast = readJson<any>(path.join(R.agy(), 'cache', 'last_conversations.json'));
  const agyPointer = !!agyLast && typeof agyLast === 'object' && Object.keys(agyLast).some(mine);
  if (agyHistory.length || agyPointer)
    items.push({ key: 'h:agy-history', group: 'home', tool: 'antigravity', label: `${agyHistory.length} prompt${agyHistory.length === 1 ? '' : 's'} in Antigravity CLI's prompt history`, sub: "and which conversation `agy --continue` picks in this folder", shown: [tildify(path.join(R.agy(), 'history.jsonl')), ...(agyPointer ? [tildify(path.join(R.agy(), 'cache', 'last_conversations.json'))] : [])], bytes: agyHistory.reduce((n, x) => n + x.line.length + 1, 0), on: true });
  const agySettings = path.join(R.agy(), 'settings.json');
  const agyTrusted = readJson<any>(agySettings)?.trustedWorkspaces;
  if (Array.isArray(agyTrusted) && agyTrusted.some(mine))
    items.push({ key: 'h:agy-trust', group: 'home', tool: 'antigravity', label: 'Antigravity CLI trust for this folder', sub: tildify(agySettings), shown: [tildify(agySettings)], bytes: 0, on: true });
  const copilotCfg = path.join(R.copilot(), 'config.json');
  const cc = readJson<any>(copilotCfg);
  const trustKey = Array.isArray(cc?.trusted_folders) ? 'trusted_folders' : Array.isArray(cc?.trustedFolders) ? 'trustedFolders' : undefined;
  if (trustKey && cc[trustKey].some(mine)) items.push({ key: 'h:copilot-trust', group: 'home', tool: 'copilot-cli', label: 'Copilot CLI trust for this folder', sub: tildify(copilotCfg), shown: [tildify(copilotCfg)], bytes: 0, on: true });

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
export function moveFile(a: string, b: string): void {
  try {
    renameSafe(a, b);
  } catch (e: any) {
    if (e?.code !== 'EXDEV') throw e;
    fs.cpSync(a, b, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
    fs.rmSync(a, { recursive: true, maxRetries: 5, retryDelay: 50 });
  }
}

function writeManifest(dir: string, m: Manifest): void {
  replaceFile(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2), 0o600, 'refuse');
}

/** Replace a file's text all at once, keeping its mode. */
function replaceText(file: string, text: string): void {
  replaceFile(file, text);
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
function dropLines(link: string, drop: (o: any) => boolean): string[] {
  // a link (dotfile managers) is kept: its target is what gets rewritten
  const file = fs.lstatSync(link).isSymbolicLink() ? fs.realpathSync(link) : link;
  let fd = fs.openSync(file, 'r');
  let tmp: string | undefined;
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
    for (let i = 0; ; i++) {
      if (tmp) fs.rmSync(tmp, { force: true });
      tmp = tempBeside(file, keep.join('\n') + (keep.length ? '\n' : '') + carry); // keeps the file's mode
      if (!take()) break; // nothing appended since: swap now
      if (i >= 20) throw new Error(`${tildify(link)} keeps changing; try again in a moment`);
    }
    // same file still? (another program may have replaced it)
    if (fs.statSync(file, { bigint: true }).ino !== fs.fstatSync(fd, { bigint: true }).ino) throw new Error(`${tildify(link)} was replaced while cleaning; try again`);
    // Windows forbids renaming over a file with an open handle, so close our fd before swapping
    fs.closeSync(fd);
    fd = -1;
    renameSafe(tmp, file);
    tmp = undefined;
    return gone;
  } finally {
    if (fd >= 0) fs.closeSync(fd);
    if (tmp) fs.rmSync(tmp, { force: true });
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

/** `saved`: session keys already copied to the archive (Keep a copy), so the bin doesn't call them unsaved */
export function runClean(projects: Project[], p: Project, keys: string[], saved: string[] = []): CleanRecord {
  return withWriteLock(`cleaning up ${tildify(p.path)}`, () => runCleanUnlocked(projects, p, keys, saved));
}

/** Clean up. Re-checks the plan first; on any failure, puts back what it did. */
function runCleanUnlocked(projects: Project[], p: Project, keys: string[], saved: string[] = []): CleanRecord {
  const plan = planClean(projects, p);
  const byKey = new Map(plan.items.map((x) => [x.key, x]));
  const picked = [...new Set(keys)].map((k) => byKey.get(k));
  if (!picked.length) throw new Error('Nothing selected.');
  if (picked.some((x) => !x)) throw new Error('Some of those are already gone. Look again.');
  // another window may have put one in the bin after this page's scan
  const binned = binnedSessions();
  if (keys.some((k) => k.startsWith('s:') && binned.has(k.slice(2)))) throw new Error('Some of those are already in the recycle bin (another AI Recall window?). Look again.');
  const items = picked as CleanItem[];
  const blocked = items.find((x) => x.blocked);
  if (blocked) throw new Error(`${blocked.label}: ${blocked.blocked}`);
  for (const h of items.filter((x) => x.needs)) {
    const left = plan.items.find((x) => x.group === 'session' && x.tool === h.needs && !keys.includes(x.key) && x.shown.some((f) => h.shown.some((d) => inside(expandTilde(f), expandTilde(d)))));
    if (left) throw new Error(`${h.label} still holds the session "${left.label}": pick it too, or keep the folder.`);
  }

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const id = `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = path.join(cleanedDir(), id);
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true, mode: 0o700 });
  const m: Manifest = { version: 1, id, path: p.path, at: Date.now(), items: items.map((x) => ({ key: x.key, label: x.label, group: x.group })), bytes: items.reduce((n, x) => n + x.bytes, 0), ops: [], ...(saved.length ? { saved: saved.filter((k) => items.some((x) => x.key === k)) } : {}) };
  const done = (op: Op) => {
    m.ops.push(op);
    writeManifest(dir, m);
  };
  writeManifest(dir, m);
  let n = 0;
  const park = (f: string, session?: string) => {
    if (!exists(f)) return;
    const backup = path.join(dir, 'files', `${String(++n).padStart(4, '0')}-${path.basename(f)}`);
    moveFile(f, backup);
    done(session ? { kind: 'file', from: f, backup, session } : { kind: 'file', from: f, backup });
  };
  const lineFile = (file: string, drop: (o: any) => boolean) => {
    if (!exists(file)) return;
    const gone = dropLines(file, drop);
    if (!gone.length) return;
    const backup = path.join(dir, `lines-${++n}.jsonl`);
    fs.writeFileSync(backup, gone.join('\n') + '\n', { mode: 0o600 });
    done({ kind: 'lines', file, backup, count: gone.length });
  };
  // the same folder can be written several ways (D:/x and D:\x, a trailing slash, a link): take every one the scan lists here
  const mine = ofProject(p.path);
  /** Every key of the object at `at` in a JSON file that names this folder. */
  const dropKeys = (file: string, at: string[]) => {
    const gone: [string, string][] = [];
    if (exists(file) && editJson(file, (o) => {
      let t = o;
      for (const k of at) t = t && typeof t === 'object' ? t[k] : undefined;
      if (!t || typeof t !== 'object' || Array.isArray(t)) return false;
      for (const k of Object.keys(t).filter(mine)) {
        gone.push([k, JSON.stringify(t[k]) ?? 'null']);
        delete t[k];
      }
      return gone.length > 0;
    })) for (const [k, value] of gone) done({ kind: 'json-key', file, keys: [...at, k], value });
  };
  /** Every entry naming this folder in a list (trusted folders) of a JSON file. */
  const dropListed = (file: string, listKey: (o: any) => string) => {
    let key = '';
    const gone: string[] = [];
    if (exists(file) && editJson(file, (o) => {
      key = o && typeof o === 'object' ? listKey(o) : '';
      if (!key || !Array.isArray(o[key])) return false;
      gone.push(...o[key].filter(mine));
      if (!gone.length) return false;
      o[key] = o[key].filter((x: unknown) => !mine(x));
      return true;
    })) for (const value of gone) done({ kind: 'json-list', file, key, value });
  };

  try {
    // sessions: their files, their lines in shared logs, AI Recall's record
    const lineDrops = new Map<string, { field: string; ids: Set<string> }>();
    const storeKeys: string[] = [];
    for (const it of items.filter((x) => x.group === 'session')) {
      const [, tool, sid] = it.key.split(':') as [string, string, string];
      const s = p.sessions.find((x) => x.tool === tool && x.id === sid);
      if (!s) continue;
      if (BY_TOOL[tool]) {
        done({ kind: 'pending', tool, id: sid }); // nothing touched: hidden until Delete for good
        storeKeys.push(`${tool}:${sid}`);
        continue;
      }
      const { files, lines } = sessionFiles(s);
      for (const f of files) park(f, it.key);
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

    // memory notes one by one (Claude Code's folder, if picked too, takes them all anyway), with their line in MEMORY.md
    if (!items.some((x) => x.key === 'h:claude-folder'))
      for (const it of items.filter((x) => x.group === 'memory')) {
        const name = it.key.slice(2);
        if (!MEMORY_NOTE.test(name) || name === 'MEMORY.md') continue;
        for (const d of claudeDirsOf(p)) {
          const f = path.join(d, 'memory', name);
          if (!fs.lstatSync(f, { throwIfNoEntry: false })?.isFile()) continue;
          park(f);
          const index = path.join(d, 'memory', 'MEMORY.md');
          const text = readText(index, 4 * 1024 * 1024);
          if (text === undefined) continue;
          const all = text.split('\n');
          const gone = all.filter((l) => l.includes(`](${name})`));
          if (!gone.length) continue;
          replaceFile(index, all.filter((l) => !l.includes(`](${name})`)).join('\n'), undefined, 'refuse');
          done({ kind: 'md-lines', file: index, lines: gone });
        }
      }

    // home folder
    for (const it of items.filter((x) => x.group === 'home')) {
      switch (it.key) {
        case 'h:claude-folder':
          for (const d of claudeDirsOf(p)) {
            if (isLink(d)) {
              // only the link goes; the sessions behind it leave the list with it (their records come back on Restore)
              const hidden = p.sessions.filter((s) => s.tool === 'claude' && s.file && pathEq(path.dirname(path.resolve(s.file)), d)).map((s) => `${s.tool}:${s.id}`);
              if (hidden.length) {
                const entries = takeEntries(hidden);
                if (Object.keys(entries).length) done({ kind: 'store', entries });
              }
            }
            park(d);
          }
          break;
        case 'h:claude-json':
          dropKeys(R.claudeJson(), ['projects']);
          break;
        case 'h:claude-history':
          lineFile(path.join(R.claude(), 'history.jsonl'), (o) => mine(o?.project));
          break;
        case 'h:codex-config': {
          const file = path.join(R.codex(), 'config.toml');
          for (let guard = 0; guard < 50; guard++) {
            const raw = fs.readFileSync(file, 'utf8');
            const b = codexBlock(raw, mine);
            if (!b) break;
            // only the seam is tidied: the rest of the file stays byte for byte
            const before = raw.slice(0, b.start), after = raw.slice(b.end);
            replaceText(file, after ? before.replace(/\n{3,}$/, '\n\n') + after : before.replace(/\n+$/, before.trim() ? '\n' : ''));
            done({ kind: 'toml', file, header: b.header, block: b.block });
          }
          break;
        }
        case 'h:gemini': {
          const registries = new Set<string>();
          for (const g of geminiDirs(p.path)) {
            park(g.dir);
            registries.add(g.registry);
          }
          for (const r of registries) dropKeys(r, ['projects']);
          break;
        }
        case 'h:gemini-trust':
          for (const root of R.gemini()) dropKeys(path.join(root, 'trustedFolders.json'), []);
          break;
        case 'h:qwen':
          for (const d of qwenDirsOf(p)) park(d);
          break;
        case 'h:agy-history': {
          lineFile(path.join(R.agy(), 'history.jsonl'), (o) => mine(o?.workspace));
          dropKeys(path.join(R.agy(), 'cache', 'last_conversations.json'), []);
          break;
        }
        case 'h:agy-trust':
          dropListed(path.join(R.agy(), 'settings.json'), () => 'trustedWorkspaces');
          break;
        case 'h:copilot-trust':
          dropListed(path.join(R.copilot(), 'config.json'), (o) => (Array.isArray(o.trusted_folders) ? 'trusted_folders' : Array.isArray(o.trustedFolders) ? 'trustedFolders' : ''));
          break;
      }
    }
  } catch (e) {
    const skipped = undoOps(m);
    if (!skipped.length) {
      // Everything was put back: remove the aborted backup dir (or mark it undone) so a stale manifest can never hide sessions or be purged later
      let cleared = false;
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        cleared = !exists(dir);
      } catch {}
      if (!cleared) {
        try {
          m.undone = Date.now();
          writeManifest(dir, m);
          cleared = true;
        } catch {}
      }
      if (!cleared) throw new Error(`Clean up stopped and files were put back, but ${tildify(dir)} could not be cleared (Restore it in the recycle bin): ${(e as Error).message}`);
      throw new Error(`Clean up stopped and everything was put back: ${(e as Error).message}`);
    }
    // Never leave pending tool-DB sessions in a partial-rollback manifest where Delete for good could later delete them
    const pendingKeys = new Set(m.ops.filter((o): o is Extract<Op, { kind: 'pending' }> => o.kind === 'pending').map((o) => `s:${o.tool}:${o.id}`));
    if (pendingKeys.size) {
      m.ops = m.ops.filter((o) => o.kind !== 'pending');
      m.items = m.items.filter((it) => !pendingKeys.has(it.key));
    }
    let savedManifest = false;
    try {
      writeManifest(dir, m);
      savedManifest = true;
    } catch {}
    throw new Error(`Clean up stopped (could not put back: ${skipped.join('; ')}${savedManifest ? '' : `; and ${tildify(dir)} could not be updated`}): ${(e as Error).message}`);
  }
  return record(m, dir);
}

function record(m: Manifest, dir: string): CleanRecord {
  const count = (g: string) => m.items.filter((x) => x.group === g).length;
  const pending = m.ops.filter((o) => o.kind === 'pending' && !o.gone).length;
  const saved = new Set(Array.isArray(m.saved) ? m.saved : []);
  return { id: m.id, path: m.path, shown: tildify(m.path), at: m.at, undone: m.undone, sessions: count('session'), project: count('project'), home: count('home'), memory: count('memory'), bytes: m.bytes, backup: tildify(dir), pending, labels: m.items.slice(0, 50).map((x) => x.label), saved: m.items.filter((x) => x.group === 'session' && saved.has(x.key)).length };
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
        case 'md-lines': {
          const cur = readText(op.file, 4 * 1024 * 1024) ?? '';
          const back = op.lines.filter((l) => !cur.split('\n').includes(l));
          if (back.length) {
            fs.mkdirSync(path.dirname(op.file), { recursive: true, mode: 0o700 });
            replaceFile(op.file, (cur && !cur.endsWith('\n') ? cur + '\n' : cur) + back.join('\n') + '\n', undefined, 'refuse');
          }
          break;
        }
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
        case 'pending': // never touched: it is listed again
          if (op.gone) skipped.push(`${TOOLS[op.tool]?.label ?? op.tool} conversation ${op.id}: already deleted for good`);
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

export function undoClean(id: string): { record: CleanRecord; skipped: string[] } {
  return withWriteLock('restoring from the recycle bin', () => undoCleanUnlocked(id));
}

/** Put a clean up back from its backup. */
function undoCleanUnlocked(id: string): { record: CleanRecord; skipped: string[] } {
  const { dir, m } = load(id);
  if (m.undone) throw new Error('That clean up was already undone.');
  const skipped = undoOps(m);
  m.undone = Date.now();
  writeManifest(dir, m);
  return { record: record(m, dir), skipped };
}

export function purgeClean(id: string): Promise<CleanRecord> {
  // async: a tool's own delete command can take a while, and the server keeps answering meanwhile
  return withWriteLockAsync('deleting from the recycle bin for good', () => purgeCleanUnlocked(id));
}

/**
 * Delete a clean up for good: first the conversations their own tool deletes (Antigravity CLI:
 * `agy conversations clean --yes <id>…`), then the backup. After this it cannot be undone. If the tool
 * keeps one (it is open there), nothing else is deleted and the record stays in the recycle bin.
 */
async function purgeCleanUnlocked(id: string): Promise<CleanRecord> {
  const { dir, m } = load(id);
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('unknown clean up');
  if (!m.undone) {
    const waiting = m.ops.filter((o): o is Extract<Op, { kind: 'pending' }> => o.kind === 'pending' && !o.gone);
    for (const tool of new Set(waiting.map((o) => o.tool))) {
      const spec = BY_TOOL[tool];
      const mine = spec ? waiting.filter((o) => o.tool === tool && validSessionId(o.id) && spec.idRe.test(o.id)) : [];
      if (!spec || !mine.length) continue;
      const name = TOOLS[tool]?.label ?? tool;
      const ids = mine.map((o) => o.id);
      const there = spec.inspect(ids, true);
      if (there.size) {
        const now = Date.now();
        for (const [sid, info] of there) {
          if (info.channel)
            throw new Error(`${name} conversation ${sid} lives in ${info.channel} (a separate channel database). Restore this recycle-bin entry and delete it in that ${name} channel. Nothing was deleted.`);
          if (info.updatedAt && info.updatedAt > m.at)
            throw new Error(`${name} conversation ${sid} was used again after you put it in the recycle bin. Restore it from the recycle bin (or delete it fresh once you're done). Nothing was deleted.`);
          if (info.updatedAt && now - info.updatedAt < LIVE_MS)
            throw new Error(`${name} conversation ${sid} is open or was just used in ${name}. Close it there and try again. Nothing was deleted.`);
        }
        if (!onPath(spec.cmd)) throw new Error(`${name} has to delete its conversations itself, and ${spec.cmd} is not on PATH here. Nothing was deleted.`);
        const list = ids.filter((x) => there.has(x));
        const step = spec.batch ?? 50; // 50 ids stay under Windows' 8191-character command line; 1 for single-id tools
        const runBatches = async (batchIds: string[], cwd: string) => {
          let err: unknown;
          let out = '';
          try {
            for (let i = 0; i < batchIds.length; i += step) {
              const s = await runTool(spec.argv(batchIds.slice(i, i + step)), cwd, spec.env);
              if (s) out = s;
            }
          } catch (e) {
            err = e;
          }
          return { err, out };
        };
        let { err: runErr, out: lastOut } = await runBatches(list, HOME);
        // On error: best-effort check (treats locked DB as still present) so completed batches are saved without masking runErr.
        // On success: strict check so a locked DB never falsely marks sessions gone.
        let left = spec.inspect(ids, !runErr);
        // Some builds may scope deletion to cwd: if running from HOME left rows behind, retry from the project folder
        // ONLY when it exists and has no repo-local OpenCode config/plugins on its path (never execute untrusted repo plugins).
        if (spec.retryInProject && left.size) {
          const projCwd = safeProjectCwd(m.path);
          const retryIds = projCwd ? ids.filter((x) => left.has(x) && !left.get(x)?.channel) : [];
          if (projCwd && retryIds.length) {
            ({ err: runErr, out: lastOut } = await runBatches(retryIds, projCwd));
            left = spec.inspect(ids, !runErr);
          }
        }
        for (const o of mine) if (!left.has(o.id)) o.gone = Date.now();
        writeManifest(dir, m);
        if (runErr) throw runErr;
        const kept = mine.filter((o) => !o.gone).length;
        if (kept)
          throw new Error(
            `${name} kept ${kept} conversation${kept === 1 ? '' : 's'}${lastOut ? ` (${lastOut})` : ''}: ${kept === 1 ? 'it' : 'they'} may be open in ${name} or need to be deleted from inside ${name}. Nothing else was deleted.`,
          );
      } else {
        for (const o of mine) o.gone = Date.now();
        writeManifest(dir, m);
      }
    }
  }
  const r = record(m, dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  return r;
}

/**
 * Returns the real directory `dir` when it is safe to pass as `cwd` to a tool's delete CLI
 * (exists, not a link or macOS app bundle, not HOME, and carries no repo-local OpenCode config/plugins).
 */
function safeProjectCwd(dir: string): string | undefined {
  if (!dir || isLink(dir)) return undefined;
  const real = realOr(dir);
  const homeReal = realOr(HOME);
  if (!isDir(real) || pathEq(real, homeReal)) return undefined;
  let cur = real;
  for (;;) {
    if (pathEq(cur, homeReal)) break;
    if (/\.app$/i.test(path.basename(cur)) || exists(path.join(cur, '.opencode')) || exists(path.join(cur, 'opencode.json')) || exists(path.join(cur, 'opencode.jsonc')))
      return undefined;
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return real;
}

/** Run a tool's own delete command: fixed words + validated ids, no shell (Windows: one checked cmd.exe line). */
function runTool(argv: string[], cwd = HOME, extraEnv?: Record<string, string>): Promise<string> {
  // Keep PWD in sync with cwd on POSIX (some CLIs read $PWD over process.cwd()).
  const env = { ...process.env, ...(process.platform === 'win32' ? {} : { PWD: cwd }), ...extraEnv };
  const opts = { cwd, env, timeout: 120_000, windowsHide: true, encoding: 'utf8' as const, maxBuffer: 4 * 1024 * 1024 };
  return new Promise((resolve, reject) => {
    const snippet = (s: string) => clean(s).trim().split('\n').map((l) => l.trim()).filter(Boolean).slice(-2).join(' ').slice(0, 300);
    const done = (err: Error | null, stdout: string, stderr: string) => {
      // A successful CLI can explain skipped conversations on stdout while its runtime warns on stderr.
      if (!err) return resolve(snippet(stdout) || snippet(stderr));
      const msg = snippet(stderr) || snippet(stdout) || snippet(err.message);
      reject(new Error(`${argv.slice(0, 3).join(' ')} failed${msg ? `: ${msg}` : ''}. Nothing else was deleted.`));
    };
    if (process.platform === 'win32') {
      const line = windowsLine(argv);
      if (!line) return reject(new Error('refusing that command'));
      execFile('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...opts, windowsVerbatimArguments: true }, (e, o, x) => done(e, String(o), String(x)));
    } else execFile(argv[0]!, argv.slice(1), opts, (e, o, x) => done(e, String(o), String(x)));
  });
}

/**
 * Sessions in the recycle bin (`tool:id`): every session of a clean up that wasn't restored, including
 * conversations their tool hasn't deleted yet. The scan leaves them out and the index never takes them
 * back, whatever another window's older scan saw.
 */
/** `later`: sessions archived (Archive, out of the tool) after their bin entry was made, by key → when: listed again */
export function binnedSessions(later?: Map<string, number>): Set<string> {
  const out = new Set<string>();
  const root = summariesDir('cleaned');
  if (!root) return out;
  const ids = new Set(safeList(root).filter((x) => CLEAN_ID.test(x))); // all of them: a session stays hidden however full the bin gets
  for (const k of binCache.keys()) if (!ids.has(k)) binCache.delete(k);
  const pendingByTool = new Map<string, Set<string>>();
  const entries: { keys: string[]; back: Map<string, string>; pending: { tool: string; id: string }[]; at: number }[] = [];
  for (const id of ids) {
    const file = path.join(root, id, 'manifest.json');
    // every write swaps in a new file (replaceFile), so its inode changes even when the clock hasn't ticked
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    const stamp = st ? `${st.ino}:${st.size}:${st.mtimeMs}` : '';
    let c = binCache.get(id);
    if (!c || c.stamp !== stamp) {
      // read once per change: this runs on every scan
      const keys: string[] = [];
      const back = new Map<string, string>();
      const pending: { tool: string; id: string }[] = [];
      const m = readJson<Manifest>(file);
      if (m && !m.undone && Array.isArray(m.ops)) {
        for (const o of m.ops)
          if (o?.kind === 'pending' && !o.gone && typeof o.tool === 'string' && typeof o.id === 'string') {
            keys.push(`${o.tool}:${o.id}`);
            pending.push({ tool: o.tool, id: o.id });
          }
        for (const it of Array.isArray(m.items) ? m.items : []) {
          if (it?.group !== 'session' || typeof it.key !== 'string' || !it.key.startsWith('s:')) continue;
          keys.push(it.key.slice(2));
          // its transcript's own path (the first file it had): once something is there again, it is listed again
          const sid = it.key.split(':')[2] ?? '';
          const first = m.ops.find((o): o is Extract<Op, { kind: 'file' }> => o?.kind === 'file' && typeof o.from === 'string' && (o.session ? o.session === it.key : !!sid && path.basename(o.from).includes(sid)));
          if (first) back.set(it.key.slice(2), first.from);
        }
      }
      binCache.set(id, (c = { stamp, keys, back, pending, at: Number(m?.at) || 0 }));
    }
    entries.push(c);
    for (const p of c.pending) if (BY_TOOL[p.tool]) (pendingByTool.get(p.tool) ?? pendingByTool.set(p.tool, new Set()).get(p.tool)!).add(p.id);
  }
  const liveUpdated = new Map<string, number>();
  for (const [tool, sids] of pendingByTool) {
    for (const [sid, info] of BY_TOOL[tool]!.inspect([...sids], false)) if (info.updatedAt) liveUpdated.set(`${tool}:${sid}`, info.updatedAt);
  }
  for (const c of entries) {
    // put back from the archive (or copied back by hand) while still in the bin: it is in its tool again;
    // resumed in its tool after binning, or archived after it was deleted: the newer choice wins
    for (const k of c.keys) {
      if (c.back.has(k) && exists(c.back.get(k)!)) continue;
      if ((liveUpdated.get(k) ?? 0) > c.at) continue;
      if ((later?.get(k) ?? 0) > c.at) continue;
      out.add(k);
    }
  }
  return out;
}
const binCache = new Map<string, { stamp: string; keys: string[]; back: Map<string, string>; pending: { tool: string; id: string }[]; at: number }>();

/**
 * The conversations in one recycle-bin entry and where their files are now (the bin's copies; Antigravity
 * CLI's are still in place), to save them to the archive before Delete for good.
 */
export function binConversations(id: string): { path: string; sessions: { key: string; tool: string; id: string; label: string; saved: boolean; files: { from: string; at: string }[] }[] } {
  const { dir, m } = load(id);
  if (m.undone) throw new Error('That one was restored: its conversations are back in their tools.');
  const saved = new Set(Array.isArray(m.saved) ? m.saved : []);
  const out = [];
  for (const it of m.items.filter((x) => x.group === 'session' && typeof x.key === 'string' && x.key.startsWith('s:'))) {
    const [, tool = '', sid = ''] = it.key.split(':');
    if (!validSessionId(sid)) continue;
    const byTool = BY_TOOL[tool];
    const files = byTool
      ? byTool.files(sid).filter(exists).map((f) => ({ from: f, at: f })) // untouched until Delete for good
      : m.ops
          .filter((o): o is Extract<Op, { kind: 'file' }> => o.kind === 'file' && (o.session ? o.session === it.key : path.basename(o.from).includes(sid)))
          .filter((o) => inside(path.resolve(o.backup), dir) && exists(o.backup))
          .map((o) => ({ from: o.from, at: o.backup }));
    out.push({ key: it.key, tool, id: sid, label: it.label, saved: saved.has(it.key), files });
  }
  return { path: m.path, sessions: out };
}

/** Remember which conversations of a bin entry are saved in the archive. Call under the write lock. */
export function markSaved(id: string, keys: string[]): void {
  const { dir, m } = load(id);
  m.saved = [...new Set([...(Array.isArray(m.saved) ? m.saved : []), ...keys])];
  writeManifest(dir, m);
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
