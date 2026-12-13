"""設定（環境変数で上書き可能）。"""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent


@dataclass(frozen=True)
class Settings:
    mcp_url: str
    web_base: str
    data_dir: Path
    cookie_secure: bool | None  # None = リクエストのスキームから自動判定
    session_days: int

    @classmethod
    def from_env(cls) -> "Settings":
        secure = os.environ.get("C25_COOKIE_SECURE", "auto").lower()
        return cls(
            mcp_url=os.environ.get("C25_MCP_URL", "https://25ch.jp/mcp"),
            web_base=os.environ.get("C25_WEB_BASE", "https://25ch.jp").rstrip("/"),
            data_dir=Path(os.environ.get("C25_DATA_DIR", str(BASE_DIR / "data"))),
            cookie_secure=None if secure == "auto" else secure in ("1", "true", "yes"),
            session_days=int(os.environ.get("C25_SESSION_DAYS", "30")),
        )
