# AI Recall

**One local, read-only overview of all your AI coding sessions** across Claude Code, Codex, GitHub Copilot (CLI & VS Code), Gemini CLI, Antigravity CLI, OpenCode, Qwen Code, Kimi Code, Goose, Cline, Roo Code, and Kilo Code.

AI Recall reads your local agent data directly on your machine (zero runtime dependencies, no cloud service, no telemetry) so your agent can find forgotten projects, search past prompts, read live or archived transcripts, generate work summaries and timesheets, and audit token spend, tool failures, and installed skills.

## Install

- **Antigravity (`agy` / App):** `agy plugin install https://github.com/vladcioaba/airecall/tree/main/plugin`
- **Claude Code (2.1.275+):** `/plugin install airecall --marketplace vladcioaba/airecall`
- **GitHub Copilot CLI:** `copilot plugin marketplace add vladcioaba/airecall && copilot plugin install airecall@airecall`
- **OpenAI Codex:** add `vladcioaba/airecall` as a plugin marketplace (`.agents/plugins/marketplace.json`) or install the skill with `npx skills add vladcioaba/airecall`
- **Any Agent Skills client (Copilot, Codex, Cursor, Gemini CLI, OpenCode):** `npx skills add vladcioaba/airecall`

## Prerequisites

- **Node.js ≥ 22.13** on `PATH` (used to launch the read-only stdio MCP server via `npx -y @walshard/airecall@0.1.32 mcp`, pinned to this plugin's version).
- Optional global install for faster startup and full CLI/dashboard access:
  ```bash
  npm install -g @walshard/airecall
  ```

## Included Skill (`/airecall`)

Ask `/airecall` directly for whatever you need (in Claude Code the command is `/airecall:airecall`, because plugin skills are named `<plugin>:<skill>`; Claude also uses it on its own when you ask about past work). With nothing after it, it asks what you need. For example:
- *"/airecall list my recent projects"*
- *"/airecall give me a summary for last week with active hours"*
- *"/airecall find where I worked on authentication and read the transcript"*
- *"/airecall check my token costs, failing tools, and unused skills"*

## Included MCP Server

Runs `npx -y @walshard/airecall@0.1.32 mcp` locally over stdio with 10 strictly read-only tools (`readOnlyHint: true`):

- `list_projects` — list every project folder touched by any supported AI coding tool
- `get_project` — sessions, memory files, instruction files, plans, todos, and git status
- `search_history` — full-text search across titles, paths, memory, plans, and prompts
- `get_history` — date-range activity report per project (`markdown` or `json`, plus `brief` mode)
- `get_transcript` — redacted markdown transcript of a live or archived session
- `get_timesheet` — active coding hours per project per day
- `get_stats` — token usage and API-equivalent cost by tool, model, project, and day
- `get_health` — tool/MCP failure & denial rates, grouped issues, model/version comparison, alerts
- `get_session_trace` — turn-by-turn timing, token, cost, and tool-call timeline for Claude Code
- `list_skills` — installed skills across tools with usage, token cost, and update/removal flags

## Privacy & Security

- **What runs:** on first start, `npx` downloads `@walshard/airecall` (that exact version, no other
  dependencies) from the npm registry and caches it. That download is the plugin's only network traffic.
- **What it reads:** the AI coding tools' own files in your home folder (for example `~/.claude`, `~/.codex`,
  `~/.gemini`): session logs, prompt history, memory and instruction files, plans, todos, skill folders, and
  the `.git` metadata of the project folders they name. This can include anything you typed into those tools.
- **What it writes:** only in AI Recall's own folder `~/.airecall` (`0700`): its index `sessions.json` (`0600`)
  and a `write.lock` file while it updates it. The index keeps sessions listed after a tool deletes their
  transcripts. It holds session metadata (id, tool, folder, branch, times, models, token and tool-call
  counts, commit hashes, a title the tool wrote), never prompt text, for 365 days by default
  (`AIRECALL_INDEX_DAYS`). Set `AIRECALL_NO_INDEX=1` to turn it off. Nothing else is written, deleted,
  or moved.
- **What it starts:** only `git rev-list` (refs only, no fetch, no hooks), for `list_skills`, to see whether
  a skill folder that is a git checkout is behind its upstream.
- **What it sends:** nothing. No telemetry, no accounts, no cloud service. Results go only to your agent over
  stdio.
- **Automatic redaction:** API keys, bearer tokens, URL credentials, PEM blocks, and terminal control
  characters are redacted before text is returned to the model.
- **Symlink-safe:** Symlinked instruction and memory files outside allowed folders are skipped.

## Local Dashboard

Want the full visual dashboard (resume sessions, hand off between tools, archive/clean up with undo, manage skills)? Run:

```bash
npx -y @walshard/airecall ui
```

Source code, full CLI docs, and security model: [github.com/vladcioaba/airecall](https://github.com/vladcioaba/airecall#readme).
