/**
 * Export sessions for other tools. Output goes to stdout only (redirect it to a file); nothing is
 * sent anywhere.
 *  - evals: JSONL, one line per session: first request as input, final reply as output, with cost,
 *    tokens, tool failures (the shape eval tools import).
 *  - otel: OTLP/JSON traces using the OpenTelemetry GenAI conventions (invoke_agent / chat /
 *    execute_tool spans), so Sentry, Grafana, Langfuse or any OTLP collector can show local coding
 *    sessions. Prompt and reply text is left out unless `content` is set.
 */
import crypto from 'node:crypto';
import type { Range } from './history.ts';
import { totalTokens } from './pricing.ts';
import { bestCost, sessionCost, sessionUsage } from './stats.ts';
import { TOOLS } from './tools.ts';
import { buildTrace, canTrace, type Trace } from './trace.ts';
import type { Project, Session } from './types.ts';
import { version } from './version.ts';

const inRange = (s: Session, r?: Range) => {
  if (!r) return true;
  const a = s.start ?? s.end, b = s.end ?? s.start;
  return a !== undefined && b !== undefined && a <= r.toMs && b >= r.fromMs;
};

/** `content`: include the first request and the final reply (otherwise they are left out, as the README promises). */
export async function* exportEvals(projects: Project[], r?: Range, content = false): AsyncGenerator<string> {
  for (const p of projects)
    for (const s of p.sessions) {
      if (!inRange(s, r)) continue;
      const t = canTrace(s) ? await buildTrace(s, 20_000) : undefined;
      const turns = t?.turns.filter((u) => u.prompt !== '(before your first message)') ?? [];
      const usage = [...sessionUsage(s).values()];
      const stats = Object.values(s.toolStats ?? {});
      yield JSON.stringify({
        id: s.id,
        tool: s.tool,
        agent: TOOLS[s.tool]?.label ?? s.tool,
        project: p.path,
        title: s.title,
        start: s.start ? new Date(s.start).toISOString() : undefined,
        end: s.end ? new Date(s.end).toISOString() : undefined,
        models: s.models,
        input: content ? (turns[0]?.prompt ?? s.firstPrompt) : undefined,
        output: content ? ([...turns].reverse().find((u) => u.reply)?.reply ?? s.lastReply) : undefined,
        requests: turns.length || s.userMessages,
        cost_usd: Number(bestCost(sessionCost(s)).toFixed(4)),
        tokens: usage.reduce((n, u) => n + totalTokens(u), 0),
        output_tokens: usage.reduce((n, u) => n + u.output, 0),
        tool_calls: stats.reduce((n, x) => n + x.calls, 0),
        tool_errors: stats.reduce((n, x) => n + x.errors, 0),
        tool_denied: stats.reduce((n, x) => n + x.denied, 0),
        api_errors: (s.events ?? []).filter((e) => e.kind === 'api').length,
        commits: s.commits?.map((c) => c.hash ?? c.subject),
      }) + '\n';
    }
}

const hex = (seed: string, n: number) => crypto.createHash('sha256').update(seed).digest('hex').slice(0, n);
const ns = (ms: number) => (BigInt(Math.round(ms)) * 1_000_000n).toString();
type Attr = { key: string; value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean } };
const attrs = (o: Record<string, string | number | boolean | undefined>): Attr[] =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([key, v]) => ({
      key,
      value: typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { boolValue: v } : Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v as number },
    }));

/** OTLP/JSON for all sessions in range. Claude Code sessions get full spans; others one span each. */
export async function exportOtel(projects: Project[], r?: Range, content = false): Promise<object> {
  const spans: object[] = [];
  for (const p of projects)
    for (const s of p.sessions) {
      if (!inRange(s, r) || !s.start) continue;
      const traceId = hex(`${s.tool}:${s.id}`, 32);
      const agent = TOOLS[s.tool]?.label ?? s.tool;
      const root = hex(traceId + ':root', 16);
      const t: Trace | undefined = canTrace(s) ? await buildTrace(s, content ? 20_000 : 0) : undefined;
      const end = t?.turns.at(-1)?.end ?? s.end ?? s.start;
      spans.push({
        traceId,
        spanId: root,
        name: `invoke_agent ${agent}`,
        kind: 1,
        startTimeUnixNano: ns(s.start),
        endTimeUnixNano: ns(Math.max(end, s.start)),
        attributes: attrs({
          'gen_ai.operation.name': 'invoke_agent',
          'gen_ai.agent.name': agent,
          'gen_ai.conversation.id': s.id,
          'gen_ai.request.model': s.models?.[0],
          'airecall.project': p.path,
          'airecall.title': s.title,
          'airecall.cost_usd': Number(bestCost(sessionCost(s)).toFixed(4)),
        }),
        status: { code: 0 },
      });
      t?.turns.forEach((u, i) => {
        const turnId = hex(`${traceId}:turn:${i}`, 16);
        spans.push({
          traceId,
          spanId: turnId,
          parentSpanId: root,
          name: `request ${i + 1}`,
          kind: 1,
          startTimeUnixNano: ns(u.start),
          endTimeUnixNano: ns(Math.max(u.end, u.start)),
          attributes: attrs({ 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': agent, 'gen_ai.conversation.id': s.id, 'airecall.cost_usd': Number(u.cost.toFixed(4)), 'airecall.interrupted': u.interrupted, 'airecall.prompt': content ? u.prompt : undefined, 'airecall.reply': content ? u.reply : undefined }),
          status: { code: 0 },
        });
        u.spans.forEach((sp, j) => {
          const llm = sp.kind === 'llm';
          spans.push({
            traceId,
            spanId: hex(`${traceId}:${i}:${j}`, 16),
            parentSpanId: turnId,
            name: llm ? `chat ${sp.model ?? ''}`.trim() : `execute_tool ${sp.name}`,
            kind: llm ? 3 : 1,
            startTimeUnixNano: ns(sp.start),
            endTimeUnixNano: ns(Math.max(sp.end ?? sp.start, sp.start)),
            attributes: attrs(
              llm
                ? {
                    'gen_ai.operation.name': 'chat',
                    'gen_ai.provider.name': 'anthropic',
                    'gen_ai.request.model': sp.model,
                    'gen_ai.usage.input_tokens': sp.tokens ? sp.tokens.input + sp.tokens.cacheRead + sp.tokens.cacheWrite : undefined,
                    'gen_ai.usage.output_tokens': sp.tokens?.output,
                    'gen_ai.usage.cache_read.input_tokens': sp.tokens?.cacheRead,
                    'gen_ai.usage.cache_creation.input_tokens': sp.tokens?.cacheWrite,
                    'airecall.cost_usd': sp.cost !== undefined ? Number(sp.cost.toFixed(5)) : undefined,
                  }
                : { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': sp.name, 'airecall.denied': sp.denied, 'airecall.tool.detail': content ? sp.detail : undefined },
            ),
            status: sp.error ? { code: 2, message: content ? sp.result ?? 'error' : 'error' } : { code: 0 },
          });
        });
      });
    }
  return {
    resourceSpans: [
      {
        resource: { attributes: attrs({ 'service.name': 'ai-coding-sessions', 'telemetry.sdk.name': 'airecall' }) },
        scopeSpans: [{ scope: { name: 'airecall', version: version() }, spans }],
      },
    ],
  };
}
