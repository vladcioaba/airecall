// Every place that names the version or the MCP server name agrees, so a release can't ship half-bumped.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

const read = (f: string) => JSON.parse(fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));

test('release metadata: package.json, server.json and the short-name package agree', () => {
  const root = read('package.json');
  const server = read('server.json');
  const short = read('packages/airecall/package.json');
  assert.equal(server.name, root.mcpName, 'MCP Registry name = mcpName');
  assert.equal(server.version, root.version);
  assert.equal(server.packages[0].identifier, root.name);
  assert.equal(server.packages[0].version, root.version);
  assert.deepEqual(server.packages[0].packageArguments, [{ type: 'positional', value: 'mcp' }]);
  assert.ok(server.description.length <= 100, 'the registry caps the description at 100 characters');
  assert.equal(short.version, root.version);
  assert.equal(short.dependencies[root.name], root.version, 'the short name pins the same version');
});
