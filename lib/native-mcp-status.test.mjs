import assert from 'node:assert/strict';
import test from 'node:test';
import { createJiti } from 'jiti';
const { nativeMcpRows, piMcpStatus, codexMcpStatus } = await createJiti(import.meta.url).import('./native-mcp-status.ts');

test('OMP and OpenCode project status is allow-listed, including tool-less servers', () => {
  assert.deepEqual(nativeMcpRows([{ name: 'docs', status: { status: 'connected', url: 'SECRET' }, config: { env: 'SECRET' } }, { name: 'local', status: 'connecting', tools: ['search'], error: 'SECRET' }]), [
    { name: 'docs', status: 'connected', tools: [] }, { name: 'local', status: 'pending', tools: [{ name: 'search' }] },
  ]);
  assert.throws(() => nativeMcpRows({}));
});

test('Pi counts live servers, drops diagnostic lines, distinguishes missing from empty', () => {
  assert.deepEqual(piMcpStatus('docs: connected, 3 tools (codemode)\nbroken: failed (direct)\n    endpoint SECRET\nconfig error: SECRET'), [
    { name: 'docs', status: 'connected', tools: [], toolCount: 3 }, { name: 'broken', status: 'failed', tools: [] },
  ]);
  assert.deepEqual(piMcpStatus('No MCP servers configured. Add them to /private/path or .pi/mcp.json.'), []);
  assert.equal(piMcpStatus('config error: private data'), undefined);
  assert.equal(piMcpStatus('unrecognized'), undefined);
});

test('Codex paginates the selected thread and does not infer health from auth or cached tools', async () => {
  const calls = [];
  const servers = await codexMcpStatus({ request: async (method, params) => {
    calls.push([method, params]);
    return params.cursor ? { data: [{ name: 'unknown', authStatus: 'oAuth', tools: { lookup: { secret: true } } }] } : { nextCursor: 'next', data: [{ name: 'live', runtimeStatus: 'connected', tools: {}, httpUrl: 'SECRET' }] };
  } }, 'thread');
  assert.deepEqual(calls.map(([m, p]) => [m, p.threadId, p.cursor]), [['mcpServerStatus/list', 'thread', undefined], ['mcpServerStatus/list', 'thread', 'next']]);
  assert.deepEqual(servers, [{ name: 'live', status: 'connected', tools: [] }, { name: 'unknown', status: 'unknown', tools: [{ name: 'lookup' }] }]);
});
