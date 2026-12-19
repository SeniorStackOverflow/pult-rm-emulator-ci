#!/data/data/com.termux/files/usr/bin/bash
# One-step installer for Termux. Usage:
#   bash install.sh --url https://panel.example --token pc_xxx
set -euo pipefail

URL=""
TOKEN=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) URL="${2:-}"; shift 2 ;;
    --token) TOKEN="${2:-}"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$URL" || -z "$TOKEN" ]]; then
  echo "Нужны --url и --token" >&2
  exit 2
fi

if command -v pkg >/dev/null 2>&1; then
  pkg install -y python >/dev/null
fi

AGENT_PATH="${HOME}/pult_agent.py"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "${URL%/}/api/agent/pult_agent.py" -o "$AGENT_PATH"
elif command -v wget >/dev/null 2>&1; then
  wget -qO "$AGENT_PATH" "${URL%/}/api/agent/pult_agent.py"
else
  echo "Нужен curl или wget" >&2
  exit 1
fi

chmod +x "$AGENT_PATH"
echo "Агент сохранён в $AGENT_PATH"
echo "Запуск…"
exec python "$AGENT_PATH" --url "$URL" --token "$TOKEN"
