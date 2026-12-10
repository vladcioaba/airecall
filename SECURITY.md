# Security

AI Recall reads the session files, prompts and memory your AI coding tools keep, so it treats all of
it as sensitive and as untrusted input. The full threat model is in the README's
[Security model](README.md#security-model). In short:

- Everything stays on your machine. No telemetry, no network calls except the ones you start (for
  example `npm` updates), and the dashboard binds to `127.0.0.1` only, behind a random per-run key.
- Shown text is stripped of terminal control characters and things that look like keys, tokens and
  passwords are hidden. Raw copies (the recycle bin, the archive's `raw/`) are kept byte for byte in
  private folders (`0700`).
- Nothing is deleted outright: Clean up, Delete, Move and Archive keep what they replace and can be undone,
  until you choose **Delete for good**.
- The MCP server (`airecall mcp`) is read-only: no tool deletes, moves, edits or starts anything.

## Reporting a vulnerability

Please report privately through GitHub: **Security → Report a vulnerability** on
[vladcioaba/airecall](https://github.com/vladcioaba/airecall/security/advisories/new). Include the
version (`airecall version`), your OS, and steps to reproduce. Please don't open a public issue for
anything that could expose someone's sessions or files. Fixes ship as a new patch release on npm.

## Supported versions

Only the latest release on npm (`@walshard/airecall`) gets fixes.
