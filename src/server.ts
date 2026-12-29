import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resumeArgv, resumeCommand, validPath, validSessionId } from './resume.ts';
import { buildHandoff, writeHandoff } from './handoff.ts';
import { HANDOFF_PROMPT, TOOLS, isTool, onPath, startArgv } from './tools.ts';
import { ASK_PROMPT, buildHistory, corpusInRange, historyMarkdown, makeRange, questionFile, summaryPrompt } from './history.ts';
import { BusyError, loadSettings, saveSettings, summariesDir } from './store.ts';
import { openTerminal, pickTerminal, terminalApps, TerminalLaunchError } from './terminal.ts';
import { computeHealth, parseBudgets } from './health.ts';
import { buildTrace, canTrace } from './trace.ts';
import { writeInto } from './handoff.ts';
import { clean } from './util.ts';
import { readProjectFile, scanAll, scanQueue, type ScanResult } from './scan.ts';
import { search } from './search.ts';
import { effectRows, effectVerdict, memoryReport } from './memory.ts';
import { listMoves, planMove, resolveTarget, runMove, suggestNewHome, undoMove } from './move.ts';
import { canDeleteSession, cleanableTools, listCleans, planClean, purgeClean, runClean, undoClean } from './clean.ts';
import { archiveDir, archiveFromBin, archiveSessions, archivedMarkdown, defaultArchiveDir, deleteArchived, gitWarning, itemDir, listArchive, setArchiveDir, unarchive } from './archive.ts';
import { pluginCommand, removeSkill, setSkillMode, skillInventory, skillPath, type SkillMode } from './skills.ts';
import { bestCost, computeStats, sessionCost } from './stats.ts';
import type { Project, Tool } from './types.ts';
import { dict, tildify } from './util.ts';
import { version } from './version.ts';

const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
// Bind AND advertise the IPv4 literal: opening "localhost" lets another user squat on [::1]:PORT.
const HOST = '127.0.0.1';
const MAX_BODY = 16 * 1024;
/** POST /api/clean lists up to 20 000 item keys */
const CLEAN_BODY = 1024 * 1024;

let cache: ScanResult | undefined;
const scanOnce = scanQueue(scanAll);

async function getScan(force = false): Promise<ScanResult> {
  if (cache && !force && Date.now() - cache.scannedAt < 30_000) return cache;
  const scan = await scanOnce(force);
  if (!cache || scan.scannedAt >= cache.scannedAt) cache = scan;
  return scan;
}

/**
 * Notices that the picker's tab is gone: no request for `goneMs`. Time the computer slept doesn't count,
 * because the tab could not ping either; it shows as a gap between two checks.
 */
export function tabWatch(goneMs: number, checkMs: number) {
  let lastPing = 0;
  let lastCheck = 0;
  return {
    ping(now = Date.now()) {
      lastPing = now;
    },
    gone(now = Date.now()): boolean {
      const gap = lastCheck ? now - lastCheck : 0;
      lastCheck = now;
      if (lastPing && gap > checkMs * 4) lastPing = Math.min(now, lastPing + gap);
      return lastPing > 0 && now - lastPing > goneMs;
    },
  };
}

/** List view: drop heavy fields. */
function summary(p: Project) {
  const { memory, prompts, plans, sessions, typed, ...rest } = p;
  void typed;
  const memoryTypes = dict<number>();
  for (const m of memory) memoryTypes[m.type ?? 'other'] = (memoryTypes[m.type ?? 'other'] ?? 0) + 1;
  return {
    ...rest,
    display: tildify(p.path),
    memoryCount: memory.length,
    memoryTypes,
    running: sessions.some((s) => s.running),
    headline:
      sessions.find((s) => s.title && s.title !== '(running now)')?.title ??
      memory.find((m) => m.type === 'project' && m.description)?.description ??
      prompts.find((x) => !/^[/!]/.test(x.text) && x.text.trim().split(/\s+/).length >= 4)?.text ??
      '',
    lastPrompt: prompts[0]?.text,
  };
}

/** Detail view: add the server-built resume command per session (the UI never builds shell text). */
function detail(p: Project, projects: Project[] = []) {
  return {
    ...p,
    display: tildify(p.path),
    // events/turnMs feed `airecall health`; the page only needs the counts
    sessions: p.sessions.map(({ events, turnMs, memoryUse, outcome, ...s }) => ({
      ...s,
      // the offered-skill names are long; the Skills tab gets them aggregated from /api/skills
      skills: s.skills && { ...s.skills, names: undefined },
      // recorded by the agent when it logged a current total, else API-price estimate
      cost: bestCost(sessionCost(s)) || undefined,
      failures: events?.filter((e) => e.kind === 'tool' || e.kind === 'api').length || undefined,
      traceable: canTrace(s) || undefined,
      canDelete: canDeleteSession(s),
      resume: p.exists && !s.archived && s.tool !== 'vscode-copilot' ? resumeCommand(p.path, s.tool, s.id) : undefined,
    })),
    resume: p.exists ? resumeCommand(p.path, 'claude') : undefined,
    // folder gone: where it probably went, for Recover
    suggest: p.exists ? undefined : suggestNewHome(projects, p).map((x) => ({ path: x, shown: tildify(x) })),
  };
}

export interface ServerOptions {
  port: number; // 0 = any free port
  open: boolean;
  /** Pick mode: first project chosen in the UI is returned and the server shuts down. */
  pick?: boolean;
  /** Explicit go --print / --path selections must return to the CLI without starting an agent. */
  output?: 'command' | 'path';
}

/** What the picker hands back to the terminal: resume a session, or start a tool fresh / with a handoff. */
export interface Choice {
  path: string;
  project?: Project;
  kind: 'resume' | 'start';
  sessionId?: string;
  tool?: Tool;
  handoff?: boolean;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, msg: string) {
    super(msg);
    this.status = status;
  }
}

/** Resolve the target directory for POST /api/launch with action === 'new'. Exported for testing. */
export function resolveNewDir(body: { id?: unknown; path?: unknown }, projects: Project[]): { dir: string; project?: Project } {
  if (typeof body.id === 'string') {
    // Known project: use its exact canonical path verbatim (never strip trailing spaces or quotes from real folder names)
    const project = projects.find((x) => x.id === body.id);
    if (!project || !project.exists) throw new HttpError(404, 'unknown project');
    const st = fs.statSync(project.path, { throwIfNoEntry: false });
    if (!st) throw new HttpError(400, `${project.path} does not exist (create the folder first)`);
    if (!st.isDirectory()) throw new HttpError(400, `${project.path} is not a folder`);
    return { dir: project.path, project };
  }
  // Explorer's "Copy as path" and macOS "Copy as Pathname" in some shells wrap the path in quotes
  const raw = typeof body.path === 'string' ? body.path.trim().replace(/^(["'])(.*)\1$/s, '$2').trim() : '';
  if (!raw) throw new HttpError(400, 'choose a folder first');
  const dir = path.resolve(raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\') ? path.join(os.homedir(), raw.slice(1)) : raw);
  if (!validPath(dir)) throw new HttpError(400, 'not a valid folder path');
  const st = fs.statSync(dir, { throwIfNoEntry: false });
  if (!st) throw new HttpError(400, `${dir} does not exist (create the folder first)`);
  if (!st.isDirectory()) throw new HttpError(400, `${dir} is not a folder`);
  return { dir };
}

/**
 * Normal mode: runs until Ctrl+C.
 * Pick mode: resolves with the user's choice, or undefined when they press Close in the UI or
 * the tab goes away (heartbeat stops). No idle timeout: an open tab can stay as long as the user
 * wants (Ctrl+C also cancels).
 */
export async function startServer(opts: ServerOptions): Promise<Choice | undefined> {
  // Per-run secret. Host/Origin checks only stop browsers; the token also stops other local
  // processes, other users on the machine and port-forwarders from reading or driving the API.
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenBytes = Buffer.from(token);
  let origin = ''; // exact allowed origin, set once the port is known
  let resolveChoice: (c: Choice | undefined) => void = () => {};
  const chosen = new Promise<Choice | undefined>((r) => (resolveChoice = r));
  // The tab pings every 3 s, but browsers throttle timers in background tabs (Chrome: about once a minute
  // after 5 min hidden), so the grace period must comfortably exceed that or a still-open tab gets closed
  // under the user.
  const CHECK_MS = 5_000;
  const tab = tabWatch(150_000, CHECK_MS);
  let done = false;
  // one-time launch link (see openWith): what the browser is started with instead of the key
  const launch = { nonce: Buffer.from(crypto.randomBytes(24).toString('base64url')), used: false, until: Date.now() + 120_000 };

  const server = http.createServer(async (req, res) => {
    try {
      // DNS-rebinding guard: only answer requests addressed to our exact loopback host
      if (req.headers.host !== origin.slice('http://'.length)) throw new HttpError(403, 'forbidden host');
      const url = new URL(req.url ?? '/', origin);

      if (url.pathname.startsWith('/open/')) {
        // the one-time launch link: forwards once to the page with the key, then is worthless.
        // Opened by the system (no Sec-Fetch-Site, or 'none'); a web page can't even probe it.
        const site = req.headers['sec-fetch-site'];
        if (site && site !== 'none' && site !== 'same-origin') throw new HttpError(403, 'cross-site');
        const given = Buffer.from(url.pathname.slice('/open/'.length));
        const ok = req.method === 'GET' && given.length === launch.nonce.length && crypto.timingSafeEqual(given, launch.nonce);
        if (ok && !launch.used && Date.now() < launch.until) {
          launch.used = true;
          res.writeHead(302, { location: `/#k=${token}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
          return void res.end();
        }
        if (ok && launch.used)
          process.stderr.write('   the launch link was used a second time. If the page did not open for you, someone else on this computer may have it: stop airecall (Ctrl+C) and start it again\n');
        throw new HttpError(410, 'This link works once and only for 2 minutes. Open the link airecall printed in your terminal.');
      }

      if (url.pathname.startsWith('/api/')) {
        // cross-site/no-cors requests (img tags, form posts) never reach handlers
        const site = req.headers['sec-fetch-site'];
        if (site && site !== 'same-origin') throw new HttpError(403, 'cross-site');
        // compare bytes, not UTF-16 units: a non-ASCII header of the same length would make timingSafeEqual throw
        const given = Buffer.from(String(req.headers['x-airecall-token'] ?? ''));
        if (given.length !== tokenBytes.length || !crypto.timingSafeEqual(given, tokenBytes)) throw new HttpError(401, 'missing or bad token');
        if (req.method === 'POST') {
          if (req.headers.origin !== origin) throw new HttpError(403, 'bad origin');
          if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'json only');
        }
        tab.ping();
        return await api(req, res, url);
      }

      if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
      // static UI (no data in these files; the token gates everything else)
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const full = path.join(UI_DIR, file);
      if (!full.startsWith(UI_DIR + path.sep) || !fs.existsSync(full) || !fs.lstatSync(full).isFile()) throw new HttpError(404, 'not found');
      const type = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[path.extname(full)] ?? 'application/octet-stream';
      return send(res, 200, fs.readFileSync(full), `${type}; charset=utf-8`);
    } catch (e: any) {
      if (e instanceof HttpError) return send(res, e.status, e.message);
      if (e instanceof TerminalLaunchError) return send(res, 502, e.message);
      return send(res, 500, 'internal error'); // don't echo exception text
    }
  });

  function finishPick(res: http.ServerResponse, choice: Choice, extra?: object) {
    if (done) throw new HttpError(409, 'already chosen'); // a second click while the scan ran
    done = true;
    json(res, { ok: true, ...extra });
    resolveChoice(choice);
  }

  async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case 'GET /api/config':
        return json(res, { pick: !!opts.pick, output: opts.output, version: version(), platform: process.platform, tools: catalogForUi(), terminals: terminalApps(), terminal: pickTerminal(loadSettings().terminal), terminalSet: loadSettings().terminal ?? null, cleanable: cleanableTools(), archiveDir: tildify(archiveDir()) });
      case 'POST /api/settings': {
        const body = await readJsonBody(req);
        if (body.terminal !== undefined && body.terminal !== null && !terminalApps().some((t) => t.id === body.terminal && t.installed)) throw new HttpError(400, 'unknown terminal');
        const next = saveSettings({ terminal: body.terminal ?? undefined });
        return json(res, { terminal: pickTerminal(next.terminal), terminalSet: next.terminal ?? null });
      }
      case 'POST /api/ping':
        return json(res, { ok: true });
      case 'POST /api/choose': {
        if (!opts.pick || done) throw new HttpError(404, 'not in pick mode');
        const body = await readJsonBody(req);
        const scan = await getScan();
        const p = scan.projects.find((x) => x.id === body.id);
        if (!p || !p.exists) throw new HttpError(404, 'unknown project');
        let s: Project['sessions'][number] | undefined;
        if (body.sessionId !== undefined) {
          s = p.sessions.find((x) => x.id === body.sessionId);
          if (!s || s.archived || !validSessionId(s.id)) throw new HttpError(400, 'bad session');
        }
        if (!resumeCommand(p.path, s?.tool, s?.id)) throw new HttpError(400, 'unsafe path');
        return finishPick(res, { path: p.path, project: p, kind: 'resume', sessionId: s?.id, tool: s?.tool });
      }
      case 'POST /api/pick-folder': {
        // native folder dialog on the user's own desktop; returns the chosen path (or nothing)
        const chosen = await pickFolder();
        return json(res, chosen === undefined ? { unsupported: true } : chosen ? { path: chosen } : { cancelled: true });
      }
      case 'POST /api/launch': {
        // "New project" (start a tool in any folder) or "Continue in…" (handoff to another tool)
        const body = await readJsonBody(req);
        if (body.where !== 'here' && body.where !== 'window') throw new HttpError(400, 'bad where');
        const where = opts.output ? 'here' : body.where;
        if (where === 'here' && (!opts.pick || done)) throw new HttpError(400, '"here" needs the picker');
        if (opts.output === 'path') {
          if (body.action !== 'new' && body.action !== 'handoff') throw new HttpError(400, 'this picker only prints a path');
          const { dir, project } = resolveNewDir(body, typeof body.id === 'string' ? (await getScan()).projects : []);
          if (!validPath(dir) || isBundle(dir)) throw new HttpError(400, 'unsafe path');
          return finishPick(res, { path: dir, project, kind: 'start' });
        }
        if (!isTool(body.tool) || !TOOLS[body.tool]!.start) throw new HttpError(400, 'unknown tool');
        if (!onPath(TOOLS[body.tool]!.start![0]!)) throw new HttpError(400, `${TOOLS[body.tool]!.label} is not installed (${TOOLS[body.tool]!.start![0]} is not on PATH)`);
        let dir: string, project: Project | undefined, handoff = false, prompt: string | undefined;
        if (body.action === 'new') {
          const got = resolveNewDir(body, typeof body.id === 'string' ? (await getScan()).projects : []);
          dir = got.dir;
          project = got.project;
        } else if (body.action === 'handoff') {
          const scan = await getScan();
          project = scan.projects.find((x) => x.id === body.id);
          if (!project || !project.exists) throw new HttpError(404, 'unknown project');
          const from = body.sessionId === undefined ? undefined : project.sessions.find((x) => x.id === body.sessionId);
          if (body.sessionId !== undefined && !from) throw new HttpError(400, 'bad session');
          const inc = body.include && typeof body.include === 'object' ? {
            session: body.include.session !== false,
            prompts: body.include.prompts !== false,
            plans: body.include.plans !== false,
            memory: body.include.memory !== false,
            others: body.include.others !== false,
            instructions: body.include.instructions !== false,
          } : undefined;
          dir = project.path;
          try {
            writeHandoff(dir, buildHandoff(project, from, body.tool, inc));
          } catch (e) {
            throw new HttpError(400, `could not write the handoff file: ${(e as Error).message}`);
          }
          handoff = true;
          prompt = HANDOFF_PROMPT;
        } else if (body.action === 'ask') {
          // the question goes in ~/.airecall/asks/QUESTION.md; the agent gets the fixed ASK_PROMPT
          if (where !== 'window') throw new HttpError(400, 'questions open in a new window');
          const q = typeof body.question === 'string' ? clean(body.question).trim() : '';
          if (!q || q.length > 4000) throw new HttpError(400, 'question must be 1-4000 characters');
          const d = summariesDir('asks');
          if (!d) throw new HttpError(400, 'cannot use ~/.airecall/asks');
          writeInto(d, 'QUESTION.md', questionFile(q));
          dir = d;
          prompt = ASK_PROMPT;
        } else if (body.action === 'summary') {
          // an agent in ~/.airecall/summaries reads `airecall history` for the range and writes a report
          if (where !== 'window') throw new HttpError(400, 'summaries open in a new window');
          const r = makeRange({ from: str(body.from), to: str(body.to) });
          if (typeof r === 'string') throw new HttpError(400, r);
          const d = summariesDir();
          if (!d) throw new HttpError(400, 'cannot use ~/.airecall/summaries');
          dir = d;
          prompt = summaryPrompt(r);
        } else throw new HttpError(400, 'bad action');
        if (isBundle(dir)) throw new HttpError(400, 'refusing to open an application bundle');
        const argv = startArgv(body.tool, prompt);
        if (!argv) throw new HttpError(400, 'cannot build that command');
        const prompted = !prompt || !!TOOLS[body.tool]!.prompt;
        if (where === 'window') {
          const opened = await openTerminal(dir, argv, loadSettings().terminal);
          return json(res, { ok: true, prompted, prompt, ...opened });
        }
        return finishPick(res, { path: dir, project, kind: 'start', tool: body.tool, handoff }, { prompted, prompt });
      }
      case 'POST /api/close': {
        // Explicit cancel from the UI's Close button.
        if (!opts.pick || done) throw new HttpError(404, 'not in pick mode');
        done = true;
        json(res, { ok: true });
        resolveChoice(undefined);
        return;
      }
      case 'GET /api/projects': {
        const scan = await getScan(url.searchParams.has('refresh'));
        return json(res, { scannedAt: scan.scannedAt, durationMs: scan.durationMs, errors: scan.errors, projects: scan.projects.map(summary) });
      }
      case 'GET /api/stats': {
        const scan = await getScan();
        const days = Math.min(3650, Math.max(0, Math.floor(Number(url.searchParams.get('days')) || 0))) || undefined;
        return json(res, computeStats(scan.projects, { days }));
      }
      case 'GET /api/search': {
        const scan = await getScan();
        const q = (url.searchParams.get('q') ?? '').slice(0, 200);
        const from = url.searchParams.get('from') ?? undefined, to = url.searchParams.get('to') ?? undefined;
        const r = from || to ? makeRange({ from, to }) : undefined;
        if (typeof r === 'string') throw new HttpError(400, r);
        return json(res, { q, results: search(scan.projects, r ? corpusInRange(scan.corpus, r) : scan.corpus, q).slice(0, 100) });
      }
      case 'GET /api/health': {
        const scan = await getScan(url.searchParams.has('refresh'));
        const days = Math.min(3650, Math.max(0, Math.floor(Number(url.searchParams.get('days')) || 0)));
        const r = days ? makeRange({ days }) : undefined;
        if (typeof r === 'string') throw new HttpError(400, r);
        return json(res, computeHealth(scan.projects, r, parseBudgets(process.env.AIRECALL_BUDGET)));
      }
      case 'GET /api/memory': {
        // memory, skills and what else every session loads; built from the scan, writes nothing
        const r = memoryReport(await getScan());
        return json(res, { ...r, effect: { ...r.effect, verdict: effectVerdict(r.effect), rows: effectRows(r.effect), projects: r.effect.projects.map((x) => ({ ...x, rows: effectRows(x) })) } });
      }
      case 'GET /api/trace': {
        const scan = await getScan();
        const p = scan.projects.find((x) => x.id === url.searchParams.get('id'));
        const s = p?.sessions.find((x) => x.id === url.searchParams.get('session'));
        if (!s || !canTrace(s)) throw new HttpError(404, 'no timeline for this session');
        return json(res, await buildTrace(s));
      }
      case 'GET /api/history': {
        // date-range history: totals for the dialog, markdown to copy, the prompt an agent gets
        const scan = await getScan();
        const r = makeRange({ from: url.searchParams.get('from') ?? undefined, to: url.searchParams.get('to') ?? undefined });
        if (typeof r === 'string') throw new HttpError(400, r);
        const h = buildHistory(scan.projects, scan.history, r);
        return json(res, { from: h.from, to: h.to, totals: h.totals, byDay: h.byDay, markdown: historyMarkdown(h), prompt: summaryPrompt(r) });
      }
      case 'GET /api/file': {
        const scan = await getScan();
        const text = readProjectFile(scan.projects, url.searchParams.get('path') ?? '');
        if (text === undefined) throw new HttpError(404, 'not allowed');
        return send(res, 200, text, 'text/plain; charset=utf-8');
      }
      case 'POST /api/move/plan': {
        // what moving a project would do; writes nothing
        const body = await readJsonBody(req);
        const scan = await getScan(true);
        const p = scan.projects.find((x) => x.id === body.id);
        if (!p) throw new HttpError(404, 'unknown project');
        const to = resolveTarget(body.to);
        if (!to) throw new HttpError(400, 'Type the full path of the new folder.');
        return json(res, { plan: planMove(scan.projects, p, to), recent: listMoves(10).filter((m) => m.from === p.path || m.to === p.path).slice(0, 3) });
      }
      case 'POST /api/move': {
        const body = await readJsonBody(req);
        const ids = (v: unknown) => (Array.isArray(v) && v.length <= 1000 && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined);
        const sessions = ids(body.sessions), memory = ids(body.memory);
        if (!sessions || !memory || typeof body.folder !== 'boolean') throw new HttpError(400, 'bad request');
        const scan = await getScan(true);
        const p = scan.projects.find((x) => x.id === body.id);
        if (!p) throw new HttpError(404, 'unknown project');
        const to = resolveTarget(body.to);
        if (!to) throw new HttpError(400, 'Type the full path of the new folder.');
        let r;
        try {
          r = runMove(scan.projects, p, to, { sessions, memory, folder: body.folder });
        } catch (e) {
          throw refused(e);
        }
        const after = await getScan(true);
        return json(res, { ...r, projectId: after.projects.find((x) => x.path === to)?.id });
      }
      case 'POST /api/move/undo': {
        const body = await readJsonBody(req);
        if (typeof body.id !== 'string') throw new HttpError(400, 'bad request');
        let r;
        try {
          r = undoMove(body.id);
        } catch (e) {
          throw refused(e);
        }
        const after = await getScan(true);
        return json(res, { ...r, projectId: after.projects.find((x) => x.path === r.record.from)?.id });
      }
      case 'POST /api/clean/plan': {
        // what cleaning up a project would delete; writes nothing
        const body = await readJsonBody(req);
        const scan = await getScan(true);
        const p = scan.projects.find((x) => x.id === body.id);
        if (!p) throw new HttpError(404, 'unknown project');
        return json(res, { plan: planClean(scan.projects, p), recent: listCleans(10).filter((c) => c.path === p.path).slice(0, 3) });
      }
      case 'POST /api/clean': {
        const body = await readJsonBody(req, CLEAN_BODY); // one key per session: big projects need room
        const items = Array.isArray(body.items) && body.items.length <= 20_000 && body.items.every((x: unknown) => typeof x === 'string') ? (body.items as string[]) : undefined;
        if (!items) throw new HttpError(400, 'bad request');
        const scan = await getScan(true);
        const p = scan.projects.find((x) => x.id === body.id);
        if (!p) throw new HttpError(404, 'unknown project');
        let r, kept;
        try {
          // Keep a copy: the conversations go to the archive first; if that fails, nothing is deleted
          if (body.keep === true) kept = await archiveSessions(scan.projects, p, items.filter((k) => k.startsWith('s:')), { remove: false, prompts: scan.history.get(p.id) });
          try {
            r = runClean(scan.projects, p, items, (kept?.items ?? []).map((x) => `s:${x.tool}:${x.id}`));
          } catch (e) {
            for (const it of kept?.items ?? []) try { deleteArchived(it.dir); } catch {} // the delete didn't happen: best-effort cleanup without masking e
            throw e;
          }
        } catch (e) {
          throw refused(e);
        }
        const after = await getScan(true);
        const q = after.projects.find((x) => x.path === r.path);
        // still listed: say what keeps it there, so it doesn't look like the refresh failed
        const left = q ? planClean(after.projects, q) : undefined;
        const still = left ? [...left.items.map((i) => (i.group === 'session' ? `session "${i.label}"` : i.label) + (i.blocked ? ` (${i.blocked})` : '')), ...left.notCleaned.filter((x) => !/^Nothing (else|left)/.test(x))] : [];
        return json(res, { ...r, projectId: q?.id, still, kept: kept && { count: kept.items.length, archive: tildify(kept.archive), skipped: kept.skipped } });
      }
      case 'POST /api/clean/undo': {
        const body = await readJsonBody(req);
        if (typeof body.id !== 'string') throw new HttpError(400, 'bad request');
        let r;
        try {
          r = undoClean(body.id);
        } catch (e) {
          throw refused(e);
        }
        const after = await getScan(true);
        return json(res, { ...r, projectId: after.projects.find((x) => x.path === r.record.path)?.id });
      }
      case 'GET /api/bin': {
        // the recycle bin: every clean up still backed up, newest first (restored ones only leave an empty backup)
        const all = listCleans(5000);
        return json(res, { items: all.filter((c) => !c.undone), restored: all.filter((c) => c.undone).map((c) => c.id) });
      }
      case 'POST /api/clean/purge': {
        const body = await readJsonBody(req);
        if (typeof body.id !== 'string') throw new HttpError(400, 'bad request');
        let r;
        try {
          r = await purgeClean(body.id);
        } catch (e) {
          throw refused(e);
        }
        await getScan(true); // what was in the bin may be gone from the tools now
        return json(res, r);
      }
      // ---------- the conversation archive ----------
      case 'GET /api/archive': {
        const dir = archiveDir();
        return json(res, { dir: tildify(dir), isDefault: dir === defaultArchiveDir(), warning: gitWarning(dir), items: listArchive().map((x) => ({ ...x, shown: tildify(x.project), files: x.files.length })) });
      }
      case 'POST /api/archive/folder': {
        const body = await readJsonBody(req);
        if (body.dir !== null && typeof body.dir !== 'string') throw new HttpError(400, 'bad request');
        try {
          const r = setArchiveDir(body.dir ?? undefined);
          return json(res, { dir: tildify(r.dir), isDefault: r.dir === defaultArchiveDir(), warning: r.warning });
        } catch (e) {
          throw refused(e);
        }
      }
      case 'POST /api/archive': {
        // Archive: conversations leave their tool for the archive; AI Recall keeps listing them
        const body = await readJsonBody(req, CLEAN_BODY);
        const items = Array.isArray(body.items) && body.items.length <= 20_000 && body.items.every((x: unknown) => typeof x === 'string' && x.startsWith('s:')) ? (body.items as string[]) : undefined;
        if (!items?.length) throw new HttpError(400, 'bad request');
        const scan = await getScan(true);
        const p = scan.projects.find((x) => x.id === body.id);
        if (!p) throw new HttpError(404, 'unknown project');
        let r;
        try {
          r = await archiveSessions(scan.projects, p, items, { remove: true, prompts: scan.history.get(p.id) });
        } catch (e) {
          throw refused(e);
        }
        const after = await getScan(true);
        return json(res, { count: r.items.length, skipped: r.skipped, archive: tildify(r.archive), projectId: after.projects.find((x) => x.path === p.path)?.id });
      }
      case 'POST /api/archive/from-bin': {
        const body = await readJsonBody(req);
        if (typeof body.id !== 'string') throw new HttpError(400, 'bad request');
        try {
          const binPath = listCleans(5000).find((c) => c.id === body.id)?.path;
          const scan = binPath ? await getScan() : undefined;
          const proj = scan && binPath ? scan.projects.find((x) => x.path === binPath) : undefined;
          const r = await archiveFromBin(body.id, proj ? scan!.history.get(proj.id) : undefined);
          return json(res, { count: r.items.length, skipped: r.skipped, archive: tildify(r.archive) });
        } catch (e) {
          throw refused(e);
        }
      }
      case 'POST /api/archive/read': {
        const body = await readJsonBody(req);
        try {
          return json(res, { markdown: archivedMarkdown(body.dir) });
        } catch (e) {
          throw new HttpError(404, (e as Error).message);
        }
      }
      case 'POST /api/archive/restore': {
        const body = await readJsonBody(req);
        let r;
        try {
          r = unarchive(body.dir);
        } catch (e) {
          throw refused(e);
        }
        const after = await getScan(true);
        return json(res, { restored: r.restored, skipped: r.skipped, kept: r.kept, projectId: after.projects.find((x) => x.path === r.item.project)?.id });
      }
      case 'POST /api/archive/delete': {
        const body = await readJsonBody(req);
        try {
          deleteArchived(body.dir);
        } catch (e) {
          throw refused(e);
        }
        await getScan(true);
        return json(res, { ok: true });
      }
      case 'POST /api/archive/reveal': {
        const body = await readJsonBody(req);
        let dir;
        try {
          dir = itemDir(body.dir);
        } catch (e) {
          throw new HttpError(404, (e as Error).message);
        }
        openWith('folder', path.join(dir, 'transcript.md'));
        return json(res, { ok: true });
      }
      case 'POST /api/open': {
        const body = await readJsonBody(req);
        const scan = await getScan();
        const p = scan.projects.find((x) => x.id === body.id);
        if (!p || !p.exists) throw new HttpError(404, 'unknown project');
        if (!['folder', 'terminal', 'shell', 'vscode'].includes(body.app)) throw new HttpError(400, 'bad app');
        if (isBundle(p.path)) throw new HttpError(400, 'refusing to open an application bundle');
        if (body.app === 'terminal') {
          if (opts.output) throw new HttpError(400, 'this picker only prints a selection');
          // "New window": a new terminal in the project, resuming the given session if any
          let s: Project['sessions'][number] | undefined;
          if (body.sessionId !== undefined) {
            s = p.sessions.find((x) => x.id === body.sessionId);
            if (!s || s.archived || !validSessionId(s.id)) throw new HttpError(400, 'bad session');
          }
          // nothing to resume: start a fresh session of the project's tool (its first one that is installed)
          const fresh = s ? undefined : [...p.tools, ...p.sessions.map((x) => x.tool)].find((t) => TOOLS[t]?.start && onPath(TOOLS[t]!.start![0]!));
          const argv = s ? resumeArgv(s.tool, s.id) : fresh ? startArgv(fresh) : undefined;
          return json(res, { ok: true, ...await openTerminal(p.path, argv, loadSettings().terminal) });
        }
        // "Open Terminal in Folder": a plain shell, nothing started
        if (body.app === 'shell') return json(res, { ok: true, ...await openTerminal(p.path, undefined, loadSettings().terminal) });
        openWith(body.app, p.path);
        return json(res, { ok: true });
      }
    }
    if (url.pathname.startsWith('/api/skills')) return skillsApi(req, res, url, route);
    const m = /^GET \/api\/projects\/([A-Za-z0-9_-]{1,120})$/.exec(route);
    if (m) {
      const scan = await getScan();
      const p = scan.projects.find((x) => x.id === m[1]);
      if (!p) throw new HttpError(404, 'not found');
      return json(res, detail(p, scan.projects));
    }
    throw new HttpError(404, 'not found');
  }

  /** Skills: inventory (all projects, or one with ?project=), and the changes the Skills views make. */
  async function skillsApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL, route: string) {
    const scan = await getScan();
    const projectId = req.method === 'GET' ? url.searchParams.get('project') : undefined;
    const body = req.method === 'POST' ? await readJsonBody(req) : {};
    const pid = projectId ?? (typeof body.project === 'string' ? body.project : undefined);
    const project = pid ? scan.projects.find((x) => x.id === pid) : undefined;
    if (pid && !project) throw new HttpError(404, 'unknown project');
    const inv = skillInventory(scan.projects, project);
    const names = new Map(scan.projects.map((p) => [p.path, p.name]));
    const fail = refused;
    switch (route) {
      case 'GET /api/skills':
        return json(res, {
          ...inv,
          project: project?.id,
          skills: inv.skills.map((r) => ({ ...r, display: r.path ? tildify(r.path) : undefined, projectName: r.projectPath ? names.get(r.projectPath) : undefined })),
        });
      case 'POST /api/skills/mode': {
        if (typeof body.id !== 'string' || !isTool(body.tool) || typeof body.mode !== 'string') throw new HttpError(400, 'bad request');
        try {
          return json(res, setSkillMode(inv, body.id, body.tool, body.mode as SkillMode, project));
        } catch (e) {
          throw fail(e);
        }
      }
      case 'POST /api/skills/plugin': {
        if (typeof body.plugin !== 'string' || !['enable', 'disable', 'uninstall'].includes(body.action)) throw new HttpError(400, 'bad request');
        try {
          return json(res, await pluginCommand(inv, body.plugin, body.action));
        } catch (e) {
          throw fail(e);
        }
      }
      case 'POST /api/skills/remove': {
        if (typeof body.id !== 'string') throw new HttpError(400, 'bad request');
        try {
          return json(res, removeSkill(inv, body.id));
        } catch (e) {
          throw fail(e);
        }
      }
      case 'POST /api/skills/reveal': {
        const p = typeof body.id === 'string' ? skillPath(inv, body.id) : undefined;
        if (!p || !fs.existsSync(p)) throw new HttpError(404, 'no folder for this skill');
        if (isBundle(p)) throw new HttpError(400, 'refusing to open an application bundle');
        openWith('folder', p);
        return json(res, { ok: true });
      }
    }
    throw new HttpError(404, 'not found');
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, HOST, resolve);
  }).catch((e: any) => {
    if (e?.code === 'EADDRINUSE') {
      process.stderr.write(`port ${opts.port} busy — is airecall ui already running? try --port ${opts.port + 1}\n`);
      process.exit(1);
    }
    throw e;
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  const port = (server.address() as { port: number }).port;
  origin = `http://${HOST}:${port}`;
  // token travels in the fragment: never sent over the wire, never in server logs
  const url = `${origin}/#k=${token}`;
  process.stderr.write(
    opts.pick
      ? `airecall pick → choose a project in the browser (Ctrl+C to cancel)\n   if it didn't open: ${url}\n`
      : `airecall ui → ${url}\n   local only · this link contains a one-time key · Ctrl+C to stop\n`,
  );
  void getScan().catch(() => {}); // warm cache; errors surface on first request
  if (opts.open) openWith('browser', `${origin}/open/${launch.nonce.toString()}`);
  if (!opts.pick) return new Promise(() => {}); // run until killed

  // Pick mode: wait for a choice, an explicit Close, or the tab going away.
  // No idle/no-connect timeout.
  const watchdog = setInterval(() => {
    if (tab.gone()) resolveChoice(undefined);
  }, CHECK_MS);
  const choice = await chosen;
  clearInterval(watchdog);
  // let the browser receive its response, then stop listening
  await new Promise((r) => setTimeout(r, 150));
  server.closeAllConnections?.();
  server.close();
  return choice;
}

/**
 * The browser is never started with the key: other users on the machine can read a process's arguments
 * (ps), and a browser keeps its start URL there for its whole life. It gets a one-time link
 * (/open/<random>) that forwards once to the page with the key and expires after 2 minutes, so what
 * stays on the command line is worthless. A second use is reported in the terminal. Opened with the
 * http handler (the default browser), not a file association.
 */
const BUNDLE_EXT = new Set(['.app', '.prefpane', '.saver', '.workflow', '.bundle', '.pkg', '.mpkg', '.xpc', '.appex', '.kext', '.plugin', '.action', '.qlgenerator', '.mdimporter']);

/** macOS opens bundle directories by LAUNCHING them; refuse anything that looks like one. */
const str = (v: unknown) => (typeof v === 'string' ? v.slice(0, 40) : undefined);

function isBundle(p: string): boolean {
  if (BUNDLE_EXT.has(path.extname(p).toLowerCase())) return true;
  try {
    return fs.existsSync(path.join(p, 'Contents', 'Info.plist'));
  } catch {
    return false;
  }
}

/** Tool catalog for the web page: what each tool is, whether it's installed, how to get it. */
function catalogForUi() {
  return Object.values(TOOLS).map((t) => ({
    id: t.id, label: t.label, short: t.short, maker: t.maker, color: t.color, home: t.home, reads: t.reads,
    install: t.install?.[process.platform as 'darwin' | 'linux' | 'win32'] ?? t.install?.['*'],
    canStart: !!t.start, canPrompt: !!t.prompt, canResume: !!t.resume,
    installed: t.start ? onPath(t.start[0]!) : undefined,
  }));
}

/** Native "choose folder" dialog. undefined = no dialog available here, '' = cancelled. */
function pickFolder(): Promise<string | undefined> {
  const run = (cmd: string, args: string[], windowsHide = true) =>
    new Promise<string | undefined>((resolve) => {
      execFile(cmd, args, { timeout: 5 * 60_000, windowsHide }, (err, stdout) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return resolve(undefined);
        resolve(err ? '' : String(stdout).trim().replace(/[\\/]$/, '') || '');
      });
    });
  if (process.platform === 'darwin') return run('osascript', ['-e', 'POSIX path of (choose folder with prompt "Choose a project folder")']);
  if (process.platform === 'win32')
    // windowsHide would hand the dialog SW_HIDE (first window of the process), and an unowned dialog
    // opens behind the browser; a hidden TopMost owner form keeps it in front. PowerShell shares
    // airecall's console, so no extra window appears.
    return run('powershell', ['-NoProfile', '-STA', '-Command', [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$o = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$d.Description = 'Choose a project folder'",
      "if ($d.ShowDialog($o) -eq 'OK') { $d.SelectedPath }",
      '$o.Dispose()',
    ].join('; ')], false);
  return run('zenity', ['--file-selection', '--directory', '--title=Choose a project folder']).then((r) => (r === undefined ? run('kdialog', ['--getexistingdirectory']) : r));
}


function openWith(app: string, target: string): void {
  const mac = process.platform === 'darwin';
  const win = process.platform === 'win32';
  const quiet = () => {};
  switch (app) {
    case 'browser':
      // target is the one-time launch link (see above): http://127.0.0.1:<port>/open/<random>
      if (!/^http:\/\/127\.0\.0\.1:\d+\/open\/[A-Za-z0-9_-]+$/.test(target)) return;
      if (mac) execFile('open', [target], quiet);
      else if (win) spawn('rundll32', ['url.dll,FileProtocolHandler', target], { detached: true, stdio: 'ignore' }).on('error', quiet).unref();
      else execFile('xdg-open', [target], quiet);
      return;
    case 'vscode':
      // `code` CLI is optional; fall back to the app bundle on macOS
      execFile('code', [target], (err) => {
        if (err && mac) execFile('open', ['-a', 'Visual Studio Code', target], quiet);
      });
      return;
    case 'folder':
      if (mac) execFile('open', ['-R', target], quiet); // reveal in Finder, never launch
      else if (win) {
        // reveal in Explorer (the folder highlighted in its parent), never launch. Explorer only reads
        // /select,"<path>" unsplit, so the argument is passed verbatim; `"` cannot occur in a Windows path.
        const t = target.replace(/[\\/]+$/, '');
        if (!validPath(t, 'win32') || t.includes('"')) return;
        spawn('explorer', [`/select,"${t}"`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).on('error', quiet).unref();
      }
      else {
        // xdg-open has no "reveal": give it the folder, never a file (it would open the file)
        const dir = fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() ? target : path.dirname(target);
        execFile('xdg-open', [dir], quiet);
      }
      return;
  }
}

/** A change that didn't happen: 409 when another AI Recall holds the write lock (try again), else 400. */
function refused(e: unknown): HttpError {
  return new HttpError(e instanceof BusyError ? 409 : 400, (e as Error).message);
}

async function readJsonBody(req: http.IncomingMessage, max = MAX_BODY): Promise<any> {
  const tooLarge = () => {
    // answer first, then drop the connection: destroying the socket now would lose the 413
    req.removeAllListeners('data');
    req.resume(); // discard the rest; send() closes the connection after a 413
    return new HttpError(413, 'too large');
  };
  const len = Number(req.headers['content-length'] ?? 0);
  if (len > max) throw tooLarge();
  const raw = await new Promise<string>((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => {
      data += c;
      if (data.length > max) reject(tooLarge());
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
    req.on('close', () => reject(new HttpError(400, 'aborted')));
  });
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    throw new HttpError(400, 'bad json');
  }
}

function json(res: http.ServerResponse, body: unknown): void {
  send(res, 200, JSON.stringify(body), 'application/json; charset=utf-8');
}

function send(res: http.ServerResponse, status: number, body: string | Buffer, type = 'text/plain; charset=utf-8'): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    ...(status === 413 ? { connection: 'close' } : {}),
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    'content-security-policy':
      "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'",
  });
  res.end(body);
}
