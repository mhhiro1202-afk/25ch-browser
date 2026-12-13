"""全文検索。

公式 MCP には検索ツールが無いため、人間向けに公開されている検索ページ
（https://25ch.jp/search ・ robots.txt で許可）を取得して解析する。
スレタイの絞り込みやスレ内検索はフロントエンド側で行う。
"""
from __future__ import annotations

import html
import re
from urllib.parse import urlencode

import httpx

SCOPES = {"all", "title", "body", "author"}
PERIODS = {"24h", "7d", "30d", "all"}

_TAG_RE = re.compile(r"<[^>]+>")
_THREAD_HIT_RE = re.compile(
    r'<a class="board-badge" href="/board/(?P<board>\w+)">[^<]*</a>\s*'
    r'<a class="thread-link" href="/thread/(?P<tid>\d+)">(?P<title>.*?)</a>'
    r'(?:(?!<li>).)*?<div class="thread-meta">(?P<meta>.*?)</div>',
    re.S,
)
_HIT_META_RE = re.compile(
    r'href="/board/(?P<board>\w+)".*?href="/thread/(?P<tid>\d+)[^"]*#res-(?P<num>\d+)"[^>]*>\s*(?P<title>.*?)\s*</a>',
    re.S,
)
_NAME_RE = re.compile(r'<span class="post-name">(.*?)</span>', re.S)
_DATE_RE = re.compile(r'<span class="post-date">(.*?)</span>', re.S)
_ID_RE = re.compile(r'class="post-id"[^>]*>ID:([^<]+)</a>')
_BODY_RE = re.compile(r'<div class="search-hit-body">(.*?)</div>', re.S)
_TOTAL_RE = re.compile(r'class="active">[^<(]*\((\d+)\)')


def _text(fragment: str) -> str:
    fragment = re.sub(r"<br\s*/?>", "\n", fragment)
    return html.unescape(_TAG_RE.sub("", fragment)).strip()


def parse_search_html(page: str) -> dict:
    threads = []
    sec = page.find("ヒットしたスレッド")
    sec_end = page.find("ヒットしたレス")
    if sec != -1:
        chunk = page[sec: sec_end if sec_end != -1 else len(page)]
        for m in _THREAD_HIT_RE.finditer(chunk):
            title = _text(m.group("title"))
            count = None
            cm = re.search(r"\((\d+)\)\s*$", title)
            if cm:
                count = int(cm.group(1))
                title = title[: cm.start()].rstrip()
            meta = _text(m.group("meta"))
            um = re.search(r"最終更新:\s*(.+)$", meta)
            threads.append({
                "thread_id": int(m.group("tid")),
                "board": m.group("board"),
                "title": title,
                "post_count": count,
                "updated_at_jst": um.group(1).strip() if um else None,
            })

    posts = []
    if sec_end != -1:
        chunk = page[sec_end:]
        for block in chunk.split('<div class="search-hit">')[1:]:
            mm = _HIT_META_RE.search(block)
            if not mm:
                continue
            title = re.sub(r"\s*\(#\d+\)\s*$", "", _text(mm.group("title")))
            name = _NAME_RE.search(block)
            date = _DATE_RE.search(block)
            uid = _ID_RE.search(block)
            body = _BODY_RE.search(block)
            posts.append({
                "thread_id": int(mm.group("tid")),
                "board": mm.group("board"),
                "thread_title": title,
                "number": int(mm.group("num")),
                "name": _text(name.group(1)) if name else "",
                "posted_at": _text(date.group(1)) if date else "",
                "id": uid.group(1).strip() if uid else "",
                "body": _text(body.group(1)) if body else "",
            })

    total = None
    tm = _TOTAL_RE.search(page)
    if tm:
        total = int(tm.group(1))
    return {"total": total, "threads": threads, "posts": posts}


async def search(http: httpx.AsyncClient, web_base: str, q: str, scope: str = "all",
                 board: str | None = None, period: str = "7d") -> dict:
    params = {"q": q}
    if scope in SCOPES and scope != "all":
        params["scope"] = scope
    if board:
        params["board"] = board
    if period in PERIODS:
        params["period"] = period
    url = f"{web_base}/search?{urlencode(params)}"
    r = await http.get(url, headers={"Accept": "text/html"})
    r.raise_for_status()
    result = parse_search_html(r.text)
    result.update({"q": q, "scope": scope, "board": board, "period": period, "source": url})
    return result
