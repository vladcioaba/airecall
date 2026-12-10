/**
 * Skills across AI coding tools: what is installed, which tools read it, whether each tool has it
 * turned off, and how often sessions used it. Plus the few changes the dashboard can make:
 *  - turn a skill on/off through the setting each tool documents (tools.json `skills.off`);
 *  - Claude Code plugins: `claude plugin enable|disable|uninstall` (its own CLI does the work);
 *  - remove a skill folder: it is moved to ~/.airecall/removed-skills/, never deleted.
 * Names and paths always come from this inventory, never from the browser.
 */
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { listedSkillDescriptions } from './adapters/claude.ts';
import { psq, shq, validPath } from './resume.ts';
import { summariesDir, withWriteLock, withWriteLockAsync } from './store.ts';
import { TOOLS, onPath, windowsLine, type SkillSpec } from './tools.ts';
import type { Project, Tool } from './types.ts';
import { HOME, clean, oneLine, parseFrontmatter, readJson, readText, readdir, redact, replaceFile, skillName, staysIn, tomlTopLevel } from './util.ts';

export type SkillMode = 'on' | 'name-only' | 'user-invocable-only' | 'off';
const MODES: SkillMode[] = ['on', 'name-only', 'user-invocable-only', 'off'];
export type SkillOrigin = 'user' | 'project' | 'plugin' | 'synced' | 'built-in' | 'missing';

export interface ToolSkillState {
  tool: Tool;
  /** on/off; Claude Code also has name-only and user-invocable-only */
  mode: SkillMode;
  /** which settings file sets the current value (absent: default, on) */
  from?: 'user' | 'project';
  /** where a change is written: this project's settings, or the user settings (all projects) */
  writes?: 'user' | 'project';
}

/**
 * Something worth acting on, from local evidence only (no network):
 *  update: a newer version is already in a local catalog (plugin marketplace copy, git remote ref);
 *  deprecated: legacy format, dropped from its marketplace, blocklisted, marked deprecated by its author;
 *  remove: never or long unused, duplicate, broken link, turned off everywhere, no tool reads it.
 */
export interface SkillFlag {
  kind: 'update' | 'deprecated' | 'remove';
  text: string;
  /** a command to copy (AI Recall does not download updates itself) */
  cmd?: string;
}

export interface SkillRow {
  id: string;
  name: string;
  description?: string;
  origin: SkillOrigin;
  kind: 'skill' | 'command';
  /** the skill folder, or the command file */
  path?: string;
  projectPath?: string;
  plugin?: { id: string; scope: string; projectPath?: string; enabled: boolean };
  mtime?: number;
  /** when its plugin was installed */
  installedAt?: number;
  /** installed plugin version */
  version?: string;
  /** where it came from: a marketplace, a git checkout */
  source?: string;
  /** a link in a skills folder whose target is gone */
  broken?: boolean;
  /** what else its plugin brings (hooks, MCP servers, agents): use that skill counts don't see */
  pluginParts?: string[];
  /** in use without being loaded as a skill: its plugin's hooks run every session, your status line runs it, … */
  active?: string;
  flags: SkillFlag[];
  /** tools that read this skill (installed or seen in sessions) */
  tools: ToolSkillState[];
  agent: number;
  you: number;
  lastUsed?: number;
  usedBy: Tool[];
  /** sessions that used it */
  sessions: number;
  /** Claude sessions that offered it to the agent */
  offeredIn: number;
  /** rough tokens its line adds to the skill list in every Claude session (0 when hidden) */
  listTokens: number;
  removable: boolean;
}

export interface SkillInventory {
  skills: SkillRow[];
  /** tools with a skill setting AI Recall can change, and the ones it cannot */
  tools: { id: Tool; label: string; toggle: boolean; present: boolean }[];
  claudeOnPath: boolean;
  /** usage counts cover these sessions (what is still on disk) */
  sessions: number;
  since?: number;
  /** typed /commands also come from Claude Code's prompt history, which starts here */
  typedSince?: number;
  /** too few sessions to call a skill unused: "never used" is not suggested for removal */
  thin: boolean;
}

const DAY = 86_400_000;
/** a skill on disk this long and never used is a removal candidate */
export const UNUSED_DAYS = 30;
/** used before, but not in this long */
export const STALE_DAYS = 90;
/** fewer sessions than this on disk: too little history to call a skill unused */
export const MIN_SESSIONS = 20;

const expand = (p: string, base = HOME) => path.join(base, ...p.replace(/^~\//, '').split('/'));
const rowId = (...parts: (string | undefined)[]) => crypto.createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 16);
const isDir = (p: string) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory();
const realOr = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

/** name + description from a SKILL.md (or command .md) frontmatter; `deprecated` when its author marked it */
function readMeta(file: string): { name?: string; description?: string; deprecated?: string } {
  const raw = readText(file, 64 * 1024);
  if (raw === undefined) return {};
  const { meta } = parseFrontmatter(raw.replace(/\r\n/g, '\n'));
  const description = meta.description ? oneLine(redact(clean(meta.description)), 400) : undefined;
  const dep = meta.deprecated?.trim();
  const deprecated = dep && !/^(false|no|0|null)$/i.test(dep) ? (/^(true|yes)$/i.test(dep) ? 'yes' : oneLine(redact(clean(dep)), 160)) : /^\s*[[(]?deprecated\b/i.test(description ?? '') ? 'yes' : undefined;
  return { name: skillName(meta.name), description, deprecated };
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const shortSha = (s: string) => s.slice(0, 7);
/** a path for a copyable command: PowerShell single-quoted literal on Windows (no $(), `, % expansion), sh elsewhere */
const quoteArg = (p: string) => (process.platform === 'win32' ? psq(p) : shq(p));

// ---------- updates and deprecation: local catalogs only ----------

interface Market {
  dir: string;
  updated?: number;
  /** plugins the local catalog copy lists (absent: unreadable, so say nothing) */
  plugins?: Map<string, any>;
}

/** Claude Code's marketplaces as last downloaded (~/.claude/plugins/known_marketplaces.json) */
function pluginCatalog(): Map<string, Market> {
  const out = new Map<string, Market>();
  const known = readJson<any>(expand('~/.claude/plugins/known_marketplaces.json'));
  for (const [name, m] of Object.entries<any>(known && typeof known === 'object' && !Array.isArray(known) ? known : {})) {
    const dir = typeof m?.installLocation === 'string' && path.isAbsolute(m.installLocation) ? realOr(m.installLocation) : '';
    const man = dir ? readJson<any>(path.join(dir, '.claude-plugin', 'marketplace.json')) : undefined;
    const list: any[] = Array.isArray(man?.plugins) ? man.plugins : [];
    const updated = Date.parse(m?.lastUpdated);
    out.set(name, { dir, updated: Number.isFinite(updated) ? updated : undefined, plugins: man ? new Map(list.filter((p) => typeof p?.name === 'string').map((p) => [p.name, p])) : undefined });
  }
  return out;
}

/** plugins Claude Code blocklisted, with the reason it gives */
function pluginBlocklist(): Map<string, string> {
  const b = readJson<any>(expand('~/.claude/plugins/blocklist.json'));
  const out = new Map<string, string>();
  for (const x of Array.isArray(b?.plugins) ? b.plugins.slice(0, 1000) : [])
    if (typeof x?.plugin === 'string') out.set(x.plugin, oneLine(clean([x.reason, x.text].filter((v) => typeof v === 'string' && v).join(': ')), 200));
  return out;
}

/** commit a git checkout is on, read from .git without running git */
export function gitHeadSha(dir: string): string | undefined {
  const g = path.join(dir, '.git');
  const head = readText(path.join(g, 'HEAD'), 4096)?.trim();
  if (!head) return undefined;
  if (/^[0-9a-f]{40}$/.test(head)) return head;
  const ref = /^ref: (refs\/[\w./-]+)$/.exec(head)?.[1];
  if (!ref || ref.includes('..')) return undefined;
  const loose = readText(path.join(g, ...ref.split('/')), 4096)?.trim();
  if (loose && /^[0-9a-f]{40}$/.test(loose)) return loose;
  return readText(path.join(g, 'packed-refs'), 16 * 1024 * 1024)
    ?.split('\n')
    .map((l) => l.trim().split(' '))
    .find(([sha, r]) => r === ref && /^[0-9a-f]{40}$/.test(sha!))?.[0];
}

/** is version a newer than b? semver when both are, otherwise "different" counts as newer */
export function newerVersion(a: string, b: string): boolean {
  const p = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(v)?.slice(1).map(Number);
  const x = p(a);
  const y = p(b);
  if (!x || !y) return a !== b;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}

/** update / deprecation flags for one installed plugin, from the marketplace copy Claude Code keeps */
function pluginFlags(id: string, inst: any, scope: string, catalog: Map<string, Market>, blocked: Map<string, string>): SkillFlag[] {
  const flags: SkillFlag[] = [];
  const [name, mkt] = id.split('@') as [string, string];
  if (blocked.has(id)) flags.push({ kind: 'deprecated', text: `On Claude Code's plugin blocklist${blocked.get(id) ? ': ' + blocked.get(id) : ''}` });
  const m = catalog.get(mkt);
  if (!m) {
    flags.push({ kind: 'deprecated', text: `Its marketplace "${mkt}" is no longer added, so it gets no updates` });
    return flags;
  }
  if (!m.plugins) return flags;
  const asOf = m.updated ? ` (marketplace copy from ${day(m.updated)})` : '';
  const entry = m.plugins.get(name);
  if (!entry) {
    flags.push({ kind: 'deprecated', text: `No longer listed in the ${mkt} marketplace${asOf}, so it gets no updates` });
    return flags;
  }
  const have = typeof inst?.version === 'string' ? oneLine(clean(inst.version), 40) : undefined;
  const haveSha = typeof inst?.gitCommitSha === 'string' && /^[0-9a-f]{7,40}$/.test(inst.gitCommitSha) ? inst.gitCommitSha : have && /^[0-9a-f]{7,40}$/.test(have) ? have : undefined;
  // the catalog's version: its entry, else the plugin.json it points to, else a commit
  let latest: string | undefined;
  let latestSha: string | undefined;
  if (typeof entry.version === 'string') latest = oneLine(clean(entry.version), 40);
  else if (typeof entry.source === 'string' && entry.source.startsWith('./') && m.dir) {
    const dir = path.resolve(m.dir, entry.source);
    if (dir === m.dir || dir.startsWith(m.dir + path.sep)) {
      const v = readJson<any>(path.join(dir, '.claude-plugin', 'plugin.json'))?.version;
      if (typeof v === 'string') latest = oneLine(clean(v), 40);
      else latestSha = gitHeadSha(m.dir);
    }
  } else if (typeof entry.source?.sha === 'string' && /^[0-9a-f]{7,40}$/.test(entry.source.sha)) latestSha = entry.source.sha;
  let text: string | undefined;
  if (latest && have && latest !== have && newerVersion(latest, have)) text = `Update: ${have} → ${latest}${asOf}`;
  else if (!latest && latestSha && haveSha && !latestSha.startsWith(haveSha) && !haveSha.startsWith(latestSha)) text = `Update: ${shortSha(haveSha)} → ${shortSha(latestSha)}${asOf}`;
  if (text) flags.push({ kind: 'update', text, cmd: `claude plugin update ${id} --scope ${scope}` });
  return flags;
}

interface Checkout {
  repo: string;
  ahead?: number;
  behind?: number;
  fetched?: number;
}

/** the git checkout a skill folder lives in (not a dotfiles repo at ~), and how far it is from its upstream as of the last fetch */
function gitCheckout(p: string, cache: Map<string, Checkout | null>): Checkout | undefined {
  let d = realOr(p);
  const home = realOr(HOME);
  for (let i = 0; i < 8 && !fs.existsSync(path.join(d, '.git')); i++) {
    const up = path.dirname(d);
    if (up === d || up === home) return undefined;
    d = up;
  }
  if (!fs.existsSync(path.join(d, '.git')) || d === home || home.startsWith(d + path.sep)) return undefined;
  if (cache.has(d)) return cache.get(d) ?? undefined;
  const c: Checkout = { repo: d, fetched: fs.statSync(path.join(d, '.git', 'FETCH_HEAD'), { throwIfNoEntry: false })?.mtimeMs };
  try {
    // reads refs only: no network, no hooks, no working-tree scan
    const out = execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', d, 'rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    const [ahead, behind] = out.trim().split(/\s+/).map(Number);
    if (Number.isInteger(ahead) && Number.isInteger(behind)) Object.assign(c, { ahead, behind });
  } catch {
    // no upstream, or no git
  }
  cache.set(d, c);
  return c;
}

// ---------- settings: read and write ----------

/** dotted key (`permission.skill`) inside a parsed settings object */
function getAt(obj: any, key: string): any {
  let v = obj;
  for (const k of key.split('.')) v = v && typeof v === 'object' && Object.hasOwn(v, k) ? v[k] : undefined;
  return v;
}

function readSettings(file: string): any {
  const v = readJson<any>(file);
  return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
}

/** a tool's value for `name` in one settings file (undefined: not set there) */
function offValue(spec: NonNullable<SkillSpec['off']>, file: string, name: string, skillFile?: string): SkillMode | undefined {
  if (spec.type === 'codex') {
    const entries = codexEntries(readText(file) ?? '');
    const hit = entries.filter((e) => (skillFile && e.path && samePath(e.path, skillFile)) || e.name === name).at(-1); // last match wins
    return hit ? (hit.enabled ? 'on' : 'off') : undefined;
  }
  const s = readSettings(file);
  if (!s) return undefined;
  const v = getAt(s, spec.key!);
  if (spec.type === 'list') return Array.isArray(v) && v.includes(name) ? 'off' : undefined;
  const x = v && typeof v === 'object' && Object.hasOwn(v, name) ? v[name] : undefined;
  if (x === undefined) return undefined;
  if (spec.value === 'off') return MODES.includes(x) ? x : undefined; // Claude Code skillOverrides
  return x === spec.value ? 'off' : 'on'; // OpenCode permission: deny = off, allow/ask = on
}

const samePath = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b) || realOr(a) === realOr(b);

/**
 * Rewrite a JSON settings file. Refuses a file that is not plain JSON (comments, trailing commas):
 * rewriting it would drop the user's comments. Keeps every other key, 2-space indent, file mode;
 * writes through a symlinked file instead of replacing the link.
 */
function editJson(file: string, change: (obj: any) => void): void {
  const raw = readText(file, 8 * 1024 * 1024);
  let obj: any = {};
  if (raw !== undefined && raw.trim()) {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new Error(`${file} is not plain JSON (it may have comments), so AI Recall won't rewrite it. Change the setting in the tool instead.`);
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${file} is not a JSON object`);
  }
  change(obj);
  writeText(file, JSON.stringify(obj, null, 2) + '\n');
}

/** Replace a settings file in one swap; a link (dotfile managers) is kept and its target replaced. */
function writeText(file: string, body: string): void {
  const exists = !!fs.lstatSync(file, { throwIfNoEntry: false });
  if (!exists) fs.mkdirSync(path.dirname(file), { recursive: true });
  replaceFile(file, body, exists ? undefined : 0o644);
}

/** set obj[a][b]… creating objects on the way; refuses to overwrite a non-object */
function objAt(obj: any, key: string): any {
  let v = obj;
  for (const k of key.split('.')) {
    if (v[k] === undefined) v[k] = {};
    if (!v[k] || typeof v[k] !== 'object' || Array.isArray(v[k])) throw new Error(`settings key ${key} is not an object`);
    v = v[k];
  }
  return v;
}

// Codex config.toml: [[skills.config]] path = "…/SKILL.md" (or name = "…"), enabled = false
interface CodexEntry {
  start: number;
  end: number;
  path?: string;
  name?: string;
  enabled: boolean;
}

function tomlString(v: string): string | undefined {
  const t = v.trim();
  if (t.startsWith("'")) return /^'([^']*)'/.exec(t)?.[1];
  if (t.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"/.exec(t);
    if (!m) return undefined;
    try {
      return JSON.parse(`"${m[1]}"`);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function codexEntries(text: string): CodexEntry[] {
  const lines = text.split('\n');
  const top = tomlTopLevel(lines); // a '[' inside a multi-line string or array is not a table edge
  const out: CodexEntry[] = [];
  let pos = 0;
  let cur: CodexEntry | undefined;
  for (const [i, line] of lines.entries()) {
    const len = line.length + 1;
    if (top[i] && /^\s*\[/.test(line)) {
      if (cur) out.push(cur);
      cur = /^\s*\[\[\s*skills\.config\s*\]\]\s*(#.*)?$/.test(line) ? { start: pos, end: pos + len, enabled: true } : undefined;
    } else if (cur) {
      cur.end = pos + len;
      const kv = top[i] ? /^\s*(path|name|enabled)\s*=\s*(.*)$/.exec(line) : null;
      if (kv?.[1] === 'enabled') cur.enabled = !/^false\b/.test(kv[2]!.trim());
      else if (kv) cur[kv[1] as 'path' | 'name'] = tomlString(kv[2]!);
    }
    pos += len;
  }
  if (cur) out.push(cur);
  return out;
}

function editCodex(file: string, skillFile: string, name: string, off: boolean): void {
  let text = readText(file, 8 * 1024 * 1024) ?? '';
  // drop our earlier entries for this skill, then add one when turning it off
  let removed = false;
  for (const e of codexEntries(text).reverse())
    if ((e.path && samePath(e.path, skillFile)) || (!e.path && e.name === name)) {
      text = text.slice(0, e.start) + text.slice(Math.min(e.end, text.length));
      removed = true;
    }
  if (removed) text = text.trim() ? text.replace(/\n\s*$/, '\n') : ''; // no blank tail where the entry was
  if (off) text = text.replace(/\n*$/, text.trim() ? '\n\n' : '') + `[[skills.config]]\npath = ${JSON.stringify(skillFile)}\nenabled = false\n`;
  writeText(file, text);
}

// ---------- inventory ----------

interface Root {
  dir: string;
  tools: Set<Tool>;
  scope: 'user' | 'project';
  projectPath?: string;
  commands: boolean;
}

function roots(projects: Project[]): Root[] {
  const byDir = new Map<string, Root>();
  const add = (dir: string, tool: Tool, scope: Root['scope'], projectPath: string | undefined, commands: boolean) => {
    const k = `${commands ? 'c' : 's'}:${dir}`;
    const r = byDir.get(k) ?? { dir, tools: new Set(), scope, projectPath, commands };
    r.tools.add(tool);
    byDir.set(k, r);
  };
  for (const [tool, info] of Object.entries(TOOLS)) {
    const sp = info.skills;
    if (!sp) continue;
    for (const u of sp.user) add(expand(u), tool, 'user', undefined, false);
    for (const u of sp.commands?.user ?? []) add(expand(u), tool, 'user', undefined, true);
    for (const p of projects) {
      if (!p.exists) continue;
      for (const r of sp.project) add(expand(r, p.path), tool, 'project', p.path, false);
      for (const r of sp.commands?.project ?? []) add(expand(r, p.path), tool, 'project', p.path, true);
    }
  }
  // a project's skills folder may be a link (from a cloned repo): only one that stays inside the project
  return [...byDir.values()].filter((r) => isDir(r.dir) && (r.scope === 'user' || staysIn(r.projectPath!, r.dir)));
}

/** tools worth showing: installed, or seen in your sessions */
function presentTools(projects: Project[]): Set<Tool> {
  const seen = new Set(projects.flatMap((p) => p.tools));
  return new Set(Object.keys(TOOLS).filter((t) => seen.has(t) || (TOOLS[t]!.start && onPath(TOOLS[t]!.start![0]!))));
}

const pluginName = (id: string) => id.split('@')[0]!;

/** Commands Claude Code runs from your settings: the status line and every hook, with ~ and $HOME expanded. */
export function settingsCommands(settings: any): { kind: string; cmd: string; via?: string }[] {
  const out: { kind: string; cmd: string; via?: string }[] = [];
  const norm = (c: string) => c.replace(/\$\{?HOME\}?|(^|[\s"'=])~(?=\/)/g, (m, pre) => (m.startsWith('$') ? HOME : `${pre ?? ''}${HOME}`));
  const add = (kind: string, raw: string) => {
    const cmd = norm(raw);
    out.push({ kind, cmd });
    // a wrapper script (e.g. ~/.claude/statusline.sh) that runs a skill's script: read it, one level deep
    for (const f of scriptsIn(cmd)) {
      const text = readText(f, 256 * 1024);
      if (text) out.push({ kind, cmd: norm(text), via: f });
    }
  };
  if (typeof settings?.statusLine?.command === 'string') add('statusLine', settings.statusLine.command);
  const hooks = settings?.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  for (const [event, groups] of Object.entries<any>(hooks))
    for (const g of Array.isArray(groups) ? groups.slice(0, 50) : [])
      for (const h of Array.isArray(g?.hooks) ? g.hooks.slice(0, 50) : []) if (typeof h?.command === 'string') add(event, h.command);
  return out;
}

/** Script files a command names: absolute paths inside your home folder to real, small, plain files. */
function scriptsIn(cmd: string): string[] {
  const found = new Set<string>();
  for (const m of cmd.matchAll(/"([^"]+)"|'([^']+)'|([^\s"';|&<>()`]+)/g)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? '';
    if (!path.isAbsolute(raw)) continue;
    const p = path.resolve(raw); // no ~/../../etc
    if (!p.startsWith(HOME + path.sep)) continue;
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (st?.isFile() && st.size <= 256 * 1024 && /(\.(sh|bash|zsh|py|js|mjs|cjs|ts)|[\\/][^.\\/]+)$/.test(p)) found.add(p);
    if (found.size >= 5) break;
  }
  return [...found];
}

export function skillInventory(all: Project[], project?: Project): SkillInventory {
  const scope = project ? [project] : all;
  const present = presentTools(all);
  const rows = new Map<string, SkillRow>(); // by real path, or origin:name
  const blank = (r: Partial<SkillRow> & Pick<SkillRow, 'name' | 'origin' | 'kind'>): SkillRow => ({
    id: '', tools: [], agent: 0, you: 0, usedBy: [], sessions: 0, offeredIn: 0, listTokens: 0, removable: false, flags: [], ...r,
  });
  const addTools = (row: SkillRow, tools: Iterable<Tool>) => {
    for (const t of tools) if (!row.tools.some((x) => x.tool === t)) row.tools.push({ tool: t, mode: 'on' });
  };

  // 1) skill folders and command files every tool reads
  for (const r of roots(project ? [project] : all)) {
    for (const entry of readdir(r.dir).slice(0, 2000)) {
      if (entry.startsWith('.')) continue;
      const full = path.join(r.dir, entry);
      let file: string, name: string | undefined, kind: SkillRow['kind'];
      if (r.commands) {
        if (!entry.endsWith('.md')) continue;
        file = full;
        kind = 'command';
        name = skillName(entry.slice(0, -3));
      } else {
        file = path.join(full, 'SKILL.md');
        if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
          // a link to a skill folder that was moved or deleted: every tool skips it
          const lst = fs.lstatSync(full, { throwIfNoEntry: false });
          const n = skillName(entry);
          if (n && lst?.isSymbolicLink() && !fs.statSync(full, { throwIfNoEntry: false })) {
            let target = '';
            try {
              target = fs.readlinkSync(full);
            } catch {}
            const key = `broken:${full}`;
            const row = rows.get(key) ?? blank({ name: n, origin: r.scope, kind: 'skill', path: full, projectPath: r.projectPath, mtime: lst.mtimeMs, removable: true, broken: true, flags: [{ kind: 'remove', text: `Broken link${target ? ` to ${tidy(path.resolve(r.dir, target))}` : ''}: the folder is gone, so tools skip it` }] });
            addTools(row, r.tools);
            rows.set(key, row);
          }
          continue;
        }
        kind = 'skill';
        name = skillName(entry);
      }
      // a project's skill or command linked out of the project is not read, listed or removable
      if (r.scope === 'project' && !staysIn(r.projectPath!, file)) continue;
      const meta = readMeta(file);
      name = meta.name && kind === 'skill' ? meta.name : name;
      if (!name) continue;
      const key = realOr(full);
      let row = rows.get(key);
      if (!row) {
        row = blank({ name, origin: r.scope, kind, path: full, projectPath: r.projectPath, description: meta.description, mtime: fs.statSync(file).mtimeMs, removable: true });
        if (meta.deprecated) row.flags.push({ kind: 'deprecated', text: `Marked deprecated by its author${meta.deprecated === 'yes' ? '' : ': ' + meta.deprecated}` });
      }
      addTools(row, r.tools);
      rows.set(key, row);
    }
  }

  // 2) Claude Code plugins, synced (claude.ai) skills
  const claudeSettings = readSettings(expand('~/.claude/settings.json')) ?? {};
  const installed = readJson<any>(expand('~/.claude/plugins/installed_plugins.json'))?.plugins;
  const pluginRoot = realOr(expand('~/.claude/plugins'));
  const catalog = pluginCatalog();
  const blocked = pluginBlocklist();
  for (const [id, list] of Object.entries<any>(installed && typeof installed === 'object' ? installed : {})) {
    if (!/^[A-Za-z0-9._-]{1,80}@[A-Za-z0-9._-]{1,80}$/.test(id)) continue;
    for (const inst of Array.isArray(list) ? list.slice(0, 10) : []) {
      const dir = typeof inst?.installPath === 'string' ? realOr(inst.installPath) : '';
      if (!dir.startsWith(pluginRoot + path.sep)) continue;
      const pScope = ['user', 'project', 'local'].includes(inst.scope) ? inst.scope : 'user';
      const projectPath = typeof inst.projectPath === 'string' ? inst.projectPath : undefined;
      if (project && projectPath && projectPath !== project.path) continue;
      const settingsFile = pScope === 'user' ? expand('~/.claude/settings.json') : projectPath ? path.join(projectPath, '.claude', pScope === 'local' ? 'settings.local.json' : 'settings.json') : '';
      const enabled = (pScope === 'user' ? claudeSettings : readSettings(settingsFile))?.enabledPlugins?.[id] !== false;
      const plugin = { id, scope: pScope, projectPath, enabled };
      const flags = pluginFlags(id, inst, pScope, catalog, blocked);
      const installedAt = Date.parse(inst.installedAt);
      const version = typeof inst.version === 'string' ? oneLine(clean(inst.version), 40) : undefined;
      const manifest = readJson<any>(path.join(dir, '.claude-plugin', 'plugin.json')) ?? {};
      const has = (f: string) => fs.existsSync(path.join(dir, f));
      const pluginParts = [
        (manifest.hooks || has(path.join('hooks', 'hooks.json'))) && 'hooks',
        (manifest.mcpServers || has('.mcp.json')) && 'MCP servers',
        (manifest.agents || has('agents')) && 'agents',
        (manifest.lspServers || has('.lsp.json')) && 'LSP servers',
      ].filter((x): x is string => !!x);
      const add = (name: string | undefined, kind: SkillRow['kind'], file: string, at: string, meta: ReturnType<typeof readMeta>) => {
        if (!name) return;
        const full = `${pluginName(id)}:${name}`;
        if (!skillName(full)) return;
        const own: SkillFlag[] = meta.deprecated ? [{ kind: 'deprecated', text: `Marked deprecated by its author${meta.deprecated === 'yes' ? '' : ': ' + meta.deprecated}` }] : [];
        rows.set(
          `plugin:${id}:${full}`,
          blank({
            name: full, origin: 'plugin', kind, path: at, plugin, description: meta.description, mtime: fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs, removable: true, tools: [{ tool: 'claude', mode: 'on' }],
            installedAt: Number.isFinite(installedAt) ? installedAt : undefined, version, source: `${id.split('@')[1]} marketplace`, flags: [...flags.map((f) => ({ ...f })), ...own], pluginParts,
          }),
        );
      };
      for (const d of readdir(path.join(dir, 'skills')).slice(0, 500)) {
        const f = path.join(dir, 'skills', d, 'SKILL.md');
        if (!fs.statSync(f, { throwIfNoEntry: false })?.isFile()) continue;
        const m = readMeta(f);
        add(m.name ?? skillName(d), 'skill', f, path.join(dir, 'skills', d), m);
      }
      for (const f of readdir(path.join(dir, 'commands')).slice(0, 500))
        if (f.endsWith('.md')) add(skillName(f.slice(0, -3)), 'command', path.join(dir, 'commands', f), path.join(dir, 'commands', f), readMeta(path.join(dir, 'commands', f)));
    }
  }
  const synced = expand('~/.claude/skills/synced');
  for (const acct of readdir(synced).slice(0, 20)) {
    const man = readJson<any>(path.join(synced, acct, 'manifest.json'));
    for (const sk of Array.isArray(man?.skills) ? man.skills.slice(0, 500) : []) {
      const n = skillName(sk?.name);
      if (!n) continue;
      const name = `anthropic-skills:${n}`;
      rows.set(`synced:${name}`, blank({ name, origin: 'synced', kind: 'skill', path: path.join(synced, acct, n), description: typeof sk.description === 'string' ? oneLine(redact(clean(sk.description)), 400) : undefined, tools: [{ tool: 'claude', mode: 'on' }] }));
    }
  }
  // a skill folder that is itself a plugin (e.g. ~/.claude/skills/huddle) lists its commands as huddle:<command>
  const byName = new Map<string, SkillRow[]>();
  const index = (r: SkillRow) => byName.set(r.name, [...(byName.get(r.name) ?? []), r]);
  for (const r of rows.values()) if (!r.broken) index(r);

  // 3) usage from sessions in scope; Claude's offered lists add built-in skills.
  // A name can exist in several folders: credit the ones this session's tool reads, in its project.
  const matching = (rows: SkillRow[], tool: Tool, projectPath: string) => {
    const here = rows.filter((r) => !r.projectPath || r.projectPath === projectPath);
    const byTool = here.filter((r) => r.tools.some((t) => t.tool === tool));
    return byTool.length ? byTool : here;
  };
  for (const p of scope)
    for (const s of p.sessions) {
      const sk = s.skills;
      if (!sk) continue;
      for (const n of sk.names ?? []) {
        let hit = byName.get(n) && matching(byName.get(n)!, s.tool, p.path);
        if (!hit?.length) hit = undefined;
        if (!hit) {
          const [head, ...rest] = n.split(':');
          const parent = rest.length ? byName.get(head!)?.find((r) => r.origin === 'user' || r.origin === 'project') : undefined;
          const r = blank({
            name: n,
            origin: parent ? parent.origin : 'built-in',
            kind: parent ? 'command' : 'skill',
            path: parent?.path,
            projectPath: parent?.projectPath,
            description: listedSkillDescriptions.get(n),
            tools: [{ tool: 'claude', mode: 'on' }],
          });
          rows.set(`listed:${n}`, r);
          index(r);
          hit = [r];
        }
        for (const r of hit) r.offeredIn++;
      }
      for (const [n, u] of Object.entries(sk.used ?? {})) {
        let hit = byName.get(n) && matching(byName.get(n)!, s.tool, p.path);
        if (!hit?.length) {
          const r = blank({ name: n, origin: 'missing', kind: 'skill', tools: [] });
          rows.set(`missing:${n}`, r);
          index(r);
          hit = [r];
        }
        for (const r of hit) {
          r.agent += u.agent;
          r.you += u.you;
          r.sessions++;
          if ((u.last ?? 0) > (r.lastUsed ?? 0)) r.lastUsed = u.last;
          if (!r.usedBy.includes(s.tool)) r.usedBy.push(s.tool);
        }
      }
    }

  // 3b) /commands you typed, from Claude Code's prompt history: it outlives the transcripts
  // Claude Code deletes. Prompts from a session counted above are skipped (same session id).
  let typedSince: number | undefined;
  const typedIn = new Map<SkillRow, Set<string>>();
  for (const p of scope) {
    if (!p.typed) continue;
    if (!typedSince || p.typed.since < typedSince) typedSince = p.typed.since;
    const counted = new Set(p.sessions.filter((s) => s.tool === 'claude').map((s) => s.id));
    const within = (ts: number) => p.sessions.some((s) => s.tool === 'claude' && s.start && s.end && ts >= s.start && ts <= s.end);
    for (const c of p.typed.list) {
      if (c.sid ? counted.has(c.sid) : within(c.ts)) continue;
      // a skill or command by that name that Claude reads; `/review` also matches one plugin's `x:review`
      const claudeRows = (rs: SkillRow[] | undefined) => (rs ?? []).filter((r) => r.tools.some((t) => t.tool === 'claude') && (!r.projectPath || r.projectPath === p.path));
      let hit = claudeRows(byName.get(c.name));
      if (!hit.length) {
        const ends = [...byName.keys()].filter((n) => n.endsWith(':' + c.name));
        if (ends.length === 1) hit = claudeRows(byName.get(ends[0]!));
      }
      for (const r of hit) {
        r.you++;
        if (c.ts > (r.lastUsed ?? 0)) r.lastUsed = c.ts;
        if (!r.usedBy.includes('claude')) r.usedBy.push('claude');
        const set = typedIn.get(r) ?? new Set<string>();
        set.add(c.sid ?? `${p.path}\0${day(c.ts)}`);
        typedIn.set(r, set);
      }
    }
  }
  for (const [r, set] of typedIn) r.sessions += set.size;

  // 3c) in use without a skill load: plugin hooks run in every session, a plugin's MCP tools get
  // called, your status line or hooks run a script from a skill folder (caveman, huddle, …)
  const mcpSessions = new Map<string, number>();
  for (const p of scope)
    for (const s of p.sessions)
      for (const name of new Set(Object.keys(s.topTools ?? {}).filter((t) => t.startsWith('mcp__plugin_')).map((t) => t.slice(12))))
        mcpSessions.set(name, (mcpSessions.get(name) ?? 0) + 1);
  const settingsRuns = settingsCommands(claudeSettings);
  for (const r of rows.values()) {
    if (r.plugin?.enabled) {
      const n = pluginName(r.plugin.id);
      const mcp = [...mcpSessions].filter(([t]) => t.startsWith(n + '_')).reduce((m, [, c]) => Math.max(m, c), 0);
      if (r.pluginParts?.includes('hooks')) r.active = "Its plugin's hooks run in every Claude Code session";
      else if (mcp) r.active = `Its plugin's MCP tools were called in ${mcp} session${mcp === 1 ? '' : 's'}`;
    } else if ((r.origin === 'user' || r.origin === 'project') && r.path) {
      const root = /^(.*?[\\/]skills[\\/][^\\/]+)/.exec(r.path)?.[1] ?? r.path;
      const hit = settingsRuns.find((c) => c.cmd.includes(root + '/') || c.cmd.includes(root + '\\') || c.cmd.endsWith(root));
      const via = hit?.via ? ` (through ${tidy(hit.via)})` : '';
      if (hit) r.active = hit.kind === 'statusLine' ? `Your Claude Code status line${via} runs a script from its folder` : `Your ${hit.kind} hook in ~/.claude/settings.json${via} runs a script from its folder`;
    }
  }

  // 4) each tool's current setting for each skill
  const out = [...rows.entries()].map(([k, r]) => {
    r.id = rowId(r.origin, k, r.projectPath);
    r.tools = r.tools.filter((t) => present.has(t.tool) || r.usedBy.includes(t.tool));
    for (const t of r.tools) Object.assign(t, toolState(t.tool, r, project));
    if (!r.description && listedSkillDescriptions.has(r.name)) r.description = listedSkillDescriptions.get(r.name);
    const claude = r.tools.find((t) => t.tool === 'claude');
    const desc = listedSkillDescriptions.get(r.name) ?? r.description ?? '';
    r.listTokens = !claude || r.plugin?.enabled === false ? 0 : claude.mode === 'on' ? Math.ceil((r.name.length + Math.min(desc.length, 1024) + 4) / 4) : claude.mode === 'name-only' ? Math.ceil((r.name.length + 4) / 4) : 0;
    if (r.origin === 'missing' || r.origin === 'built-in' || r.origin === 'synced') r.removable = false;
    if ((r.origin === 'user' || r.origin === 'project') && r.kind === 'command' && r.name.includes(':') && !r.path?.endsWith('.md')) r.removable = false; // part of a plugin folder
    if (r.broken) r.listTokens = 0;
    return r;
  });

  // 5) what is worth doing: updates, deprecated, removal candidates
  let since: number | undefined;
  let sessionCount = 0;
  for (const p of scope)
    for (const s of p.sessions) {
      sessionCount++;
      if (s.start && (!since || s.start < since)) since = s.start;
    }
  const now = Date.now();
  const thin = sessionCount < MIN_SESSIONS;
  const extras = (r: SkillRow) => (r.pluginParts?.length ? `. Its plugin also has ${r.pluginParts.join(', ').replace(/, ([^,]*)$/, ' and $1')}, which these counts don't see` : '');
  const checkouts = new Map<string, Checkout | null>();
  for (const r of out) {
    if (r.origin === 'user' && r.path && !r.broken) {
      const c = gitCheckout(r.path, checkouts);
      if (c) {
        r.source = `git ${tidy(c.repo)}`;
        if (c.behind && validPath(c.repo))
          r.flags.push({ kind: 'update', text: `${c.behind} new commit${c.behind === 1 ? '' : 's'} upstream${c.fetched ? ` (as of the last fetch, ${day(c.fetched)})` : ''}`, cmd: `git -C ${quoteArg(c.repo)} pull --ff-only` });
      }
    }
    if ((r.origin === 'user' || r.origin === 'project') && r.kind === 'command' && r.path?.endsWith('.md') && r.tools.some((t) => t.tool === 'claude'))
      r.flags.push({ kind: 'deprecated', text: 'Old command file: Claude Code loads it as a legacy command; skills (skills/<name>/SKILL.md) replace commands' });
    if (r.broken || !(r.removable || r.plugin) || r.origin === 'missing') continue;
    const busy = !!r.active; // runs every session: not unused, whatever the skill counts say
    const added = r.installedAt ?? r.mtime;
    if (!r.tools.length && !r.sessions && !r.plugin) r.flags.push({ kind: 'remove', text: 'No installed tool reads this folder' });
    else if (r.plugin && !r.plugin.enabled) r.flags.push({ kind: 'remove', text: 'Its plugin is turned off' });
    else if (r.tools.length && r.tools.every((t) => t.mode === 'off')) r.flags.push({ kind: 'remove', text: 'Turned off in every tool that reads it' });
    else if (!busy && !thin && !r.sessions && (!added || now - added > UNUSED_DAYS * DAY))
      r.flags.push({
        kind: 'remove',
        text: `${added && since && added > since ? `Never used since it was added on ${day(added)}` : `Never used in the ${sessionCount} session${sessionCount === 1 ? '' : 's'}${since ? ` since ${day(since)}` : ''}`}${r.offeredIn ? `, though ${r.offeredIn} offered it` : ''}${extras(r)}`,
      });
    else if (!busy && r.lastUsed && now - r.lastUsed > STALE_DAYS * DAY) r.flags.push({ kind: 'remove', text: `Not used since ${day(r.lastUsed)}${extras(r)}` });
  }
  // the same skill name in two of your folders that one tool reads: it loads only one of them
  const mine = new Map<string, SkillRow[]>();
  for (const r of out) if (r.origin === 'user' && !r.broken) mine.set(r.name, [...(mine.get(r.name) ?? []), r]);
  // A copy is only redundant when every tool that reads it also reads the other copy: removing it
  // loses nothing. A copy some tool reads alone (~/.claude/skills for Claude Code) is never suggested.
  // Same readers on both: suggest the less used one, so one copy always stays.
  for (const group of mine.values())
    for (const r of group) {
      const readers = r.tools.map((t) => t.tool);
      if (!readers.length) continue;
      for (const o of group) {
        if (o === r) continue;
        const theirs = new Set(o.tools.map((t) => t.tool));
        if (!readers.every((t) => theirs.has(t))) continue;
        if (theirs.size === readers.length && (r.sessions > o.sessions || (r.sessions === o.sessions && (r.path ?? '') < (o.path ?? '')))) continue;
        const labels = readers.map((t) => TOOLS[t]?.label ?? t);
        const list = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}` : labels[0];
        r.flags.push({ kind: 'remove', text: `Duplicate of ${tidy(o.path ?? o.name)}: ${list} ${labels.length === 1 ? 'reads' : 'read'} both copies, and no tool reads only this one` });
        break;
      }
    }

  out.sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0) || b.offeredIn - a.offeredIn || a.name.localeCompare(b.name));
  const toolList = Object.entries(TOOLS)
    .filter(([, i]) => i.skills)
    .map(([id, i]) => ({ id, label: i.label, toggle: !!i.skills!.off, present: present.has(id) }));
  return { skills: out, tools: toolList, claudeOnPath: onPath('claude'), sessions: sessionCount, since, typedSince, thin };
}

/** settings files a tool reads for a skill's on/off, nearest first */
function settingsFiles(tool: Tool, project?: Project): { scope: 'user' | 'project'; file: string }[] {
  const off = TOOLS[tool]?.skills?.off;
  if (!off) return [];
  const out: { scope: 'user' | 'project'; file: string }[] = [];
  if (project && off.project) out.push({ scope: 'project', file: expand(off.project, project.path) });
  if (off.user) out.push({ scope: 'user', file: expand(off.user) });
  return out;
}

function toolState(tool: Tool, r: SkillRow, project?: Project): Omit<ToolSkillState, 'tool'> {
  const off = TOOLS[tool]?.skills?.off;
  if (!off || r.origin === 'missing') return { mode: 'on' };
  const proj = project ?? (r.projectPath ? ({ path: r.projectPath } as Project) : undefined);
  const files = settingsFiles(tool, proj);
  const skillFile = r.kind === 'skill' && r.path && r.origin !== 'plugin' ? path.join(r.path, 'SKILL.md') : undefined;
  if (off.type === 'codex' && !skillFile) return { mode: 'on' };
  // a project settings file that is a link out of the project is not read (setSkillMode refuses to write it)
  for (const f of files.filter((x) => x.scope !== 'project' || (proj && staysIn(proj.path, x.file)))) {
    const v = offValue(off, f.file, r.name, skillFile);
    if (v !== undefined) return { mode: v, from: f.scope, writes: files[0]!.scope };
  }
  return { mode: 'on', writes: files[0]?.scope };
}

// ---------- changes ----------

export interface ChangeResult {
  message: string;
  files: string[];
}

export function setSkillMode(inv: SkillInventory, id: string, tool: Tool, mode: SkillMode, project?: Project): ChangeResult {
  return withWriteLock('changing a skill setting', () => setSkillModeUnlocked(inv, id, tool, mode, project));
}

/** Turn a skill on/off (Claude Code: any of its four modes) for one tool. */
function setSkillModeUnlocked(inv: SkillInventory, id: string, tool: Tool, mode: SkillMode, project?: Project): ChangeResult {
  const r = inv.skills.find((x) => x.id === id);
  if (!r) throw new Error('unknown skill');
  const t = r.tools.find((x) => x.tool === tool);
  const off = TOOLS[tool]?.skills?.off;
  if (!t || !off) throw new Error(`${TOOLS[tool]?.label ?? tool} has no setting for this skill`);
  if (!MODES.includes(mode) || (mode !== 'on' && mode !== 'off' && off.value !== 'off')) throw new Error('bad mode');
  const files = settingsFiles(tool, project ?? (r.projectPath ? ({ path: r.projectPath } as Project) : undefined));
  if (!files.length) throw new Error('no settings file for this skill');
  const skillFile = r.path ? path.join(r.path, 'SKILL.md') : '';
  const changed: string[] = [];
  // a project file that is a link out of the project is neither read nor written
  const root = project?.path ?? r.projectPath;
  const escapes = (f: { scope: string; file: string }) => f.scope === 'project' && (!root || !staysIn(root, f.file));
  const refuse = (f: { file: string }) => new Error(`${tidy(f.file)} leads out of the project folder (a link), so AI Recall won't write it. Change the setting in the tool instead.`);
  if (mode !== 'on' && escapes(files[0]!)) throw refuse(files[0]!);
  if (mode === 'on') for (const f of files) if (escapes(f)) throw refuse(f);
  // on = remove every override that hides it; anything else is written to the nearest file
  const targets = mode === 'on' ? files.filter((f) => offValue(off, f.file, r.name, skillFile || undefined) !== undefined) : [files[0]!];
  for (const f of targets) {
    if (off.type === 'codex') {
      if (!skillFile) throw new Error('Codex turns skills off by their SKILL.md path; this skill has none');
      editCodex(f.file, skillFile, r.name, mode === 'off');
    } else if (off.type === 'list')
      editJson(f.file, (obj) => {
        const keys = off.key!.split('.');
        const holder = keys.length > 1 ? objAt(obj, keys.slice(0, -1).join('.')) : obj;
        const last = keys.at(-1)!;
        const cur = holder[last];
        if (cur !== undefined && !Array.isArray(cur)) throw new Error(`settings key ${off.key} is not a list`);
        const list: unknown[] = cur ?? [];
        holder[last] = mode === 'on' ? list.filter((x) => x !== r.name) : list.includes(r.name) ? list : [...list, r.name];
      });
    else
      editJson(f.file, (obj) => {
        const m = objAt(obj, off.key!);
        if (mode === 'on') delete m[r.name];
        else m[r.name] = off.value === 'off' ? mode : off.value;
      });
    changed.push(f.file);
  }
  const label = TOOLS[tool]!.label;
  return {
    files: changed,
    message: changed.length ? `${label}: ${r.name} ${mode === 'on' ? 'on' : mode === 'off' ? 'off' : mode} (${changed.map(tidy).join(', ')}). Applies to new ${label} sessions.` : `${label}: ${r.name} was already on`,
  };
}

const tidy = (p: string) => (p.startsWith(HOME + path.sep) ? '~' + p.slice(HOME.length) : p);

/** Run `claude plugin …` (enable/disable/uninstall) for a plugin in the inventory. */
export function pluginCommand(inv: SkillInventory, pluginId: string, action: 'enable' | 'disable' | 'uninstall'): Promise<ChangeResult> {
  return withWriteLockAsync(`running claude plugin ${action}`, () => pluginCommandUnlocked(inv, pluginId, action));
}

function pluginCommandUnlocked(inv: SkillInventory, pluginId: string, action: 'enable' | 'disable' | 'uninstall'): Promise<ChangeResult> {
  const r = inv.skills.find((x) => x.plugin?.id === pluginId);
  if (!r?.plugin) return Promise.reject(new Error('unknown plugin'));
  if (!inv.claudeOnPath) return Promise.reject(new Error('claude is not on PATH'));
  const argv = ['claude', 'plugin', action, pluginId, '--scope', r.plugin.scope];
  const cwd = r.plugin.projectPath && isDir(r.plugin.projectPath) ? r.plugin.projectPath : HOME;
  return new Promise((resolve, reject) => {
    const done = (err: Error | null, stdout: string, stderr: string) => {
      const said = oneLine(redact(clean(`${stdout}\n${stderr}`)), 300);
      if (err) return reject(new Error(`claude plugin ${action} failed${said ? ': ' + said : ''}`));
      resolve({ files: [], message: `Plugin ${pluginId}: ${action === 'uninstall' ? 'uninstalled' : action + 'd'}. Applies to new Claude Code sessions.` });
    };
    const opts = { cwd, timeout: 120_000, windowsHide: true, maxBuffer: 1024 * 1024 };
    if (process.platform === 'win32') {
      const line = windowsLine(argv);
      if (!line) return reject(new Error('refusing that plugin id'));
      execFile('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...opts, windowsVerbatimArguments: true }, (e, o, x) => done(e, String(o), String(x)));
    } else execFile(argv[0]!, argv.slice(1), opts, (e, o, x) => done(e, String(o), String(x)));
  });
}

export function removeSkill(inv: SkillInventory, id: string): ChangeResult {
  return withWriteLock('removing a skill', () => removeSkillUnlocked(inv, id));
}

/**
 * Remove a skill folder (or command file) you or a project added: it is moved to
 * ~/.airecall/removed-skills/<time>-<name>/, with a note of where it came from, so it can be put back.
 */
function removeSkillUnlocked(inv: SkillInventory, id: string): ChangeResult {
  const r = inv.skills.find((x) => x.id === id);
  if (!r || !r.removable || !r.path || (r.origin !== 'user' && r.origin !== 'project')) throw new Error('this skill cannot be removed here');
  const src = r.path;
  const lst = fs.lstatSync(src, { throwIfNoEntry: false });
  if (!lst) throw new Error('it is already gone');
  // only an entry directly inside a skills/commands folder a tool reads
  const parentOk = Object.values(TOOLS).some((t) => {
    const sp = t.skills;
    if (!sp) return false;
    const dirs = [...sp.user, ...(sp.commands?.user ?? [])].map((u) => expand(u));
    if (r.projectPath) dirs.push(...[...sp.project, ...(sp.commands?.project ?? [])].map((p) => expand(p, r.projectPath!)));
    return dirs.some((d) => samePath(d, path.dirname(src)));
  });
  if (!parentOk) throw new Error('refusing: not inside a skills folder');
  // a project's folder may be a link out of the project: never move what it points to
  if (r.origin === 'project' && (!r.projectPath || !staysIn(r.projectPath, path.dirname(src)))) throw new Error('refusing: this folder leads out of the project');
  const bin = summariesDir('removed-skills');
  if (!bin) throw new Error('cannot use ~/.airecall/removed-skills');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  const dest = path.join(bin, `${stamp}-${r.name.replace(/[^A-Za-z0-9._-]/g, '_')}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(dest, { mode: 0o700 });
  const target = path.join(dest, path.basename(src));
  try {
    fs.renameSync(src, target);
  } catch (e: any) {
    if (e?.code !== 'EXDEV') throw e;
    fs.cpSync(src, target, { recursive: true, verbatimSymlinks: true, errorOnExist: true });
    fs.rmSync(src, { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(dest, 'RESTORE.txt'), `Removed by AI Recall on ${new Date().toISOString()}.\nTo restore, move ${path.basename(src)} back to:\n${path.dirname(src)}\n`);
  const shared = r.tools.map((t) => TOOLS[t.tool]?.label).filter(Boolean);
  return { files: [src], message: `Removed ${r.name}${shared.length > 1 ? ` (it was read by ${shared.join(', ')})` : ''}. Moved to ${tidy(target)}.` };
}

/** Where a skill lives on disk (for "Folder"). */
export function skillPath(inv: SkillInventory, id: string): string | undefined {
  return inv.skills.find((x) => x.id === id)?.path;
}
