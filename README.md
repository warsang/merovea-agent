# Merovea Cyber agent clients

Read-only clients and an Agent Skill for [Merovea Cyber](https://cyber.merovea.tech) security assessments. They let Claude, Cursor, VS Code, Codex and scripts read a customer's assessments, activity, findings, SARIF and PDF or DOCX reports. Nothing here can start, edit or delete an assessment.

- Product, docs and pricing: <https://cyber.merovea.tech>
- Agent setup: <https://cyber.merovea.tech/docs/connect-your-agent>
- CLI reference: <https://cyber.merovea.tech/docs/cli>
- npm CLI: <https://www.npmjs.com/package/@merovea/agent-cli>
- npm MCP server: <https://www.npmjs.com/package/@merovea/agent-mcp>
- PyPI client: <https://pypi.org/project/merovea-agent/>
- MCP registry: `io.github.warsang/merovea-agent`

## Install

Node.js CLI:

```sh
npx -y @merovea/agent-cli@1 login
npx -y @merovea/agent-cli@1 status
```

MCP server for Claude Desktop, Cursor, VS Code or Codex:

```json
{
  "mcpServers": {
    "merovea": {
      "command": "npx",
      "args": ["-y", "@merovea/agent-mcp"]
    }
  }
}
```

Python:

```sh
pip install merovea-agent
merovea-agent login
```

The login opens <https://cyber.merovea.tech/connect-agent>. A customer or tenant administrator approves read-only access. The token is scoped to `profile:read`, `assessments:read`, `findings:read` and `reports:read`, and the API allows only `GET` and `HEAD`.

## Layout

| Path | Package | Purpose |
| --- | --- | --- |
| `apps/agent-cli` | `@merovea/agent-cli` | Node.js device-flow CLI. |
| `apps/agent-mcp` | `@merovea/agent-mcp` | Dependency-free MCP server over stdio. |
| `python/merovea-agent` | `merovea-agent` | Standard-library Python client. |
| `skills/merovea-cyber` | Agent Skill | Instructions for agents that use the clients. |

## Tools exposed by the MCP server

`merovea_status`, `merovea_list_assessments`, `merovea_get_assessment`, `merovea_get_assessment_activity`, `merovea_get_findings`, `merovea_download_report` and `merovea_export_sarif`. Every tool is annotated read-only.

## Tests

```sh
node --test apps/agent-cli/test/*.mjs apps/agent-mcp/test/*.mjs
python -m unittest discover -s python/merovea-agent/tests
```

## License

Proprietary. The source is published so customers and directory reviewers can verify what the packages do. See <https://cyber.merovea.tech> for terms.
