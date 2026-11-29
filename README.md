# Walshard AI Recall

`airecall` finds every folder you used an AI coding tool in, even when you forgot the path, and shows
its sessions, memory, last replies, tokens and cost. One project can hold sessions from many tools: Claude
Code, GitHub Copilot (CLI and VS Code), Codex, Gemini CLI, OpenCode, Qwen Code, Kimi Code, Goose, Cline,
Roo Code and Kilo Code. Pick one in the browser and your terminal lands in it, resuming the session.

- **Continue in…** hands a project from one tool to another: AI Recall writes `.airecall/HANDOFF.md`
  (last request and reply, recent prompts, plans, memory, links to the full transcripts) and starts the
  next tool asking it to read that file first.
- **New project** starts any installed tool in any folder.
- **Discover CLIs** lists the tools AI Recall knows, with their pages and official install commands.
  The list lives in [`tools.json`](tools.json); see [CONTRIBUTING.md](CONTRIBUTING.md) to add a tool.

Read-only towards agent folders. Nothing leaves your machine.

![Project view: sessions to resume, tokens and cost](https://raw.githubusercontent.com/vladcioaba/walshard-ai-recall/main/docs/screenshot-project.png)

<details><summary>Usage &amp; cost view</summary>

![Usage and cost across tools, models and projects](https://raw.githubusercontent.com/vladcioaba/walshard-ai-recall/main/docs/screenshot-stats.png)

</details>

<sub>Screenshots use demo data.</sub>

## Security model

Every agent's prompts, memory and costs end up in one place, so airecall treats its own data and
everything it reads as hostile:

- **Server:** binds and advertises `127.0.0.1` only. Every `/api/*` call needs a random per-run
  key, delivered in the URL fragment (never sent over the network). Other local users, processes
  and port-forwarders get `401`. The server also checks Host (against DNS rebinding), rejects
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
- **Folder / Terminal / VS Code buttons:** macOS uses "reveal in Finder" (`open -R`), and
  application bundles are never opened. On Windows the path is never placed inside a cmd.exe
  command line.
- **Handoff file:** only when you click **Continue in…**, airecall writes `<project>/.airecall/HANDOFF.md`
  and a `.airecall/.gitignore` (`*`). It refuses if `.airecall` is a symlink and never writes through one.
  The next tool gets a fixed prompt (“Read .airecall/HANDOFF.md first…”), never project text on a command line.
- **Tool catalog:** `tools.json` ships with the package and is never fetched at runtime. Every entry is
  validated on load (plain-word commands, `https` links); a bad entry is skipped, not half-loaded.
  Install commands are only ever copied for you to run; airecall never installs anything.
- **airecall's index:** `~/.airecall/sessions.json` (directory 0700, file 0600, atomic write that
  never follows symlinks). It stores titles and numbers, no prompt text. Entries expire after 365
  days (`AIRECALL_INDEX_DAYS`), with a 10k-session cap. Remove data with `airecall forget <project|id>`
  or `airecall purge`. Disable the index with `AIRECALL_NO_INDEX=1`.

## Requirements

Node ≥ 22.13. No runtime dependencies.

## Install

```bash
npm install -g walshard-ai-recall
```

Optional: `airecall init zsh >> ~/.zshrc` (or `~/.bashrc`) installs a small static shell function
(nothing eval'd at startup) so your shell also stays in the project folder after you quit the agent.

Windows (PowerShell):

```powershell
npm install -g walshard-ai-recall
airecall init powershell >> $PROFILE   # optional, same as above; then open a new PowerShell window
```

From source (development):

```bash
git clone https://github.com/vladcioaba/walshard-ai-recall && cd walshard-ai-recall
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
airecall show <filter|#>          # terminal only: details
airecall stats [filter] [--days N] # terminal only: tokens + cost by tool, model, project, day
airecall pick [filter]            # terminal only: numbered picker, prints the path
airecall ui [--port 4545]         # long-running dashboard; open the printed one-time link
airecall forget <filter|id>       # remove sessions from airecall's index
airecall purge                    # delete airecall's index
```

Picker details: random free port per run. **Resume here** starts the agent (`claude --resume <id>`,
`copilot --resume <id>` or `codex resume <id>`) in the project folder, attached to the terminal you
ran `airecall` from; when you quit it you're back in your previous folder (or still in the project,
with the optional shell function). **New window** opens another terminal window in the project and
resumes the session there, keeping the picker open; on macOS the first use asks permission to control
Terminal (or iTerm). **Close** or Ctrl+C cancels; a closed tab stops the picker about 2.5 minutes later.
`airecall go --print` prints the command instead (e.g. `cd '/path' && claude --resume <id>`).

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
| Codex | `~/.codex/sessions/**/rollout-*.jsonl` | sessions (format not yet verified) |
| Gemini CLI | `~/.gemini/projects.json`, `~/.gemini/tmp/<project>/chats/session-*.jsonl` | sessions: summary, prompts, last reply, tokens, models, tools (format taken from Gemini CLI's source; Gemini tokens are counted but not priced) |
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
src/adapters/*.ts      one reader per tool (claude, copilot, vscode, codex, gemini, opencode, qwen, kimi, goose, cline)
tools.json             the tool catalog: names, links, install, start/resume/handoff commands
src/tools.ts           loads + validates tools.json
src/handoff.ts         builds and writes .airecall/HANDOFF.md
src/search.ts          full-text corpus + ranking
src/store.ts           ~/.airecall session index (survives transcript cleanup; retention + forget/purge)
src/resume.ts          the single validated builder for resume commands / shell handoff
src/server.ts          localhost API + static UI
test/                  node:test smoke + security regression tests on synthetic data
ui/                    dashboard (vanilla JS, no CDN)
```
