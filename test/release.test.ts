// package.json and server.json agree on the version and the MCP server name, so a release can't ship half-bumped.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const read = (f: string) => JSON.parse(fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));

test('release metadata: package.json and server.json agree', () => {
  const root = read('package.json');
  const server = read('server.json');
  assert.equal(server.name, root.mcpName, 'MCP Registry name = mcpName');
  assert.equal(server.version, root.version);
  assert.equal(server.packages[0].identifier, root.name);
  assert.equal(server.packages[0].version, root.version);
  assert.deepEqual(server.packages[0].packageArguments, [{ type: 'positional', value: 'mcp' }]);
  assert.ok(server.description.length <= 100, 'the registry caps the description at 100 characters');
  const plugin = read('plugin/.claude-plugin/plugin.json');
  const market = read('.claude-plugin/marketplace.json');
  assert.equal(plugin.version, root.version, 'a plugin version pins users to it: keep it in step');
  assert.deepEqual(plugin.mcpServers.airecall.args, ['-y', root.name, 'mcp']);
  assert.equal(market.plugins[0].name, plugin.name);
  assert.equal(market.plugins[0].source, './plugin', 'not the repo root: its bin/ would put an unbuilt airecall on PATH');
  assert.ok(fs.existsSync(new URL('../plugin/skills/airecall/SKILL.md', import.meta.url)));
});
