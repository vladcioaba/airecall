# Contributing

## Add or update an AI coding tool

All tools AI Recall knows about are listed in [`tools.json`](tools.json). To add a tool, or fix a
link or install command, edit its entry and open a pull request. No code change is needed for the
Discover list, **New project** or **Continue in…**.

```json
"mytool": {
  "label": "My Tool", "short": "MyTool", "maker": "Acme", "badge": "MT", "ansi": 141, "color": "#8a5cf6",
  "home": "https://github.com/acme/mytool",
  "install": { "*": "npm install -g @acme/mytool" },
  "start": ["mytool"],
  "resume": ["mytool", "--resume", "{id}"], "continue": ["mytool", "--continue"],
  "prompt": ["mytool", "-i", "{prompt}"],
  "reads": false
}
```

| Field | Meaning |
|---|---|
| id (the key) | lowercase letters, digits and `-` |
| `label`, `short`, `maker` | display names |
| `badge`, `ansi` | two-letter terminal badge and its 256-color code |
| `color` | web badge color, `#rrggbb` |
| `home` | official page, `https` only |
| `install` | official install command from the tool's own README, per platform: `darwin`, `linux`, `win32`, or `*` for all. Shown for the user to copy; AI Recall never runs it |
| `start` | command that opens a fresh interactive session in the current folder |
| `resume` / `continue` | resume a session by `{id}` / resume the latest one. Give both or neither |
| `prompt` | open an interactive session with an opening prompt (`{prompt}`), used by **Continue in…**. Leave it out if the tool has no such flag |
| `reads` | `false` until AI Recall has a session reader for the tool |
| `skills` | where the tool reads skills: `user` folders (start with `~/`) and `project` folders (relative), each holding `<name>/SKILL.md`. Optional `off`: the setting the tool documents for turning one skill off, as `{"type": "map", "key": "a.b", "value": "deny", "user": "~/…json", "project": "…json"}` (sets `key.<name>`), `{"type": "list", "key": …}` (adds the name to an array) or `{"type": "codex", "user": "~/.codex/config.toml"}`. Leave `off` out when the tool has no documented per-skill setting; AI Recall then offers Remove only |

Rules, checked when AI Recall loads the file (a bad entry is skipped with a warning):

- Commands are arrays of plain words: letters, digits and `. _ / : @ -`. No shell syntax.
- `{id}` and `{prompt}` each appear exactly once where used.
- Link to the tool's official page and copy install commands from its official README.
  Please mention the source in the pull request.
- Skill folders and the `off` setting must come from the tool's own docs: AI Recall writes that
  setting when someone clicks Off. Link the doc in the pull request.

## Add a session reader

Reading a tool's sessions needs a small adapter in `src/adapters/`. It returns one entry per project
folder with its sessions; see `src/adapters/qwen.ts` (JSONL) or `src/adapters/goose.ts` (SQLite) for
compact examples. Treat every file as untrusted: type-check fields, open databases read-only, refuse
symlinks, and run text through `text()` / `redact()`. Feed user messages to `Turns.onPrompt(text, timestamp)`
and add `turns.prompts('<tool id>')` to the entry, so the tool's requests show up in `airecall history`.
For agent health, report tool calls to a `ToolTracker` (`start(id, name, ts, input)` /
`end(id, ts, failed, output)`) and timestamps to an `Activity`, then merge their `result()` into the
session. Add a test with synthetic data in `test/`, then
register the adapter in `src/scan.ts` and set `"reads"` to `true` (or remove it) in `tools.json`.

## Release

1. Bump the version in `package.json`, `server.json` (twice), `plugin/.claude-plugin/plugin.json`
   (version and pinned MCP arg), `plugin/.antigravity-plugin/plugin.json`, `plugin/.codex-plugin/plugin.json`,
   `plugin/mcp_config.json`, and `.github/plugin/marketplace.json` (twice). `test/release.test.ts` fails if
   any disagree. (The plain npm name `airecall` is refused by npm as too similar to `ai-recall`.)
2. Add the release to `CHANGELOG.md`.
3. `npm run typecheck && npm test` (plus `claude plugin validate ./plugin --strict` and, if `agy` is
   installed, `agy plugin validate --strict ./plugin`), commit, tag `vX.Y.Z`.
4. `npm publish --auth-type=web` **before pushing**: the plugin starts `npx -y @walshard/airecall@X.Y.Z mcp`
   (pinned, which Anthropic's plugin directory requires), so a pushed plugin must not name a version npm
   doesn't have yet. If using `--ignore-scripts`, run step 3 immediately before so `dist/` is fresh.
5. Push `main` and the tag. The Claude directory listing picks the commit up from `main`.
6. MCP Registry (after npm has the version): `mcp-publisher login github`, `mcp-publisher publish`.
