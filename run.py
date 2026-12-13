#!/usr/bin/env python3
"""2.5ch Browser 起動スクリプト。

  python run.py                 # http://127.0.0.1:8025 （この PC だけで使う）
  python run.py --lan           # 同じ LAN のスマホからも使う (0.0.0.0)
  python run.py --lan --https   # 自己署名証明書で HTTPS 化（PWA インストール用）
"""
from __future__ import annotations

import argparse
import datetime as dt
import ipaddress
import os
import socket
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent


def lan_ips() -> list[str]:
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))  # 実際には送信しない
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except OSError:
        pass
    return sorted(ip for ip in ips if not ip.startswith("127."))


def ensure_cert(data_dir: Path, hosts: list[str]) -> tuple[Path, Path]:
    """自己署名証明書を生成（既存があれば再利用）。"""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    cert_path, key_path = data_dir / "cert.pem", data_dir / "key.pem"
    if cert_path.exists() and key_path.exists():
        return cert_path, key_path
    key = ec.generate_private_key(ec.SECP256R1())
    names: list[x509.GeneralName] = [x509.DNSName("localhost"), x509.DNSName(socket.gethostname())]
    for h in {"127.0.0.1", *hosts}:
        try:
            names.append(x509.IPAddress(ipaddress.ip_address(h)))
        except ValueError:
            names.append(x509.DNSName(h))
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "2.5ch Browser (self-signed)")])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject).issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=5))
        .not_valid_after(now + dt.timedelta(days=825))
        .add_extension(x509.SubjectAlternativeName(names), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    fd = os.open(key_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                  serialization.NoEncryption()))
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    return cert_path, key_path


def main() -> None:
    ap = argparse.ArgumentParser(description="2.5ch Browser")
    ap.add_argument("--host", default=None, help="待ち受けアドレス（既定 127.0.0.1）")
    ap.add_argument("--port", type=int, default=int(os.environ.get("C25_PORT", "8025")))
    ap.add_argument("--lan", action="store_true", help="LAN 内の他端末からの接続を許可 (0.0.0.0)")
    ap.add_argument("--https", action="store_true", help="自己署名証明書で HTTPS 起動")
    ap.add_argument("--cert", help="証明書ファイル（PEM）")
    ap.add_argument("--key", help="秘密鍵ファイル（PEM）")
    ap.add_argument("--data-dir", help="データ保存先（既定 ./data）")
    ap.add_argument("--reload", action="store_true", help="開発用: コード変更で自動再起動")
    a = ap.parse_args()

    host = a.host or ("0.0.0.0" if a.lan else "127.0.0.1")
    if a.data_dir:
        os.environ["C25_DATA_DIR"] = a.data_dir
    data_dir = Path(os.environ.get("C25_DATA_DIR", ROOT / "data"))
    data_dir.mkdir(parents=True, exist_ok=True)

    ssl_kw = {}
    if a.cert and a.key:
        ssl_kw = {"ssl_certfile": a.cert, "ssl_keyfile": a.key}
    elif a.https:
        c, k = ensure_cert(data_dir, lan_ips())
        ssl_kw = {"ssl_certfile": str(c), "ssl_keyfile": str(k)}
    scheme = "https" if ssl_kw else "http"

    print("2.5ch Browser を起動します")
    print(f"  この端末:   {scheme}://127.0.0.1:{a.port}/")
    if host == "0.0.0.0":
        for ip in lan_ips():
            print(f"  LAN 内端末: {scheme}://{ip}:{a.port}/")
    print("  終了: Ctrl+C\n")

    import uvicorn
    sys.path.insert(0, str(ROOT))
    uvicorn.run("app.main:app", host=host, port=a.port, reload=a.reload, proxy_headers=False,
                log_level="warning", **ssl_kw)


if __name__ == "__main__":
    main()
