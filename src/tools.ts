/**
 * The tool catalog: ../tools.json (shipped with the package, edited by pull request).
 * Loaded once and validated strictly, because its commands are run on users' machines:
 *  - ids: lowercase words; commands: arrays of plain words (letters, digits, . _ / : @ -),
 *    plus the placeholders {id} (a session id, validated by resume.ts) and {prompt} (HANDOFF_PROMPT);
 *  - links: https only; colors: #rrggbb; badges: two characters.
 * An invalid entry is dropped with a warning; it never half-loads.
 * The file is never fetched from the network at runtime.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

type Platform = 'darwin' | 'linux' | 'win32' | '*';

export interface ToolInfo {
  id: string;
  label: string;
  short: string;
  maker: string;
  badge: string;
  /** 256-color ANSI code for the terminal badge */
  ansi: number;
  /** web badge color */
  color: string;
  home: string;
  install?: Partial<Record<Platform, string>>;
  /** false = shown in Discover only (no session reader yet) */
  reads: boolean;
  start?: string[];
  resume?: (id?: string) => string[];
  prompt?: (p: string) => string[];
  skills?: SkillSpec;
}

/**
 * Where a tool reads skills and how one is turned off (tools.json `skills`).
 * user paths start with ~/ (home), project paths are relative to the project folder.
 * off: map = settings JSON `key.<name> = value`; list = `<name>` in the `key` array; codex = a
 * `[[skills.config]] path = …/SKILL.md, enabled = false` entry in config.toml.
 */
export interface SkillSpec {
  user: string[];
  project: string[];
  /** Claude Code commands: flat <name>.md files */
  commands?: { user: string[]; project: string[] };
  off?: { type: 'map' | 'list' | 'codex'; key?: string; value?: string; user?: string; project?: string };
}

const USER_PATH = /^~\/(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/-]{1,120}$/;
const PROJECT_PATH = /^(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._][A-Za-z0-9._/-]{0,120}$/;
const pathList = (v: unknown, re: RegExp): v is string[] => Array.isArray(v) && v.length <= 12 && v.every((x) => typeof x === 'string' && re.test(x));

function parseSkills(v: any): SkillSpec | string {
  if (!v || typeof v !== 'object') return 'bad skills';
  if (!pathList(v.user, USER_PATH) || !pathList(v.project, PROJECT_PATH)) return 'bad skills paths';
  const spec: SkillSpec = { user: v.user, project: v.project };
  if (v.commands !== undefined) {
    if (!pathList(v.commands?.user, USER_PATH) || !pathList(v.commands?.project, PROJECT_PATH)) return 'bad skills.commands';
    spec.commands = { user: v.commands.user, project: v.commands.project };
  }
  if (v.off !== undefined) {
    const o = v.off;
    if (!['map', 'list', 'codex'].includes(o?.type)) return 'bad skills.off.type';
    if (o.type !== 'codex' && (typeof o.key !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*){0,3}$/.test(o.key))) return 'bad skills.off.key';
    if (o.type === 'map' && (typeof o.value !== 'string' || !/^[a-z-]{1,24}$/.test(o.value))) return 'bad skills.off.value';
    if (o.user !== undefined && !(typeof o.user === 'string' && USER_PATH.test(o.user))) return 'bad skills.off.user';
    if (o.project !== undefined && !(typeof o.project === 'string' && PROJECT_PATH.test(o.project))) return 'bad skills.off.project';
    if (!o.user && !o.project) return 'skills.off needs user or project';
    spec.off = { type: o.type, key: o.key, value: o.value, user: o.user, project: o.project };
  }
  return spec;
}

/** The fixed opening prompt for a handoff. Plain ASCII: no quotes, no shell metacharacters. */
export const HANDOFF_FILE = '.airecall/HANDOFF.md';
export const HANDOFF_PROMPT = `Read ${HANDOFF_FILE} first. It summarizes work on this project from another AI coding tool. Then continue from where it left off.`;

const WORD = /^[A-Za-z0-9._/:@-]{1,64}$/;
const isArgv = (v: unknown, allow: string[] = []): v is string[] =>
  Array.isArray(v) && v.length > 0 && v.length <= 12 && v.every((w) => typeof w === 'string' && (WORD.test(w) || allow.includes(w))) && WORD.test(v[0]);
const plainText = (v: unknown, max = 80): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\u0000-\u001f<>]/.test(v);

function parse(id: string, e: any): ToolInfo | string {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(id)) return 'bad id';
  if (!e || typeof e !== 'object') return 'not an object';
  for (const k of ['label', 'short', 'maker'] as const) if (!plainText(e[k])) return `bad ${k}`;
  if (typeof e.badge !== 'string' || !/^[A-Z0-9]{2}$/.test(e.badge)) return 'bad badge';
  if (!Number.isInteger(e.ansi) || e.ansi < 0 || e.ansi > 255) return 'bad ansi';
  if (typeof e.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(e.color)) return 'bad color';
  let home: URL;
  try { home = new URL(e.home); } catch { return 'bad home'; }
  if (home.protocol !== 'https:') return 'home must be https';
  const t: ToolInfo = { id, label: e.label, short: e.short, maker: e.maker, badge: e.badge, ansi: e.ansi, color: e.color, home: home.href, reads: e.reads !== false };
  if (e.install !== undefined) {
    if (typeof e.install !== 'object') return 'bad install';
    t.install = {};
    for (const [p, cmd] of Object.entries(e.install)) {
      if (!['darwin', 'linux', 'win32', '*'].includes(p) || !plainText(cmd, 200)) return `bad install.${p}`;
      t.install[p as Platform] = cmd as string;
    }
  }
  if (e.start !== undefined) { if (!isArgv(e.start)) return 'bad start'; t.start = e.start; }
  if (e.resume !== undefined || e.continue !== undefined) {
    if (!isArgv(e.resume, ['{id}']) || e.resume.filter((w: string) => w === '{id}').length !== 1) return 'bad resume (needs exactly one {id})';
    if (!isArgv(e.continue)) return 'bad continue';
    const withId: string[] = e.resume, without: string[] = e.continue;
    t.resume = (sid) => (sid ? withId.map((w) => (w === '{id}' ? sid : w)) : [...without]);
  }
  if (e.prompt !== undefined) {
    if (!isArgv(e.prompt, ['{prompt}']) || e.prompt.filter((w: string) => w === '{prompt}').length !== 1) return 'bad prompt (needs exactly one {prompt})';
    const tpl: string[] = e.prompt;
    t.prompt = (p) => tpl.map((w) => (w === '{prompt}' ? p : w));
  }
  if (e.skills !== undefined) {
    const sk = parseSkills(e.skills);
    if (typeof sk === 'string') return sk;
    t.skills = sk;
  }
  return t;
}

function load(): Record<string, ToolInfo> {
  const out: Record<string, ToolInfo> = Object.create(null);
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools.json'), 'utf8'));
  } catch (e) {
    process.stderr.write(`airecall: cannot read tools.json (${(e as Error).message})\n`);
    return out;
  }
  for (const [id, e] of Object.entries<any>(raw?.tools ?? {})) {
    const t = parse(id, e);
    if (typeof t === 'string') process.stderr.write(`airecall: tools.json: skipping "${id}": ${t}\n`);
    else out[id] = t;
  }
  return out;
}

export const TOOLS: Record<string, ToolInfo> = load();
/** A tool id (string, checked against the catalog with isTool). */
export type Tool = string;
/** Tools whose sessions airecall reads. */
export const TOOL_IDS: string[] = Object.keys(TOOLS).filter((t) => TOOLS[t]!.reads);
export const isTool = (t: unknown): t is Tool => typeof t === 'string' && Object.hasOwn(TOOLS, t);
export const toolInfo = (t: Tool): ToolInfo | undefined => (isTool(t) ? TOOLS[t] : undefined);

/** Prompts we put on a command line are our own fixed sentences: plain words, no quotes or shell characters. */
const PLAIN_PROMPT = /^[A-Za-z0-9 ._/:@-]{1,600}$/;

/** argv to start `tool` fresh, or with an opening prompt (HANDOFF_PROMPT, summaryPrompt) when it
 *  has an interactive-prompt form. Refuses a prompt that is not plain words. */
export function startArgv(tool: Tool, prompt?: string): string[] | undefined {
  const t = toolInfo(tool);
  if (!t?.start) return undefined;
  if (prompt !== undefined && !PLAIN_PROMPT.test(prompt)) return undefined;
  return prompt && t.prompt ? t.prompt(prompt) : [...t.start];
}

/** Is `bin` on PATH? Looks at files only; never runs anything. */
export function onPath(bin: string): boolean {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.PS1').split(';').concat(['']) : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        if (fs.statSync(path.join(dir, bin + ext), { throwIfNoEntry: false })?.isFile()) return true;
      } catch {}
    }
  }
  return false;
}

/** Windows: one argv as a command-line string for cmd.exe/PowerShell. Only catalog words,
 *  validated ids and HANDOFF_PROMPT can get here; anything else is refused. */
export function windowsLine(argv: string[], quote: '"' | "'" = '"'): string | undefined {
  if (!argv.every((a) => /^[A-Za-z0-9 ._/:@-]+$/.test(a))) return undefined;
  return argv.map((a) => (/\s/.test(a) ? quote + a + quote : a)).join(' ');
}
