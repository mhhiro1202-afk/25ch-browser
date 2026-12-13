#!/usr/bin/env bash
# 2.5ch Browser 起動スクリプト（macOS / Linux）
#   ./start.sh            この PC だけで使う
#   ./start.sh --lan      同じ Wi-Fi のスマホからも使う
#   ./start.sh --lan --https   HTTPS（PWA としてインストールする場合）
set -euo pipefail
cd "$(dirname "$0")"
PY=${PYTHON:-python3}
if [ ! -d .venv ]; then
  echo "初回セットアップ: 仮想環境を作成しています…"
  "$PY" -m venv .venv
fi
# shellcheck disable=SC1091
. .venv/bin/activate
if [ ! -f .venv/.installed ] || [ requirements.txt -nt .venv/.installed ]; then
  python -m pip install -q --upgrade pip
  python -m pip install -q -r requirements.txt
  touch .venv/.installed
fi
exec python run.py "$@"
