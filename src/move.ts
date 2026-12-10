// Move a project to another folder: its Claude Code sessions (transcripts and their folders), its
// auto-memory, the ~/.claude.json project entry and, if asked, the folder itself.
// Everything a move replaces is kept in ~/.airecall/moved/<id>/ first; Undo puts it back. Nothing is deleted.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Project } from './types.ts';
import { HOME, encodeClaudePath, readJson, readText, renameSafe, replaceFile, tildify } from './util.ts';
import { setAlias, summariesDir, withWriteLock } from './store.ts';
import { validPath, validSessionId } from './resume.ts';
import { TOOLS } from './tools.ts';

const PROJECTS = () => path.join(HOME, '.claude', 'projects');
const CLAUDE_JSON = () => path.join(HOME, '.claude.json');
/** a transcript written this recently may belong to a session that is still open */
export const LIVE_MS = 2 * 60_000;
const MEMORY_FILE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,120}\.md$/;
const MOVE_ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/;

export interface MoveSession {
  id: string;
  title?: string;
  start?: number;
  end?: number;
  lastPrompt?: string;
  /** running, or its transcript changed in the last two minutes */
  live: boolean;
}

export interface MovePlan {
  from: string;
  to: string;
  /** the folder itself can move (the new place is free, on the same disk, nothing runs in it) */
  canMoveFolder: boolean;
  /** why it can't, or what moving it means */
  folderNote: string;
  /** the folder is already at the new place (moved by hand): sessions and memory just follow it */
  alreadyMoved: boolean;
  sessions: MoveSession[];
  memory: { name: string; pointer?: string; conflict?: boolean }[];
  /** ~/.claude.json has settings for the old folder (trust, allowed tools, MCP servers) */
  claudeConfig: boolean;
  /** what stays behind */
  notMoved: string[];
  /** these stop the move */
  problems: string[];
}

export interface MoveRequest {
  sessions: string[];
  memory: string[];
  folder: boolean;
}

type Op =
  | { kind: 'folder'; from: string; to: string }
  | { kind: 'session'; id: string; from: string; to: string; backup: string; size: number; mtime: number }
  | { kind: 'session-dir'; from: string; to: string }
  | { kind: 'memory'; from: string; to: string }
  | { kind: 'park'; from: string; to: string }
  | { kind: 'index'; file: string; backup?: string; size: number; mtime: number }
  | { kind: 'claude-json'; key: string; value: string }
  | { kind: 'alias'; from: string; to: string };

interface Manifest {
  version: 1;
  id: string;
  from: string;
  to: string;
  at: number;
  ops: Op[];
  undone?: number;
}

export interface MoveRecord {
  id: string;
  from: string;
  to: string;
  at: number;
  undone?: number;
  sessions: number;
  memory: number;
  folder: boolean;
  backup: string;
  /** from and to as ~/… */
  fromShown: string;
  toShown: string;
}

const isDir = (p: string) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory();
const exists = (p: string) => !!fs.lstatSync(p, { throwIfNoEntry: false });
const inside = (child: string, parent: string) => child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
const memDir = (p: string) => path.join(PROJECTS(), encodeClaudePath(p), 'memory');

/** "~/x", "x" (relative to nothing: refused), quotes from "Copy as path" removed */
export function resolveTarget(raw: unknown): string | undefined {
  let s = typeof raw === 'string' ? raw.trim().replace(/^(["'])(.*)\1$/s, '$2').trim() : '';
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) s = path.join(HOME, s.slice(1));
  if (!validPath(s)) return undefined;
  const r = path.resolve(s); // already without a trailing separator, except a root (/, C:\) which must keep it
  return r === path.parse(r).root ? r : r.replace(/[\\/]+$/, '');
}

/** What a move from `p.path` to `to` would do. Writes nothing. */
export function planMove(projects: Project[], p: Project, to: string): MovePlan {
  const from = p.path;
  const problems: string[] = [];
  const now = Date.now();
  const fromExists = isDir(from);
  const toExists = isDir(to);
  const alreadyMoved = !fromExists && toExists;

  if (to === from) problems.push('That is the folder it is in now.');
  if (to === path.parse(to).root || to === HOME) problems.push('Pick a project folder, not your home folder or a disk root.');
  if (inside(to, path.join(HOME, '.claude')) || inside(to, path.join(HOME, '.airecall'))) problems.push('That folder belongs to Claude Code or AI Recall.');
  if (exists(to) && !toExists) problems.push('Something that is not a folder is already at that path.');

  // the folder itself
  const others = projects.filter((q) => q.path !== from && inside(q.path, from));
  const running = p.sessions.filter((s) => s.running);
  let folderNote = '';
  if (!fromExists) folderNote = alreadyMoved ? 'The folder is already there: its sessions and memory will follow it.' : 'The old folder is gone; only sessions and memory can move.';
  else if (toExists) folderNote = 'A folder is already there, so only sessions and memory move to it; the files stay where they are.';
  else if (inside(to, from)) folderNote = 'The new place is inside this folder, so only sessions and memory can move.';
  else if (from === HOME || inside(HOME, from)) folderNote = 'This folder holds your home folder.';
  else if (others.length) folderNote = `${others.length} other project${others.length === 1 ? ' lives' : 's live'} inside it (${others.slice(0, 3).map((q) => q.name).join(', ')}), so only the sessions you pick move.`;
  else if (running.length) folderNote = `${running.length} session${running.length === 1 ? ' is' : 's are'} still running in it: close ${running.length === 1 ? 'it' : 'them'} first to move the files.`;
  else if (!isDir(path.dirname(to))) folderNote = `${tildify(path.dirname(to))} does not exist.`;
  else {
    const a = fs.statSync(from), b = fs.statSync(path.dirname(to));
    folderNote = a.dev !== b.dev ? 'The new place is on another disk: move the files yourself (Finder, Explorer), then move the sessions here.' : '';
  }
  const canMoveFolder = fromExists && !folderNote;
  if (canMoveFolder) folderNote = `Renames ${tildify(from)} to ${tildify(to)}. Open editors and terminals in it will need to reopen.`;
  if (!toExists && !canMoveFolder && !alreadyMoved && !problems.length) problems.push(`${tildify(to)} does not exist. Create it, or pick a folder that does.`);

  // Claude Code sessions with a transcript on disk
  const sessions: MoveSession[] = [];
  for (const s of p.sessions) {
    if (s.tool !== 'claude' || s.archived || !s.file || !validSessionId(s.id) || !inside(s.file, PROJECTS())) continue;
    const st = fs.statSync(s.file, { throwIfNoEntry: false });
    if (!st?.isFile()) continue;
    sessions.push({ id: s.id, title: s.title, start: s.start, end: s.end, lastPrompt: s.lastPrompt ?? s.firstPrompt, live: !!s.running || now - st.mtimeMs < LIVE_MS });
  }

  // auto-memory: ~/.claude/projects/<enc(path)>/memory/*.md and their lines in MEMORY.md
  const index = readText(path.join(memDir(from), 'MEMORY.md'));
  const memory: MovePlan['memory'] = [];
  for (const name of safeList(memDir(from))) {
    if (name === 'MEMORY.md' || !MEMORY_FILE.test(name)) continue;
    if (!fs.lstatSync(path.join(memDir(from), name)).isFile()) continue;
    const pointer = index?.split('\n').find((l) => l.includes(`](${name})`));
    memory.push({ name, pointer: pointer?.trim(), conflict: memDir(from) !== memDir(to) && exists(path.join(memDir(to), name)) });
  }
  if (memDir(from) === memDir(to) && (sessions.length || memory.length)) problems.push('Claude Code keeps both folders under the same name, so there is nothing to move.');

  const claudeConfig = !!readJson<any>(CLAUDE_JSON())?.projects?.[from];
  const notMoved: string[] = [];
  const byTool = new Map<string, number>();
  for (const s of p.sessions) if (s.tool !== 'claude') byTool.set(s.tool, (byTool.get(s.tool) ?? 0) + 1);
  const after = '; once the folder itself is at the new place, AI Recall lists them there';
  for (const [t, n] of byTool) notMoved.push(`${TOOLS[t]?.label ?? t}: ${n} session${n === 1 ? ' is' : 's are'} not moved (AI Recall can only move Claude Code sessions)${after}.`);
  const archived = p.sessions.filter((s) => s.tool === 'claude' && s.archived).length;
  if (archived) notMoved.push(`${archived} older Claude Code session${archived === 1 ? '' : 's'} whose transcript${archived === 1 ? ' is' : 's are'} already gone stay filed under the old folder${after}.`);
  if (p.sessions.some((s) => s.tool === 'claude') || p.promptCount) notMoved.push(`Claude Code's prompt history (~/.claude/history.jsonl) is not changed${after}.`);
  return { from, to, canMoveFolder, folderNote, alreadyMoved, sessions, memory, claudeConfig, notMoved, problems };
}

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** How alike two folder names are, 0 to 1: same letters, one the start of the other, or a typo apart. */
function nameScore(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  let cp = 0;
  while (cp < a.length && cp < b.length && a[cp] === b[cp]) cp++;
  const short = Math.min(a.length, b.length), long = Math.max(a.length, b.length);
  if (cp >= 4 && cp >= short * 0.8) return 0.6 + (0.35 * cp) / long;
  if (short >= 5 && Math.abs(a.length - b.length) <= 2) {
    // edit distance up to 2
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
    if (prev[b.length]! <= 2) return 0.7;
  }
  return 0;
}

/** Where a project whose folder is gone probably went: a similar name next to where it was, or a known project with its name. */
export function suggestNewHome(projects: Project[], p: Project): string[] {
  if (isDir(p.path)) return [];
  const want = squash(path.basename(p.path));
  if (want.length < 3) return [];
  const found = new Map<string, number>();
  let dir = path.dirname(p.path);
  while (dir !== path.dirname(dir) && !isDir(dir)) dir = path.dirname(dir);
  if (dir !== path.dirname(dir) && dir !== path.dirname(HOME)) {
    for (const name of safeList(dir).slice(0, 5000)) {
      if (name.startsWith('.')) continue;
      const score = nameScore(want, squash(name));
      if (score && isDir(path.join(dir, name))) found.set(path.join(dir, name), score);
    }
  }
  for (const q of projects) {
    if (q === p || !q.exists || found.has(q.path)) continue;
    const score = nameScore(want, squash(path.basename(q.path)));
    if (score >= 0.9) found.set(q.path, score - 0.05);
  }
  return [...found].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([x]) => x);
}

function safeList(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function movedDir(): string {
  const d = summariesDir('moved');
  if (!d) throw new Error('cannot create ~/.airecall/moved (is ~/.airecall yours, and not a link?)');
  return d;
}

/** rename; across disks, copy then remove the original (the backup or the new copy keeps the data) */
function moveFile(a: string, b: string): void {
  try {
    renameSafe(a, b);
  } catch (e: any) {
    if (e?.code !== 'EXDEV') throw e;
    fs.cpSync(a, b, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
    fs.rmSync(a, { recursive: true, maxRetries: 5, retryDelay: 50 });
  }
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The transcript with its cwd pointing at the new folder: the exact old path always, paths inside it only when the files moved. */
export function rewriteCwd(text: string, from: string, to: string, subpaths: boolean): string {
  let out = text.replace(new RegExp(`("cwd":\\s*)${esc(JSON.stringify(from))}`, 'g'), (_m, k) => k + JSON.stringify(to));
  if (subpaths) {
    const a = JSON.stringify(from + path.sep).slice(0, -1);
    const b = JSON.stringify(to + path.sep).slice(0, -1);
    out = out.replace(new RegExp(`("cwd":\\s*)${esc(a)}`, 'g'), (_m, k) => k + b);
  }
  return out;
}

function writeManifest(dir: string, m: Manifest): void {
  replaceFile(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2), 0o600, 'refuse');
}

export function runMove(projects: Project[], p: Project, to: string, req: MoveRequest): MoveRecord {
  return withWriteLock(`moving ${tildify(p.path)}`, () => runMoveUnlocked(projects, p, to, req));
}

/** Do the move. Re-checks everything first; on any failure, undoes what it did. */
function runMoveUnlocked(projects: Project[], p: Project, to: string, req: MoveRequest): MoveRecord {
  const plan = planMove(projects, p, to);
  if (plan.problems.length) throw new Error(plan.problems[0]);
  const pick = new Set(req.sessions);
  const sessions = plan.sessions.filter((s) => pick.has(s.id));
  if (sessions.length !== pick.size) throw new Error('Some of those sessions are no longer in this project. Preview again.');
  const live = sessions.find((s) => s.live);
  if (live) throw new Error(`"${live.title ?? live.id}" is still open or was just used: close that session first.`);
  const memPick = new Set(req.memory);
  const memory = plan.memory.filter((m) => memPick.has(m.name));
  if (memory.length !== memPick.size) throw new Error('Some of those memory files are gone. Preview again.');
  const clash = memory.find((m) => m.conflict);
  if (clash) throw new Error(`The new folder already has a memory file named ${clash.name}.`);
  if (req.folder && !plan.canMoveFolder) throw new Error(plan.folderNote || 'The folder cannot move.');
  if (!req.folder && !isDir(to)) throw new Error(`${tildify(to)} does not exist: also move the folder there, or create it first.`);
  if (!req.folder && !plan.alreadyMoved && !sessions.length && !memory.length) throw new Error('Nothing selected to move.');
  const whole = req.folder || plan.alreadyMoved; // the project itself moved: paths inside it follow, and its settings
  const newDir = path.join(PROJECTS(), encodeClaudePath(to));
  for (const s of sessions) if (exists(path.join(newDir, s.id + '.jsonl'))) throw new Error(`The new folder already has a session ${s.id}.`);

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const id = `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = path.join(movedDir(), id);
  fs.mkdirSync(dir, { mode: 0o700 });
  const m: Manifest = { version: 1, id, from: plan.from, to, at: Date.now(), ops: [] };
  const done = (op: Op) => {
    m.ops.push(op);
    writeManifest(dir, m);
  };
  writeManifest(dir, m);
  try {
    if (req.folder) {
      moveFile(plan.from, to);
      done({ kind: 'folder', from: plan.from, to });
    }
    if (sessions.length) {
      fs.mkdirSync(newDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.join(dir, 'sessions'), { mode: 0o700 });
    }
    for (const s of sessions) {
      const file = p.sessions.find((x) => x.id === s.id && x.tool === 'claude')!.file!;
      const target = path.join(newDir, s.id + '.jsonl');
      const backup = path.join(dir, 'sessions', s.id + '.jsonl');
      // a fresh name each run: a temp file left by a crash never blocks the next try
      const tmp = path.join(newDir, `.${s.id}.jsonl.airecall-${crypto.randomBytes(6).toString('hex')}`);
      try {
        fs.writeFileSync(tmp, rewriteCwd(fs.readFileSync(file, 'utf8'), plan.from, to, whole), { mode: 0o600, flag: 'wx' });
        moveFile(file, backup); // the original, unchanged
        try {
          renameSafe(tmp, target);
        } catch (e) {
          moveFile(backup, file);
          throw e;
        }
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      const st = fs.statSync(target);
      done({ kind: 'session', id: s.id, from: file, to: target, backup, size: st.size, mtime: st.mtimeMs });
      const sub = file.replace(/\.jsonl$/, '');
      if (isDir(sub) && !exists(path.join(newDir, s.id))) {
        moveFile(sub, path.join(newDir, s.id));
        done({ kind: 'session-dir', from: sub, to: path.join(newDir, s.id) });
      }
    }
    if (memory.length) {
      const oldM = memDir(plan.from), newM = memDir(to);
      fs.mkdirSync(newM, { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.join(dir, 'memory'), { mode: 0o700 });
      // both indexes as they were, then the files, then their one-line pointers
      const indexes = [path.join(oldM, 'MEMORY.md'), path.join(newM, 'MEMORY.md')];
      const backups: (string | undefined)[] = indexes.map((f, i) => {
        if (!exists(f)) return undefined;
        const b = path.join(dir, 'memory', `${i ? 'new' : 'old'}-MEMORY.md`);
        fs.copyFileSync(f, b);
        return b;
      });
      for (const x of memory) {
        fs.copyFileSync(path.join(oldM, x.name), path.join(dir, 'memory', x.name));
        moveFile(path.join(oldM, x.name), path.join(newM, x.name));
        done({ kind: 'memory', from: path.join(oldM, x.name), to: path.join(newM, x.name) });
      }
      const lines = memory.map((x) => x.pointer).filter((x): x is string => !!x);
      if (lines.length && backups[0]) {
        const keep = fs.readFileSync(indexes[0]!, 'utf8').split('\n').filter((l) => !memory.some((x) => l.includes(`](${x.name})`)));
        replaceFile(indexes[0]!, keep.join('\n'), undefined, 'refuse');
        const st = fs.statSync(indexes[0]!);
        done({ kind: 'index', file: indexes[0]!, backup: backups[0], size: st.size, mtime: st.mtimeMs });
        // nothing left in the old memory folder: its empty index goes to the backup too
        if (!keep.join('').trim() && !safeList(oldM).some((f) => f !== 'MEMORY.md' && f.endsWith('.md'))) {
          const parked = path.join(dir, 'memory', 'old-MEMORY.emptied.md');
          moveFile(indexes[0]!, parked);
          done({ kind: 'park', from: indexes[0]!, to: parked });
        }
      }
      if (lines.length) {
        const cur = backups[1] ? fs.readFileSync(indexes[1]!, 'utf8') : '';
        replaceFile(indexes[1]!, (cur && !cur.endsWith('\n') ? cur + '\n' : cur) + lines.join('\n') + '\n', undefined, 'refuse');
        const st = fs.statSync(indexes[1]!);
        done({ kind: 'index', file: indexes[1]!, backup: backups[1], size: st.size, mtime: st.mtimeMs });
      }
    }
    if (whole) {
      // trust, allowed tools, MCP servers: copied to the new path (the old entry stays)
      const raw = readText(CLAUDE_JSON(), 64 * 1024 * 1024) ?? '';
      let cfg: any;
      try {
        cfg = raw ? JSON.parse(raw) : undefined;
      } catch {
        cfg = undefined; // unreadable: leave it alone
      }
      if (cfg?.projects?.[plan.from] && !cfg.projects[to]) {
        fs.copyFileSync(CLAUDE_JSON(), path.join(dir, 'claude.json'));
        cfg.projects[to] = structuredClone(cfg.projects[plan.from]);
        const indent = /^\{\n( +|\t)/.exec(raw)?.[1] ?? 2;
        replaceFile(CLAUDE_JSON(), JSON.stringify(cfg, null, indent) + (raw.endsWith('\n') ? '\n' : ''));
        done({ kind: 'claude-json', key: to, value: JSON.stringify(cfg.projects[to]) });
      }
      // what still names the old folder (prompt history, other tools, old sessions) is listed under the new one
      if (!isDir(plan.from) && setAlias(plan.from, to)) done({ kind: 'alias', from: plan.from, to });
    }
  } catch (e) {
    undoOps(dir, m);
    m.undone = Date.now();
    writeManifest(dir, m);
    throw new Error(`Move stopped and was rolled back: ${(e as Error).message}`);
  }
  return record(m, dir);
}

function record(m: Manifest, dir: string): MoveRecord {
  return {
    id: m.id,
    from: m.from,
    to: m.to,
    at: m.at,
    undone: m.undone,
    sessions: m.ops.filter((o) => o.kind === 'session').length,
    memory: m.ops.filter((o) => o.kind === 'memory').length,
    folder: m.ops.some((o) => o.kind === 'folder'),
    backup: tildify(dir),
    fromShown: tildify(m.from),
    toShown: tildify(m.to),
  };
}

/** Reverse each step, newest first. A step whose result changed since (a resumed session, new memory) is left alone. */
function undoOps(dir: string, m: Manifest): string[] {
  const skipped: string[] = [];
  const trash = path.join(dir, 'undone');
  const park = (f: string) => {
    fs.mkdirSync(trash, { recursive: true, mode: 0o700 });
    moveFile(f, path.join(trash, `${Date.now()}-${path.basename(f)}`));
  };
  const same = (f: string, size: number, mtime: number) => {
    const st = fs.statSync(f, { throwIfNoEntry: false });
    return !!st && st.size === size && Math.abs(st.mtimeMs - mtime) < 2;
  };
  for (const op of [...m.ops].reverse()) {
    try {
      switch (op.kind) {
        case 'folder':
          if (exists(op.from) || !isDir(op.to)) skipped.push(`folder: ${tildify(op.from)} exists again or ${tildify(op.to)} is gone`);
          else moveFile(op.to, op.from);
          break;
        case 'session':
          if (exists(op.from)) skipped.push(`session ${op.id}: the old file is back already`);
          else if (exists(op.to) && !same(op.to, op.size, op.mtime)) skipped.push(`session ${op.id}: it changed after the move (resumed?), so it stays in the new folder`);
          else {
            if (exists(op.to)) park(op.to);
            fs.mkdirSync(path.dirname(op.from), { recursive: true, mode: 0o700 });
            fs.cpSync(op.backup, op.from, { preserveTimestamps: true, errorOnExist: true, force: false }); // as it was, times included
          }
          break;
        case 'session-dir':
        case 'memory':
        case 'park':
          if (exists(op.from) || !exists(op.to)) skipped.push(`${tildify(op.to)}: already gone or back`);
          else moveFile(op.to, op.from);
          break;
        case 'index':
          if (exists(op.file) && !same(op.file, op.size, op.mtime)) skipped.push(`${tildify(op.file)}: changed after the move`);
          else {
            if (exists(op.file)) park(op.file);
            if (op.backup) fs.copyFileSync(op.backup, op.file);
          }
          break;
        case 'alias':
          if (!setAlias(op.from, undefined, op.to)) skipped.push(`${tildify(op.from)}: now points somewhere else`);
          break;
        case 'claude-json': {
          const raw = fs.readFileSync(CLAUDE_JSON(), 'utf8');
          const cfg = JSON.parse(raw);
          if (JSON.stringify(cfg?.projects?.[op.key]) !== op.value) {
            skipped.push(`~/.claude.json: the entry for ${tildify(op.key)} changed after the move`);
            break;
          }
          delete cfg.projects[op.key];
          const indent = /^\{\n( +|\t)/.exec(raw)?.[1] ?? 2;
          replaceFile(CLAUDE_JSON(), JSON.stringify(cfg, null, indent) + (raw.endsWith('\n') ? '\n' : ''));
          break;
        }
      }
    } catch (e) {
      skipped.push(`${op.kind}: ${(e as Error).message}`);
    }
  }
  return skipped;
}

export function undoMove(id: string): { record: MoveRecord; skipped: string[] } {
  return withWriteLock('undoing a move', () => undoMoveUnlocked(id));
}

/** Put a move back from its backup. */
function undoMoveUnlocked(id: string): { record: MoveRecord; skipped: string[] } {
  if (!MOVE_ID.test(id)) throw new Error('unknown move');
  const dir = path.join(movedDir(), id);
  const m = readJson<Manifest>(path.join(dir, 'manifest.json'));
  if (!m || m.id !== id || !Array.isArray(m.ops)) throw new Error('unknown move');
  if (m.undone) throw new Error('That move was already undone.');
  const skipped = undoOps(dir, m);
  m.undone = Date.now();
  writeManifest(dir, m);
  return { record: record(m, dir), skipped };
}

/** Recent moves, newest first. */
export function listMoves(limit = 20): MoveRecord[] {
  const root = summariesDir('moved');
  if (!root) return [];
  const out: MoveRecord[] = [];
  for (const id of safeList(root).filter((x) => MOVE_ID.test(x)).reverse()) {
    const m = readJson<Manifest>(path.join(root, id, 'manifest.json'));
    if (m?.id === id && Array.isArray(m.ops) && m.ops.length) out.push(record(m, path.join(root, id)));
    if (out.length >= limit) break;
  }
  return out;
}
