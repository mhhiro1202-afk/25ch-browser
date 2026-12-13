#!/usr/bin/env python3
"""開発・E2E テスト用: 偽 MCP サーバーに接続した状態でアプリを起動する。

実際の掲示板には一切接続・投稿しない。ログイン用トークンは tests/fake_mcp.py の VALID_TOKEN。
  python scripts/fake_server.py [port]
"""
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import httpx  # noqa: E402
import uvicorn  # noqa: E402

from app.config import Settings  # noqa: E402
from app.main import create_app  # noqa: E402
from tests.fake_mcp import SEARCH_HTML, FakeMCP  # noqa: E402

port = int(sys.argv[1]) if len(sys.argv) > 1 else 8026
fake = FakeMCP()
settings = Settings(mcp_url="https://fake.invalid/mcp", web_base="https://fake.invalid",
                    data_dir=Path(tempfile.mkdtemp(prefix="c25-fake-")), cookie_secure=False, session_days=1)
web = httpx.MockTransport(lambda r: httpx.Response(200, text=SEARCH_HTML, headers={"content-type": "text/html"}))
app = create_app(settings, mcp_transport=fake.transport(), web_transport=web)
uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
