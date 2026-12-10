/**
 * Read-only Model Context Protocol (MCP) server over stdio (`airecall mcp`).
 *
 * Exposes AI Recall's local project overview, session history, full-text search, token/cost stats,
 * agent health, timesheet, skill inventory, and Claude session traces to MCP clients (Claude Desktop,
 * Claude Code, Cursor, VS Code, Windsurf, Antigravity) with zero runtime dependencies.
 *
 * Security: strictly read-only (no delete, clean, move, skill edits, or process launches). Every
 * output comes from AI Recall's redacted, symlink-safe local scan. Transport uses newline-delimited
 * JSON-RPC 2.0 on stdin/stdout; stdout carries JSON-RPC frames only.
 */
import type { Readable, Writable } from 'node:stream';
import { computeHealth, parseBudgets } from './health.ts';
import { buildHistory, corpusInRange, historyMarkdown, makeRange, PERIODS_HELP, timesheetText } from './history.ts';
import { scanAll, type ScanResult } from './scan.ts';
import { search } from './search.ts';
import { skillInventory } from './skills.ts';
import { computeStats } from './stats.ts';
import { TOOLS } from './tools.ts';
import { buildTrace, canTrace, traceText } from './trace.ts';
import type { Project } from './types.ts';
import { tildify } from './util.ts';
import { version } from './version.ts';

const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
const MAX_LINE_BYTES = 1024 * 1024;
const CACHE_TTL_MS = 15_000;
const MAX_MEMORY_CHARS = 12_000;

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const RANGE_PROPS = {
  period: { type: 'string', description: `Named date period (${PERIODS_HELP}).` },
  from: { type: 'string', description: 'Start local date (YYYY-MM-DD, today, or yesterday).' },
  to: { type: 'string', description: 'End local date (YYYY-MM-DD, today, or yesterday).' },
  days: { type: 'integer', minimum: 1, maximum: 3650, description: 'Number of recent days.' },
} as const;

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  annotations: typeof READ_ONLY;
}

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'list_projects',
    description: 'List all local AI coding projects across Claude Code, Codex, Copilot, Gemini CLI, Antigravity CLI, OpenCode, Qwen, Kimi, Goose, and Cline, newest first.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: 'Optional case-insensitive filter matching project name, path, or tool id.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum projects to return (default 50).' },
        refresh: { type: 'boolean', description: 'Force a fresh disk scan instead of using the short cache.' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'get_project',
    description: 'Get details for one project: recent sessions (with titles, models, last prompt/reply, cost, transcript paths), memory files, instruction files, plans, todos, and git status.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project name, path, or id from list_projects.' },
        sessionLimit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max sessions to return (default 20).' },
        includeMemoryContent: { type: 'boolean', description: 'Include redacted memory file contents (default true).' },
      },
      required: ['project'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'search_history',
    description: 'Full-text search across project paths, session titles, memory files, plans, and every user prompt, optionally filtered by date range.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search terms to find across projects and history.' },
        ...RANGE_PROPS,
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max projects to return (default 15).' },
        hitsPerProject: { type: 'integer', minimum: 1, maximum: 50, description: 'Max matching snippets per project (default 4).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'get_history',
    description: 'Date-range activity report across projects (or one project): sessions, prompts, last replies, git commits, active time, cost, and transcript paths. Default range: last 7 days.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional project name/path filter.' },
        ...RANGE_PROPS,
        brief: { type: 'boolean', description: 'Overview without individual request lines (recommended for ranges over a month).' },
        limit: { type: 'integer', minimum: 1, maximum: 5000, description: 'Max requests included in markdown output (default 60).' },
        format: { type: 'string', enum: ['markdown', 'json'], description: 'Output format (default markdown).' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'get_stats',
    description: 'Token usage and estimated API-equivalent cost aggregated by tool, model, project, and day.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional project name/path filter.' },
        days: { type: 'integer', minimum: 1, maximum: 3650, description: 'Limit to the last N days (omit for all time).' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'get_health',
    description: 'Agent observability report: tool and MCP server failure/denial rates, grouped recurring issues, model/version comparison, and active alerts (budgets, spikes, loops). Default range: last 30 days.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional project name/path filter.' },
        ...RANGE_PROPS,
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'get_timesheet',
    description: 'Active coding hours per project per day, computed from transcript activity gaps up to 15 minutes. Default range: last 7 days.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional project name/path filter.' },
        ...RANGE_PROPS,
        format: { type: 'string', enum: ['text', 'json'], description: 'Output format (default text).' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'list_skills',
    description: 'Inventory of installed agent skills across tools: usage counts, context token cost, enabled/disabled state, and update/deprecation/removal flags.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: 'Optional text filter matching skill name, description, or path.' },
        project: { type: 'string', description: 'Optional project name/path/id to scope project skills and overrides.' },
        only: { type: 'string', enum: ['unused', 'updates', 'deprecated', 'removable'], description: 'Filter to skills with a specific status or flag.' },
        includeProjectSkills: { type: 'boolean', description: 'Include project-level skills across all projects when project is omitted (default false).' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'get_session_trace',
    description: 'Turn-by-turn model and tool call timeline (timing, tokens, cost, errors, denials) for a Claude Code session.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Claude Code session id (or unique 6+ character prefix).' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Max recent turns in text format (default 30).' },
        format: { type: 'string', enum: ['text', 'json'], description: 'Output format (default text).' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: 'get_transcript',
    description: 'A conversation as readable markdown (prompts, replies, tool calls; secrets hidden): Claude Code, Codex, Copilot CLI, and conversations kept in AI Recall\'s archive. Other tools give their prompts.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session id (or unique 6+ character prefix).' },
        maxChars: { type: 'integer', minimum: 1000, maximum: 100000, description: 'Keep at most this many characters, from the end (default 40000).' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
];

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

interface CallToolResult {
  content: [{ type: 'text'; text: string }];
  isError?: boolean;
}

const okText = (text: string): CallToolResult => ({ content: [{ type: 'text', text }] });
const okJson = (v: unknown): CallToolResult => okText(JSON.stringify(v, null, 2));
const errText = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true });

function strArg(args: Record<string, unknown>, key: string, max = 500): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new Error(`${key} must be a string`);
  const t = v.trim();
  if (!t) return undefined;
  if (t.length > max) throw new Error(`${key} is too long (max ${max} characters)`);
  return t;
}

function intArg(args: Record<string, unknown>, key: string, dflt: number, min: number, max: number): number {
  const v = args[key];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${key} must be a number`);
  return Math.min(max, Math.max(min, Math.floor(v)));
}

function boolArg(args: Record<string, unknown>, key: string, dflt: boolean): boolean {
  const v = args[key];
  if (v === undefined || v === null) return dflt;
  if (typeof v !== 'boolean') throw new Error(`${key} must be a boolean`);
  return v;
}

function hasDateArgs(args: Record<string, unknown>): boolean {
  return ['period', 'from', 'to', 'days'].some((k) => args[k] !== undefined && args[k] !== null && args[k] !== '');
}

function parseRange(args: Record<string, unknown>, defaultDays?: number) {
  const period = strArg(args, 'period', 80);
  const from = strArg(args, 'from', 40);
  const to = strArg(args, 'to', 40);
  const days = args.days === undefined || args.days === null ? undefined : intArg(args, 'days', defaultDays ?? 7, 1, 3650);
  if (!period && !from && !to && days === undefined && defaultDays !== undefined) return makeRange({ days: defaultDays });
  return makeRange({ period, from, to, days });
}

function filterProjects(projects: Project[], query?: string): Project[] {
  if (!query) return projects;
  const q = query.toLowerCase();
  return projects.filter((p) => p.id.toLowerCase() === q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q) || p.tools.some((t) => t.toLowerCase().includes(q)));
}

function resolveProject(projects: Project[], query: string): { project?: Project; error?: string } {
  const q = query.toLowerCase();
  const exact =
    projects.find((p) => p.id === query) ??
    projects.find((p) => p.path === query || tildify(p.path) === query) ??
    projects.find((p) => p.name.toLowerCase() === q);
  if (exact) return { project: exact };
  const matches = filterProjects(projects, query);
  if (matches.length === 1) return { project: matches[0] };
  if (!matches.length) return { error: `No project matches "${query}". Use list_projects to see available projects.` };
  const preview = matches.slice(0, 8).map((p) => `${p.name} (${tildify(p.path)}, id: ${p.id})`).join('; ');
  return { error: `Multiple projects match "${query}": ${preview}. Pass an exact path or project id.` };
}

function projectSummary(p: Project) {
  return {
    id: p.id,
    name: p.name,
    path: p.path,
    display: tildify(p.path),
    exists: p.exists,
    tools: p.tools,
    lastActive: p.lastActive ? new Date(p.lastActive).toISOString() : undefined,
    firstSeen: p.firstSeen ? new Date(p.firstSeen).toISOString() : undefined,
    sessions: p.totals.sessions,
    memoryCount: p.memory.length,
    promptCount: p.promptCount,
    git: p.git,
    tokens: { input: p.totals.inputTokens, output: p.totals.outputTokens },
    costUSD: Number(p.totals.costUSD.toFixed(4)),
    running: p.sessions.some((s) => s.running) || undefined,
  };
}

export interface McpServerOptions {
  /** Override scanner for tests. */
  scan?: () => Promise<ScanResult>;
  /** Cache TTL in ms (default 15 000; 0 disables caching). */
  cacheTtlMs?: number;
}

/**
 * Create a JSON-RPC message handler for AI Recall's read-only MCP server.
 * Exported separately from the stdio runner so tests can exercise every method directly.
 */
export function createMcpHandler(opts: McpServerOptions = {}) {
  const doScan = opts.scan ?? scanAll;
  const ttl = opts.cacheTtlMs ?? CACHE_TTL_MS;
  let cached: ScanResult | undefined;
  let cachedAt = 0;
  let inFlight: Promise<ScanResult> | undefined;

  async function getScan(force = false): Promise<ScanResult> {
    if (!force && cached && ttl > 0 && Date.now() - cachedAt < ttl) return cached;
    if (!inFlight) {
      inFlight = doScan()
        .then((r) => {
          cached = r;
          cachedAt = Date.now();
          return r;
        })
        .finally(() => {
          inFlight = undefined;
        });
    }
    return inFlight;
  }

  async function callTool(name: string, rawArgs: unknown): Promise<CallToolResult> {
    if (rawArgs !== undefined && (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)))
      return errText('Tool arguments must be a JSON object.');
    const args = (rawArgs ?? {}) as Record<string, unknown>;

    try {
      switch (name) {
        case 'list_projects': {
          const filter = strArg(args, 'filter', 200);
          const limit = intArg(args, 'limit', 50, 1, 500);
          const refresh = boolArg(args, 'refresh', false);
          const scan = await getScan(refresh);
          const matched = filterProjects(scan.projects, filter);
          return okJson({
            total: matched.length,
            shown: Math.min(matched.length, limit),
            scannedAt: new Date(scan.scannedAt).toISOString(),
            projects: matched.slice(0, limit).map(projectSummary),
          });
        }

        case 'get_project': {
          const query = strArg(args, 'project', 400);
          if (!query) return errText('project is required.');
          const sessionLimit = intArg(args, 'sessionLimit', 20, 1, 200);
          const includeMemoryContent = boolArg(args, 'includeMemoryContent', true);
          const scan = await getScan();
          const { project: p, error } = resolveProject(scan.projects, query);
          if (!p) return errText(error!);
          return okJson({
            ...projectSummary(p),
            claudeConfig: p.claudeConfig,
            instructions: p.instructions.map((i) => ({ name: i.name, path: tildify(i.path), size: i.size })),
            memory: p.memory.map((m) => ({
              tool: m.tool,
              name: m.name,
              type: m.type,
              description: m.description,
              mtime: m.mtime ? new Date(m.mtime).toISOString() : undefined,
              content: includeMemoryContent
                ? m.content.length > MAX_MEMORY_CHARS
                  ? m.content.slice(0, MAX_MEMORY_CHARS) + '\n…(truncated)'
                  : m.content
                : undefined,
            })),
            plans: p.plans.map((pl) => ({
              tool: pl.tool,
              path: tildify(pl.path),
              content: pl.content.length > MAX_MEMORY_CHARS ? pl.content.slice(0, MAX_MEMORY_CHARS) + '\n…(truncated)' : pl.content,
            })),
            todos: p.todos,
            sessions: p.sessions.slice(0, sessionLimit).map((s) => ({
              tool: s.tool,
              id: s.id,
              title: s.title,
              branch: s.branch,
              start: s.start ? new Date(s.start).toISOString() : undefined,
              end: s.end ? new Date(s.end).toISOString() : undefined,
              running: s.running || undefined,
              archived: s.archived || undefined,
              models: s.models,
              userMessages: s.userMessages,
              assistantMessages: s.assistantMessages,
              toolCalls: s.toolCalls,
              tokens: s.tokens,
              costUSD: s.costUSD,
              firstPrompt: s.firstPrompt,
              lastPrompt: s.lastPrompt,
              lastReply: s.lastReply,
              commits: s.commits,
              transcript: s.file ? tildify(s.file) : undefined,
            })),
            recentPrompts: p.prompts.slice(0, 20).map((x) => ({
              tool: x.tool,
              ts: x.ts ? new Date(x.ts).toISOString() : undefined,
              text: x.text,
            })),
          });
        }

        case 'search_history': {
          const query = strArg(args, 'query', 200);
          if (!query) return errText('query is required.');
          const r = hasDateArgs(args) ? parseRange(args) : undefined;
          if (typeof r === 'string') return errText(r);
          const limit = intArg(args, 'limit', 15, 1, 100);
          const hitsPerProject = intArg(args, 'hitsPerProject', 4, 1, 50);
          const scan = await getScan();
          const results = search(scan.projects, r ? corpusInRange(scan.corpus, r) : scan.corpus, query, hitsPerProject);
          return okJson({
            query,
            range: r ? { from: r.from, to: r.to, label: r.label } : undefined,
            totalProjects: results.length,
            results: results.slice(0, limit).map((x) => ({
              id: x.id,
              name: x.name,
              path: tildify(x.path),
              score: x.score,
              hits: x.hits.map((h) => ({ kind: h.kind, ts: h.ts ? new Date(h.ts).toISOString() : undefined, snippet: h.snippet })),
            })),
          });
        }

        case 'get_history': {
          const r = parseRange(args);
          if (typeof r === 'string') return errText(r);
          const filter = strArg(args, 'project', 200);
          const brief = boolArg(args, 'brief', false);
          const limit = intArg(args, 'limit', 60, 1, 5000);
          const format = strArg(args, 'format', 20) ?? 'markdown';
          if (format !== 'markdown' && format !== 'json') return errText('format must be "markdown" or "json".');
          const scan = await getScan();
          const projects = filterProjects(scan.projects, filter);
          if (filter && !projects.length) return errText(`No project matches "${filter}".`);
          const h = buildHistory(projects, scan.history, r);
          return format === 'json' ? okJson(h) : okText(historyMarkdown(h, { limit, brief }));
        }

        case 'get_stats': {
          const filter = strArg(args, 'project', 200);
          const days = args.days === undefined || args.days === null ? undefined : intArg(args, 'days', 30, 1, 3650);
          const scan = await getScan();
          const projects = filterProjects(scan.projects, filter);
          if (filter && !projects.length) return errText(`No project matches "${filter}".`);
          return okJson(computeStats(projects, { days }));
        }

        case 'get_health': {
          const r = hasDateArgs(args) ? parseRange(args) : makeRange({ days: 30 });
          if (typeof r === 'string') return errText(r);
          const filter = strArg(args, 'project', 200);
          const scan = await getScan();
          const projects = filterProjects(scan.projects, filter);
          if (filter && !projects.length) return errText(`No project matches "${filter}".`);
          return okJson(computeHealth(projects, r, parseBudgets(process.env.AIRECALL_BUDGET)));
        }

        case 'get_timesheet': {
          const r = parseRange(args);
          if (typeof r === 'string') return errText(r);
          const filter = strArg(args, 'project', 200);
          const format = strArg(args, 'format', 20) ?? 'text';
          if (format !== 'text' && format !== 'json') return errText('format must be "text" or "json".');
          const scan = await getScan();
          const projects = filterProjects(scan.projects, filter);
          if (filter && !projects.length) return errText(`No project matches "${filter}".`);
          const h = buildHistory(projects, scan.history, r);
          if (format === 'json')
            return okJson({
              from: h.from,
              to: h.to,
              label: h.label,
              totalMs: h.totals.activeMs,
              byDay: h.byDay.map((d) => ({ day: d.day, activeMs: d.activeMs, projects: d.projects.map((p) => ({ name: p.name, activeMs: p.activeMs })) })),
            });
          return okText(timesheetText(h));
        }

        case 'list_skills': {
          const filter = strArg(args, 'filter', 200);
          const projectQuery = strArg(args, 'project', 400);
          const only = strArg(args, 'only', 40);
          if (only && !['unused', 'updates', 'deprecated', 'removable'].includes(only))
            return errText('only must be one of: unused, updates, deprecated, removable.');
          const includeProjectSkills = boolArg(args, 'includeProjectSkills', false);
          const scan = await getScan();
          let project: Project | undefined;
          if (projectQuery) {
            const res = resolveProject(scan.projects, projectQuery);
            if (!res.project) return errText(res.error!);
            project = res.project;
          }
          const inv = skillInventory(scan.projects, project);
          let rows = inv.skills;
          if (!project && !includeProjectSkills) rows = rows.filter((r) => !r.projectPath);
          if (filter) {
            const q = filter.toLowerCase();
            rows = rows.filter((r) => `${r.name} ${r.description ?? ''} ${r.path ?? ''}`.toLowerCase().includes(q));
          }
          if (only === 'unused') rows = rows.filter((r) => !r.sessions && r.origin !== 'missing');
          else if (only === 'updates') rows = rows.filter((r) => r.flags.some((f) => f.kind === 'update'));
          else if (only === 'deprecated') rows = rows.filter((r) => r.flags.some((f) => f.kind === 'deprecated'));
          else if (only === 'removable') rows = rows.filter((r) => r.flags.some((f) => f.kind === 'remove'));
          return okJson({
            total: rows.length,
            sessions: inv.sessions,
            thin: inv.thin,
            skills: rows.map((r) => ({
              name: r.name,
              description: r.description,
              origin: r.origin,
              kind: r.kind,
              path: r.path ? tildify(r.path) : undefined,
              projectPath: r.projectPath ? tildify(r.projectPath) : undefined,
              tools: r.tools,
              agentCalls: r.agent,
              userCalls: r.you,
              sessions: r.sessions,
              offeredIn: r.offeredIn,
              listTokens: r.listTokens,
              lastUsed: r.lastUsed ? new Date(r.lastUsed).toISOString() : undefined,
              active: r.active,
              flags: r.flags,
            })),
          });
        }

        case 'get_session_trace': {
          const id = strArg(args, 'sessionId', 128);
          if (!id || id.length < 6) return errText('sessionId must be at least 6 characters.');
          const limit = intArg(args, 'limit', 30, 1, 500);
          const format = strArg(args, 'format', 20) ?? 'text';
          if (format !== 'text' && format !== 'json') return errText('format must be "text" or "json".');
          const scan = await getScan();
          const all = scan.projects.flatMap((p) => p.sessions);
          const s = all.find((x) => x.id === id) ?? all.find((x) => x.id.startsWith(id));
          if (!s) return errText(`No session matches "${id}".`);
          if (!canTrace(s))
            return errText(`Timelines are only available for Claude Code sessions with a transcript on disk (this is ${TOOLS[s.tool]?.label ?? s.tool}${s.archived ? ', transcript deleted' : ''}).`);
          const trace = await buildTrace(s);
          if (!trace) return errText(`Could not read transcript for session "${s.id}".`);
          return format === 'json' ? okJson(trace) : okText(traceText(trace, limit));
        }

        case 'get_transcript': {
          const id = strArg(args, 'sessionId', 128);
          if (!id || id.length < 6) return errText('sessionId must be at least 6 characters.');
          const max = intArg(args, 'maxChars', 40_000, 1000, 100_000);
          const scan = await getScan();
          const hits = scan.projects.flatMap((p) => p.sessions.filter((s) => s.id === id || s.id.startsWith(id)).map((s) => ({ p, s })));
          const hit = hits.find((x) => x.s.id === id) ?? (hits.length === 1 ? hits[0] : undefined);
          if (!hit) return errText(hits.length ? `"${id}" matches ${hits.length} sessions; give more of the id.` : `No session matches "${id}".`);
          const { archivedMarkdown, transcriptMarkdown } = await import('./archive.ts');
          const { p, s } = hit;
          const md = s.archived && s.archive ? archivedMarkdown(s.archive) : await transcriptMarkdown(s.tool, s.id, s.file, { title: s.title, project: p.path, start: s.start, end: s.end, prompts: scan.history.get(p.id) });
          return okText(md.length > max ? `…(earlier part left out: ${md.length - max} characters)\n\n${md.slice(-max)}` : md);
        }

        default:
          return errText(`Unknown tool "${name}".`);
      }
    } catch (e) {
      return errText((e as Error).message || 'Tool execution failed.');
    }
  }

  /** Handle one parsed JSON-RPC object. Returns undefined for notifications (no id). */
  return async function handleMessage(msg: unknown): Promise<JsonRpcResponse | undefined> {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg))
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    const m = msg as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(m, 'id');
    const id = hasId && (typeof m.id === 'string' || typeof m.id === 'number' || m.id === null) ? (m.id as string | number | null) : null;
    if (m.jsonrpc !== '2.0' || typeof m.method !== 'string')
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };

    // Notifications (no id) must never receive a response.
    if (!hasId) return undefined;

    const params = m.params && typeof m.params === 'object' && !Array.isArray(m.params) ? (m.params as Record<string, unknown>) : undefined;

    switch (m.method) {
      case 'initialize': {
        const reqVer = typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined;
        const protocolVersion = reqVer && (SUPPORTED_VERSIONS as readonly string[]).includes(reqVer) ? reqVer : SUPPORTED_VERSIONS[0];
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'airecall', version: version() },
            instructions:
              'AI Recall provides read-only local access to the user\'s AI coding projects, sessions, memory, prompts, token costs, agent health, timesheets, and skills across Claude Code, Codex, Copilot, Gemini CLI, Antigravity CLI, OpenCode, Qwen Code, Kimi Code, Goose, and Cline.',
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      case 'tools/call': {
        if (!params || typeof params.name !== 'string')
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: tool name required' } };
        const result = await callTool(params.name, params.arguments);
        return { jsonrpc: '2.0', id, result };
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${m.method}` } };
    }
  };
}

/**
 * Run the MCP server over newline-delimited JSON-RPC 2.0 on `input` / `output` (defaults: stdin/stdout).
 * Resolves once `input` ends and all pending responses have been written.
 */
export function runMcpStdio(
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  opts: McpServerOptions = {},
): Promise<void> {
  const handle = createMcpHandler(opts);
  let closed = false;
  const write = (res: JsonRpcResponse) => {
    if (!closed && !output.destroyed && output.writable) output.write(JSON.stringify(res) + '\n');
  };

  let buf = '';
  let overflowing = false;
  let chain: Promise<void> = Promise.resolve();

  const processLine = (raw: string) => {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) return;
    chain = chain.then(async () => {
      if (closed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      try {
        const reply = await handle(parsed);
        if (reply) write(reply);
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
      }
    });
  };

  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      output.off('error', onOutError);
      resolve();
    };
    const onOutError = () => {
      closed = true;
      finish();
    };
    output.on('error', onOutError);

    input.setEncoding('utf8');
    input.on('data', (chunk: string) => {
      if (closed) return;
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf('\n', start);
        if (nl < 0) {
          const rest = chunk.slice(start);
          if (!overflowing) {
            if (Buffer.byteLength(buf) + Buffer.byteLength(rest) > MAX_LINE_BYTES) {
              overflowing = true;
              buf = '';
            } else buf += rest;
          }
          break;
        }
        const piece = chunk.slice(start, nl);
        start = nl + 1;
        if (overflowing) {
          overflowing = false;
          chain = chain.then(() => write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } }));
          continue;
        }
        if (Buffer.byteLength(buf) + Buffer.byteLength(piece) > MAX_LINE_BYTES) {
          buf = '';
          chain = chain.then(() => write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } }));
          continue;
        }
        const line = buf + piece;
        buf = '';
        processLine(line);
      }
    });
    input.on('end', () => {
      if (overflowing) {
        overflowing = false;
        chain = chain.then(() => write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } }));
      } else if (buf.trim()) {
        const tail = buf;
        buf = '';
        processLine(tail);
      }
      void chain.finally(finish);
    });
    input.on('error', () => {
      void chain.finally(finish);
    });
  });
}
