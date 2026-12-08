import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createAgentApi } from '../src/client.mjs';

function memoryFiles(store) {
  return {
    readFile: async (path) => {
      if (!Object.prototype.hasOwnProperty.call(store, path)) throw new Error('missing');
      return store[path];
    },
    writeFile: async (path, value) => {
      store[path] = value;
    },
    mkdir: async () => undefined,
    chmod: async () => undefined,
  };
}

function tokenResponse(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('refresh keeps the existing refresh token when the server omits it', async () => {
  const store = {};
  const api = createAgentApi({
    credentialsPath: 'agent.json',
    fileOps: memoryFiles(store),
    now: () => 1000,
    fetchImpl: async () => tokenResponse({ access_token: 'new-access', expires_in: 60 }),
  });

  const next = await api.refresh({
    baseUrl: 'https://example.test',
    accessToken: 'old-access',
    refreshToken: 'keep-me',
  });

  assert.equal(next.accessToken, 'new-access');
  assert.equal(next.refreshToken, 'keep-me');
  assert.equal(JSON.parse(store['agent.json']).refreshToken, 'keep-me');
});

test('refresh replaces the refresh token when the server rotates it', async () => {
  const store = {};
  const api = createAgentApi({
    credentialsPath: 'agent.json',
    fileOps: memoryFiles(store),
    now: () => 1000,
    fetchImpl: async () =>
      tokenResponse({ access_token: 'new-access', refresh_token: 'rotated', expires_in: 60 }),
  });

  const next = await api.refresh({
    baseUrl: 'https://example.test',
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
  });

  assert.equal(next.refreshToken, 'rotated');
  assert.equal(JSON.parse(store['agent.json']).refreshToken, 'rotated');
});
