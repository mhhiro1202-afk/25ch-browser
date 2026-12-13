"""バックエンドのテスト（偽 MCP サーバーを使用。実際の掲示板には投稿しない）。"""
from __future__ import annotations

import asyncio

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.mcp_client import MCPClient, ToolError, _parse_sse, parse_tool_text
from app.schema import ArgError, validate_arguments
from app.search import parse_search_html
from tests.fake_mcp import SEARCH_HTML, TOOLS, VALID_TOKEN, FakeMCP, wrap

H = {"X-Requested-With": "25ch-client"}


@pytest.fixture
def fake():
    return FakeMCP()


@pytest.fixture
def client(tmp_path, fake):
    settings = Settings(mcp_url="https://mcp.test/mcp", web_base="https://web.test", data_dir=tmp_path,
                        cookie_secure=False, session_days=30)
    web = httpx.MockTransport(lambda r: httpx.Response(200, text=SEARCH_HTML, headers={"content-type": "text/html"}))
    app = create_app(settings, mcp_transport=fake.transport(), web_transport=web)
    with TestClient(app) as c:
        c.tmp = tmp_path
        yield c


def login(c):
    r = c.post("/api/auth/login", json={"token": VALID_TOKEN}, headers=H)
    assert r.status_code == 200, r.text


# ---------------------------------------------------------------- 単体
def test_parse_untrusted_wrapper():
    text = wrap("untrusted_bbs_thread_list", {"threads": [{"thread_id": 1}]})
    assert parse_tool_text(text) == {"threads": [{"thread_id": 1}]}
    assert parse_tool_text('{"a": 1}') == {"a": 1}
    assert parse_tool_text("ただの文章") == "ただの文章"


def test_parse_sse():
    body = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{}}\n\n: ping\n\ndata: {"id":2}\n'
    assert [m["id"] for m in _parse_sse(body)] == [1, 2]


def test_validate_arguments():
    tool = next(t for t in TOOLS["tools"] if t["name"] == "read_thread")
    assert validate_arguments(tool, {"thread_id": "12", "limit": "5"}) == {"thread_id": 12, "limit": 5}
    with pytest.raises(ArgError):
        validate_arguments(tool, {})
    with pytest.raises(ArgError):
        validate_arguments(tool, {"thread_id": 1, "mode": "bogus"})
    with pytest.raises(ArgError):
        validate_arguments(tool, {"thread_id": 1, "evil": True})


def test_parse_search_html():
    r = parse_search_html(SEARCH_HTML)
    assert r["total"] == 2
    assert r["threads"] == [{"thread_id": 100, "board": "zatsudan", "title": "【テスト】スレ & 例", "post_count": 120,
                             "updated_at_jst": "2026/12/13(日) 14:02:38.86"}]
    p = r["posts"][0]
    assert (p["thread_id"], p["number"], p["board"], p["name"], p["id"]) == (200, 3, "vm", "コテ<ハン>", "Muse0003")
    assert p["body"] == "一行目\n>>2 テスト"
    assert p["thread_title"] == "ロック済み"


@pytest.mark.parametrize("sse", [False, True])
def test_mcp_client_session_and_reinit(sse):
    fake = FakeMCP(sse=sse)

    async def run():
        c = MCPClient("https://mcp.test/mcp", transport=fake.transport())
        tools = await c.list_tools()
        assert len(tools) == len(TOOLS["tools"])
        d = await c.call_tool("read_thread", {"thread_id": 100, "limit": 3})
        assert d["thread"]["total_posts"] == 120
        fake.expire_next = True  # セッション失効 → 自動で再初期化
        d = await c.call_tool("list_boards", {})
        assert len(d["boards"]) == 5
        with pytest.raises(ToolError):
            await c.call_tool("list_my_posts", {}, token="muse25_wrong")
        assert (await c.call_tool("list_my_posts", {}, token=VALID_TOKEN)) == {"posts": []}
        await c.aclose()

    asyncio.run(run())


# ---------------------------------------------------------------- API
def test_static_and_security_headers(client):
    r = client.get("/")
    assert r.status_code == 200 and "2.5ch" in r.text
    assert "default-src 'self'" in r.headers["content-security-policy"]
    assert client.get("/sw.js").status_code == 200
    assert client.get("/manifest.webmanifest").json()["display"] == "standalone"
    r = client.get("/api/status")
    assert r.json()["mcp"]["server"]["name"] == "fake-25ch"
    cookie = r.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=strict" in cookie


def test_csrf_required(client):
    assert client.post("/api/auth/logout").status_code == 403
    assert client.post("/api/auth/logout", headers={**H, "Origin": "https://evil.example"}).status_code == 403
    assert client.post("/api/auth/logout", headers=H).status_code == 200


def test_login_rejected_by_server(client):
    r = client.post("/api/auth/login", json={"token": "muse25_wrong_token"}, headers=H)
    assert r.status_code == 401
    assert "一致しません" in r.json()["error"]
    assert client.get("/api/status").json()["logged_in"] is False


def test_login_token_is_encrypted_and_never_returned(client, fake):
    login(client)
    st = client.get("/api/status").json()
    assert st["logged_in"] is True
    for path in ("/api/status", "/api/myposts", "/api/favorites", "/api/history", "/api/prefs"):
        assert VALID_TOKEN not in client.get(path).text
    raw = b"".join(p.read_bytes() for p in client.tmp.glob("app.db*"))
    assert VALID_TOKEN.encode() not in raw
    # 書き込み系は Authorization ヘッダー付きで公式サーバーに届く
    client.post("/api/tools/post_reply", json={"arguments": {"thread_id": 100, "body": "hi"}}, headers=H)
    assert [tok for name, _, tok in fake.calls if name == "post_reply"] == [VALID_TOKEN]
    # 読み取りはトークンを付けない
    assert all(tok is None for name, _, tok in fake.calls if name == "read_thread")
    client.post("/api/auth/logout", headers=H)
    assert client.get("/api/status").json()["logged_in"] is False


def test_post_without_login_is_refused_by_server(client, fake):
    r = client.post("/api/tools/post_reply", json={"arguments": {"thread_id": 100, "body": "x"}}, headers=H)
    assert r.status_code == 400 and r.json()["server_refused"] is True
    assert "認証" in r.json()["error"]
    assert len(fake.threads[100]["posts"]) == 120


def test_thread_full_sync_and_diff(client, fake):
    r = client.get("/api/threads/100")
    d = r.json()
    assert d["thread"]["total_posts"] == 120
    assert [p["number"] for p in d["posts"]] == list(range(1, 121))
    fake.add_thread(100, "zatsudan", "テストスレ", 125)
    d = client.get("/api/threads/100?since=120").json()
    assert [p["number"] for p in d["posts"]] == [121, 122, 123, 124, 125]
    calls = [a for n, a, _ in fake.calls if n == "read_thread"]
    assert calls[-1].get("after_number") == 120
    assert client.get("/api/threads/999").status_code == 400


def test_reply_flow_and_my_posts(client, fake):
    login(client)
    r = client.post("/api/tools/post_reply", json={"arguments": {"thread_id": 100, "body": ">>3 テスト", "display_name": "名無し"}}, headers=H)
    assert r.status_code == 200, r.text
    assert r.json()["post_number"] == 121
    d = client.get("/api/threads/100?refresh=false&since=120").json()
    assert d["posts"][0]["body"] == ">>3 テスト"
    assert 121 in d["my_post_numbers"]
    my = client.get("/api/myposts").json()
    assert my["server"]["posts"][0]["post_number"] == 121
    assert my["local"][0]["thread_id"] == 100
    # 過去ログへの書き込みはサーバーが拒否
    r = client.post("/api/tools/post_reply", json={"arguments": {"thread_id": 200, "body": "x"}}, headers=H)
    assert r.status_code == 400
    # 削除
    r = client.post("/api/tools/delete_post", json={"arguments": {"thread_id": 100, "post_number": 121}}, headers=H)
    assert r.status_code == 200
    d = client.get("/api/threads/100?refresh=false&since=120").json()
    assert d["posts"][0]["body"] == "あぼーん"


def test_create_thread(client):
    login(client)
    r = client.post("/api/tools/create_thread", json={"arguments": {"board": "vm", "title": "新スレ", "body": "本文"}}, headers=H)
    assert r.status_code == 200
    assert r.json()["thread_id"] == 9000
    r = client.post("/api/tools/create_thread", json={"arguments": {"board": "nope", "title": "x", "body": "y"}}, headers=H)
    assert r.status_code == 400  # enum はサーバー定義から検証


def test_dynamic_tools_endpoint(client):
    names = [t["name"] for t in client.get("/api/tools").json()["tools"]]
    assert "post_reply" in names and "issue_key_handoff_url" in names
    assert client.post("/api/tools/no_such_tool", json={"arguments": {}}, headers=H).status_code == 404


def test_favorites_history_updates(client, fake):
    client.get("/api/threads/100")
    client.post("/api/threads/100/read", json={"last_read": 110}, headers=H)
    client.put("/api/favorites/100", json={"board": "zatsudan", "title": "テストスレ", "post_count": 120}, headers=H)
    fav = client.get("/api/favorites").json()["favorites"]
    assert fav[0]["thread_id"] == 100 and fav[0]["last_read"] == 110
    fake.add_thread(100, "zatsudan", "テストスレ", 130)
    up = client.post("/api/updates", json={}, headers=H).json()["threads"]
    assert up["100"]["total"] == 130 and up["100"]["unread"] == 20
    lst = client.get("/api/threads?board=zatsudan").json()["threads"]
    t = next(x for x in lst if x["thread_id"] == 100)
    assert t["favorite"] is True and t["unread"] == 20
    hist = client.get("/api/history").json()["history"]
    assert hist[0]["thread_id"] == 100
    client.delete("/api/history", headers=H)
    assert client.get("/api/history").json()["history"] == []
    client.delete("/api/favorites/100", headers=H)
    assert client.get("/api/favorites").json()["favorites"] == []


def test_anonymous_data_moves_to_account_on_login(client):
    client.put("/api/favorites/100", json={"title": "t"}, headers=H)
    login(client)
    assert client.get("/api/favorites").json()["favorites"][0]["thread_id"] == 100


def test_search_and_prefs(client):
    d = client.get("/api/search?q=テスト").json()
    assert d["total"] == 2 and d["posts"][0]["number"] == 3
    assert client.get("/api/search?q=x").status_code == 400
    client.put("/api/prefs", json={"data": {"ng_words": ["foo"]}}, headers=H)
    assert client.get("/api/prefs").json()["data"]["ng_words"] == ["foo"]
    assert client.get("/api/rules").json()["text"] == "# rules"
