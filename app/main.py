"""2.5ch 専用ブラウザ — FastAPI バックエンド。

公式 MCP (https://25ch.jp/mcp) を中継し、閲覧・書き込みはすべて公式サーバーの
認証・権限判定に従う（独自の許可フラグや承認画面は持たない）。
"""
from __future__ import annotations

import asyncio
import re
import time
from contextlib import asynccontextmanager
from typing import Any

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import __version__
from .config import BASE_DIR, Settings
from .mcp_client import USER_AGENT, MCPClient, MCPError, ToolError
from .schema import ArgError, validate_arguments
from .search import search as web_search
from .storage import Store

STATIC_DIR = BASE_DIR / "static"
COOKIE_NAME = "c25sid"
CSRF_HEADER = "x-requested-with"
CSRF_VALUE = "25ch-client"
CHUNK = 50  # read_thread の 1 回あたり最大件数

CSP = (
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
    "connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; "
    "base-uri 'none'; form-action 'self'; object-src 'none'"
)


class LoginBody(BaseModel):
    token: str = Field(min_length=8, max_length=512)


class ToolCall(BaseModel):
    arguments: dict = Field(default_factory=dict)


class ReadMark(BaseModel):
    last_read: int = Field(ge=0)


class UpdatesBody(BaseModel):
    thread_ids: list[int] | None = None


class FavBody(BaseModel):
    board: str | None = None
    title: str | None = Field(default=None, max_length=300)
    post_count: int = 0


class PrefsBody(BaseModel):
    data: dict


class AppState:
    settings: Settings
    store: Store
    mcp: MCPClient
    web: httpx.AsyncClient
    sem: asyncio.Semaphore
    thread_locks: dict[int, asyncio.Lock]


def create_app(settings: Settings | None = None, *, mcp_transport: httpx.AsyncBaseTransport | None = None,
               web_transport: httpx.AsyncBaseTransport | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    st = AppState()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        st.settings = settings
        st.store = Store(settings.data_dir, settings.session_days)
        st.store.purge_expired()
        st.mcp = MCPClient(settings.mcp_url, transport=mcp_transport)
        st.web = httpx.AsyncClient(timeout=20, transport=web_transport, headers={"User-Agent": USER_AGENT})
        st.sem = asyncio.Semaphore(4)
        st.thread_locks = {}
        yield
        await st.mcp.aclose()
        await st.web.aclose()
        st.store.close()

    app = FastAPI(title="2.5ch Browser", version=__version__, lifespan=lifespan,
                  docs_url=None, redoc_url=None, openapi_url=None)
    app.state.st = st

    # ------------------------------------------------------------------ middleware
    @app.middleware("http")
    async def session_and_security(request: Request, call_next):
        path = request.url.path
        new_cookie = None
        if path.startswith("/api/"):
            if request.method not in ("GET", "HEAD", "OPTIONS"):
                # CSRF 対策: 独自ヘッダー必須 + Origin 一致
                if request.headers.get(CSRF_HEADER) != CSRF_VALUE:
                    return JSONResponse({"error": "不正なリクエストです (CSRF)"}, status_code=403)
                origin = request.headers.get("origin")
                if origin and origin.split("://", 1)[-1] != request.headers.get("host", ""):
                    return JSONResponse({"error": "不正なリクエストです (Origin)"}, status_code=403)
            cookie = request.cookies.get(COOKIE_NAME)
            session = st.store.get_session(cookie)
            if session is None:
                cookie = new_cookie = st.store.new_session()
                session = st.store.get_session(cookie)
            request.state.cookie = cookie
            request.state.session = session
        try:
            response = await call_next(request)
        except Exception:  # noqa: BLE001 - 予期しない例外の詳細は返さない
            response = JSONResponse({"error": "内部エラーが発生しました"}, status_code=500)
        if new_cookie:
            secure = settings.cookie_secure
            if secure is None:
                secure = request.url.scheme == "https"
            response.set_cookie(COOKIE_NAME, new_cookie, max_age=settings.session_days * 86400,
                                httponly=True, samesite="strict", secure=secure, path="/")
        h = response.headers
        h.setdefault("Content-Security-Policy", CSP)
        h.setdefault("X-Content-Type-Options", "nosniff")
        h.setdefault("Referrer-Policy", "no-referrer")
        h.setdefault("X-Frame-Options", "DENY")
        h.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        if path.startswith("/api/"):
            h.setdefault("Cache-Control", "no-store")
        return response

    @app.exception_handler(ToolError)
    async def _tool_error(_: Request, exc: ToolError):
        return JSONResponse({"error": str(exc), "tool": exc.tool, "server_refused": True}, status_code=400)

    @app.exception_handler(MCPError)
    async def _mcp_error(_: Request, exc: MCPError):
        return JSONResponse({"error": str(exc)}, status_code=502)

    @app.exception_handler(ArgError)
    async def _arg_error(_: Request, exc: ArgError):
        return JSONResponse({"error": str(exc)}, status_code=400)

    # ------------------------------------------------------------------ helpers
    def ctx(request: Request) -> tuple[dict, str, str | None]:
        session = request.state.session
        token = st.store.decrypt(session.get("token_enc"))
        return session, Store.owner_of(session), token

    async def call(name: str, args: dict, token: str | None = None) -> Any:
        async with st.sem:
            return await st.mcp.call_tool(name, args, token=token)

    def lock_for(tid: int) -> asyncio.Lock:
        lk = st.thread_locks.get(tid)
        if lk is None:
            lk = st.thread_locks[tid] = asyncio.Lock()
        return lk

    async def read_chunk(tid: int, **kw) -> dict:
        args = {"thread_id": tid, "limit": CHUNK, "include_first": False, **kw}
        d = await call("read_thread", args)
        if not isinstance(d, dict) or "thread" not in d:
            raise MCPError("read_thread の応答形式が想定外です")
        return d

    async def sync_thread(tid: int, *, force: bool = False) -> dict:
        """スレッドのレスをローカルキャッシュへ差分取得する。"""
        async with lock_for(tid):
            if force:
                st.store.clear_posts(tid)
            known = st.store.max_post_number(tid)
            if known == 0:
                d = await read_chunk(tid, mode="range", from_number=1)
                meta = d["thread"]
                st.store.save_posts(tid, d.get("posts", []))
                last = max((p["number"] for p in d.get("posts", [])), default=0)
                total = int(meta.get("total_posts") or 0)
                if total > last:
                    starts = list(range(last + 1, total + 1, CHUNK))
                    chunks = await asyncio.gather(*(read_chunk(tid, mode="range", from_number=s) for s in starts))
                    for c in chunks:
                        st.store.save_posts(tid, c.get("posts", []))
                        meta = c["thread"] if c["thread"].get("total_posts", 0) >= meta.get("total_posts", 0) else meta
            else:
                meta = None
                for _ in range(40):  # 安全弁: 最大 2000 件
                    d = await read_chunk(tid, after_number=known)
                    meta = d["thread"]
                    posts = d.get("posts", [])
                    st.store.save_posts(tid, posts)
                    if len(posts) < CHUNK:
                        break
                    known = max(p["number"] for p in posts)
            st.store.save_thread_meta(meta)
            return meta

    def annotate(threads: list[dict], owner: str) -> list[dict]:
        favs = st.store.favorite_ids(owner)
        state = st.store.read_state(owner)
        for t in threads:
            tid = t.get("thread_id") or t.get("id")
            t["thread_id"] = tid
            t["favorite"] = tid in favs
            s = state.get(tid)
            if s:
                t["last_read"] = s["last_read"]
                t["unread"] = max(0, (t.get("post_count") or 0) - s["last_read"])
        return threads

    # ------------------------------------------------------------------ status / auth
    @app.get("/api/status")
    async def status(request: Request):
        session, owner, token = ctx(request)
        info: dict = {}
        error = None
        try:
            info = await st.mcp.server_info()
        except (MCPError, ToolError) as e:
            error = str(e)
        return {
            "version": __version__,
            "logged_in": bool(token),
            "account": session.get("account", "")[2:10] if token else None,
            "mcp": {"url": settings.mcp_url, "server": info.get("serverInfo"), "error": error},
            "web_base": settings.web_base,
        }


    @app.post("/api/auth/login")
    async def login(request: Request, body: LoginBody):
        token = body.token.strip()
        if not re.fullmatch(r"[\x21-\x7e]+", token):
            raise HTTPException(400, "トークンに使用できない文字が含まれています")
        try:
            # 公式サーバーにトークンを検証させる（書き込みは発生しない読み取り系ツール）
            await call("list_my_posts", {"limit": 1}, token)
        except ToolError as e:
            st.mcp.forget(token)
            return JSONResponse({"error": str(e), "server_refused": True}, status_code=401)
        old = st.store.decrypt(request.state.session.get("token_enc"))
        if old and old != token:
            st.mcp.forget(old)
        st.store.set_token(request.state.cookie, token)
        return {"ok": True}

    @app.post("/api/auth/logout")
    async def logout(request: Request):
        _, _, token = ctx(request)
        if token:
            st.mcp.forget(token)
        st.store.set_token(request.state.cookie, None)
        return {"ok": True}

    # ------------------------------------------------------------------ MCP tools (動的)
    @app.get("/api/tools")
    async def tools(refresh: bool = False):
        return {"tools": await st.mcp.list_tools(refresh=refresh)}


    @app.post("/api/tools/{name}")
    async def call_tool(request: Request, name: str, body: ToolCall):
        _, owner, token = ctx(request)
        tool = await st.mcp.get_tool(name)
        if tool is None:
            await st.mcp.list_tools(refresh=True)  # サーバー側でツールが増えた可能性
            tool = await st.mcp.get_tool(name)
        if tool is None:
            raise HTTPException(404, f"ツール {name} は公式サーバーに存在しません")
        args = validate_arguments(tool, body.arguments)
        result = await call(name, args, token)
        extra = await after_tool(name, args, result, owner)
        return {"result": result, **extra}

    async def after_tool(name: str, args: dict, result: Any, owner: str) -> dict:
        """書き込み系ツールの後処理（ローカルの投稿履歴・キャッシュ更新）。"""
        extra: dict = {}
        if name == "post_reply":
            tid = int(args["thread_id"])
            num = _find_int(result, ("post_number", "number", "res_number"))
            meta = None
            try:
                meta = await sync_thread(tid)
            except (MCPError, ToolError):
                pass
            st.store.log_post(owner, "reply", tid, num, meta.get("board") if meta else None,
                              meta.get("title") if meta else None, args.get("body", ""), args.get("display_name"))
            extra["thread_id"] = tid
            extra["post_number"] = num
        elif name == "create_thread":
            tid = _find_int(result, ("thread_id",))
            if tid is None:
                tid = _find_int(result, ("id",))
            st.store.log_post(owner, "thread", tid, 1, args.get("board", "zatsudan"), args.get("title"),
                              args.get("body", ""), args.get("display_name"))
            extra["thread_id"] = tid
        elif name == "delete_post":
            tid, num = int(args["thread_id"]), int(args["post_number"])
            st.store.remove_local_post(owner, tid, num)
            try:
                d = await read_chunk(tid, mode="range", from_number=num)
                st.store.save_posts(tid, d.get("posts", [])[:1])
            except (MCPError, ToolError):
                pass  # スレごと削除された等
        return extra

    # ------------------------------------------------------------------ 板・スレ
    @app.get("/api/boards")
    async def boards():
        return await call("list_boards", {})

    @app.get("/api/threads")
    async def threads(request: Request, board: str | None = None, sort: str = "updated",
                      limit: int = 30, include_archived: bool = False):
        _, owner, _ = ctx(request)
        args: dict[str, Any] = {"sort": sort, "limit": limit, "include_archived": include_archived}
        if board:
            args["board"] = board
        tool = await st.mcp.get_tool("list_threads")
        if tool:
            args = validate_arguments(tool, args)
        d = await call("list_threads", args)
        if not isinstance(d, dict):
            raise MCPError("list_threads の応答形式が想定外です")
        d["threads"] = annotate(d.get("threads", []), owner)
        return d

    @app.get("/api/threads/{tid}")
    async def thread(request: Request, tid: int, since: int = 0, refresh: bool = True, full: bool = False):
        _, owner, _ = ctx(request)
        meta = None
        if refresh or full or st.store.max_post_number(tid) == 0:
            meta = await sync_thread(tid, force=full)
        else:
            meta = st.store.cached_thread(tid)
        if meta is None:
            raise HTTPException(404, "スレッドが見つかりません")
        meta = dict(meta)
        meta["is_locked"] = bool(meta.get("is_locked"))
        posts = st.store.get_posts(tid, since)
        state = st.store.read_state(owner).get(tid, {})
        st.store.touch_history(owner, tid, meta.get("board"), meta.get("title"), int(meta.get("total_posts") or 0))
        mine = [p["post_number"] for p in st.store.list_local_posts(owner, 500)
                if p["thread_id"] == tid and p["post_number"]]
        return {
            "thread": meta,
            "posts": posts,
            "last_read": state.get("last_read", 0),
            "favorite": tid in st.store.favorite_ids(owner),
            "my_post_numbers": mine,
        }


    @app.post("/api/threads/{tid}/read")
    async def mark_read(request: Request, tid: int, body: ReadMark):
        _, owner, _ = ctx(request)
        st.store.set_last_read(owner, tid, body.last_read)
        return {"ok": True}


    @app.post("/api/updates")
    async def updates(request: Request, body: UpdatesBody):
        """お気に入り（または指定スレ）の新着レス数を取得する。"""
        _, owner, _ = ctx(request)
        favs = st.store.list_favorites(owner)
        ids = body.thread_ids if body.thread_ids is not None else [f["thread_id"] for f in favs]
        ids = list(dict.fromkeys(ids))[:60]
        known = {f["thread_id"]: f["post_count"] for f in favs}
        state = st.store.read_state(owner)

        async def one(tid: int):
            after = max(known.get(tid, 0), state.get(tid, {}).get("post_count", 0))
            try:
                d = await read_chunk(tid, after_number=after, limit=1)
                return tid, d["thread"], None
            except (MCPError, ToolError) as e:
                return tid, None, str(e)

        results = await asyncio.gather(*(one(t) for t in ids))
        counts, out = {}, {}
        for tid, meta, err in results:
            if meta:
                total = int(meta.get("total_posts") or 0)
                counts[tid] = total
                last = state.get(tid, {}).get("last_read", 0)
                out[tid] = {"total": total, "is_locked": bool(meta.get("is_locked")),
                            "title": meta.get("title"), "unread": max(0, total - last) if last else None}
            else:
                out[tid] = {"error": err}
        st.store.update_counts(owner, counts)
        return {"threads": out, "checked_at": time.time()}

    # ------------------------------------------------------------------ 検索
    @app.get("/api/search")
    async def search(q: str, scope: str = "all", board: str | None = None, period: str = "7d"):
        q = q.strip()
        if not 2 <= len(q) <= 50:
            raise HTTPException(400, "検索語は2〜50文字で入力してください")
        try:
            return await web_search(st.web, settings.web_base, q, scope, board or None, period)
        except httpx.HTTPError as e:
            raise HTTPException(502, f"検索ページを取得できませんでした: {e.__class__.__name__}") from e

    # ------------------------------------------------------------------ お気に入り・履歴・投稿履歴
    @app.get("/api/favorites")
    async def favorites(request: Request):
        _, owner, _ = ctx(request)
        return {"favorites": st.store.list_favorites(owner)}


    @app.put("/api/favorites/{tid}")
    async def add_fav(request: Request, tid: int, body: FavBody):
        _, owner, _ = ctx(request)
        st.store.add_favorite(owner, tid, body.board, body.title, body.post_count)
        return {"ok": True}

    @app.delete("/api/favorites/{tid}")
    async def del_fav(request: Request, tid: int):
        _, owner, _ = ctx(request)
        st.store.remove_favorite(owner, tid)
        return {"ok": True}

    @app.get("/api/history")
    async def history(request: Request):
        _, owner, _ = ctx(request)
        return {"history": st.store.list_history(owner)}

    @app.delete("/api/history")
    async def clear_history(request: Request):
        _, owner, _ = ctx(request)
        st.store.remove_history(owner)
        return {"ok": True}

    @app.delete("/api/history/{tid}")
    async def del_history(request: Request, tid: int):
        _, owner, _ = ctx(request)
        st.store.remove_history(owner, tid)
        return {"ok": True}

    @app.get("/api/myposts")
    async def myposts(request: Request, limit: int = 50):
        _, owner, token = ctx(request)
        server: Any = None
        error = None
        if token:
            try:
                server = await call("list_my_posts", {"limit": max(1, min(limit, 50))}, token)
            except (ToolError, MCPError) as e:
                error = str(e)
        else:
            error = "ログインすると公式サーバー上の投稿履歴を取得できます"
        return {"server": server, "server_error": error, "local": st.store.list_local_posts(owner)}


    @app.get("/api/prefs")
    async def get_prefs(request: Request):
        _, owner, _ = ctx(request)
        return {"data": st.store.get_prefs(owner)}

    @app.put("/api/prefs")
    async def put_prefs(request: Request, body: PrefsBody):
        _, owner, _ = ctx(request)
        import json as _json
        if len(_json.dumps(body.data, ensure_ascii=False)) > 65536:
            raise HTTPException(413, "設定データが大きすぎます")
        st.store.set_prefs(owner, body.data)
        return {"ok": True}

    @app.get("/api/rules")
    async def rules():
        try:
            return {"text": await st.mcp.read_resource("muse25ch://rules")}
        except MCPError as e:
            return {"text": "", "error": str(e)}

    # ------------------------------------------------------------------ 静的ファイル / PWA
    @app.api_route("/", methods=["GET", "HEAD"], include_in_schema=False)
    async def index():
        return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-cache"})

    @app.get("/sw.js", include_in_schema=False)
    async def sw():
        return FileResponse(STATIC_DIR / "sw.js", media_type="text/javascript",
                            headers={"Cache-Control": "no-cache", "Service-Worker-Allowed": "/"})

    @app.get("/manifest.webmanifest", include_in_schema=False)
    async def manifest():
        return FileResponse(STATIC_DIR / "manifest.webmanifest", media_type="application/manifest+json")

    @app.get("/api/{rest:path}", include_in_schema=False)
    async def api_404(rest: str):
        return Response(status_code=404)

    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
    return app


def _find_int(obj: Any, keys: tuple[str, ...]) -> int | None:
    """ツール応答から番号を探す（応答形式の変化に耐えるよう再帰的に探索）。"""
    if isinstance(obj, dict):
        for k in keys:
            v = obj.get(k)
            if isinstance(v, int) and not isinstance(v, bool):
                return v
            if isinstance(v, str) and v.isdigit():
                return int(v)
        for v in obj.values():
            r = _find_int(v, keys)
            if r is not None:
                return r
    elif isinstance(obj, list):
        for v in obj:
            r = _find_int(v, keys)
            if r is not None:
                return r
    elif isinstance(obj, str):
        if "post_number" in keys or "number" in keys:
            m = re.search(r"(?:>>|レス番号[:：\s#]*|No\.?\s*)(\d+)", obj)
            if m:
                return int(m.group(1))
        if "thread_id" in keys:
            m = re.search(r"(?:thread_id[\"':\s=]*|/thread/|スレッド\s*#?|#)(\d+)", obj)
            if m:
                return int(m.group(1))
    return None


app = create_app()
