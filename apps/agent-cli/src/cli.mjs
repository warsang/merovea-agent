import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, hostname as osHostname, platform as osPlatform } from 'node:os';
import { dirname, join } from 'node:path';

export const CLIENT_ID = 'merovea-agent-cli';
export const DEFAULT_BASE = 'https://cyber.merovea.tech/api';
export const SCOPES = 'profile:read assessments:read findings:read reports:read';
export const DEPTH_RANK = { observed: 0, reproduced: 1, impact: 2, exploited: 3 };

const ACCESS_REFRESH_SKEW_MS = 60 * 1000;

export class CliError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}

export function parse(argv) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value.startsWith('--')) {
      const key = value.slice(2);
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        index += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(value);
    }
  }
  return { positional, flags };
}

async function jsonOrText(response) {
  const text = await response.text();
  try {
    return { body: JSON.parse(text), text };
  } catch {
    return { body: null, text };
  }
}

async function ignoreFailure(action) {
  try {
    await action();
    return true;
  } catch {
    return false;
  }
}

export function createAgentCli(options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const spawnImpl = options.spawnImpl ?? spawn;
  const platform = options.platform ?? osPlatform();
  const home = options.home ?? homedir();
  const host = options.hostname ?? osHostname();
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? ((line) => console.log(line));
  const logError = options.logError ?? ((line) => console.error(line));
  const fileOps = options.fileOps ?? { chmod, mkdir, readFile, rm, writeFile };
  const defaultBase = env.MEROVEA_API_URL ?? DEFAULT_BASE;

  function credentialsPath() {
    if (env.MEROVEA_AGENT_CONFIG) return env.MEROVEA_AGENT_CONFIG;
    if (platform === 'win32') {
      return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'merovea', 'agent.json');
    }
    if (platform === 'darwin') {
      return join(home, 'Library', 'Application Support', 'merovea', 'agent.json');
    }
    return join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'merovea', 'agent.json');
  }

  async function readCredentials() {
    try {
      return JSON.parse(await fileOps.readFile(credentialsPath(), 'utf8'));
    } catch {
      return null;
    }
  }

  async function saveCredentials(value) {
    const file = credentialsPath();
    await fileOps.mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await fileOps.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await ignoreFailure(() => fileOps.chmod(file, 0o600));
  }

  function baseUrl(flag) {
    return (flag ?? env.MEROVEA_API_URL ?? DEFAULT_BASE).replace(/\/+$/, '');
  }

  function fail(message, code = 1) {
    throw new CliError(message, code);
  }

  async function request(creds, path, requestOptions = {}) {
    const url = `${creds.baseUrl}${path}`;
    const response = await fetchImpl(url, {
      method: requestOptions.method ?? 'GET',
      headers: {
        accept: 'application/json',
        ...(requestOptions.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(creds.accessToken === undefined
          ? {}
          : { authorization: `Bearer ${creds.accessToken}` }),
      },
      body: requestOptions.body === undefined ? undefined : JSON.stringify(requestOptions.body),
    });
    return response;
  }

  async function refresh(creds) {
    const response = await fetchImpl(`${creds.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: creds.refreshToken,
        client_id: CLIENT_ID,
      }),
    });
    const { body, text } = await jsonOrText(response);
    if (!response.ok || body === null || typeof body.access_token !== 'string') {
      throw new CliError(
        `session expired: ${body?.error ?? (text.slice(0, 200) || 'run merovea-agent login again')}`,
      );
    }
    const next = {
      ...creds,
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      accessExpiresAt: now() + Number(body.expires_in ?? 3600) * 1000,
      refreshExpiresAt: now() + Number(body.refresh_expires_in ?? 2592000) * 1000,
      scopes: typeof body.scope === 'string' ? body.scope.split(' ') : creds.scopes,
    };
    await saveCredentials(next);
    return next;
  }

  async function authenticated(creds, path, requestOptions = {}) {
    let current = creds;
    if (
      current.accessExpiresAt !== undefined &&
      current.accessExpiresAt - now() < ACCESS_REFRESH_SKEW_MS
    ) {
      current = await refresh(current);
    }
    let response = await request(current, path, requestOptions);
    if (response.status === 401) {
      current = await refresh(current);
      response = await request(current, path, requestOptions);
    }
    return response;
  }

  async function me(creds) {
    const response = await authenticated(creds, '/auth/me');
    const { body, text } = await jsonOrText(response);
    if (!response.ok || body === null) {
      throw new CliError(`could not read the account: ${body?.error ?? text.slice(0, 200)}`);
    }
    return body;
  }

  function openBrowser(url) {
    const command = platform === 'win32' ? 'cmd' : platform === 'darwin' ? 'open' : 'xdg-open';
    const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
    try {
      const child = spawnImpl(command, args, { detached: true, stdio: 'ignore' });
      child.unref();
      return true;
    } catch {
      return false;
    }
  }

  async function login(flags) {
    const base = baseUrl(flags['base-url']);
    const deviceName = typeof flags.name === 'string' ? flags.name : host();
    const response = await fetchImpl(`${base}/oauth/device_authorization`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_id: CLIENT_ID, device_name: deviceName, scope: SCOPES }),
    });
    const { body, text } = await jsonOrText(response);
    if (!response.ok || body === null) {
      fail(`device authorization failed: ${body?.error ?? text.slice(0, 300)}`);
    }
    let waitSeconds = Math.max(2, Number(body.interval ?? 5));
    log(`Open this URL to approve the agent:\n\n  ${body.verification_uri_complete}\n`);
    log(`If the browser does not open, use the short code: ${body.user_code}`);
    if (flags['no-browser'] !== true) openBrowser(body.verification_uri_complete);

    for (;;) {
      await sleep(waitSeconds * 1000);
      const poll = await fetchImpl(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: body.device_code,
          client_id: CLIENT_ID,
        }),
      });
      const parsed = await jsonOrText(poll);
      if (poll.ok && parsed.body !== null) {
        const creds = {
          baseUrl: base,
          accessToken: parsed.body.access_token,
          refreshToken: parsed.body.refresh_token,
          accessExpiresAt: now() + Number(parsed.body.expires_in ?? 3600) * 1000,
          refreshExpiresAt: now() + Number(parsed.body.refresh_expires_in ?? 2592000) * 1000,
          scopes:
            typeof parsed.body.scope === 'string'
              ? parsed.body.scope.split(' ')
              : SCOPES.split(' '),
        };
        const account = await me(creds);
        await saveCredentials({ ...creds, account });
        log(`Connected as ${account.email} (${account.organizationId ?? 'no organization'}).`);
        log(`Scopes: ${creds.scopes.join(', ')}`);
        return;
      }
      const error = parsed.body?.error;
      if (error === 'authorization_pending') continue;
      if (error === 'slow_down') {
        waitSeconds = Math.max(waitSeconds + 2, Number(parsed.body?.interval ?? 10));
        continue;
      }
      if (error === 'access_denied') fail('the request was denied in the browser');
      if (error === 'expired_token') fail('the code expired; run login again');
      fail(`login failed: ${error ?? parsed.text.slice(0, 300)}`);
    }
  }

  async function requireCredentials() {
    const creds = await readCredentials();
    if (creds === null) fail('not connected; run `merovea-agent login` first');
    return creds;
  }

  function printTable(rows, columns) {
    if (rows.length === 0) {
      log('No results.');
      return;
    }
    const widths = columns.map((column) =>
      Math.min(
        48,
        Math.max(
          column.header.length,
          ...rows.map((row) => String(row[column.key] ?? '').length),
        ),
      ),
    );
    const line = (values) =>
      values
        .map((value, index) => String(value ?? '').padEnd(widths[index]).slice(0, widths[index]))
        .join('  ');
    log(line(columns.map((column) => column.header)));
    log(line(widths.map((width) => '-'.repeat(width))));
    for (const row of rows) log(line(columns.map((column) => row[column.key])));
  }

  async function listAssessments(flags) {
    const creds = await requireCredentials();
    const response = await authenticated(creds, '/jobs');
    const { body, text } = await jsonOrText(response);
    if (!response.ok || body === null) {
      fail(`could not list assessments: ${body?.error ?? text.slice(0, 300)}`);
    }
    const jobs = (body.jobs ?? []).filter(
      (job) => flags.status === undefined || job.status === flags.status,
    );
    if (flags.json) {
      log(JSON.stringify(jobs, null, 2));
      return;
    }
    printTable(jobs, [
      { key: 'id', header: 'ID' },
      { key: 'status', header: 'Status' },
      { key: 'title', header: 'Assessment' },
      { key: 'createdAt', header: 'Requested' },
    ]);
  }

  async function getAssessment(id, flags) {
    const creds = await requireCredentials();
    const response = await authenticated(creds, `/jobs/${encodeURIComponent(id)}`);
    const { body, text } = await jsonOrText(response);
    if (!response.ok || body === null) {
      fail(`could not read the assessment: ${body?.error ?? text.slice(0, 300)}`);
    }
    log(flags.json ? JSON.stringify(body, null, 2) : JSON.stringify(body.job ?? body, null, 2));
  }

  async function activity(id, flags) {
    const creds = await requireCredentials();
    const response = await authenticated(creds, `/jobs/${encodeURIComponent(id)}/agent-log`);
    const { body, text } = await jsonOrText(response);
    if (!response.ok || body === null) {
      fail(`could not read the activity: ${body?.error ?? text.slice(0, 300)}`);
    }
    if (flags.json) {
      log(JSON.stringify(body, null, 2));
      return;
    }
    const entries = body.entries ?? [];
    for (const entry of entries) {
      const value = String(entry.result ?? entry.message ?? '').trim();
      log(`[${entry.type}] ${value.slice(0, 300)}`);
    }
  }

  async function findings(id, flags) {
    const creds = await requireCredentials();
    if (flags.sarif) {
      const response = await authenticated(creds, `/jobs/${encodeURIComponent(id)}/findings.sarif`);
      if (!response.ok) fail(`could not read SARIF: ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const out = typeof flags.out === 'string' ? flags.out : `${id}.sarif`;
      await fileOps.writeFile(out, bytes);
      log(`Wrote ${out}`);
      return;
    }
    const response = await authenticated(creds, `/jobs/${encodeURIComponent(id)}/findings`);
    const { body, text } = await jsonOrText(response);
    if (!response.ok || body === null) {
      fail(`could not read findings: ${body?.error ?? text.slice(0, 300)}`);
    }
    const minimum = typeof flags['min-depth'] === 'string' ? DEPTH_RANK[flags['min-depth']] : undefined;
    if (typeof flags['min-depth'] === 'string' && minimum === undefined) {
      fail('--min-depth must be observed, reproduced, impact or exploited');
    }
    const rows = (body.findings ?? []).filter(
      (finding) =>
        minimum === undefined || (DEPTH_RANK[finding.depth ?? 'observed'] ?? 0) >= minimum,
    );
    if (flags.json) {
      log(JSON.stringify(rows, null, 2));
      return;
    }
    printTable(rows, [
      { key: 'severity', header: 'Severity' },
      { key: 'depth', header: 'Depth' },
      { key: 'title', header: 'Finding' },
      { key: 'assetLocation', header: 'Asset' },
    ]);
  }

  async function report(id, flags) {
    const creds = await requireCredentials();
    const format = flags.format === 'docx' ? 'docx' : 'pdf';
    const response = await authenticated(creds, `/jobs/${encodeURIComponent(id)}/report/${format}`);
    if (!response.ok) {
      const { body, text } = await jsonOrText(response);
      fail(`could not download the report: ${body?.error ?? text.slice(0, 300)}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const out = typeof flags.out === 'string' ? flags.out : `${id}.${format}`;
    await fileOps.writeFile(out, bytes);
    log(`Wrote ${out} (${bytes.byteLength} bytes)`);
  }

  async function status() {
    const creds = await requireCredentials();
    const account = await me(creds);
    log(`Account: ${account.email}`);
    log(`Organization: ${account.organizationId ?? 'none'}`);
    log(`Role: ${account.role}`);
    log(`Agent: ${account.agent?.deviceName ?? 'unknown'}`);
    log(`Scopes: ${(account.agent?.scopes ?? creds.scopes ?? []).join(', ')}`);
  }

  async function logout() {
    const creds = await readCredentials();
    if (creds !== null) {
      await ignoreFailure(() =>
        fetchImpl(`${creds.baseUrl}/oauth/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: creds.refreshToken }),
        }),
      );
    }
    await fileOps.rm(credentialsPath(), { force: true });
    log('Signed out.');
  }

  function help() {
    log(`Merovea Cyber agent CLI

  merovea-agent login [--no-browser] [--name <device>]
  merovea-agent status
  merovea-agent logout
  merovea-agent assessments list [--status <status>] [--json]
  merovea-agent assessments get <id> [--json]
  merovea-agent assessments activity <id> [--json]
  merovea-agent findings <id> [--json] [--min-depth observed|reproduced|impact|exploited]
  merovea-agent findings <id> --sarif [--out <path>]
  merovea-agent report <id> --format pdf|docx [--out <path>]

Environment:
  MEROVEA_API_URL       API base (default ${defaultBase})
  MEROVEA_AGENT_CONFIG  credentials file (default ${credentialsPath()})
`);
  }

  async function main(argv = options.argv ?? process.argv.slice(2)) {
    const [command, ...rest] = argv;
    const { positional, flags } = parse(rest);
    try {
      switch (command) {
        case 'login':
          await login(flags);
          return 0;
        case 'status':
          await status();
          return 0;
        case 'logout':
          await logout();
          return 0;
        case 'assessments': {
          const action = positional[0];
          if (action === 'list') {
            await listAssessments(flags);
            return 0;
          }
          if (action === 'get' && positional[1]) {
            await getAssessment(positional[1], flags);
            return 0;
          }
          if (action === 'activity' && positional[1]) {
            await activity(positional[1], flags);
            return 0;
          }
          fail('usage: merovea-agent assessments list|get <id>|activity <id>');
          return 1;
        }
        case 'findings':
          if (!positional[0]) fail('usage: merovea-agent findings <assessment-id>');
          await findings(positional[0], flags);
          return 0;
        case 'report':
          if (!positional[0]) {
            fail('usage: merovea-agent report <assessment-id> --format pdf|docx --out <path>');
          }
          await report(positional[0], flags);
          return 0;
        default:
          help();
          return 0;
      }
    } catch (error) {
      if (error instanceof CliError) {
        logError(error.message);
        return error.code;
      }
      throw error;
    }
  }

  return {
    main,
    parse,
    baseUrl,
    credentialsPath,
    readCredentials,
    saveCredentials,
    request,
    refresh,
    authenticated,
    me,
    openBrowser,
    login,
    requireCredentials,
    printTable,
    listAssessments,
    getAssessment,
    activity,
    findings,
    report,
    status,
    logout,
    help,
  };
}
