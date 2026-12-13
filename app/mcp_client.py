"""公式 2.5ch MCP サーバー (Streamable HTTP) への最小クライアント。

- JSON-RPC 2.0 over HTTP POST（応答は application/json または text/event-stream）
- initialize → notifications/initialized → tools/list / tools/call
- Mcp-Session-Id を保持し、セッション失効 (404) 時は自動で再初期化
- 認証は Authorization: Bearer <muse25_...> をリクエストごとに付与
  （トークンごとに別セッションを張る。トークン自体はこのモジュールの外に出さない）
"""
from __future__ import annotations

import asyncio
import itertools
import json
import re
import time
from dataclasses import dataclass, field
from typing import Any

import httpx

from . import __version__

PROTOCOL_VERSION = "2025-06-18"
USER_AGENT = f"25ch-client/{__version__} (+Muse-MCP/1.0 compatible; human operator)"

# list_threads / read_thread の応答は
#   [SECURITY BOUNDARY] ... <untrusted_xxx nonce="..."> ... </untrusted_xxx>
# という形で JSON を包んで返してくる。前置き文中にも同名タグが出現するので、
# 直後に JSON オブジェクトが続く出現だけを拾う。
_UNTRUSTED_RE = re.compile(r'<(untrusted_\w+) nonce="[^"]*">\s*(\{.*\})\s*</\1>', re.S)


class MCPError(Exception):
    """プロトコル・通信レベルのエラー。"""


class ToolError(Exception):
    """サーバーがツール実行を拒否した (isError=true)。メッセージはサーバーの文言そのまま。"""

    def __init__(self, message: str, tool: str):
        super().__init__(message)
        self.tool = tool


def parse_tool_text(text: str) -> Any:
    """ツール応答テキストから JSON を取り出す。取り出せなければ文字列のまま返す。"""
    m = _UNTRUSTED_RE.search(text)
    candidate = m.group(2) if m else text.strip()
    try:
        return json.loads(candidate)
    except (ValueError, TypeError):
        return text


def _parse_sse(body: str) -> list[dict]:
    """text/event-stream の本文から JSON-RPC メッセージを取り出す。"""
    out: list[dict] = []
    data_lines: list[str] = []
    for line in body.splitlines() + [""]:
        if line.startswith("data:"):
            data_lines.append(line[5:].lstrip())
        elif line == "":
            if data_lines:
                try:
                    out.append(json.loads("\n".join(data_lines)))
                except ValueError:
                    pass
                data_lines = []
    return out


@dataclass
class _Session:
    token: str | None
    session_id: str | None = None
    initialized: bool = False
    server_info: dict = field(default_factory=dict)
    instructions: str = ""
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    last_used: float = field(default_factory=time.monotonic)


class MCPClient:
    """1 つの MCP エンドポイントに対するクライアント。トークンごとにセッションを管理する。"""

    def __init__(
        self,
        url: str,
        *,
        timeout: float = 30.0,
        transport: httpx.AsyncBaseTransport | None = None,
        tools_ttl: float = 600.0,
    ):
        self.url = url
        self._http = httpx.AsyncClient(
            timeout=timeout,
            transport=transport,
            headers={"User-Agent": USER_AGENT},
            follow_redirects=False,
        )
        self._sessions: dict[str, _Session] = {}
        self._ids = itertools.count(1)
        self._tools: list[dict] | None = None
        self._tools_at = 0.0
        self._tools_ttl = tools_ttl
        self._tools_lock = asyncio.Lock()

    async def aclose(self) -> None:
        for s in list(self._sessions.values()):
            if s.session_id:
                try:
                    await self._http.delete(self.url, headers=self._headers(s))
                except httpx.HTTPError:
                    pass
        await self._http.aclose()

    # ------------------------------------------------------------------ 低レベル
    def _session(self, token: str | None) -> _Session:
        key = token or ""
        s = self._sessions.get(key)
        if s is None:
            s = self._sessions[key] = _Session(token=token)
            self._gc()
        s.last_used = time.monotonic()
        return s

    def _gc(self, max_idle: float = 3600.0) -> None:
        now = time.monotonic()
        for k, s in list(self._sessions.items()):
            if k and now - s.last_used > max_idle:
                self._sessions.pop(k, None)

    def forget(self, token: str | None) -> None:
        """ログアウト時など、トークンに紐づくセッションを破棄する。"""
        self._sessions.pop(token or "", None)

    @staticmethod
    def _headers(s: _Session) -> dict[str, str]:
        h = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "MCP-Protocol-Version": PROTOCOL_VERSION,
        }
        if s.session_id:
            h["Mcp-Session-Id"] = s.session_id
        if s.token:
            h["Authorization"] = f"Bearer {s.token}"
        return h

    async def _post(self, s: _Session, payload: dict) -> dict | None:
        try:
            r = await self._http.post(self.url, headers=self._headers(s), json=payload)
        except httpx.TimeoutException as e:
            raise MCPError("MCPサーバーへの接続がタイムアウトしました") from e
        except httpx.HTTPError as e:
            raise MCPError(f"MCPサーバーに接続できません: {e.__class__.__name__}") from e

        if r.status_code == 404 and s.session_id:
            # セッション失効
            s.session_id = None
            s.initialized = False
            raise _SessionExpired()
        if r.status_code in (202, 204):
            return None
        if r.status_code == 401:
            raise ToolError("認証に失敗しました（トークンが無効か期限切れです）", payload.get("method", ""))
        if r.status_code == 429:
            raise ToolError("MCPサーバーのレート制限に達しました。しばらく待ってから再試行してください", "")
        if r.status_code >= 400:
            raise MCPError(f"MCPサーバーがエラーを返しました (HTTP {r.status_code})")

        sid = r.headers.get("mcp-session-id")
        if sid:
            s.session_id = sid

        ctype = r.headers.get("content-type", "")
        if "text/event-stream" in ctype:
            msgs = _parse_sse(r.text)
        else:
            try:
                parsed = r.json()
            except ValueError as e:
                raise MCPError("MCPサーバーの応答を解析できません") from e
            msgs = parsed if isinstance(parsed, list) else [parsed]

        want = payload.get("id")
        for m in msgs:
            if isinstance(m, dict) and m.get("id") == want:
                return m
        if want is None:
            return None
        raise MCPError("MCPサーバーから対応する応答がありませんでした")

    async def _ensure_init(self, s: _Session) -> None:
        if s.initialized:
            return
        resp = await self._post(
            s,
            {
                "jsonrpc": "2.0",
                "id": next(self._ids),
                "method": "initialize",
                "params": {
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "25ch-client", "version": __version__},
                },
            },
        )
        if not resp or "error" in resp:
            err = (resp or {}).get("error", {})
            raise MCPError(f"MCP初期化に失敗しました: {err.get('message', 'unknown')}")
        result = resp.get("result", {})
        s.server_info = result.get("serverInfo", {})
        s.instructions = result.get("instructions", "")
        s.initialized = True
        await self._post(s, {"jsonrpc": "2.0", "method": "notifications/initialized"})

    async def request(self, method: str, params: dict | None = None, *, token: str | None = None) -> Any:
        s = self._session(token)
        for attempt in range(2):
            try:
                async with s.lock:
                    await self._ensure_init(s)
                payload: dict[str, Any] = {"jsonrpc": "2.0", "id": next(self._ids), "method": method}
                if params is not None:
                    payload["params"] = params
                resp = await self._post(s, payload)
            except _SessionExpired:
                if attempt == 0:
                    continue
                raise MCPError("MCPセッションを再確立できませんでした")
            if resp is None:
                raise MCPError("MCPサーバーから応答がありませんでした")
            if "error" in resp:
                err = resp["error"]
                raise MCPError(f"MCPエラー {err.get('code')}: {err.get('message')}")
            return resp.get("result")
        raise MCPError("unreachable")

    # ------------------------------------------------------------------ 高レベル
    async def server_info(self) -> dict:
        s = self._session(None)
        async with s.lock:
            await self._ensure_init(s)
        return {"serverInfo": s.server_info, "instructions": s.instructions, "url": self.url}

    async def list_tools(self, *, refresh: bool = False) -> list[dict]:
        async with self._tools_lock:
            fresh = self._tools is not None and time.monotonic() - self._tools_at < self._tools_ttl
            if fresh and not refresh:
                return self._tools  # type: ignore[return-value]
            tools: list[dict] = []
            cursor = None
            while True:
                result = await self.request("tools/list", {"cursor": cursor} if cursor else None)
                tools.extend(result.get("tools", []))
                cursor = result.get("nextCursor")
                if not cursor:
                    break
            self._tools = tools
            self._tools_at = time.monotonic()
            return tools

    async def get_tool(self, name: str) -> dict | None:
        for t in await self.list_tools():
            if t.get("name") == name:
                return t
        return None

    async def call_tool(self, name: str, arguments: dict | None = None, *, token: str | None = None) -> Any:
        """ツールを実行して内容を返す。isError の場合は ToolError を送出する。"""
        result = await self.request("tools/call", {"name": name, "arguments": arguments or {}}, token=token)
        content = result.get("content", []) if isinstance(result, dict) else []
        if isinstance(result, dict) and result.get("structuredContent") is not None and not result.get("isError"):
            return result["structuredContent"]
        text = "\n".join(c.get("text", "") for c in content if c.get("type") == "text")
        if isinstance(result, dict) and result.get("isError"):
            raise ToolError(text or "ツールの実行に失敗しました", name)
        return parse_tool_text(text)

    async def read_resource(self, uri: str) -> str:
        result = await self.request("resources/read", {"uri": uri})
        return "\n".join(c.get("text", "") for c in result.get("contents", []))


class _SessionExpired(Exception):
    pass
