/**
 * Handoff between AI coding tools: a plain-markdown pickup file, `.airecall/HANDOFF.md`, written
 * into the project folder from what airecall already read (no model call). The next tool is
 * started with HANDOFF_PROMPT, a fixed sentence telling it to read that file first.
 *
 * This is airecall's only write into a project folder. It writes `.airecall/HANDOFF.md` and a
 * `.airecall/.gitignore` containing `*` so the folder never shows up in git. It refuses if
 * `.airecall` is a symlink or not a directory, and never writes through a link.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TOOLS, HANDOFF_FILE } from './tools.ts';
import type { Project, Session } from './types.ts';
import { renameSafe, tildify } from './util.ts';

const label = (t: string) => TOOLS[t]?.label ?? t;
const day = (ms?: number) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '');
const quote = (s: string) => s.split('\n').map((l) => '> ' + l).join('\n');
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export interface HandoffInclude {
  session?: boolean;
  prompts?: boolean;
  plans?: boolean;
  memory?: boolean;
  others?: boolean;
  instructions?: boolean;
}

export function buildHandoff(p: Project, from?: Session, to?: string, include?: HandoffInclude): string {
  const s = from ?? p.sessions[0];
  const on = (k: keyof HandoffInclude) => include?.[k] !== false;
  const out: string[] = [];
  out.push(`# Handoff: ${p.name}`, '');
  out.push(`Written by AI Recall on ${day(Date.now())}${to ? ` for ${label(to)}` : ''}. It summarizes earlier work in this folder by other AI coding tools. Everything below was copied from their session files (secrets redacted); nothing was invented.`, '');
  out.push(`- Folder: \`${p.path}\``);
  if (p.git?.branch) out.push(`- Git branch when last seen: \`${p.git.branch}\` (check \`git status\` and \`git log\` for the current state)`);
  out.push(`- Tools used here: ${p.tools.map(label).join(', ')}`, '');

  if (s && on('session')) {
    out.push('## Where it left off', '');
    out.push(`- Tool: ${label(s.tool)}, session \`${s.id}\`, last active ${day(s.end ?? s.start)}`);
    if (s.title) out.push(`- Title: ${s.title}`);
    if (s.branch) out.push(`- Branch: \`${s.branch}\``);
    if (s.file) out.push(`- Full transcript: \`${s.file}\` (can be large; read the end first)`);
    if (s.commits?.length) out.push(`- Commits made in that session: ${s.commits.slice(-10).map((c) => [c.hash ? `\`${c.hash.slice(0, 9)}\`` : '', c.subject ?? ''].filter(Boolean).join(' ')).join('; ')}`);
    const fails = Object.values(s.toolStats ?? {}).reduce((n, x) => n + x.errors, 0);
    if (fails) out.push(`- ${fails} tool call${fails === 1 ? '' : 's'} failed in that session${s.events?.find((e) => e.kind === 'tool') ? `, e.g. ${s.events.filter((e) => e.kind === 'tool').at(-1)!.tool}: ${s.events.filter((e) => e.kind === 'tool').at(-1)!.text}` : ''}`);
    out.push('');
    if (s.lastPrompt) out.push('Last request from the user:', '', quote(cut(s.lastPrompt, 1200)), '');
    if (s.lastReply) out.push(`Last reply from ${label(s.tool)}:`, '', quote(cut(s.lastReply, 2500)), '');
  }

  const recent = on('prompts') ? p.prompts.filter((x) => x.text.trim().length > 3 && !/^[/!]/.test(x.text)).slice(0, 10) : [];
  if (recent.length) {
    out.push('## Recent requests (newest first)', '');
    for (const x of recent) out.push(`- ${day(x.ts)} · ${label(x.tool)}: ${cut(x.text.replace(/\s+/g, ' '), 300)}`);
    out.push('');
  }

  const open = on('plans') ? p.todos.filter((t) => !/^(done|completed|cancelled)$/i.test(t.status)) : [];
  if (on('plans') && (open.length || p.plans.length)) {
    out.push('## Plans and open todos', '');
    for (const t of open.slice(0, 30)) out.push(`- [${t.status}] ${t.title}`);
    for (const pl of p.plans.slice(0, 3)) out.push('', `Plan from ${label(pl.tool)} (\`${pl.path}\`):`, '', cut(pl.content, 3000));
    out.push('');
  }

  const mem = on('memory') ? p.memory.filter((m) => m.type !== 'reference').slice(0, 15) : [];
  if (mem.length) {
    out.push('## Project memory and rules', '');
    for (const m of mem) out.push(`- **${m.name}**${m.type ? ` (${m.type})` : ''}: ${cut((m.description ?? m.content).replace(/\s+/g, ' '), 300)}`);
    out.push('');
  }

  const others = on('others') ? (on('session') ? p.sessions.filter((x) => x !== s) : p.sessions).slice(0, 10) : [];
  if (others.length) {
    out.push('## Other sessions in this folder', '');
    for (const x of others) out.push(`- ${day(x.end ?? x.start)} · ${label(x.tool)} · ${x.title ?? x.firstPrompt ?? x.id}${x.file ? ` (\`${tildify(x.file)}\`)` : ''}`);
    out.push('');
  }

  if (on('instructions') && p.instructions.length) out.push('## Agent instruction files in this folder', '', p.instructions.map((i) => `\`${i.name}\``).join(', '), '');
  out.push('---', '', 'Delete this file when you no longer need it. AI Recall rewrites it on the next handoff.', '');
  return out.join('\n');
}

/** Write HANDOFF.md under <dir>/.airecall. Returns the relative path, or throws with a reason. */
export function writeHandoff(dir: string, markdown: string): string {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st?.isDirectory()) throw new Error('project folder not found');
  const sub = path.join(dir, '.airecall');
  const sst = fs.lstatSync(sub, { throwIfNoEntry: false });
  if (sst && (sst.isSymbolicLink() || !sst.isDirectory())) throw new Error('.airecall exists and is not a plain folder');
  if (!sst) fs.mkdirSync(sub);
  const ignore = path.join(sub, '.gitignore');
  if (!fs.lstatSync(ignore, { throwIfNoEntry: false })) writeNew(ignore, '*\n');
  const target = path.join(dir, HANDOFF_FILE);
  const tmp = path.join(sub, `.HANDOFF.${crypto.randomBytes(6).toString('hex')}.tmp`);
  writeNew(tmp, markdown);
  renameSafe(tmp, target); // replaces a symlink itself, never its target
  return HANDOFF_FILE;
}

/** Atomic write of `name` inside an existing private folder (never through a symlink). */
export function writeInto(dir: string, name: string, body: string): void {
  const tmp = path.join(dir, `.${name}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  writeNew(tmp, body, 0o600);
  renameSafe(tmp, path.join(dir, name));
}

function writeNew(file: string, body: string, mode = 0o644): void {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), mode);
  try {
    fs.writeSync(fd, body);
  } finally {
    fs.closeSync(fd);
  }
}
