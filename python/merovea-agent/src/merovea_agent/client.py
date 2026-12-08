from __future__ import annotations

import json
import os
import platform as platform_module
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

DEFAULT_BASE = "https://cyber.merovea.tech/api"
CLIENT_ID = "merovea-agent-cli"
SCOPES = "profile:read assessments:read findings:read reports:read"
DEPTH_RANK = {"observed": 0, "reproduced": 1, "impact": 2, "exploited": 3}

ACCESS_REFRESH_SKEW_SECONDS = 60


class AgentError(Exception):
    pass


@dataclass(frozen=True)
class Response:
    status: int
    body: bytes


class UrllibTransport:
    def send(
        self,
        method: str,
        url: str,
        headers: dict[str, str],
        body: bytes | None = None,
    ) -> Response:
        request = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                return Response(response.status, response.read())
        except urllib.error.HTTPError as error:
            return Response(error.code, error.read())
        except urllib.error.URLError as error:
            raise AgentError(f"network error: {error.reason}") from error


def credentials_path(
    env: dict[str, str] | None = None,
    platform_name: str | None = None,
    home: str | None = None,
) -> Path:
    env = os.environ if env is None else env
    platform_name = platform_module.system() if platform_name is None else platform_name
    home = str(Path.home()) if home is None else home
    override = env.get("MEROVEA_AGENT_CONFIG")
    if override:
        return Path(override)
    if platform_name.lower() == "windows":
        base = env.get("APPDATA") or str(Path(home) / "AppData" / "Roaming")
        return Path(base) / "merovea" / "agent.json"
    if platform_name.lower() == "darwin":
        return Path(home) / "Library" / "Application Support" / "merovea" / "agent.json"
    base = env.get("XDG_CONFIG_HOME") or str(Path(home) / ".config")
    return Path(base) / "merovea" / "agent.json"


def read_credentials(path: Path) -> dict[str, Any] | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def save_credentials(path: Path, credentials: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(credentials, indent=2) + "\n", encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass


def _decode(response: Response) -> tuple[Any, str]:
    text = response.body.decode("utf-8", errors="replace")
    try:
        return json.loads(text), text
    except ValueError:
        return None, text


class AgentClient:
    def __init__(
        self,
        path: Path | None = None,
        transport: UrllibTransport | None = None,
        clock: Callable[[], float] = time.time,
        sleep: Callable[[float], None] = time.sleep,
        browser_open: Callable[[str], bool] | None = None,
        output: Callable[[str], None] = print,
        error_output: Callable[[str], None] | None = None,
    ) -> None:
        self.path = credentials_path() if path is None else path
        self.transport = UrllibTransport() if transport is None else transport
        self.clock = clock
        self.sleep = sleep
        self.browser_open = webbrowser.open if browser_open is None else browser_open
        self.output = output
        self.error_output = (
            (lambda line: print(line, file=__import__("sys").stderr))
            if error_output is None
            else error_output
        )

    @property
    def base_url(self) -> str:
        credentials = self._load()
        if credentials is not None and isinstance(credentials.get("baseUrl"), str):
            return credentials["baseUrl"].rstrip("/")
        return (os.environ.get("MEROVEA_API_URL") or DEFAULT_BASE).rstrip("/")

    def _load(self) -> dict[str, Any] | None:
        return read_credentials(self.path)

    def _save(self, credentials: dict[str, Any]) -> None:
        save_credentials(self.path, credentials)

    def _send(
        self,
        url: str,
        method: str = "GET",
        headers: dict[str, str] | None = None,
        payload: dict[str, Any] | None = None,
        accept: str = "application/json",
    ) -> Response:
        body = None if payload is None else json.dumps(payload).encode("utf-8")
        merged = {"accept": accept, **(headers or {})}
        if payload is not None:
            merged.setdefault("content-type", "application/json")
        return self.transport.send(method, url, merged, body)

    def _refresh(self, credentials: dict[str, Any]) -> dict[str, Any]:
        response = self._send(
            f"{credentials['baseUrl']}/oauth/token",
            method="POST",
            payload={
                "grant_type": "refresh_token",
                "refresh_token": credentials["refreshToken"],
                "client_id": CLIENT_ID,
            },
        )
        body, text = _decode(response)
        if not 200 <= response.status < 300 or not isinstance(body, dict):
            detail = text[:200] if text else "run merovea-agent login again"
            raise AgentError(f"session expired: {detail}")
        if not isinstance(body.get("access_token"), str):
            raise AgentError(f"session expired: {body.get('error') or text[:200]}")
        next_credentials = {
            **credentials,
            "accessToken": body["access_token"],
            "refreshToken": body.get("refresh_token", credentials["refreshToken"]),
            "accessExpiresAt": (self.clock() + float(body.get("expires_in", 3600))) * 1000,
            "refreshExpiresAt": (
                self.clock() + float(body.get("refresh_expires_in", 2592000))
            )
            * 1000,
            "scopes": (
                body["scope"].split(" ")
                if isinstance(body.get("scope"), str)
                else credentials.get("scopes", SCOPES.split(" "))
            ),
        }
        self._save(next_credentials)
        return next_credentials

    def _authenticated(self, path: str, accept: str = "application/json") -> Response:
        credentials = self._load()
        if credentials is None or not isinstance(credentials.get("baseUrl"), str):
            raise AgentError("not connected; run `merovea-agent login` first")
        expires = credentials.get("accessExpiresAt")
        if isinstance(expires, (int, float)) and expires / 1000 - self.clock() < ACCESS_REFRESH_SKEW_SECONDS:
            credentials = self._refresh(credentials)
        response = self._send(
            f"{credentials['baseUrl'].rstrip('/')}{path}",
            headers={"authorization": f"Bearer {credentials['accessToken']}"},
            accept=accept,
        )
        if response.status == 401:
            credentials = self._refresh(credentials)
            response = self._send(
                f"{credentials['baseUrl'].rstrip('/')}{path}",
                headers={"authorization": f"Bearer {credentials['accessToken']}"},
                accept=accept,
            )
        return response

    def _json(self, path: str) -> Any:
        response = self._authenticated(path)
        body, text = _decode(response)
        if not 200 <= response.status < 300:
            detail = body.get("error") if isinstance(body, dict) else None
            raise AgentError(str(detail or text[:300] or f"HTTP {response.status}"))
        if body is None:
            raise AgentError(f"unexpected response: {text[:300]}")
        return body

    def login(
        self,
        base_url: str | None = None,
        device_name: str | None = None,
        no_browser: bool = False,
    ) -> dict[str, Any]:
        base = (base_url or os.environ.get("MEROVEA_API_URL") or DEFAULT_BASE).rstrip("/")
        name = device_name or platform_module.node()
        response = self._send(
            f"{base}/oauth/device_authorization",
            method="POST",
            payload={"client_id": CLIENT_ID, "device_name": name, "scope": SCOPES},
        )
        body, text = _decode(response)
        if not 200 <= response.status < 300 or not isinstance(body, dict):
            detail = body.get("error") if isinstance(body, dict) else None
            raise AgentError(f"device authorization failed: {detail or text[:300]}")
        interval = max(2, int(body.get("interval", 5)))
        complete = body["verification_uri_complete"]
        self.output(f"Open this URL to approve the agent:\n\n  {complete}\n")
        self.output(f"If the browser does not open, use the short code: {body['user_code']}")
        if not no_browser:
            try:
                self.browser_open(complete)
            except Exception:
                pass
        while True:
            self.sleep(interval)
            poll = self._send(
                f"{base}/oauth/token",
                method="POST",
                payload={
                    "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
                    "device_code": body["device_code"],
                    "client_id": CLIENT_ID,
                },
            )
            token, poll_text = _decode(poll)
            if 200 <= poll.status < 300 and isinstance(token, dict):
                credentials = {
                    "baseUrl": base,
                    "accessToken": token["access_token"],
                    "refreshToken": token["refresh_token"],
                    "accessExpiresAt": (self.clock() + float(token.get("expires_in", 3600))) * 1000,
                    "refreshExpiresAt": (
                        self.clock() + float(token.get("refresh_expires_in", 2592000))
                    )
                    * 1000,
                    "scopes": (
                        token["scope"].split(" ")
                        if isinstance(token.get("scope"), str)
                        else SCOPES.split(" ")
                    ),
                }
                account = self._json_with(credentials, "/auth/me")
                self._save({**credentials, "account": account})
                self.output(
                    f"Connected as {account.get('email')} "
                    f"({account.get('organizationId') or 'no organization'})."
                )
                self.output(f"Scopes: {', '.join(credentials['scopes'])}")
                return credentials
            error = token.get("error") if isinstance(token, dict) else None
            if error == "authorization_pending":
                continue
            if error == "slow_down":
                interval = max(interval + 2, int(token.get("interval", 10)))
                continue
            if error == "access_denied":
                raise AgentError("the request was denied in the browser")
            if error == "expired_token":
                raise AgentError("the code expired; run login again")
            raise AgentError(f"login failed: {error or poll_text[:300]}")

    def _json_with(self, credentials: dict[str, Any], path: str) -> Any:
        response = self._send(
            f"{credentials['baseUrl'].rstrip('/')}{path}",
            headers={"authorization": f"Bearer {credentials['accessToken']}"},
        )
        body, text = _decode(response)
        if not 200 <= response.status < 300 or body is None:
            raise AgentError(f"could not read the account: {text[:200]}")
        return body

    def status(self) -> dict[str, Any]:
        return self._json("/auth/me")

    def list_assessments(self) -> list[dict[str, Any]]:
        body = self._json("/jobs")
        return body.get("jobs", []) if isinstance(body, dict) else []

    def get_assessment(self, assessment_id: str) -> Any:
        body = self._json(f"/jobs/{quote(assessment_id)}")
        return body.get("job", body) if isinstance(body, dict) else body

    def activity(self, assessment_id: str) -> Any:
        return self._json(f"/jobs/{quote(assessment_id)}/agent-log")

    def findings(self, assessment_id: str) -> list[dict[str, Any]]:
        body = self._json(f"/jobs/{quote(assessment_id)}/findings")
        return body.get("findings", []) if isinstance(body, dict) else []

    def report(self, assessment_id: str, report_format: str) -> bytes:
        response = self._authenticated(
            f"/jobs/{quote(assessment_id)}/report/{report_format}",
            accept="application/octet-stream",
        )
        if not 200 <= response.status < 300:
            body, text = _decode(response)
            detail = body.get("error") if isinstance(body, dict) else None
            raise AgentError(str(detail or text[:300] or f"HTTP {response.status}"))
        return response.body

    def sarif(self, assessment_id: str) -> bytes:
        response = self._authenticated(
            f"/jobs/{quote(assessment_id)}/findings.sarif",
            accept="application/sarif+json",
        )
        if not 200 <= response.status < 300:
            raise AgentError(f"could not read SARIF: HTTP {response.status}")
        return response.body

    def logout(self) -> None:
        credentials = self._load()
        if credentials is not None:
            try:
                self._send(
                    f"{credentials['baseUrl'].rstrip('/')}/oauth/revoke",
                    method="POST",
                    payload={"token": credentials.get("refreshToken")},
                )
            except Exception:
                pass
        try:
            self.path.unlink()
        except FileNotFoundError:
            pass
        self.output("Signed out.")


def quote(value: str) -> str:
    return urllib.parse.quote(value, safe="")
