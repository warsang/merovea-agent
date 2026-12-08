import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../bin/merovea-agent.mjs', import.meta.url));

const temporaryDirectories = [];

after(async () => {
  await Promise.all(
    temporaryDirectories.map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function temporaryConfig(credentials = null) {
  const directory = await mkdtemp(join(tmpdir(), 'merovea-agent-test-'));
  temporaryDirectories.push(directory);
  const file = join(directory, 'agent.json');
  if (credentials !== null) await writeFile(file, `${JSON.stringify(credentials, null, 2)}\n`);
  return { directory, file };
}

function run(args, env = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      {
        env: { ...process.env, ...env },
        windowsHide: true,
        timeout: 30_000,
      },
      (error, stdout, stderr) => {
        resolve({ code: error?.code ?? 0, stdout, stderr });
      },
    );
  });
}

async function startServer(routes) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length === 0 ? null : Buffer.concat(chunks).toString('utf8');
    requests.push({ method: request.method, path: url.pathname, body });
    const route = routes[`${request.method ?? 'GET'} ${url.pathname}`];
    if (route === undefined) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    let parsed = null;
    if (body !== null) {
      try {
        parsed = JSON.parse(body);
      } catch {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'invalid_json' }));
        return;
      }
    }
    const result = await route({ request, body: parsed });
    response.writeHead(result.status ?? 200, {
      'content-type': result.contentType ?? 'application/json',
    });
    response.end(
      result.contentType === undefined || result.contentType === 'application/json'
        ? JSON.stringify(result.body ?? {})
        : Buffer.from(result.body ?? ''),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('server did not bind');
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('prints usage when no command is given', async () => {
  const result = await run([]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Merovea Cyber agent CLI/);
  assert.match(result.stdout, /merovea-agent login/);
});

test('refuses to read an account without credentials', async () => {
  const config = await temporaryConfig();
  const result = await run(['status'], { MEROVEA_AGENT_CONFIG: config.file });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /not connected/);
});

test('logs out without credentials without failing', async () => {
  const config = await temporaryConfig();
  const result = await run(['logout'], { MEROVEA_AGENT_CONFIG: config.file });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Signed out/);
});

test('reads the account through the saved credentials', async () => {
  const server = await startServer({
    'GET /auth/me': () => ({
      body: {
        email: 'agent@example.test',
        organizationId: 'org-a',
        role: 'analyst',
        agent: { deviceName: 'tester', scopes: ['profile:read'] },
      },
    }),
  });
  const config = await temporaryConfig({
    baseUrl: server.baseUrl,
    accessToken: 'access-a',
    refreshToken: 'refresh-a',
    accessExpiresAt: Date.now() + 3_600_000,
    scopes: ['profile:read'],
  });
  try {
    const result = await run(['status'], { MEROVEA_AGENT_CONFIG: config.file });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Account: agent@example\.test/);
    assert.match(result.stdout, /Organization: org-a/);
    assert.equal(server.requests[0]?.path, '/auth/me');
  } finally {
    await server.close();
  }
});

test('refreshes an expired access token and persists the new credentials', async () => {
  const server = await startServer({
    'POST /oauth/token': () => ({
      body: {
        access_token: 'access-b',
        refresh_token: 'refresh-b',
        expires_in: 3600,
        refresh_expires_in: 2592000,
        scope: 'profile:read assessments:read',
      },
    }),
    'GET /auth/me': () => ({
      body: {
        email: 'agent@example.test',
        organizationId: 'org-a',
        role: 'analyst',
        agent: { deviceName: 'tester', scopes: ['profile:read'] },
      },
    }),
  });
  const config = await temporaryConfig({
    baseUrl: server.baseUrl,
    accessToken: 'expired-access',
    refreshToken: 'refresh-a',
    accessExpiresAt: Date.now() - 1_000,
    scopes: ['profile:read'],
  });
  try {
    const result = await run(['status'], { MEROVEA_AGENT_CONFIG: config.file });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(
      server.requests.map((request) => `${request.method} ${request.path}`),
      ['POST /oauth/token', 'GET /auth/me'],
    );
    const saved = JSON.parse(await readFile(config.file, 'utf8'));
    assert.equal(saved.accessToken, 'access-b');
    assert.equal(saved.refreshToken, 'refresh-b');
    assert.deepEqual(saved.scopes, ['profile:read', 'assessments:read']);
  } finally {
    await server.close();
  }
});

test('retries once after a 401 and keeps the refreshed token', async () => {
  let meCalls = 0;
  const server = await startServer({
    'POST /oauth/token': () => ({
      body: { access_token: 'access-c', refresh_token: 'refresh-c', expires_in: 3600 },
    }),
    'GET /auth/me': () => {
      meCalls += 1;
      if (meCalls === 1) return { status: 401, body: { error: 'invalid_token' } };
      return { body: { email: 'agent@example.test', role: 'analyst', agent: { deviceName: 'tester', scopes: [] } } };
    },
  });
  const config = await temporaryConfig({
    baseUrl: server.baseUrl,
    accessToken: 'access-a',
    refreshToken: 'refresh-a',
    accessExpiresAt: Date.now() + 3_600_000,
    scopes: [],
  });
  try {
    const result = await run(['status'], { MEROVEA_AGENT_CONFIG: config.file });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(meCalls, 2);
    const saved = JSON.parse(await readFile(config.file, 'utf8'));
    assert.equal(saved.accessToken, 'access-c');
  } finally {
    await server.close();
  }
});

test('lists assessments as JSON when asked', async () => {
  const server = await startServer({
    'GET /jobs': () => ({
      body: {
        jobs: [
          { id: 'job-1', status: 'running', title: 'External assessment', createdAt: '2026-01-01' },
          { id: 'job-2', status: 'complete', title: 'Internal assessment', createdAt: '2026-01-02' },
        ],
      },
    }),
  });
  const config = await temporaryConfig({
    baseUrl: server.baseUrl,
    accessToken: 'access-a',
    refreshToken: 'refresh-a',
    accessExpiresAt: Date.now() + 3_600_000,
    scopes: [],
  });
  try {
    const result = await run(['assessments', 'list', '--status', 'complete', '--json'], {
      MEROVEA_AGENT_CONFIG: config.file,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [
      { id: 'job-2', status: 'complete', title: 'Internal assessment', createdAt: '2026-01-02' },
    ]);
  } finally {
    await server.close();
  }
});

test('revokes the refresh token on logout and removes the credentials', async () => {
  const server = await startServer({
    'POST /oauth/revoke': () => ({ body: { ok: true } }),
  });
  const config = await temporaryConfig({
    baseUrl: server.baseUrl,
    accessToken: 'access-a',
    refreshToken: 'refresh-a',
    accessExpiresAt: Date.now() + 3_600_000,
    scopes: [],
  });
  try {
    const result = await run(['logout'], { MEROVEA_AGENT_CONFIG: config.file });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(server.requests[0]?.path, '/oauth/revoke');
    assert.match(server.requests[0]?.body ?? '', /refresh-a/);
    await assert.rejects(readFile(config.file, 'utf8'));
  } finally {
    await server.close();
  }
});
