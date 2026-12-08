import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir, platform as osPlatform } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_BASE = 'https://cyber.merovea.tech/api';
export const CLIENT_ID = 'merovea-agent-cli';

const ACCESS_REFRESH_SKEW_MS = 60 * 1000;

export class AgentApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'AgentApiError';
    this.status = status;
  }
}

export function credentialsPath(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? osPlatform();
  const home = options.home ?? homedir();
  if (env.MEROVEA_AGENT_CONFIG) return env.MEROVEA_AGENT_CONFIG;
  if (platform === 'win32') {
    return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'merovea', 'agent.json');
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'merovea', 'agent.json');
  }
  return join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'merovea', 'agent.json');
}

async function jsonOrText(response) {
  const text = await response.text();
  try {
    return { body: JSON.parse(text), text };
  } catch {
    return { body: null, text };
  }
}

export function createAgentApi(options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  const fileOps = options.fileOps ?? { chmod, mkdir, readFile, writeFile };
  const now = options.now ?? (() => Date.now());
  const file =
    options.credentialsPath ??
    credentialsPath({ env, platform: options.platform, home: options.home });

  async function readCredentials() {
    try {
      return JSON.parse(await fileOps.readFile(file, 'utf8'));
    } catch {
      return null;
    }
  }

  async function saveCredentials(value) {
    await fileOps.mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await fileOps.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    try {
      await fileOps.chmod(file, 0o600);
    } catch {
      return;
    }
  }

  function failure(body, text, status) {
    const detail = body?.error ?? body?.message ?? text.slice(0, 300) ?? `HTTP ${status}`;
    return new AgentApiError(String(detail), status);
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
    if (!response.ok || typeof body?.access_token !== 'string') {
      throw new AgentApiError(
        `session expired: ${body?.error ?? (text.slice(0, 200) || 'run merovea-agent login again')}`,
        response.status,
      );
    }
    const next = {
      ...creds,
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? creds.refreshToken,
      accessExpiresAt: now() + Number(body.expires_in ?? 3600) * 1000,
      refreshExpiresAt: now() + Number(body.refresh_expires_in ?? 2592000) * 1000,
      scopes: typeof body.scope === 'string' ? body.scope.split(' ') : creds.scopes,
    };
    await saveCredentials(next);
    return next;
  }

  async function send(creds, path, requestOptions = {}) {
    return fetchImpl(`${creds.baseUrl}${path}`, {
      method: requestOptions.method ?? 'GET',
      headers: {
        accept: requestOptions.accept ?? 'application/json',
        ...(requestOptions.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(creds.accessToken === undefined ? {} : { authorization: `Bearer ${creds.accessToken}` }),
      },
      body: requestOptions.body === undefined ? undefined : JSON.stringify(requestOptions.body),
    });
  }

  async function requireCredentials() {
    const creds = await readCredentials();
    if (creds === null || typeof creds.baseUrl !== 'string') {
      throw new AgentApiError(
        'not connected: run `npx -y @merovea/agent-cli@1 login` first',
      );
    }
    return creds;
  }

  async function authenticated(path, requestOptions = {}) {
    let creds = await requireCredentials();
    if (
      creds.accessExpiresAt !== undefined &&
      creds.accessExpiresAt - now() < ACCESS_REFRESH_SKEW_MS
    ) {
      creds = await refresh(creds);
    }
    let response = await send(creds, path, requestOptions);
    if (response.status === 401) {
      creds = await refresh(creds);
      response = await send(creds, path, requestOptions);
    }
    if (!response.ok) {
      const { body, text } = await jsonOrText(response);
      throw failure(body, text, response.status);
    }
    return response;
  }

  async function getJson(path) {
    const response = await authenticated(path);
    const { body, text } = await jsonOrText(response);
    if (body === null) throw new AgentApiError(`unexpected response: ${text.slice(0, 300)}`);
    return body;
  }

  async function getBytes(path, accept) {
    const response = await authenticated(path, { accept });
    return new Uint8Array(await response.arrayBuffer());
  }

  return {
    file,
    readCredentials,
    saveCredentials,
    refresh,
    authenticated,
    getStatus: () => getJson('/auth/me'),
    listAssessments: async () => (await getJson('/jobs')).jobs ?? [],
    getAssessment: async (id) => {
      const body = await getJson(`/jobs/${encodeURIComponent(id)}`);
      return body.job ?? body;
    },
    getActivity: async (id) => getJson(`/jobs/${encodeURIComponent(id)}/agent-log`),
    getFindings: async (id) => (await getJson(`/jobs/${encodeURIComponent(id)}/findings`)).findings ?? [],
    downloadReport: (id, format) =>
      getBytes(`/jobs/${encodeURIComponent(id)}/report/${format}`, 'application/octet-stream'),
    exportSarif: (id) => getBytes(`/jobs/${encodeURIComponent(id)}/findings.sarif`, 'application/sarif+json'),
  };
}
