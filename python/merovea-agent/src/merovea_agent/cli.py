from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Sequence

from .client import DEPTH_RANK, AgentClient, AgentError


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="merovea-agent",
        description="Read-only client for Merovea Cyber assessments.",
        epilog="Docs: https://cyber.merovea.tech",
    )
    subparsers = parser.add_subparsers(dest="command")

    login = subparsers.add_parser("login", help="Approve this device in the browser.")
    login.add_argument("--no-browser", action="store_true", help="Print the URL only.")
    login.add_argument("--name", help="Device name shown on the consent page.")
    login.add_argument("--base-url", help="API base URL.")

    subparsers.add_parser("status", help="Show the connected account.")
    subparsers.add_parser("logout", help="Revoke the token and delete it locally.")

    assessments = subparsers.add_parser("assessments", help="List or read assessments.")
    assessment_commands = assessments.add_subparsers(dest="action")
    listing = assessment_commands.add_parser("list", help="List assessments.")
    listing.add_argument("--status", help="Only show this status.")
    listing.add_argument("--json", action="store_true", help="Print JSON.")
    get = assessment_commands.add_parser("get", help="Read one assessment.")
    get.add_argument("id")
    get.add_argument("--json", action="store_true", help="Print JSON.")
    activity = assessment_commands.add_parser("activity", help="Read the activity log.")
    activity.add_argument("id")
    activity.add_argument("--json", action="store_true", help="Print JSON.")

    findings = subparsers.add_parser("findings", help="Read findings or export SARIF.")
    findings.add_argument("id")
    findings.add_argument("--json", action="store_true", help="Print JSON.")
    findings.add_argument("--min-depth", choices=list(DEPTH_RANK), help="Minimum depth.")
    findings.add_argument("--sarif", action="store_true", help="Write the SARIF export.")
    findings.add_argument("--out", help="Destination path.")

    report = subparsers.add_parser("report", help="Download a PDF or DOCX report.")
    report.add_argument("id")
    report.add_argument("--format", choices=["pdf", "docx"], default="pdf")
    report.add_argument("--out", help="Destination path.")

    return parser


def print_table(rows: list[dict[str, Any]], columns: list[tuple[str, str]], output=print) -> None:
    if not rows:
        output("No results.")
        return
    widths = [
        min(48, max(len(header), *(len(str(row.get(key, ""))) for row in rows)))
        for key, header in columns
    ]
    line = lambda values: "  ".join(
        str(value if value is not None else "")[:width].ljust(width)
        for value, width in zip(values, widths)
    )
    output(line([header for _, header in columns]))
    output(line(["-" * width for width in widths]))
    for row in rows:
        output(line([row.get(key, "") for key, _ in columns]))


def run(argv: Sequence[str], client: AgentClient, output=print) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command is None:
        parser.print_help()
        return 0
    if args.command == "login":
        client.login(base_url=args.base_url, device_name=args.name, no_browser=args.no_browser)
        return 0
    if args.command == "logout":
        client.logout()
        return 0
    if args.command == "status":
        account = client.status()
        output(f"Account: {account.get('email')}")
        output(f"Organization: {account.get('organizationId') or 'none'}")
        output(f"Role: {account.get('role')}")
        agent = account.get("agent") or {}
        output(f"Agent: {agent.get('deviceName') or 'unknown'}")
        output(f"Scopes: {', '.join(agent.get('scopes') or [])}")
        return 0
    if args.command == "assessments":
        if args.action == "list":
            jobs = client.list_assessments()
            if args.status:
                jobs = [job for job in jobs if job.get("status") == args.status]
            if args.json:
                output(json.dumps(jobs, indent=2))
            else:
                print_table(
                    jobs,
                    [("id", "ID"), ("status", "Status"), ("title", "Assessment"), ("createdAt", "Requested")],
                    output,
                )
            return 0
        if args.action == "get":
            body = client.get_assessment(args.id)
            output(json.dumps(body, indent=2))
            return 0
        if args.action == "activity":
            body = client.activity(args.id)
            if args.json:
                output(json.dumps(body, indent=2))
                return 0
            for entry in body.get("entries", []) if isinstance(body, dict) else []:
                value = str(entry.get("result") or entry.get("message") or "").strip()
                output(f"[{entry.get('type')}] {value[:300]}")
            return 0
        parser.error("usage: merovea-agent assessments list|get <id>|activity <id>")
    if args.command == "findings":
        if args.sarif:
            path = Path(args.out or f"{args.id}.sarif")
            data = client.sarif(args.id)
            path.write_bytes(data)
            output(f"Wrote {path}")
            return 0
        rows = client.findings(args.id)
        if args.min_depth:
            minimum = DEPTH_RANK[args.min_depth]
            rows = [
                row for row in rows if DEPTH_RANK.get(row.get("depth", "observed"), 0) >= minimum
            ]
        if args.json:
            output(json.dumps(rows, indent=2))
        else:
            print_table(
                rows,
                [
                    ("severity", "Severity"),
                    ("depth", "Depth"),
                    ("title", "Finding"),
                    ("assetLocation", "Asset"),
                ],
                output,
            )
        return 0
    if args.command == "report":
        path = Path(args.out or f"{args.id}.{args.format}")
        data = client.report(args.id, args.format)
        path.write_bytes(data)
        output(f"Wrote {path} ({len(data)} bytes)")
        return 0
    parser.print_help()
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    client = AgentClient()
    try:
        return run(sys.argv[1:] if argv is None else argv, client)
    except AgentError as error:
        print(error, file=sys.stderr)
        return 1
