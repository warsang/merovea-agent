# @merovea/agent-cli

Read-only CLI that connects an external agent (Claude Code, Cursor, Codex, or a
plain script) to a [Merovea Cyber](https://cyber.merovea.tech) account. The
customer approves the device in a browser; the token it receives is read-only,
scoped to that customer's organization, and revocable from the account screen.

## Install

```bash
npm i -g @merovea/agent-cli
merovea-agent login
```

`login` opens `/connect-agent` and polls until the customer approves or denies
the request. Credentials land in the user's profile with owner-only
permissions; the access token lasts an hour and the refresh token rotates every
30 days.

## Commands

```bash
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

Every command is a `GET` against a route allowlist — `/auth/me`, assessments,
scope, activity, findings, SARIF and reports. Admin, partner, test-credential
and artifact routes are unreachable even when the token carries every scope.

## Related packages

- MCP server for Claude, Cursor, VS Code and Codex:
  [`@merovea/agent-mcp`](https://www.npmjs.com/package/@merovea/agent-mcp)
- Python client with the same commands:
  [`merovea-agent`](https://pypi.org/project/merovea-agent/)
- Agent setup guide:
  [cyber.merovea.tech/docs/connect-your-agent](https://cyber.merovea.tech/docs/connect-your-agent)
- CLI reference:
  [cyber.merovea.tech/docs/cli](https://cyber.merovea.tech/docs/cli)
