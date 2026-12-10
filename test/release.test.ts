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
  // Anthropic's plugin directory blocks a launcher that runs an unpinned package
  const pinned = ['-y', `${root.name}@${root.version}`, 'mcp'];
  assert.deepEqual(claudePlugin.mcpServers.airecall.args, pinned);
  assert.equal(market.plugins[0].name, claudePlugin.name);
  assert.equal(market.plugins[0].source, './plugin', 'not the repo root: its bin/ would put an unbuilt airecall on PATH');

  const agyPlugin = read('plugin/.antigravity-plugin/plugin.json');
  const agyMcp = read('plugin/mcp_config.json');
  assert.equal(agyPlugin.name, claudePlugin.name);
  assert.equal(agyPlugin.version, root.version, 'Antigravity plugin version matches package.json');
  assert.equal(agyPlugin.license, root.license);
  assert.ok(agyPlugin.logo && fs.existsSync(new URL(`../plugin/${agyPlugin.logo}`, import.meta.url)), 'Antigravity plugin logo exists');
  assert.deepEqual(agyMcp.mcpServers.mcp.args, pinned);

  const ghMarket = read('.github/plugin/marketplace.json');
  assert.equal(ghMarket.metadata.version, root.version, 'Copilot marketplace version matches package.json');
  assert.equal(ghMarket.plugins[0].name, claudePlugin.name);
  assert.equal(ghMarket.plugins[0].version, root.version);
  assert.equal(ghMarket.plugins[0].source, './plugin');

  const codexMarket = read('.agents/plugins/marketplace.json');
  const codexPlugin = read('plugin/.codex-plugin/plugin.json');
  assert.equal(codexMarket.plugins[0].name, codexPlugin.name);
  assert.equal(codexMarket.plugins[0].source.path, './plugin');
  assert.equal(codexPlugin.name, claudePlugin.name);
  assert.equal(codexPlugin.version, root.version, 'Codex plugin version matches package.json');
  assert.equal(codexPlugin.license, root.license);
  assert.equal(codexPlugin.skills, './skills/');
  assert.equal(codexPlugin.mcpServers, './mcp_config.json');
  assert.ok(fs.existsSync(new URL(`../plugin/${codexPlugin.interface.composerIcon.replace(/^\.\//, '')}`, import.meta.url)));

  const skillsDir = new URL('../plugin/skills/', import.meta.url);
  const dirs = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  assert.deepEqual(dirs, ['airecall']);
  for (const name of dirs) {
    const body = fs.readFileSync(new URL(`../plugin/skills/${name}/SKILL.md`, import.meta.url), 'utf8');
    assert.match(body, new RegExp(`^---\\n[\\s\\S]*?^name:\\s*${name}\\s*$`, 'm'), `skill frontmatter name matches folder ${name}`);
  }
});
