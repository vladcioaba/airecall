# AI Recall

**One local, read-only overview of all your AI coding sessions** across Claude Code, Codex, GitHub Copilot (CLI & VS Code), Gemini CLI, Antigravity CLI, OpenCode, Qwen Code, Kimi Code, Goose, Cline, Roo Code, and Kilo Code.

AI Recall reads your local agent data directly on your machine (zero runtime dependencies, no cloud service, no telemetry) so your agent can find forgotten projects, search past prompts, read live or archived transcripts, generate work summaries and timesheets, and audit token spend, tool failures, and installed skills.

## Install

Claude Code (2.1.275 or later):

```
/plugin install airecall --marketplace vladcioaba/airecall
```

## Prerequisites

- **Node.js ≥ 22.13** on `PATH` (used to launch the read-only stdio MCP server via `npx -y @walshard/airecall mcp`).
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

Runs `npx -y @walshard/airecall mcp` locally over stdio with 10 strictly read-only tools (`readOnlyHint: true`):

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

- **100% local & read-only:** The bundled MCP server never deletes, moves, edits, or launches anything, and sends nothing over the network.
- **Automatic redaction:** API keys, bearer tokens, URL credentials, PEM blocks, and terminal control characters are redacted before text is returned to the model.
- **Symlink-safe:** Symlinked instruction and memory files outside allowed folders are skipped.

## Local Dashboard

Want the full visual dashboard (resume sessions, hand off between tools, archive/clean up with undo, manage skills)? Run:

```bash
npx -y @walshard/airecall ui
```

Source code, full CLI docs, and security model: [github.com/vladcioaba/airecall](https://github.com/vladcioaba/airecall#readme).
