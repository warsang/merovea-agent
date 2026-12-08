import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import {
  CLIENT_ID,
  CliError,
  DEFAULT_BASE,
  SCOPES,
  createAgentCli,
  parse,
} from '../src/cli.mjs';

const CONFIG = '/tmp/merovea/agent.json';
const NOW = 1_000_000;
const CREDS = {
  baseUrl: 'https://api.test',
  accessToken: 'access-1',
  refreshToken: 'refresh-1',
  accessExpiresAt: NOW + 3_600_000,
  scopes: ['profile:read'],
};

function memoryFiles(initial = {}) {
  const files = new Map(Object.entries(initial));
  const calls = { mkdir: [], chmod: [], writes: [], removed: [] };
  return {
    files,
    calls,
    async readFile(path) {
      if (!files.has(path)) {
        const error = new Error(`ENOENT: ${path}`);
        error.code = 'ENOENT';
        throw error;
      }
      return files.get(path);
    },
    async writeFile(path, data) {
      files.set(path, data);
      calls.writes.push([path, data]);
    },
    async mkdir(path, options) {
      calls.mkdir.push([path, options]);
    },
    async chmod(path, mode) {
      calls.chmod.push([path, mode]);
    },
    async rm(path, options) {
      calls.removed.push([path, options]);
      files.delete(path);
    },
  };
}

function jsonResponse(body, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
  };
}

function bytesResponse(bytes, status = 200) {
  const data = Uint8Array.from(bytes);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => new TextDecoder().decode(data),
    arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
  };
}

function harness(options = {}) {
  const queue = [...(options.responses ?? [])];
  const calls = [];
  const logs = [];
  const errors = [];
  const spawnCalls = [];
  const sleeps = [];
  const store = options.fileOps ?? memoryFiles(options.files ?? {});
  const env = {
    ...(options.config === null ? {} : { MEROVEA_AGENT_CONFIG: options.config ?? CONFIG }),
    ...(options.env ?? {}),
  };
  const cli = createAgentCli({
    env,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      const next = queue.shift();
      if (next === undefined) throw new Error(`unexpected fetch: ${url}`);
      return typeof next === 'function' ? next(url, init) : next;
    },
    platform: options.platform ?? 'linux',
    home: options.home ?? '/home/tester',
    hostname: () => options.hostname ?? 'tester-box',
    now: options.now ?? (() => NOW),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (line) => logs.push(line),
    logError: (line) => errors.push(line),
    spawnImpl:
      options.spawn ??
      ((command, args, spawnOptions) => {
        spawnCalls.push({ command, args, spawnOptions, unref: false });
        return {
          unref() {
            spawnCalls[spawnCalls.length - 1].unref = true;
          },
        };
      }),
    fileOps: store,
  });
  return { cli, calls, logs, errors, spawnCalls, sleeps, store, queue };
}

function credentialsFile(creds = CREDS) {
  return { [CONFIG]: `${JSON.stringify(creds)}\n` };
}

describe('agent CLI argument parsing', () => {
  it('separates positional arguments from flags', () => {
    assert.deepEqual(parse(['list', '--json', '--status', 'done', '--name', 'laptop']), {
      positional: ['list'],
      flags: { json: true, status: 'done', name: 'laptop' },
    });
  });

  it('treats a flag followed by another flag as boolean', () => {
    assert.deepEqual(parse(['--flag', '--other', 'value']), {
      positional: [],
      flags: { flag: true, other: 'value' },
    });
  });

  it('keeps repeated flags as the last value', () => {
    assert.deepEqual(parse(['--status', 'a', '--status', 'b']), {
      positional: [],
      flags: { status: 'b' },
    });
  });
});

describe('agent CLI configuration', () => {
  it('prefers the flag, then the environment, then the default base', () => {
    const withEnv = harness({ env: { MEROVEA_API_URL: 'https://env.test/api/' } });
    assert.equal(withEnv.cli.baseUrl(), 'https://env.test/api');
    assert.equal(withEnv.cli.baseUrl('https://flag.test///'), 'https://flag.test');
    const plain = harness();
    assert.equal(plain.cli.baseUrl(), DEFAULT_BASE);
  });

  it('uses the explicit credentials file', () => {
    const { cli } = harness();
    assert.equal(cli.credentialsPath(), CONFIG);
  });

  it('uses APPDATA on Windows', () => {
    const { cli } = harness({
      config: null,
      platform: 'win32',
      env: { APPDATA: 'C:\\Users\\tester\\AppData\\Roaming' },
    });
    assert.equal(
      cli.credentialsPath(),
      join('C:\\Users\\tester\\AppData\\Roaming', 'merovea', 'agent.json'),
    );
  });

  it('falls back to the home directory on Windows', () => {
    const { cli } = harness({ config: null, platform: 'win32', home: 'C:\\Users\\tester' });
    assert.equal(
      cli.credentialsPath(),
      join('C:\\Users\\tester', 'AppData', 'Roaming', 'merovea', 'agent.json'),
    );
  });

  it('uses Application Support on macOS', () => {
    const { cli } = harness({ config: null, platform: 'darwin', home: '/Users/tester' });
    assert.equal(
      cli.credentialsPath(),
      join('/Users/tester', 'Library', 'Application Support', 'merovea', 'agent.json'),
    );
  });

  it('uses XDG_CONFIG_HOME on Linux when set', () => {
    const { cli } = harness({
      config: null,
      platform: 'linux',
      env: { XDG_CONFIG_HOME: '/home/tester/.xdg' },
    });
    assert.equal(cli.credentialsPath(), join('/home/tester/.xdg', 'merovea', 'agent.json'));
  });

  it('falls back to .config on Linux', () => {
    const { cli } = harness({ config: null, platform: 'linux', home: '/home/tester' });
    assert.equal(cli.credentialsPath(), join('/home/tester/.config', 'merovea', 'agent.json'));
  });
});

describe('agent CLI credentials', () => {
  it('reads a stored credential file', async () => {
    const { cli } = harness({ files: credentialsFile() });
    assert.deepEqual(await cli.readCredentials(), CREDS);
  });

  it('returns null for a missing or malformed file', async () => {
    const missing = harness();
    assert.equal(await missing.cli.readCredentials(), null);
    const malformed = harness({ files: { [CONFIG]: '{' } });
    assert.equal(await malformed.cli.readCredentials(), null);
  });

  it('writes the credentials with a private mode and directory', async () => {
    const { cli, store } = harness();
    await cli.saveCredentials(CREDS);
    assert.equal(store.files.get(CONFIG), `${JSON.stringify(CREDS, null, 2)}\n`);
    assert.deepEqual(store.calls.mkdir, [[dirname(CONFIG), { recursive: true, mode: 0o700 }]]);
    assert.deepEqual(store.calls.chmod, [[CONFIG, 0o600]]);
  });

  it('still saves when chmod is unsupported', async () => {
    const files = memoryFiles();
    files.chmod = async () => {
      throw new Error('unsupported');
    };
    const { cli } = harness({ fileOps: files });
    await cli.saveCredentials(CREDS);
    assert.equal(files.files.get(CONFIG), `${JSON.stringify(CREDS, null, 2)}\n`);
  });

  it('refuses a command without credentials', async () => {
    const { cli } = harness();
    await assert.rejects(cli.requireCredentials(), (error) => {
      assert.ok(error instanceof CliError);
      assert.equal(error.message, 'not connected; run `merovea-agent login` first');
      return true;
    });
  });
});

describe('agent CLI HTTP', () => {
  it('sends the bearer token and no body on a read', async () => {
    const { cli, calls } = harness({ responses: [jsonResponse({ ok: true })] });
    await cli.request(CREDS, '/jobs');
    assert.equal(calls[0].url, 'https://api.test/jobs');
    assert.equal(calls[0].init.method, 'GET');
    assert.deepEqual(calls[0].init.headers, {
      accept: 'application/json',
      authorization: 'Bearer access-1',
    });
    assert.equal(calls[0].init.body, undefined);
  });

  it('sends a JSON body and no authorization without a token', async () => {
    const { cli, calls } = harness({ responses: [jsonResponse({ ok: true })] });
    await cli.request({ baseUrl: 'https://api.test' }, '/oauth/revoke', {
      method: 'POST',
      body: { token: 'r' },
    });
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(calls[0].init.headers, {
      accept: 'application/json',
      'content-type': 'application/json',
    });
    assert.equal(calls[0].init.body, '{"token":"r"}');
  });

  it('refreshes a token and saves the new expiry and scopes', async () => {
    const { cli, calls, store } = harness({
      files: credentialsFile(),
      responses: [
        jsonResponse({
          access_token: 'access-2',
          refresh_token: 'refresh-2',
          expires_in: 60,
          refresh_expires_in: 120,
          scope: 'profile:read findings:read',
        }),
      ],
    });
    const next = await cli.refresh(CREDS);
    assert.equal(next.accessToken, 'access-2');
    assert.equal(next.refreshToken, 'refresh-2');
    assert.equal(next.accessExpiresAt, NOW + 60_000);
    assert.equal(next.refreshExpiresAt, NOW + 120_000);
    assert.deepEqual(next.scopes, ['profile:read', 'findings:read']);
    assert.equal(JSON.parse(store.files.get(CONFIG)).accessToken, 'access-2');
    assert.equal(calls[0].url, 'https://api.test/oauth/token');
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      client_id: CLIENT_ID,
    });
  });

  it('keeps the old scopes and default lifetimes when the server omits them', async () => {
    const { cli } = harness({
      files: credentialsFile(),
      responses: [jsonResponse({ access_token: 'a', refresh_token: 'r' })],
    });
    const next = await cli.refresh(CREDS);
    assert.equal(next.accessExpiresAt, NOW + 3_600_000);
    assert.equal(next.refreshExpiresAt, NOW + 2_592_000_000);
    assert.deepEqual(next.scopes, ['profile:read']);
  });

  it('reports a refused refresh in JSON and text forms', async () => {
    const json = harness({
      files: credentialsFile(),
      responses: [jsonResponse({ error: 'invalid_grant' }, 400)],
    });
    await assert.rejects(json.cli.refresh(CREDS), /session expired: invalid_grant/);
    const text = harness({
      files: credentialsFile(),
      responses: [jsonResponse('boom', 500)],
    });
    await assert.rejects(text.cli.refresh(CREDS), /session expired: boom/);
    const empty = harness({
      files: credentialsFile(),
      responses: [jsonResponse('', 500)],
    });
    await assert.rejects(
      empty.cli.refresh(CREDS),
      /session expired: run merovea-agent login again/,
    );
  });

  it('rejects a refresh response without an access token', async () => {
    const { cli } = harness({
      files: credentialsFile(),
      responses: [jsonResponse({ refresh_token: 'r' })],
    });
    await assert.rejects(cli.refresh(CREDS), /session expired: \{"refresh_token":"r"\}/);
  });

  it('uses a fresh token without refreshing', async () => {
    const { cli, calls } = harness({ responses: [jsonResponse({ email: 'a' })] });
    const response = await cli.authenticated(CREDS, '/auth/me');
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
  });

  it('refreshes a token close to expiry before the request', async () => {
    const near = { ...CREDS, accessExpiresAt: NOW + 30_000 };
    const { cli, calls } = harness({
      files: credentialsFile(near),
      responses: [
        jsonResponse({ access_token: 'a2', refresh_token: 'r2', expires_in: 3600 }),
        jsonResponse({ email: 'a' }),
      ],
    });
    const response = await cli.authenticated(near, '/auth/me');
    assert.equal(response.status, 200);
    assert.equal(calls[0].url, 'https://api.test/oauth/token');
    assert.equal(calls[1].url, 'https://api.test/auth/me');
    assert.equal(calls[1].init.headers.authorization, 'Bearer a2');
  });

  it('refreshes and retries after a 401', async () => {
    const { cli, calls } = harness({
      files: credentialsFile(),
      responses: [
        jsonResponse({ error: 'expired' }, 401),
        jsonResponse({ access_token: 'a2', refresh_token: 'r2' }),
        jsonResponse({ email: 'a' }),
      ],
    });
    const response = await cli.authenticated(CREDS, '/auth/me');
    assert.equal(response.status, 200);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].init.headers.authorization, 'Bearer a2');
  });

  it('reads the account', async () => {
    const { cli } = harness({ responses: [jsonResponse({ email: 'a', role: 'customer' })] });
    assert.deepEqual(await cli.me(CREDS), { email: 'a', role: 'customer' });
  });

  it('reports an account read failure in JSON and text forms', async () => {
    const json = harness({ responses: [jsonResponse({ error: 'nope' }, 403)] });
    await assert.rejects(json.cli.me(CREDS), /could not read the account: nope/);
    const text = harness({ responses: [jsonResponse('bad gateway', 502)] });
    await assert.rejects(text.cli.me(CREDS), /could not read the account: bad gateway/);
  });
});

describe('agent CLI tables', () => {
  it('says so when there are no rows', () => {
    const { cli, logs } = harness();
    cli.printTable([], [{ key: 'id', header: 'ID' }]);
    assert.deepEqual(logs, ['No results.']);
  });

  it('pads, truncates and leaves missing values blank', () => {
    const { cli, logs } = harness();
    cli.printTable(
      [
        { id: 'a', title: 'short' },
        { id: 'b', title: 'x'.repeat(80) },
      ],
      [
        { key: 'id', header: 'ID' },
        { key: 'title', header: 'Title' },
        { key: 'missing', header: 'Missing' },
      ],
    );
    assert.match(logs[0], /^ID {2}Title {2,}Missing$/);
    assert.equal(logs[1], `--  ${'-'.repeat(48)}  -------`);
    assert.equal(logs[2].trimEnd(), 'a   short');
    assert.equal(logs[3].trimEnd(), `b   ${'x'.repeat(48)}`);
  });
});

describe('agent CLI assessments', () => {
  const jobs = {
    jobs: [
      { id: 'j1', status: 'done', title: 'First', createdAt: '2026-01-01' },
      { id: 'j2', status: 'queued', title: 'Second', createdAt: '2026-01-02' },
    ],
  };

  it('lists every assessment as a table', async () => {
    const { cli, logs, calls } = harness({
      files: credentialsFile(),
      responses: [jsonResponse(jobs)],
    });
    await cli.listAssessments({});
    assert.equal(calls[0].url, 'https://api.test/jobs');
    assert.equal(logs[0].trimEnd(), 'ID  Status  Assessment  Requested');
    assert.equal(logs[2].trimEnd(), 'j1  done    First       2026-01-01');
    assert.equal(logs[3].trimEnd(), 'j2  queued  Second      2026-01-02');
  });

  it('filters by status and prints JSON', async () => {
    const { cli, logs } = harness({
      files: credentialsFile(),
      responses: [jsonResponse(jobs)],
    });
    await cli.listAssessments({ status: 'queued', json: true });
    assert.deepEqual(JSON.parse(logs[0]), [jobs.jobs[1]]);
  });

  it('reports a list failure', async () => {
    const json = harness({
      files: credentialsFile(),
      responses: [jsonResponse({ error: 'nope' }, 500)],
    });
    await assert.rejects(json.cli.listAssessments({}), /could not list assessments: nope/);
    const text = harness({
      files: credentialsFile(),
      responses: [jsonResponse('down', 503)],
    });
    await assert.rejects(text.cli.listAssessments({}), /could not list assessments: down/);
  });

  it('reads an assessment and unwraps its job', async () => {
    const { cli, logs, calls } = harness({
      files: credentialsFile(),
      responses: [jsonResponse({ job: { id: 'a/b', status: 'done' } })],
    });
    await cli.getAssessment('a/b', {});
    assert.equal(calls[0].url, 'https://api.test/jobs/a%2Fb');
    assert.equal(logs[0], JSON.stringify({ id: 'a/b', status: 'done' }, null, 2));
  });

  it('prints the whole assessment with --json', async () => {
    const body = { job: { id: 'j' }, findings: [] };
    const { cli, logs } = harness({ files: credentialsFile(), responses: [jsonResponse(body)] });
    await cli.getAssessment('j', { json: true });
    assert.equal(logs[0], JSON.stringify(body, null, 2));
  });

  it('reports an assessment read failure', async () => {
    const { cli } = harness({
      files: credentialsFile(),
      responses: [jsonResponse({ error: 'missing' }, 404)],
    });
    await assert.rejects(cli.getAssessment('j', {}), /could not read the assessment: missing/);
  });

  it('prints activity entries and trims them', async () => {
    const { cli, logs } = harness({
      files: credentialsFile(),
      responses: [
        jsonResponse({
          entries: [
            { type: 'tool', result: '  hello  ' },
            { type: 'message', message: 'next' },
            { type: 'empty' },
            { type: 'long', result: 'x'.repeat(400) },
          ],
        }),
      ],
    });
    await cli.activity('j', {});
    assert.deepEqual(logs, [
      '[tool] hello',
      '[message] next',
      '[empty] ',
      `[long] ${'x'.repeat(300)}`,
    ]);
  });

  it('prints activity JSON', async () => {
    const body = { entries: [{ type: 'tool', result: 'x' }] };
    const { cli, logs } = harness({ files: credentialsFile(), responses: [jsonResponse(body)] });
    await cli.activity('j', { json: true });
    assert.equal(logs[0], JSON.stringify(body, null, 2));
  });

  it('reports an activity read failure', async () => {
    const { cli } = harness({
      files: credentialsFile(),
      responses: [jsonResponse('down', 500)],
    });
    await assert.rejects(cli.activity('j', {}), /could not read the activity: down/);
  });
});

describe('agent CLI findings', () => {
  const findingsBody = {
    findings: [
      { severity: 'high', depth: 'impact', title: 'A', assetLocation: 'a.test' },
      { severity: 'low', depth: 'observed', title: 'B', assetLocation: 'b.test' },
      { severity: 'medium', title: 'C', assetLocation: 'c.test' },
    ],
  };

  it('prints every finding as a table', async () => {
    const { cli, logs } = harness({
      files: credentialsFile(),
      responses: [jsonResponse(findingsBody)],
    });
    await cli.findings('j', {});
    const lines = logs.map((line) => line.trimEnd());
    assert.equal(lines[0], 'Severity  Depth     Finding  Asset');
    assert.match(lines[2], /^high\s+impact\s+A\s+a\.test$/);
    assert.match(lines[4], /^medium\s+C\s+c\.test$/);
  });

  it('filters by minimum depth', async () => {
    const { cli, logs } = harness({
      files: credentialsFile(),
      responses: [jsonResponse(findingsBody)],
    });
    await cli.findings('j', { 'min-depth': 'impact' });
    assert.equal(logs.length, 3);
    assert.match(logs[2], /^high/);
  });

  it('refuses an unknown minimum depth', async () => {
    const { cli } = harness({
      files: credentialsFile(),
      responses: [jsonResponse(findingsBody)],
    });
    await assert.rejects(
      cli.findings('j', { 'min-depth': 'nope' }),
      /--min-depth must be observed, reproduced, impact or exploited/,
    );
  });

  it('prints findings JSON', async () => {
    const { cli, logs } = harness({
      files: credentialsFile(),
      responses: [jsonResponse(findingsBody)],
    });
    await cli.findings('j', { json: true, 'min-depth': 'reproduced' });
    assert.deepEqual(JSON.parse(logs[0]), [findingsBody.findings[0]]);
  });

  it('reports a findings read failure', async () => {
    const { cli } = harness({
      files: credentialsFile(),
      responses: [jsonResponse({ error: 'nope' }, 500)],
    });
    await assert.rejects(cli.findings('j', {}), /could not read findings: nope/);
  });

  it('downloads SARIF to the default and chosen paths', async () => {
    const first = harness({
      files: credentialsFile(),
      responses: [bytesResponse([1, 2, 3])],
    });
    await first.cli.findings('j', { sarif: true });
    assert.deepEqual([...first.store.files.get('j.sarif')], [1, 2, 3]);
    assert.deepEqual(first.logs, ['Wrote j.sarif']);

    const second = harness({
      files: credentialsFile(),
      responses: [bytesResponse([4, 5])],
    });
    await second.cli.findings('j', { sarif: true, out: 'out.sarif' });
    assert.deepEqual([...second.store.files.get('out.sarif')], [4, 5]);
    assert.deepEqual(second.logs, ['Wrote out.sarif']);
  });

  it('reports a SARIF refusal', async () => {
    const { cli } = harness({
      files: credentialsFile(),
      responses: [jsonResponse({}, 500)],
    });
    await assert.rejects(cli.findings('j', { sarif: true }), /could not read SARIF: 500/);
  });
});

describe('agent CLI reports', () => {
  it('downloads a PDF by default', async () => {
    const { cli, logs, calls, store } = harness({
      files: credentialsFile(),
      responses: [bytesResponse([1, 2, 3])],
    });
    await cli.report('j', {});
    assert.equal(calls[0].url, 'https://api.test/jobs/j/report/pdf');
    assert.deepEqual([...store.files.get('j.pdf')], [1, 2, 3]);
    assert.deepEqual(logs, ['Wrote j.pdf (3 bytes)']);
  });

  it('downloads DOCX to the chosen path', async () => {
    const { cli, logs, calls, store } = harness({
      files: credentialsFile(),
      responses: [bytesResponse([9])],
    });
    await cli.report('j', { format: 'docx', out: 'report.docx' });
    assert.equal(calls[0].url, 'https://api.test/jobs/j/report/docx');
    assert.deepEqual([...store.files.get('report.docx')], [9]);
    assert.deepEqual(logs, ['Wrote report.docx (1 bytes)']);
  });

  it('reports a report refusal in JSON and text forms', async () => {
    const json = harness({
      files: credentialsFile(),
      responses: [jsonResponse({ error: 'not ready' }, 409)],
    });
    await assert.rejects(json.cli.report('j', {}), /could not download the report: not ready/);
    const text = harness({
      files: credentialsFile(),
      responses: [jsonResponse('down', 502)],
    });
    await assert.rejects(text.cli.report('j', {}), /could not download the report: down/);
  });
});

describe('agent CLI account commands', () => {
  it('prints the account status', async () => {
    const account = {
      email: 'a@example.test',
      organizationId: 'org-1',
      role: 'customer',
      agent: { deviceName: 'laptop', scopes: ['profile:read'] },
    };
    const { cli, logs } = harness({
      files: credentialsFile(),
      responses: [jsonResponse(account)],
    });
    await cli.status();
    assert.deepEqual(logs, [
      'Account: a@example.test',
      'Organization: org-1',
      'Role: customer',
      'Agent: laptop',
      'Scopes: profile:read',
    ]);
  });

  it('falls back to none and the stored scopes', async () => {
    const { cli, logs } = harness({
      files: credentialsFile(),
      responses: [jsonResponse({ email: 'a', role: 'customer' })],
    });
    await cli.status();
    assert.equal(logs[1], 'Organization: none');
    assert.equal(logs[3], 'Agent: unknown');
    assert.equal(logs[4], 'Scopes: profile:read');
  });

  it('revokes the token and removes the file', async () => {
    const { cli, logs, calls, store } = harness({
      files: credentialsFile(),
      responses: [jsonResponse({})],
    });
    await cli.logout();
    assert.equal(calls[0].url, 'https://api.test/oauth/revoke');
    assert.deepEqual(JSON.parse(calls[0].init.body), { token: 'refresh-1' });
    assert.equal(store.files.has(CONFIG), false);
    assert.deepEqual(logs, ['Signed out.']);
  });

  it('removes the file even when revoke fails', async () => {
    const { cli, logs, store } = harness({
      files: credentialsFile(),
      responses: [
        async () => {
          throw new Error('offline');
        },
      ],
    });
    await cli.logout();
    assert.equal(store.files.has(CONFIG), false);
    assert.deepEqual(logs, ['Signed out.']);
  });

  it('signs out without credentials', async () => {
    const { cli, logs, calls, store } = harness();
    await cli.logout();
    assert.equal(calls.length, 0);
    assert.equal(store.calls.removed.length, 1);
    assert.deepEqual(logs, ['Signed out.']);
  });
});

describe('agent CLI browser', () => {
  it('uses the platform command and detaches it', () => {
    const linux = harness();
    assert.equal(linux.cli.openBrowser('https://example.test'), true);
    assert.equal(linux.spawnCalls[0].command, 'xdg-open');
    assert.deepEqual(linux.spawnCalls[0].args, ['https://example.test']);
    assert.equal(linux.spawnCalls[0].unref, true);

    const mac = harness({ platform: 'darwin' });
    assert.equal(mac.cli.openBrowser('https://example.test'), true);
    assert.equal(mac.spawnCalls[0].command, 'open');

    const windows = harness({ platform: 'win32' });
    assert.equal(windows.cli.openBrowser('https://example.test'), true);
    assert.equal(windows.spawnCalls[0].command, 'cmd');
    assert.deepEqual(windows.spawnCalls[0].args, [
      '/c',
      'start',
      '',
      'https://example.test',
    ]);
  });

  it('returns false when the browser cannot start', () => {
    const { cli } = harness({
      spawn: () => {
        throw new Error('no display');
      },
    });
    assert.equal(cli.openBrowser('https://example.test'), false);
  });
});

describe('agent CLI login', () => {
  const device = {
    device_code: 'device-1',
    user_code: 'ABCD',
    verification_uri_complete: 'https://example.test/device',
    interval: 2,
  };
  const token = {
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    expires_in: 60,
    refresh_expires_in: 120,
    scope: 'profile:read findings:read',
  };
  const account = { email: 'a@example.test', organizationId: 'org-1' };

  it('completes the device flow, saves the account and avoids the browser', async () => {
    const { cli, calls, logs, store, spawnCalls } = harness({
      responses: [
        jsonResponse(device),
        jsonResponse({ error: 'authorization_pending' }, 400),
        jsonResponse(token),
        jsonResponse(account),
      ],
      hostname: 'laptop',
    });
    await cli.login({ 'no-browser': true });
    assert.equal(spawnCalls.length, 0);
    assert.equal(JSON.parse(calls[0].init.body).device_name, 'laptop');
    assert.equal(JSON.parse(calls[0].init.body).client_id, CLIENT_ID);
    assert.equal(JSON.parse(calls[0].init.body).scope, SCOPES);
    assert.equal(
      JSON.parse(calls[2].init.body).grant_type,
      'urn:ietf:params:oauth:grant-type:device_code',
    );
    assert.equal(JSON.parse(calls[2].init.body).device_code, 'device-1');
    assert.match(logs[0], /https:\/\/example\.test\/device/);
    assert.match(logs[1], /ABCD/);
    assert.equal(logs[2], 'Connected as a@example.test (org-1).');
    assert.equal(logs[3], 'Scopes: profile:read, findings:read');
    const saved = JSON.parse(store.files.get(CONFIG));
    assert.equal(saved.accessToken, 'access-1');
    assert.equal(saved.refreshToken, 'refresh-1');
    assert.equal(saved.accessExpiresAt, NOW + 60_000);
    assert.equal(saved.refreshExpiresAt, NOW + 120_000);
    assert.deepEqual(saved.scopes, ['profile:read', 'findings:read']);
    assert.deepEqual(saved.account, account);
  });

  it('honours the chosen device name and opens the browser', async () => {
    const { cli, calls, spawnCalls } = harness({
      responses: [jsonResponse(device), jsonResponse(token), jsonResponse(account)],
    });
    await cli.login({ name: 'chosen' });
    assert.equal(JSON.parse(calls[0].init.body).device_name, 'chosen');
    assert.equal(spawnCalls.length, 1);
  });

  it('slows down when the server asks', async () => {
    const { cli, sleeps } = harness({
      responses: [
        jsonResponse(device),
        jsonResponse({ error: 'slow_down', interval: 5 }, 400),
        jsonResponse(token),
        jsonResponse(account),
      ],
    });
    await cli.login({ 'no-browser': true });
    assert.deepEqual(sleeps, [2000, 5000]);
  });

  it('defaults to five seconds and clamps the interval to two', async () => {
    const five = harness({
      responses: [
        jsonResponse({ ...device, interval: undefined }),
        jsonResponse(token),
        jsonResponse(account),
      ],
    });
    await five.cli.login({ 'no-browser': true });
    assert.deepEqual(five.sleeps, [5000]);

    const one = harness({
      responses: [jsonResponse({ ...device, interval: 1 }), jsonResponse(token), jsonResponse(account)],
    });
    await one.cli.login({ 'no-browser': true });
    assert.deepEqual(one.sleeps, [2000]);
  });

  it('defaults the scopes and lifetimes when the token omits them', async () => {
    const { cli, store } = harness({
      responses: [
        jsonResponse(device),
        jsonResponse({ access_token: 'a', refresh_token: 'r' }),
        jsonResponse({ email: 'a' }),
      ],
    });
    await cli.login({ 'no-browser': true });
    const saved = JSON.parse(store.files.get(CONFIG));
    assert.deepEqual(saved.scopes, SCOPES.split(' '));
    assert.equal(saved.accessExpiresAt, NOW + 3_600_000);
    assert.equal(saved.refreshExpiresAt, NOW + 2_592_000_000);
    assert.equal(saved.account.email, 'a');
  });

  it('reports device authorization failures in JSON and text forms', async () => {
    const json = harness({ responses: [jsonResponse({ error: 'invalid_client' }, 400)] });
    await assert.rejects(
      json.cli.login({ 'no-browser': true }),
      /device authorization failed: invalid_client/,
    );
    const text = harness({ responses: [jsonResponse('down', 500)] });
    await assert.rejects(
      text.cli.login({ 'no-browser': true }),
      /device authorization failed: down/,
    );
  });

  it('reports a denied, expired and unknown token response', async () => {
    const denied = harness({
      responses: [jsonResponse(device), jsonResponse({ error: 'access_denied' }, 400)],
    });
    await assert.rejects(denied.cli.login({ 'no-browser': true }), /denied in the browser/);
    const expired = harness({
      responses: [jsonResponse(device), jsonResponse({ error: 'expired_token' }, 400)],
    });
    await assert.rejects(expired.cli.login({ 'no-browser': true }), /code expired/);
    const unknown = harness({
      responses: [jsonResponse(device), jsonResponse({ error: 'boom' }, 400)],
    });
    await assert.rejects(unknown.cli.login({ 'no-browser': true }), /login failed: boom/);
  });
});

describe('agent CLI entry point', () => {
  it('prints help for no command and an unknown command', async () => {
    const none = harness();
    assert.equal(await none.cli.main([]), 0);
    assert.match(none.logs[0], /Merovea Cyber agent CLI/);

    const unknown = harness();
    assert.equal(await unknown.cli.main(['nope']), 0);
    assert.match(unknown.logs[0], /Merovea Cyber agent CLI/);
  });

  it('prints the configured base and credentials path in help', () => {
    const { cli, logs } = harness({ env: { MEROVEA_API_URL: 'https://help.test/api' } });
    cli.help();
    assert.match(logs[0], /https:\/\/help\.test\/api/);
    assert.match(logs[0], new RegExp(CONFIG.replace(/[/\\.]/g, '\\$&')));
  });

  it('reports usage errors and returns a failure code', async () => {
    const cases = [
      [['assessments'], 'usage: merovea-agent assessments'],
      [['assessments', 'get'], 'usage: merovea-agent assessments'],
      [['assessments', 'activity'], 'usage: merovea-agent assessments'],
      [['findings'], 'usage: merovea-agent findings'],
      [['report'], 'usage: merovea-agent report'],
    ];
    for (const [argv, message] of cases) {
      const { cli, errors } = harness();
      assert.equal(await cli.main(argv), 1);
      assert.match(errors[0], new RegExp(message));
    }
  });

  it('dispatches each command', async () => {
    const status = harness({
      files: credentialsFile(),
      responses: [jsonResponse({ email: 'a', role: 'customer' })],
    });
    assert.equal(await status.cli.main(['status']), 0);
    assert.match(status.logs[0], /Account: a/);

    const list = harness({ files: credentialsFile(), responses: [jsonResponse({ jobs: [] })] });
    assert.equal(await list.cli.main(['assessments', 'list']), 0);
    assert.deepEqual(list.logs, ['No results.']);

    const get = harness({
      files: credentialsFile(),
      responses: [jsonResponse({ job: { id: 'j' } })],
    });
    assert.equal(await get.cli.main(['assessments', 'get', 'j']), 0);
    assert.equal(get.logs[0], JSON.stringify({ id: 'j' }, null, 2));

    const activity = harness({
      files: credentialsFile(),
      responses: [jsonResponse({ entries: [{ type: 'tool', result: 'x' }] })],
    });
    assert.equal(await activity.cli.main(['assessments', 'activity', 'j']), 0);
    assert.deepEqual(activity.logs, ['[tool] x']);

    const findings = harness({
      files: credentialsFile(),
      responses: [jsonResponse({ findings: [] })],
    });
    assert.equal(await findings.cli.main(['findings', 'j']), 0);
    assert.deepEqual(findings.logs, ['No results.']);

    const report = harness({
      files: credentialsFile(),
      responses: [bytesResponse([1])],
    });
    assert.equal(await report.cli.main(['report', 'j']), 0);
    assert.deepEqual(report.logs, ['Wrote j.pdf (1 bytes)']);

    const logout = harness({ files: credentialsFile(), responses: [jsonResponse({})] });
    assert.equal(await logout.cli.main(['logout']), 0);
    assert.deepEqual(logout.logs, ['Signed out.']);

    const login = harness({
      responses: [
        jsonResponse({
          device_code: 'd',
          user_code: 'U',
          verification_uri_complete: 'https://x',
          interval: 2,
        }),
        jsonResponse({
          access_token: 'a',
          refresh_token: 'r',
          expires_in: 60,
          scope: 'profile:read',
        }),
        jsonResponse({ email: 'a' }),
      ],
    });
    assert.equal(await login.cli.main(['login', '--no-browser']), 0);
    assert.match(login.logs[2], /Connected as a/);
  });

  it('reports a command failure through the error channel', async () => {
    const { cli, errors } = harness();
    assert.equal(await cli.main(['status']), 1);
    assert.deepEqual(errors, ['not connected; run `merovea-agent login` first']);
  });

  it('rethrows an unexpected failure', async () => {
    const { cli } = harness({
      files: credentialsFile(),
      responses: [
        async () => {
          throw new Error('boom');
        },
      ],
    });
    await assert.rejects(cli.main(['status']), /boom/);
  });
});
