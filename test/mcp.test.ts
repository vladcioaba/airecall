// Read-only MCP server over stdio (`airecall mcp`): handshake, tool discovery, all 10 tools,
// protocol/error handling, oversized-line guard, and end-to-end subprocess stdio check.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airecall-mcp-')));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.AIRECALL_DATA = path.join(home, '.airecall');
delete process.env.CODEX_HOME;

const w = (rel: string, body: string) => {
  const f = path.isAbsolute(rel) ? rel : path.join(home, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
  return f;
};
const enc = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-');
const jsonl = (rows: object[]) => rows.map((x) => JSON.stringify(x)).join('\n') + '\n';

const projA = path.join(home, 'Work', 'ShopApi');
const projB = path.join(home, 'Work', 'ShopWeb');
fs.mkdirSync(projA, { recursive: true });
fs.mkdirSync(projB, { recursive: true });

const now = Date.now();
const at = (deltaSec: number) => new Date(now - 3600_000 + deltaSec * 1000).toISOString();
const S1 = '11111111-aaaa-4aaa-8aaa-111111111111';
const S2 = '22222222-bbbb-4bbb-8bbb-222222222222';

w(`.claude/projects/${enc(projA)}/${S1}.jsonl`, jsonl([
  { type: 'user', cwd: projA, sessionId: S1, gitBranch: 'feat/billing', timestamp: at(0), message: { role: 'user', content: 'implement stripe checkout sk-ant-secret12345678901234567890' } },
  {
    type: 'assistant', cwd: projA, sessionId: S1, timestamp: at(5),
    message: {
      id: 'm1', model: 'claude-sonnet-4-5', role: 'assistant',
      usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 },
      content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm test' } }],
    },
  },
  { type: 'user', cwd: projA, sessionId: S1, timestamp: at(8), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } },
  {
    type: 'assistant', cwd: projA, sessionId: S1, timestamp: at(10),
    message: { id: 'm2', model: 'claude-sonnet-4-5', role: 'assistant', usage: { input_tokens: 400, output_tokens: 80 }, content: [{ type: 'text', text: 'Checkout implemented and tests pass.' }] },
  },
  { type: 'ai-title', aiTitle: 'Stripe checkout' },
]));
w(`.claude/projects/${enc(projA)}/memory/MEMORY.md`, '---\ntype: index\n---\n- [Billing](billing.md) — Stripe webhook rules\n');
w(`.claude/projects/${enc(projA)}/memory/billing.md`, '---\ntype: project\ndescription: Stripe webhook rules\n---\nVerify webhook signatures with raw body.\n');
w('.claude/skills/deploy-check/SKILL.md', '---\nname: deploy-check\ndescription: Pre-deploy checklist\n---\nRun checks.\n');

w(`.codex/sessions/2026/11/02/rollout-${S2}.jsonl`, jsonl([
  { type: 'session_meta', timestamp: at(20), payload: { id: S2, cwd: projB, git: { branch: 'main' } } },
  { type: 'turn_context', timestamp: at(21), payload: { model: 'gpt-5-codex' } },
  { type: 'response_item', timestamp: at(22), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix header navbar spacing' }] } },
  { type: 'response_item', timestamp: at(25), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed navbar padding.' }] } },
]));

const { createMcpHandler, MCP_TOOLS, runMcpStdio } = await import('../src/mcp.ts');

test('mcp: initialize handshake, notifications, ping, and read-only tools/list', async () => {
  const handle = createMcpHandler({ cacheTtlMs: 0 });
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1' } } });
  assert.equal(init?.id, 1);
  assert.equal((init?.result as any).protocolVersion, '2025-03-26');
  assert.equal((init?.result as any).serverInfo.name, 'airecall');
  assert.deepEqual((init?.result as any).capabilities, { tools: {} });

  // fallback to latest supported protocolVersion for unknown version
  const initNew = await handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
  assert.equal((initNew?.result as any).protocolVersion, '2025-06-18');

  // notifications return no response
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
  assert.deepEqual((await handle({ jsonrpc: '2.0', id: 'p1', method: 'ping' }))?.result, {});

  // tools/list: all read-only
  const list = (await handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' }))?.result as { tools: typeof MCP_TOOLS };
  assert.equal(list.tools.length, 10);
  for (const t of list.tools) {
    assert.equal(t.annotations.readOnlyHint, true, `${t.name} is read-only`);
    assert.equal(t.annotations.destructiveHint, false, `${t.name} is non-destructive`);
    assert.equal(t.annotations.openWorldHint, false, `${t.name} is local-only`);
  }
});

test('mcp: all 10 read-only tools return expected data and redact secrets', async () => {
  const handle = createMcpHandler({ cacheTtlMs: 60_000 });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await handle({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(res?.error, undefined, `${name} should not return JSON-RPC error`);
    return res!.result as { content: [{ type: 'text'; text: string }]; isError?: boolean };
  };

  // 1. list_projects
  const lp = await call('list_projects');
  assert.ok(!lp.isError);
  const lpData = JSON.parse(lp.content[0].text);
  assert.equal(lpData.total, 2);
  assert.deepEqual(lpData.projects.map((p: any) => p.name).sort(), ['ShopApi', 'ShopWeb']);

  // 2. get_project (exact, redacted, ambiguous, missing)
  const gp = await call('get_project', { project: 'ShopApi' });
  assert.ok(!gp.isError);
  const gpText = gp.content[0].text;
  assert.doesNotMatch(gpText, /sk-ant-secret/, 'secrets must be redacted');
  const gpData = JSON.parse(gpText);
  assert.equal(gpData.name, 'ShopApi');
  assert.equal(gpData.memory.length, 2);
  assert.match(gpData.memory.find((m: any) => m.name === 'billing.md').content, /webhook signatures/);
  assert.equal(gpData.sessions[0].title, 'Stripe checkout');

  const ambig = await call('get_project', { project: 'Shop' });
  assert.equal(ambig.isError, true);
  assert.match(ambig.content[0].text, /Multiple projects match/);

  const missing = await call('get_project', { project: 'NoSuchProject' });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /No project matches/);

  // 3. search_history
  const sh = await call('search_history', { query: 'webhook' });
  assert.ok(!sh.isError);
  const shData = JSON.parse(sh.content[0].text);
  assert.equal(shData.results[0].name, 'ShopApi');

  // 4. get_history (markdown, json, invalid range)
  const hm = await call('get_history', { days: 7, project: 'ShopApi' });
  assert.ok(!hm.isError);
  assert.match(hm.content[0].text, /ShopApi/);
  const hj = await call('get_history', { days: 7, format: 'json' });
  assert.ok(!hj.isError);
  assert.equal(JSON.parse(hj.content[0].text).totals.projects, 2);
  const hBad = await call('get_history', { from: 'not-a-date' });
  assert.equal(hBad.isError, true);

  // 5. get_stats
  const st = await call('get_stats', { project: 'ShopApi' });
  assert.ok(!st.isError);
  assert.equal(JSON.parse(st.content[0].text).totals.tokens.output, 280);

  // 6. get_health
  const hl = await call('get_health', { days: 30 });
  assert.ok(!hl.isError);
  assert.ok(Array.isArray(JSON.parse(hl.content[0].text).tools));

  // 7. get_timesheet
  const ts = await call('get_timesheet', { days: 7, format: 'json' });
  assert.ok(!ts.isError);
  assert.ok(typeof JSON.parse(ts.content[0].text).totalMs === 'number');

  // 8. list_skills
  const sk = await call('list_skills', { filter: 'deploy-check' });
  assert.ok(!sk.isError);
  assert.equal(JSON.parse(sk.content[0].text).skills[0].name, 'deploy-check');

  // 9. get_session_trace (Claude ok, Codex rejected, short id rejected)
  const tr = await call('get_session_trace', { sessionId: S1.slice(0, 8) });
  assert.ok(!tr.isError);
  assert.match(tr.content[0].text, /Stripe checkout/);
  assert.match(tr.content[0].text, /Bash/);

  const trCodex = await call('get_session_trace', { sessionId: S2.slice(0, 8) });
  assert.equal(trCodex.isError, true);
  assert.match(trCodex.content[0].text, /Claude Code/);

  const trShort = await call('get_session_trace', { sessionId: '111' });
  assert.equal(trShort.isError, true);

  // 10. get_transcript (Claude and Codex as markdown, secrets hidden)
  const tx = await call('get_transcript', { sessionId: S1.slice(0, 8) });
  assert.ok(!tx.isError);
  assert.match(tx.content[0].text, /implement stripe checkout/);
  assert.match(tx.content[0].text, /Checkout implemented and tests pass\./);
  assert.doesNotMatch(tx.content[0].text, /sk-ant-secret/);
  const tsCodex = await call('get_transcript', { sessionId: S2 });
  assert.ok(!tsCodex.isError);
  assert.match(tsCodex.content[0].text, /fix header navbar spacing/);
  assert.equal((await call('get_transcript', { sessionId: '99999999' })).isError, true);

  // unknown tool returns isError: true
  const unk = await call('delete_everything');
  assert.equal(unk.isError, true);
  assert.match(unk.content[0].text, /Unknown tool/);
});

test('mcp stdio: framing, protocol errors, oversized-line guard, and CLI subprocess', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on('data', (c) => chunks.push(String(c)));

  const done = runMcpStdio(input, output, { cacheTtlMs: 0 });
  input.write('{bad json}\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\r\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'unknown/method' }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {} }) + '\n');
  // oversized line (> 1 MB) must be rejected cleanly without breaking subsequent lines
  input.write('x'.repeat(1024 * 1024 + 32) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' })); // no trailing newline
  input.end();
  await done;

  const lines = chunks.join('').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 6, 'notifications produce no reply; all 6 requests/errors do');
  assert.equal(lines[0].error.code, -32700);
  assert.deepEqual(lines[1], { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal(lines[2].error.code, -32601);
  assert.equal(lines[3].error.code, -32602);
  assert.equal(lines[4].error.code, -32600);
  assert.deepEqual(lines[5], { jsonrpc: '2.0', id: 4, result: {} });

  // End-to-end check via CLI entrypoint (`node src/cli.ts mcp`)
  const cli = spawnSync(process.execPath, ['src/cli.ts', 'mcp'], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n' +
      JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' }) + '\n',
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, AIRECALL_DATA: path.join(home, '.airecall') },
    timeout: 15_000,
  });
  assert.equal(cli.status, 0, cli.stderr);
  const out = cli.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(out.length, 2);
  assert.equal(out[0].result.serverInfo.name, 'airecall');
  assert.equal(out[1].result.tools.length, 10);
});
