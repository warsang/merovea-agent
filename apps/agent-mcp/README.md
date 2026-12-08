# Merovea Cyber MCP server

A read-only [Model Context Protocol](https://modelcontextprotocol.io) server for [Merovea Cyber](https://cyber.merovea.tech) security assessments. It lets Claude, Cursor, VS Code, Codex and any other MCP client read a customer's assessments, activity, findings, SARIF and PDF or DOCX reports without starting, editing or deleting anything.

- Product, docs and pricing: <https://cyber.merovea.tech>
- Agent setup guide: <https://cyber.merovea.tech/docs/connect-your-agent>
- CLI and Python client: [`@merovea/agent-cli`](https://www.npmjs.com/package/@merovea/agent-cli), [`merovea-agent`](https://pypi.org/project/merovea-agent/)
- Source: <https://github.com/warsang/merovea-agent/tree/main/apps/agent-mcp>

## Tools

| Tool | Purpose |
| --- | --- |
| `merovea_status` | Account, organization, device and granted scopes. |
| `merovea_list_assessments` | Assessments the account can read, optionally by status. |
| `merovea_get_assessment` | Status, scope, coverage, severity counts and timestamps. |
| `merovea_get_assessment_activity` | The agent activity log for one assessment. |
| `merovea_get_findings` | Findings with severity, depth, evidence and closure guidance. |
| `merovea_download_report` | Write the PDF or DOCX report to a local path. |
| `merovea_export_sarif` | Write the SARIF 2.1.0 export to a local path. |

Every tool is annotated read-only. The API allowlists `GET` and `HEAD`, and the token is scoped to `profile:read`, `assessments:read`, `findings:read` and `reports:read`.

## Sign in first

The server uses the same credentials file as the CLI. Run the device login once:

```sh
npx -y @merovea/agent-cli@1 login
npx -y @merovea/agent-cli@1 status
```

The browser opens <https://cyber.merovea.tech/connect-agent>, where a customer or tenant administrator approves the device. Tokens are stored with owner-only permissions and refresh automatically.

## Configure a client

### Claude Desktop

Add to `claude_desktop_config.json`:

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

### Cursor

Add to `.cursor/mcp.json` or the global MCP settings:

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

### VS Code

Add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "merovea": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@merovea/agent-mcp"]
    }
  }
}
```

### Codex

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.merovea]
command = "npx"
args = ["-y", "@merovea/agent-mcp"]
```

## Environment

| Variable | Purpose |
| --- | --- |
| `MEROVEA_AGENT_CONFIG` | Credentials file override. |
| `MEROVEA_API_URL` | API base, default `https://cyber.merovea.tech/api`. |

Default credentials file: `%APPDATA%\merovea\agent.json` on Windows, `~/Library/Application Support/merovea/agent.json` on macOS, and `${XDG_CONFIG_HOME:-~/.config}/merovea/agent.json` on Linux.

## Example prompts

- "List my completed Merovea assessments and summarize the newest one by severity."
- "Show only findings at impact or exploited depth, with the evidence for each."
- "Export assessment `<id>` as SARIF and as a PDF report."
- "Draft a remediation ticket from the `impact` findings, but show it to me before creating anything."

## Development

```sh
npm test
node bin/merovea-agent-mcp.mjs
```

There are no runtime dependencies. The server speaks JSON-RPC over stdio and keeps stdout clean for the protocol.

## License

Proprietary. See the repository for terms.
