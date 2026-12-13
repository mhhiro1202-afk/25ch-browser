@echo off
rem 2.5ch Browser 起動スクリプト（Windows）
rem   start.bat            この PC だけで使う
rem   start.bat --lan      同じ Wi-Fi のスマホからも使う
chcp 65001 > nul
cd /d "%~dp0"
if not exist .venv (
  echo 初回セットアップ: 仮想環境を作成しています...
  py -3 -m venv .venv || python -m venv .venv
)
call .venv\Scripts\activate.bat
if not exist .venv\.installed (
  python -m pip install -q --upgrade pip
  python -m pip install -q -r requirements.txt && type nul > .venv\.installed
)
python run.py %*
