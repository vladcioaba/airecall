---
name: airecall-health
description: >-
  Audit AI coding token usage, API-equivalent costs, tool and MCP server
  failure rates, recurring agent issues, stuck loops, model or version
  regressions, Claude Code turn timelines, and installed skill hygiene. Use
  when the user asks how much their AI coding cost, why an agent or tool keeps
  failing, which sessions were slowest or most expensive, or which skills are
  unused, outdated, or deprecated.
---

# AI Recall — Cost, Agent Health & Skill Audit

Diagnose spend, reliability issues, session bottlenecks, and skill clutter across the user's local AI coding tools without modifying any configuration.

## Workflow

1. **Audit token usage and cost**
   - Call `get_stats` (optional `project`, `days`; omit `days` for all time).
   - Break down input, output, cache-read, and cache-write tokens and API-equivalent USD cost by tool, model, and project.
   - Keep unpriced models clearly separated from priced totals—never report unpriced tokens as `$0`.

2. **Check tool reliability, recurring issues & alerts**
   - Call `get_health` (optional `project`, plus `period`, `from`/`to`, or `days`; defaults to the last 30 days).
   - Highlight:
     - Active alerts (budget thresholds, cost spikes vs. 7-day average, repeated tool loops, failing tools, API error bursts).
     - Tools and MCP servers with high failure or permission-denial rates, plus configured MCP servers that are never called.
     - Grouped recurring issues across sessions and per-request cost/latency/failure shifts across models or CLI versions.

3. **Inspect a specific slow or failing Claude Code session**
   - When `get_health` or `get_project` points to a problematic Claude Code session, call `get_session_trace` with `sessionId` (optional `limit`, `format: "text" | "json"`).
   - Identify the exact turns, models, and tool calls responsible for retries, failures, denials, or token spikes.

4. **Review installed skills and context overhead**
   - Call `list_skills` (optional `only: "unused" | "updates" | "deprecated" | "removable"`, `project`, `filter`, `includeProjectSkills`).
   - Summarize total prompt-context token overhead, unused/duplicate/broken skills, updatable plugins or git-backed skills, and deprecated entries.

5. **CLI fallback**
   ```bash
   airecall stats --json
   airecall health --json
   airecall trace <session-id>
   airecall skills --json
   airecall check
   ```

## Guardrails

- Keep the audit strictly read-only: report findings and concrete next steps (such as which skill to disable/update or which failing MCP server to inspect), and never modify tool settings or delete skills unless the user explicitly asks.
