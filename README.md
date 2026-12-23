# <img src="https://raw.githubusercontent.com/vladcioaba/airecall/main/docs/icon.svg" width="40" height="40" align="top" alt=""> AI Recall

**One local dashboard, CLI and MCP server for all your AI coding sessions:** Claude Code, Codex, GitHub
Copilot, Gemini CLI, Antigravity CLI and more. Find any project, resume it, search what you asked,
see tokens and cost, and keep or clean up old conversations.

[![npm](https://img.shields.io/npm/v/@walshard/airecall?label=npm)](https://www.npmjs.com/package/@walshard/airecall)
[![CI](https://github.com/vladcioaba/airecall/actions/workflows/ci.yml/badge.svg)](https://github.com/vladcioaba/airecall/actions/workflows/ci.yml)
[![node](https://img.shields.io/node/v/@walshard/airecall)](package.json)
[![zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

```bash
npx -y @walshard/airecall ui          # try it: opens the dashboard on 127.0.0.1, nothing leaves your machine
npm i -g @walshard/airecall          # install the `airecall` command
```

![Project view: sessions to resume, tokens and cost](https://raw.githubusercontent.com/vladcioaba/airecall/main/docs/screenshot-project.png)

<details><summary>Usage &amp; cost view</summary>

![Usage and cost across tools, models and projects](https://raw.githubusercontent.com/vladcioaba/airecall/main/docs/screenshot-stats.png)

</details>

<sub>Screenshots use demo data.</sub>

`airecall` finds every folder you used an AI coding tool in, even when you forgot the path, and shows
its sessions, memory, last replies, tokens and cost. One project can hold sessions from many tools: Claude
Code, GitHub Copilot (CLI and VS Code), Codex, Gemini CLI, Antigravity CLI, OpenCode, Qwen Code, Kimi Code,
Goose, Cline, Roo Code and Kilo Code. Pick one in the browser and your terminal lands in it, resuming the session.

- **Continue in ▾** hands a project from one tool to another: AI Recall writes `.airecall/HANDOFF.md`
  (last request and reply, recent prompts, plans, memory, links to the full transcripts) and starts the
  next tool asking it to read that file first.
- **New project** starts any installed tool in any folder.
- **Move to…** moves a project to another folder: its Claude Code sessions (so `claude --resume` finds
  them there), its Claude Code memory with the matching MEMORY.md lines, its `~/.claude.json` settings, and,
  if you want, the folder itself. Also for a session started in the wrong folder: tick just that one.
  You see a preview first; everything replaced is kept in `~/.airecall/moved/` and **Undo** puts it back.
  Open sessions are refused. Other tools' sessions stay where they are.
- **Clean up…** deletes what you pick: a project's sessions (all or some, Claude Code, Codex, Copilot CLI,
  Gemini CLI, Antigravity CLI, OpenCode, Qwen Code, Kimi), its agent folders and files (`.claude/`, `.codex/`, `.gemini/`…; `CLAUDE.md`
  and other instruction files only if you tick them), and what the tools keep about the folder in your home
  folder: Claude Code's project folder and memory, its `~/.claude.json` entry, its lines in Claude Code's
  prompt history, Codex's trust entry, Gemini CLI's project folder. The project's own files are never
  touched. With several tools in one project, **⋯ → Delete <tool> data…** (or *Delete for: <tool> only*
  in Clean up) takes just that tool's sessions and home-folder entries, leaving the other tools and the
  project folder alone. Each session row also has its own **Delete**.
- **Recycle bin** (the bin button under the title, or `b`; `airecall bin`): everything you delete goes
  here first (`~/.airecall/cleaned/`). **Restore** puts it back; **Delete for good** (or **Empty recycle
  bin**) is the only step that can't be undone. Antigravity CLI and OpenCode keep conversations in databases
  only they should edit, so in the bin they are just hidden, untouched; Delete for good has `agy conversations
  clean` or `opencode session delete` delete them (skipping a conversation still open there, which stays in the bin). Delete for good warns
  how many conversations it would lose; **Save conversations** copies them to the archive first.
- **Archive** (the archive button, or `a`; `airecall archive`): keep conversations outside the AI tools,
  readable and ready to put back. **⋯ → Archive conversations…** takes a project's conversations out of
  their tools (shorter resume lists) and keeps a readable `transcript.md` (text that looks like a key,
  token or password hidden) and the exact files; AI Recall keeps listing them as *archived*, with their
  numbers, and **Read** / **Put back** (copies the files back, so `--resume` works again). Deleting can
  **Keep a copy** the same way, and the recycle bin can **Save conversations** before Delete for good.
  It lives in `~/.airecall/archive/` unless you pick another folder (a synced or backup one); a folder
  inside a git repository that doesn't ignore it gets a warning, since conversations can hold secrets.
  Readable copies are made for Claude Code, Codex and Copilot CLI; other tools get their prompts and the
  exact files.
- **A Claude Code folder that is a link** (synced elsewhere): Delete removes only the link by default; the
  files stay where it points (tick a session to send it to the recycle bin too).
- **A project whose folder is gone** shows two buttons. **Recover**: if you moved or renamed the folder,
  AI Recall suggests where it went (a similar name nearby); its sessions, memory and settings follow it,
  and its old prompts and sessions are listed under the new folder from then on. **Delete**: the same
  clean up as above, for a folder you removed on purpose.
- **Summarize…** picks a date range and starts an AI tool that reads your history for those days
  (`airecall history`) and writes a report per project. AI agents can query AI Recall the same way
  on their own: see [For AI agents](#for-ai-agents).
- **Agent health** (⚠, `airecall health`): tool and MCP server failure rates, failures grouped into
  issues across sessions, models and agent versions compared per request, and alerts for budgets,
  cost spikes, agents stuck in a loop and failing tools (`airecall check` for cron or a status line).
- **Timeline** (Sessions tab, `airecall trace <id>`): each request with its model and tool calls,
  time, tokens, cost and failures. **Timesheet**: active hours per project per day. **Export**:
  eval JSONL or OpenTelemetry GenAI traces for Sentry, Grafana or Langfuse. Commits made by an
  agent show on its session.
- **Global and the memory report** (top of the project list, `m`, `airecall memory`): top-level memory
  and instruction files, skills, MCP servers, agents, hooks and plugins; which memory notes reached a
  Claude Code session and were opened; and signs of whether they help: corrections, interruptions, failed
  tool calls and output per request with and without memory in context, and whether you still bring up
  what a feedback note says. These are correlations from your own transcripts, not proof.
- **Skills** (the toolbox button or `k`, a Skills tab per project, `airecall skills`): every skill your tools can
  load (your folders, project folders, Claude Code plugins and built-ins), which tools read each one,
  how often sessions used it, and how many tokens its line adds to every Claude Code session. Tabs:
  **Usage** (most used first; "always on" when a plugin's hooks or your status line run it every session), **Updatable** (a plugin's marketplace copy has a newer version, or a
  skill's git checkout is behind its upstream; you get the command to copy), **Deprecated** (old
  command files Claude Code loads as legacy commands, plugins dropped from their marketplace or
  blocklisted, skills marked `deprecated:`), **Can remove** (never used, unused for 90 days,
  a duplicate copy no tool needs, broken links, turned off everywhere), **Turned off**. Usage comes from the sessions still
  on disk plus the /commands in Claude Code's prompt history; with fewer than 20 sessions (Claude Code
  deletes transcripts after 30 days unless `cleanupPeriodDays` is higher) nothing is called unused yet.
  Turn a skill on or off per tool
  (Claude Code also has "name only" and "only when typed"), disable or uninstall a Claude Code plugin,
  or remove a skill folder (moved to `~/.airecall/removed-skills/`, never deleted). Session rows show
  the skills each session used.
- **More** (⋯, or `?`): **Discover CLIs** lists the tools AI Recall knows, with their pages and official
  install commands; then About (GitHub link), command line tips, keyboard shortcuts and the snippet
  for AI agents.
  The list lives in [`tools.json`](tools.json); see [CONTRIBUTING.md](CONTRIBUTING.md) to add a tool.

Read-only towards agent folders, except changes you click. Zero runtime dependencies, nothing leaves your machine — see [Security model](#security-model).

## Requirements

Node ≥ 22.13. No runtime dependencies.

## Install

```bash
npm install -g @walshard/airecall
```

Upgrading from the old package name? Run `npm uninstall -g walshard-ai-recall` first: both install the
`airecall` command.

Optional: `airecall init zsh >> ~/.zshrc` (or `~/.bashrc`) installs a small static shell function
(nothing eval'd at startup) so your shell also stays in the project folder after you quit the agent.

Windows (PowerShell):

```powershell
npm install -g @walshard/airecall
# optional, same as above (the first line creates the profile folder if it is missing):
New-Item -ItemType Directory -Force (Split-Path $PROFILE) | Out-Null
airecall init powershell | Add-Content $PROFILE
```

Then open a new PowerShell window. If it says running scripts is disabled, your execution policy
blocks profiles: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` allows local ones.

From source (development):

```bash
git clone https://github.com/vladcioaba/airecall && cd airecall
npm install && npm run build && npm link
node src/cli.ts list            # Node ≥ 23.6 runs the TypeScript sources directly
```

## Use

Then:

```bash
airecall                          # browser picker; terminal waits. "Resume here" → server stops,
                               # port closes, the agent resumes in this terminal, in the project
airecall list [filter] [--json]   # terminal only: all projects, newest first
airecall search <words…>          # terminal only: paths, titles, memory, plans, every prompt
                               # (--from / --to: only what happened in those days)
airecall history [filter] --from 2026-11-24 --to 2026-11-30   # what you did, per project (markdown, --json)
airecall history --period q3 --brief                         # overview of a long range
airecall summarize last-quarter   # start an AI tool that reads that history and writes a report
                               # (q1…q4, 2025-q3, 3m, past 6 months, last-month, this-year, 2026-11…)
airecall ask "what broke most often last month?"   # an AI tool answers from your history
airecall health [--period 30d]    # tools, MCP servers, grouped failures, models/versions, alerts
airecall memory [filter] [--json]   # memory notes: which reach the agent, are opened, seem to help; what loads globally
airecall skills [--unused|--updates|--deprecated|--removable] [--all]   # your skills: use, on/off, tokens, what to update or remove
airecall move ~/Work ~/Work/App --sessions <id> --memory <file.md>    # re-home sessions/memory (preview: --dry-run)
airecall move ~/old ~/new --files     # move the folder itself, with all its sessions and memory
airecall move --list | --undo <id>    # recent moves; put one back from ~/.airecall/moved/
airecall clean ~/old-project          # preview what Clean up would delete (■ = ticked by default)
airecall clean ~/old-project --yes    # do it (pick with --items key,…|all); backed up first
airecall clean ~/app --tool codex     # only Codex's sessions and settings for the folder; folder left alone
airecall bin                         # the recycle bin (= clean --list)
airecall clean --undo <id> | --purge <id>   # restore one; delete one for good
airecall clean --save <id>            # copy a bin entry's conversations to the archive first
airecall clean ~/old-project --keep --yes   # delete, keeping a copy of the conversations in the archive
airecall archive ~/app --yes          # take a project's conversations out of their tools into the archive
airecall archive --list | --dir [path|default]  # archived conversations; where new ones go
airecall unarchive <session-id>       # put one back, so it resumes again
airecall transcript <session-id>      # a conversation as readable markdown
airecall check                    # alerts only; exit 1 if any (AIRECALL_BUDGET="day=20,week=100")
airecall trace <session-id>       # a session's timeline (Claude Code)
airecall timesheet --period last-week   # active hours per project per day
airecall export --format otel > traces.json   # or --format evals; stdout only
airecall show <filter|#>          # terminal only: details
airecall stats [filter] [--days N] # terminal only: tokens + cost by tool, model, project, day
airecall pick [filter]            # terminal only: numbered picker, prints the path
airecall ui [--port 4545]         # long-running dashboard; open the printed one-time link
airecall mcp                      # read-only MCP server over stdio (Claude Desktop, Cursor, VS Code…)
airecall forget <filter|id>       # remove sessions from airecall's index
airecall purge                    # delete airecall's index
```

Picker details: random free port per run. **Resume here** starts the agent (`claude --resume <id>`,
`copilot --resume <id>` or `codex resume <id>`) in the project folder, attached to the terminal you
ran `airecall` from; when you quit it you're back in your previous folder (or still in the project,
with the optional shell function). **Resume in new window** opens another terminal window in the project
and resumes the session there (**Start new session…** defaults to a new window when there is nothing to resume), keeping the
picker open. When a project has sessions from more than one CLI, both buttons (and Copy resume cmd)
become menus that ask which one to resume, listing each tool's latest session; Enter opens that menu.
**Continue in ▾** lists the installed tools to hand the project to (a new window, or *here* in the
picker). **Open ▾** has Open Folder, Open Terminal in Folder (a plain shell) and Open in VS Code;
**⋯** has Move to… and Clean up….

New windows open in the terminal you started AI Recall from (Terminal, iTerm2, Ghostty, WezTerm, kitty,
Alacritty or Warp), else Terminal; on Windows, Windows Terminal, else PowerShell; on Linux `$TERMINAL`,
else `x-terminal-emulator`. More → Terminal picks another installed one. Warp can't be told to run a
command, so it opens in the folder with the command on your clipboard. On macOS the first resume asks
permission to control Terminal (or iTerm2). If macOS blocks the command, check **System Settings →
Privacy & Security → Automation** or choose another terminal. **Close** or Ctrl+C cancels. A closed
tab stops the picker about 2.5 minutes later.

`airecall go --print` prints the selected command (e.g. `cd '/path' && claude --resume <id>`).
Choosing **Write handoff and print command** also writes `.airecall/HANDOFF.md`.
`airecall go --path` prints only the folder path. Neither mode starts an agent.

## For AI agents

AI Recall's interface for LLMs is its CLI: every coding agent can run shell commands, so nothing needs
installing per tool. Ask your agent things like *"what did I work on last week?"* and tell it (or put
in `CLAUDE.md` / `AGENTS.md`):

```
To see my past AI coding work, run (read-only, local):
  airecall history --from YYYY-MM-DD --to YYYY-MM-DD     # per project: sessions, every request, last replies, cost
  airecall history <project> --from … --to … --limit 500 # one project, all requests
  airecall search <words> --from … --to …                # find where something was discussed
  airecall list --json                                   # every project folder
```

Dates are local days (`YYYY-MM-DD`, `today`, `yesterday`; `--days N` = the last N days), or a named
`--period`: `7d`, `2w`, `3m`, `1y`, `this-week`, `last-week`, `this-month`, `last-month`, `this-quarter`,
`last-quarter`, `q1`…`q4` (the latest one that has started), `2025-q3`, `this-year`, `last-year`, `2026`,
`2026-11`. `history` prints markdown written for both people and models (add `--json` for the data,
`--brief` for an overview without request texts). It lists each session's transcript path, so an agent
can open the full conversation when it needs more. For ranges over a month, `summarize` tells the
agent to read the `--brief` overview first, then one project at a time.

`airecall summarize <period> [--tool claude]` (or **Summarize…** in the dashboard) does this for you:
it starts the tool in `~/.airecall/summaries` with a fixed prompt to run those commands and save
`summary-<from>-to-<to>.md` there. Tools without an opening-prompt flag start empty and you paste the
prompt (`--print` shows it). What the agent reads goes to its model provider, like anything you type into it.

### MCP server (`airecall mcp`)

For clients without shell access (Claude Desktop) or editors/agents that prefer MCP (Cursor, VS Code,
Windsurf, Claude Code, Antigravity), AI Recall ships a built-in **read-only stdio MCP server** with zero
extra dependencies.

Claude Code:
```bash
claude mcp add airecall -- airecall mcp
```

Claude Desktop / Cursor / Windsurf / VS Code (`mcpServers`):
```json
{
  "mcpServers": {
    "airecall": {
      "command": "npx",
      "args": ["-y", "@walshard/airecall", "mcp"]
    }
  }
}
```
*(Or `"command": "airecall", "args": ["mcp"]` if installed globally.)*

Exposed tools (all marked `readOnlyHint: true`, local only, redacted; never deletes, moves or edits anything):
`list_projects`, `get_project`, `search_history`, `get_history`, `get_stats`, `get_health`, `get_timesheet`,
`list_skills`, `get_session_trace`, `get_transcript` (a conversation as markdown, archived ones too).
It is listed in the [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.vladcioaba/airecall) as `io.github.vladcioaba/airecall`.

### Antigravity plugin (`agy` / Antigravity App)

The `/airecall` skill and the read-only MCP server in one install:

```bash
agy plugin install https://github.com/vladcioaba/airecall/tree/main/plugin
```

### Claude Code plugin

The skill and the MCP server in one install (Claude Code 2.1.275 or later):

```
/plugin install airecall --marketplace vladcioaba/airecall
```

Or in two steps: `/plugin marketplace add vladcioaba/airecall`, then `/plugin install airecall@airecall`.
Claude then knows when to look up your past work (`/airecall:airecall`), and gets the read-only MCP tools
(started with `npx -y @walshard/airecall@… mcp`, so Node 22.13+ is needed).

### GitHub Copilot CLI & OpenAI Codex plugins

The same `plugin/` directory also ships marketplace catalogs for Copilot CLI (`.github/plugin/marketplace.json`)
and Codex (`.agents/plugins/marketplace.json` + `plugin/.codex-plugin/plugin.json`):

```bash
# GitHub Copilot CLI (skill + MCP server)
copilot plugin marketplace add vladcioaba/airecall
copilot plugin install airecall@airecall

# Skill-only one-liner for Copilot (CLI & VS Code), Codex, Cursor, Gemini CLI, OpenCode
npx skills add vladcioaba/airecall
```

Or copy [`plugin/skills/airecall/SKILL.md`](plugin/skills/airecall/SKILL.md) directly into
`~/.agents/skills/airecall/` (shared by Copilot, Codex, Gemini CLI and OpenCode) or `~/.claude/skills/airecall/`.

## Agent observability

Like Sentry's AI agent monitoring, but for the coding agents on your machine and without an SDK: the
agents already record every model call, tool call and failure in their transcripts.

| | What it shows | Where |
|---|---|---|
| Tools & MCP servers | calls, failures, calls denied (by you or a permission rule), time to result; MCP servers configured but never called | ⚠ view, `airecall health` |
| Issues | failures grouped across sessions (same tool, same message once numbers, paths and ids are ignored), with count, sessions, projects, first/last seen | ⚠ view, `airecall health` |
| Models & versions | per request: cost, output tokens, tool failure rate, median time. Did an agent upgrade change anything? | ⚠ view, `airecall health` |
| Alerts | budgets (`AIRECALL_BUDGET="day=20,week=100,month=300"` or `--budget-day`), today vs the 7-day average, the same tool call 5+ times in a row, tools failing 30%+, API error bursts | ⚠ view (dot on the button), `airecall check` |
| Timeline | each request → model calls (tokens, cost) → tool calls (time, failure) | Sessions tab → Timeline, `airecall trace` |
| Commits | commits an agent made, read from `git commit` output (git itself is never run) | session rows, `history`, handoffs |
| Active time | transcript activity up to 15 minutes apart, per project per day | `airecall timesheet`, `history` |
| Export | eval JSONL (first request → final reply, cost, failures) or OTLP/JSON GenAI spans (`invoke_agent`, `chat`, `execute_tool`); prompt and command text only with `--content` | `airecall export` |

Claude Code transcripts carry the most detail (timings, failures, denials, versions, commits); Copilot
CLI, Codex and Gemini CLI give calls and failures; the others give counts.

## Security model

Every agent's prompts, memory and costs end up in one place, so airecall treats its own data and
everything it reads as hostile:

- **Server:** binds and advertises `127.0.0.1` only. Every `/api/*` call needs a random per-run
  key, delivered in the URL fragment (never sent over the network). Other local users, processes
  and port-forwarders get `401`. The browser is started with a one-time link (`/open/<random>`) that
  forwards once to the page with the key and expires after 2 minutes, so what stays on the browser's
  command line (readable by other users with `ps`) is worthless; a second use is reported in your
  terminal. The link printed in your terminal does contain the key. The server also checks Host (against DNS rebinding), rejects
  cross-site fetches (`Sec-Fetch-Site`), requires an exact Origin and JSON on POSTs, and forbids
  framing (`frame-ancestors 'none'`, `X-Frame-Options: DENY`).
- **Shell handoff:** no `eval`. `airecall go --handoff` prints `dir<TAB>tool<TAB>session-id`, and the
  static shell function `cd`s and runs a fixed command chosen by tool. Session ids must look like
  ids (no `-flags`, no metacharacters), checked in Node and again in the shell.
- **Untrusted input:** all JSON fields are type-checked, and one bad record can't break the scan.
  Text is stripped of terminal control and bidi characters and secrets are redacted (API keys,
  PEM blocks, URL credentials, bearer tokens, `password=`...). Symlinked instruction or memory
  files are never read. Agent config JSON (`.mcp.json`, `settings*.json`) is shown with its
  values masked. Map keys are safe against prototype pollution.
- **Open ▾ (Folder, Terminal in Folder, VS Code) and new windows:** macOS uses "reveal in Finder"
  (`open -R`), and application bundles are never opened. Terminal and iTerm2 get the command as an
  osascript argument; Ghostty, WezTerm, kitty and Alacritty get it as separate `open --args` words, run by
  your login shell. On Windows the path is never placed inside a cmd.exe command line.
- **Move to…:** writes only after the preview, and only what you ticked. Each original goes to
  `~/.airecall/moved/<id>/` before anything changes; on any error the move rolls back. Undo leaves alone
  anything changed since (a resumed session, new memory). `~/.claude.json` gets a copy of the old
  folder's entry under the new path; the old entry stays. When the folder itself moved, AI Recall notes
  old path → new path in `~/.airecall/aliases.json` (used only while the old folder is gone).
- **Clean up / Delete:** writes only after the preview, and only what you ticked. Nothing is deleted
  outright: files and folders are moved to `~/.airecall/cleaned/<id>/`, removed lines and settings are
  saved there, and on any error everything is put back. Running sessions (or ones written in the last two
  minutes) are refused, and so is a tool's project folder while one of its sessions is kept. A project at
  your home folder is never offered its `.claude` etc. (those are the tools' own folders). Prompt-history
  files are rewritten in one swap, carrying over lines a tool appends meanwhile. Only **Delete for good**
  in the recycle bin (two clicks) or `airecall clean --purge <id>` deletes for good; for Antigravity CLI
  and OpenCode that runs `agy conversations clean --yes <id>…` or `opencode session delete <id>` (fixed
  words and checked ids, no shell).
- **Archive:** a copy is checked byte for byte before a conversation leaves its tool. Archive folders are
  private (0700) and never inside a tool's own folder (the tool would read the copies as sessions). Put
  back reads `meta.json` as untrusted: it only writes inside the tools' own folders, only from the archive's
  `raw/`, and never over a file that is there.
- **Several AI Recall windows or commands at once:** every change (Clean up, Restore, Delete for good,
  Move, skills, plugins, the index) takes `~/.airecall/write.lock`; a second one is refused with "Another
  AI Recall is … right now" and changes nothing. A lock left by a process that is gone is taken over. A
  session in the recycle bin stays hidden whichever window scanned last.
- **Handoff file:** only when you pick a tool under **Continue in ▾**, airecall writes `<project>/.airecall/HANDOFF.md`
  and a `.airecall/.gitignore` (`*`). It refuses if `.airecall` is a symlink and never writes through one.
  The next tool gets a fixed prompt (“Read .airecall/HANDOFF.md first…”), never project text on a command line.
- **Observability:** everything is computed locally from transcripts. `export` writes to stdout only
  and leaves prompt/command text out unless you pass `--content`. airecall's index keeps tool counts,
  commit hashes and active time, never failure messages, commit messages or commands.
- **History and summaries:** read-only output on stdout. AI Recall never calls a model: `summarize` starts
  the tool you choose with a fixed sentence holding two validated dates, in `~/.airecall/summaries`
  (folder 0700, refused if it is a symlink or not yours).
- **Skills:** only on your click, and only the setting each tool documents (from `tools.json`):

  | Tool | Skill folders (user · project) | Turn one off |
  |---|---|---|
  | Claude Code | `~/.claude/skills` · `.claude/skills` | `skillOverrides` in `~/.claude/settings.json` · `.claude/settings.local.json` |
  | Codex | `~/.agents/skills`, `~/.codex/skills` · `.agents/skills` | `[[skills.config]]` (`path`, `enabled = false`) in `~/.codex/config.toml` |
  | Copilot CLI | `~/.copilot/skills`, `~/.claude/skills`, `~/.agents/skills` · `.github/skills`, `.claude/skills`, `.agents/skills` | `disabledSkills` in `~/.copilot/settings.json` |
  | Gemini CLI | `~/.gemini/skills`, `~/.agents/skills` · `.gemini/skills`, `.agents/skills` | `skills.disabled` in `~/.gemini/settings.json` · `.gemini/settings.json` |
  | OpenCode | `~/.config/opencode/skills` (+ `.claude`, `.agents`) · `.opencode/skills` | `permission.skill.<name> = "deny"` in `opencode.json` |
  | Qwen, Kimi, Goose, Cline, VS Code | their documented folders | no per-skill setting: Remove only |

  Settings files keep every other key; a file with comments (JSONC) is refused rather than rewritten,
  and a symlinked file in your home folder is written through, not replaced. In a project folder (which
  may be a cloned repo), a skills folder, skill, command or settings file that links out of the project
  is not read, changed or removed. Skill names and paths come from AI Recall's own
  scan, never from the browser. Remove moves the folder into `~/.airecall/removed-skills/<time>-<name>/`
  with a `RESTORE.txt`; it refuses anything that is not directly inside a skills folder. Plugins are
  changed by Claude Code itself (`claude plugin enable|disable|uninstall --scope …`). Update checks
  are local only: the marketplace copies Claude Code already downloaded, and `git rev-list` against the
  remote refs of your last fetch (no network, no hooks). AI Recall never downloads an update; it shows
  the command (`claude plugin update …`, `git pull --ff-only`) for you to run.
- **Tool catalog:** `tools.json` ships with the package and is never fetched at runtime. Every entry is
  validated on load (plain-word commands, `https` links); a bad entry is skipped, not half-loaded.
  Install commands are only ever copied for you to run; airecall never installs anything.
- **airecall's index:** `~/.airecall/sessions.json` (directory 0700, file 0600, atomic write that
  never follows symlinks). It stores titles and numbers, no prompt text. Entries expire after 365
  days (`AIRECALL_INDEX_DAYS`), with a 10k-session cap. Remove data with `airecall forget <project|id>`
  or `airecall purge`. Disable the index with `AIRECALL_NO_INDEX=1`.

## FAQ

**Where did my Claude Code / Codex session go? I forgot the folder.** Run `airecall` (or `airecall ui`):
it lists every folder any AI coding tool was used in, newest first, with each session's title, first
prompt and last reply. Pick one and your terminal lands in the folder, resuming it.

**How do I resume a session from another tool?** **Continue in ▾** writes `.airecall/HANDOFF.md` (the
last request and reply, recent prompts, plans, memory) and starts the other tool reading it.

**How much did my AI coding cost this month?** `airecall stats` or the **$** button: tokens and API-price
cost per project, tool and model (cache reads and writes priced separately).

**Can my agent see what I worked on last week?** Yes: `airecall history --period last-week` prints
markdown for models, or add the MCP server (`claude mcp add airecall -- airecall mcp`).

**How do I keep a conversation before deleting a project?** Tick **Keep a copy** in Delete, use
**Archive conversations…**, or **Save conversations** in the recycle bin. You get a readable
`transcript.md` and the exact files; **Put back** makes it resumable again.

**Is anything uploaded?** No. AI Recall reads local files, serves the dashboard on `127.0.0.1` only behind
a random key, and has no telemetry. See [Security model](#security-model) and [SECURITY.md](SECURITY.md).

**Which tools are supported?** Claude Code, Codex, GitHub Copilot (CLI and VS Code), Gemini CLI,
Antigravity CLI, OpenCode, Qwen Code, Kimi Code, Goose, Cline, Roo Code, Kilo Code. See
[Data sources](#data-sources); to add one, see [CONTRIBUTING.md](CONTRIBUTING.md) (a `tools.json` entry,
plus a small adapter to read its sessions).

## Data sources

| Tool | Location | What we read |
|---|---|---|
| Claude Code | `~/.claude/projects/*/*.jsonl` | sessions: title, cwd, branch, tokens, cost, tools, models |
| | `~/.claude/history.jsonl` | every prompt + project (survives 30-day transcript cleanup) |
| | `~/.claude.json` → `projects` | project registry, MCP servers, last cost |
| | `~/.claude/projects/*/memory/*.md` | memory files (frontmatter type/description) |
| | `~/.claude/sessions/*.json` | currently running sessions |
| Copilot CLI | `~/.copilot/session-state/*/` | workspace.yaml, events.jsonl, plan.md, session.db todos |
| VS Code family | `…/User/workspaceStorage/*/chatSessions` | Copilot Chat sessions (Code, Insiders, Cursor, Windsurf, VSCodium) |
| Codex | `~/.codex/sessions/**/rollout-*.jsonl`, `~/.codex/archived_sessions/` | sessions: prompts (not Codex's own environment/AGENTS.md text), model, tool calls incl. apply_patch, tokens from its running totals (format from Codex's source, not yet checked against a real install) |
| Gemini CLI | `~/.gemini/projects.json`, `~/.gemini/tmp/<project>/chats/session-*.jsonl` | sessions: summary, prompts, last reply, tokens, models, tools (format taken from Gemini CLI's source; Gemini tokens are counted but not priced) |
| Antigravity CLI (`agy`) | `~/.gemini/antigravity-cli/conversation_summaries.db`, `history.jsonl` | conversations: title, folder, times, your prompts (read-only SQLite; the conversation files themselves are not read yet, so no tokens or replies). Resume: `agy --conversation <id>` |
| OpenCode | `~/.local/share/opencode/opencode.db` (SQLite: `session_v2`, `session_message`) | sessions: title, folder, tokens, cost, model, last prompt/reply |
| Qwen Code | `~/.qwen/projects/*/chats/<id>.jsonl` | sessions: title, prompts, last reply, tokens, models, tools |
| Kimi Code | `~/.kimi-code/session_index.jsonl`, `sessions/*/*/state.json`, `agents/main/wire.jsonl` | sessions: title, prompts, last reply (no tokens yet) |
| Goose | `~/.local/share/goose/sessions/sessions.db` (Windows: `%APPDATA%\Block\goose\data\…`) | sessions: name, folder, tokens, cost, last prompt/reply |
| Cline, Roo Code, Kilo Code | `~/.cline/data/tasks/taskHistory.json`, `<editor>/User/globalStorage/<extension>/state/taskHistory.json` | tasks: first request, folder, tokens, cost, model (resumed in the editor, not the terminal) |
| Project folder | `CLAUDE.md`, `AGENTS.md`, `.claude/`, `.github/copilot-instructions.md`, `.mcp.json`, … | agent instruction files, git branch/remote |

Claude's folder names are lossy (`my_app` → `my-app`), so real paths come from `cwd` inside the
transcripts/history, falling back to matching folders on disk.

Formats for Gemini CLI, OpenCode, Qwen Code, Kimi Code, Goose and Cline were taken from each tool's
published source or docs, and tested on synthetic data only. Tokens from non-Anthropic models are counted
but not priced.

## Test

```bash
npm test           # builds, then scans a fake $HOME with Claude/Copilot/Codex data
npm run typecheck
```

## Layout

```
bin/airecall.js        launcher (runs dist/)
src/cli.ts             list / show / pick / ui
src/scan.ts            merge adapters per project, inspect folders
src/adapters/*.ts      one reader per tool (claude, copilot, vscode, codex, gemini, antigravity, opencode, qwen, kimi, goose, cline)
tools.json             the tool catalog: names, links, install, start/resume/handoff commands
src/tools.ts           loads + validates tools.json
src/paths.ts           path canonicalization and symlink/missing-folder matching
src/clean.ts           previewable clean up, recycle bin, restore and purge
src/move.ts            move/recover projects and sessions with rollback and undo
src/handoff.ts         builds and writes .airecall/HANDOFF.md
src/history.ts         date-range history (airecall history), periods, timesheet, summarize/ask prompts
src/health.ts          tools, MCP servers, grouped issues, model/version comparison, alerts
src/trace.ts           session timeline from a Claude Code transcript
src/memory.ts          memory report: use of each note, with/without comparison, what loads globally
src/skills.ts          skill inventory across tools, usage, on/off settings, plugin actions, remove
src/export.ts          eval JSONL and OpenTelemetry GenAI (OTLP/JSON) export
src/search.ts          full-text corpus + ranking
src/store.ts           ~/.airecall session index (survives transcript cleanup; retention + forget/purge)
src/resume.ts          the single validated builder for resume commands / shell handoff
src/server.ts          localhost API + static UI
src/mcp.ts             read-only MCP server over stdio (JSON-RPC 2.0)
src/archive.ts         the conversation archive: readable transcript.md + exact files, put back
plugin/                Plugin for Antigravity, Claude Code, Copilot CLI and Codex (manifests, logo, MCP config + skill); listed by .claude-plugin/, .github/plugin/ and .agents/plugins/ marketplace.json
plugin/skills/airecall/  Agent Skill (SKILL.md) for Antigravity, Claude Code, Codex, Copilot and OpenCode
test/                  node:test smoke + security regression tests on synthetic data
ui/                    dashboard (vanilla JS, no CDN)
```
