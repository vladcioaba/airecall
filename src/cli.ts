import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { version } from './version.ts';

// node:sqlite (used read-only for Copilot todos) prints an ExperimentalWarning on every run; hide just that one.
{
  const emit = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: any[]) => {
    const msg = typeof warning === 'string' ? warning : warning?.message;
    if (typeof msg === 'string' && msg.includes('SQLite is an experimental feature')) return;
    return (emit as any)(warning, ...rest);
  }) as typeof process.emitWarning;
}
import { scanAll } from './scan.ts';
import { search } from './search.ts';
import { computeStats } from './stats.ts';
import { totalTokens } from './pricing.ts';
import type { Project, Tool } from './types.ts';
import { handoff, psq, resumeArgv, resumeCommand, shq, validPath, validSessionId } from './resume.ts';
import { HANDOFF_PROMPT, TOOL_IDS, TOOLS, isTool, onPath, startArgv, windowsLine } from './tools.ts';
import { forget, purge, STORE_FILE, summariesDir } from './store.ts';
import { ASK_PROMPT, PERIODS_HELP, buildHistory, corpusInRange, historyMarkdown, hm, makeRange, questionFile, summaryPrompt, timesheetText, type Range } from './history.ts';
import { computeAlerts, computeHealth, parseBudgets, type Alert, type Health } from './health.ts';
import { buildTrace, canTrace, findSession, traceText } from './trace.ts';
import { exportEvals, exportOtel } from './export.ts';
import { writeInto } from './handoff.ts';
import { cwdMark } from './terminal.ts';
import { HOME, clean, dayKey, oneLine, tildify } from './util.ts';

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

// colour only when the stream we're writing to is a terminal (set per command in main)
let useColor = !!process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = c('2'), bold = c('1'), red = c('31'), green = c('32'), yellow = c('33'), cyan = c('36'), magenta = c('35');

const badge = (t: Tool) => { const i = TOOLS[t]; return i ? c(`38;5;${i.ansi}`)(i.badge) : dim('??'); };

/**
 * Static shell function. Paste it into your rc file ONCE (`airecall init zsh >> ~/.zshrc`).
 * It never evals program output: `airecall go --handoff` prints `dir<TAB>tool<TAB>id`, and the
 * function cd's to the dir and runs a fixed command chosen by tool, with the id re-validated.
 */
/**
 * PowerShell equivalent: add to $PROFILE once (`airecall init powershell | Add-Content $PROFILE`,
 * after creating the profile folder, which a fresh Windows account doesn't have). Add-Content, not
 * `>>`: Windows PowerShell 5.1's `>>` writes UTF-16 and would mix encodings in an existing profile.
 * Calls the real airecall.cmd shim (Application) so the function doesn't recurse, never evaluates output.
 */
const POWERSHELL_FUNCTION = `# airecall: bare \`airecall\` opens the browser picker, then cd's + resumes the chosen session
function airecall {
  $exe = Get-Command airecall -CommandType Application, ExternalScript -ErrorAction Stop | Select-Object -First 1
  if ($args.Count -gt 0) { & $exe @args; return }
  $out = & $exe go --handoff
  if ($LASTEXITCODE -ne 0 -or -not $out) { return }
  $parts = ([string]($out | Select-Object -Last 1)).Split([char]9)
  if ($parts.Count -ne 3) { Write-Error 'airecall: bad handoff'; return }
  $dir, $tool, $id = $parts
  if (-not [System.IO.Path]::IsPathRooted($dir)) { Write-Error 'airecall: refusing path'; return }
  if ($id -and $id -cnotmatch '^([A-Za-z0-9][A-Za-z0-9._-]{0,127}|\+new|\+handoff)$') { Write-Error 'airecall: refusing session id'; return }
  if ($tool -cnotmatch '^[a-z][a-z0-9-]{0,31}$') { Write-Error 'airecall: unknown tool'; return }
  Set-Location -LiteralPath $dir
  # airecall itself maps the tool to its fixed resume command (and re-validates both)
  if ($id) { & $exe run $tool $id } else { & $exe run $tool }
}
`;

const SHELL_FUNCTION = `# airecall: bare \`airecall\` opens the browser picker, then cd's + resumes the chosen session
airecall() {
  if [ $# -ne 0 ]; then command airecall "$@"; return; fi
  local __out __dir __tool __id __tab
  __tab="$(printf '\\t')"
  __out="$(command airecall go --handoff)" || return
  __dir="\${__out%%"$__tab"*}"; __out="\${__out#*"$__tab"}"
  __tool="\${__out%%"$__tab"*}"; __id="\${__out#*"$__tab"}"
  case "$__dir" in /*) ;; *) echo "airecall: refusing path" >&2; return 1;; esac
  case "$__id" in +new|+handoff) ;; -*|*[!A-Za-z0-9._-]*) echo "airecall: refusing session id" >&2; return 1;; esac
  case "$__tool" in ''|-*|*[!a-z0-9-]*) echo "airecall: unknown tool" >&2; return 1;; esac
  cd -- "$__dir" || return
  # airecall itself maps the tool to its fixed resume command (and re-validates both)
  if [ -n "$__id" ]; then command airecall run "$__tool" "$__id"; else command airecall run "$__tool"; fi
}
`;

/** Help: one row per command; long commands put the description on the next line. */
function helpText(): string {
  const W = 44;
  const row = (cmd: string, desc: string) => (cmd.length <= W - 4 ? `  ${cmd.padEnd(W - 2)}${desc}` : `  ${cmd}\n${' '.repeat(W)}${desc}`);
  /** wrap a comma list to ~96 columns, continuation lines indented */
  const wrap = (items: string[], indent: number, first = indent) => {
    const lines: string[] = [];
    let cur = '';
    for (const it of items) {
      const next = cur ? `${cur}, ${it}` : it;
      if ((lines.length ? indent : first) + next.length > 96 && cur) {
        lines.push(cur + ',');
        cur = it;
      } else cur = next;
    }
    lines.push(cur);
    return lines.join('\n' + ' '.repeat(indent));
  };
  const sec = (title: string, rows: [string, string][]) => `${bold(title)}\n${rows.map(([c, d]) => row(c, d)).join('\n')}\n`;
  return [
    `${bold('AI Recall')} ${dim('v' + version())} — find, resume, summarize and monitor AI coding sessions.`,
    dim(`Local only. Reads: ${wrap(TOOL_IDS.map((t) => TOOLS[t]!.label), 2, 18)}`),
    '',
    sec('Find & resume', [
      ['airecall', 'browser picker; resumes the agent in this terminal'],
      ['airecall ui [--port N] [--no-open]', 'long-running dashboard'],
      ['airecall list [filter] [--json]', 'projects, newest first (or: airecall <filter>)'],
      ['airecall show <filter|#>', "one project's details"],
      ['airecall pick [filter]', 'terminal picker; prints the chosen path'],
      ['airecall search <words…> [range] [--json]', 'paths, titles, memory, plans, every prompt'],
      ['airecall go [--print|--path]', 'browser picker; prints the command or path'],
    ]),
    sec('History & summaries', [
      ['airecall history [filter] [range] [--brief] [--limit N] [--json]', 'per project: sessions, requests, replies, commits, cost'],
      ['airecall summarize [period] [--tool T] [--print]', 'an AI tool reads your history and writes a report'],
      ['airecall ask "<question>" [--tool T] [--print]', 'an AI tool answers from your history'],
      ['airecall timesheet [filter] [range] [--json]', 'active hours per project per day'],
    ]),
    sec('Health & cost', [
      ['airecall health [filter] [range] [--json]', 'tools, MCP servers, grouped failures, models, alerts'],
      ['airecall skills [words] [--unused|--updates|--deprecated|--removable] [--all] [--json]', 'your skills: use, on/off, context cost, updates, what to remove (--all: project skills too)'],
      ['airecall memory [filter] [--json]', 'memory notes: which reach the agent, are opened, and seem to help; plus what loads globally'],
      ['airecall move <from> <to> [--sessions id,…|all] [--memory file,…|all] [--files] [--dry-run]', "move a project's Claude Code sessions and memory (--files: the folder too); backed up first"],
      ['airecall move --list | --undo <id>', 'recent moves; put one back'],
      ['airecall clean <folder> [--tool T | --items key,…|all] [--keep] [--yes]', 'delete sessions, agent folders (.claude…) and what the tools keep about a folder; --tool: one tool only, project folder left alone; --keep: copy the conversations to the archive first; backed up first'],
      ['airecall bin | clean --undo <id> | clean --save <id> | clean --purge <id>', 'the recycle bin: what you deleted; restore one; save its conversations to the archive; delete one for good (Antigravity CLI conversations are deleted by agy then)'],
      ['airecall archive <folder> [--sessions id,…|all] [--yes]', "take a project's conversations out of their tools into the archive (readable .md + exact files); still listed"],
      ['airecall archive --list [--json] | --dir [path|default] | unarchive <id|folder>', 'archived conversations; where new ones go; put one back so it resumes again'],
      ['airecall transcript <session-id>', 'a conversation as readable markdown, to stdout (Claude Code, Codex, Copilot CLI)'],
      ['airecall check [--budget-day N] [--budget-week N] [--budget-month N] [--json]', 'alerts only; exit 1 if any (cron, status line)'],
      ['airecall trace <session-id> [--limit N] [--json]', "a session's model and tool calls: time, cost, failures"],
      ['airecall stats [filter] [--days N] [--json]', 'tokens and cost by tool, model, project, day'],
      ['airecall export [filter] [range] --format evals|otel [--content]', 'eval JSONL or OpenTelemetry traces, to stdout'],
    ]),
    sec('Index & setup', [
      ['airecall mcp', 'read-only MCP server over stdio (Claude Desktop, Cursor, VS Code, Claude Code)'],
      ['airecall forget <filter|session-id>', "remove sessions from airecall's index"],
      ['airecall purge', `delete the index (${tildify(STORE_FILE)})`],
      ['airecall init zsh|bash|powershell', 'print the optional shell function (below)'],
      ['airecall version | help', 'the installed version / this help'],
    ]),
    `${bold('Ranges')} ${dim('(history, search, health, timesheet, export, summarize)')}
  --period P        ${wrap(PERIODS_HELP.split(', '), 20)}
  --from D --to D   YYYY-MM-DD, today or yesterday; local days, both included; --to alone = that day
  --days N          the last N days
  Default: the last 7 days (health: 30). Running periods end today; q1…q4 alone = the latest
  one that has started. summarize also takes words: airecall summarize last quarter
`,
    `${bold('Examples')}
  airecall summarize last-quarter
  airecall history shop-api --period last-week
  airecall ask "what broke most often last month?"
  airecall health --period 7d
  airecall trace 4b8e8a51
  airecall export --period q3 --format otel > traces.json
`,
    `${bold('For AI agents')} ${dim('(put in CLAUDE.md / AGENTS.md)')}
  AI Recall (airecall) shows my past AI coding sessions, read-only and local.
  airecall history --period last-week: what I worked on, as Markdown.
  airecall search "<words>" --period 3m: past prompts, memory and sessions.
  airecall health: failing tools and MCP servers. Add --json for data;
  airecall help lists the rest.
`,
    `${bold('Environment')}
  AIRECALL_BUDGET="day=20,week=100,month=300"   budgets for alerts (USD, API-price estimate)
  AIRECALL_PORT=4545       default port for airecall ui
  AIRECALL_NO_INDEX=1      don't keep airecall's index · AIRECALL_INDEX_DAYS=365 retention
  AIRECALL_DATA=~/.airecall   where the index, summaries and questions live
  NO_COLOR=1               plain output
`,
    `${bold('Optional shell setup')} ${dim('(once; your shell stays in the project after the agent exits)')}
  airecall init zsh >> ~/.zshrc          ${dim('# bash: ~/.bashrc')}
  ${dim('# PowerShell (Windows): the first line creates the profile folder if it is missing')}
  New-Item -ItemType Directory -Force (Split-Path $PROFILE) | Out-Null
  airecall init powershell | Add-Content $PROFILE
`,
    `${bold('More')}
  Docs:    https://github.com/vladcioaba/airecall#readme
  Issues:  https://github.com/vladcioaba/airecall/issues
  Update:  npm install -g @walshard/airecall@latest
`,
  ].join('\n');
}

/**
 * "Resume here": start the agent in the chosen folder, attached to this terminal.
 * A child process can't change the parent shell's directory, so the agent itself gets the
 * folder as its cwd. No shell parses the path: it only travels as `cwd`. The command line is
 * fixed words plus a validated session id. Projects without a CLI agent get a subshell.
 */
function runHere(dir: string, tool?: Tool, sessionId?: string, tip = true, startWith?: string[]): Promise<number> {
  const win = process.platform === 'win32';
  if (!validPath(dir)) {
    fail('refusing unsafe path');
    return Promise.resolve(1);
  }
  const agent = startWith ?? resumeArgv(tool, sessionId);
  const userShell = process.env.SHELL && path.isAbsolute(process.env.SHELL) ? process.env.SHELL : '/bin/sh';
  const argv = agent ?? (win ? ['powershell', '-NoLogo'] : [userShell]);
  process.stderr.write(dim(`→ ${tildify(dir)} · ${agent ? argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ') : 'new shell (exit to return)'}\n`));
  // Windows: agents are often .cmd shims, which Node won't spawn without a shell. The cmd.exe
  // line holds only catalog words, a validated id or the fixed handoff prompt, never the path.
  const line = win ? windowsLine(argv) : '';
  if (line === undefined) {
    fail('refusing to build that command line');
    return Promise.resolve(1);
  }
  // the terminal's title shows the tab's folder: make it the project's while the agent runs, ours after
  const tty = !win && process.env.TERM !== 'dumb' ? [process.stdout, process.stderr].find((s) => s.isTTY) : undefined;
  const mark = (d: () => string) => {
    try {
      if (tty) tty.write(cwdMark(d()));
    } catch {}
  };
  mark(() => dir);
  const child = win
    ? spawn('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { cwd: dir, stdio: 'inherit', windowsVerbatimArguments: true })
    : spawn(argv[0]!, argv.slice(1), { cwd: dir, stdio: 'inherit' });
  // Ctrl+C belongs to the agent now (it reaches the whole foreground group); don't die under it.
  const ignore = () => {};
  process.on('SIGINT', ignore);
  process.on('SIGQUIT', ignore);
  const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
  process.on('SIGTERM', forward('SIGTERM'));
  process.on('SIGHUP', forward('SIGHUP'));
  return new Promise((resolve) => {
    child.on('error', (e: NodeJS.ErrnoException) => {
      mark(() => process.cwd());
      fail(e.code === 'ENOENT' ? `${argv[0]} not found on PATH. Run it yourself: ${resumeCommand(dir, tool, sessionId) ?? dir}` : `could not start ${argv[0]}: ${e.message}`);
      resolve(127);
    });
    child.on('exit', (code, signal) => {
      mark(() => process.cwd());
      if (agent && tip) {
        const sh = win ? 'powershell' : path.basename(userShell) === 'bash' ? 'bash' : 'zsh';
        const rc = win ? '$PROFILE' : sh === 'bash' ? '~/.bashrc' : '~/.zshrc';
        process.stderr.write(dim(`\nback in your previous folder · to stay in the project after you quit: airecall init ${sh} >> ${rc}\n`));
      }
      resolve(code ?? (signal ? 1 : 0));
    });
  });
}

async function main(argv: string[]): Promise<void> {
  const [cmd = 'go', ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith('--')));
  const VALUED = ['--port', '--days', '--from', '--to', '--limit', '--tool', '--period', '--format', '--budget-day', '--budget-week', '--budget-month', '--sessions', '--memory', '--undo', '--items', '--purge', '--save'];
  const args = rest.filter((a, i) => !a.startsWith('--') && !VALUED.includes(rest[i - 1]!));
  const opt = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? (rest[i + 1] ?? '') : undefined;
  };
  const range = (period = opt('--period')): Range | string => {
    const d = opt('--days');
    return makeRange({ from: opt('--from'), to: opt('--to'), days: d === undefined ? undefined : Number(d), period });
  };
  const dated = () => ['--from', '--to', '--days', '--period'].some((f) => opt(f) !== undefined);
  /** a CLI that takes an opening prompt and is on PATH, or the one asked for */
  const pickAgent = (): string | undefined => {
    const want = opt('--tool');
    const tool = want ?? ['claude', 'codex', 'gemini', 'opencode', 'qwen'].find((t) => TOOLS[t]?.start && TOOLS[t]!.prompt && onPath(TOOLS[t]!.start![0]!));
    if (!tool || !isTool(tool) || !TOOLS[tool]!.start) {
      fail(want ? `unknown or non-terminal tool "${want}" (try: ${Object.keys(TOOLS).filter((t) => TOOLS[t]!.start).join(', ')})` : 'no AI CLI with a prompt option found on PATH; use --tool, or --print to copy the prompt');
      return undefined;
    }
    return tool;
  };
  const limit = (dflt: number, max: number) => {
    const v = opt('--limit');
    const n = v === undefined ? dflt : Math.floor(Number(v));
    return Number.isFinite(n) && n >= 1 ? Math.min(n, max) : dflt;
  };
  const filter = args.join(' ').toLowerCase();
  // interactive pickers draw on stderr; everything else on stdout
  if (cmd === 'pick' || cmd === 'go') useColor = !!process.stderr.isTTY && !process.env.NO_COLOR;

  switch (cmd) {
    case 'list':
    case 'ls': {
      const projects = await load(filter);
      if (flags.has('--json')) return void process.stdout.write(JSON.stringify(projects, null, 2) + '\n');
      printList(projects, process.stdout);
      return;
    }
    case 'search':
    case 's': {
      if (!filter) return fail('usage: airecall search <words…> [--from D --to D]');
      const dated = ['--from', '--to', '--days', '--period'].some((f) => opt(f) !== undefined);
      const r = dated ? range() : undefined;
      if (typeof r === 'string') return fail(r);
      const scan = await scanAll();
      const results = search(scan.projects, r ? corpusInRange(scan.corpus, r) : scan.corpus, filter, limit(4, 100));
      if (flags.has('--json')) return void process.stdout.write(JSON.stringify(results, null, 2) + '\n');
      if (!results.length) return fail(`nothing matches "${filter}"${r ? ` between ${r.from} and ${r.to}` : ''}`);
      const terms = filter.split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      // one pass over the plain text: a later term never matches inside the color codes of an earlier one
      const hl = (t: string) => (terms.length ? t.replace(new RegExp(terms.join('|'), 'gi'), (m) => yellow(m)) : t);
      for (const r of results.slice(0, dated ? 40 : 15)) {
        process.stdout.write(`${bold(r.name)}  ${dim(tildify(r.path))}\n`);
        for (const h of r.hits) process.stdout.write(`   ${magenta(h.kind.padEnd(8))} ${dim(h.ts ? dayKey(h.ts) : '·'.padEnd(10))} ${hl(oneLine(h.snippet, 140))}\n`);
      }
      process.stdout.write(dim(`\n${results.length} project${results.length === 1 ? "" : "s"} match\n`));
      return;
    }
    case 'stats':
    case 'statistics':
    case 'cost':
    case 'costs': {
      const i = rest.indexOf('--days');
      const days = i >= 0 ? Math.floor(Number(rest[i + 1])) || undefined : undefined;
      if (i >= 0 && (!days || days < 1 || days > 3650)) return fail('--days must be 1..3650');
      const q = filter;
      const projects = await load(q);
      const st = computeStats(projects, { days });
      if (flags.has('--json')) return void process.stdout.write(JSON.stringify(st, null, 2) + '\n');
      printStats(st, q);
      return;
    }
    case 'history':
    case 'log': {
      const r = range();
      if (typeof r === 'string') return fail(r);
      const scan = await scanAll();
      for (const e of scan.errors) process.stderr.write(yellow(`warn: ${e}\n`));
      const projects = filter ? matchProjects(scan, filter) : scan.projects;
      if (filter && !projects.length) return fail(`no project matches "${filter}"`);
      const h = buildHistory(projects, scan.history, r);
      if (flags.has('--json')) return void process.stdout.write(JSON.stringify(h, null, 2) + '\n');
      process.stdout.write(historyMarkdown(h, { limit: limit(60, 100_000), brief: flags.has('--brief') }));
      return;
    }
    case 'summarize':
    case 'summary': {
      // `airecall summarize last quarter` / `q3` / `past 3 months`: words after the command are the period
      const r = range(opt('--period') ?? (args.length ? args.join('-') : undefined));
      if (typeof r === 'string') return fail(r);
      const prompt = summaryPrompt(r);
      if (flags.has('--print')) return void process.stdout.write(prompt + '\n');
      const tool = pickAgent();
      if (!tool) return;
      const dir = summariesDir();
      if (!dir) return fail('cannot use ~/.airecall/summaries (not a private folder of yours)');
      const argv = startArgv(tool, prompt)!;
      if (!TOOLS[tool]!.prompt) process.stderr.write(yellow(`${TOOLS[tool]!.label} takes no opening prompt. Paste this:\n`) + prompt + '\n\n');
      process.exit(await runHere(dir, tool, undefined, false, argv));
    }
    case 'health': {
      const r = dated() ? range() : makeRange({ days: 30 });
      if (typeof r === 'string') return fail(r);
      const scan = await scanAll();
      const projects = filter ? matchProjects(scan, filter) : scan.projects;
      const h = computeHealth(projects, r, budgets());
      if (flags.has('--json')) return void process.stdout.write(JSON.stringify(h, null, 2) + '\n');
      printHealth(h, filter);
      return;
    }
    case 'skills': {
      // read-only here; turning skills on/off and removing them happens in the dashboard
      const { skillInventory } = await import('./skills.ts');
      const scan = await scanAll();
      const inv = skillInventory(scan.projects);
      let rows = inv.skills;
      if (filter) rows = rows.filter((r) => `${r.name} ${r.description ?? ''} ${r.path ?? ''}`.toLowerCase().includes(filter));
      if (flags.has('--unused')) rows = rows.filter((r) => !r.sessions && r.origin !== 'missing');
      for (const [flag, kind] of [['--updates', 'update'], ['--deprecated', 'deprecated'], ['--removable', 'remove']] as const) if (flags.has(flag)) rows = rows.filter((r) => r.flags.some((f) => f.kind === kind));
      if (!flags.has('--all')) rows = rows.filter((r) => !r.projectPath); // your own skills; --all adds every project's
      if (flags.has('--json')) return void process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
      if (!rows.length) return void process.stdout.write(dim(flags.has('--updates') ? 'Nothing to update.\n' : flags.has('--deprecated') ? 'Nothing deprecated.\n' : flags.has('--removable') ? 'Nothing to suggest removing.\n' : 'No skills found.\n'));
      const W = Math.min(40, Math.max(...rows.map((r) => r.name.length)));
      for (const r of rows) {
        const state = r.tools.map((t) => (t.mode === 'on' ? TOOLS[t.tool]?.short ?? t.tool : dim(`${TOOLS[t.tool]?.short ?? t.tool}:${t.mode}`))).join(' ');
        const use = r.sessions ? `${r.agent + r.you}× in ${r.sessions} session${r.sessions === 1 ? '' : 's'}` : r.active ? 'always on' : dim(inv.thin ? 'no use found' : 'never used');
        process.stdout.write(`${r.name.length > W ? r.name.slice(0, W - 1) + '…' : r.name.padEnd(W)}  ${dim(r.origin.padEnd(8))}  ${use.padEnd(24)}  ${r.listTokens ? dim(`~${r.listTokens} tok`) : ''}  ${state}\n`);
        for (const f of r.flags) process.stdout.write(`${' '.repeat(Math.min(W, 4))}${f.kind === 'update' ? '↑' : f.kind === 'deprecated' ? '!' : '−'} ${dim(f.text)}${f.cmd ? `  ${f.cmd}` : ''}\n`);
      }
      const idle = rows.filter((r) => !r.sessions && !r.active && r.listTokens && !r.projectPath); // project skills load only in their project
      if (inv.thin)
        process.stdout.write(dim(`\nOnly ${inv.sessions} session${inv.sessions === 1 ? ' is' : 's are'} still on disk: too few to tell which skills you don't use, so none are suggested for removal as unused yet.\nClaude Code deletes transcripts after 30 days; add "cleanupPeriodDays": 365 to ~/.claude/settings.json to keep a year.\n`));
      else if (idle.length) process.stdout.write(dim(`\n${idle.length} never-used skill${idle.length === 1 ? '' : 's'} add ~${idle.reduce((n, r) => n + r.listTokens, 0)} tokens to every Claude Code session. Turn them off or remove them in \`airecall ui\` → More → Skills.\n`));
      return;
    }
    case 'memory': {
      const { memoryReport, memoryText } = await import('./memory.ts');
      const scan = await scanAll();
      const projects = filter ? matchProjects(scan, filter) : scan.projects;
      if (filter && !projects.length) return fail(`no project matches "${filter}"`);
      const r = memoryReport(scan, projects);
      process.stdout.write(flags.has('--json') ? JSON.stringify(r, null, 2) + '\n' : memoryText(r));
      return;
    }
    case 'check': {
      // for cron, CI or a status line: prints alerts, exit 1 when there are any
      const scan = await scanAll();
      const alerts = computeAlerts(scan.projects, budgets());
      if (flags.has('--json')) process.stdout.write(JSON.stringify(alerts, null, 2) + '\n');
      else process.stdout.write(alerts.length ? alerts.map(alertLine).join('\n') + '\n' : dim('No alerts.\n'));
      process.exitCode = alerts.length ? 1 : 0;
      return;
    }
    case 'trace':
    case 'timeline': {
      const id = args[0];
      if (!id || id.length < 6) return fail('usage: airecall trace <session-id> [--limit N] [--json]   (6+ characters of the id)');
      const scan = await scanAll();
      const { session: s, matches } = findSession(scan.projects.flatMap((p) => p.sessions), id);
      if (!s) return fail(matches ? `"${id}" matches ${matches} sessions; give more of the id` : `no session "${id}"`);
      if (!canTrace(s)) return fail(`timelines are available for Claude Code sessions with a transcript on disk (this is ${TOOLS[s.tool]?.label ?? s.tool}${s.archived ? ', transcript deleted' : ''})`);
      const t = (await buildTrace(s))!;
      if (flags.has('--json')) return void process.stdout.write(JSON.stringify(t, null, 2) + '\n');
      process.stdout.write(traceText(t, limit(30, 100_000)));
      return;
    }
    case 'export': {
      const format = opt('--format') ?? 'evals';
      if (format !== 'evals' && format !== 'otel') return fail('usage: airecall export [filter] [--period P] --format evals|otel [--content]  (writes to stdout)');
      const r = dated() ? range() : undefined;
      if (typeof r === 'string') return fail(r);
      const scan = await scanAll();
      const projects = filter ? matchProjects(scan, filter) : scan.projects;
      if (format === 'otel') return void process.stdout.write(JSON.stringify(await exportOtel(projects, r, flags.has('--content'))) + '\n');
      const content = flags.has('--content');
      if (!content) process.stderr.write('airecall: prompts and replies left out (input/output); add --content to include them\n');
      for await (const line of exportEvals(projects, r, content)) process.stdout.write(line);
      return;
    }
    case 'timesheet':
    case 'hours': {
      const r = range();
      if (typeof r === 'string') return fail(r);
      const scan = await scanAll();
      const projects = filter ? matchProjects(scan, filter) : scan.projects;
      const h = buildHistory(projects, scan.history, r);
      if (flags.has('--json')) return void process.stdout.write(JSON.stringify({ from: h.from, to: h.to, label: h.label, totalMs: h.totals.activeMs, byDay: h.byDay.map((d) => ({ day: d.day, activeMs: d.activeMs, projects: d.projects.map((p) => ({ name: p.name, activeMs: p.activeMs })) })) }, null, 2) + '\n');
      process.stdout.write(timesheetText(h));
      return;
    }
    case 'ask': {
      const question = args.join(' ').trim();
      if (!question) return fail('usage: airecall ask "what did I work on last week?" [--tool claude] [--print]');
      if (question.length > 4000) return fail('question is too long (4000 characters max)');
      if (flags.has('--print')) return void process.stdout.write(`${ASK_PROMPT}\n\n(QUESTION.md would contain: ${question})\n`);
      const tool = pickAgent();
      if (!tool) return;
      const dir = summariesDir('asks');
      if (!dir) return fail('cannot use ~/.airecall/asks (not a private folder of yours)');
      writeInto(dir, 'QUESTION.md', questionFile(clean(question)));
      if (!TOOLS[tool]!.prompt) process.stderr.write(yellow(`${TOOLS[tool]!.label} takes no opening prompt. Paste this:\n`) + ASK_PROMPT + '\n\n');
      process.exit(await runHere(dir, tool, undefined, false, startArgv(tool, ASK_PROMPT)!));
    }
    case 'show': {
      const projects = await load('');
      const p = resolveOne(projects, filter);
      if (!p) return fail(`no project matches "${filter}"`);
      printDetail(p);
      return;
    }
    case 'pick': {
      const projects = await load(filter);
      if (!projects.length) return fail('no projects found');
      if (projects.length === 1 && resumeCommand(projects[0].path)) return void process.stdout.write(projects[0].path + '\n');
      printList(projects, process.stderr);
      const ans = await ask('pick #: ');
      const p = projects[Number(ans) - 1];
      if (!p) return fail('cancelled');
      if (!resumeCommand(p.path)) return fail('refusing unsafe path');
      process.stdout.write(p.path + '\n');
      return;
    }
    case 'ui':
    case 'serve':
    case 'go': {
      const pickMode = cmd === 'go' || flags.has('--pick');
      const i = rest.indexOf('--port');
      // pick mode uses a random free port so it never clashes with a long-running `airecall ui`
      const port = i >= 0 ? Number(rest[i + 1]) : pickMode ? 0 : Number(process.env.AIRECALL_PORT ?? 4545);
      if (!Number.isInteger(port) || port < 0 || port > 65535) return fail('--port must be 0..65535');
      const { startServer } = await import('./server.ts');
      const output = !pickMode || flags.has('--handoff') ? undefined : flags.has('--path') ? 'path' : flags.has('--print') ? 'command' : undefined;
      const choice = await startServer({ port, open: !flags.has('--no-open'), pick: pickMode, output });
      if (!pickMode) return;
      if (!choice) {
        fail('no project chosen (closed from the browser, or the tab was closed)');
        process.exit(1);
      }
      const { path: dir, tool, sessionId, kind } = choice;
      const fresh = kind === 'start' && tool ? startArgv(tool, choice.handoff ? HANDOFF_PROMPT : undefined) : undefined;
      // Default: run the agent right here, in the project folder (no shell setup needed).
      const interactive = process.stdin.isTTY && process.stdout.isTTY;
      if (interactive && !flags.has('--handoff') && !output)
        process.exit(await runHere(dir, tool, sessionId, true, fresh));
      // the shell function gets `dir<TAB>tool<TAB>id`, with +new / +handoff in place of an id to start fresh
      const out = flags.has('--handoff')
        ? fresh
          ? validPath(dir) && !dir.includes('\t') && `${dir}\t${tool}\t${choice.handoff ? '+handoff' : '+new'}`
          : handoff(dir, tool, sessionId)
        : output === 'path'
          ? (resumeCommand(dir) && dir)
          : fresh
            ? validPath(dir) &&
              (process.platform === 'win32'
                ? `Set-Location -LiteralPath ${psq(dir)}; ${fresh.map((a) => (/^[A-Za-z0-9._/:@-]+$/.test(a) ? a : psq(a))).join(' ')}`
                : `cd ${shq(dir)} && ${fresh.map((a) => (/^[A-Za-z0-9._/:@-]+$/.test(a) ? a : shq(a))).join(' ')}`)
            : resumeCommand(dir, tool, sessionId);
      if (!out) {
        fail('refusing unsafe path or session id');
        process.exit(1);
      }
      process.stdout.write(out + '\n');
      process.exit(0);
    }
    case 'run': {
      // used by the shell function after it cd's: `airecall run <tool> [session-id]`
      const [tool, id] = rest.filter((a) => !a.startsWith('--'));
      if (!isTool(tool)) return fail('usage: airecall run <tool> [session-id | +new | +handoff]');
      if (id === '+new' || id === '+handoff') {
        const argv = startArgv(tool, id === '+handoff' ? HANDOFF_PROMPT : undefined);
        if (!argv) return fail(`${tool} has no terminal command`);
        process.exit(await runHere(process.cwd(), tool, undefined, false, argv));
      }
      if (!resumeArgv(tool) || (id !== undefined && !validSessionId(id))) return fail('usage: airecall run <tool> [session-id | +new | +handoff]');
      process.exit(await runHere(process.cwd(), tool, id, false));
    }
    case 'init': {
      const shell = (args[0] ?? (process.platform === 'win32' ? 'powershell' : 'zsh')).toLowerCase();
      if (['powershell', 'pwsh', 'ps'].includes(shell)) process.stdout.write(POWERSHELL_FUNCTION);
      else if (['zsh', 'bash', 'sh'].includes(shell)) process.stdout.write(SHELL_FUNCTION);
      else return fail(`unsupported shell "${shell}" — use zsh, bash or powershell`);
      return;
    }
    case 'move': {
      const mv = await import('./move.ts');
      if (flags.has('--list')) {
        const list = mv.listMoves();
        if (!list.length) return void process.stdout.write(dim('No moves yet.\n'));
        for (const m of list) process.stdout.write(`${m.id}  ${tildify(m.from)} → ${tildify(m.to)}  ${dim(`${m.sessions} sessions, ${m.memory} memory${m.folder ? ', folder' : ''}${m.undone ? ', undone' : ''}`)}\n`);
        return;
      }
      const undo = opt('--undo');
      if (undo !== undefined) {
        try {
          const r = mv.undoMove(undo);
          process.stdout.write(`Undone: ${tildify(r.record.to)} → ${tildify(r.record.from)}\n`);
          for (const s of r.skipped) process.stdout.write(dim(`  left as is: ${s}\n`));
          return;
        } catch (e) {
          return fail((e as Error).message);
        }
      }
      if (args.length !== 2) return fail('usage: airecall move <from> <to> [--sessions id,…|all] [--memory file,…|all] [--files] [--dry-run]');
      const from = mv.resolveTarget(args[0]), to = mv.resolveTarget(args[1]);
      if (!from || !to) return fail('give full folder paths (or ~/…)');
      const scan = await scanAll();
      const p = scan.projects.find((x) => x.path === from);
      if (!p) return fail(`AI Recall knows no project at ${tildify(from)}`);
      const plan = mv.planMove(scan.projects, p, to);
      const w = (s: string) => process.stdout.write(s + '\n');
      w(`${bold('Move')} ${tildify(from)} → ${tildify(to)}`);
      for (const x of plan.problems) w(red(`  ✗ ${x}`));
      w(`  folder: ${plan.folderNote}`);
      const whole = flags.has('--files') || plan.alreadyMoved;
      const list = (v: string | undefined, all: string[]) => (v === undefined ? (whole ? all : []) : v === 'all' ? all : [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))]);
      const sessions = list(opt('--sessions'), plan.sessions.filter((s) => !s.live).map((s) => s.id));
      const memory = list(opt('--memory'), plan.memory.filter((m) => !m.conflict).map((m) => m.name));
      // ■ moves, □ stays where it is
      const box = (on: boolean) => (on ? '■' : dim('□'));
      for (const s of plan.sessions) w(`  ${box(sessions.includes(s.id))} session ${s.id}  ${oneLine(s.title ?? '', 60)}${s.live ? red('  (open: close it first)') : ''}`);
      for (const m of plan.memory) w(`  ${box(memory.includes(m.name))} memory  ${m.name}${m.conflict ? red('  (the new folder has one by that name)') : ''}`);
      if (plan.sessions.length || plan.memory.length) w(dim('  (■ moves, □ stays)'));
      for (const x of plan.notMoved) w(dim(`  · ${x}`));
      if (plan.problems.length) return process.exit(1);
      const unknownS = sessions.filter((id) => !plan.sessions.some((s) => s.id === id));
      if (unknownS.length) return fail(`unknown session${unknownS.length === 1 ? '' : 's'}: ${unknownS.join(', ')}`);
      const liveS = plan.sessions.find((s) => sessions.includes(s.id) && s.live);
      if (liveS) return fail(`"${liveS.title ?? liveS.id}" is still open or was just used: close that session first.`);
      const unknownM = memory.filter((name) => !plan.memory.some((m) => m.name === name));
      if (unknownM.length) return fail(`unknown memory file${unknownM.length === 1 ? '' : 's'}: ${unknownM.join(', ')}`);
      const clashM = plan.memory.find((m) => memory.includes(m.name) && m.conflict);
      if (clashM) return fail(`the new folder already has a memory file named ${clashM.name}.`);
      if (flags.has('--files') && !plan.canMoveFolder) return fail(plan.folderNote || 'the folder cannot move');
      if (!flags.has('--files') && !plan.alreadyMoved && !sessions.length && !memory.length) return fail('nothing to move: add --files, or pick --sessions and --memory (ids above, or "all")');
      if (flags.has('--dry-run')) return void w(dim(`\ndry run: would move ${[flags.has('--files') && 'the folder', `${sessions.length} sessions`, `${memory.length} memory files`].filter(Boolean).join(', ')}`));
      try {
        const r = mv.runMove(scan.projects, p, to, { sessions, memory, folder: flags.has('--files') });
        w(green(`\nMoved ${[r.folder && 'the folder', `${r.sessions} sessions`, `${r.memory} memory files`].filter(Boolean).join(', ')}.`) + dim(` Backup: ${r.backup}. Undo: airecall move --undo ${r.id}`));
      } catch (e) {
        return fail((e as Error).message);
      }
      return;
    }
    case 'bin':
      flags.add('--list');
    // falls through: `airecall bin` = `airecall clean --list`
    case 'clean': {
      const cl = await import('./clean.ts');
      const w = (s: string) => process.stdout.write(s + '\n');
      const what = (c: { sessions: number; project: number; home: number; memory?: number; bytes: number }) =>
        [c.sessions && `${c.sessions} sessions`, c.project && `${c.project} in the project`, c.home && `${c.home} in your home folder`, c.memory && `${c.memory} memory note${c.memory === 1 ? '' : 's'}`].filter(Boolean).join(', ') + ` (${size(c.bytes)})`;
      if (flags.has('--list')) {
        const list = cl.listCleans(5000).filter((c) => !c.undone);
        if (!list.length) return void w(dim('The recycle bin is empty.'));
        for (const c of list) w(`${c.id}  ${c.shown}  ${dim(what(c) + (c.pending ? `, ${c.pending} conversation${c.pending === 1 ? '' : 's'} its tool deletes on --purge` : '') + (c.sessions ? (c.saved >= c.sessions ? ', conversations saved in the archive' : ', conversations not saved anywhere else') : ''))}`);
        return void w(dim('\nrestore: airecall clean --undo <id> · keep its conversations: airecall clean --save <id> · delete for good: airecall clean --purge <id>'));
      }
      const undo = opt('--undo'), purgeId = opt('--purge'), saveId = opt('--save');
      try {
        if (saveId !== undefined) {
          const { archiveFromBin } = await import('./archive.ts');
          const binPath = cl.listCleans(5000).find((c) => c.id === saveId)?.path;
          const scan = binPath ? await scanAll() : undefined;
          const proj = scan && binPath ? scan.projects.find((x) => x.path === binPath) : undefined;
          const r = await archiveFromBin(saveId, proj ? scan!.history.get(proj.id) : undefined);
          w(`Saved ${r.items.length} conversation${r.items.length === 1 ? '' : 's'} to ${tildify(r.archive)}`);
          for (const s of r.skipped) w(dim(`  not saved: ${s}`));
          return;
        }
        if (undo !== undefined) {
          const r = cl.undoClean(undo);
          w(`Restored: ${r.record.shown}`);
          for (const s of r.skipped) w(dim(`  left as is: ${s}`));
          return;
        }
        if (purgeId !== undefined) {
          const r = await cl.purgeClean(purgeId);
          return void w(`Deleted for good: ${r.shown}.`);
        }
      } catch (e) {
        return fail((e as Error).message);
      }
      if (args.length !== 1) return fail('usage: airecall clean <folder> [--tool T | --items key,…|all] [--yes]   (airecall clean --list | --undo <id> | --purge <id>)');
      const { resolveTarget } = await import('./move.ts');
      const at = resolveTarget(args[0]);
      if (!at) return fail('give the full folder path (or ~/…)');
      const scan = await scanAll();
      const p = scan.projects.find((x) => x.path === at);
      if (!p) return fail(`AI Recall knows no project at ${tildify(at)}`);
      const plan = cl.planClean(scan.projects, p);
      w(`${bold(plan.exists ? 'Clean up' : 'Delete')} ${plan.shown}${plan.exists ? '' : dim(' (folder gone)')}`);
      for (const x of plan.items)
        w(`  ${x.on && !x.blocked ? '■' : '□'} ${x.key}  ${oneLine(x.label, 70)}${x.blocked ? red(`  (${x.blocked})`) : ''}${x.group !== 'session' ? dim(`  ${x.shown.join(', ')}`) : ''}`);
      for (const x of plan.notCleaned) w(dim(`  · ${x}`));
      const v = opt('--items'), only = opt('--tool');
      if (v !== undefined && only !== undefined) return fail('use --tool or --items, not both');
      if (only !== undefined && !plan.items.some((x) => x.tool === only && x.group !== 'project')) {
        if (p.tools.includes(only)) return fail(`${TOOLS[only]?.label ?? only} keeps its sessions here in its own database: delete them in ${TOOLS[only]?.label ?? only}`);
        return fail(`no ${only} data to delete here (tools in this project: ${p.tools.join(', ')})`);
      }
      // --tool: that tool's sessions and home-folder entries only; nothing in the project folder
      const keys = only !== undefined
        ? plan.items.filter((x) => x.tool === only && x.group !== 'project' && !x.blocked && (x.group === 'session' || x.on)).map((x) => x.key)
        : v === undefined ? plan.items.filter((x) => x.on && !x.blocked).map((x) => x.key) : v === 'all' ? plan.items.filter((x) => !x.blocked).map((x) => x.key) : v.split(',').map((x) => x.trim()).filter(Boolean);
      if (!keys.length) return void w(dim('\nnothing to delete'));
      const keep = flags.has('--keep') || flags.has('--keep-transcripts');
      const convs = keys.filter((k) => k.startsWith('s:') && plan.items.find((x) => x.key === k)?.shown.length).length;
      if (!flags.has('--yes')) return void w(dim(`\nwould delete ${keys.length} item${keys.length === 1 ? '' : 's'}${only !== undefined ? `: ${keys.join(', ')}` : ' (■ by default; pick with --items or --tool)'}. Add --yes to do it.`) + (convs && !keep ? dim(`\n${convs} conversation${convs === 1 ? ' goes' : 's go'} to the recycle bin; after --purge they can't be read or resumed. Add --keep to copy them to the archive first.`) : ''));
      const { archiveSessions, deleteArchived } = await import('./archive.ts');
      let kept;
      try {
        if (keep) kept = await archiveSessions(scan.projects, p, keys.filter((k) => k.startsWith('s:')), { remove: false, prompts: scan.history.get(p.id) });
        let r;
        try {
          r = cl.runClean(scan.projects, p, keys, (kept?.items ?? []).map((x) => `s:${x.tool}:${x.id}`));
        } catch (e) {
          for (const it of kept?.items ?? []) try { deleteArchived(it.dir); } catch {}
          throw e;
        }
        w(green(`\nMoved to the recycle bin: ${what(r)}.`) + dim(` Restore: airecall clean --undo ${r.id} · delete for good: airecall clean --purge ${r.id}`));
        if (kept) w(dim(`A copy of ${kept.items.length} conversation${kept.items.length === 1 ? '' : 's'} is in ${tildify(kept.archive)}${kept.skipped.length ? ` (not copied: ${kept.skipped.join('; ')})` : ''}.`));
      } catch (e) {
        return fail((e as Error).message);
      }
      return;
    }
    case 'archive': {
      const ar = await import('./archive.ts');
      const w = (s: string) => process.stdout.write(s + '\n');
      if (flags.has('--dir')) {
        const v = args[0];
        if (v === undefined) {
          const dir = ar.archiveDir();
          w(tildify(dir));
          const warn = ar.gitWarning(dir);
          if (warn) w(red(warn));
          return;
        }
        try {
          const r = ar.setArchiveDir(v === 'default' ? undefined : v);
          w(`New archives go to ${tildify(r.dir)}`);
          if (r.warning) w(red(r.warning));
        } catch (e) {
          return fail((e as Error).message);
        }
        return;
      }
      if (flags.has('--list')) {
        const items = ar.listArchive();
        if (flags.has('--json')) return void w(JSON.stringify(items, null, 2));
        if (!items.length) return void w(dim(`Nothing archived yet (${tildify(ar.archiveDir())}).`));
        for (const x of items) w(`${x.id}  ${TOOLS[x.tool]?.label ?? x.tool}  ${oneLine(x.title ?? '', 60)}  ${dim(`${tildify(x.project)} · ${size(x.bytes)}${x.inTool ? ' · also in its tool' : ''}`)}\n  ${dim(tildify(x.dir))}`);
        return void w(dim('\nread: open its transcript.md · put back: airecall unarchive <id>'));
      }
      if (args.length !== 1) return fail('usage: airecall archive <folder> [--sessions id,…|all] [--yes]   (airecall archive --list | --dir [path|default])');
      const { resolveTarget } = await import('./move.ts');
      const at = resolveTarget(args[0]);
      if (!at) return fail('give the full folder path (or ~/…)');
      const scan = await scanAll();
      const p = scan.projects.find((x) => x.path === at);
      if (!p) return fail(`AI Recall knows no project at ${tildify(at)}`);
      const cl = await import('./clean.ts');
      const xs = cl.planClean(scan.projects, p).items.filter((x) => x.group === 'session' && x.shown.length);
      const v = opt('--sessions');
      const pick = v === undefined || v === 'all' ? xs.filter((x) => !x.blocked) : xs.filter((x) => v.split(',').map((y) => y.trim()).includes(x.key.split(':')[2]!));
      w(`${bold('Archive')} ${tildify(p.path)} ${dim(`→ ${tildify(ar.archiveDir())}`)}`);
      for (const x of xs) w(`  ${pick.includes(x) ? '■' : '□'} ${x.key.split(':')[2]}  ${TOOLS[x.tool!]?.label ?? x.tool}  ${oneLine(x.label, 60)}${x.blocked ? red(`  (${x.blocked})`) : ''}`);
      if (!pick.length) return void w(dim('\nnothing to archive'));
      if (!flags.has('--yes')) return void w(dim(`\nwould archive ${pick.length} conversation${pick.length === 1 ? '' : 's'}: they leave their tool, a readable .md and the exact files go to the archive. Add --yes to do it.`));
      try {
        const r = await ar.archiveSessions(scan.projects, p, pick.map((x) => x.key), { remove: true, prompts: scan.history.get(p.id) });
        w(green(`\nArchived ${r.items.length} conversation${r.items.length === 1 ? '' : 's'} to ${tildify(r.archive)}.`) + dim(' Put one back: airecall unarchive <id>'));
        for (const s of r.skipped) w(dim(`  left alone: ${s}`));
      } catch (e) {
        return fail((e as Error).message);
      }
      return;
    }
    case 'unarchive': {
      const ar = await import('./archive.ts');
      if (args.length !== 1) return fail('usage: airecall unarchive <session-id | archive folder>');
      const q = args[0]!;
      const hit = path.isAbsolute(q) || q.startsWith('~') ? q.replace(/^~(?=$|[\\/])/, HOME) : ar.listArchive().find((x) => x.id === q)?.dir;
      if (!hit) return fail(`nothing archived with id ${q} (airecall archive --list)`);
      try {
        const r = ar.unarchive(hit);
        process.stdout.write(r.kept ? `Put back ${r.restored} file${r.restored === 1 ? '' : 's'}; the archive copy stays:\n${r.skipped.map((s) => '  ' + s).join('\n')}\n` : `Put back in ${TOOLS[r.item.tool]?.label ?? r.item.tool}: ${tildify(r.item.project)} · resume it as usual\n`);
      } catch (e) {
        return fail((e as Error).message);
      }
      return;
    }
    case 'transcript': {
      if (args.length !== 1) return fail('usage: airecall transcript <session-id>   (markdown to stdout)');
      const scan = await scanAll();
      const id = args[0]!;
      const p = scan.projects.find((x) => x.sessions.some((s) => s.id === id));
      const s = p?.sessions.find((x) => x.id === id);
      if (!p || !s) return fail(`no session ${id}`);
      const ar = await import('./archive.ts');
      if (s.archived && s.archive) return void process.stdout.write(ar.archivedMarkdown(s.archive));
      process.stdout.write(await ar.transcriptMarkdown(s.tool, s.id, s.file, { title: s.title, project: p.path, start: s.start, end: s.end, prompts: scan.history.get(p.id) }));
      return;
    }
    case 'mcp': {
      const { runMcpStdio } = await import('./mcp.ts');
      await runMcpStdio();
      return;
    }
    case 'forget': {
      if (!args.length) return fail('usage: airecall forget <project filter | session id>');
      const q = args.join(' ');
      const n = forget((e) => e.id === q || e.path.toLowerCase().includes(q.toLowerCase()));
      process.stdout.write(`${n} session${n === 1 ? '' : 's'} removed from ${tildify(STORE_FILE)}\n`);
      return;
    }
    case 'purge':
      process.stdout.write(purge() ? `deleted ${tildify(STORE_FILE)}\n` : 'nothing to delete\n');
      return;
    case 'version':
    case '--version':
    case '-v':
    case '-V':
      process.stdout.write(`airecall ${version()}\n`);
      return;
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(helpText());
      return;
    default:
      // unknown options must not silently turn into a project search (e.g. old builds: `-v` listed projects)
      if (cmd.startsWith('-')) {
        fail(`unknown option "${cmd}" — try: airecall help`);
        process.exitCode = 2;
        return;
      }
      // `airecall foo` == `airecall list foo`
      return main(['list', cmd, ...rest]);
  }
}

async function load(filter: string): Promise<Project[]> {
  const { projects, errors, corpus } = await scanAll();
  for (const e of errors) process.stderr.write(yellow(`warn: ${e}\n`));
  if (!filter) return projects;
  // rank by search score: path/title matches beat memory/prompt mentions
  const byId = new Map(projects.map((p) => [p.id, p]));
  return search(projects, corpus, filter).map((r) => byId.get(r.id)!);
}

/** history's project filter: path/name contains it, else full-text search. */
function matchProjects(scan: { projects: Project[]; corpus: Map<string, any> }, q: string): Project[] {
  const byPath = scan.projects.filter((p) => p.id === q || p.path.toLowerCase().includes(q));
  if (byPath.length) return byPath;
  const byId = new Map(scan.projects.map((p) => [p.id, p]));
  return search(scan.projects, scan.corpus, q).map((r) => byId.get(r.id)!);
}

function budgets() {
  const env = parseBudgets(process.env.AIRECALL_BUDGET);
  const flag = (n: string) => {
    const i = process.argv.indexOf(n);
    const v = i >= 0 ? Number(process.argv[i + 1]) : NaN;
    return Number.isFinite(v) && v > 0 ? v : undefined;
  };
  return { day: flag('--budget-day') ?? env.day, week: flag('--budget-week') ?? env.week, month: flag('--budget-month') ?? env.month };
}

const alertLine = (a: Alert) => `${a.level === 'over' ? red('✖') : yellow('⚠')} ${a.text}`;

function printHealth(h: Health, filter: string): void {
  const w = (s = '') => process.stdout.write(s + '\n');
  const head = (s: string) => w('\n' + cyan(bold(s)));
  const pct = (x: number) => (x * 100 >= 10 ? (x * 100).toFixed(0) : (x * 100).toFixed(1)) + '%';
  const secs = (ms?: number) => (ms === undefined ? '' : ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : hm(ms));
  const t = h.totals;
  const span = h.label && h.label !== h.from ? `${h.label} (${h.from} to ${h.to})` : `${h.from} to ${h.to}`;
  w(bold(`Agent health — ${span}${filter ? ` · projects matching "${filter}"` : ''}`));
  w(`  ${bold(num(t.toolCalls))} ${dim('tool calls')} · ${bold(String(t.toolErrors))} ${dim(`failed (${pct(t.toolCalls ? t.toolErrors / t.toolCalls : 0)})`)} · ${t.denied} ${dim('denied by you')} · ${t.apiErrors} ${dim('API errors')} · ${t.interrupts} ${dim('interruptions')} · ${t.sessions} ${dim('sessions')}`);
  if (h.alerts.length) {
    head('Alerts');
    for (const a of h.alerts) w('  ' + alertLine(a));
  }
  if (h.issues.length) {
    head('Issues (failures grouped across sessions)');
    for (const g of h.issues.slice(0, 15)) {
      w(`  ${String(g.count).padStart(4)}×  ${magenta((g.tool ?? g.kind).padEnd(12))} ${oneLine(g.title, 90)}  ${dim(`${g.sessions} session${g.sessions === 1 ? '' : 's'} · ${g.projects.slice(0, 3).join(', ')}${g.lastSeen ? ' · last ' + relDate(g.lastSeen).trim() : ''}`)}`);
      if (g.detail) w(dim(`          ↳ ${oneLine(g.detail, 110)}`));
    }
    if (h.issues.length > 15) w(dim(`  … ${h.issues.length - 15} more (--json)`));
  }
  const tools = h.tools.filter((x) => !x.server);
  if (tools.length) {
    head('Tools');
    for (const x of [...tools].sort((a, b) => b.calls - a.calls).slice(0, 15))
      w(`  ${x.name.padEnd(22).slice(0, 22)} ${String(x.calls).padStart(6)} calls  ${x.errors ? red(String(x.errors).padStart(4) + ' failed') : dim('   0 failed')} ${pct(x.errorRate).padStart(6)}  ${dim(`avg ${secs(x.avgMs)}`.padEnd(12))} ${dim(x.denied ? `${x.denied} denied` : '')}`);
  }
  if (h.mcp.length) {
    head('MCP servers');
    for (const m of h.mcp.slice(0, 15))
      w(`  ${m.server.padEnd(22).slice(0, 22)} ${String(m.calls).padStart(6)} calls  ${m.errors ? red(String(m.errors).padStart(4) + ' failed') : dim('   0 failed')} ${pct(m.errorRate).padStart(6)}  ${dim(`avg ${secs(m.avgMs)}`.padEnd(12))} ${dim(m.calls ? `${m.tools.length} tools · ${m.projects.slice(0, 3).join(', ')}` : `configured in ${m.configuredIn} project${m.configuredIn === 1 ? '' : 's'}, never called`)}`);
  }
  const cmpRows = (title: string, rows: Health['models']) => {
    if (!rows.length) return;
    head(title);
    w(dim(`  ${''.padEnd(28)} ${'sessions'.padStart(8)} ${'requests'.padStart(8)} ${'$/request'.padStart(10)} ${'out/request'.padStart(12)} ${'tool fails'.padStart(10)} ${'median request'.padStart(15)}`));
    for (const r of rows.slice(0, 10))
      w(`  ${clean(r.key).padEnd(28).slice(0, 28)} ${String(r.sessions).padStart(8)} ${String(r.requests).padStart(8)} ${(r.costPerRequest !== undefined ? money(r.costPerRequest) : '—').padStart(10)} ${(r.outputPerRequest !== undefined ? num(r.outputPerRequest) : '—').padStart(12)} ${(r.toolErrorRate !== undefined ? pct(r.toolErrorRate) : '—').padStart(10)} ${(secs(r.medianRequestMs) || '—').padStart(15)}`);
  };
  cmpRows('Models (per request)', h.models);
  cmpRows('Agent versions (per request)', h.versions);
  w(dim('\nCounts come from the agents\' own transcripts; Claude Code has the most detail. Budgets: AIRECALL_BUDGET="day=20,week=100,month=300"'));
}

function searchText(p: Project): string {
  return [p.path, ...p.sessions.map((s) => `${s.title ?? ''} ${s.firstPrompt ?? ''}`), ...p.memory.map((m) => m.description ?? '')]
    .join(' ')
    .toLowerCase();
}

function resolveOne(projects: Project[], q: string): Project | undefined {
  if (/^\d+$/.test(q)) return projects[Number(q) - 1];
  return (
    projects.find((p) => p.name.toLowerCase() === q) ??
    projects.find((p) => p.path.toLowerCase().includes(q)) ??
    projects.find((p) => searchText(p).includes(q))
  );
}

export function headline(p: Project): string {
  const s = p.sessions.find((x) => x.title && x.title !== '(running now)');
  if (s?.title) return s.title;
  const mem = p.memory.find((m) => m.type === 'project' && m.description);
  if (mem?.description) return mem.description;
  const prompt = p.prompts.find((x) => !/^[/!]/.test(x.text) && x.text.trim().split(/\s+/).length >= 4);
  if (prompt) return '> ' + prompt.text;
  return p.memory.find((m) => m.description)?.description ?? '';
}

function printList(projects: Project[], out: NodeJS.WriteStream): void {
  const width = out.columns ?? 120;
  const nameW = Math.min(36, Math.max(...projects.map((p) => tildify(p.path).length), 10));
  out.write(dim(`  #  ${'last'.padEnd(10)}  ${'tools'.padEnd(11)} ${'project'.padEnd(nameW)}  mem  summary\n`));
  projects.forEach((p, i) => {
    const running = p.sessions.some((s) => s.running);
    const mark = !p.exists ? red('✗') : running ? green('●') : ' ';
    const when = p.lastActive ? relDate(p.lastActive) : dim('—'.padEnd(10));
    // up to 4 badges of the tools this project used (fits the 11-char column), then +N
    const shown = p.tools.slice(0, p.tools.length > 4 ? 3 : 4).map(badge);
    if (p.tools.length > 4) shown.push(dim(`+${p.tools.length - 3}`));
    const tools = shown.join(' ') + ' '.repeat(Math.max(0, 11 - (shown.length * 3 - 1)));
    let name = tildify(p.path);
    if (name.length > nameW) name = '…' + name.slice(-(nameW - 1));
    const mem = p.memory.length ? magenta(String(p.memory.length).padStart(3)) : dim('  ·');
    const used = 2 + 1 + 1 + 10 + 2 + 11 + 1 + nameW + 2 + 3 + 2 + 3;
    const sum = oneLine(headline(p), Math.max(10, width - used));
    out.write(`${String(i + 1).padStart(3)}${mark} ${when}  ${tools} ${bold(name.padEnd(nameW))}  ${mem}  ${dim(sum)}\n`);
  });
  out.write(dim(`\n${projects.length} projects · ● running  ✗ folder missing · ${TOOL_IDS.filter((t) => projects.some((p) => p.tools.includes(t))).map((t) => `${TOOLS[t]!.badge} ${t}`).join('  ')}\n`));
}

function printDetail(p: Project): void {
  const w = (s = '') => process.stdout.write(s + '\n');
  const h = (s: string) => w('\n' + cyan(bold(s)));
  w(bold(p.name) + '  ' + dim(tildify(p.path)) + (p.exists ? '' : red('  (folder missing)')));
  w(
    [
      `tools: ${p.tools.join(', ')}`,
      p.git?.branch && `branch: ${p.git.branch}`,
      p.lastActive && `last active: ${new Date(p.lastActive).toLocaleString()}`,
      `sessions: ${p.totals.sessions}`,
      `prompts: ${p.promptCount}`,
      p.totals.costUSD > 0 && `cost: $${p.totals.costUSD.toFixed(2)}`,
    ]
      .filter(Boolean)
      .join(dim('  ·  ')),
  );
  if (p.git?.remote) w(dim(`remote: ${clean(p.git.remote)}`));

  if (p.memory.length) {
    h(`Memory (${p.memory.length})`);
    for (const m of p.memory) w(`  ${magenta((m.type ?? '-').padEnd(9))} ${m.name}${m.description ? dim('  — ' + oneLine(m.description, 90)) : ''}`);
  }
  if (p.todos.length) {
    h('Todos');
    for (const t of p.todos) w(`  ${t.status === 'done' ? green('✓') : t.status === 'in_progress' ? yellow('▶') : '○'} ${oneLine(t.title, 140)}`);
  }
  if (p.instructions.length) {
    h('Agent files in project');
    w('  ' + p.instructions.map((i) => i.name).join(dim('  ·  ')));
  }
  if (p.claudeConfig?.mcpServers.length) w(dim(`  MCP servers: ${p.claudeConfig.mcpServers.join(', ')}`));
  if (p.sessions.length) {
    h(`Sessions (${p.sessions.length})`);
    for (const s of p.sessions.slice(0, 12)) {
      const when = s.end ?? s.start;
      const bits = [
        s.userMessages ? `${s.userMessages} msg` : '',
        s.toolCalls ? `${s.toolCalls} tools` : '',
        s.costUSD ? `$${s.costUSD.toFixed(2)}` : '',
        s.branch ? `⎇ ${s.branch}` : '',
      ].filter(Boolean);
      w(`  ${badge(s.tool)} ${when ? relDate(when) : ''.padEnd(10)} ${s.running ? green('● ') : ''}${s.title ?? dim(s.firstPrompt ?? s.id)}  ${dim(bits.join(' · '))}`);
    }
  }
  if (p.prompts.length) {
    h('Recent prompts');
    for (const x of p.prompts.slice(0, 8)) w(`  ${dim(relDate(x.ts))} ${oneLine(x.text, 100)}`);
  }
}

const money = (n: number) => (n >= 100 ? `$${n.toFixed(0)}` : n >= 1 ? `$${n.toFixed(2)}` : n > 0 ? `$${n.toFixed(3)}` : '$0');
const num = (n: number) => (n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n)));
const bar = (v: number, max: number, width = 20) => {
  const n = max > 0 ? Math.max(v > 0 ? 1 : 0, Math.round((v / max) * width)) : 0;
  return c('38;5;173')('█'.repeat(n)) + ' '.repeat(width - n);
};
const TOOL_NAME: Record<string, string> = Object.fromEntries(TOOL_IDS.map((t) => [t, TOOLS[t]!.label]));

function printStats(st: ReturnType<typeof computeStats>, filter: string): void {
  const w = (s = '') => process.stdout.write(s + '\n');
  const h = (s: string) => w('\n' + cyan(bold(s)));
  const t = st.totals;
  const scope = (st.window.days ? `last ${st.window.days} days` : 'all time') + (filter ? ` · projects matching "${filter}"` : '');
  w(bold(`Usage & cost — ${scope}`));
  w(dim(`cost = recorded by the agent when available, else estimated at Anthropic API list prices (${st.pricingAsOf}); subscriptions don't bill per token`));
  w();
  w(`  ${bold(money(t.cost))} ${dim('≈ cost')}   ${bold(num(totalTokens(t.tokens)))} ${dim('tokens')}   ${bold(String(t.sessions))} ${dim('sessions')}${t.premiumRequests ? `   ${bold(String(t.premiumRequests))} ${dim('Copilot premium requests')}` : ''}`);
  w(dim(`  input ${num(t.tokens.input)} · output ${num(t.tokens.output)} · cache read ${num(t.tokens.cacheRead)} · cache write ${num(t.tokens.cacheWrite)}`));
  w(dim(`  recorded ${money(t.recordedCost)} · estimated ${money(t.estimatedOnlyCost)}${t.unpricedTokens ? ` · ${num(t.unpricedTokens)} tokens on unpriced (non-Anthropic) models` : ''}`));

  const tools = Object.entries(st.byTool).sort((a, b) => b[1].cost - a[1].cost || totalTokens(b[1].tokens) - totalTokens(a[1].tokens));
  if (tools.length) {
    h('By tool');
    const max = Math.max(...tools.map(([, b]) => totalTokens(b.tokens)));
    for (const [tool, b] of tools)
      w(`  ${(TOOL_NAME[tool] ?? tool).padEnd(16)} ${bar(totalTokens(b.tokens), max)} ${num(totalTokens(b.tokens)).padStart(7)}  ${(b.cost > 0 || !b.unpricedTokens ? money(b.cost) : 'n/a').padStart(8)}  ${dim(b.sessions + ' sessions')}`);
  }

  const models = Object.entries(st.byModel).sort((a, b) => b[1].cost - a[1].cost || totalTokens(b[1].tokens) - totalTokens(a[1].tokens));
  if (models.length) {
    h('By model');
    const max = Math.max(...models.map(([, b]) => b.cost || 0));
    for (const [m, b] of models)
      w(`  ${clean(m).padEnd(28)} ${bar(b.cost, max, 16)} ${num(totalTokens(b.tokens)).padStart(7)}  ${(b.priced ? money(b.cost) : 'n/a').padStart(8)}  ${dim(`out ${num(b.tokens.output)} · cache read ${num(b.tokens.cacheRead)}`)}`);
  }

  if (st.byProject.length) {
    h('Top projects');
    const max = Math.max(...st.byProject.map((p) => p.cost));
    for (const p of st.byProject.slice(0, 12))
      w(`  ${tildify(p.path).slice(-34).padEnd(34)} ${bar(p.cost, max, 14)} ${(p.cost > 0 || !p.unpricedTokens ? money(p.cost) : 'n/a').padStart(8)}  ${num(p.tokens).padStart(7)}  ${dim(p.sessions + ' sess · ' + relDate(p.lastActive).trim())}`);
  }

  if (st.daily.some((d) => d.tokens)) {
    const blocks = '▁▂▃▄▅▆▇█';
    const max = Math.max(...st.daily.map((d) => d.cost));
    const spark = st.daily.map((d) => (d.cost ? blocks[Math.min(7, Math.floor((d.cost / max) * 7.999))] : dim('·'))).join('');
    const sum = st.daily.reduce((n, d) => n + d.cost, 0);
    h(`Daily (est. cost, last ${st.daily.length} days)`);
    w(`  ${st.daily[0].day.slice(5)} ${spark} ${st.daily.at(-1)!.day.slice(5)}   ${money(sum)} total · peak day ${money(max)}`);
    w(dim('  counts only days whose transcripts are still on disk or in the airecall index'));
  }

  const ca = st.claudeAllTime;
  if (ca && !filter && !st.window.days) {
    h(`Claude Code all-time ${dim(`(its own stats-cache.json, as of ${ca.asOf ?? '?'})`)}`);
    const stale = ca.asOf ? (Date.now() - Date.parse(ca.asOf)) / 864e5 : 0;
    w(`  ${bold(money(ca.costUSD || ca.estCostUSD))} ${dim(ca.costUSD ? 'recorded cost' : '≈ API-price equivalent')}   ${bold(String(ca.totalSessions ?? '?'))} ${dim('sessions')}   ${bold(num(ca.totalMessages ?? 0))} ${dim('messages')}   ${dim('since ' + (ca.firstSessionDate?.slice(0, 10) ?? '?'))}`);
    for (const m of ca.models.slice(0, 6)) w(`  ${clean(m.model).padEnd(28)} ${num(m.tokens).padStart(7)}  ${(m.costUSD ? money(m.costUSD) : m.estCostUSD !== undefined ? '≈' + money(m.estCostUSD) : 'n/a').padStart(9)}`);
    if (ca.busiestHours.length) w(dim(`  busiest hours: ${ca.busiestHours.map((x) => `${String(x.hour).padStart(2, '0')}:00`).join(', ')}`));
    if (!ca.costUSD && ca.estCostUSD) w(dim('  lower bound: this file has no cache-TTL split, so all cache writes are priced at the 5-minute rate'));
    if (stale > 7) w(yellow(`  note: Claude stopped updating this file ${Math.round(stale)} days ago — newer usage is only in the sections above`));
  }
}

function relDate(ms: number): string {
  const d = (Date.now() - ms) / 86400000;
  const s = d < 1 / 24 ? 'just now' : d < 1 ? `${Math.round(d * 24)}h ago` : d < 14 ? `${Math.round(d)}d ago` : new Date(ms).toISOString().slice(0, 10);
  return s.padEnd(10);
}

function ask(q: string): Promise<string> {
  return new Promise((resolve) => {
    let input: NodeJS.ReadableStream & { destroy?: () => void };
    try {
      // Windows has no /dev/tty; its console input is CONIN$ (works even when stdout is captured)
      input = fs.createReadStream('', { fd: fs.openSync(process.platform === 'win32' ? 'CONIN$' : '/dev/tty', 'r') });
    } catch {
      if (!process.stdin.isTTY) return resolve('');
      input = process.stdin;
    }
    const rl = readline.createInterface({ input, output: process.stderr });
    rl.question(q, (a) => {
      rl.close();
      if (input !== process.stdin) input.destroy?.();
      resolve(a.trim());
    });
  });
}

function fail(msg: string): void {
  process.stderr.write(red(msg) + '\n');
  process.exitCode = 1;
}

main(process.argv.slice(2)).catch((e) => {
  process.stderr.write(red(String(e?.stack ?? e)) + '\n');
  process.exit(1);
});
