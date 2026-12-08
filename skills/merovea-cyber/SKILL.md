---
name: merovea-cyber
description: Read a customer's Merovea Cyber security assessments, findings, SARIF and reports through the read-only agent CLI, Python client or MCP server. Use when the user asks to connect an agent to Merovea, summarize an assessment, pull validated findings, export SARIF, or download a PDF or DOCX report from cyber.merovea.tech.
license: MIT-0
compatibility: Requires Node.js 22+ (npx) or Python 3.9+. Network access to https://cyber.merovea.tech.
metadata:
  author: Merovea Cyber
  version: "1.0.0"
  homepage: https://cyber.merovea.tech
  openclaw:
    requires:
      bins: [npx]
    homepage: https://cyber.merovea.tech
    emoji: "🛡️"
---

# Merovea Cyber

Merovea Cyber runs authorized security assessments and returns validated findings with verbatim evidence. This skill connects an agent to one customer's account with a read-only, revocable token.

Product and docs: <https://cyber.merovea.tech>

## When to use this skill

Use it when the user asks to:

- connect Claude Code, Cursor, Codex or a script to their Merovea Cyber account;
- list assessments or read one assessment's status and coverage;
- summarize findings by severity or validation depth;
- export findings as SARIF for a code-scanning or triage tool;
- download the PDF or DOCX report for an assessment;
- draft remediation tickets from validated findings.

Do not use it for scanning a target, starting an assessment, changing scope, or any write action. This client cannot do those.

## Setup

Ask before running commands. Then:

```sh
npx -y @merovea/agent-cli@1 login
npx -y @merovea/agent-cli@1 status
```

The login prints a URL and a short code. The customer signs in at <https://cyber.merovea.tech/connect-agent> and approves read-only access. Only a customer or tenant administrator can approve. The token refreshes automatically.

The Python client exposes the same commands:

```sh
pip install merovea-agent
merovea-agent login
merovea-agent status
```

## Read assessments

```sh
npx -y @merovea/agent-cli@1 assessments list --status complete --json
npx -y @merovea/agent-cli@1 assessments get <id> --json
npx -y @merovea/agent-cli@1 assessments activity <id> --json
```

## Read findings and reports

```sh
npx -y @merovea/agent-cli@1 findings <id> --json
npx -y @merovea/agent-cli@1 findings <id> --min-depth impact --json
npx -y @merovea/agent-cli@1 findings <id> --sarif --out ./findings.sarif
npx -y @merovea/agent-cli@1 report <id> --format pdf --out ./report.pdf
```

## Interpret depth

Every finding has a depth:

- `observed`: a lead, not confirmed impact.
- `reproduced`: the behavior was reproduced.
- `impact`: validated impact.
- `exploited`: impact demonstrated end to end.

Treat `observed` as unconfirmed. Prioritize `impact` and `exploited`. Cite the assessment id and the finding tracking id. Include the verification verdict and `closure.nextSteps` when drafting a ticket.

## MCP server

When the client supports MCP, use `@merovea/agent-mcp` instead of shell commands. It exposes `merovea_status`, `merovea_list_assessments`, `merovea_get_assessment`, `merovea_get_assessment_activity`, `merovea_get_findings`, `merovea_download_report` and `merovea_export_sarif`.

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

The MCP server uses the credentials file written by the CLI, so run the login once first.

## Rules

- The token is read-only and scoped to `profile:read`, `assessments:read`, `findings:read` and `reports:read`.
- Never print tokens, cookies, customer data or report contents to third-party services.
- Ask before creating tickets, pushing code or changing any system.
- If a command fails, show the error. Do not invent assessments or findings.
- The customer is responsible for authorization to test the target.

## Links

- Product: <https://cyber.merovea.tech>
- Agent setup: <https://cyber.merovea.tech/docs/connect-your-agent>
- CLI reference: <https://cyber.merovea.tech/docs/cli>
- npm CLI: <https://www.npmjs.com/package/@merovea/agent-cli>
- npm MCP server: <https://www.npmjs.com/package/@merovea/agent-mcp>
- PyPI: <https://pypi.org/project/merovea-agent/>
- Source: <https://github.com/warsang/merovea-agent>
