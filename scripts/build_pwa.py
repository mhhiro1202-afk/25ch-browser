#!/usr/bin/env python3
"""PC不要のスタンドアロン PWA 版を dist/pwa/ に組み立てる。

出力は静的ファイルだけなので、GitHub Pages / Cloudflare Pages / Netlify など
無料の静的ホスティングにそのまま置ける（サブパス配信にも対応）。

  python scripts/build_pwa.py [--out DIR] [--allow-host HOST ...]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"
PWA = ROOT / "pwa"


def build(out: Path, allow_hosts: list[str]) -> Path:
    if out.exists():
        shutil.rmtree(out)
    (out / "icons").mkdir(parents=True)

    for name in ("app.js", "style.css", "theme.js"):
        shutil.copy2(STATIC / name, out / name)
    for icon in (STATIC / "icons").iterdir():
        shutil.copy2(icon, out / "icons" / icon.name)
    shutil.copy2(PWA / "backend-local.js", out / "backend-local.js")

    connect = " ".join(["'self'", "https://25ch.jp", *[f"https://{h}" for h in allow_hosts]])
    csp = (f"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
           f"connect-src {connect}; manifest-src 'self'; worker-src 'self'; base-uri 'none'; "
           f"form-action 'self'; object-src 'none'")

    html = (STATIC / "index.html").read_text(encoding="utf-8")
    html = html.replace('href="/static/', 'href="').replace('src="/static/', 'src="')
    html = html.replace('href="/manifest.webmanifest"', 'href="manifest.webmanifest"')
    html = html.replace('<meta name="referrer" content="no-referrer">',
                        f'<meta name="referrer" content="no-referrer">\n'
                        f'<meta http-equiv="Content-Security-Policy" content="{csp}">')
    html = html.replace('<script src="app.js"></script>',
                        '<script src="backend-local.js"></script>\n<script src="app.js"></script>')
    assert 'backend-local.js' in html and '/static/' not in html
    (out / "index.html").write_text(html, encoding="utf-8")

    manifest = {
        "name": "2.5ch Browser",
        "short_name": "2.5ch",
        "description": "2.5ちゃんねる専用ブラウザ（公式MCPに直接接続・PC不要版）",
        "id": "./",
        "start_url": "./",
        "scope": "./",
        "display": "standalone",
        "orientation": "any",
        "background_color": "#161616",
        "theme_color": "#161616",
        "lang": "ja",
        "icons": [
            {"src": "icons/icon.svg", "sizes": "any", "type": "image/svg+xml"},
            {"src": "icons/icon-192.png", "sizes": "192x192", "type": "image/png"},
            {"src": "icons/icon-512.png", "sizes": "512x512", "type": "image/png"},
            {"src": "icons/icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
        ],
    }
    (out / "manifest.webmanifest").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    shell = ["./", "index.html", "app.js", "backend-local.js", "style.css", "theme.js", "manifest.webmanifest",
             "icons/icon.svg", "icons/icon-192.png", "icons/apple-touch-icon.png"]
    digest = hashlib.sha256()
    for f in sorted(out.rglob("*")):
        if f.is_file():
            digest.update(f.relative_to(out).as_posix().encode())
            digest.update(f.read_bytes())
    version = "c25pwa-" + digest.hexdigest()[:12]
    sw = (PWA / "sw.template.js").read_text(encoding="utf-8")
    sw = sw.replace("__VERSION__", version).replace("__SHELL__", json.dumps(shell))
    (out / "sw.js").write_text(sw, encoding="utf-8")

    # ホスティング向けの補助ファイル
    (out / ".nojekyll").write_text("")
    (out / "_headers").write_text(
        "/*\n"
        f"  Content-Security-Policy: {csp}; frame-ancestors 'none'\n"
        "  X-Content-Type-Options: nosniff\n"
        "  Referrer-Policy: no-referrer\n"
        "  X-Frame-Options: DENY\n"
        "/sw.js\n"
        "  Cache-Control: no-cache\n"
        "/index.html\n"
        "  Cache-Control: no-cache\n"
    )
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(ROOT / "dist" / "pwa"))
    ap.add_argument("--allow-host", action="append", default=[], help="接続を許可する追加の MCP ホスト")
    a = ap.parse_args()
    out = build(Path(a.out), a.allow_host)
    files = sorted(p.relative_to(out).as_posix() for p in out.rglob("*") if p.is_file())
    print(f"PWA を {out} に出力しました（{len(files)} ファイル）")


if __name__ == "__main__":
    main()
