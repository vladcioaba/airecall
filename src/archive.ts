/**
 * The conversation archive: copies of conversations kept outside the AI tools, so cleaning a tool's
 * session list (or emptying the recycle bin) doesn't have to lose what was said.
 *
 * Each archived conversation is one folder:
 *   <archive>/<project>-<hash>/<date>-<tool>-<id>/
 *     transcript.md   a readable copy (text that looks like a key, token or password is hidden)
 *     raw/…           the tool's own files, byte for byte: Put back copies them where they were, so resume works again
 *     meta.json       what it is and where each raw file came from
 *
 * <archive> is ~/.airecall/archive unless Settings point it elsewhere (a synced or backup folder).
 * Three ways in: Archive (the conversation leaves its tool, AI Recall keeps listing it), "Keep a copy"
 * when deleting, and Save conversations in the recycle bin before Delete for good.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BY_TOOL, OWN_FILES, R, binConversations, homeToolRoots, markSaved, planClean, sessionFiles, sessionRoots, size } from './clean.ts';
import { validSessionId } from './resume.ts';
import { loadSettings, saveSettings, summariesDir, withWriteLockAsync, withWriteLock } from './store.ts';
import { TOOLS } from './tools.ts';
import type { Project, Prompt, Session } from './types.ts';
import { HOME, callDetail, clean, eachJsonl, oneLine, readJson, redact, safeKey, slug, staysIn, tildify, toMs } from './util.ts';

const DATA = process.env.AIRECALL_DATA ?? path.join(HOME, '.airecall');
const ITEM = /^\d{8}-\d{6}-[a-z0-9-]{1,40}-[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BIG = () => ({ n: 1_000_000 }); // size budget for checking a copy: count everything

export interface ArchiveMeta {
  version: 1;
  tool: string;
  id: string;
  title?: string;
  project: string;
  start?: number;
  end?: number;
  archivedAt: number;
  /** archive: taken out of its tool · copy: a copy made while deleting · bin: saved from the recycle bin */
  how: 'archive' | 'copy' | 'bin';
  files: { from: string; raw: string; bytes: number }[];
}

export interface ArchivedItem extends ArchiveMeta {
  dir: string;
  bytes: number;
  /** every original file is in its tool again (a copy, or put back by hand) */
  inTool: boolean;
}

// ---------- where ----------

export function defaultArchiveDir(): string {
  return path.join(DATA, 'archive');
}

/** The folder new archives go to. */
export function archiveDir(): string {
  return loadSettings().archiveDir ?? defaultArchiveDir();
}

/** Every folder archived conversations may be in: the default, the chosen one, and any previous custom folders. */
function roots(): string[] {
  const s = loadSettings();
  return [...new Set([defaultArchiveDir(), archiveDir(), ...(s.archiveDirs ?? [])].map((d) => path.resolve(d)))];
}

const inside = (child: string, parent: string) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
const realOr = (p: string) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
};
/** realpath of the deepest part that exists, with the rest put back on */
function realish(p: string): string {
  const tail: string[] = [];
  let cur = path.resolve(p);
  while (!fs.existsSync(cur)) {
    const up = path.dirname(cur);
    if (up === cur) break;
    tail.unshift(path.basename(cur));
    cur = up;
  }
  return path.join(realOr(cur), ...tail);
}

/** Refuse folders where archived copies would be read as live sessions, or would land in the bin. Returns the folder to use. */
export function checkArchiveDir(raw: string): string {
  const expanded = raw.trim().replace(/^~(?=$|[\\/])/, HOME);
  if (!expanded || !path.isAbsolute(expanded)) throw new Error('Give a full folder path (or ~/…).');
  const dir = path.resolve(expanded);
  if (dir === path.parse(dir).root || dir === path.resolve(HOME)) throw new Error('Pick a folder of its own, not the whole disk or your home folder.');
  const real = realish(dir);
  for (const r of sessionRoots()) if (inside(real, realOr(r)) || inside(realOr(r), real)) throw new Error(`Not inside an AI tool's own folder (${tildify(r)}): the tool would read the copies as sessions.`);
  for (const r of homeToolRoots()) if (inside(realOr(r), real)) throw new Error(`That folder holds ${tildify(r)}: pick one of its own.`);
  for (const r of ['cleaned', 'moved'].map((x) => path.join(DATA, x))) if (inside(real, realOr(r))) throw new Error(`Not inside ${tildify(r)}.`);
  const st = fs.statSync(dir, { throwIfNoEntry: false });
  if (st && !st.isDirectory()) throw new Error(`${tildify(dir)} is a file, not a folder.`);
  return dir;
}

/** Point the archive somewhere else (undefined: back to the default). Old archives stay where they are and are still listed. */
export function setArchiveDir(raw: string | undefined): { dir: string; warning?: string } {
  return withWriteLock('changing the archive folder', () => {
    const prev = archiveDir();
    const def = defaultArchiveDir();
    const dir = raw === undefined || !raw.trim() ? undefined : checkArchiveDir(raw);
    const nextDir = dir && path.resolve(dir) !== path.resolve(def) ? dir : undefined;
    const prevList = loadSettings().archiveDirs ?? [];
    const past = [...new Set([...prevList, ...(path.resolve(prev) !== path.resolve(def) ? [prev] : [])])]
      .filter((d) => path.resolve(d) !== path.resolve(def) && (!nextDir || path.resolve(d) !== path.resolve(nextDir)))
      .slice(-50);
    saveSettings({ archiveDir: nextDir, archiveDirs: past.length ? past : undefined });
    const now = archiveDir();
    return { dir: now, warning: gitWarning(now) };
  });
}

/** A warning when the folder is inside a git repository that doesn't ignore it: conversations can hold secrets. */
export function gitWarning(dir: string): string | undefined {
  let cur = realish(dir);
  for (;;) {
    if (fs.existsSync(path.join(cur, '.git'))) break;
    const up = path.dirname(cur);
    if (up === cur) return undefined;
    cur = up;
  }
  try {
    // exit 0: ignored. The repo is someone's: never let its config run a program.
    execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', cur, 'check-ignore', '-q', '--', (path.relative(cur, realish(dir)) || '.') + '/'], { // a folder: "x/" patterns match it even before it exists
      timeout: 4000, windowsHide: true, stdio: 'ignore',
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    });
    return undefined;
  } catch (e: any) {
    if (e?.status !== 1) return undefined; // no git, not a repo after all: nothing to say
    return `${tildify(dir)} is inside the git repository ${tildify(cur)} and not ignored there. Conversations can contain secrets: add it to that repository's .gitignore, or pick another folder.`;
  }
}

/** The archive folder, created private (0700). */
function ensureRoot(): string {
  const dir = archiveDir();
  if (dir === defaultArchiveDir()) {
    const d = summariesDir('archive');
    if (!d) throw new Error(`cannot create ${tildify(dir)} (is ~/.airecall yours, and not a link?)`);
    return d;
  }
  checkArchiveDir(dir); // settings may have been edited by hand
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.statSync(dir).isDirectory()) throw new Error(`${tildify(dir)} is not a folder`);
  return dir;
}

/** An archived conversation's folder, checked: two levels inside an archive folder, a real folder with a meta.json. */
export function itemDir(raw: unknown): string {
  if (typeof raw === 'string' && path.isAbsolute(raw)) {
    const dir = path.resolve(raw);
    for (const root of roots()) {
      const parts = path.relative(root, dir).split(path.sep);
      if (parts.length !== 2 || parts.some((x) => !x || x === '..') || !ITEM.test(parts[1]!)) continue;
      const st = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (st?.isDirectory() && !st.isSymbolicLink() && fs.lstatSync(path.join(dir, 'meta.json'), { throwIfNoEntry: false })?.isFile()) return dir;
    }
  }
  throw new Error('unknown archived conversation (it may have been deleted)');
}

function readMeta(dir: string): ArchiveMeta {
  const m = readJson<ArchiveMeta>(path.join(dir, 'meta.json'));
  if (!m || m.version !== 1 || typeof m.tool !== 'string' || !validSessionId(m.id) || typeof m.project !== 'string' || !Array.isArray(m.files)) throw new Error('unknown archived conversation (its meta.json is unreadable)');
  return m;
}

function newItem(root: string, p: { name: string; path: string }, tool: string, id: string): string {
  const proj = path.join(root, `${slug(p.name).slice(-50).replace(/^-+/, '') || 'project'}-${crypto.createHash('sha1').update(p.path).digest('hex').slice(0, 8)}`);
  fs.mkdirSync(proj, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const base = `${stamp}-${tool}-${id}`;
  for (let i = 0; i < 100; i++) {
    const dir = path.join(proj, i ? `${base}-${i}` : base);
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.mkdirSync(path.join(dir, 'raw'), { mode: 0o700 });
      return dir;
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
    }
  }
  throw new Error('too many archives of the same conversation in one second');
}

// ---------- readable copy ----------

/** The file holding the conversation itself, among a session's files (`at`: where it is now). */
function mainFile(tool: string, id: string, files: { from: string; at: string }[]): string | undefined {
  const pick = (f?: { from: string; at: string }) => f?.at;
  switch (tool) {
    case 'claude':
      return pick(files.find((f) => path.basename(f.from) === `${id}.jsonl`));
    case 'codex':
      return pick(files.find((f) => f.from.endsWith('.jsonl') && path.basename(f.from).includes(id)));
    case 'copilot-cli': {
      const d = files.find((f) => path.basename(f.from) === id);
      return d ? path.join(d.at, 'events.jsonl') : undefined;
    }
  }
  return undefined;
}

const LABEL = (tool: string) => TOOLS[tool]?.label ?? tool;
const MAX_TEXT = 100_000;
const body = (t: string) => {
  const x = redact(clean(t)).trim();
  return x.length > MAX_TEXT ? x.slice(0, MAX_TEXT) + '\n\n… (cut here; the raw files have all of it)' : x;
};
const stamp = (ts?: number) => (ts ? new Date(ts).toISOString().replace('T', ' ').slice(0, 16) : '');

/**
 * Markdown of a conversation: what you asked, what the agent answered, which tools it ran.
 * Claude Code, Codex and Copilot CLI are read in full; other tools get the prompts AI Recall knows.
 */
export async function transcriptMarkdown(tool: string, id: string, file: string | undefined, info: { title?: string; project: string; start?: number; end?: number; prompts?: Prompt[]; archived?: boolean }): Promise<string> {
  const out: string[] = [`# ${oneLine(redact(info.title ?? id), 200)}`, ''];
  out.push(`- Tool: ${LABEL(tool)} · session \`${id}\``);
  out.push(`- Project: \`${tildify(info.project)}\``);
  if (info.start) out.push(`- ${stamp(info.start)}${info.end && info.end !== info.start ? ` to ${stamp(info.end)}` : ''} (UTC)`);
  out.push(
    info.archived
      ? `- Archived ${stamp(Date.now())} (UTC) by AI Recall. Text that looks like a key, token or password is hidden here; the files in \`raw/\` are exact.`
      : `- Exported ${stamp(Date.now())} (UTC) by AI Recall. Text that looks like a key, token or password is hidden here.`,
    '',
  );

  let speaker = '';
  let tools: string[] = [];
  let said = 0;
  const flush = () => {
    if (tools.length) out.push(...tools.slice(0, 50).map((t) => `- tool: ${t}`), ...(tools.length > 50 ? [`- … ${tools.length - 50} more tool calls`] : []), '');
    tools = [];
  };
  const say = (who: string, ts: number | undefined, t: string) => {
    const x = body(t);
    if (!x) return;
    flush();
    if (who !== speaker) out.push(`## ${who}${ts ? ` · ${stamp(ts)}` : ''}`, '');
    out.push(x, '');
    speaker = who;
    said++;
  };
  const tool1 = (name: unknown, input?: unknown) => {
    const n = safeKey(name) ?? 'tool';
    const d = callDetail(n, input);
    tools.push(`\`${n}\`${d ? ` ${oneLine(redact(d), 140)}` : ''}`);
  };
  const me = LABEL(tool);

  if (file && fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    if (tool === 'claude')
      await eachJsonl(file, (o) => {
        if (!o || typeof o !== 'object' || o.isSidechain) return;
        const ts = toMs(o.timestamp);
        if (o.type === 'user' && !o.isMeta && !o.isCompactSummary) {
          const c = o.message?.content;
          if (Array.isArray(c) && c.some((b: any) => b?.type === 'tool_result')) return;
          const t = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n\n') : '';
          if (t.trim() && !t.startsWith('<')) say('You', ts, t); // <command-…>, <system-reminder>: not something you typed
        } else if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
          for (const b of o.message.content) {
            if (b?.type === 'text' && typeof b.text === 'string') say(me, ts, b.text);
            else if (b?.type === 'tool_use') tool1(b.name, b.input);
          }
        }
      });
    else if (tool === 'codex')
      await eachJsonl(file, (o) => {
        const p = o?.type === 'response_item' ? o.payload : undefined;
        if (!p || typeof p !== 'object') return;
        const ts = toMs(o.timestamp);
        if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
          const t = (Array.isArray(p.content) ? p.content : []).filter((c: any) => typeof c?.text === 'string').map((c: any) => c.text).join('\n\n');
          if (p.role === 'user' && /^\s*(<[\w-]+(?:\s+[\w-]+)?>|# AGENTS\.md instructions for )/.test(t)) return; // put there by Codex, not you
          say(p.role === 'user' ? 'You' : me, ts, t);
        } else if (p.type === 'function_call' || p.type === 'local_shell_call' || p.type === 'custom_tool_call') {
          let input: unknown = p.action ?? p.input;
          try {
            if (typeof p.arguments === 'string') input = JSON.parse(p.arguments);
          } catch {
            /* not JSON */
          }
          tool1(p.name ?? p.type, input);
        }
      });
    else if (tool === 'copilot-cli')
      await eachJsonl(file, (e) => {
        const d = e?.data && typeof e.data === 'object' ? e.data : {};
        const ts = toMs(e?.timestamp);
        if (e?.type === 'user.message' && typeof d.content === 'string') say('You', ts, d.content);
        else if (e?.type === 'assistant.message' && typeof d.content === 'string') say(me, ts, d.content);
        else if (e?.type === 'tool.execution_start') tool1(d.toolName, d.arguments);
      });
  }
  flush();
  if (!said) {
    const tail = info.archived ? 'the whole conversation is in `raw/`.' : "open the tool's own file to read it.";
    const mine = (info.prompts ?? []).filter((x) => x.sid === id).sort((a, b) => a.ts - b.ts);
    if (mine.length) {
      out.push(`## What you asked`, '', `AI Recall can't make a readable copy of ${LABEL(tool)} replies yet: ${tail}`, '');
      for (const x of mine.slice(0, 2000)) out.push(`### ${stamp(x.ts)}`, '', body(x.text), '');
    } else out.push(`AI Recall can't make a readable copy of this ${LABEL(tool)} conversation yet: ${tail}`, '');
  }
  return out.join('\n');
}

// ---------- in ----------

/** Copy files (or folders) into an item's raw/, checking each copy has every byte. */
function copyIn(dir: string, files: { from: string; at: string }[]): ArchiveMeta['files'] {
  const out: ArchiveMeta['files'] = [];
  files.forEach((f, i) => {
    const raw = `${String(i + 1).padStart(4, '0')}-${path.basename(f.from)}`;
    const dest = path.join(dir, 'raw', raw);
    fs.cpSync(f.at, dest, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
    const want = size(f.at, BIG()), got = size(dest, BIG());
    if (want !== got) throw new Error(`copying ${tildify(f.from)} came out short (${got} of ${want} bytes)`);
    out.push({ from: f.from, raw, bytes: got });
  });
  return out;
}

function writeItem(dir: string, meta: ArchiveMeta, md: string): void {
  fs.writeFileSync(path.join(dir, 'transcript.md'), md, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
}

export interface ArchiveResult {
  items: { dir: string; tool: string; id: string; title?: string }[];
  /** conversations left alone, and why */
  skipped: string[];
  /** where they went */
  archive: string;
}

/**
 * Archive a project's conversations (keys `s:<tool>:<id>`).
 * `remove`: take them out of their tool once the copy is checked (Archive), else only copy (Keep a copy, before Delete).
 * AI Recall's record of each stays, so an archived conversation is still listed, marked archived.
 * Antigravity CLI conversations live in indexes only agy edits: they are copied, never removed here.
 */
export function archiveSessions(projects: Project[], p: Project, keys: string[], opts: { remove: boolean; prompts?: Prompt[] }): Promise<ArchiveResult> {
  return withWriteLockAsync(opts.remove ? 'archiving conversations' : 'copying conversations to the archive', async () => {
    const plan = planClean(projects, p);
    const root = ensureRoot();
    const res: ArchiveResult = { items: [], skipped: [], archive: root };
    for (const key of [...new Set(keys)]) {
      const it = plan.items.find((x) => x.key === key && x.group === 'session');
      const [, tool = '', sid = ''] = key.split(':');
      const s = p.sessions.find((x) => x.tool === tool && x.id === sid);
      if (!it || !s) {
        res.skipped.push(`${sid || key}: not in this project any more`);
        continue;
      }
      if (opts.remove && it.blocked) {
        res.skipped.push(`${it.label}: ${it.blocked}`);
        continue;
      }
      const byTool = BY_TOOL[s.tool];
      if (!OWN_FILES.has(s.tool) && (!byTool || byTool.sharedDb)) {
        res.skipped.push(`${it.label}: kept in ${LABEL(s.tool)}'s own database, which AI Recall doesn't copy`);
        continue;
      }
      const files = (byTool ? byTool.files(s.id) : s.archived ? [] : sessionFiles(s).files).filter((f) => fs.lstatSync(f, { throwIfNoEntry: false }));
      if (!files.length) {
        res.skipped.push(`${it.label}: ${LABEL(s.tool)} already deleted it, nothing to copy`);
        continue;
      }
      res.items.push(await archiveOne(root, p, s, files.map((f) => ({ from: f, at: f })), opts.remove && !byTool ? 'archive' : 'copy', opts.prompts));
      if (opts.remove && !byTool) for (const f of files) fs.rmSync(f, { recursive: true, force: true });
      else if (opts.remove) res.skipped.push(`${it.label}: copied; ${LABEL(s.tool)} keeps its own (delete it there, or with Delete)`);
    }
    return res;
  });
}

async function archiveOne(root: string, p: { name: string; path: string }, s: Pick<Session, 'tool' | 'id' | 'title' | 'start' | 'end'>, files: { from: string; at: string }[], how: ArchiveMeta['how'], prompts?: Prompt[]): Promise<ArchiveResult['items'][number]> {
  const dir = newItem(root, p, s.tool, s.id);
  try {
    const copied = copyIn(dir, files);
    const main = mainFile(s.tool, s.id, files.map((f, i) => ({ from: f.from, at: path.join(dir, 'raw', copied[i]!.raw) })));
    const md = await transcriptMarkdown(s.tool, s.id, main, { title: s.title, project: p.path, start: s.start, end: s.end, prompts, archived: true });
    writeItem(dir, { version: 1, tool: s.tool, id: s.id, title: s.title, project: p.path, start: s.start, end: s.end, archivedAt: Date.now(), how, files: copied }, md);
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`Nothing was archived for ${s.title ?? s.id}: ${(e as Error).message}`);
  }
  return { dir, tool: s.tool, id: s.id, title: s.title };
}

/** Save the conversations of a recycle-bin entry to the archive, so Delete for good can't lose them. */
export function archiveFromBin(id: string, prompts?: Prompt[]): Promise<ArchiveResult> {
  return withWriteLockAsync('saving conversations from the recycle bin', async () => {
    const bin = binConversations(id);
    const root = ensureRoot();
    const res: ArchiveResult = { items: [], skipped: [], archive: root };
    const saved: string[] = [];
    for (const c of bin.sessions) {
      if (c.saved) continue;
      if (!c.files.length) {
        res.skipped.push(BY_TOOL[c.tool]?.sharedDb ? `${c.label}: kept in ${LABEL(c.tool)}'s own database, which AI Recall doesn't copy` : `${c.label}: no files left to copy`);
        continue;
      }
      res.items.push(await archiveOne(root, { name: path.basename(bin.path) || bin.path, path: bin.path }, { tool: c.tool as Session['tool'], id: c.id, title: c.label === c.id ? undefined : c.label }, c.files, 'bin', prompts));
      saved.push(c.key);
    }
    if (saved.length) markSaved(id, saved);
    return res;
  });
}

// ---------- listed ----------

/** Every archived conversation, newest first. */
export function listArchive(limit = 5000): ArchivedItem[] {
  const out: ArchivedItem[] = [];
  for (const root of roots()) {
    for (const proj of safeList(root)) {
      const pdir = path.join(root, proj);
      if (!fs.lstatSync(pdir, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const name of safeList(pdir)) {
        if (!ITEM.test(name)) continue;
        const dir = path.join(pdir, name);
        try {
          const m = readMeta(itemDir(dir));
          out.push({ ...m, dir, bytes: m.files.reduce((n, f) => n + (Number(f.bytes) || 0), 0), inTool: m.files.length > 0 && m.files.every((f) => typeof f.from === 'string' && !!fs.lstatSync(f.from, { throwIfNoEntry: false })) });
        } catch {
          /* half-written or edited by hand: not listed */
        }
      }
    }
  }
  return out.sort((a, b) => b.archivedAt - a.archivedAt).slice(0, limit);
}

/** `tool:id` -> newest archive folder, for the scan to mark archived sessions. Read once per change of each meta.json. */
/** The newest archived copy of each conversation, by `tool:id`, and `out`: when it was last taken out of its tool (Archive). */
export function archivedCopies(): Map<string, { dir: string; at: number; out?: number }> {
  const out = new Map<string, { dir: string; at: number; out?: number }>();
  const seen = new Set<string>();
  for (const root of roots()) {
    for (const proj of safeList(root)) {
      const pdir = path.join(root, proj);
      for (const name of safeList(pdir)) {
        if (!ITEM.test(name)) continue;
        const dir = path.join(pdir, name);
        const st = fs.lstatSync(path.join(dir, 'meta.json'), { throwIfNoEntry: false });
        if (!st?.isFile()) continue;
        const stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
        seen.add(dir);
        let c = copyCache.get(dir);
        if (!c || c.stamp !== stamp) {
          const m = readJson<ArchiveMeta>(path.join(dir, 'meta.json'));
          c = { stamp, key: m && typeof m.tool === 'string' && validSessionId(m.id) ? `${m.tool}:${m.id}` : '', at: Number(m?.archivedAt) || 0, how: m?.how === 'archive' || m?.how === 'bin' ? m.how : 'copy' };
          copyCache.set(dir, c);
        }
        if (!c.key) continue;
        const was = out.get(c.key);
        const took = c.how === 'archive' ? Math.max(c.at, was?.out ?? 0) : was?.out;
        out.set(c.key, { ...((was?.at ?? -1) < c.at ? { dir, at: c.at } : { dir: was!.dir, at: was!.at }), ...(took ? { out: took } : {}) });
      }
    }
  }
  for (const k of copyCache.keys()) if (!seen.has(k)) copyCache.delete(k);
  return out;
}
const copyCache = new Map<string, { stamp: string; key: string; at: number; how: ArchiveMeta['how'] }>();

export function archivedMarkdown(dir: unknown): string {
  const d = itemDir(dir);
  const f = path.join(d, 'transcript.md');
  if (!fs.lstatSync(f, { throwIfNoEntry: false })?.isFile()) throw new Error('this archive has no readable copy');
  return fs.readFileSync(f, 'utf8');
}

// ---------- out ----------

/**
 * Put an archived conversation back in its tool (copying raw/ to where each file was), then remove the
 * archive copy. A file that is there again is left alone, and then the archive copy stays too.
 */
export function unarchive(dir: unknown): { item: ArchivedItem; restored: number; skipped: string[]; kept: boolean } {
  return withWriteLock('putting a conversation back', () => {
    const d = itemDir(dir);
    const m = readMeta(d);
    const allowed = sessionRoots();
    const claudeProjects = path.resolve(R.claudeProjects());
    const allowedTarget = (from: string) =>
      allowed.some((r) => {
        if (!inside(from, r) || from === r) return false;
        // Claude project folders may be symlinks (synced memory/sessions); still refuse dangling links or escapes inside them
        if (m.tool === 'claude' && inside(from, claudeProjects)) {
          if (fs.lstatSync(r, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
          const first = path.relative(claudeProjects, from).split(path.sep)[0];
          const projDir = first ? path.join(claudeProjects, first) : '';
          if (!projDir || projDir === from) return false;
          if (fs.existsSync(projDir)) return staysIn(projDir, from);
          if (fs.lstatSync(projDir, { throwIfNoEntry: false })) return false; // dangling symlink
          return fs.existsSync(r) ? staysIn(r, from) : inside(realish(from), realish(r));
        }
        if (fs.existsSync(r)) return staysIn(r, from);
        if (fs.lstatSync(r, { throwIfNoEntry: false })) return false; // dangling symlink at tool root
        return inside(realish(from), realish(r));
      });
    const skipped: string[] = [];
    let restored = 0;
    for (const f of m.files) {
      const from = typeof f?.from === 'string' && path.isAbsolute(f.from) ? path.resolve(f.from) : '';
      // meta.json is a file anyone could edit: only ever write inside the tools' own folders, only from raw/
      if (!from || !allowedTarget(from)) {
        skipped.push(`${String(f?.from)}: not inside an AI tool's folder, left alone`);
        continue;
      }
      const raw = typeof f.raw === 'string' && path.basename(f.raw) === f.raw ? path.join(d, 'raw', f.raw) : '';
      if (!raw || !fs.lstatSync(raw, { throwIfNoEntry: false })) {
        skipped.push(`${tildify(from)}: its copy is missing from the archive`);
        continue;
      }
      if (fs.lstatSync(from, { throwIfNoEntry: false })) {
        skipped.push(`${tildify(from)}: already there`);
        continue;
      }
      fs.mkdirSync(path.dirname(from), { recursive: true, mode: 0o700 });
      fs.cpSync(raw, from, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
      restored++;
    }
    const item: ArchivedItem = { ...m, dir: d, bytes: m.files.reduce((n, f) => n + (Number(f.bytes) || 0), 0), inTool: true };
    const kept = skipped.length > 0;
    if (!kept) fs.rmSync(d, { recursive: true, force: true });
    return { item, restored, skipped, kept };
  });
}

/** Delete an archived conversation for good. Its tool's own copy, if any, is not touched. */
export function deleteArchived(dir: unknown): ArchivedItem {
  return withWriteLock('deleting an archived conversation', () => {
    const d = itemDir(dir);
    const m = readMeta(d);
    fs.rmSync(d, { recursive: true, force: true });
    return { ...m, dir: d, bytes: 0, inTool: false };
  });
}

function safeList(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}
