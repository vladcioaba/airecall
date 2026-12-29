import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentEvent, Commit, SessionSkills, SkillUse, ToolStat } from './types.ts';

export const HOME = os.homedir();

export function readdir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export function stat(p: string): fs.Stats | undefined {
  try {
    return fs.statSync(p);
  } catch {
    return undefined;
  }
}

export function readText(p: string, max = 512 * 1024): string | undefined {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return undefined;
    if (st.size <= max) return fs.readFileSync(p, 'utf8');
    const fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(max);
    try {
      fs.readSync(fd, buf, 0, max, 0);
    } finally {
      fs.closeSync(fd);
    }
    return buf.toString('utf8') + '\n…(truncated)';
  } catch {
    return undefined;
  }
}

export function readJson<T = any>(p: string): T | undefined {
  const t = readText(p, 64 * 1024 * 1024);
  if (t === undefined) return undefined;
  try {
    return JSON.parse(t) as T;
  } catch {
    return undefined;
  }
}

const MAX_LINE = 32 * 1024 * 1024; // skip absurd single lines instead of crashing

/**
 * Stream a .jsonl file line by line; `filter` is a cheap substring pre-check before JSON.parse.
 * Hand-rolled splitter (not readline) so a multi-hundred-MB line is skipped instead of throwing
 * an uncatchable RangeError.
 */
export async function eachJsonl(file: string, fn: (o: any) => void, filter?: (line: string) => boolean): Promise<void> {
  let stream: fs.ReadStream;
  try {
    stream = fs.createReadStream(file);
  } catch {
    return;
  }
  const handle = (buf: Buffer) => {
    if (!buf.length) return;
    const line = buf.toString('utf8');
    if (filter && !filter(line)) return;
    try {
      fn(JSON.parse(line));
    } catch {
      /* skip malformed line or callback error */
    }
  };
  let parts: Buffer[] = [];
  let size = 0;
  let skipping = false;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let start = 0;
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
        if (!skipping) {
          parts.push(chunk.subarray(start, i));
          handle(parts.length === 1 ? parts[0] : Buffer.concat(parts));
        }
        parts = [];
        size = 0;
        skipping = false;
        start = i + 1;
      }
      if (start < chunk.length && !skipping) {
        size += chunk.length - start;
        if (size > MAX_LINE) {
          skipping = true;
          parts = [];
        } else parts.push(chunk.subarray(start));
      }
    }
    if (!skipping && parts.length) handle(Buffer.concat(parts));
  } catch {
    /* unreadable file */
  }
}

/** String or undefined — never trust JSON field types. */
export function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

/** Finite non-negative number, else 0. */
export function num(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Strip terminal/control/bidi characters from display text (ANSI/OSC injection, line forging). */
export function clean(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

/** Free text from untrusted files: type-check, strip control chars, redact secrets. */
export function text(v: unknown): string | undefined {
  const s = str(v);
  return s === undefined ? undefined : redact(clean(s));
}

const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** Map key from untrusted data, or undefined if it could pollute prototypes. */
export function safeKey(v: unknown): string | undefined {
  const s = str(v);
  return s && !BAD_KEYS.has(s) && s.length <= 200 ? clean(s) : undefined;
}

/** Prototype-less record. */
export function dict<T>(): Record<string, T> {
  return Object.create(null);
}

/** Claude Code folder-name encoding: every non-alphanumeric char becomes '-'. Lossy. */
export function encodeClaudePath(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, '-');
}

export function slug(p: string): string {
  return encodeClaudePath(p).replace(/^-+/, '').toLowerCase() || 'root';
}

export function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = Object.create(null);
  for (const line of m[1].split('\n')) {
    const kv = /^\s*([\w-]+):\s*(.*)$/.exec(line);
    if (kv && kv[2]) meta[kv[1]] = kv[2].replace(/^["']|["']$/g, '').replace(/\\(["'])/g, '$1');
  }
  return { meta, body: text.slice(m[0].length) };
}

/** Minimal flat YAML (key: value per line). Enough for Copilot workspace.yaml. */
export function parseFlatYaml(text: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const line of text.split('\n')) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

const SECRET_PATTERNS: [RegExp, boolean][] = [
  // [pattern, keepsGroup1Prefix]
  // bounded repeats after \b: an unbounded [\w-]* there backtracks quadratically on text like a-a-a-a…
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END[^-]*-----|$)/g, false],
  [/\bsk-ant-[A-Za-z0-9_-]{16,}/g, false],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, false],
  [/\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, false],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, false],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, false],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, false],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, false],
  [/\bAIza[0-9A-Za-z_-]{35}/g, false],
  [/\bya29\.[0-9A-Za-z_-]{20,}/g, false],
  [/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, false],
  [/\bxoxe\.[A-Za-z0-9.-]{10,}/g, false],
  [/\bxapp-[A-Za-z0-9-]{10,}/g, false],
  [/https:\/\/hooks\.slack\.com\/[^\s"']+/g, false],
  [/\bnpm_[A-Za-z0-9]{30,}/g, false],
  [/\bhf_[A-Za-z0-9]{30,}/g, false],
  [/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, false],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, false],
  [/(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s\/:@"']{1,256}:)[^\s@\/"']{1,512}(?=@)/gi, true], // scheme://user:PASSWORD@
  [/(\bBearer\s+)[A-Za-z0-9._~+\/-]{16,}=*/g, true],
  [/(\b[\w-]{0,60}(?:api[_-]?key|access[_-]?key|secret|token|passw(?:or)?d|pwd|credential)s?["']?\s{0,8}[:=]\s{0,8}["']?)[^\s"',;]{4,}/gi, true],
  [/(--?(?:password|passwd|token|api-key|secret)[ =])[^\s"']{4,}/gi, true],
];

export function redact(s: string): string {
  let out = s;
  for (const [re, keep] of SECRET_PATTERNS) out = out.replace(re, (m, p1) => (keep && typeof p1 === 'string' ? p1 : '') + '‹redacted›');
  return out;
}

/** Collapse whitespace, strip control chars, truncate. Redact BEFORE calling this on secrets-bearing text. */
export function oneLine(s: string, max = 120): string {
  const t = clean(String(s)).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

export function toMs(v: unknown): number | undefined {
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string' && v) {
    const n = Date.parse(v);
    return Number.isNaN(n) ? undefined : n;
  }
  return undefined;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

export function tildify(p: string): string {
  if (process.platform === 'win32') {
    const pl = p.toLowerCase(), hl = HOME.toLowerCase();
    if (pl === hl) return '~';
    if (pl.startsWith(hl + '\\') || pl.startsWith(hl + '/')) return clean('~' + p.slice(HOME.length));
    return clean(p);
  }
  return clean(p === HOME ? '~' : p.startsWith(HOME + path.sep) ? '~' + p.slice(HOME.length) : p);
}

const WIN_RETRY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP = new Int32Array(new SharedArrayBuffer(4));

/**
 * fs.renameSync, retrying brief EPERM/EBUSY/EACCES locks on Windows (Defender, Search Indexer, or a
 * handle just closed milliseconds earlier). On POSIX, calls fs.renameSync directly.
 */
export function renameSafe(from: string, to: string): void {
  if (process.platform !== 'win32') return fs.renameSync(from, to);
  for (let i = 0; ; i++) {
    try {
      return fs.renameSync(from, to);
    } catch (e: any) {
      if (!WIN_RETRY.has(e?.code) || i >= 5) throw e;
      Atomics.wait(SLEEP, 0, 0, 20 * (1 << i));
    }
  }
}

/**
 * Replace a file's contents in one step: write a temp file next to it (random name, created
 * exclusively and never through a link, private until renamed), then rename it over the file.
 * Keeps the file's mode (new files: 0600). A file that is a symlink (dotfile managers) is replaced
 * at its target, so the link stays. The temp file is removed when anything fails.
 */
export function replaceFile(file: string, body: string, mode?: number, links: 'follow' | 'refuse' = 'follow'): void {
  let target = file;
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    // 'refuse' for files AI Recall owns or that a project folder could plant (a memory index, a manifest)
    if (links === 'refuse') throw new Error(`${file} is a link: not writing through it`);
    target = fs.realpathSync(file);
  }
  const tmp = tempBeside(target, body, mode);
  try {
    renameSafe(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Write `body` to a new private temp file next to `target` (random name, O_EXCL|O_NOFOLLOW, so never
 * through a planted link), with `target`'s mode or `mode`. Returns its path; the caller renames it over
 * `target` or removes it.
 */
export function tempBeside(target: string, body: string, mode?: number): string {
  const st = fs.statSync(target, { throwIfNoEntry: false });
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.airecall-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    fs.writeFileSync(fd, body);
    if (process.platform !== 'win32') fs.fchmodSync(fd, mode ?? (st ? st.mode & 0o777 : 0o600));
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  return tmp;
}

/**
 * True when `p` is `root` or inside it once every symlink on the way is resolved. A path that
 * doesn't exist yet is judged by its deepest existing folder; a dangling link is refused (writing
 * through it would create its target somewhere else). For files in a project folder, which may come
 * from a cloned repository: a link may point anywhere.
 */
export function staysIn(root: string, p: string): boolean {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync.native(root);
  } catch {
    return false;
  }
  let cur = path.resolve(p);
  const tail: string[] = [];
  for (;;) {
    let real: string | undefined;
    try {
      real = fs.realpathSync.native(cur);
    } catch {}
    if (real !== undefined) {
      const rel = path.relative(realRoot, path.join(real, ...tail.reverse()));
      return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
    }
    if (fs.lstatSync(cur, { throwIfNoEntry: false })) return false; // exists but won't resolve: a dangling link
    const up = path.dirname(cur);
    if (up === cur) return false;
    tail.push(path.basename(cur));
    cur = up;
  }
}

export function join(...p: string[]): string {
  return path.join(...p);
}

/** The day `back` calendar days before `now`. Not now - back * 24 h: a day is 23 or 25 h long when clocks change. */
export function dayBefore(now: number, back: number): string {
  const d = new Date(now);
  return dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime());
}

/** Local calendar day, YYYY-MM-DD. */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function addDaily(
  target: NonNullable<import('./types.ts').Session['usageDaily']>,
  ms: number | undefined,
  model: string,
  u: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number },
): void {
  const key = safeKey(model);
  if (!ms || !key) return;
  const day = (target[dayKey(ms)] ??= dict());
  const m = (day[key] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  m.input += num(u.input);
  m.output += num(u.output);
  m.cacheRead += num(u.cacheRead);
  m.cacheWrite += num(u.cacheWrite);
  if (num(u.cacheWrite1h)) m.cacheWrite1h = num(m.cacheWrite1h) + num(u.cacheWrite1h);
}

/** The last lines of an agent reply: control chars stripped, secrets redacted, earlier text dropped. */
export function replyTail(raw: string, maxLines = 8, maxChars = 900): string {
  const lines = redact(clean(raw)).split('\n').map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  let out = lines.filter((l, i, a) => l || (a[i - 1] ?? '')).slice(-maxLines).join('\n').trim();
  if (out.length > maxChars) out = out.slice(-maxChars).replace(/^\S*\s/, '');
  // don't start inside a code block: drop an orphan closing fence
  if ((out.match(/^```/gm) ?? []).length % 2) out = out.replace(/^[\s\S]*?^```.*$\n?/m, '');
  const trimmed = out.length < lines.join('\n').trim().length;
  return (trimmed ? '… ' : '') + out.trim();
}

/** Tracks the last prompt and last text reply of one session, in transcript order, plus every
 *  dated prompt (the project's request history for tools without a separate history file). */
export class Turns {
  private prompt?: string;
  private reply?: string;
  private replyAt?: number;
  private asked: { text: string; ts: number }[] = [];
  private turnStart?: number;
  private lastAct?: number;
  private turnMs: number[] = [];
  /** `record: false` when the tool keeps its own prompt history (Claude's history.jsonl). */
  onPrompt(txt: unknown, ts?: number, record = true): void {
    if (typeof txt !== 'string' || !txt.trim() || txt.startsWith('<') || txt.startsWith('[Request interrupted')) return;
    this.prompt = oneLine(redact(txt), 300);
    if (record && ts && this.asked.length < 20_000) this.asked.push({ text: redact(clean(txt)).slice(0, 4000), ts });
    this.closeTurn();
    this.turnStart = this.lastAct = ts;
  }
  /** The agent did something (a model reply, a tool result): extends the current request's duration. */
  touch(ts?: number): void {
    if (ts && this.turnStart !== undefined && ts > (this.lastAct ?? 0)) this.lastAct = ts;
  }
  private closeTurn(): void {
    if (this.turnStart && this.lastAct && this.lastAct > this.turnStart && this.turnMs.length < 1000) this.turnMs.push(this.lastAct - this.turnStart);
    this.turnStart = undefined;
  }
  prompts(tool: string): { tool: string; text: string; ts: number }[] {
    return this.asked.map((p) => ({ tool, ...p }));
  }
  onReply(txt: unknown, ts?: number): void {
    this.touch(ts);
    if (typeof txt !== 'string' || !txt.trim()) return;
    this.reply = txt;
    this.replyAt = ts;
  }
  result(): { lastPrompt?: string; lastReply?: string; lastReplyAt?: number; turnMs?: number[] } {
    this.closeTurn();
    return { lastPrompt: this.prompt, lastReply: this.reply ? replyTail(this.reply) : undefined, lastReplyAt: this.replyAt, turnMs: this.turnMs.length ? this.turnMs : undefined };
  }
}

// ---------- tool calls, failures, loops, commits, active time (one session) ----------


export const DENIED = /doesn't want to proceed|tool use was rejected|permission (to use|for this action) .{0,80}denied|was denied by|denied by (the )?user|user (denied|rejected)/i;
const COMMIT_LINE = /^\[([^\]\s]{1,200})(?: \(root-commit\))? ([0-9a-f]{7,40})\] (.{1,300})$/m;

/** A commit from a `git commit` call: "[branch hash] subject" output, else `git log --oneline`
 *  output in the same command, else just the message from -m or a heredoc (git commit -q). */
export function commitFrom(cmd: string, out: string): Omit<Commit, 'ts'> | undefined {
  const m = COMMIT_LINE.exec(out);
  if (m) return { hash: m[2]!, branch: clean(m[1]!).slice(0, 120), subject: oneLine(redact(m[3]!), 160) };
  const log = /\bgit\s+log\b/.test(cmd) ? /^([0-9a-f]{7,40}) (.{1,300})$/m.exec(out) : null;
  if (log) return { hash: log[1]!, subject: oneLine(redact(log[2]!), 160) };
  const msg = /<<-?\s*['"]?(\w+)['"]?\n([^\n]+)/.exec(cmd)?.[2] ?? /\s-m\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(cmd)?.slice(1).find(Boolean);
  return msg ? { subject: oneLine(redact(msg), 160) } : undefined;
}

/** Text of a tool result: a string, or a list of {type:'text', text} blocks. */
export function resultText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((b: any) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : '')).join('\n');
  if (v && typeof v === 'object' && typeof (v as any).text === 'string') return (v as any).text;
  return '';
}

/** The informative first line of an error: tags stripped, "Exit code N" kept as a prefix. */
export function errorLine(raw: string): string {
  const lines = clean(raw.replace(/<\/?tool_use_error>/g, '')).split('\n').map((l) => l.trim()).filter(Boolean);
  const code = lines[0]?.match(/^Exit code:? (\d+)$/i);
  const first = (code ? lines[1] : lines[0]) ?? '';
  return oneLine(redact((code ? `exit ${code[1]}: ` : '') + first), 240);
}

/** What a call was about, for people reading an issue: the command, file or pattern. */
export function callDetail(name: string, input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const i = input as Record<string, unknown>;
  const v = [i.command, i.cmd, i.file_path, i.path, i.pattern, i.url, i.query, i.description].find((x) => typeof x === 'string' && x);
  const s = typeof v === 'string' ? v : Array.isArray(i.command) ? i.command.join(' ') : name.startsWith('mcp__') ? JSON.stringify(input) : undefined;
  return s ? oneLine(redact(s), 160) : undefined;
}

/** A skill name as tools write it (`review`, `stripe:test-cards`), without a leading / or $; else undefined. */
export function skillName(v: unknown): string | undefined {
  const s = typeof v === 'string' ? v.trim().replace(/^[/$]/, '') : '';
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s) && !BAD_KEYS.has(s) ? s : undefined;
}

/** Tools that load a skill by name (Claude Code `Skill`, Gemini `activate_skill`, OpenCode `skill`). */
const SKILL_TOOL = /^(skill|activate_skill|use_skill|load_skill)$/i;
/** A skill's instructions file: …/skills/<name>/SKILL.md (any OS). */
const SKILL_PATH = String.raw`skills(?:\\|\/)([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:\\|\/)SKILL\.md`;
/** A file tool whose path IS a SKILL.md (reading it), not one that only mentions it. */
const SKILL_FILE_ARG = new RegExp(SKILL_PATH + '$', 'i');
/** A shell command that prints a SKILL.md (cat, head, sed -n …); scripts and edits that only name one don't count. */
const SKILL_READ_CMD = new RegExp(String.raw`(?:^|[\s;&|(])(?:cat|head|tail|sed|less|more|bat|type|get-content|gc)\b[^\n;&|<>]*?` + SKILL_PATH, 'gi');
/** File tools that write: a SKILL.md in their input is someone authoring a skill, not using it. */
const WRITE_TOOL = /write|edit|patch|create|replace|insert|notebook|move|rename|delete/i;

/** Skills whose SKILL.md this call reads: a file tool pointed at one, or a shell command printing one. */
function skillReads(name: string, input: unknown): Set<string> {
  const out = new Set<string>();
  if (!input || typeof input !== 'object') return out;
  const i = input as Record<string, unknown>;
  const cmd = typeof i.command === 'string' ? i.command : typeof i.cmd === 'string' ? i.cmd : Array.isArray(i.command) ? i.command.filter((x) => typeof x === 'string').join(' ') : undefined;
  if (cmd !== undefined) {
    for (const m of cmd.slice(0, 4000).matchAll(SKILL_READ_CMD)) out.add(m[1]!);
    return out;
  }
  if (WRITE_TOOL.test(name)) return out;
  for (const v of [i.file_path, i.path, i.filePath, i.absolute_path, i.target_file, i.file]) {
    const m = typeof v === 'string' ? SKILL_FILE_ARG.exec(v.trim()) : null;
    if (m) out.add(m[1]!);
  }
  return out;
}

/** A memory note (…/memory/x.md, …/agent-memory/<agent>/x.md) or an instructions file agents load by name. */
const MEMORY_PATH = String.raw`(?:[\\/](?:memory|agent-memory[\\/][^\\/\s"']+)[\\/][A-Za-z0-9][\w.-]*\.md|[\\/](?:CLAUDE(?:\.local)?|AGENTS|GEMINI)\.md)`;
const MEMORY_FILE_ARG = new RegExp(MEMORY_PATH + '$');
const MEMORY_READ_CMD = new RegExp(String.raw`(?:^|[\s;&|(])(?:cat|head|tail|sed\s+-n|less|more|bat)\b[^\n;&|<>]*?((?:~|[\\/])[^\s"']*?` + MEMORY_PATH + ')', 'g');

/** Memory and instruction files a tool call opens or writes. Commands count only when they print the file. */
export function memoryTouch(name: string, input: unknown): { file: string; write: boolean }[] {
  const i = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  if (typeof i.file_path === 'string') return MEMORY_FILE_ARG.test(i.file_path) ? [{ file: i.file_path, write: WRITE_TOOL.test(name) }] : [];
  if (typeof i.command !== 'string') return [];
  return [...i.command.slice(0, 4000).matchAll(MEMORY_READ_CMD)].map((m) => ({ file: m[1]!.replace(/^~(?=[\\/])/, HOME), write: false }));
}

/** A prompt that opens by correcting the agent. English only, and only the opening words: a rough signal. */
export function isCorrection(prompt: string): boolean {
  return /^\s*(?:no\b(?!\s+(?:problem|worries|need))|nope\b|wrong\b|not (?:what|like that|that)\b|that'?s (?:not|wrong)|this is (?:wrong|not)|stop\b|undo\b|revert\b|don'?t\b|you (?:didn'?t|forgot|missed|broke|ignored)|why did(?:n'?t)? you|i (?:already )?(?:said|told you|asked)|(?:it(?:'s| is)? |this )?still (?:not|broken|wrong|fail\w*|doesn'?t|the same)|it (?:doesn'?t|does not|didn'?t) work)/i.test(prompt);
}

export class ToolTracker {
  stats: Record<string, ToolStat> = dict();
  skills: Record<string, SkillUse> = dict();
  events: AgentEvent[] = [];
  commits: Commit[] = [];
  maxRepeat?: { tool: string; count: number; ts?: number; detail?: string };
  private open = new Map<string, { name: string; ts?: number; detail?: string; commit?: string }>();
  private lastKey = '';
  private run = 0;

  start(id: unknown, rawName: unknown, ts?: number, input?: unknown): void {
    const name = safeKey(rawName);
    if (!name) return;
    const st = (this.stats[name] ??= { calls: 0, errors: 0, denied: 0, ms: 0, timed: 0 });
    st.calls++;
    const detail = callDetail(name, input);
    let key = name;
    let raw = '';
    try {
      raw = JSON.stringify(input ?? null).slice(0, 4000);
      key += '\0' + raw;
    } catch {}
    if (SKILL_TOOL.test(name)) {
      const i = input as any;
      const n = skillName(i?.skill ?? i?.name ?? i?.skill_name);
      if (n) this.useSkill(n, ts, 'agent');
    } else if (raw.includes('SKILL.md')) {
      for (const n of skillReads(name, input)) this.useSkill(n, ts, 'agent');
    }
    this.run = key === this.lastKey ? this.run + 1 : 1;
    this.lastKey = key;
    if (this.run >= 3 && this.run > (this.maxRepeat?.count ?? 0)) this.maxRepeat = { tool: name, count: this.run, ts, detail };
    const cmd = typeof (input as any)?.command === 'string' ? (input as any).command : Array.isArray((input as any)?.command) ? (input as any).command.join(' ') : '';
    if (typeof id === 'string' && id && this.open.size < 5000)
      this.open.set(id, { name, ts, detail, commit: /\bgit\b[^\n]*\bcommit\b/.test(cmd) ? cmd : undefined });
  }

  /** A result arrived. `error`: the agent marked it failed. Denials are counted apart from failures. */
  end(id: unknown, ts: number | undefined, error: boolean, output?: unknown): void {
    const o = typeof id === 'string' ? this.open.get(id) : undefined;
    if (!o) return;
    this.open.delete(id as string);
    const st = this.stats[o.name]!;
    if (o.ts && ts && ts >= o.ts) {
      st.ms += Math.min(ts - o.ts, 600_000);
      st.timed++;
    }
    const txt = resultText(output);
    if (/^\[Request interrupted by user/.test(txt)) {
      this.event({ kind: 'interrupted', tool: o.name, text: 'interrupted by you', detail: o.detail, ts });
    } else if (error) {
      if (DENIED.test(txt)) {
        st.denied++;
        this.event({ kind: 'denied', tool: o.name, text: 'denied', detail: o.detail, ts });
      } else {
        st.errors++;
        this.event({ kind: 'tool', tool: o.name, text: errorLine(txt) || 'failed', detail: o.detail, ts });
      }
    } else if (o.commit && this.commits.length < 100) {
      const c = commitFrom(o.commit, txt);
      if (c) this.commits.push({ ...c, ts });
    }
  }

  event(e: AgentEvent): void {
    if (this.events.length < 300) this.events.push(e);
  }

  useSkill(name: string, ts: number | undefined, by: 'agent' | 'you', n = 1): void {
    if (!(name in this.skills) && Object.keys(this.skills).length >= 200) return;
    const u = (this.skills[name] ??= { agent: 0, you: 0 });
    u[by] += n;
    if (ts && ts > (u.last ?? 0)) u.last = ts;
  }

  result(): { toolStats?: Record<string, ToolStat>; events?: AgentEvent[]; commits?: Commit[]; maxRepeat?: ToolTracker['maxRepeat']; skills?: SessionSkills } {
    return {
      skills: Object.keys(this.skills).length ? { used: this.skills } : undefined,
      toolStats: Object.keys(this.stats).length ? this.stats : undefined,
      events: this.events.length ? this.events : undefined,
      commits: this.commits.length ? this.commits : undefined,
      maxRepeat: this.maxRepeat && this.maxRepeat.count >= 3 ? this.maxRepeat : undefined,
    };
  }
}

/** Active time: consecutive transcript events up to 15 minutes apart count as working time. */
export class Activity {
  daily: Record<string, number> = dict();
  private last?: number;
  tick(ts?: number): void {
    if (!ts) return;
    if (this.last !== undefined && ts > this.last && ts - this.last <= 15 * 60_000) {
      const d = dayKey(this.last);
      this.daily[d] = (this.daily[d] ?? 0) + (ts - this.last);
    }
    if (this.last === undefined || ts > this.last) this.last = ts;
  }
  result(): Record<string, number> | undefined {
    return Object.keys(this.daily).length ? this.daily : undefined;
  }
}

/**
 * TOML, per line: true when the line starts outside any multi-line string or array, so a `[table]`
 * header can only be there. Scanned left to right, so whichever opens first wins ('"""' inside a
 * one-line string is just text). Used wherever ~/.codex/config.toml is edited by line.
 */
export function tomlTopLevel(lines: string[]): boolean[] {
  const top: boolean[] = [];
  let str: '"""' | "'''" | undefined;
  let depth = 0;
  for (const l of lines) {
    top.push(!str && depth === 0);
    // left to right, so whichever opens first wins: '"""' inside a one-line string is just text
    let code = ''; // the line without strings and comments
    let i = 0;
    while (i < l.length) {
      if (str) {
        // inside a multi-line string: """ takes backslash escapes, ''' doesn't
        if (str === '"""' && l[i] === '\\') i += 2;
        else if (l.startsWith(str, i)) {
          i += 3;
          while (l[i] === str[0]) i++; // up to two quotes may end the string's text right before it
          str = undefined;
          code += '""';
        } else i++;
        continue;
      }
      const c = l[i]!;
      if (c === '#') break;
      if (l.startsWith('"""', i) || l.startsWith("'''", i)) {
        str = l.slice(i, i + 3) as '"""' | "'''";
        i += 3;
      } else if (c === '"') {
        for (i++; i < l.length && l[i] !== '"'; ) i += l[i] === '\\' ? 2 : 1;
        i++;
        code += '""';
      } else if (c === "'") {
        const end = l.indexOf("'", i + 1);
        i = end < 0 ? l.length : end + 1;
        code += '""';
      } else {
        code += c;
        i++;
      }
    }
    if (depth === 0 && /^\s*\[/.test(code)) continue; // a header line
    for (const ch of code) depth = ch === '[' ? depth + 1 : ch === ']' ? Math.max(0, depth - 1) : depth;
  }
  return top;
}
