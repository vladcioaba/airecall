# Changelog

Every release is on npm as [`@walshard/airecall`](https://www.npmjs.com/package/@walshard/airecall)
and tagged `vX.Y.Z` here.

## 1.0.0 (2026-12-29)

First stable version. From here on, a change that breaks a command, a flag, `--json` output or an MCP tool
raises the first number of the version.

- **Refresh after a change:** the list shown after a delete, move or archive always comes from a scan that
  started afterwards. Before, it could reuse one already running and still show the old state. The same
  goes for `refresh` in the MCP server.
- **Picker:** `airecall pick` stays open when the computer sleeps.
- **`airecall trace`** and the MCP `get_session_trace` say so when the start of an id fits several
  sessions, instead of showing the first one.
- **Usage chart:** no repeated or missing day when clocks change.

## 0.1.35 (2026-12-23)

- **Global**, a box at the top of the project list: memory notes, top-level memory and instruction
  files, skills, MCP servers, agents, hooks and plugins that load in every project.
- **Memory report** (`m`, or `airecall memory`): which notes reach the agent, which it opened, notes
  missing from MEMORY.md, and the most used skills.
- **Does memory help?** The report compares corrections, interruptions, failed tool calls and output per
  request with and without the memory index in context, and shows whether you still bring up what a
  feedback note says. A line above the numbers says whether the gap is more than chance.
  *Ask an agent to judge…* hands the question to a tool you pick.
- **Forked Claude Code sessions** no longer count their parent's tokens, tool calls and cost a second
  time. Totals go down if you fork sessions.
- **Prices** checked again (2026-12-23): Opus 5.6 and Sonnet 5.6 added, cache reads of Fable 5.1 and
  Mythos 5.1 corrected. A Claude version newer than the table now shows no price instead of an older model's.
- **Privacy:** untitled Goose and OpenCode sessions no longer write the start of a prompt to the index.
- **Codex forks** keep their own id, so Resume opens the fork and not its parent.
- **Tables:** headers of number columns line up with their numbers.

## 0.1.34 (2026-12-14)

- **Handoffs** use original turn times for conversations imported into Codex. Importing an old
  conversation no longer puts it ahead of more recent work.
- **Picker** selections with `go --print` or `go --path` return the command or folder to your
  terminal without launching an agent. Choosing a path requires no installed CLI.
- **macOS** Terminal and iTerm2 receive the project folder for the window title before the agent
  starts. If macOS blocks the launch, the dashboard shows the error and how to retry.
- **Delete for good** shows the tool's reason for skipping a conversation even when the runtime
  also prints a warning.

## 0.1.33 (2026-12-11)

- **The terminal title shows the project:** an agent started in the terminal you ran `airecall` from
  now sets that tab's folder to the project (Terminal and iTerm2 show it in the title), and back to
  your folder when it quits. Before, the title kept the folder `airecall` was started in.
- **Start new session…** (shown when a project has nothing left to resume) opens its dialog on
  *New window*, like **Continue in ▾**. It defaulted to *This terminal* in the picker.

## 0.1.32 (2026-12-11)

- **Delete for good is safer (OpenCode, Antigravity CLI):** it refuses a conversation used again after
  it went in the recycle bin, or used in the last 2 minutes, and stops with "Nothing was deleted" when
  the tool's database is locked instead of reporting it deleted. Sessions in a separate channel database
  (`opencode-dev.db` …) are no longer offered for deletion; bin entries made by 0.1.31 that hold one
  are refused, not silently dropped. If running `opencode` from the home folder leaves sessions behind,
  it retries once from the project folder, never one with its own OpenCode config or plugins.
- **Recycle bin:** a conversation resumed in its tool after it was binned is listed again.
- **Clean up that fails** removes its half-made bin entry once everything is put back, so it can't keep
  sessions hidden or be deleted for good later; a partial put-back says what it couldn't restore.
- **Windows:** Delete compares folders without regard to letter case, so the "still holds a session"
  and shared-folder checks work again; `~` shortening ignores case too.
- **Start empty** opens the project's exact folder (no trimming of spaces or quotes).
- Sessions AI Recall can't delete have no Delete button.

## 0.1.31 (2026-12-11)

- **OpenCode clean-up:** OpenCode sessions can now be moved to the recycle bin (immediately hidden,
  undoable with Restore) and deleted for good via `opencode session delete <id>` (one id at a time,
  protecting sessions active in the last 2 minutes).
- **New session / Continue in any CLI:** **Continue in ▾** / **Start in ▾** stays enabled even when a
  project's old sessions have expired or been deleted, and opens a dialog letting you choose the CLI,
  pick which sections to include in `.airecall/HANDOFF.md` (session summary, recent prompts, memory,
  plans & todos, other sessions, instruction files), or **Start empty**.

## 0.1.30 (2026-12-10)

- **Windows Delete fix:** close `history.jsonl` before swapping in the rewritten file (Windows refuses
  renaming over an open handle), skip POSIX `fchmod`/`chmod` on Windows, retry brief Windows lock errors
  on renames and recycle-bin cleanup, and match paths case-insensitively on Windows.
- Longer error toasts so `"Nothing deleted: …"` messages stay readable.
- Plugin manifests and marketplace catalogs for GitHub Copilot CLI (`.github/plugin/marketplace.json`)
  and OpenAI Codex (`.agents/plugins/marketplace.json`, `plugin/.codex-plugin/plugin.json`), with the
  bundled MCP launcher pinned to the release version.

## 0.1.29 (2026-12-10)

- Plugin: one skill, `airecall` (`/airecall:airecall` in Claude Code), instead of three. Type what you
  need after it ("summary of last week", "what did my agents cost?"), or nothing and it asks. Summaries,
  timesheets, costs and agent health are part of it.

## 0.1.28 (2026-12-10)

- `airecall move … --dry-run` refuses what the real move refuses (unknown ids or memory files, a
  session still open, a memory file the new folder already has) and explains ■ moves / □ stays.
- Plugin: two more skills, `airecall-summary` (work summaries, timesheets) and `airecall-health`
  (costs, failures, skills); an Antigravity CLI plugin manifest next to the Claude Code one.
- Release steps run the type check; `package-lock.json` names the `airecall` command and Node 22.13.

## 0.1.27 (2026-12-10)

- **Delete a memory note on its own**: a **Delete** button on each Claude Code memory note (Memory tab),
  and the notes one by one in Clean up / Delete (`--items m:<file>`). The note and its line in
  `MEMORY.md` go to the recycle bin; Restore puts both back. For folders like `~/Work` that hold notes of
  several projects.
- **Claude Code plugin**: `/plugin install airecall --marketplace vladcioaba/airecall` installs the skill
  and the read-only MCP server.
- `airecall move … --dry-run` marks what moves (■) and what stays (□), instead of listing every memory
  file as if all of them moved.

## 0.1.26 (2026-12-10)

- **Archive**: keep conversations outside the AI tools, readable and ready to put back. *Archive
  conversations…* takes a project's conversations out of their tools (shorter resume lists); each gets a
  readable `transcript.md` (secrets hidden) and its exact files. They stay listed as *archived*, with
  **Read** and **Put back** (resumable again). Default folder `~/.airecall/archive`, or pick your own
  (warns inside a git repository that doesn't ignore it). CLI: `airecall archive`, `unarchive`.
- **Delete → Keep a copy** of the conversations in the archive; Delete warns how many conversations it
  would lose. The recycle bin can **Save conversations** before *Delete for good*.
- `airecall transcript <session-id>`: a conversation as markdown (Claude Code, Codex, Copilot CLI).
- **MCP server** (`airecall mcp`): read-only stdio server for Claude Desktop, Claude Code, Cursor,
  VS Code, Windsurf: list_projects, get_project, search_history, get_history, get_stats, get_health,
  get_timesheet, list_skills, get_session_trace, get_transcript. `server.json` for the MCP Registry.
- A Claude Code project folder that is a link (synced elsewhere): Delete removes only the link.
- Copilot CLI sessions without `events.jsonl` can be deleted again; symlinked Claude Code project
  folders can be deleted.
- `npm run build` works on Windows; CI on Linux, macOS and Windows; `SECURITY.md`, `llms.txt`.

## 0.1.25 (2026-12-10)

- A deleted project's folder matches every spelling of its path (drive-letter case, `~\`, links);
  archived Codex sessions are cleaned up; symlink guards.

## 0.1.24 (2026-12-10)

- Delete removes every spelling of a project's folder, so deleted projects don't come back on refresh.

## 0.1.23 (2026-12-10)

- **Recycle bin**: everything deleted goes there first; Restore, or Delete for good. Per-session
  **Delete**. One write lock for every change, across windows and commands. Hardening pass.

## 0.1.22 (2026-12-09)

- Reads Antigravity CLI (`agy`) conversations.

## 0.1.21 (2026-12-09)

- Skills: a status line wrapper script counts as "always on".

## 0.1.20 (2026-12-09)

- **Open ▾** menu (Folder, Terminal, VS Code), terminal choice, tidier project header.

## 0.1.19 (2026-12-09)

- **Clean up**, **Recover** (a moved or renamed folder) and **Delete**; Windows folder reveal.

## 0.1.18 (2026-12-04)

- **Move to…**: move a project's sessions, memory and folder, with undo. New window starts a session.

## 0.1.17 (2026-12-04)

- Skill management and a Skills tab for every tool.

## 0.1.16 (2026-12-02)

- Only installed CLIs are offered; folder dialog and quoted paths fixed on Windows.

## 0.1.15 (2026-12-02)

- Picker says when it has stopped and shows real error reasons.

## 0.1.14 (2026-12-02)

- npm package renamed to `@walshard/airecall`.

## 0.1.13 (2026-12-02)

- New name: **AI Recall**, folder icon, repository `vladcioaba/airecall`.

## 0.1.12 / 0.1.10 (2026-12-02)

- **Agent observability**: health, issues, timeline, alerts, timesheet, export, ask. More page, cost
  fixes, PowerShell setup.

## 0.1.9 (2026-12-02)

- History by date range, for people and AI agents; `summarize`.

## 0.1.8 (2026-11-29)

- 11 AI coding tools; hand off a project between tools; New project; Discover.

## 0.1.7 (2026-11-29)

- Resume here / New window; 1-hour cache writes priced at 2x.

## 0.1.6 (2026-11-24)

- Last replies per session; single-row stats.

## 0.1.3 – 0.1.5 (2026-11-23 – 24)

- Windows support, session chooser, Windows Terminal button, `version` command.

## 0.1.0 (2026-11-23)

- First release: find, inspect and resume AI agent projects.
