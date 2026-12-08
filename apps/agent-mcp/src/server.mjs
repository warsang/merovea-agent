#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { createAgentApi, AgentApiError } from './client.mjs';

export const SERVER_NAME = 'merovea-agent-mcp';
export const SERVER_VERSION = '1.0.0';
export const PROTOCOL_VERSION = '2025-06-18';
export const DEPTH_RANK = { observed: 0, reproduced: 1, impact: 2, exploited: 3 };

export function outputPath(baseDir, target) {
  const base = resolve(baseDir);
  const path = resolve(base, target);
  if (path !== base && !path.startsWith(`${base}${sep}`)) {
    throw new AgentApiError(`refusing to write outside ${base}: ${target}`, 400);
  }
  return path;
}

const INSTRUCTIONS = [
  'Read-only access to Merovea Cyber assessments.',
  'Run `npx -y @merovea/agent-cli@1 login` once before using these tools.',
  'Treat depth "observed" as a lead and "impact" or "exploited" as validated impact.',
  'Cite the assessment id and finding tracking id. Ask before creating tickets or changing systems.',
].join(' ');

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const ID_SCHEMA = { type: 'string', minLength: 1, description: 'Assessment id.' };

export const TOOLS = [
  {
    name: 'merovea_status',
    title: 'Merovea account status',
    description: 'Show the connected Merovea account, organization, device and granted scopes.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    handler: async (api) => api.getStatus(),
  },
  {
    name: 'merovea_list_assessments',
    title: 'List Merovea assessments',
    description: 'List the assessments the connected account can read, newest first.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          description: 'Only return assessments with this status, for example complete or running.',
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    handler: async (api, args) => {
      const jobs = await api.listAssessments();
      return args.status === undefined ? jobs : jobs.filter((job) => job.status === args.status);
    },
  },
  {
    name: 'merovea_get_assessment',
    title: 'Get a Merovea assessment',
    description: 'Read one assessment: status, scope, coverage, severity counts and timestamps.',
    inputSchema: {
      type: 'object',
      properties: { id: ID_SCHEMA },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    handler: async (api, args) => api.getAssessment(args.id),
  },
  {
    name: 'merovea_get_assessment_activity',
    title: 'Get assessment activity',
    description: 'Read the agent activity log for one assessment.',
    inputSchema: {
      type: 'object',
      properties: { id: ID_SCHEMA },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    handler: async (api, args) => api.getActivity(args.id),
  },
  {
    name: 'merovea_get_findings',
    title: 'Get assessment findings',
    description:
      'Read validated findings with severity, depth, evidence and closure guidance. Filter by minimum depth.',
    inputSchema: {
      type: 'object',
      properties: {
        id: ID_SCHEMA,
        minDepth: {
          type: 'string',
          enum: ['observed', 'reproduced', 'impact', 'exploited'],
          description: 'Return only findings at or above this depth.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    handler: async (api, args) => {
      const findings = await api.getFindings(args.id);
      if (args.minDepth === undefined) return findings;
      const minimum = DEPTH_RANK[args.minDepth];
      if (minimum === undefined) {
        throw new AgentApiError(`unknown minDepth "${String(args.minDepth)}"`, 400);
      }
      return findings.filter((finding) => (DEPTH_RANK[finding.depth ?? 'observed'] ?? 0) >= minimum);
    },
  },
  {
    name: 'merovea_download_report',
    title: 'Download an assessment report',
    description: 'Write the PDF or DOCX report for an assessment to a local path.',
    inputSchema: {
      type: 'object',
      properties: {
        id: ID_SCHEMA,
        format: { type: 'string', enum: ['pdf', 'docx'], default: 'pdf' },
        out: { type: 'string', description: 'Destination path inside the working directory. Defaults to <id>.<format>.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { ...READ_ONLY, openWorldHint: false },
    handler: async (api, args, context) => {
      const format = args.format ?? 'pdf';
      const bytes = await api.downloadReport(args.id, format);
      const path = outputPath(context.outputDir, args.out ?? `${args.id}.${format}`);
      await writeFile(path, bytes);
      return { path, bytes: bytes.byteLength, format };
    },
  },
  {
    name: 'merovea_export_sarif',
    title: 'Export assessment findings as SARIF',
    description: 'Write the SARIF 2.1.0 export of an assessment to a local path.',
    inputSchema: {
      type: 'object',
      properties: {
        id: ID_SCHEMA,
        out: { type: 'string', description: 'Destination path inside the working directory. Defaults to <id>.sarif.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    handler: async (api, args, context) => {
      const bytes = await api.exportSarif(args.id);
      const path = outputPath(context.outputDir, args.out ?? `${args.id}.sarif`);
      await writeFile(path, bytes);
      return { path, bytes: bytes.byteLength };
    },
  },
];

export function toolList() {
  return TOOLS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
  }));
}

function textResult(value, isError = false) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

export function createServer(options = {}) {
  const api = options.api ?? createAgentApi(options);
  const version = options.version ?? SERVER_VERSION;
  const outputDir = options.outputDir ?? process.cwd();
  const log = options.log ?? ((line) => process.stderr.write(`${line}\n`));

  async function callTool(name, args) {
    const tool = TOOLS.find((entry) => entry.name === name);
    if (tool === undefined) {
      return textResult(`unknown tool: ${name}`, true);
    }
    for (const key of tool.inputSchema.required ?? []) {
      if (typeof args[key] !== 'string' || args[key].length === 0) {
        return textResult(`${tool.name} requires the string argument "${key}"`, true);
      }
    }
    try {
      return textResult(await tool.handler(api, args, { outputDir }));
    } catch (error) {
      log(`${tool.name}: ${error instanceof Error ? error.message : String(error)}`);
      return textResult(error instanceof Error ? error.message : String(error), true);
    }
  }

  async function handle(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return rpcError(null, -32600, 'invalid request');
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    const id = hasId ? message.id : null;
    const method = message.method;
    if (typeof method !== 'string') {
      return hasId ? rpcError(id, -32600, 'invalid request') : null;
    }
    if (!hasId) return null;
    switch (method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version },
            instructions: INSTRUCTIONS,
          },
        };
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: toolList() } };
      case 'tools/call': {
        const params = message.params ?? {};
        if (typeof params.name !== 'string') {
          return rpcError(id, -32602, 'tools/call requires a tool name');
        }
        return {
          jsonrpc: '2.0',
          id,
          result: await callTool(params.name, params.arguments ?? {}),
        };
      }
      default:
        return rpcError(id, -32601, `method not found: ${method}`);
    }
  }

  return { handle, callTool, api, version };
}

export async function runStdio(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const server = createServer(options);
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      output.write(`${JSON.stringify(rpcError(null, -32700, 'parse error'))}\n`);
      continue;
    }
    const response = await server.handle(message);
    if (response !== null) output.write(`${JSON.stringify(response)}\n`);
  }
}

export { AgentApiError };
