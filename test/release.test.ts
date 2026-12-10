// package.json, server.json and plugin manifests agree on versions and MCP args, so a release can't ship half-bumped.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const read = (f: string) => JSON.parse(fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));

test('release metadata: package.json, server.json and plugin manifests agree', () => {
  const root = read('package.json');
  const server = read('server.json');
  assert.equal(server.name, root.mcpName, 'MCP Registry name = mcpName');
  assert.equal(server.version, root.version);
  assert.equal(server.packages[0].identifier, root.name);
  assert.equal(server.packages[0].version, root.version);
  assert.deepEqual(server.packages[0].packageArguments, [{ type: 'positional', value: 'mcp' }]);
  assert.ok(server.description.length <= 100, 'the registry caps the description at 100 characters');

  const claudePlugin = read('plugin/.claude-plugin/plugin.json');
  const market = read('.claude-plugin/marketplace.json');
  assert.equal(claudePlugin.version, root.version, 'a plugin version pins users to it: keep it in step');
  assert.deepEqual(claudePlugin.mcpServers.airecall.args, ['-y', root.name, 'mcp']);
  assert.equal(market.plugins[0].name, claudePlugin.name);
  assert.equal(market.plugins[0].source, './plugin', 'not the repo root: its bin/ would put an unbuilt airecall on PATH');

  const agyPlugin = read('plugin/.antigravity-plugin/plugin.json');
  const agyMcp = read('plugin/mcp_config.json');
  assert.equal(agyPlugin.name, claudePlugin.name);
  assert.equal(agyPlugin.version, root.version, 'Antigravity plugin version matches package.json');
  assert.equal(agyPlugin.license, root.license);
  assert.ok(agyPlugin.logo && fs.existsSync(new URL(`../plugin/${agyPlugin.logo}`, import.meta.url)), 'Antigravity plugin logo exists');
  assert.deepEqual(agyMcp.mcpServers.mcp.args, ['-y', root.name, 'mcp']);

  const skillsDir = new URL('../plugin/skills/', import.meta.url);
  const dirs = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  assert.ok(dirs.includes('airecall') && dirs.includes('airecall-summary') && dirs.includes('airecall-health'));
  for (const name of dirs) {
    const body = fs.readFileSync(new URL(`../plugin/skills/${name}/SKILL.md`, import.meta.url), 'utf8');
    assert.match(body, new RegExp(`^---\\n[\\s\\S]*?^name:\\s*${name}\\s*$`, 'm'), `skill frontmatter name matches folder ${name}`);
  }
});
