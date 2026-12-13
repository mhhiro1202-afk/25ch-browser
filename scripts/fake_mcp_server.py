#!/usr/bin/env python3
"""開発・E2E テスト用: 偽 MCP サーバーを HTTP で公開する（CORS 対応）。

実際の掲示板には一切接続・投稿しない。PWA 版のテストで使う。
  python scripts/fake_mcp_server.py [port]   → http://127.0.0.1:<port>/mcp
"""
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from tests.fake_mcp import FakeMCP  # noqa: E402

fake = FakeMCP()
CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type,Authorization,Mcp-Session-Id,MCP-Protocol-Version",
    "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
    "Access-Control-Expose-Headers": "Mcp-Session-Id",
}


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, status, headers, body=b""):
        self.send_response(status)
        for k, v in {**CORS, **headers}.items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._send(204, {})

    def do_DELETE(self):
        self._send(200, {})

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        req = httpx.Request("POST", "http://fake/mcp", headers=dict(self.headers), content=body)
        r = fake.handler(req)
        hdrs = {k: v for k, v in r.headers.items() if k.lower() in ("content-type", "mcp-session-id")}
        self._send(r.status_code, hdrs, r.content)


port = int(sys.argv[1]) if len(sys.argv) > 1 else 8027
ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
