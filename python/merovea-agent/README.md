# merovea-agent

Read-only Python client that connects an agent or a script to a [Merovea Cyber](https://cyber.merovea.tech) account.

A signed-in customer approves a device in the browser. The package stores a scoped access token and a rotating refresh token in the user profile, then exposes the same read-only API as the console: assessments, activity, findings, SARIF and reports. Nothing in Merovea can be started, stopped, edited or deleted with this token.

- Product and docs: <https://cyber.merovea.tech>
- Agent setup guide: <https://cyber.merovea.tech/docs/connect-your-agent>
- CLI reference: <https://cyber.merovea.tech/docs/cli>
- Node client: [`@merovea/agent-cli`](https://www.npmjs.com/package/@merovea/agent-cli)
- MCP server: [`@merovea/agent-mcp`](https://www.npmjs.com/package/@merovea/agent-mcp)
- Source: <https://github.com/warsang/merovea-agent/tree/main/python/merovea-agent>

## Install

```sh
pip install merovea-agent
merovea-agent login
merovea-agent status
```

Python 3.9 or newer. There are no runtime dependencies.

## Commands

```text
merovea-agent login [--no-browser] [--name <device>]
merovea-agent status
merovea-agent logout
merovea-agent assessments list [--status <status>] [--json]
merovea-agent assessments get <id> [--json]
merovea-agent assessments activity <id> [--json]
merovea-agent findings <id> [--json] [--min-depth observed|reproduced|impact|exploited]
merovea-agent findings <id> --sarif [--out <path>]
merovea-agent report <id> --format pdf|docx [--out <path>]
```

`login` opens the consent page at <https://cyber.merovea.tech/connect-agent> and prints a short code. Only a customer or tenant administrator can approve an agent.

## Example

```sh
merovea-agent assessments list --status complete --json
merovea-agent findings <id> --min-depth impact --json
merovea-agent report <id> --format pdf --out ./report.pdf
merovea-agent findings <id> --sarif --out ./findings.sarif
```

Findings carry a depth of `observed`, `reproduced`, `impact` or `exploited`. Treat `observed` as a lead and `impact` or `exploited` as validated impact.

## Library use

```python
from merovea_agent import AgentClient

client = AgentClient()
for finding in client.findings("assessment-id"):
    print(finding["severity"], finding.get("depth"), finding["title"])
```

The client reads the same credentials file as the CLI. `MEROVEA_AGENT_CONFIG` overrides the path and `MEROVEA_API_URL` overrides the API base.

## Security model

The token is read-only and scoped to `profile:read`, `assessments:read`, `findings:read` and `reports:read`. The API allowlists `GET` and `HEAD` routes, so administration, partner, credential, document and artifact routes are unreachable by construction. Changing the account password revokes every agent token. Devices are revocable from the account screen.

## License

Proprietary. See the repository for terms.
