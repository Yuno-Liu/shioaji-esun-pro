"""以一次性 nginx 容器實測條件單代理與退訂備援（fork 專屬）。

「引擎連不到才改送 sidecar、引擎明確拒絕就不再送」只看設定文字無法確認，所以啟動真正的 nginx。
上游（引擎、sidecar、bridge）都是本檔案在本機起的假伺服器，不連任何正式服務；容器只綁 127.0.0.1，結束時只刪除自己建立的。

執行：SHIOAJI_NGINX_IMAGE=<本機已有的 web 映像> python -m unittest discover -s deploy -p test_nginx_container.py -v
沒有設定 SHIOAJI_NGINX_IMAGE 時略過；fork-ci 以剛建好的 web 映像執行。模板與安全標頭一律用工作目錄的版本。
"""

from __future__ import annotations

import http.client
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import unittest
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMAGE = os.environ.get("SHIOAJI_NGINX_IMAGE", "")
TOKEN = "test-cond-token"
UNSUBSCRIBE = "/api/v1/stream/unsubscribe"
BODY = json.dumps({"security_type": "STK", "exchange": "TSE", "code": "2330", "quote_type": "Tick"})
JSON_HEADERS = {"Content-Type": "application/json"}
# Linux 用主機網路（容器內 127.0.0.1 就是本機）；Docker Desktop 經 host.docker.internal 連回本機
HOST_NETWORK = sys.platform.startswith("linux")


def host_address() -> str:
    """容器連回本機的位址。host.docker.internal 同時有 IPv6 且預設網路不通，nginx 會輪到它，所以只取 IPv4。"""
    if HOST_NETWORK:
        return "127.0.0.1"
    out = subprocess.run(["docker", "run", "--rm", "--pull", "never", "--entrypoint", "getent", IMAGE,
                          "ahostsv4", "host.docker.internal"], capture_output=True, text=True, check=True).stdout
    return out.split()[0]


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class FakeUpstream:
    """記錄收到的請求；mode 決定怎麼回應：HTTP 狀態碼、"hang"（不回應）或 "drop"（直接斷線）。"""

    def __init__(self, name: str, host: str) -> None:
        self.requests: list[dict] = []
        self.mode: int | str = 200
        self.release = threading.Event()
        upstream = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def _handle(self) -> None:
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
                upstream.requests.append({
                    "method": self.command, "path": self.path, "body": body,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                })
                if upstream.mode == "hang":
                    upstream.release.wait(20)
                if isinstance(upstream.mode, str):
                    self.close_connection = True
                    return
                payload = json.dumps({"from": name}).encode()
                self.send_response(upstream.mode)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            do_GET = do_POST = do_PUT = do_DELETE = _handle

            def log_message(self, *args: object) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.url = f"http://{host}:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def reset(self) -> None:
        self.release.set()
        self.requests.clear()
        self.mode = 200
        self.release = threading.Event()

    def close(self) -> None:
        self.release.set()
        self.server.shutdown()
        self.server.server_close()


def dockerfile_nginx_env() -> dict[str, str]:
    """Dockerfile runner 階段的 ENV（映像比模板舊時，NGINX_ENVSUBST_FILTER 也要用新的）。"""
    with open(os.path.join(REPO_ROOT, "Dockerfile"), encoding="utf-8") as fh:
        runner = fh.read().replace("\r\n", "\n").split(" AS runner\n", 1)[1]
    env = dict(re.findall(r"^ENV ([A-Z_]+)=(.*)$", runner, re.M))
    return {k: v.strip('"').replace("\\$", "$") for k, v in env.items()}


@unittest.skipUnless(IMAGE, "需要 SHIOAJI_NGINX_IMAGE（本機已有的 web 映像）")
class NginxContainerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.containers: list[str] = []
        cls.addClassCleanup(cls.remove_containers)
        host = host_address()
        cls.engine, cls.sidecar, cls.bridge = (FakeUpstream(n, host) for n in ("engine", "sidecar", "bridge"))
        for upstream in (cls.engine, cls.sidecar, cls.bridge):
            cls.addClassCleanup(upstream.close)
        cls.port = cls.start_nginx(COND_ENGINE_UPSTREAM=cls.engine.url, COND_ENGINE_TOKEN=TOKEN)
        # 引擎不存在：沿用映像預設的 127.0.0.1:8091。主機網路下改用確定沒有人聽的埠
        absent = {"COND_ENGINE_UPSTREAM": f"http://127.0.0.1:{free_port()}"} if HOST_NETWORK else {}
        cls.port_no_engine = cls.start_nginx(COND_ENGINE_TOKEN=TOKEN, **absent)
        # 連線逾時：TEST-NET-1 位址不會有回應
        cls.port_blackhole = cls.start_nginx(COND_ENGINE_TOKEN=TOKEN, COND_ENGINE_UPSTREAM="http://192.0.2.1:8091")
        cls.port_no_token = cls.start_nginx(COND_ENGINE_UPSTREAM=cls.engine.url)
        cls.port_login = cls.start_nginx(COND_ENGINE_UPSTREAM=cls.engine.url, COND_ENGINE_TOKEN=TOKEN,
                                         WEB_ALLOWED_TAILSCALE_LOGIN="me@example.com", WEB_SERVER_NAMES="trade.example.ts.net")

    @classmethod
    def remove_containers(cls) -> None:
        for cid in cls.containers:
            subprocess.run(["docker", "rm", "-f", cid], capture_output=True, check=False)

    @classmethod
    def start_nginx(cls, **overrides: str) -> int:
        port = free_port()
        env = {
            **dockerfile_nginx_env(), "PORT": str(port), "SHIOAJI_API_UPSTREAM": cls.sidecar.url,
            "ESUN_BRIDGE_UPSTREAM": cls.bridge.url, "ESUN_BRIDGE_TOKEN": "test-esun-token", **overrides,
        }
        args = ["docker", "run", "-d", "--pull", "never", "--name", f"shioaji-nginx-test-{uuid.uuid4().hex[:12]}"]
        args += ["--network", "host"] if HOST_NETWORK else ["-p", f"127.0.0.1:{port}:{port}"]
        for name, value in env.items():
            args += ["-e", f"{name}={value}"]
        for source, target in (("nginx.conf.template", "templates/default.conf.template"),
                               ("nginx-security-headers.conf", "snippets/security-headers.conf")):
            args += ["-v", f"{os.path.join(REPO_ROOT, 'deploy', source)}:/etc/nginx/{target}:ro"]
        cid = subprocess.run([*args, IMAGE], capture_output=True, text=True, check=True).stdout.strip()
        cls.containers.append(cid)
        for _ in range(60):
            try:
                if cls.send(port, "GET", "/healthz")[0] == 200:
                    return port
            except OSError:
                pass
            time.sleep(0.25)
        logs = subprocess.run(["docker", "logs", cid], capture_output=True, text=True, check=False)
        raise AssertionError(f"nginx 沒有啟動：{logs.stdout}{logs.stderr}")

    @staticmethod
    def send(port: int, method: str, path: str, body: str | None = None,
             headers: dict[str, str] | None = None) -> tuple[int, str, dict[str, str]]:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            res = conn.getresponse()
            return res.status, res.read().decode(), {k.lower(): v for k, v in res.getheaders()}
        finally:
            conn.close()

    def unsubscribe(self, port: int, **headers: str) -> tuple[int, str, dict[str, str]]:
        return self.send(port, "POST", UNSUBSCRIBE, BODY, {**JSON_HEADERS, **{k.replace("_", "-"): v for k, v in headers.items()}})

    def setUp(self) -> None:
        for upstream in (self.engine, self.sidecar, self.bridge):
            upstream.reset()

    def assert_sidecar_got_original_request(self) -> None:
        self.assertEqual(len(self.sidecar.requests), 1)
        got = self.sidecar.requests[0]
        self.assertEqual((got["method"], got["path"], got["body"]), ("POST", UNSUBSCRIBE, BODY))
        self.assertEqual(got["headers"]["host"], "127.0.0.1")
        for name in ("x-cond-engine-token", "origin", "cookie", "authorization"):
            self.assertNotIn(name, got["headers"])

    def assert_api_response_headers(self, headers: dict[str, str]) -> None:
        self.assertEqual(headers["cache-control"], "no-store")
        self.assertEqual(headers["x-frame-options"], "DENY")
        self.assertEqual(headers["x-content-type-options"], "nosniff")

    def test_engine_answers_unsubscribe_without_touching_sidecar(self) -> None:
        status, body, headers = self.unsubscribe(
            self.port, Origin=f"http://127.0.0.1:{self.port}", Cookie="a=b", Authorization="Basic eA==",
            X_Cond_Engine_Token="forged")
        self.assertEqual((status, json.loads(body)["from"]), (200, "engine"))
        self.assert_api_response_headers(headers)
        self.assertEqual(self.sidecar.requests, [])
        got = self.engine.requests[0]
        self.assertEqual((got["path"], got["body"]), (UNSUBSCRIBE, BODY))
        self.assertEqual(got["headers"]["x-cond-engine-token"], TOKEN)
        for name in ("origin", "cookie", "authorization"):
            self.assertNotIn(name, got["headers"])

    def test_engine_errors_are_final(self) -> None:
        # 引擎有回應就算數，包括它自己回的 502／504／418
        for code in (400, 403, 409, 418, 500, 502, 503, 504):
            with self.subTest(code=code):
                self.engine.mode = code
                status, body, _ = self.unsubscribe(self.port)
                self.assertEqual((status, json.loads(body)["from"]), (code, "engine"))
        self.assertEqual(self.sidecar.requests, [])

    def test_falls_back_when_engine_hangs(self) -> None:
        self.engine.mode = "hang"
        started = time.monotonic()
        status, body, headers = self.unsubscribe(self.port, Cookie="a=b", X_Cond_Engine_Token="forged")
        elapsed = time.monotonic() - started
        self.assertEqual((status, json.loads(body)["from"]), (200, "sidecar"))
        self.assertTrue(2.5 < elapsed < 6, elapsed)
        self.assert_sidecar_got_original_request()
        self.assert_api_response_headers(headers)

    def test_falls_back_when_engine_drops_connection(self) -> None:
        self.engine.mode = "drop"
        status, body, _ = self.unsubscribe(self.port)
        self.assertEqual((status, json.loads(body)["from"]), (200, "sidecar"))
        self.assert_sidecar_got_original_request()

    def test_falls_back_when_engine_is_absent(self) -> None:
        for name, port, limit in (("refused", self.port_no_engine, 1.5), ("connect timeout", self.port_blackhole, 3)):
            with self.subTest(name):
                self.sidecar.reset()
                started = time.monotonic()
                status, body, headers = self.unsubscribe(port, Cookie="a=b")
                self.assertLess(time.monotonic() - started, limit)
                self.assertEqual((status, json.loads(body)["from"]), (200, "sidecar"))
                self.assert_sidecar_got_original_request()
                self.assert_api_response_headers(headers)

    def test_sidecar_error_after_fallback_is_returned_as_is(self) -> None:
        self.sidecar.mode = 503
        status, body, _ = self.unsubscribe(self.port_no_engine)
        self.assertEqual((status, json.loads(body)["from"]), (503, "sidecar"))
        self.assertEqual(len(self.sidecar.requests), 1)

    def test_without_token_goes_straight_to_sidecar(self) -> None:
        status, body, headers = self.unsubscribe(self.port_no_token, X_Cond_Engine_Token="forged", Cookie="a=b")
        self.assertEqual((status, json.loads(body)["from"]), (200, "sidecar"))
        self.assertEqual(self.engine.requests, [])
        self.assert_sidecar_got_original_request()
        self.assert_api_response_headers(headers)

    def test_large_body_is_replayed_to_sidecar(self) -> None:
        # 超過記憶體緩衝、寫入暫存檔的本文也要完整轉送
        body = json.dumps({"pad": "x" * 100_000})
        status, _, _ = self.send(self.port_no_engine, "POST", UNSUBSCRIBE, body, JSON_HEADERS)
        self.assertEqual(status, 200)
        self.assertEqual(self.sidecar.requests[0]["body"], body)

    def test_unsubscribe_rejects_what_api_rejects(self) -> None:
        cases = (
            ("POST", BODY, {**JSON_HEADERS, "Origin": "http://evil.example"}, 403),
            ("POST", BODY, {**JSON_HEADERS, "Origin": "null"}, 403),
            ("POST", BODY, {**JSON_HEADERS, "Sec-Fetch-Site": "cross-site"}, 403),
            ("POST", BODY, {"Content-Type": "text/plain"}, 415),
            ("GET", None, {}, 403),
            ("DELETE", None, {}, 403),
            ("POST", "x" * 300_000, JSON_HEADERS, 413),
        )
        for port in (self.port, self.port_no_engine, self.port_no_token):
            for method, body, headers, expected in cases:
                with self.subTest(port=port, method=method, headers=headers):
                    status, _, got = self.send(port, method, UNSUBSCRIBE, body, headers)
                    self.assertEqual(status, expected)
                    self.assertEqual(got["x-frame-options"], "DENY")
        self.assertEqual(self.engine.requests + self.sidecar.requests, [])

    def test_other_upstreams_never_get_the_token(self) -> None:
        for path in ("/api/v1/info", f"{UNSUBSCRIBE}/kbars", "/openapi.json", "/esun/health"):
            self.assertEqual(self.send(self.port, "GET", path)[0], 200, path)
        self.assertEqual(self.engine.requests, [])
        self.assertEqual((len(self.sidecar.requests), len(self.bridge.requests)), (3, 1))
        self.assertNotIn(TOKEN, json.dumps(self.sidecar.requests + self.bridge.requests))

    def test_cond_location(self) -> None:
        origin = f"http://127.0.0.1:{self.port}"
        status, body, headers = self.send(self.port, "POST", "/cond/v1/drafts", "{}", {
            **JSON_HEADERS, "Origin": origin, "Cookie": "a=b", "Authorization": "Basic eA==", "X-Cond-Engine-Token": "forged"})
        self.assertEqual((status, json.loads(body)["from"]), (200, "engine"))
        self.assert_api_response_headers(headers)
        got = self.engine.requests[0]
        self.assertEqual(got["path"], "/cond/v1/drafts")
        self.assertEqual(got["headers"]["host"], f"127.0.0.1:{self.port}")
        self.assertEqual(got["headers"]["origin"], origin)
        self.assertEqual(got["headers"]["x-cond-engine-token"], TOKEN)
        self.assertNotIn("cookie", got["headers"])
        self.assertNotIn("authorization", got["headers"])

        self.engine.reset()
        for method, payload, extra, expected in (
            ("POST", "{}", {**JSON_HEADERS, "Origin": "http://evil.example"}, 403),
            ("POST", "{}", {**JSON_HEADERS, "Sec-Fetch-Site": "same-site"}, 403),
            ("POST", "{}", {"Content-Type": "text/plain"}, 415),
            ("PUT", "{}", JSON_HEADERS, 403),
            ("POST", "x" * 70_000, JSON_HEADERS, 413),
        ):
            with self.subTest(method=method, headers=extra):
                self.assertEqual(self.send(self.port, method, "/cond/v1/drafts", payload, extra)[0], expected)
        self.assertEqual(self.engine.requests, [])

    def test_cond_requests_are_never_retried_or_rerouted(self) -> None:
        self.engine.mode = "drop"
        self.assertEqual(self.send(self.port, "POST", "/cond/v1/arm", "{}", JSON_HEADERS)[0], 502)
        self.assertEqual(len(self.engine.requests), 1)
        self.assertEqual(self.sidecar.requests, [])

    def test_nginx_serves_without_engine_or_token(self) -> None:
        status, _, headers = self.send(self.port_no_engine, "GET", "/cond/v1/state")
        self.assertEqual(status, 502)
        self.assertEqual(headers["cache-control"], "no-store")
        self.assertEqual(self.send(self.port_no_engine, "GET", "/api/v1/info")[0], 200)
        # 沒有 token：客戶端自帶的標頭被移除，由引擎拒絕
        self.send(self.port_no_token, "GET", "/cond/v1/state", None, {"X-Cond-Engine-Token": "forged"})
        self.assertNotIn("x-cond-engine-token", self.engine.requests[0]["headers"])

    def test_only_the_allowed_tailscale_login_gets_in(self) -> None:
        serve = {"Host": "trade.example.ts.net", "X-Forwarded-For": "100.64.0.2", "X-Forwarded-Host": "trade.example.ts.net",
                 "X-Forwarded-Proto": "https"}
        paths = ("/mobile.html", "/", "/api/v1/info", "/esun/health", "/cond/v1/status", "/openapi.json")
        for path in paths:
            for name, headers, expected in (
                ("本人", {**serve, "Tailscale-User-Login": "me@example.com"}, 200),
                ("電腦自己", {}, 200),
                ("別人", {**serve, "Tailscale-User-Login": "other@example.com"}, 403),
                ("有標籤的裝置", serve, 403),
                ("假冒本機 Host", {**serve, "Host": "localhost"}, 403),
            ):
                with self.subTest(path=path, name=name):
                    self.assertEqual(self.send(self.port_login, "GET", path, None, headers)[0], expected)
        self.assertEqual(self.send(self.port_login, "GET", "/healthz", None, serve)[0], 200)
        # 沒有設定時不檢查
        self.assertEqual(self.send(self.port, "GET", "/api/v1/info", None, {"Tailscale-User-Login": "other@example.com"})[0], 200)

    def test_access_log_has_no_query_strings(self) -> None:
        self.send(self.port, "GET", "/api/v1/info?person_id=A123456789", None,
                  {"Referer": f"http://127.0.0.1:{self.port}/index.html?secret=B987654321"})
        time.sleep(0.5)
        log = subprocess.run(["docker", "logs", self.containers[0]], capture_output=True, text=True, check=True).stdout
        (line,) = [ln for ln in log.splitlines() if "/index.html" in ln]
        self.assertRegex(line, r'"GET /api/v1/info HTTP/1\.1" 200 \d+ rt=[\d.]+ urt=[\d.]+ ')
        self.assertNotIn("A123456789", log)
        self.assertNotIn("B987654321", log)

    def test_unknown_host_is_dropped(self) -> None:
        for path in ("/cond/v1/state", UNSUBSCRIBE):
            with self.assertRaises((http.client.RemoteDisconnected, ConnectionError)):
                self.send(self.port, "GET", path, None, {"Host": "evil.example"})


if __name__ == "__main__":
    unittest.main()
