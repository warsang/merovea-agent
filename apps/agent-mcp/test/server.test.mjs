import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, access, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { TOOLS, createServer as createMcpServer, toolList } from '../src/server.mjs';

function fakeApi(overrides = {}) {
  return {
    getStatus: async () => ({ email: 'analyst@example.test', organizationId: 'org-1' }),
    listAssessments: async () => [
      { id: 'a-1', status: 'complete' },
      { id: 'a-2', status: 'running' },
    ],
    getAssessment: async (id) => ({ id, status: 'complete' }),
    getActivity: async (id) => ({ entries: [{ type: 'step', message: id }] }),
    getFindings: async () => [
      { title: 'lead', depth: 'observed' },
      { title: 'real', depth: 'impact' },
    ],
    downloadReport: async () => new Uint8Array([37, 80, 68, 70]),
    exportSarif: async () => new TextEncoder().encode('{"version":"2.1.0"}'),
    ...overrides,
  };
}

function call(server, name, args = {}) {
  return server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
}

test('initialize advertises tools and the server identity', async () => {
  const server = createMcpServer({ api: fakeApi() });
  const response = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.equal(response.result.protocolVersion, '2025-06-18');
  assert.equal(response.result.serverInfo.name, 'merovea-agent-mcp');
  assert.deepEqual(response.result.capabilities, { tools: { listChanged: false } });
});

test('tools/list exposes only protocol fields and every tool has a schema', () => {
  const tools = toolList();
  assert.equal(tools.length, TOOLS.length);
  assert.ok(tools.every((tool) => tool.handler === undefined));
  assert.ok(tools.every((tool) => tool.inputSchema.type === 'object'));
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [
      'merovea_status',
      'merovea_list_assessments',
      'merovea_get_assessment',
      'merovea_get_assessment_activity',
      'merovea_get_findings',
      'merovea_download_report',
      'merovea_export_sarif',
    ],
  );
});

test('notifications are not answered and unknown methods fail', async () => {
  const server = createMcpServer({ api: fakeApi() });
  assert.equal(
    await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    null,
  );
  const response = await server.handle({ jsonrpc: '2.0', id: 2, method: 'resources/list' });
  assert.equal(response.error.code, -32601);
});

test('tools/call validates required arguments', async () => {
  const server = createMcpServer({ api: fakeApi() });
  const response = await call(server, 'merovea_get_assessment');
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /requires the string argument "id"/);
});

test('tools/call filters findings by minimum depth', async () => {
  const server = createMcpServer({ api: fakeApi() });
  const response = await call(server, 'merovea_get_findings', { id: 'a-1', minDepth: 'impact' });
  assert.deepEqual(JSON.parse(response.result.content[0].text), [
    { title: 'real', depth: 'impact' },
  ]);
});

test('tools/call rejects an unknown minimum depth', async () => {
  const server = createMcpServer({ api: fakeApi() });
  const response = await call(server, 'merovea_get_findings', { id: 'a-1', minDepth: 'guessed' });
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /unknown minDepth "guessed"/);
});

test('report and SARIF writers stay inside the output directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'merovea-output-'));
  const server = createMcpServer({ api: fakeApi(), outputDir: directory });

  for (const name of ['merovea_download_report', 'merovea_export_sarif']) {
    const escaped = await call(server, name, { id: 'a-1', out: '../escape.bin' });
    assert.equal(escaped.result.isError, true);
    assert.match(escaped.result.content[0].text, /refusing to write outside/);
  }
  await assert.rejects(access(join(directory, '..', 'escape.bin')));

  const written = await call(server, 'merovea_download_report', { id: 'a-1', out: 'report.pdf' });
  assert.equal(written.result.isError, undefined);
  assert.deepEqual(await readFile(join(directory, 'report.pdf')), Buffer.from('%PDF'));
});

test('tools/call turns a session error into an MCP tool error', async () => {
  const server = createMcpServer({
    api: fakeApi({
      getStatus: async () => {
        throw new Error('not connected: run `npx -y @merovea/agent-cli@1 login` first');
      },
    }),
    log: () => undefined,
  });
  const response = await call(server, 'merovea_status');
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /not connected/);
});

test('the stdio server answers a real client over a fixture API', async () => {
  const requests = [];
  const http = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (request.url === '/jobs') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ jobs: [{ id: 'a-1', status: 'complete' }] }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address();
  const directory = await mkdtemp(join(tmpdir(), 'merovea-agent-mcp-'));
  const config = join(directory, 'agent.json');
  await writeFile(
    config,
    JSON.stringify({
      baseUrl: `http://127.0.0.1:${port}`,
      accessToken: 'test-token',
      refreshToken: 'test-refresh',
      accessExpiresAt: Date.now() + 3600_000,
    }),
  );

  const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/merovea-agent-mcp.mjs', import.meta.url))], {
    env: { ...process.env, MEROVEA_AGENT_CONFIG: config },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    for (const line of chunk.split('\n')) if (line.trim() !== '') lines.push(JSON.parse(line));
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'merovea_list_assessments', arguments: {} },
    })}\n`,
  );
  child.stdin.end();

  const exitCode = await new Promise((resolve) => child.on('close', resolve));
  http.close();
  assert.equal(exitCode, 0);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(JSON.parse(lines[1].result.content[0].text), [
    { id: 'a-1', status: 'complete' },
  ]);
  assert.deepEqual(requests, ['GET /jobs']);
  assert.match(child.spawnargs.join(' '), /merovea-agent-mcp\.mjs/);
});
