import { isTool } from './tools.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validSessionId } from './resume.ts';
import type { Session, SessionSkills, SkillUse } from './types.ts';
import { HOME, num, oneLine, pidAlive, redact, renameSafe, safeKey, skillName, text } from './util.ts';

/**
 * airecall's own persistent index (~/.airecall/sessions.json).
 * Keeps a numbers-and-titles summary of sessions so history survives agent-side cleanup
 * (Claude Code deletes transcripts after `cleanupPeriodDays`, default 30).
 *
 * Privacy rules:
 *  - never stores prompt text (no firstPrompt); titles are re-redacted on every load
 *  - entries older than AIRECALL_INDEX_DAYS (default 365) or beyond 10k sessions are dropped
 *  - `airecall forget <project|session>` / `airecall purge` delete data
 *  - AIRECALL_NO_INDEX=1 disables it entirely
 * Its other files: aliases.json (moved folders), the backups of Move to… and Clean up (the recycle bin),
 * and write.lock while one AI Recall (window, picker or command) changes anything.
 */
const DIR = process.env.AIRECALL_DATA ?? path.join(HOME, '.airecall');
const FILE = path.join(DIR, 'sessions.json');
const MAX_SESSIONS = 10_000;
const RETENTION_DAYS = Number(process.env.AIRECALL_INDEX_DAYS) > 0 ? Number(process.env.AIRECALL_INDEX_DAYS) : 365;

interface Entry {
  path: string;
  session: Session;
  seenAt: number;
}
interface Stored {
  version: 1;
  sessions: Record<string, Entry>;
}

const key = (s: Session) => `${s.tool}:${s.id}`;

export function storeEnabled(): boolean {
  return !process.env.AIRECALL_NO_INDEX;
}

const LEGACY_DIR = path.join(HOME, '.aimon'); // pre-rename data folder

/** One-time move of ~/.aimon to ~/.airecall (only real, owned directories; never through symlinks). */
function migrateLegacy(): void {
  if (process.env.AIRECALL_DATA) return;
  try {
    fs.lstatSync(DIR);
    return; // new dir already exists
  } catch {
    /* fall through */
  }
  try {
    const st = fs.lstatSync(LEGACY_DIR);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return;
    fs.renameSync(LEGACY_DIR, DIR);
  } catch {
    /* nothing to migrate */
  }
}

/** Refuse anything but a real, private directory owned by us. */
function safeDir(create: boolean): boolean {
  migrateLegacy();
  let st: fs.Stats;
  try {
    st = fs.lstatSync(DIR);
  } catch {
    if (!create) return false;
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    st = fs.lstatSync(DIR);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) fs.chmodSync(DIR, 0o700);
  return true;
}

function sanitize(e: any): Entry | undefined {
  const s = e?.session;
  if (!s || typeof e.path !== 'string' || !validSessionId(s.id)) return undefined;
  if (!isTool(s.tool)) return undefined;
  const { firstPrompt, title, commits, maxRepeat, skills } = s;
  // several tools have no title, so their adapters show the first prompt's opening words: those are prompt
  // text, and the index keeps none (README). A title the tool itself wrote is kept.
  const head = typeof title === 'string' ? title.replace(/…$/, '').trim() : '';
  const fromPrompt = s.titleFromPrompt === true || (!!head && typeof firstPrompt === 'string' && oneLine(redact(firstPrompt), 4000).startsWith(head));
  // keep numbers; commits without their subjects, loops without the command
  const keptCommits = Array.isArray(commits) ? commits.filter((c: any) => /^[0-9a-f]{7,40}$/.test(c?.hash)).slice(0, 100).map((c: any) => ({ hash: c.hash, ts: Number(c.ts) || undefined })) : undefined;
  const loop = maxRepeat && typeof maxRepeat.tool === 'string' ? { tool: text(maxRepeat.tool) ?? '', count: Number(maxRepeat.count) || 0, ts: Number(maxRepeat.ts) || undefined } : undefined;
  // only these fields, each checked: a field added to Session later is not stored until it is listed here
  const session: Session = {
    tool: s.tool, id: s.id,
    title: fromPrompt ? undefined : text(title),
    branch: text(s.branch),
    start: when(s.start), end: when(s.end),
    userMessages: count(s.userMessages), assistantMessages: count(s.assistantMessages), toolCalls: count(s.toolCalls),
    models: Array.isArray(s.models) ? s.models.slice(0, 20).map(safeKey).filter((m: string | undefined): m is string => !!m) : undefined,
    tokens: usage(s.tokens),
    costUSD: count(s.costUSD), linesAdded: count(s.linesAdded), linesRemoved: count(s.linesRemoved), premiumRequests: count(s.premiumRequests),
    topTools: numbers(s.topTools, 200),
    usageDaily: daily(s.usageDaily, (v) => perKey(v, 50, usage)),
    activeDaily: daily(s.activeDaily, count),
    toolStats: perKey(s.toolStats, 200, (t) => (t && typeof t === 'object' ? { calls: num(t.calls), errors: num(t.errors), denied: num(t.denied), ms: num(t.ms), timed: num(t.timed) } : undefined)),
    cliVersion: typeof s.cliVersion === 'string' && /^[\w.+-]{1,40}$/.test(s.cliVersion) ? s.cliVersion : undefined,
    commits: keptCommits?.length ? keptCommits : undefined,
    maxRepeat: loop,
    skills: keepSkills(skills),
  };
  return { path: e.path, seenAt: Number(e.seenAt) || 0, session };
}

const count = (v: unknown) => num(v) || undefined;
const when = (v: unknown) => (num(v) > 0 && num(v) < 1e13 ? num(v) : undefined);
function usage(v: any): Session['tokens'] {
  if (!v || typeof v !== 'object') return undefined;
  return { input: num(v.input), output: num(v.output), cacheRead: num(v.cacheRead), cacheWrite: num(v.cacheWrite), cacheWrite1h: num(v.cacheWrite1h) || undefined };
}
/** a map with safe keys, each value checked by `f` (dropped when undefined) */
function perKey<T>(v: any, max: number, f: (x: any) => T | undefined): Record<string, T> | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const out: Record<string, T> = Object.create(null);
  for (const [k, x] of Object.entries<any>(v).slice(0, max)) {
    const key = safeKey(k);
    const val = key ? f(x) : undefined;
    if (key && val !== undefined) out[key] = val;
  }
  return out;
}
const numbers = (v: any, max: number) => perKey(v, max, (x) => num(x));
/** per local day (YYYY-MM-DD), the last two years at most */
function daily<T>(v: any, f: (x: any) => T | undefined): Record<string, T> | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const out: Record<string, T> = Object.create(null);
  for (const [k, x] of Object.entries<any>(v).slice(-800)) {
    const val = /^\d{4}-\d{2}-\d{2}$/.test(k) ? f(x) : undefined;
    if (val !== undefined) out[k] = val;
  }
  return out;
}

/** Skill counts only: the list of offered names is rebuilt from live transcripts, never stored. */
function keepSkills(v: any): SessionSkills | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const used: Record<string, SkillUse> = Object.create(null);
  for (const [k, u] of Object.entries<any>(v.used && typeof v.used === 'object' ? v.used : {}).slice(0, 200)) {
    const n = skillName(k);
    if (n && u && typeof u === 'object') used[n] = { agent: num(u.agent), you: num(u.you), last: num(u.last) || undefined };
  }
  const offered = num(v.offered) || undefined;
  return Object.keys(used).length || offered ? { used, offered, listTokens: num(v.listTokens) || undefined } : undefined;
}

export function loadStore(): Stored {
  const empty: Stored = { version: 1, sessions: Object.create(null) };
  try {
    if (!safeDir(false)) return empty;
    const st = fs.lstatSync(FILE);
    if (!st.isFile()) return empty; // symlink or something else: ignore
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (d?.version !== 1 || !d.sessions || typeof d.sessions !== 'object') return empty;
    for (const [k, v] of Object.entries(d.sessions)) {
      const e = sanitize(v);
      if (e && !['__proto__', 'constructor', 'prototype'].includes(k)) empty.sessions[k] = e;
    }
  } catch {
    /* first run or unreadable */
  }
  return empty;
}

function writeStore(store: Stored): void {
  writePrivate(FILE, JSON.stringify(store));
}

/** Write a file in ~/.airecall: private, never through a planted link, all at once. */
function writePrivate(file: string, data: string): void {
  if (!safeDir(true)) return;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) fs.unlinkSync(file); // never write through a planted link
  } catch {
    /* doesn't exist yet */
  }
  const tmp = path.join(DIR, `.${path.basename(file, '.json')}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    try {
      fs.writeFileSync(fd, data);
      if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    renameSafe(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true }); // no temp file left behind on a full disk etc.
    throw e;
  }
}

function prune(store: Stored): void {
  const cutoff = Date.now() - RETENTION_DAYS * 864e5;
  const entries = Object.entries(store.sessions);
  for (const [k, e] of entries) {
    const last = e.session.end ?? e.session.start ?? e.seenAt;
    if (last && last < cutoff) delete store.sessions[k];
  }
  const left = Object.entries(store.sessions);
  if (left.length > MAX_SESSIONS) {
    left.sort((a, b) => (a[1].session.end ?? a[1].seenAt) - (b[1].session.end ?? b[1].seenAt));
    for (const [k] of left.slice(0, left.length - MAX_SESSIONS)) delete store.sessions[k];
  }
}

/**
 * Merge live sessions into the store; return stored sessions that are no longer live (archived).
 */
/**
 * Merge this scan's sessions into the index and return the stored ones no longer on disk (archived).
 * `binned`: `tool:id` of sessions in the recycle bin, read under the write lock: another window may have
 * deleted one after this scan read the disk, and it must not come back through this scan's older view.
 * While another AI Recall holds the lock, the index is only read (this scan's additions wait for the next).
 */
export function syncStore(live: { path: string; session: Session }[], binned: () => Set<string> = () => new Set()): { path: string; session: Session }[] {
  if (!storeEnabled()) return [];
  const sync = (write: boolean) => {
    const store = loadStore();
    const gone = binned();
    const liveKeys = new Set<string>();
    const now = Date.now();
    for (const { path: p, session } of live) {
      if (!validSessionId(session.id)) continue;
      if (session.running && !session.file) continue; // live-only stub, nothing worth keeping
      const k = key(session);
      liveKeys.add(k);
      if (gone.has(k)) continue;
      const e = sanitize({ path: p, session, seenAt: now });
      if (e) store.sessions[k] = e;
    }
    prune(store);
    const archived = Object.entries(store.sessions)
      .filter(([k]) => !liveKeys.has(k) && !gone.has(k))
      .map(([, v]) => ({ path: v.path, session: { ...v.session, archived: true } }));
    if (write)
      try {
        writeStore(store);
      } catch {
        /* read-only home etc. — still return what we have */
      }
    return archived;
  };
  try {
    return withWriteLock('updating its index', () => sync(true));
  } catch {
    return sync(false); // busy (another AI Recall is writing) or ~/.airecall unusable: read only
  }
}

// ---------- one writer at a time ----------
// Several AI Recall processes can run at once (a dashboard, pickers, commands). Everything that changes
// files (Clean up, Restore, Delete for good, Move, skills, aliases, the index) runs under this lock, so
// two windows never interleave changes to the same project. The lock is a file made with O_EXCL; one left
// by a process that is gone (or older than an hour) is taken over. Re-entrant within a process.
const LOCK = path.join(DIR, 'write.lock');
const LOCK_STALE_MS = 60 * 60_000; // only for a pid reused by another program since
let lockDepth = 0;

export class BusyError extends Error {}

function lockHolder(file = LOCK): { pid?: number; at?: number; what?: string; mtime: number } | undefined {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return { mtime: st.mtimeMs }; // a link or folder there: not read, removed once old (stale)
    let d: any = {};
    try {
      d = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      /* being written right now */
    }
    return { pid: Number.isInteger(d?.pid) ? d.pid : undefined, at: Number(d?.at) || undefined, what: typeof d?.what === 'string' ? d.what.slice(0, 80) : undefined, mtime: st.mtimeMs };
  } catch {
    return undefined;
  }
}

let asyncHeld: string | undefined; // held by an async job (claude plugin …, Delete for good) across awaits
let myAt = 0; // our lock's `at`, so release only removes our own

const busy = (h?: { pid?: number; what?: string }) =>
  new BusyError(`Another AI Recall${h?.pid ? ` (process ${h.pid})` : ''} is ${h?.what ?? 'changing things'} right now. Nothing was changed: try again when it is done.`);

/**
 * Remove a lock judged stale, without ever removing one taken meanwhile by someone else.
 * Takeovers are serialized by a second O_EXCL file (write.lock.break): only its holder removes a stale
 * lock, and only after reading it again. A stale lock's owner is gone, so nobody else can remove it
 * between that read and the removal, and nobody can create a new one while it is still there.
 */
function takeOver(h: { pid?: number; at?: number; mtime: number }): void {
  const brk = `${LOCK}.break`;
  let fd: number;
  try {
    fd = fs.openSync(brk, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  } catch (e: any) {
    if (e?.code !== 'EEXIST') throw e;
    // another process is taking over right now (microseconds); one left by a crash goes after 10 s
    const st = fs.lstatSync(brk, { throwIfNoEntry: false });
    if (st && Date.now() - st.mtimeMs > 10_000) fs.rmSync(brk, { force: true, maxRetries: 5, retryDelay: 20 });
    return;
  }
  try {
    fs.closeSync(fd);
    const again = lockHolder();
    if (again && again.pid === h.pid && again.at === h.at && again.mtime === h.mtime) fs.rmSync(LOCK, { force: true, maxRetries: 5, retryDelay: 20 });
  } finally {
    fs.rmSync(brk, { force: true, maxRetries: 5, retryDelay: 20 });
  }
}

function acquire(what: string): void {
  if (!safeDir(true)) throw new Error('cannot use ~/.airecall (is it yours, and not a link?)');
  for (let attempt = 0; attempt < 20; attempt++) {
    if (attempt) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * attempt); // brief backoff
    let fd: number;
    try {
      fd = fs.openSync(LOCK, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      const h = lockHolder();
      if (!h) continue; // released meanwhile
      const age = Date.now() - (h.at ?? h.mtime);
      // no pid yet: its writer is between create and write, unless the file is old (it crashed there).
      // Our own pid while this process holds nothing: a dead process whose pid we were given.
      const stale = h.pid === undefined ? Date.now() - h.mtime > 5_000 : (h.pid === process.pid && !asyncHeld) || !pidAlive(h.pid) || age > LOCK_STALE_MS;
      if (!stale) throw busy(h);
      takeOver(h);
      continue;
    }
    let ok = false;
    try {
      myAt = Date.now() + attempt; // unique per take, even within one millisecond
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: myAt, what }));
      ok = true;
    } finally {
      fs.closeSync(fd);
      if (!ok) fs.rmSync(LOCK, { force: true }); // never leave an empty lock behind
    }
    return;
  }
  throw busy(lockHolder());
}

function release(): void {
  const h = lockHolder();
  if (h?.pid === process.pid && h.at === myAt) fs.rmSync(LOCK, { force: true, maxRetries: 5, retryDelay: 20 });
}

/**
 * Run `fn` holding the write lock. Throws BusyError when another live AI Recall holds it
 * ("Another AI Recall is cleaning up a project right now…"); nothing has been changed then.
 */
export function withWriteLock<T>(what: string, fn: () => T): T {
  if (lockDepth > 0) {
    // re-entrant: a synchronous call stack can't interleave with anything else in this process
    lockDepth++;
    try {
      return fn();
    } finally {
      lockDepth--;
    }
  }
  if (asyncHeld) throw busy({ pid: process.pid, what: asyncHeld });
  acquire(what);
  lockDepth = 1;
  try {
    return fn();
  } finally {
    lockDepth = 0;
    release();
  }
}

/** The same for work that awaits (a `claude plugin …` or `agy …` run): nothing else in this process writes meanwhile. */
export async function withWriteLockAsync<T>(what: string, fn: () => Promise<T>): Promise<T> {
  if (asyncHeld || lockDepth > 0) throw busy({ pid: process.pid, what: asyncHeld ?? 'changing things' });
  acquire(what);
  asyncHeld = what;
  try {
    return await fn();
  } finally {
    asyncHeld = undefined;
    release();
  }
}

/** Delete stored sessions whose id or project path matches. Returns how many were removed. */
export function forget(match: (e: { key: string; path: string; id: string }) => boolean): number {
  return withWriteLock('forgetting sessions', () => {
  const store = loadStore();
  let n = 0;
  for (const [k, e] of Object.entries(store.sessions)) {
    if (match({ key: k, path: e.path, id: e.session.id })) {
      delete store.sessions[k];
      n++;
    }
  }
  if (n) writeStore(store);
  return n;
  });
}

/** Take stored sessions out of the index (for Clean up), returning them as they were so Undo can put them back. */
export function takeEntries(keys: string[]): Record<string, unknown> {
  return withWriteLock('changing the index', () => {
  const store = loadStore();
  const out: Record<string, unknown> = Object.create(null);
  for (const k of keys) {
    const e = store.sessions[k];
    if (!e) continue;
    out[k] = e;
    delete store.sessions[k];
  }
  if (Object.keys(out).length) writeStore(store);
  return out;
  });
}

/** Put stored sessions back (Undo of Clean up); one already there again is left as it is. */
export function putEntries(entries: Record<string, unknown>): number {
  return withWriteLock('changing the index', () => {
  const store = loadStore();
  let n = 0;
  for (const [k, v] of Object.entries(entries)) {
    if (store.sessions[k] || ['__proto__', 'constructor', 'prototype'].includes(k)) continue;
    const e = sanitize(v);
    if (e) {
      store.sessions[k] = e;
      n++;
    }
  }
  if (n) writeStore(store);
  return n;
  });
}

// Folder aliases (~/.airecall/aliases.json): after a project folder moved, what the tools still file
// under the old path (prompt history, old sessions) is shown under the new one. Only while the old folder is gone.
const ALIASES = path.join(DIR, 'aliases.json');

export function loadAliases(): Map<string, string> {
  const out = new Map<string, string>();
  try {
    if (!safeDir(false) || !fs.lstatSync(ALIASES).isFile()) return out;
    const d = JSON.parse(fs.readFileSync(ALIASES, 'utf8'));
    for (const [from, to] of Object.entries<unknown>(d?.aliases ?? {}).slice(0, 1000))
      if (typeof to === 'string' && path.isAbsolute(from) && path.isAbsolute(to) && from !== to) out.set(from, to);
  } catch {
    /* none yet */
  }
  return out;
}

/** Point `from` at `to`, or (to undefined) forget `from`, but only if it still points at `expect`. */
export function setAlias(from: string, to: string | undefined, expect?: string): boolean {
  return withWriteLock('changing folder aliases', () => {
    const all = loadAliases();
    if (expect !== undefined && all.get(from) !== expect) return false;
    if (to === undefined) all.delete(from);
    else all.set(from, to);
    writePrivate(ALIASES, JSON.stringify({ version: 1, aliases: Object.fromEntries(all) }, null, 1));
    return true;
  });
}

// Settings (~/.airecall/settings.json): choices made in the page, e.g. which terminal opens.
const SETTINGS = path.join(DIR, 'settings.json');
export interface Settings {
  terminal?: string;
  /** where archived conversations go (default ~/.airecall/archive) */
  archiveDir?: string;
  /** previous custom archive folders, kept so old archives stay listed after changing folder */
  archiveDirs?: string[];
}

const validDir = (v: unknown): v is string => typeof v === 'string' && path.isAbsolute(v) && !/[\u0000-\u001f]/.test(v);

export function loadSettings(): Settings {
  try {
    if (!safeDir(false) || !fs.lstatSync(SETTINGS).isFile()) return {};
    const d = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
    const dirs = Array.isArray(d?.archiveDirs) ? [...new Set<string>(d.archiveDirs.filter(validDir))].slice(0, 50) : undefined;
    return {
      terminal: typeof d?.terminal === 'string' && /^[a-z]{1,20}$/.test(d.terminal) ? d.terminal : undefined,
      archiveDir: validDir(d?.archiveDir) ? d.archiveDir : undefined,
      archiveDirs: dirs?.length ? dirs : undefined,
    };
  } catch {
    return {};
  }
}

export function saveSettings(change: Settings): Settings {
  const next = { ...loadSettings(), ...change };
  writePrivate(SETTINGS, JSON.stringify(next, null, 1));
  return next;
}

/** Remove the whole index file. */
export function purge(): boolean {
  return withWriteLock('deleting its index', () => {
    try {
      const st = fs.lstatSync(FILE);
      fs.unlinkSync(FILE);
      return st.isFile() || st.isSymbolicLink();
    } catch {
      return false;
    }
  });
}

export const STORE_FILE = FILE;

/** ~/.airecall/summaries (or /asks): where `airecall summarize` / `ask` run the agent and it saves its
 *  report. Created private (0700); refused if it or ~/.airecall is a symlink or not ours. */
export function summariesDir(name: 'summaries' | 'asks' | 'removed-skills' | 'moved' | 'cleaned' | 'archive' = 'summaries'): string | undefined {
  try {
    if (!safeDir(true)) return undefined;
    const dir = path.join(DIR, name);
    let st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!st) {
      fs.mkdirSync(dir, { mode: 0o700 });
      st = fs.lstatSync(dir);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return undefined;
    return dir;
  } catch {
    return undefined;
  }
}
