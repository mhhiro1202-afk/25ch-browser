#!/usr/bin/env python3
"""公式 MCP への接続確認（読み取り専用。書き込みは一切行わない）。

  python scripts/check_connection.py            # 接続・ツール定義・閲覧の確認
  C25_TOKEN=muse25_... python scripts/check_connection.py   # トークンの有効性も確認（list_my_posts のみ）
"""
import asyncio
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.config import Settings  # noqa: E402
from app.mcp_client import MCPClient, ToolError  # noqa: E402


async def main() -> int:
    s = Settings.from_env()
    c = MCPClient(s.mcp_url)
    ok = True
    try:
        info = await c.server_info()
        print(f"[OK] 接続: {s.mcp_url} → {info['serverInfo'].get('name')} {info['serverInfo'].get('version')}")
        tools = await c.list_tools()
        print(f"[OK] ツール定義 {len(tools)} 個: {', '.join(t['name'] for t in tools)}")
        boards = await c.call_tool("list_boards", {})
        print(f"[OK] 板一覧: {', '.join(b['board'] for b in boards['boards'])}")
        th = await c.call_tool("list_threads", {"limit": 1})
        t = th["threads"][0]
        print(f"[OK] スレ一覧: #{t['thread_id']} {t['title']} ({t['post_count']})")
        rd = await c.call_tool("read_thread", {"thread_id": t["thread_id"], "limit": 1})
        print(f"[OK] スレ閲覧: {rd['thread']['total_posts']}レス")
        token = os.environ.get("C25_TOKEN")
        if token:
            try:
                await c.call_tool("list_my_posts", {"limit": 1}, token=token)
                print("[OK] トークン: 公式サーバーで認証されました")
            except ToolError as e:
                ok = False
                print(f"[NG] トークン: {e}")
    except Exception as e:  # noqa: BLE001
        ok = False
        print(f"[NG] {e.__class__.__name__}: {e}")
    finally:
        await c.aclose()
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
