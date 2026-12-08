import io
import json
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from merovea_agent.cli import run
from merovea_agent.client import AgentClient, AgentError, Response, UrllibTransport, credentials_path


class FakeTransport:
    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []

    def send(self, method, url, headers, body=None):
        self.requests.append(
            {
                "method": method,
                "url": url,
                "headers": headers,
                "body": json.loads(body) if body is not None else None,
            }
        )
        status, payload = self.responses.pop(0)
        encoded = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        return Response(status, encoded)


def credentials_file(directory, **overrides):
    path = Path(directory) / "agent.json"
    path.write_text(
        json.dumps(
            {
                "baseUrl": "https://example.test/api",
                "accessToken": "access",
                "refreshToken": "refresh",
                "accessExpiresAt": 9_999_999_999_000,
                "refreshExpiresAt": 9_999_999_999_000,
                "scopes": ["findings:read"],
                **overrides,
            }
        ),
        encoding="utf-8",
    )
    return path


class CredentialsPathTests(unittest.TestCase):
    def test_windows_uses_appdata(self):
        path = credentials_path({"APPDATA": "C:/Users/x/AppData/Roaming"}, "Windows", "C:/Users/x")
        self.assertEqual(Path("C:/Users/x/AppData/Roaming/merovea/agent.json"), path)

    def test_macos_uses_application_support(self):
        path = credentials_path({}, "Darwin", "/Users/x")
        self.assertEqual(Path("/Users/x/Library/Application Support/merovea/agent.json"), path)

    def test_linux_uses_xdg(self):
        path = credentials_path({"XDG_CONFIG_HOME": "/home/x/.cfg"}, "Linux", "/home/x")
        self.assertEqual(Path("/home/x/.cfg/merovea/agent.json"), path)

    def test_override_wins(self):
        path = credentials_path({"MEROVEA_AGENT_CONFIG": "/tmp/a.json"}, "Linux", "/home/x")
        self.assertEqual(Path("/tmp/a.json"), path)


class TransportTests(unittest.TestCase):
    def test_network_failure_becomes_agent_error(self):
        with mock.patch(
            "urllib.request.urlopen",
            side_effect=urllib.error.URLError("name resolution failed"),
        ):
            with self.assertRaises(AgentError) as raised:
                UrllibTransport().send("GET", "https://example.test/api/jobs", {})
        self.assertIn("network error: name resolution failed", str(raised.exception))


class CliTests(unittest.TestCase):
    def client(self, directory, transport, output):
        return AgentClient(
            path=credentials_file(directory),
            transport=transport,
            clock=lambda: 1_000.0,
            sleep=lambda seconds: None,
            browser_open=lambda url: True,
            output=output.append,
        )

    def test_min_depth_filters_findings(self):
        with tempfile.TemporaryDirectory() as directory:
            transport = FakeTransport(
                [
                    (
                        200,
                        {
                            "findings": [
                                {"title": "lead", "depth": "observed"},
                                {"title": "real", "depth": "impact"},
                            ]
                        },
                    )
                ]
            )
            output = []
            code = run(
                ["findings", "a-1", "--min-depth", "impact", "--json"],
                self.client(directory, transport, output),
                output.append,
            )
            self.assertEqual(code, 0)
            self.assertEqual([json.loads(output[0])[0]["title"]], ["real"])
            self.assertEqual(
                transport.requests[0]["url"], "https://example.test/api/jobs/a-1/findings"
            )

    def test_refreshes_on_401_then_retries(self):
        with tempfile.TemporaryDirectory() as directory:
            transport = FakeTransport(
                [
                    (401, {"error": "expired"}),
                    (200, {"access_token": "new", "refresh_token": "new-refresh", "expires_in": 3600}),
                    (200, {"jobs": [{"id": "a-1", "status": "complete"}]}),
                ]
            )
            output = []
            code = run(
                ["assessments", "list", "--json"],
                self.client(directory, transport, output),
                output.append,
            )
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(output[0])[0]["id"], "a-1")
            self.assertEqual(transport.requests[1]["url"], "https://example.test/api/oauth/token")
            self.assertEqual(
                transport.requests[2]["headers"]["authorization"], "Bearer new"
            )

    def test_report_writes_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            transport = FakeTransport([(200, b"%PDF-1.7")])
            output = []
            target = Path(directory) / "report.pdf"
            code = run(
                ["report", "a-1", "--format", "pdf", "--out", str(target)],
                self.client(directory, transport, output),
                output.append,
            )
            self.assertEqual(code, 0)
            self.assertEqual(target.read_bytes(), b"%PDF-1.7")

    def test_status_prints_account(self):
        with tempfile.TemporaryDirectory() as directory:
            transport = FakeTransport(
                [(200, {"email": "a@example.test", "organizationId": "org-1", "role": "customer"})]
            )
            output = []
            code = run(["status"], self.client(directory, transport, output), output.append)
            self.assertEqual(code, 0)
            self.assertIn("Account: a@example.test", output[0])
            self.assertIn("Organization: org-1", output[1])


class LoginTests(unittest.TestCase):
    def test_device_flow_saves_tokens_and_account(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "agent.json"
            transport = FakeTransport(
                [
                    (
                        200,
                        {
                            "device_code": "device",
                            "user_code": "ABCD-EFGH",
                            "verification_uri_complete": "https://example.test/connect?code=ABCD-EFGH",
                            "interval": 2,
                        },
                    ),
                    (
                        200,
                        {
                            "access_token": "access",
                            "refresh_token": "refresh",
                            "expires_in": 3600,
                            "refresh_expires_in": 2592000,
                            "scope": "assessments:read findings:read",
                        },
                    ),
                    (200, {"email": "a@example.test", "organizationId": "org-1"}),
                ]
            )
            output = []
            client = AgentClient(
                path=path,
                transport=transport,
                clock=lambda: 1_000.0,
                sleep=lambda seconds: None,
                browser_open=lambda url: True,
                output=output.append,
            )
            client.login(base_url="https://example.test/api", device_name="test")
            saved = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(saved["accessToken"], "access")
            self.assertEqual(saved["account"]["email"], "a@example.test")
            self.assertEqual(saved["scopes"], ["assessments:read", "findings:read"])
            self.assertIn("ABCD-EFGH", output[1])


if __name__ == "__main__":
    unittest.main()
