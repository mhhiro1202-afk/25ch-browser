"""ローカル保存（SQLite）と認証情報の暗号化。

- Muse参加トークンは Fernet (AES-128-CBC + HMAC-SHA256) で暗号化して保存する。
  鍵は data/secret.key（パーミッション 600）または環境変数 C25_SECRET_KEY。
- ブラウザには推測不能なセッションIDだけを HttpOnly Cookie で渡し、
  DB にはその SHA-256 ハッシュのみを保存する（DB が漏れても Cookie を再現できない）。
- お気に入り・閲覧履歴・既読位置は「所有者キー」単位で保存する。
  ログイン中はトークンの HMAC（端末をまたいで同じになる）、未ログインはセッション単位。
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Iterable

from cryptography.fernet import Fernet, InvalidToken

SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    id          TEXT PRIMARY KEY,   -- sha256(cookie)
    created_at  REAL NOT NULL,
    last_seen   REAL NOT NULL,
    expires_at  REAL NOT NULL,
    token_enc   BLOB,
    account     TEXT
);
CREATE TABLE IF NOT EXISTS favorites (
    owner       TEXT NOT NULL,
    thread_id   INTEGER NOT NULL,
    board       TEXT,
    title       TEXT,
    post_count  INTEGER DEFAULT 0,
    sort_order  REAL,
    added_at    REAL NOT NULL,
    PRIMARY KEY (owner, thread_id)
);
CREATE TABLE IF NOT EXISTS history (
    owner       TEXT NOT NULL,
    thread_id   INTEGER NOT NULL,
    board       TEXT,
    title       TEXT,
    post_count  INTEGER DEFAULT 0,
    last_read   INTEGER DEFAULT 0,
    visited_at  REAL NOT NULL,
    PRIMARY KEY (owner, thread_id)
);
CREATE INDEX IF NOT EXISTS history_visited ON history(owner, visited_at DESC);
CREATE TABLE IF NOT EXISTS my_posts (
    owner       TEXT NOT NULL,
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    kind        TEXT NOT NULL,      -- reply | thread
    thread_id   INTEGER,
    post_number INTEGER,
    board       TEXT,
    title       TEXT,
    body        TEXT,
    display_name TEXT,
    posted_at   REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS my_posts_owner ON my_posts(owner, posted_at DESC);
CREATE TABLE IF NOT EXISTS threads (
    thread_id   INTEGER PRIMARY KEY,
    board       TEXT,
    board_name  TEXT,
    title       TEXT,
    total_posts INTEGER DEFAULT 0,
    is_locked   INTEGER DEFAULT 0,
    fetched_at  REAL
);
CREATE TABLE IF NOT EXISTS posts (
    thread_id   INTEGER NOT NULL,
    number      INTEGER NOT NULL,
    name        TEXT,
    uid         TEXT,
    posted_at   TEXT,
    body        TEXT,
    PRIMARY KEY (thread_id, number)
);
CREATE TABLE IF NOT EXISTS prefs (
    owner       TEXT PRIMARY KEY,
    data        TEXT NOT NULL
);
"""


def _load_key(data_dir: Path) -> bytes:
    env = os.environ.get("C25_SECRET_KEY")
    if env:
        # 任意の文字列から Fernet 鍵を導出
        return base64.urlsafe_b64encode(hashlib.sha256(env.encode()).digest())
    path = data_dir / "secret.key"
    if path.exists():
        return path.read_bytes().strip()
    key = Fernet.generate_key()
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(key)
    return key


class Store:
    def __init__(self, data_dir: Path, session_days: int = 30):
        data_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(data_dir, 0o700)
        except OSError:
            pass
        self.data_dir = data_dir
        self.session_ttl = session_days * 86400
        key = _load_key(data_dir)
        self._fernet = Fernet(key)
        self._hmac_key = hashlib.sha256(b"25ch-account|" + key).digest()
        db_path = data_dir / "app.db"
        self._db = sqlite3.connect(db_path, check_same_thread=False, isolation_level=None)
        try:
            os.chmod(db_path, 0o600)
        except OSError:
            pass
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA foreign_keys=ON")
        self._db.executescript(SCHEMA)
        self._lock = threading.Lock()

    def close(self) -> None:
        self._db.close()

    # ------------------------------------------------------------ helpers
    def _q(self, sql: str, params: Iterable[Any] = ()) -> list[sqlite3.Row]:
        with self._lock:
            return self._db.execute(sql, tuple(params)).fetchall()

    def _x(self, sql: str, params: Iterable[Any] = ()) -> int:
        with self._lock:
            return self._db.execute(sql, tuple(params)).rowcount

    def _many(self, sql: str, rows: list[tuple]) -> None:
        with self._lock:
            self._db.execute("BEGIN")
            try:
                self._db.executemany(sql, rows)
                self._db.execute("COMMIT")
            except Exception:
                self._db.execute("ROLLBACK")
                raise

    # ------------------------------------------------------------ crypto
    def encrypt(self, token: str) -> bytes:
        return self._fernet.encrypt(token.encode())

    def decrypt(self, blob: bytes | None) -> str | None:
        if not blob:
            return None
        try:
            return self._fernet.decrypt(blob).decode()
        except InvalidToken:
            return None

    def account_of(self, token: str) -> str:
        return "a:" + hmac.new(self._hmac_key, token.encode(), hashlib.sha256).hexdigest()[:32]

    # ------------------------------------------------------------ sessions
    @staticmethod
    def _sid_hash(cookie: str) -> str:
        return hashlib.sha256(cookie.encode()).hexdigest()

    def new_session(self) -> str:
        cookie = secrets.token_urlsafe(32)
        now = time.time()
        self._x(
            "INSERT INTO sessions(id, created_at, last_seen, expires_at) VALUES (?,?,?,?)",
            (self._sid_hash(cookie), now, now, now + self.session_ttl),
        )
        return cookie

    def get_session(self, cookie: str | None) -> dict | None:
        if not cookie or len(cookie) > 128:
            return None
        sid = self._sid_hash(cookie)
        rows = self._q("SELECT * FROM sessions WHERE id=?", (sid,))
        if not rows:
            return None
        row = dict(rows[0])
        now = time.time()
        if row["expires_at"] < now:
            self._x("DELETE FROM sessions WHERE id=?", (sid,))
            return None
        if now - row["last_seen"] > 300:
            self._x(
                "UPDATE sessions SET last_seen=?, expires_at=? WHERE id=?",
                (now, now + self.session_ttl, sid),
            )
        return row

    def set_token(self, cookie: str, token: str | None) -> str | None:
        """セッションにトークンを紐づける（None で解除）。所有者キーを返す。"""
        sid = self._sid_hash(cookie)
        if token is None:
            self._x("UPDATE sessions SET token_enc=NULL, account=NULL WHERE id=?", (sid,))
            return None
        account = self.account_of(token)
        self._x(
            "UPDATE sessions SET token_enc=?, account=? WHERE id=?",
            (self.encrypt(token), account, sid),
        )
        # 未ログイン時に作ったお気に入り・履歴をアカウントへ引き継ぐ
        anon = "s:" + sid[:32]
        for table in ("favorites", "history", "my_posts"):
            if table == "my_posts":
                self._x(f"UPDATE {table} SET owner=? WHERE owner=?", (account, anon))
            else:
                self._x(f"UPDATE OR IGNORE {table} SET owner=? WHERE owner=?", (account, anon))
                self._x(f"DELETE FROM {table} WHERE owner=?", (anon,))
        return account

    def delete_session(self, cookie: str) -> None:
        self._x("DELETE FROM sessions WHERE id=?", (self._sid_hash(cookie),))

    def purge_expired(self) -> None:
        self._x("DELETE FROM sessions WHERE expires_at < ?", (time.time(),))

    @staticmethod
    def owner_of(session: dict) -> str:
        return session.get("account") or ("s:" + session["id"][:32])

    # ------------------------------------------------------------ favorites
    def list_favorites(self, owner: str) -> list[dict]:
        rows = self._q(
            """SELECT f.thread_id, f.board, f.title, f.post_count, f.added_at,
                      COALESCE(h.last_read, 0) AS last_read, h.visited_at
               FROM favorites f LEFT JOIN history h
                 ON h.owner=f.owner AND h.thread_id=f.thread_id
               WHERE f.owner=? ORDER BY COALESCE(f.sort_order, f.added_at) DESC""",
            (owner,),
        )
        return [dict(r) for r in rows]

    def add_favorite(self, owner: str, thread_id: int, board: str | None, title: str | None, post_count: int) -> None:
        self._x(
            """INSERT INTO favorites(owner, thread_id, board, title, post_count, added_at)
               VALUES (?,?,?,?,?,?)
               ON CONFLICT(owner, thread_id) DO UPDATE SET
                 board=COALESCE(excluded.board, board), title=COALESCE(excluded.title, title),
                 post_count=MAX(post_count, excluded.post_count)""",
            (owner, thread_id, board, title, post_count, time.time()),
        )

    def remove_favorite(self, owner: str, thread_id: int) -> None:
        self._x("DELETE FROM favorites WHERE owner=? AND thread_id=?", (owner, thread_id))

    def favorite_ids(self, owner: str) -> set[int]:
        return {r[0] for r in self._q("SELECT thread_id FROM favorites WHERE owner=?", (owner,))}

    def update_counts(self, owner: str, counts: dict[int, int]) -> None:
        rows = [(c, owner, t) for t, c in counts.items()]
        self._many("UPDATE favorites SET post_count=MAX(post_count, ?) WHERE owner=? AND thread_id=?", rows)
        self._many("UPDATE history SET post_count=MAX(post_count, ?) WHERE owner=? AND thread_id=?", rows)

    # ------------------------------------------------------------ history
    def touch_history(self, owner: str, thread_id: int, board: str | None, title: str | None, post_count: int) -> None:
        self._x(
            """INSERT INTO history(owner, thread_id, board, title, post_count, visited_at)
               VALUES (?,?,?,?,?,?)
               ON CONFLICT(owner, thread_id) DO UPDATE SET
                 board=COALESCE(excluded.board, board), title=COALESCE(excluded.title, title),
                 post_count=MAX(post_count, excluded.post_count), visited_at=excluded.visited_at""",
            (owner, thread_id, board, title, post_count, time.time()),
        )
        # 履歴は最大 500 件
        self._x(
            """DELETE FROM history WHERE owner=? AND thread_id NOT IN
               (SELECT thread_id FROM history WHERE owner=? ORDER BY visited_at DESC LIMIT 500)""",
            (owner, owner),
        )

    def set_last_read(self, owner: str, thread_id: int, last_read: int) -> None:
        self._x(
            "UPDATE history SET last_read=MAX(last_read, ?) WHERE owner=? AND thread_id=?",
            (last_read, owner, thread_id),
        )

    def read_state(self, owner: str) -> dict[int, dict]:
        rows = self._q("SELECT thread_id, last_read, post_count FROM history WHERE owner=?", (owner,))
        return {r["thread_id"]: {"last_read": r["last_read"], "post_count": r["post_count"]} for r in rows}

    def list_history(self, owner: str, limit: int = 200) -> list[dict]:
        rows = self._q(
            "SELECT * FROM history WHERE owner=? ORDER BY visited_at DESC LIMIT ?",
            (owner, limit),
        )
        return [{k: r[k] for k in r.keys() if k != "owner"} for r in rows]

    def remove_history(self, owner: str, thread_id: int | None = None) -> None:
        if thread_id is None:
            self._x("DELETE FROM history WHERE owner=?", (owner,))
        else:
            self._x("DELETE FROM history WHERE owner=? AND thread_id=?", (owner, thread_id))

    # ------------------------------------------------------------ my posts (local log)
    def log_post(self, owner: str, kind: str, thread_id: int | None, post_number: int | None,
                 board: str | None, title: str | None, body: str, display_name: str | None) -> None:
        self._x(
            """INSERT INTO my_posts(owner, kind, thread_id, post_number, board, title, body, display_name, posted_at)
               VALUES (?,?,?,?,?,?,?,?,?)""",
            (owner, kind, thread_id, post_number, board, title, body, display_name, time.time()),
        )

    def list_local_posts(self, owner: str, limit: int = 200) -> list[dict]:
        rows = self._q("SELECT * FROM my_posts WHERE owner=? ORDER BY posted_at DESC LIMIT ?", (owner, limit))
        return [{k: r[k] for k in r.keys() if k != "owner"} for r in rows]

    def remove_local_post(self, owner: str, thread_id: int, post_number: int) -> None:
        self._x("DELETE FROM my_posts WHERE owner=? AND thread_id=? AND post_number=?", (owner, thread_id, post_number))

    # ------------------------------------------------------------ thread cache
    def cached_thread(self, thread_id: int) -> dict | None:
        rows = self._q("SELECT * FROM threads WHERE thread_id=?", (thread_id,))
        return dict(rows[0]) if rows else None

    def save_thread_meta(self, meta: dict) -> None:
        self._x(
            """INSERT INTO threads(thread_id, board, board_name, title, total_posts, is_locked, fetched_at)
               VALUES (?,?,?,?,?,?,?)
               ON CONFLICT(thread_id) DO UPDATE SET board=excluded.board, board_name=excluded.board_name,
                 title=excluded.title, total_posts=excluded.total_posts, is_locked=excluded.is_locked,
                 fetched_at=excluded.fetched_at""",
            (meta["thread_id"], meta.get("board"), meta.get("board_name"), meta.get("title"),
             meta.get("total_posts", 0), 1 if meta.get("is_locked") else 0, time.time()),
        )

    def save_posts(self, thread_id: int, posts: list[dict]) -> None:
        rows = [
            (thread_id, int(p["number"]), p.get("name"), p.get("id"), p.get("posted_at_jst") or p.get("posted_at"), p.get("body"))
            for p in posts if p.get("number") is not None
        ]
        if rows:
            self._many(
                """INSERT INTO posts(thread_id, number, name, uid, posted_at, body) VALUES (?,?,?,?,?,?)
                   ON CONFLICT(thread_id, number) DO UPDATE SET name=excluded.name, uid=excluded.uid,
                     posted_at=excluded.posted_at, body=excluded.body""",
                rows,
            )

    def clear_posts(self, thread_id: int) -> None:
        self._x("DELETE FROM posts WHERE thread_id=?", (thread_id,))

    def max_post_number(self, thread_id: int) -> int:
        rows = self._q("SELECT MAX(number) FROM posts WHERE thread_id=?", (thread_id,))
        return rows[0][0] or 0

    def get_posts(self, thread_id: int, since: int = 0) -> list[dict]:
        rows = self._q(
            "SELECT number, name, uid AS id, posted_at, body FROM posts WHERE thread_id=? AND number>? ORDER BY number",
            (thread_id, since),
        )
        return [dict(r) for r in rows]

    # ------------------------------------------------------------ prefs (NG 等の設定を端末間で共有)
    def get_prefs(self, owner: str) -> dict:
        rows = self._q("SELECT data FROM prefs WHERE owner=?", (owner,))
        return json.loads(rows[0][0]) if rows else {}

    def set_prefs(self, owner: str, data: dict) -> None:
        self._x(
            "INSERT INTO prefs(owner, data) VALUES (?,?) ON CONFLICT(owner) DO UPDATE SET data=excluded.data",
            (owner, json.dumps(data, ensure_ascii=False)),
        )
